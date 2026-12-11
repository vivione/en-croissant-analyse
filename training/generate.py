#!/usr/bin/env python3
"""Write a model's answers to a list of requests, with thinking off.

With --adapter: the fine-tuned model. Without it: the untrained base model,
loaded the same way (4-bit, same template, same prompt, same sampling), which
is the control for the blind comparison.

    python3 training/generate.py --requests data/eval-requests.jsonl --adapter out/pilot-1/adapter --out out/pilot-1/answers-tuned.jsonl
    python3 training/generate.py --requests data/eval-requests.jsonl --out out/pilot-1/answers-base.jsonl

The output is resumable: ids already in --out are skipped, and every answer
is written as soon as it is generated.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402  (standard library only at import time)


def parse_args(argv=None):
    p = argparse.ArgumentParser(
        description="Generate answers to coach requests with Gemma 4 (thinking off), with or without a LoRA adapter.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--requests", required=True, help="JSONL: each line has id and messages (system, user); an assistant message is ignored")
    p.add_argument("--out", required=True, help="JSONL to write (appended to; ids already there are skipped)")
    p.add_argument("--base", default=C.DEFAULT_BASE, help="base model, used when --adapter is not given")
    p.add_argument("--adapter", help="adapter folder from train.py (omit for the untrained base model)")
    p.add_argument("--max-new-tokens", type=int, default=700, help="cap on each answer, in tokens")
    p.add_argument("--max-seq-length", type=int, default=8192, help="longest prompt plus answer, in tokens")
    p.add_argument("--batch-size", type=int, default=4,
                   help="requests generated together (1 = one at a time); 16 fits an 80 GB GPU with "
                        "2,500-token prompts and was about three times faster than 4")
    p.add_argument("--no-batch-check", action="store_true",
                   help="generate in batches without first comparing the batched path with the one-at-a-time path")
    p.add_argument("--seed", type=int, default=3407, help="random seed for the sampling")
    p.add_argument("--limit", type=int, help="answer only the first N requests")
    p.add_argument("--compile", action="store_true",
                   help="leave PyTorch's compile step on (off by default: with it, Unsloth's generation failed "
                        "for this model on torch 2.14.1; without it generation is slower but works)")
    p.add_argument("--greedy", action="store_true",
                   help="always pick the most likely token (default: Gemma's recommended sampling, "
                        "temperature 1.0, top_p 0.95, top_k 64, what a server applies when the app sends no temperature)")
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if not args.compile:
        # Before torch is imported. On a GPU run (unsloth 2026.12.6, torch
        # 2.14.1) the compiled generation stopped with "cannot create weak
        # reference to '_Gemma4KVSharedSafeProxy' object"; with the compile
        # step off, the same run answered every request.
        os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
    try:
        requests = C.read_requests(args.requests)
    except (C.DataError, OSError) as e:
        C.fail(str(e))
    if args.limit:
        requests = requests[: args.limit]
    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    try:
        done = C.load_done_ids(args.out)
    except C.DataError as e:
        C.fail(str(e))
    todo = [r for r in requests if r["id"] not in done]
    print(f"{len(requests)} requests, {len(requests) - len(todo)} already answered in {args.out}, {len(todo)} to do")

    base = args.base
    if args.adapter:
        cfg_path = os.path.join(args.adapter, "adapter_config.json")
        if not os.path.isdir(args.adapter):
            C.fail(f"--adapter: {args.adapter} is not a folder")
        if os.path.exists(cfg_path):
            with open(cfg_path, encoding="utf-8") as fh:
                base = json.load(fh).get("base_model_name_or_path") or base
            if base != args.base:
                # Unsloth loads the base the adapter names; this only changes the label.
                print(f"note: adapter_config.json names the base {base}; it is recorded as the model label")
    model_label = {"base": base, "adapter": args.adapter}
    saved_template = None
    if args.adapter and os.path.exists(os.path.join(args.adapter, "template.json")):
        with open(os.path.join(args.adapter, "template.json"), encoding="utf-8") as fh:
            saved_template = json.load(fh)

    if todo:
        torch = C.require_cuda()
        torch.manual_seed(args.seed)
        torch.cuda.manual_seed_all(args.seed)
        model, tokenizer = load(args, torch)
        run(args, model, tokenizer, todo, model_label, saved_template)

    summarise(args.out, {r["id"] for r in requests})


def load(args, torch):
    try:
        torch._dynamo.config.recompile_limit = 64  # as in the notebook's install cell
    except Exception:
        pass
    from unsloth import FastModel
    from unsloth.chat_templates import get_chat_template

    if args.adapter:
        # As the notebook reloads a saved adapter.
        model, tokenizer = FastModel.from_pretrained(
            model_name=args.adapter,
            max_seq_length=args.max_seq_length,
            load_in_4bit=True,
        )
    else:
        # The control: the same base, loaded as train.py loads it.
        model, tokenizer = FastModel.from_pretrained(
            model_name=args.base,
            dtype=None,
            max_seq_length=args.max_seq_length,
            load_in_4bit=True,
            full_finetuning=False,
        )
    tokenizer = get_chat_template(tokenizer, chat_template="gemma-4-thinking")
    C.prepare_for_generation(model)
    return model, tokenizer


def check_template(tokenizer, first, saved_template):
    """Choose the message form and check the generation prompt; return (content_list, fingerprint).

    What must hold is the generation prompt itself: the system turn, thinking
    off, and (with an adapter) the same prompt train.py rendered, which it
    saved in template.json. That the prompt is also the start of a rendered
    training text is only a note here: with --adapter the tokenizer comes from
    the adapter folder and get_chat_template runs on an already swapped
    template, whose history rendering may differ while the prompt is the same.
    """
    probe_answer = first["reference"] or '{"headline":"x","explanation":"x","alternatives":[],"concepts":[]}'
    content_list, history_problems, notes = C.choose_prompt_form(tokenizer, first["system"], first["user"], probe_answer)
    if saved_template and saved_template.get("promptForm") in ("content-list", "string"):
        content_list = saved_template["promptForm"] == "content-list"
        notes = [n for n in notes if "string form is used" not in n]
    prompt = C.render_prompt_text(tokenizer, first["system"], first["user"], content_list)
    problems, prompt_notes = C.prompt_problems(prompt, first["system"])
    for n in prompt_notes:
        print("Template: " + n)
    other = [p for p in history_problems if p not in problems]
    if other:
        print("Template note (not a stop): the prompt is not the start of this tokenizer's own rendering of a "
              "training text: " + "; ".join(other))
    fingerprint = C.template_fingerprint(tokenizer, content_list)
    if saved_template:
        if fingerprint["probePrompt"] != saved_template.get("probePrompt"):
            problems.append("the generation prompt differs from the one train.py rendered (template.json in the "
                            f"adapter folder): now {fingerprint['probePrompt'][-120:]!r}, in training "
                            f"{str(saved_template.get('probePrompt'))[-120:]!r}")
        else:
            print("Template: the generation prompt is the one train.py rendered (template.json)")
    if problems:
        C.fail("the chat template check failed: " + "; ".join(problems) + "\nReport this output.")
    print(f"Template: {'content-list' if content_list else 'string'} message form; "
          f"probe prompt sha256 {fingerprint['probePromptSha256'][:16]} (the same in both answer files means the same prompt)")
    return content_list, fingerprint


def batch_agrees(model, tokenizer, todo, content_list, stop_ids) -> bool:
    """Does a batch generate what the one-at-a-time path would?

    The batch path (left padding, a plain tokenizer call) is not in the
    notebook; this catches a batch path that runs but answers differently.
    The shortest and the longest request are answered together, the pair that
    needs the most padding, and common.batch_agreement scores the result.
    """
    by_length = sorted(todo, key=lambda r: len(r["system"]) + len(r["user"]))
    pair = [(r["system"], r["user"]) for r in (by_length[0], by_length[-1])]
    ok, detail = C.batch_agreement_verdict(C.batch_agreement(model, tokenizer, pair, content_list, 50, stop_ids))
    print(f"Batch check, the answers of a batch scored one request at a time: {detail}")
    return ok


def run(args, model, tokenizer, todo, model_label, saved_template):
    import torch

    first = todo[0]
    content_list, fingerprint = check_template(tokenizer, first, saved_template)

    batch_size = max(1, args.batch_size)
    if batch_size > 1:
        same, detail = C.batch_matches_single(tokenizer, first["system"], first["user"], content_list)
        if not same:
            print(f"warning: the batch path tokenizes the prompt differently from the notebook path ({detail}); "
                  "generating one request at a time")
            batch_size = 1

    stop_ids = C.stop_token_ids(tokenizer, model)
    if batch_size > 1 and len(todo) >= 2 and not args.no_batch_check:
        try:
            agrees = batch_agrees(model, tokenizer, todo, content_list, stop_ids)
        except Exception as e:  # noqa: BLE001
            print(f"warning: the batch check itself failed ({type(e).__name__}: {str(e)[:200]})")
            agrees = False
            torch.cuda.empty_cache()
        if agrees:
            print("Batch check passed: generating in batches")
        else:
            print("warning: the batch check did not pass; generating one request at a time (the notebook's "
                  "path, many times slower). Stop the run and report the lines above "
                  "(training/README.md, \"If something goes wrong\")")
            batch_size = 1
    elif batch_size > 1 and len(todo) >= 2:
        print("warning: --no-batch-check: generating in batches without the batch check")
    # Longest first: batches of similar length waste less padding, and a
    # memory problem shows up at the start rather than after an hour.
    todo = sorted(todo, key=lambda r: -(len(r["system"]) + len(r["user"])))
    total, done, out_tokens, gen_seconds, failed = len(todo), 0, 0, 0.0, []

    with open(args.out, "a", encoding="utf-8") as fh:
        i = 0
        while i < total:
            chunk = todo[i: i + batch_size]
            t0 = time.time()
            results = None
            if len(chunk) > 1:
                try:
                    results = C.generate_batch(model, tokenizer, [(r["system"], r["user"]) for r in chunk],
                                               content_list, args.max_new_tokens, args.greedy, stop_ids)
                except Exception as e:  # noqa: BLE001 - anything: fall back rather than stop
                    print(f"warning: batch generation failed ({type(e).__name__}: {str(e)[:200]}); "
                          "continuing one request at a time")
                    batch_size = 1
                    torch.cuda.empty_cache()
                    chunk = chunk[:1]
                    t0 = time.time()
            if results is None:
                try:
                    results = [C.generate_one(model, tokenizer, chunk[0]["system"], chunk[0]["user"], content_list,
                                              args.max_new_tokens, args.greedy, stop_ids)]
                except Exception as e:  # noqa: BLE001
                    print(f"warning: request {chunk[0]['id']} failed ({type(e).__name__}: {str(e)[:200]}); "
                          "skipped, it will be tried again on the next run")
                    failed.append(chunk[0]["id"])
                    torch.cuda.empty_cache()
                    i += 1
                    continue
            seconds = time.time() - t0
            for req, res in zip(chunk, results):
                C.append_jsonl(fh, {
                    "id": req["id"],
                    "answer": res["answer"],
                    **C.answer_record(res["answer"]),
                    "promptTokens": res["promptTokens"],
                    "outputTokens": res["outputTokens"],
                    "seconds": round(seconds / len(chunk), 2),  # the batch's time, shared out
                    "finished": res["finished"],
                    "model": model_label,
                    "promptSha256": fingerprint["probePromptSha256"],
                })
                out_tokens += res["outputTokens"]
            gen_seconds += seconds
            done += len(chunk)
            i += len(chunk)
            print(f"{done}/{total} done, {out_tokens / max(gen_seconds, 1e-9):.1f} output tokens/s overall")

    if failed:
        print(f"{len(failed)} requests failed and were skipped; run the same command again to retry them")


def summarise(path: str, wanted: set[str]) -> None:
    total = valid = for_app = unfinished = 0
    prompts = set()
    if os.path.exists(path):
        for _, obj in C.iter_jsonl(path):
            if obj.get("id") not in wanted:
                continue
            total += 1
            record = C.answer_record(obj.get("answer", ""))
            valid += record["valid"]
            for_app += record["validForApp"]
            unfinished += not obj.get("finished", True)
            prompts.add(obj.get("promptSha256"))
    print(f"\n{path}: {total} of {len(wanted)} requests answered; {valid} answers are bare JSON with the four keys, "
          f"{for_app} would be accepted by the app (fences or text around the JSON allowed)"
          + (f"; {unfinished} hit --max-new-tokens" if unfinished else ""))
    if len(prompts) > 1:
        print(f"warning: the file mixes answers made with {len(prompts)} different prompts (promptSha256)")
    if total < len(wanted):
        sys.exit(1)


if __name__ == "__main__":
    main()
