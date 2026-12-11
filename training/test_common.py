"""Self-test of the parts of the kit that need no GPU and no download.

    python3 -m unittest discover -s training -p 'test_*.py'
"""

from __future__ import annotations

import dataclasses
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common as C  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SMOKE = "/tmp/claude-0/s/394418656278/scratchpad/pilot/smoke/deliver/heldout.jsonl"

ANSWER = json.dumps(
    {"headline": "A slip.", "explanation": "It drops a pawn.", "alternatives": [{"move": "Nf3", "idea": "Develops."}], "concepts": ["development"]},
    ensure_ascii=False,
)
SYSTEM = "You are a chess coach. Explain one move from the facts given."
USER = "GAME: Example vs Example\nMOVE: 12. Qd2 (mistake)\nFEN: 8/8/8/8/8/8/8/8 w - - 0 1"


def line(**overrides) -> dict:
    obj = {
        "id": "g:23",
        "game": "g",
        "ply": 23,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": USER},
            {"role": "assistant", "content": ANSWER},
        ],
    }
    obj.update(overrides)
    return obj


def write_jsonl(folder: str, name: str, rows: list) -> str:
    path = os.path.join(folder, name)
    with open(path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write((r if isinstance(r, str) else json.dumps(r)) + "\n")
    return path


def fake_render(system: str, user: str, answer: str | None, *, thought_in_history=True, gen=False) -> str:
    """What the research says the 31B gemma-4-thinking template renders."""
    text = "<bos>" + C.TURN_SYSTEM + system + C.END_OF_TURN + "\n" + C.TURN_USER + user + C.END_OF_TURN + "\n"
    if answer is not None:
        text += C.TURN_MODEL + (C.EMPTY_THOUGHT if thought_in_history else "") + answer + C.END_OF_TURN + "\n"
    if gen:
        text += C.TURN_MODEL + C.EMPTY_THOUGHT
    return text


class AnswerCheck(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(C.answer_problems(ANSWER), [])
        self.assertTrue(C.is_valid_answer('{"headline":"h","explanation":"e","alternatives":[],"concepts":[]}'))

    def test_invalid(self):
        self.assertIn("not valid JSON", C.answer_problems("{nope")[0])
        self.assertIn("not an object", C.answer_problems("[1]")[0])
        self.assertIn("missing keys: concepts", C.answer_problems('{"headline":"h","explanation":"e","alternatives":[]}'))
        self.assertTrue(any("unexpected" in p for p in C.answer_problems(
            '{"headline":"h","explanation":"e","alternatives":[],"concepts":[],"x":1}')))
        self.assertTrue(any("not a list" in p for p in C.answer_problems(
            '{"headline":"h","explanation":"e","alternatives":"Nf3","concepts":[]}')))
        self.assertEqual(C.answer_problems("   "), ["the answer is empty"])
        # A fenced answer is not bare JSON (what training teaches) ...
        self.assertFalse(C.is_valid_answer("```json\n" + ANSWER + "\n```"))

    def test_app_extract_like_the_app(self):
        obj = json.loads(ANSWER)
        # ... but the app accepts fences, text around the JSON and reasoning tags.
        self.assertEqual(C.app_extract("```json\n" + ANSWER + "\n```"), obj)
        self.assertEqual(C.app_extract("Here is the comment:\n" + ANSWER + "\nHope it helps."), obj)
        self.assertEqual(C.app_extract("<think>draft {\"headline\": \"no\"}</think>" + ANSWER), obj)
        # The last acceptable object wins (a model that drafts puts its answer last).
        self.assertEqual(C.app_extract('{"headline": "first"} then ' + ANSWER), obj)
        self.assertEqual(C.app_extract(ANSWER + ' {"other": 1}'), obj)
        # Braces inside strings do not end the object.
        tricky = '{"headline": "a } b", "explanation": "x", "alternatives": [], "concepts": []}'
        self.assertEqual(C.app_extract(tricky)["headline"], "a } b")
        self.assertIsNone(C.app_extract('{"headline": "cut'))
        self.assertIsNone(C.app_extract('{"headline": "", "explanation": "  "}'))
        self.assertIsNone(C.app_extract("just prose"))
        self.assertIsNone(C.app_extract(None))

    def test_answer_record(self):
        rec = C.answer_record("```json\n" + ANSWER + "\n```")
        self.assertEqual((rec["valid"], rec["validForApp"]), (False, True))
        self.assertEqual(rec["answerJson"], json.loads(ANSWER))
        self.assertEqual(C.answer_record(ANSWER)["valid"], True)
        self.assertEqual(C.answer_record("nope"), {"valid": False, "validForApp": False, "answerJson": None})


class ReadingExamples(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def test_good_file_and_blank_lines(self):
        path = write_jsonl(self.dir.name, "train.jsonl", [line(), "", line(id="g:25")])
        rows = C.read_examples(path)
        self.assertEqual([r["id"] for r in rows], ["g:23", "g:25"])
        self.assertEqual(rows[0]["assistant"], ANSWER)

    def assertBad(self, rows, text, at="line 2"):
        path = write_jsonl(self.dir.name, "train.jsonl", rows)
        with self.assertRaises(C.DataError) as cm:
            C.read_examples(path)
        self.assertIn(f"train.jsonl {at}", str(cm.exception))
        self.assertIn(text, str(cm.exception))

    def test_bad_lines_are_named(self):
        self.assertBad([line(), "{not json"], "not valid JSON")
        self.assertBad([line(), line(messages=line()["messages"][:2])], "expected 3 messages")
        msgs = line()["messages"]
        self.assertBad([line(), line(messages=[msgs[1], msgs[0], msgs[2]])], 'role "system"')
        self.assertBad([line(), line(messages=[msgs[0], {"role": "user", "content": " "}, msgs[2]])], '"user" message has no text')
        self.assertBad([line(), line(messages=[msgs[0], msgs[1], {"role": "assistant", "content": "Hello"}])], "not a valid comment")
        self.assertBad([line(), line(messages=[msgs[0], msgs[1], {"role": "assistant", "content": ["x"]}])], "no text")

    def test_byte_order_mark(self):
        path = os.path.join(self.dir.name, "train.jsonl")
        with open(path, "w", encoding="utf-8-sig") as fh:
            fh.write(json.dumps(line()) + "\n")
        self.assertEqual(C.read_examples(path)[0]["id"], "g:23")

    def test_empty_file(self):
        path = write_jsonl(self.dir.name, "train.jsonl", [])
        with self.assertRaises(C.DataError):
            C.read_examples(path)

    def test_duplicates(self):
        self.assertEqual(C.duplicate_ids([{"id": "a"}, {"id": "b"}, {"id": "a"}]), ["a"])


class ReadingRequests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def test_assistant_is_reference_only(self):
        two = line(id="r2", messages=line()["messages"][:2])
        path = write_jsonl(self.dir.name, "req.jsonl", [line(id="r1"), two])
        reqs = C.read_requests(path)
        self.assertEqual(reqs[0]["reference"], ANSWER)
        self.assertIsNone(reqs[1]["reference"])
        self.assertEqual(reqs[1]["user"], USER)

    def test_reference_only_when_a_string(self):
        msgs = line()["messages"]
        for content in (["x"], {"a": 1}, "", "  ", None):
            path = write_jsonl(self.dir.name, "req.jsonl",
                               [line(id="r1", messages=[msgs[0], msgs[1], {"role": "assistant", "content": content}])])
            self.assertIsNone(C.read_requests(path)[0]["reference"])

    def test_duplicate_and_missing_id(self):
        path = write_jsonl(self.dir.name, "req.jsonl", [line(id="r1"), line(id="r1")])
        with self.assertRaises(C.DataError) as cm:
            C.read_requests(path)
        self.assertIn("appears twice", str(cm.exception))
        path = write_jsonl(self.dir.name, "req.jsonl", [line(id=None)])
        with self.assertRaises(C.DataError):
            C.read_requests(path)


class Rendering(unittest.TestCase):
    def test_conversation_forms(self):
        self.assertEqual(C.conversation("s", "u"), [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}])
        listed = C.conversation("s", "u", "a", content_list=True)
        self.assertEqual(listed[2], {"role": "assistant", "content": [{"type": "text", "text": "a"}]})

    def test_matching_render(self):
        full = fake_render(SYSTEM, USER, ANSWER)
        prompt = fake_render(SYSTEM, USER, None, gen=True)
        problems, notes = C.rendering_problems(full, prompt, SYSTEM, ANSWER)
        self.assertEqual(problems, [])
        self.assertIn("thinking is off", notes[0])

    def test_history_without_empty_thought_is_caught(self):
        full = fake_render(SYSTEM, USER, ANSWER, thought_in_history=False)
        prompt = fake_render(SYSTEM, USER, None, gen=True)
        problems, _ = C.rendering_problems(full, prompt, SYSTEM, ANSWER)
        self.assertTrue(problems and "not the start" in problems[0])

    def test_dropped_system_is_caught(self):
        full = fake_render(SYSTEM, USER, ANSWER).replace(C.TURN_SYSTEM + SYSTEM + C.END_OF_TURN + "\n", "")
        prompt = fake_render(SYSTEM, USER, None, gen=True).replace(C.TURN_SYSTEM + SYSTEM + C.END_OF_TURN + "\n", "")
        problems, _ = C.rendering_problems(full, prompt, SYSTEM, ANSWER)
        self.assertTrue(any("system message" in p for p in problems))

    def test_thinking_on_is_a_problem(self):
        full = fake_render(SYSTEM, USER, ANSWER).replace(C.TURN_SYSTEM, C.TURN_SYSTEM + C.THINK_ON + "\n")
        prompt = fake_render(SYSTEM, USER, None, gen=True).replace(C.TURN_SYSTEM, C.TURN_SYSTEM + C.THINK_ON + "\n")
        problems, _ = C.rendering_problems(full, prompt, SYSTEM, ANSWER)
        self.assertTrue(any("thinking is ON" in p for p in problems))

    def test_missing_empty_channel_is_a_problem(self):
        full = fake_render(SYSTEM, USER, ANSWER, thought_in_history=False)
        prompt = fake_render(SYSTEM, USER, None, gen=True)[: -len(C.EMPTY_THOUGHT)]
        problems, _ = C.rendering_problems(full, prompt, SYSTEM, ANSWER)
        self.assertEqual(len(problems), 1)
        self.assertIn("thinking may not be off", problems[0])
        self.assertEqual(C.prompt_problems(fake_render(SYSTEM, USER, None, gen=True), SYSTEM)[0], [])

    def test_template_fingerprint(self):
        class Tok:
            chat_template = "{{ messages }}"

            def apply_chat_template(self, convo, tokenize, add_generation_prompt):
                return fake_render(convo[0]["content"], convo[1]["content"], None, gen=add_generation_prompt)

        fp = C.template_fingerprint(Tok(), False)
        self.assertEqual(fp["promptForm"], "string")
        self.assertTrue(fp["probePrompt"].endswith(C.TURN_MODEL + C.EMPTY_THOUGHT))
        self.assertEqual(len(fp["probePromptSha256"]), 64)
        self.assertEqual(C.template_fingerprint(Tok(), False), fp)
        self.assertIsNotNone(fp["chatTemplateSha256"])

    def test_choose_prompt_form(self):
        class FakeTok:
            def __init__(self, list_ok):
                self.list_ok = list_ok

            def apply_chat_template(self, convo, tokenize, add_generation_prompt):
                assert tokenize is False
                listed = isinstance(convo[0]["content"], list)
                text = lambda c: c[0]["text"] if isinstance(c, list) else c  # noqa: E731
                s, u = text(convo[0]["content"]), text(convo[1]["content"])
                a = text(convo[2]["content"]) if len(convo) > 2 else None
                if listed and not self.list_ok:
                    s = s + " "  # a template that renders the list form differently
                return fake_render(s, u, a, gen=add_generation_prompt)

        self.assertEqual(C.choose_prompt_form(FakeTok(True), SYSTEM, USER, ANSWER)[:2], (True, []))
        form, problems, notes = C.choose_prompt_form(FakeTok(False), SYSTEM, USER, ANSWER)
        self.assertEqual((form, problems), (False, []))
        self.assertIn("string form is used", notes[-1])


class LabelMask(unittest.TestCase):
    def test_segments(self):
        self.assertEqual(C.trained_segments([-100, -100, 5, 6, -100, 7]), [[5, 6], [7]])
        self.assertEqual(C.trained_segments([-100]), [])

    def test_answer_only_both_variants(self):
        for prefix, inside in (("", False), (C.EMPTY_THOUGHT, True)):
            problems, got, tail = C.trained_part_problems([prefix + ANSWER + C.END_OF_TURN + "\n"], SYSTEM, USER, ANSWER)
            self.assertEqual(problems, [])
            self.assertEqual(got, inside)
            self.assertEqual(tail, "\n")

    def test_end_of_sequence_added_by_the_trainer_is_accepted(self):
        # TRL may append the tokenizer's eos (Unsloth's Gemma 4 eos is <turn|>).
        for tail in (C.END_OF_TURN + "\n" + C.END_OF_TURN, C.END_OF_TURN + "\n<eos>", C.END_OF_TURN + "<eos>",
                     C.END_OF_TURN, C.END_OF_TURN + "\n", C.END_OF_TURN + "\n<end>"):
            problems, _, rest = C.trained_part_problems([ANSWER + tail], SYSTEM, USER, ANSWER, ["<end>"])
            self.assertEqual(problems, [], tail)
        self.assertTrue(C.end_tail_ok("\n<turn|>\n<eos>  "))
        self.assertFalse(C.end_tail_ok("\nmore text"))
        self.assertFalse(C.end_tail_ok("<end>", []))
        # Anything else after <turn|> still stops the run.
        for tail in (C.END_OF_TURN + "\nextra", C.END_OF_TURN + "\n" + C.TURN_MODEL, "<eos>"):
            problems = C.trained_part_problems([ANSWER + tail], SYSTEM, USER, ANSWER)[0]
            self.assertTrue(problems, tail)

    def test_labels_match_column(self):
        col = [-100, -100, 5, 6, 7]
        self.assertTrue(C.labels_match_column(col, col))
        self.assertTrue(C.labels_match_column(col + [-100, -100], col))
        self.assertTrue(C.labels_match_column([-100] + col, col))
        # A collator that rebuilt the labels from input_ids: the request is trained.
        self.assertFalse(C.labels_match_column([1, 2, 5, 6, 7], col))
        self.assertFalse(C.labels_match_column(col[:3], col))
        self.assertFalse(C.labels_match_column(col + [9], col))

    def test_wrong_masks(self):
        def problems(texts):
            return C.trained_part_problems(texts, SYSTEM, USER, ANSWER)[0]

        self.assertTrue(problems([]))
        self.assertTrue(problems([ANSWER]))  # no end-of-turn: cut at the length limit
        self.assertTrue(problems([ANSWER[:-5]]))
        self.assertTrue(problems([USER + C.END_OF_TURN + "\n" + C.TURN_MODEL + ANSWER + C.END_OF_TURN]))
        self.assertTrue(problems([SYSTEM, ANSWER + C.END_OF_TURN]))
        self.assertTrue(problems([ANSWER + C.END_OF_TURN + "\n" + C.TURN_USER]))


class GeneratedAnswers(unittest.TestCase):
    def test_clean_answer(self):
        self.assertEqual(C.clean_answer(ANSWER + C.END_OF_TURN + "<pad><pad>"), (ANSWER, True))
        self.assertEqual(C.clean_answer(" " + ANSWER + "<eos>"), (ANSWER, True))
        self.assertEqual(C.clean_answer('{"headline": "cut'), ('{"headline": "cut', False))
        self.assertEqual(C.clean_answer("<|channel>thought\nlet me think<channel|>" + ANSWER + C.END_OF_TURN), (ANSWER, True))
        self.assertEqual(C.clean_answer("<|channel>thought\nnever closed"), ("", False))

    def test_count_until_stop(self):
        self.assertEqual(C.count_until_stop([1, 2, 99, 0, 0], {99}, 0), 3)
        self.assertEqual(C.count_until_stop([1, 2, 3], {99}, 0), 3)
        self.assertEqual(C.count_until_stop([1, 0, 0], {99}, 0), 1)

    def test_sampling(self):
        self.assertEqual(C.sampling_kwargs(True), {"do_sample": False})
        self.assertEqual(C.sampling_kwargs(False)["top_k"], 64)

    def test_resume_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "answers.jsonl")
            self.assertEqual(C.load_done_ids(path), set())
            with open(path, "w", encoding="utf-8") as fh:
                C.append_jsonl(fh, {"id": "a", "answer": "x"})
                fh.write('{"id": "b", "ans')  # cut off by a crash
            self.assertEqual(C.load_done_ids(path), {"a"})
            with open(path, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), '{"id": "a", "answer": "x"}\n')
            with open(path, "a", encoding="utf-8") as fh:
                fh.write("garbage\n")
            with self.assertRaises(C.DataError):
                C.load_done_ids(path)


class Helpers(unittest.TestCase):
    def test_length_stats(self):
        s = C.length_stats(list(range(1, 101)))
        self.assertEqual((s["min"], s["median"], s["p95"], s["max"], s["total"]), (1, 50.5, 95, 100, 5050))
        self.assertEqual(C.length_stats([7])["p95"], 7)
        self.assertIn("95th percentile", C.format_stats(s))

    def test_keep_by_length(self):
        self.assertEqual(C.keep_by_length([10, 50, 20], None), ([0, 1, 2], []))
        self.assertEqual(C.keep_by_length([10, 50, 20], 20), ([0, 2], [1]))

    def test_speed_after_resume(self):
        # 2 epochs of 1,000 tokens in 10 steps; a resume from step 6 runs 4 steps.
        self.assertEqual(C.trained_tokens_estimate(1000, 2, 4, 10), 800)
        self.assertEqual(C.trained_tokens_estimate(1000, 2, 10, 10), 2000)
        self.assertEqual(C.checkpoint_step("out/checkpoints/checkpoint-150"), 150)
        self.assertEqual(C.checkpoint_step(None), 0)

    def test_batch_agreement_verdict(self):
        def row(at_top, mean, n=50, top=0.13, pad=168):
            return {"positions": n, "atTop": at_top, "gapMean": mean, "gapMax": top, "padTokens": pad}

        # Figures of the size a GPU run showed: rounding only.
        ok, detail = C.batch_agreement_verdict([row(50, 0.0, top=0.0, pad=0), row(49, 0.012, top=0.62, pad=743)])
        self.assertTrue(ok)
        self.assertIn("49 of 50", detail)
        self.assertIn("743 padding tokens", detail)
        # At the limits.
        self.assertTrue(C.batch_agreement_verdict([row(45, 0.1, top=2.0)])[0])
        # Too few tokens at the top, too far behind on average, one token far behind.
        self.assertFalse(C.batch_agreement_verdict([row(50, 0.0), row(44, 0.0)])[0])
        self.assertFalse(C.batch_agreement_verdict([row(50, 0.1001)])[0])
        self.assertFalse(C.batch_agreement_verdict([row(49, 0.08, top=4.0)])[0])
        # An empty answer (also next to a good one), nothing compared, not a number.
        ok, detail = C.batch_agreement_verdict([row(50, 0.006), row(0, 0.0, n=0)])
        self.assertFalse(ok)
        self.assertIn("an answer with no tokens", detail)
        self.assertFalse(C.batch_agreement_verdict([])[0])
        self.assertFalse(C.batch_agreement_verdict([row(50, float("nan"))])[0])
        self.assertFalse(C.batch_agreement_verdict([row(50, 0.0, top=float("nan"))])[0])

    def test_warmup(self):
        self.assertEqual(C.warmup_steps_for(2000, 1, 8, 2, 0.05), (500, 25))
        self.assertEqual(C.warmup_steps_for(10, 1, 8, 1, 0.05), (2, 1))
        self.assertEqual(C.warmup_steps_for(10, 1, 8, 1, 0), (2, 0))

    def test_config_fields(self):
        @dataclasses.dataclass
        class Cfg:
            eval_strategy: str = "no"
            max_length: int = 1024

        self.assertEqual(C.config_field_names(Cfg), {"eval_strategy", "max_length"})

        class Old:
            def __init__(self, evaluation_strategy="no"):
                pass

        self.assertIn("evaluation_strategy", C.config_field_names(Old))

    def test_last_checkpoint(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertIsNone(C.last_checkpoint(os.path.join(d, "none")))
            for name in ("checkpoint-250", "checkpoint-500", "checkpoint-75", "other"):
                os.mkdir(os.path.join(d, name))
            self.assertTrue(C.last_checkpoint(d).endswith("checkpoint-500"))

    def test_torchcodec_spec(self):
        self.assertEqual(C.torchcodec_spec("2.11.0+cu128"), "torchcodec>=0.11.0")
        self.assertEqual(C.torchcodec_spec("2.8.0"), "torchcodec==0.7.*")
        self.assertEqual(C.torchcodec_spec("2.14.1"), "torchcodec>=0.12.0")
        self.assertEqual(C.torchcodec_spec("2.6.0"), "torchcodec")
        self.assertEqual(C.torchcodec_spec(None), "torchcodec>=0.11.0")


class SmokeFile(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(SMOKE), "smoke output not present")
    def test_smoke_heldout(self):
        examples = C.read_examples(SMOKE)
        self.assertGreater(len(examples), 0)
        for ex in examples:
            self.assertTrue(C.is_valid_answer(ex["assistant"]))
        requests = C.read_requests(SMOKE)
        self.assertEqual([r["id"] for r in requests], [e["id"] for e in examples])
        self.assertTrue(all(r["reference"] for r in requests))


class CommandLine(unittest.TestCase):
    def test_help_without_torch(self):
        for script in ("train.py", "generate.py"):
            res = subprocess.run([sys.executable, os.path.join(HERE, script), "--help"], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("--", res.stdout)

    def test_bad_data_stops_before_gpu(self):
        with tempfile.TemporaryDirectory() as d:
            path = write_jsonl(d, "train.jsonl", [line(), "{bad"])
            res = subprocess.run([sys.executable, os.path.join(HERE, "train.py"), "--train", path, "--out", os.path.join(d, "o")],
                                 capture_output=True, text=True)
            self.assertEqual(res.returncode, 1)
            self.assertIn("train.jsonl line 2", res.stderr)


if __name__ == "__main__":
    unittest.main()
