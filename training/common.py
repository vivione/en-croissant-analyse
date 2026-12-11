"""Shared helpers for train.py and generate.py.

Everything at module level is standard library only, so that the self-test
(test_common.py) and `--help` run on a machine without torch or a GPU. The few
helpers that talk to the model or the tokenizer receive those objects as
arguments, or import torch inside the function.

The marker strings below come from Unsloth's Gemma 4 chat template
("gemma-4-thinking", unsloth/chat_templates.py) and the official
Gemma4_(31B)-Text notebook.
"""

from __future__ import annotations

import dataclasses
import hashlib
import inspect
import json
import math
import os
import re
import statistics
import sys
from typing import Any, Callable, Iterable

# The four keys of a comment, in the order the dataset writes them.
ANSWER_KEYS = ("headline", "explanation", "alternatives", "concepts")

# Strings of the Gemma 4 template (see the module docstring).
TURN_SYSTEM = "<|turn>system\n"
TURN_USER = "<|turn>user\n"
TURN_MODEL = "<|turn>model\n"
END_OF_TURN = "<turn|>"
EMPTY_THOUGHT = "<|channel>thought\n<channel|>"
THOUGHT_OPEN = "<|channel>"
THOUGHT_CLOSE = "<channel|>"
THINK_ON = "<|think|>"  # emitted in the system turn only when thinking is on
EOS_TEXT = "<eos>"

DEFAULT_BASE = "unsloth/gemma-4-31B-it"


class DataError(Exception):
    """A line of an input file is not what the scripts expect."""


# --------------------------------------------------------------------------
# The answer: one JSON object with the four keys
# --------------------------------------------------------------------------


def answer_problems(text: str) -> list[str]:
    """Return what is wrong with an answer; an empty list means it is fine.

    The same check is used on the training targets (train.py) and on the
    generated answers (generate.py).
    """
    if not isinstance(text, str) or not text.strip():
        return ["the answer is empty"]
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as e:
        return [f"the answer is not valid JSON ({e.msg} at character {e.pos})"]
    if not isinstance(obj, dict):
        return [f"the answer is JSON but not an object (it is a {type(obj).__name__})"]
    problems = []
    missing = [k for k in ANSWER_KEYS if k not in obj]
    extra = [k for k in obj if k not in ANSWER_KEYS]
    if missing:
        problems.append("missing keys: " + ", ".join(missing))
    if extra:
        problems.append("unexpected keys: " + ", ".join(extra))
    for key in ("headline", "explanation"):
        if key in obj and not isinstance(obj[key], str):
            problems.append(f'"{key}" is not a string')
    for key in ("alternatives", "concepts"):
        if key in obj and not isinstance(obj[key], list):
            problems.append(f'"{key}" is not a list')
    if isinstance(obj.get("alternatives"), list):
        if any(not isinstance(a, dict) for a in obj["alternatives"]):
            problems.append('an item of "alternatives" is not an object')
    if isinstance(obj.get("concepts"), list):
        if any(not isinstance(c, str) for c in obj["concepts"]):
            problems.append('an item of "concepts" is not a string')
    return problems


def is_valid_answer(text: str) -> bool:
    return not answer_problems(text)


# --------------------------------------------------------------------------
# Reading the JSONL files
# --------------------------------------------------------------------------


def iter_jsonl(path: str) -> Iterable[tuple[int, Any]]:
    """Yield (line number, parsed object) for every non-blank line.

    Raises DataError naming the file and the line when a line is not JSON.
    """
    name = os.path.basename(path)
    # utf-8-sig: a file saved with a byte-order mark (some Windows editors) still reads.
    with open(path, encoding="utf-8-sig") as fh:
        for number, line in enumerate(fh, start=1):
            if not line.strip():
                continue
            try:
                yield number, json.loads(line)
            except json.JSONDecodeError as e:
                raise DataError(f"{name} line {number}: not valid JSON ({e.msg})") from None


def _message_texts(obj: Any, where: str, roles: tuple[str, ...], allow_more: bool) -> list[str]:
    if not isinstance(obj, dict):
        raise DataError(f"{where}: the line is not a JSON object")
    messages = obj.get("messages")
    if not isinstance(messages, list):
        raise DataError(f'{where}: no "messages" list')
    if len(messages) < len(roles) or (not allow_more and len(messages) != len(roles)):
        raise DataError(
            f"{where}: expected {len(roles)} messages ({', '.join(roles)}), found {len(messages)}"
        )
    texts = []
    for i, role in enumerate(roles):
        m = messages[i]
        if not isinstance(m, dict) or m.get("role") != role:
            got = m.get("role") if isinstance(m, dict) else type(m).__name__
            raise DataError(f'{where}: message {i + 1} should have the role "{role}", found {got!r}')
        content = m.get("content")
        if not isinstance(content, str) or not content.strip():
            raise DataError(f'{where}: the "{role}" message has no text (content must be a non-empty string)')
        texts.append(content)
    return texts


def parse_example(obj: Any, where: str) -> dict:
    """Check one training line and return {id, system, user, assistant}."""
    system, user, assistant = _message_texts(obj, where, ("system", "user", "assistant"), False)
    problems = answer_problems(assistant)
    if problems:
        raise DataError(f"{where}: the assistant message is not a valid comment: " + "; ".join(problems))
    ident = obj.get("id")
    return {
        "id": str(ident) if ident is not None else where,
        "system": system,
        "user": user,
        "assistant": assistant,
    }


def read_examples(path: str) -> list[dict]:
    """Read train.jsonl or heldout.jsonl; stop at the first bad line."""
    name = os.path.basename(path)
    examples = [parse_example(obj, f"{name} line {n}") for n, obj in iter_jsonl(path)]
    if not examples:
        raise DataError(f"{name}: the file has no lines")
    return examples


def parse_request(obj: Any, where: str) -> dict:
    """Check one request line and return {id, system, user, reference}.

    A request has an id and messages starting with system and user. An
    assistant message, if present, is not part of the request: it is kept
    only as the reference answer (train.py prints it next to the generation).
    """
    system, user = _message_texts(obj, where, ("system", "user"), True)
    ident = obj.get("id")
    if not isinstance(ident, str) or not ident:
        raise DataError(f'{where}: no "id" (a non-empty string)')
    reference = None
    messages = obj["messages"]
    if len(messages) > 2:
        if len(messages) == 3 and isinstance(messages[2], dict) and messages[2].get("role") == "assistant":
            content = messages[2].get("content")
            # Only a non-empty string is kept; anything else is ignored, as the request says.
            reference = content if isinstance(content, str) and content.strip() else None
        else:
            raise DataError(f"{where}: after system and user only one assistant message may follow")
    return {"id": ident, "system": system, "user": user, "reference": reference}


def read_requests(path: str) -> list[dict]:
    name = os.path.basename(path)
    requests, seen = [], set()
    for n, obj in iter_jsonl(path):
        req = parse_request(obj, f"{name} line {n}")
        if req["id"] in seen:
            raise DataError(f'{name} line {n}: the id "{req["id"]}" appears twice')
        seen.add(req["id"])
        requests.append(req)
    if not requests:
        raise DataError(f"{name}: the file has no lines")
    return requests


def duplicate_ids(examples: list[dict]) -> list[str]:
    seen, dups = set(), []
    for ex in examples:
        if ex["id"] in seen:
            dups.append(ex["id"])
        seen.add(ex["id"])
    return dups


# --------------------------------------------------------------------------
# Conversations in the two forms the notebook uses
# --------------------------------------------------------------------------


def conversation(system: str, user: str, assistant: str | None = None, content_list: bool = False) -> list[dict]:
    """Messages for apply_chat_template.

    content_list=False: plain string content (the form of the training data).
    content_list=True: [{"type": "text", "text": ...}] content, the form of
    the notebook's inference cell.
    """

    def wrap(text: str) -> Any:
        return [{"type": "text", "text": text}] if content_list else text

    convo = [
        {"role": "system", "content": wrap(system)},
        {"role": "user", "content": wrap(user)},
    ]
    if assistant is not None:
        convo.append({"role": "assistant", "content": wrap(assistant)})
    return convo


def rendering_problems(full_text: str, prompt_text: str, system: str, answer: str) -> tuple[list[str], list[str]]:
    """Compare a rendered training text with the rendered generation prompt.

    full_text: the conversation with the answer, add_generation_prompt=False
    (what is trained). prompt_text: system and user only,
    add_generation_prompt=True (what is sent at generation). The prompt must
    be the exact start of the training text and be followed by the answer and
    the end-of-turn marker; otherwise the model would be asked, at
    generation, in a form it was not trained on.

    Returns (problems, notes). Problems mean: do not train.
    """
    problems, notes = [], []
    if not full_text.startswith(prompt_text):
        i = 0
        while i < min(len(full_text), len(prompt_text)) and full_text[i] == prompt_text[i]:
            i += 1
        problems.append(
            "the generation prompt is not the start of the training text; they differ at character "
            f"{i}: training text has {full_text[i:i + 60]!r}, prompt has {prompt_text[i:i + 60]!r}"
        )
    else:
        rest = full_text[len(prompt_text):]
        if not rest.startswith(answer):
            problems.append(
                "after the generation prompt the training text does not continue with the answer: "
                f"it continues with {rest[:80]!r}"
            )
        else:
            after = rest[len(answer):]
            if not after.startswith(END_OF_TURN) or after[len(END_OF_TURN):].strip():
                problems.append(
                    f"the answer in the training text is not followed by {END_OF_TURN!r} alone: {after[:80]!r}"
                )
    p_problems, p_notes = prompt_problems(prompt_text, system)
    return problems + p_problems, notes + p_notes


def prompt_problems(prompt_text: str, system: str) -> tuple[list[str], list[str]]:
    """Checks of the generation prompt alone: the system turn, thinking off.

    Thinking off is a requirement of the kit, so each of these is a problem,
    not a warning: '<|think|>' anywhere in the prompt (the template writes it
    into the system turn when thinking is on), or a prompt that does not end
    with the model-turn marker and the empty thought channel (what
    gemma-4-thinking renders with enable_thinking unset).
    """
    problems, notes = [], []
    probe = system.strip()[:80]
    if TURN_SYSTEM not in prompt_text or probe not in prompt_text:
        problems.append(f"the system message is not rendered as a {TURN_SYSTEM!r} turn")
    if THINK_ON in prompt_text:
        problems.append(f"the generation prompt contains {THINK_ON!r}: thinking is ON, the kit needs it off")
    if prompt_text.endswith(TURN_MODEL + EMPTY_THOUGHT):
        notes.append("the generation prompt ends with the empty thought channel: thinking is off")
    else:
        problems.append(
            "the generation prompt does not end with "
            f"{(TURN_MODEL + EMPTY_THOUGHT)!r} (it ends with {prompt_text[-60:]!r}), so thinking may not be off"
        )
    return problems, notes


# --------------------------------------------------------------------------
# The label mask
# --------------------------------------------------------------------------


def trained_segments(labels: list[int], ignore: int = -100) -> list[list[int]]:
    """Runs of consecutive label ids that are trained (not `ignore`)."""
    segments, current = [], []
    for x in labels:
        if x == ignore:
            if current:
                segments.append(current)
                current = []
        else:
            current.append(x)
    if current:
        segments.append(current)
    return segments


def end_tail_ok(tail: str, end_markers: Iterable[str] = ()) -> bool:
    """Is `tail` (what follows the first '<turn|>') only whitespace and end markers?

    TRL's SFTTrainer may append the tokenizer's end-of-sequence token to a
    text that does not already end with it, and Unsloth sets the Gemma 4 end
    marker to '<turn|>'. The rendered text ends with '<turn|>\n', so the
    trained part may end with '<turn|>\n<turn|>' or '<turn|>\n<eos>'. That
    extra token comes after the first '<turn|>', where generation stops, so
    it is harmless; any other text is not.
    """
    markers = sorted({m for m in (END_OF_TURN, EOS_TEXT, *end_markers) if m}, key=len, reverse=True)
    rest = tail
    while True:
        rest = rest.lstrip()
        if not rest:
            return True
        for m in markers:
            if rest.startswith(m):
                rest = rest[len(m):]
                break
        else:
            return False


def labels_match_column(batch_labels: list[int], column: list[int], ignore: int = -100) -> bool:
    """Are the labels of a collated batch row the dataset's labels, plus masked padding on one side?"""
    n, pad = len(column), len(batch_labels) - len(column)
    if pad < 0:
        return False
    right = batch_labels[:n] == column and all(x == ignore for x in batch_labels[n:])
    left = batch_labels[pad:] == column and all(x == ignore for x in batch_labels[:pad])
    return right or left


def trained_part_problems(
    segments_text: list[str], system: str, user: str, answer: str, end_markers: Iterable[str] = ()
) -> tuple[list[str], bool, str]:
    """Check the decoded trained part of one example.

    It must be one stretch: optionally the empty thought channel, then the
    answer, then the end-of-turn marker, followed by nothing but whitespace
    and end markers ('<turn|>', '<eos>', and `end_markers`, normally the
    tokenizer's eos_token), with nothing of the system or user message.
    Returns (problems, whether the empty thought channel is inside the
    trained part, what follows the first '<turn|>').
    """
    if not segments_text:
        return ["no token of this example is trained (everything is masked; was it cut at the length limit?)"], False, ""
    problems = []
    if len(segments_text) > 1:
        problems.append(f"the trained part has {len(segments_text)} separate stretches, expected one")
    text = segments_text[-1]
    thought_inside = text.startswith(EMPTY_THOUGHT)
    body = text[len(EMPTY_THOUGHT):] if thought_inside else text
    tail = ""
    if not body.startswith(answer):
        problems.append(f"the trained part does not start with the assistant answer: it starts with {text[:80]!r}")
    else:
        after = body[len(answer):]
        if not after.startswith(END_OF_TURN):
            problems.append(f"the trained part does not end with the answer then {END_OF_TURN!r}: it ends with {after[:80]!r}")
        else:
            tail = after[len(END_OF_TURN):]
            if not end_tail_ok(tail, end_markers):
                problems.append(
                    f"after the answer and {END_OF_TURN!r} the trained part has more than end markers: {tail[:80]!r}"
                )
    joined = "".join(segments_text)
    for marker in (TURN_SYSTEM, TURN_USER, TURN_MODEL):
        if marker in joined:
            problems.append(f"the trained part contains the turn marker {marker!r}")
    for role, content in (("system", system), ("user", user)):
        probe = content.strip()[:60]
        if probe and probe in joined:
            problems.append(f"the trained part contains text of the {role} message")
    return problems, thought_inside, tail


# --------------------------------------------------------------------------
# Generated answers
# --------------------------------------------------------------------------


def clean_answer(raw: str) -> tuple[str, bool]:
    """Turn the decoded new tokens into the answer text.

    Cuts at the first end-of-turn (or <eos>), drops padding, and drops a
    thought channel if the model opened one anyway (with thinking off it
    should not). Returns (answer, finished) where finished means an end
    marker was seen, so the answer was not cut by --max-new-tokens.
    """
    cut, finished = len(raw), False
    for marker in (END_OF_TURN, "<eos>"):
        i = raw.find(marker)
        if i != -1 and i < cut:
            cut, finished = i, True
    text = raw[:cut].replace("<pad>", "").strip()
    if text.startswith(THOUGHT_OPEN):
        close = text.find(THOUGHT_CLOSE)
        text = text[close + len(THOUGHT_CLOSE):] if close != -1 else ""
    return text.strip(), finished


_FENCE = re.compile(r"```[\w-]*")
_THINK_BLOCK = re.compile(r"<(think|thinking)>[\s\S]*?</\1>", re.IGNORECASE)
_THINK_CLOSE = re.compile(r"</think(?:ing)?>", re.IGNORECASE)
_THINK_OPEN = re.compile(r"<think(?:ing)?>", re.IGNORECASE)


def _strip_reasoning(text: str) -> str:
    """stripReasoning of src/review/coach/schema.ts, in Python."""
    out = _THINK_BLOCK.sub(" ", text)
    last_end = -1
    for m in _THINK_CLOSE.finditer(out):
        last_end = m.end()
    if last_end >= 0:
        out = out[last_end:]
    m = _THINK_OPEN.search(out)
    if m:
        out = out[: m.start()]
    return _FENCE.sub(" ", out)


def _top_level_objects(text: str) -> list[str]:
    """topLevelObjects of src/review/coach/schema.ts: balanced {...}, braces in strings ignored."""
    objects, depth, start, in_string, escaped = [], 0, -1, False, False
    for i, c in enumerate(text):
        if depth == 0:
            if c == "{":
                depth, start, in_string = 1, i, False
            continue
        if in_string:
            if escaped:
                escaped = False
            elif c == "\\":
                escaped = True
            elif c == '"':
                in_string = False
            continue
        if c == '"':
            in_string = True
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                objects.append(text[start: i + 1])
    return objects


def app_extract(text: str) -> dict | None:
    """The comment object the app would take from an answer, or None.

    Mirrors parseComment of src/review/coach/schema.ts (its JSON path, not
    its prose fallback): reasoning tags and markdown code fences are removed,
    then the last balanced top-level {...} that parses as a JSON object with
    a non-empty "headline" or "explanation" string is taken. An untrained
    model often wraps its JSON in ```json fences or adds a sentence before
    it; the app accepts that, and so does this check.
    """
    if not isinstance(text, str):
        return None
    for candidate in reversed(_top_level_objects(_strip_reasoning(text))):
        try:
            obj = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        if any(isinstance(obj.get(k), str) and _FENCE.sub(" ", obj[k]).strip() for k in ("headline", "explanation")):
            return obj
    return None


def answer_record(answer: str) -> dict:
    """The validity fields written next to each generated answer.

    valid: the whole answer is bare JSON with the four keys (what training
    teaches). validForApp: the app would accept it (app_extract). answerJson:
    the extracted object, re-serialised by the writer, so the two answer
    files look the same whatever wrapping each model used; judge this field.
    """
    obj = app_extract(answer)
    return {"valid": is_valid_answer(answer), "validForApp": obj is not None, "answerJson": obj}


def count_until_stop(ids: list[int], stop_ids: set[int], pad_id: int | None) -> int:
    """Number of generated tokens up to and including the first stop token."""
    n = 0
    for x in ids:
        if pad_id is not None and x == pad_id and x not in stop_ids:
            break
        n += 1
        if x in stop_ids:
            break
    return n


def load_done_ids(path: str) -> set[str]:
    """Ids already answered in an output file, repairing a cut last line.

    A crash can leave a last line without its newline. That line is removed
    so that the next answer starts on a line of its own.
    """
    if not os.path.exists(path):
        return set()
    with open(path, "rb") as fh:
        data = fh.read()
    if data and not data.endswith(b"\n"):
        keep = data.rfind(b"\n") + 1
        print(f"warning: the last line of {path} was cut off; it is removed and will be generated again")
        with open(path, "r+b") as fh:
            fh.truncate(keep)
        data = data[:keep]
    done = set()
    for number, line in enumerate(data.decode("utf-8").splitlines(), start=1):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            raise DataError(f"{os.path.basename(path)} line {number}: not valid JSON; fix or delete the file") from None
        if isinstance(obj, dict) and isinstance(obj.get("id"), str):
            done.add(obj["id"])
    return done


def append_jsonl(fh, obj: dict) -> None:
    fh.write(json.dumps(obj, ensure_ascii=False) + "\n")
    fh.flush()


# --------------------------------------------------------------------------
# Small numeric and environment helpers
# --------------------------------------------------------------------------


def length_stats(lengths: list[int]) -> dict:
    """min, median, 95th percentile (nearest rank), max, mean, total."""
    if not lengths:
        return {"count": 0}
    s = sorted(lengths)
    p95 = s[max(0, math.ceil(0.95 * len(s)) - 1)]
    return {
        "count": len(s),
        "min": s[0],
        "median": statistics.median(s),
        "p95": p95,
        "max": s[-1],
        "mean": round(sum(s) / len(s), 1),
        "total": sum(s),
    }


def format_stats(stats: dict) -> str:
    if not stats.get("count"):
        return "no examples"
    return (
        f"{stats['count']} examples: min {stats['min']}, median {stats['median']:g}, "
        f"95th percentile {stats['p95']}, max {stats['max']} tokens (total {stats['total']:,})"
    )


def keep_by_length(lengths: list[int], cap: int | None) -> tuple[list[int], list[int]]:
    """(indices kept, indices dropped) for an optional cap on the token length."""
    if not cap:
        return list(range(len(lengths))), []
    keep = [i for i, n in enumerate(lengths) if n <= cap]
    drop = [i for i, n in enumerate(lengths) if n > cap]
    return keep, drop


def trained_tokens_estimate(tokens_per_epoch: int, epochs: float, steps_run: int, total_steps: int) -> float:
    """Tokens processed by the steps actually run (a resumed run runs only part of them)."""
    if total_steps <= 0:
        return 0.0
    return tokens_per_epoch * epochs * max(0, steps_run) / total_steps


def checkpoint_step(path: str | None) -> int:
    m = re.search(r"checkpoint-(\d+)$", path or "")
    return int(m.group(1)) if m else 0


# The batch check of generate.py: how far the tokens a batch generates may be
# from what the one-at-a-time path finds most likely. Measured on an H100
# (unsloth 2026.12.6, 4-bit, 16-bit arithmetic), 50 tokens per request, the
# shorter request behind 743 padding tokens. Untrained model: 49 and 50
# tokens were the most likely one, the odd one 0.62 behind. A trained
# adapter: 48 of 49 and 49 of 50, the odd ones 0.12 behind. An earlier
# comparison of the two paths' predictions for the same tokens gave the same
# picture, also for a batch without any padding. That is rounding: the
# model's scores are 16-bit numbers, whose steps at their size are 0.12 to
# 0.25, so two close candidates can swap. A fault (padding on the wrong side,
# a cache that ignores the padding) gives tokens the other path finds
# unlikely, far beyond these limits.
BATCH_CHECK_MIN_AT_TOP = 0.9  # share of tokens that are also the most likely one at a time
BATCH_CHECK_MAX_MEAN_GAP = 0.1  # mean log-probability behind the most likely token
BATCH_CHECK_MAX_GAP = 2.0  # the same for the worst token


def batch_agreement_verdict(rows: list[dict]) -> tuple[bool, str]:
    """Does a batch generate what the one-at-a-time path would? (ok, the figures in words)

    rows: one per compared request, from batch_agreement: positions, atTop,
    gapMean, gapMax, padTokens.
    """
    if not rows:
        return False, "nothing was compared"
    ok, parts = True, []
    for r in rows:
        n = r["positions"]
        padding = f"{r.get('padTokens', 0)} padding tokens"
        if n <= 0:
            ok = False
            parts.append(f"a request with {padding}: an answer with no tokens")
            continue
        within = (
            r["atTop"] >= BATCH_CHECK_MIN_AT_TOP * n
            and r["gapMean"] <= BATCH_CHECK_MAX_MEAN_GAP
            and r["gapMax"] <= BATCH_CHECK_MAX_GAP
        )  # a comparison with "not a number" is false, so that fails too
        if not within:
            ok = False
        parts.append(
            f"a request with {padding}: {r['atTop']} of {n} tokens are the most likely one, the others "
            f"{r['gapMax']:.2f} behind it at most (on average over all tokens {r['gapMean']:.3f})"
        )
    return ok, "; ".join(parts)


def warmup_steps_for(n_examples: int, batch_size: int, grad_accum: int, epochs: float, ratio: float) -> tuple[int, int]:
    """(total optimisation steps, warm-up steps) for a warm-up given as a ratio."""
    per_epoch = max(1, math.ceil(n_examples / (batch_size * grad_accum)))
    total = max(1, math.ceil(per_epoch * epochs))
    warmup = math.ceil(ratio * total) if ratio > 0 else 0
    return total, warmup


def config_field_names(cls: type) -> set[str]:
    """Argument names a config class (SFTConfig) accepts, without guessing."""
    if dataclasses.is_dataclass(cls):
        return {f.name for f in dataclasses.fields(cls)}
    return set(inspect.signature(cls.__init__).parameters)


def last_checkpoint(folder: str) -> str | None:
    """The checkpoint-<step> folder with the highest step, or None."""
    if not os.path.isdir(folder):
        return None
    best, best_step = None, -1
    for name in os.listdir(folder):
        m = re.fullmatch(r"checkpoint-(\d+)", name)
        if m and os.path.isdir(os.path.join(folder, name)) and int(m.group(1)) > best_step:
            best, best_step = os.path.join(folder, name), int(m.group(1))
    return best


def package_versions(names: Iterable[str]) -> dict:
    from importlib import metadata

    out = {}
    for name in names:
        try:
            out[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            out[name] = None
    return out


def torchcodec_spec(torch_version: str | None) -> str:
    """The torchcodec requirement the notebook's install cell picks for a torch version."""
    try:
        tv = tuple(int(x) for x in torch_version.split("+")[0].split(".")[:2])
    except Exception:
        tv = (2, 11)
    return {
        (2, 11): "torchcodec>=0.11.0",
        (2, 10): "torchcodec==0.10.*",
        (2, 9): "torchcodec==0.9.*",
        (2, 8): "torchcodec==0.7.*",
        (2, 7): "torchcodec==0.5.*",
    }.get(tv, "torchcodec>=0.12.0" if tv >= (2, 12) else "torchcodec")


def fail(message: str, code: int = 1) -> None:
    print("\nSTOPPED: " + message, file=sys.stderr)
    sys.exit(code)


def require_cuda():
    """Import torch and stop with a plain message when there is no CUDA GPU."""
    try:
        import torch
    except ImportError:
        fail("torch is not installed. Run the install step of training/README.md first.")
    if not torch.cuda.is_available():
        fail(
            "no CUDA GPU was found. These scripts need an NVIDIA GPU with 80 GB (the pilot set's training "
            "peaked at 62 GB); "
            "run them on the rented machine, not on a laptop (see training/README.md)."
        )
    return torch


def peak_memory_gb() -> dict:
    import torch

    return {
        "reserved_gb": round(torch.cuda.max_memory_reserved() / 1024**3, 2),
        "allocated_gb": round(torch.cuda.max_memory_allocated() / 1024**3, 2),
        "gpu_total_gb": round(torch.cuda.get_device_properties(0).total_memory / 1024**3, 2),
    }


# --------------------------------------------------------------------------
# Model-side helpers (the objects come from Unsloth; nothing is imported here)
# --------------------------------------------------------------------------


# Not in the notebook, standard transformers/TRL/torch API, to check on the
# first GPU run (each is listed again in the report of the kit):
#   tok.convert_tokens_to_ids("<turn|>"), tok.eos_token / eos_token_id,
#   model.generation_config.eos_token_id, and generate(..., eos_token_id=[...],
#   do_sample=...) in stop_token_ids, sampling_kwargs and the generate helpers;
#   a plain tokenizer call with padding_side="left", padding=True and
#   add_special_tokens=False in generate_batch, batch_matches_single and
#   batch_agreement, and the plain forward call model(**inputs).logits there;
#   torch.cuda.max_memory_reserved/allocated and get_device_properties.


def text_tokenizer(tokenizer):
    """The plain tokenizer inside a processor, or the tokenizer itself.

    FastModel.from_pretrained may return a processor for Gemma 4 (a
    community report, not the notebook); the notebook calls apply_chat_template
    and decode on whatever it returns, and so do these scripts. Only the
    plain tokenizer call, padding_side and pad_token_id use this.
    """
    return getattr(tokenizer, "tokenizer", tokenizer)


def render_training_text(tokenizer, ex: dict) -> str:
    # The notebook's formatting_prompts_func, for one conversation.
    return tokenizer.apply_chat_template(
        conversation(ex["system"], ex["user"], ex["assistant"]), tokenize=False, add_generation_prompt=False
    )


def render_prompt_text(tokenizer, system: str, user: str, content_list: bool) -> str:
    return tokenizer.apply_chat_template(
        conversation(system, user, content_list=content_list), tokenize=False, add_generation_prompt=True
    )


def choose_prompt_form(tokenizer, system: str, user: str, answer: str) -> tuple[bool, list[str], list[str]]:
    """Pick the message form whose generation prompt matches the training text.

    The notebook trains on string content and generates with the content-list
    form. The content-list form is tried first; the string form is the
    fallback. Returns (content_list, problems, notes); problems are those of
    the content-list form when neither matches.
    """
    full = render_training_text(tokenizer, {"system": system, "user": user, "assistant": answer})
    first = None
    for content_list in (True, False):
        prompt = render_prompt_text(tokenizer, system, user, content_list)
        problems, notes = rendering_problems(full, prompt, system, answer)
        if not problems:
            if not content_list:
                notes.append("the content-list form did not match the training text; the string form is used")
            return content_list, [], notes
        if first is None:
            first = (problems, notes)
    return True, first[0], first[1]


# A fixed conversation whose rendered generation prompt train.py stores next
# to the adapter (template.json), so that generate.py can check it renders the
# same prompt, whichever tokenizer it loaded.
PROBE_SYSTEM = "Probe system message of the fine-tuning kit."
PROBE_USER = "Probe user message of the fine-tuning kit."


def template_fingerprint(tokenizer, content_list: bool) -> dict:
    """The rendered generation prompt of the probe conversation, and hashes."""
    prompt = render_prompt_text(tokenizer, PROBE_SYSTEM, PROBE_USER, content_list)
    template = getattr(tokenizer, "chat_template", None) or getattr(text_tokenizer(tokenizer), "chat_template", None)
    return {
        "promptForm": "content-list" if content_list else "string",
        "probePrompt": prompt,
        "probePromptSha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
        "chatTemplateSha256": hashlib.sha256(template.encode("utf-8")).hexdigest() if isinstance(template, str) else None,
    }


def stop_token_ids(tokenizer, model) -> set[int]:
    """Ids that end an answer: <turn|> and the configured end-of-sequence ids."""
    tok = text_tokenizer(tokenizer)
    ids = set()
    try:
        turn_id = tok.convert_tokens_to_ids(END_OF_TURN)
        if isinstance(turn_id, int) and turn_id != getattr(tok, "unk_token_id", None):
            ids.add(turn_id)
    except Exception:
        pass
    for source in (getattr(tok, "eos_token_id", None), getattr(getattr(model, "generation_config", None), "eos_token_id", None)):
        if isinstance(source, int):
            ids.add(source)
        elif isinstance(source, (list, tuple)):
            ids.update(x for x in source if isinstance(x, int))
    return ids


def prepare_for_generation(model) -> None:
    """Unsloth's switch from training to generation.

    FastModel.for_inference turns gradient checkpointing off and puts the
    key-value cache back, which preparing a model for training turns off.
    Without it, a generation right after training recomputes the whole prompt
    for every new token and recompiles the model again and again: on a first
    GPU run it had produced nothing after eight minutes. The notebook does not
    show this call; it is in the installed unsloth (models/vision.py).
    """
    try:
        from unsloth import FastModel

        FastModel.for_inference(model)
    except Exception as e:  # noqa: BLE001 - generation may still work, only slowly
        print(f"warning: FastModel.for_inference failed ({type(e).__name__}: {str(e)[:200]}); generating without it")


def sampling_kwargs(greedy: bool) -> dict:
    if greedy:
        return {"do_sample": False}
    # Recommended Gemma-4 settings, as in the notebook. do_sample=True makes
    # the sampling explicit in case the model's generation config says otherwise.
    return {"do_sample": True, "temperature": 1.0, "top_p": 0.95, "top_k": 64}


def _text_inputs(tokenizer, texts: list[str]) -> dict:
    """Token ids of rendered prompts, on the GPU, for model.generate.

    The rendered text already holds <bos> from the template, hence
    add_special_tokens=False. On a GPU run (unsloth 2026.12.6, transformers
    5.5.0) these ids were the exact start of the training ids, while the
    processor's own tokenizing path (apply_chat_template with tokenize=True)
    only takes the content-list message form, which renders the system turn
    with one more space than the training text. mm_token_type_ids is what the
    processor adds for a text-only prompt: all zeros.
    """
    import torch

    tok = text_tokenizer(tokenizer)
    enc = tok(texts, return_tensors="pt", padding=len(texts) > 1, add_special_tokens=False)
    inputs = {"input_ids": enc["input_ids"].to("cuda"), "attention_mask": enc["attention_mask"].to("cuda")}
    inputs["mm_token_type_ids"] = torch.zeros_like(inputs["input_ids"])
    return inputs


def _generate(model, inputs: dict, **kwargs):
    """model.generate; without mm_token_type_ids when the model does not take it."""
    import torch

    with torch.no_grad():
        try:
            return model.generate(**inputs, **kwargs)
        except (TypeError, ValueError) as e:
            if "mm_token_type_ids" not in str(e) or "mm_token_type_ids" not in inputs:
                raise
            rest = {k: v for k, v in inputs.items() if k != "mm_token_type_ids"}
            return model.generate(**rest, **kwargs)


def generate_one(model, tokenizer, system: str, user: str, content_list: bool, max_new_tokens: int, greedy: bool, stop_ids: set[int]) -> dict:
    """One request.

    With the content-list form this is the notebook's inference cell (plus the
    stop ids). With the string form, the form the training text is made of,
    the prompt is rendered to text and tokenized by the plain tokenizer: the
    processor cannot tokenize string content itself.
    """
    import torch

    tok = text_tokenizer(tokenizer)
    extra = {"eos_token_id": sorted(stop_ids)} if stop_ids else {}
    kwargs = dict(max_new_tokens=max_new_tokens, use_cache=True, **sampling_kwargs(greedy), **extra)
    if content_list:
        inputs = tokenizer.apply_chat_template(
            conversation(system, user, content_list=True),
            add_generation_prompt=True,  # Must add for generation
            return_tensors="pt",
            tokenize=True,
            return_dict=True,
        ).to("cuda")
        with torch.no_grad():
            outputs = model.generate(**inputs, **kwargs)
    else:
        inputs = _text_inputs(tokenizer, [render_prompt_text(tokenizer, system, user, False)])
        outputs = _generate(model, inputs, **kwargs)
    prompt_len = inputs["input_ids"].shape[1]
    new = outputs[0][prompt_len:].tolist()
    return _result(tokenizer, new, prompt_len, stop_ids, getattr(tok, "pad_token_id", None))


def generate_batch(model, tokenizer, prompts: list[tuple[str, str]], content_list: bool, max_new_tokens: int, greedy: bool, stop_ids: set[int]) -> list[dict]:
    """Several requests at once, left-padded.

    Decoder-only models continue from the last position of each row, so the
    padding has to be on the left: with right padding, the shorter prompts
    would end in pad tokens and the model would continue after the padding.
    """
    tok = text_tokenizer(tokenizer)
    tok.padding_side = "left"
    texts = [render_prompt_text(tokenizer, s, u, content_list) for s, u in prompts]
    inputs = _text_inputs(tokenizer, texts)
    extra = {"eos_token_id": sorted(stop_ids)} if stop_ids else {}
    outputs = _generate(model, inputs, max_new_tokens=max_new_tokens, use_cache=True, **sampling_kwargs(greedy), **extra)
    width = inputs["input_ids"].shape[1]
    results = []
    for row in range(len(prompts)):
        new = outputs[row][width:].tolist()
        prompt_tokens = int(inputs["attention_mask"][row].sum().item())
        results.append(_result(tokenizer, new, prompt_tokens, stop_ids, getattr(tok, "pad_token_id", None)))
    return results


def _forward_logits(model, inputs: dict):
    """One plain forward pass in 16-bit arithmetic, as generation runs; returns the logits."""
    import torch

    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    with torch.inference_mode(), torch.autocast("cuda", dtype=dtype):
        try:
            return model(**inputs).logits
        except (TypeError, ValueError) as e:
            if "mm_token_type_ids" not in str(e) or "mm_token_type_ids" not in inputs:
                raise
            return model(**{k: v for k, v in inputs.items() if k != "mm_token_type_ids"}).logits


def batch_agreement(model, tokenizer, pair: list[tuple[str, str]], content_list: bool, n_tokens: int, stop_ids: set[int]) -> list[dict]:
    """Score what a batch generates with the one-at-a-time path, for a few requests.

    The requests are answered together, greedily, for n_tokens tokens: the
    real batch path, with left padding and the cache. Then each prompt with
    the batch's answer goes through the model on its own, in one plain forward
    pass without padding, and every token the batch chose is compared with the
    token that pass finds most likely at that place.

    Comparing two greedy texts instead is too strict: a fine-tuned model often
    finds two words almost equally likely, and rounding (the arithmetic is
    16-bit) then decides between them differently in a batch, after which the
    two texts differ for good. On a GPU run with a trained adapter they parted
    after 160 characters, at a word whose two candidates were 0.12 apart.
    Scoring the batch's own tokens does not have that problem: a token chosen
    by rounding is still (almost) the most likely one.
    """
    import torch

    batched = generate_batch(model, tokenizer, pair, content_list, n_tokens, True, stop_ids)
    width = max(r["promptTokens"] for r in batched)
    rows = []
    for (system, user), res in zip(pair, batched):
        chosen = res["ids"]
        row = {"positions": len(chosen), "atTop": 0, "gapMean": float("nan"), "gapMax": float("nan"),
               "padTokens": width - res["promptTokens"]}
        rows.append(row)
        if not chosen:
            continue
        prompt = _text_inputs(tokenizer, [render_prompt_text(tokenizer, system, user, content_list)])["input_ids"]
        start = prompt.shape[1]
        ids = torch.cat([prompt, torch.tensor([chosen], dtype=prompt.dtype, device=prompt.device)], dim=1)
        inputs = {"input_ids": ids, "attention_mask": torch.ones_like(ids), "mm_token_type_ids": torch.zeros_like(ids)}
        logits = _forward_logits(model, inputs)
        # The logits at one position predict the next token: those of the
        # answer's tokens start at the last position of the prompt.
        logp = torch.log_softmax(logits[0, start - 1: start - 1 + len(chosen)].float(), dim=-1)
        best = logp.max(dim=-1).values
        gap = best - logp.gather(-1, ids[0, start:].unsqueeze(-1)).squeeze(-1)
        row.update(atTop=int((gap <= 0).sum().item()), gapMean=float(gap.mean().item()), gapMax=float(gap.max().item()))
        del logits, logp, best, gap
    torch.cuda.empty_cache()
    return rows


def _result(tokenizer, new_ids: list[int], prompt_tokens: int, stop_ids: set[int], pad_id) -> dict:
    raw = tokenizer.decode(new_ids, skip_special_tokens=False)
    answer, finished = clean_answer(raw)
    n = count_until_stop(new_ids, stop_ids, pad_id)
    if not finished and n < len(new_ids):
        finished = True  # stopped on a stop id whose text clean_answer does not know
    # ids: the generated tokens up to and including the stop token, for the batch check.
    return {"answer": answer, "finished": finished, "promptTokens": int(prompt_tokens), "outputTokens": n, "raw": raw,
            "ids": list(new_ids[:n])}


def batch_matches_single(tokenizer, system: str, user: str, content_list: bool) -> tuple[bool, str]:
    """Do the batch path (text then tokenizer) and the single-request path give the same ids?

    With the string form both paths tokenize the same rendered text, so there
    is nothing to compare; with the content-list form the single path is the
    processor's own tokenizing.
    """
    if not content_list:
        return True, ""
    tok = text_tokenizer(tokenizer)
    single = tokenizer.apply_chat_template(
        conversation(system, user, content_list=content_list),
        add_generation_prompt=True,
        return_tensors="pt",
        tokenize=True,
        return_dict=True,
    )["input_ids"][0].tolist()
    text = render_prompt_text(tokenizer, system, user, content_list)
    batch = tok([text], add_special_tokens=False)["input_ids"][0]
    batch = list(batch)
    if single == batch:
        return True, ""
    return False, f"notebook path {len(single)} tokens, batch path {len(batch)} tokens (first ids {single[:4]} vs {batch[:4]})"


if __name__ == "__main__":
    # `python3 training/common.py torchcodec-spec` prints the torchcodec
    # requirement for the installed torch, as the notebook's install cell does.
    if sys.argv[1:] == ["torchcodec-spec"]:
        try:
            from importlib import metadata

            version = metadata.version("torch")
        except Exception:
            version = None
        print(torchcodec_spec(version))
    else:
        print("usage: python3 training/common.py torchcodec-spec", file=sys.stderr)
        sys.exit(2)
