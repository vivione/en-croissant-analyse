// @vitest-environment node
import { expect, test } from "vitest";
import { COMMENT_SCHEMA, parseComment } from "@/review/coach/schema";
import type { CoachComment } from "@/review/types";
import { canonicalAnswer, tidiedByApp } from "./comments";

const COMMENT: CoachComment = {
    headline: 'Black plays "the Hedgehog" — and waits',
    explanation:
        "Après 14...Nbd7 le cavalier défend e5; a path like C:\\games\\opera.pgn must stay as it is. Größe, déjà vu.",
    alternatives: [
        { move: "Na5", idea: 'attacks the "bad" bishop — à la Fischer' },
        { move: "O-O", idea: "" },
    ],
    concepts: ["king safety", "tempo"],
};

test("the canonical answer has the schema's keys in order and reads back to the same comment", () => {
    const target = canonicalAnswer(COMMENT);
    expect(Object.keys(JSON.parse(target))).toEqual(Object.keys(COMMENT_SCHEMA.properties ?? {}));
    expect(parseComment(target, "deep")).toEqual(COMMENT);
    const brief = { ...COMMENT, alternatives: COMMENT.alternatives.slice(0, 1) };
    expect(parseComment(canonicalAnswer(brief), "brief")).toEqual(brief);
});

test("only the comment's own fields are written", () => {
    // A run file written by other code could carry more fields than the type names.
    const alternative = { move: "Na5", idea: "i", score: 1 };
    const extra: CoachComment = { ...COMMENT, alternatives: [alternative] };
    Object.assign(extra, { note: "not a field" });
    expect(JSON.parse(canonicalAnswer(extra))).toEqual({
        headline: COMMENT.headline,
        explanation: COMMENT.explanation,
        alternatives: [{ move: "Na5", idea: "i" }],
        concepts: COMMENT.concepts,
    });
});

test("an answer is tidied by the app when its JSON is not the comment kept", () => {
    expect(tidiedByApp(canonicalAnswer(COMMENT), COMMENT)).toBe(false);
    // Another key order or spacing is the same answer.
    const reordered = JSON.stringify(
        {
            concepts: COMMENT.concepts,
            alternatives: COMMENT.alternatives,
            explanation: COMMENT.explanation,
            headline: COMMENT.headline,
        },
        null,
        2,
    );
    expect(tidiedByApp(reordered, COMMENT)).toBe(false);
    const removed = JSON.stringify({
        ...COMMENT,
        alternatives: [...COMMENT.alternatives, { move: "Qxd1", idea: "wins the queen" }],
    });
    expect(tidiedByApp(removed, COMMENT)).toBe(true);
    expect(tidiedByApp(`\`\`\`json\n${canonicalAnswer(COMMENT)}\n\`\`\``, COMMENT)).toBe(true);
    expect(tidiedByApp("A plain answer.", COMMENT)).toBe(true);
});

test("a comment holding a reasoning tag still reads back to the same comment", () => {
    // The writer's answer had the tags JSON-escaped, so the app kept them as text.
    for (const raw of [
        '{"headline":"h","explanation":"Models write <\\/think> sometimes.","alternatives":[],"concepts":[]}',
        '{"headline":"h","explanation":"The tag \\u003cthink> here.","alternatives":[],"concepts":["\\u003cthinking>"]}',
    ]) {
        const kept = parseComment(raw, "brief");
        expect(kept?.explanation).toMatch(/<\/?think>/);
        if (kept === null) continue;
        const target = canonicalAnswer(kept);
        expect(target).not.toContain("<");
        expect(JSON.parse(target)).toEqual(kept);
        expect(parseComment(target, "brief")).toEqual(kept);
        expect(tidiedByApp(raw, kept)).toBe(false);
    }
});
