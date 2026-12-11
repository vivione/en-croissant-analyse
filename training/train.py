#!/usr/bin/env python3
"""Fine-tune Gemma 4 31B with QLoRA on the coach's training set.

Written from Unsloth's official Gemma4_(31B)-Text notebook: the same loading,
LoRA, chat template ("gemma-4-thinking", thinking off), answer-only loss and
saving calls. Read training/README.md first.

    python3 training/train.py --train data/train.jsonl --heldout data/heldout.jsonl --dry-run
    python3 training/train.py --train data/train.jsonl --heldout data/heldout.jsonl

Before any training step the script checks, by itself, that the template
renders the system message, that the generation prompt is the exact start of
the training text, that no example is longer than --max-seq-length, and that
the trained part of every example is the answer and the end-of-turn marker
and nothing else. It stops with an explanation when one of these fails.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import platform
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402  (standard library only at import time)

DRY_TRAIN_LINES = 32
DRY_HELDOUT_LINES = 8
DRY_STEPS = 4

# Options that must be the same when a run is resumed.
RESUME_KEYS = ("train", "heldout", "base", "max_seq_length", "drop_longer_than", "rank", "alpha", "lr", "epochs",
               "batch_size", "grad_accum", "warmup_ratio", "seed", "limit")

# Not in the notebook, standard Hugging Face API, to check on the first GPU
# run: datasets.Dataset.from_list; SFTConfig output_dir,
# per_device_eval_batch_size, prediction_loss_only, save_strategy ("steps" /
# "no"), save_steps, num_train_epochs (only commented out in the notebook),
# eval_strategy / evaluation_strategy and max_length / max_seq_length (detected
# by name); trainer.evaluate(), trainer.train(resume_from_checkpoint=...),
# trainer.state.log_history / global_step, trainer.data_collator and
# trainer.get_train_dataloader() (used only to check the label mask). Unknown
# SFTConfig names are dropped with a warning rather than guessed.


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="QLoRA fine-tuning of Gemma 4 31B on train.jsonl (thinking off, loss on the answer only).",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--train", required=True, help="train.jsonl from `pnpm run review:dataset`")
    p.add_argument("--heldout", help="heldout.jsonl: evaluation loss at the end of each epoch")
    p.add_argument("--out", default="out/pilot-1", help="folder for the adapter, checkpoints and reports")
    p.add_argument("--base", default=C.DEFAULT_BASE, help="base model (the 31B; the 26B A4B has reported LoRA problems)")
    p.add_argument("--max-seq-length", type=int, default=6144, help="longest example allowed, in tokens")
    p.add_argument("--drop-longer-than", type=int,
                   help="leave out the lines longer than this many tokens (and say how many); "
                        "the way to save memory, since lowering --max-seq-length does not")
    p.add_argument("--rank", type=int, default=16, help="LoRA rank r")
    p.add_argument("--alpha", type=int, default=16, help="LoRA alpha")
    p.add_argument("--lr", type=float, default=1e-4, help="learning rate")
    p.add_argument("--epochs", type=float, default=2, help="passes over the training lines")
    p.add_argument("--batch-size", type=int, default=1, help="examples per GPU step")
    p.add_argument("--grad-accum", type=int, default=8, help="steps added up before each update (batch x this = effective batch)")
    p.add_argument("--warmup-ratio", type=float, default=0.05, help="share of the updates used to warm up the learning rate")
    p.add_argument("--seed", type=int, default=3407, help="random seed")
    p.add_argument("--limit", type=int, help="use only the first N training lines (for tests)")
    p.add_argument("--dry-run", action="store_true",
                   help=f"{DRY_TRAIN_LINES} training lines (the longest), {DRY_HELDOUT_LINES} held-out lines, "
                        f"{DRY_STEPS} steps, one generation, then exit")
    p.add_argument("--save-steps", type=int, default=50, help="write a checkpoint every this many updates (for --resume)")
    p.add_argument("--resume", action="store_true", help="continue from the last checkpoint in --out")
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    started = time.time()

    # ---- 1. Read and check the data (standard library only) -------------
    try:
        train = C.read_examples(args.train)
        heldout = C.read_examples(args.heldout) if args.heldout else []
    except (C.DataError, OSError) as e:
        C.fail(str(e))
    print(f"Read {len(train)} training lines" + (f" and {len(heldout)} held-out lines" if args.heldout else "") + "; every line is valid.")
    dups = C.duplicate_ids(train)
    if dups:
        print(f"warning: {len(dups)} training ids appear more than once (first: {dups[0]})")
    overlap = {e["id"] for e in train} & {e["id"] for e in heldout}
    if overlap:
        print(f"warning: {len(overlap)} ids are in both files; the held-out loss will look better than it is")
    if args.limit:
        train = train[: args.limit]
        print(f"--limit: using the first {len(train)} training lines")
    if "26B" in args.base or "A4B" in args.base:
        print("warning: the 26B A4B (mixture of experts) has several reported LoRA problems; the kit is written for the 31B")

    ckpt_dir = os.path.join(args.out, "checkpoints")
    os.makedirs(args.out, exist_ok=True)
    options = {k: getattr(args, k) for k in vars(args)}
    resume_from = None
    if not args.dry_run:
        options_path = os.path.join(args.out, "options.json")
        existing = C.last_checkpoint(ckpt_dir)
        if args.resume:
            if not existing:
                C.fail(f"--resume: there is no checkpoint in {ckpt_dir} (one is written every --save-steps updates, "
                       f"{args.save_steps} by default). Start the run again with the same command without --resume.")
            if os.path.exists(options_path):
                with open(options_path, encoding="utf-8") as fh:
                    before = json.load(fh)
                changed = [k for k in RESUME_KEYS if before.get(k) != options.get(k)]
                if changed:
                    C.fail("--resume: these options differ from the run being resumed: " + ", ".join(
                        f"--{k.replace('_', '-')} was {before.get(k)!r}, now {options.get(k)!r}" for k in changed))
            resume_from = existing
        elif existing or os.path.exists(os.path.join(args.out, "adapter")):
            C.fail(f"{args.out} already holds an earlier run (checkpoints or an adapter). Add --resume to continue "
                   "it, or choose another --out.")
        with open(options_path, "w", encoding="utf-8") as fh:
            json.dump(options, fh, indent=2)

    # ---- 2. GPU, model, LoRA, template (the notebook's cells) ------------
    torch = C.require_cuda()
    gpu_name = torch.cuda.get_device_name(0)
    print(f"GPU: {gpu_name}, {torch.cuda.get_device_properties(0).total_memory / 1024**3:.0f} GB")
    try:
        torch._dynamo.config.recompile_limit = 64  # as in the notebook's install cell
    except Exception:
        pass

    from unsloth import FastModel  # unsloth before trl/transformers, as in the notebook
    from unsloth.chat_templates import get_chat_template, train_on_responses_only

    model, tokenizer = FastModel.from_pretrained(
        model_name=args.base,
        dtype=None,  # None for auto detection
        max_seq_length=args.max_seq_length,
        load_in_4bit=True,  # 4 bit quantization to reduce memory
        full_finetuning=False,
    )
    model = FastModel.get_peft_model(
        model,
        finetune_vision_layers=False,  # Turn off for just text!
        finetune_language_layers=True,
        finetune_attention_modules=True,
        finetune_mlp_modules=True,
        r=args.rank,
        lora_alpha=args.alpha,
        lora_dropout=0,
        bias="none",
        random_state=args.seed,
    )
    tokenizer = get_chat_template(tokenizer, chat_template="gemma-4-thinking")

    # ---- 3. Render, check the template, measure ---------------------------
    first = train[0]
    content_list, problems, notes = C.choose_prompt_form(tokenizer, first["system"], first["user"], first["assistant"])
    for n in notes:
        print("Template: " + n)
    if problems:
        print("\nRendered training text of the first example:\n" + C.render_training_text(tokenizer, first))
        C.fail("the chat template check failed: " + "; ".join(problems) +
               "\nDo not train: the model would be asked, at generation, in a form it was not trained on. "
               "Report this output.")
    print(f"Template: the generation prompt uses the {'content-list' if content_list else 'string'} message form")

    def render_all(examples, label):
        texts, bad = [], []
        for ex in examples:
            text = C.render_training_text(tokenizer, ex)
            prompt = C.render_prompt_text(tokenizer, ex["system"], ex["user"], content_list)
            probs, _ = C.rendering_problems(text, prompt, ex["system"], ex["assistant"])
            if probs:
                bad.append((ex["id"], probs))
            texts.append(text)
        if bad:
            C.fail(f"{len(bad)} {label} examples fail the template check; first: {bad[0][0]}: " + "; ".join(bad[0][1]))
        return texts

    train_texts = render_all(train, "training")
    heldout_texts = render_all(heldout, "held-out")
    tok = C.text_tokenizer(tokenizer)

    def lengths_of(texts):
        return [len(ids) for ids in tok(texts, add_special_tokens=False)["input_ids"]] if texts else []

    train_lengths = lengths_of(train_texts)
    heldout_lengths = lengths_of(heldout_texts)
    if args.drop_longer_than:
        keep, drop = C.keep_by_length(train_lengths, args.drop_longer_than)
        hkeep, hdrop = C.keep_by_length(heldout_lengths, args.drop_longer_than)
        print(f"--drop-longer-than {args.drop_longer_than}: leaving out {len(drop)} training and {len(hdrop)} held-out "
              f"lines (of {len(train)} and {len(heldout)})")
        if not keep:
            C.fail(f"--drop-longer-than {args.drop_longer_than} leaves no training line")
        train, train_texts, train_lengths = ([train[i] for i in keep], [train_texts[i] for i in keep],
                                             [train_lengths[i] for i in keep])
        heldout, heldout_texts, heldout_lengths = ([heldout[i] for i in hkeep], [heldout_texts[i] for i in hkeep],
                                                   [heldout_lengths[i] for i in hkeep])
    train_stats, heldout_stats = C.length_stats(train_lengths), C.length_stats(heldout_lengths)
    print("Token lengths, training: " + C.format_stats(train_stats))
    if heldout:
        print("Token lengths, held-out: " + C.format_stats(heldout_stats))
    too_long = sum(1 for n in train_lengths + heldout_lengths if n > args.max_seq_length)
    if too_long:
        longest = max(train_lengths + heldout_lengths)
        suggest = -(-longest // 256) * 256
        C.fail(f"{too_long} examples are longer than --max-seq-length {args.max_seq_length} (the longest has "
               f"{longest} tokens). Rerun with --max-seq-length {suggest}, or leave the longest lines out with "
               f"--drop-longer-than {args.max_seq_length}.")

    # ---- 4. Choose the lines (all, or a small set for the dry run) -------
    order = list(range(len(train)))
    if args.dry_run:
        # The longest lines, so that the dry run meets the peak memory of the real run.
        order = sorted(order, key=lambda i: -train_lengths[i])[:DRY_TRAIN_LINES]
        heldout, heldout_texts, heldout_lengths = (heldout[:DRY_HELDOUT_LINES], heldout_texts[:DRY_HELDOUT_LINES],
                                                   heldout_lengths[:DRY_HELDOUT_LINES])
    used = [train[i] for i in order]
    used_texts = [train_texts[i] for i in order]
    used_lengths = [train_lengths[i] for i in order]

    print(f"\n===== One rendered training example ({used[0]['id']}) =====")
    print(used_texts[0])
    print("===== end of the example =====\n")

    from datasets import Dataset
    from trl import SFTConfig, SFTTrainer

    train_ds = Dataset.from_list([{"text": t} for t in used_texts])
    eval_ds = Dataset.from_list([{"text": t} for t in heldout_texts]) if heldout else None

    # ---- 5. Trainer (the notebook's SFTTrainer, with epochs instead of 60 steps)
    total_steps, warmup_steps = C.warmup_steps_for(len(used), args.batch_size, args.grad_accum, args.epochs, args.warmup_ratio)
    if args.dry_run:
        total_steps, warmup_steps = DRY_STEPS, 1
    names = C.config_field_names(SFTConfig)
    cfg = dict(
        output_dir=ckpt_dir,
        dataset_text_field="text",
        per_device_train_batch_size=args.batch_size,
        per_device_eval_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        warmup_steps=warmup_steps,  # the ratio converted to steps, which every version accepts
        learning_rate=args.lr,
        logging_steps=1 if args.dry_run else 10,
        optim="adamw_8bit",
        weight_decay=0.001,
        lr_scheduler_type="linear",
        seed=args.seed,
        report_to="none",
        prediction_loss_only=True,  # evaluation keeps only the loss, not 260k-wide logits per token
    )
    if args.dry_run:
        cfg.update(max_steps=DRY_STEPS, save_strategy="no")
    else:
        # A checkpoint every --save-steps updates (not only per epoch), so that
        # an interruption loses at most that many updates.
        cfg.update(num_train_epochs=args.epochs, save_strategy="steps", save_steps=args.save_steps)
    eval_key = "eval_strategy" if "eval_strategy" in names else "evaluation_strategy" if "evaluation_strategy" in names else None
    if heldout and not args.dry_run:
        if eval_key:
            cfg[eval_key] = "epoch"
        else:
            print("warning: this SFTConfig has neither eval_strategy nor evaluation_strategy; no evaluation per epoch")
    # TRL truncates to its own default length unless told; the argument was renamed across versions.
    length_key = "max_length" if "max_length" in names else "max_seq_length" if "max_seq_length" in names else None
    if length_key:
        cfg[length_key] = args.max_seq_length
    dropped = [k for k in cfg if names and k not in names]
    for k in dropped:
        print(f"warning: this SFTConfig has no argument {k!r}; it is left out")
        cfg.pop(k)

    trainer_kwargs = dict(model=model, train_dataset=train_ds, eval_dataset=eval_ds, args=SFTConfig(**cfg))
    try:
        trainer = SFTTrainer(tokenizer=tokenizer, **trainer_kwargs)  # as in the notebook
    except TypeError as e:
        if "tokenizer" not in str(e):
            raise
        print("warning: SFTTrainer does not accept tokenizer=; passing it as processing_class= instead")
        trainer = SFTTrainer(processing_class=tokenizer, **trainer_kwargs)

    trainer = train_on_responses_only(
        trainer,
        instruction_part=C.TURN_USER,
        response_part=C.TURN_MODEL,
    )

    # ---- 6. Check what is trained, on every example -----------------------
    thought_inside = check_labels(trainer, tokenizer, used, used_lengths)
    check_eval_mask(trainer)
    fingerprint = C.template_fingerprint(tokenizer, content_list)

    # The held-out loss before any training: the base model's loss on the
    # answers, the value the per-epoch losses are compared with.
    eval_before = None
    if trainer.eval_dataset is not None and not args.dry_run and not resume_from:
        print("\nHeld-out loss before training (the untrained model) ...")
        eval_before = trainer.evaluate().get("eval_loss")
        print(f"Held-out loss before training: {eval_before}")

    # ---- 7. Train ---------------------------------------------------------
    print(f"\nTraining {len(used)} lines, {total_steps} optimisation steps"
          f" (effective batch {args.batch_size * args.grad_accum}, warm-up {warmup_steps} steps)"
          + (f", resuming from {resume_from}" if resume_from else ""))
    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    try:
        if resume_from:
            trainer.train(resume_from_checkpoint=resume_from)
        else:
            trainer.train()
    except Exception as e:  # noqa: BLE001
        oom = getattr(torch.cuda, "OutOfMemoryError", ())
        if (oom and isinstance(e, oom)) or "out of memory" in str(e).lower():
            C.fail(f"the GPU ran out of memory ({C.peak_memory_gb()}). See 'If something goes wrong' in "
                   "training/README.md: a bigger GPU, or leave the longest lines out with --drop-longer-than.")
        raise
    train_seconds = time.time() - t0
    if args.dry_run:
        trained_tokens = sum(used_lengths) * DRY_STEPS * args.batch_size * args.grad_accum / max(1, len(used))
    else:
        # Only the steps run now count (after --resume, part of them ran before).
        steps_run = trainer.state.global_step - C.checkpoint_step(resume_from)
        trained_tokens = C.trained_tokens_estimate(sum(used_lengths), args.epochs, steps_run, total_steps)

    report = {
        "options": options,
        "started": datetime.datetime.fromtimestamp(started).isoformat(timespec="seconds"),
        "python": platform.python_version(),
        "versions": C.package_versions(["unsloth", "unsloth_zoo", "transformers", "trl", "peft", "torch",
                                        "bitsandbytes", "datasets", "tokenizers", "accelerate"]),
        "gpu": gpu_name,
        "examples": {"train": len(used), "heldout": len(heldout)},
        "tokens": {"train": C.length_stats(used_lengths), "heldout": C.length_stats(heldout_lengths)},
        "steps": {"total": total_steps, "warmup": warmup_steps},
        "promptForm": "content-list" if content_list else "string",
        "emptyThoughtTrained": thought_inside,
        "template": fingerprint,
        "evalLossBefore": eval_before,
        "trainSeconds": round(train_seconds, 1),
        "trainTokensPerSecond": round(trained_tokens / train_seconds, 1) if train_seconds else None,
        "resumedFrom": resume_from,
    }

    if args.dry_run:
        dry_run_end(args, trainer, model, tokenizer, heldout or used, bool(heldout), content_list, report,
                    sum(train_lengths), train_seconds, trained_tokens)
        return

    # ---- 8. Save -----------------------------------------------------------
    adapter_dir = os.path.join(args.out, "adapter")
    model.save_pretrained(adapter_dir)
    tokenizer.save_pretrained(adapter_dir)
    # generate.py compares its own rendered prompt with this one.
    with open(os.path.join(adapter_dir, "template.json"), "w", encoding="utf-8") as fh:
        json.dump(fingerprint, fh, indent=2)
    history = trainer.state.log_history
    if report["evalLossBefore"] is None:  # after --resume: the value logged by the first run
        before = [e["eval_loss"] for e in history if "eval_loss" in e and not e.get("epoch")]
        report["evalLossBefore"] = eval_before = before[0] if before else None
    with open(os.path.join(args.out, "log.jsonl"), "w", encoding="utf-8") as fh:
        for entry in history:
            fh.write(json.dumps(entry) + "\n")
    report["peakMemory"] = C.peak_memory_gb()
    # Entries at epoch 0 are the evaluation before training.
    report["evalLossPerEpoch"] = [{"epoch": e.get("epoch"), "eval_loss": e["eval_loss"]}
                                  for e in history if "eval_loss" in e and e.get("epoch")]
    train_losses = [e["loss"] for e in history if "loss" in e]
    report["trainLoss"] = {"first": train_losses[0], "last": train_losses[-1]} if train_losses else None
    report["finished"] = datetime.datetime.now().isoformat(timespec="seconds")
    with open(os.path.join(args.out, "run.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)

    print(f"\nDone in {train_seconds / 3600:.2f} h. Peak GPU memory: {report['peakMemory']['reserved_gb']} GB.")
    if eval_before is not None:
        print(f"  held-out loss before training: {eval_before:.4f}")
    for e in report["evalLossPerEpoch"]:
        print(f"  held-out loss after epoch {e['epoch']:.2f}: {e['eval_loss']:.4f}")
    print(f"Adapter (the trained model, keep it): {adapter_dir}")
    print(f"Report: {os.path.join(args.out, 'run.json')}")
    print(f"Training log: {os.path.join(args.out, 'log.jsonl')}")
    print(f"Checkpoints (every {args.save_steps} updates): {ckpt_dir}")


def check_labels(trainer, tokenizer, examples, own_lengths) -> bool:
    """Stop unless every example trains exactly on its answer and the end-of-turn marker.

    Prints the first example's trained part. Returns whether the empty
    thought channel is inside the trained part (either is accepted).
    """
    ds = trainer.train_dataset
    if "labels" not in ds.column_names:
        C.fail("after train_on_responses_only the training data has no 'labels' column, so the answer-only "
               "mask cannot be checked. Do not train; report this output.")
    if len(ds) != len(examples):
        C.fail(f"the trainer holds {len(ds)} training examples but {len(examples)} were given: some were dropped. "
               "Do not train; report this output.")
    tok = C.text_tokenizer(tokenizer)
    bos = getattr(tok, "bos_token_id", None)
    end_markers = [m for m in (getattr(tok, "eos_token", None),) if isinstance(m, str)]
    flags, bad, double_bos, tails = set(), [], 0, set()
    for i, ex in enumerate(examples):
        row = ds[i]
        ids, labels = list(row["input_ids"]), list(row["labels"])
        if len(ids) < own_lengths[i]:
            C.fail(f"example {ex['id']} was cut from {own_lengths[i]} to {len(ids)} tokens by the trainer. "
                   "Do not train; report this output.")
        if bos is not None and len(ids) > 1 and ids[0] == bos and ids[1] == bos:
            double_bos += 1
        segments = C.trained_segments(labels)
        texts = [tokenizer.decode(s) for s in segments]
        problems, inside, tail = C.trained_part_problems(texts, ex["system"], ex["user"], ex["assistant"], end_markers)
        flags.add(inside)
        if tail.strip():
            tails.add(tail)
        if i == 0:
            print(f"===== What is trained in {ex['id']} (the tokens whose labels are not masked) =====")
            masked = sum(1 for x in labels if x == -100)
            print(f"[{masked} of {len(labels)} tokens masked: system, user and the model-turn marker]")
            for t in texts:
                print(t)
            print("===== end =====")
        if problems:
            bad.append((ex["id"], problems, texts))
    if bad:
        ident, problems, texts = bad[0]
        print(f"\nTrained part of {ident}:\n" + "\n---\n".join(texts))
        C.fail(f"the answer-only mask is wrong for {len(bad)} of {len(examples)} examples; first: {ident}: "
               + "; ".join(problems) + "\nDo not train: the model would learn the wrong text. Report this output.")
    if double_bos:
        print(f"warning: {double_bos} examples start with two <bos> tokens (the template's and the tokenizer's)")
    if tails:
        print(f"note: after the answer and {C.END_OF_TURN!r} the trainer added {sorted(tails)!r} (an end-of-sequence "
              "token, probably appended by TRL). It is trained too; it comes after the first "
              f"{C.END_OF_TURN!r}, where generation stops, so it is harmless.")
    check_collated_labels(trainer, tokenizer, examples, end_markers)
    if flags == {True}:
        print(f"Label check passed on all {len(examples)} examples. The empty thought channel {C.EMPTY_THOUGHT!r} "
              "is INSIDE the trained part: the model learns to write it, then the answer.")
    elif flags == {False}:
        print(f"Label check passed on all {len(examples)} examples. The empty thought channel {C.EMPTY_THOUGHT!r} "
              "is in the masked prompt: the model learns the answer only; the prompt supplies the channel.")
    else:
        print(f"Label check passed on all {len(examples)} examples (the empty thought channel is inside the trained "
              "part for some and not for others).")
    return True in flags


def check_collated_labels(trainer, tokenizer, examples, end_markers) -> None:
    """Check the labels the model is really given, after the data collator.

    The 'labels' column only matters if the trainer's collator passes it on;
    a collator that rebuilds labels from input_ids would train on the whole
    dossier while the column still looks right. This builds one real batch
    and stops unless its labels equal the column. Neither call is in the
    notebook (the notebook decodes only the column).
    """
    ds = trainer.train_dataset
    collator = getattr(trainer, "data_collator", None)
    print(f"Data collator: {type(collator).__name__}")
    keys = [k for k in ("input_ids", "attention_mask", "labels") if k in ds.column_names]
    batch, index, how = None, None, ""
    try:
        batch = collator([{k: ds[0][k] for k in keys}])
        index, how = 0, "the collator on example 1"
    except Exception as e:  # noqa: BLE001 - try the trainer's own data loader instead
        print(f"note: calling the collator directly failed ({type(e).__name__}: {str(e)[:150]}); "
              "using the trainer's data loader")
    if batch is None:
        try:
            batch = next(iter(trainer.get_train_dataloader()))
            how = "the first batch of the trainer's data loader"
        except Exception as e:  # noqa: BLE001
            C.fail(f"could not build a training batch to check the labels ({type(e).__name__}: {str(e)[:300]}). "
                   "Do not train; report this output.")
    def row(key):
        x = batch[key][0]
        return [int(v) for v in (x.tolist() if hasattr(x, "tolist") else x)]

    if "labels" not in batch:
        C.fail(f"the training batch ({how}) has no labels. Do not train; report this output.")
    ids, labels = row("input_ids"), row("labels")
    if "attention_mask" in batch:
        ids = [x for x, m in zip(ids, row("attention_mask")) if m]  # without padding
    if index is None:
        for i in range(len(ds)):
            if list(ds[i]["input_ids"]) == ids:
                index = i
                break
        if index is None:
            C.fail("the batch from the trainer's data loader matches no training example, so its labels cannot be "
                   "checked. Do not train; report this output.")
    column = [int(x) for x in ds[index]["labels"]]
    if not C.labels_match_column(labels, column):
        segments = C.trained_segments(labels)
        texts = [tokenizer.decode(s) for s in segments]
        ex = examples[index]
        problems = C.trained_part_problems(texts, ex["system"], ex["user"], ex["assistant"], end_markers)[0]
        print("Trained part of the real batch:\n" + "\n---\n".join(t[:400] for t in texts))
        C.fail(f"the labels the model receives ({how}) differ from the masked 'labels' column"
               + (": " + "; ".join(problems) if problems else "")
               + f". The collator ({type(collator).__name__}) does not pass the answer-only mask on. "
               "Do not train; report this output.")
    print(f"The labels of a real training batch ({how}) equal the masked column: the mask reaches the loss.")


def check_eval_mask(trainer) -> None:
    # The evaluation batches go through the same trainer.data_collator, which
    # check_collated_labels has already checked on a training batch.
    ds = getattr(trainer, "eval_dataset", None)
    if ds is None:
        return
    if "labels" in getattr(ds, "column_names", []) and len(ds) and -100 in list(ds[0]["labels"]):
        print("The held-out data is masked the same way: the held-out loss is on the answers only.")
    else:
        print("warning: the held-out data does not appear to be masked; its loss also counts the request tokens, "
              "so it is not comparable with the training loss (its trend is still useful).")


def dry_run_end(args, trainer, model, tokenizer, gen_pool, from_heldout, content_list, report,
                full_train_tokens, train_seconds, dry_tokens) -> None:
    if trainer.eval_dataset is not None:
        metrics = trainer.evaluate()
        print(f"Evaluation on {len(trainer.eval_dataset)} held-out lines works: loss {metrics.get('eval_loss')}")
        report["dryEvalLoss"] = metrics.get("eval_loss")

    req = gen_pool[0]
    stop_ids = C.stop_token_ids(tokenizer, model)
    C.prepare_for_generation(model)  # out of training mode, or the generation takes for ever
    t0 = time.time()
    result = C.generate_one(model, tokenizer, req["system"], req["user"], content_list, 700, False, stop_ids)
    seconds = time.time() - t0
    problems = C.answer_problems(result["answer"])
    print(f"\n===== Generation on {'held-out' if from_heldout else 'training'} line {req['id']} "
          f"(thinking off, {result['outputTokens']} tokens in {seconds:.1f} s) =====")
    print(result["answer"])
    print("===== reference answer =====")
    print(req.get("assistant") or req.get("reference"))
    print("=====")
    print("The generated answer is a valid comment." if not problems else
          "The generated answer is not a valid comment yet (normal after 4 steps): " + "; ".join(problems))
    if not result["finished"]:
        print("note: the answer hit the 700-token cap without an end-of-turn marker")

    tps = dry_tokens / train_seconds if train_seconds else 0
    peak = C.peak_memory_gb()
    report.update(peakMemory=peak, dryGeneration={"answer": result["answer"], "valid": not problems,
                                                  "outputTokens": result["outputTokens"], "seconds": round(seconds, 1)})
    with open(os.path.join(args.out, "dry-run.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    print(f"\nPeak GPU memory: {peak['reserved_gb']} GB reserved of {peak['gpu_total_gb']} GB "
          f"(the dry run used the {len(trainer.train_dataset)} longest lines)")
    if tps:
        hours = full_train_tokens * args.epochs / tps / 3600
        print(f"Training speed in the dry run: {tps:,.0f} tokens per second (includes start-up, so a little low).")
        print(f"Estimated time for the real run: {full_train_tokens:,} tokens x {args.epochs:g} epochs / {tps:,.0f} "
              f"tokens/s = about {hours:.1f} hours, plus evaluation.")
    print(f"Dry run complete. Report: {os.path.join(args.out, 'dry-run.json')}")


if __name__ == "__main__":
    main()
