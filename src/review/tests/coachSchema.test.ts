import { expect, test } from "vitest";
import {
    COMMENT_SCHEMA,
    cleanText,
    parseComment,
    parseSummary,
    SUMMARY_SCHEMA,
} from "../coach/schema";

const ANSWER = {
    headline: "Ne5 drops the knight to a simple exchange.",
    explanation:
        "After 14...Nxe5 15. dxe5 your knight has to leave f6 and the attack on h2 is over. 14. e4 kept the centre.",
    alternatives: [{ move: "e4", idea: "Strikes at the centre while the knight stays on f3." }],
    concepts: ["centre", "piece activity"],
};

test("schemas carry no length or count keywords", () => {
    const text = JSON.stringify([COMMENT_SCHEMA, SUMMARY_SCHEMA]);
    expect(text).not.toMatch(/maxLength|minLength|maxItems|minItems/);
    expect(COMMENT_SCHEMA.required).toEqual([
        "headline",
        "explanation",
        "alternatives",
        "concepts",
    ]);
    expect(COMMENT_SCHEMA.additionalProperties).toBe(false);
    expect(SUMMARY_SCHEMA.required).toEqual(["summary", "takeaways"]);
    expect(SUMMARY_SCHEMA.additionalProperties).toBe(false);
});

test("cleanText collapses whitespace, removes fences and replaces braces", () => {
    expect(cleanText("  ```json\nA  {b}\n\n c```  ")).toBe("A (b) c");
});

test("valid JSON", () => {
    expect(parseComment(JSON.stringify(ANSWER), "deep")).toEqual(ANSWER);
});

test("JSON inside prose and inside a code fence", () => {
    const prose = `Here is my answer: ${JSON.stringify(ANSWER)} Hope it helps.`;
    expect(parseComment(prose, "deep")).toEqual(ANSWER);
    const fenced = `\`\`\`json\n${JSON.stringify(ANSWER, null, 2)}\n\`\`\``;
    expect(parseComment(fenced, "deep")).toEqual(ANSWER);
});

test("a <think> block before the JSON is removed", () => {
    const text = `<think>The knight on e5 is attacked {twice}. Let me write it.</think>\n${JSON.stringify(ANSWER)}`;
    expect(parseComment(text, "deep")).toEqual(ANSWER);
    const thinking = `<thinking>reasoning</thinking>${JSON.stringify(ANSWER)}`;
    expect(parseComment(thinking, "deep")).toEqual(ANSWER);
});

test("only a closing </think> before the JSON", () => {
    const text = `the model reasoned here {"headline": "draft"} and closed</think>${JSON.stringify(ANSWER)}`;
    expect(parseComment(text, "deep")).toEqual(ANSWER);
});

test("an unclosed <think> means the answer was cut inside the reasoning", () => {
    expect(parseComment("<think>Let me look at Nxe5 first, then", "deep")).toBeNull();
    expect(
        parseComment(`<think>draft: ${JSON.stringify({ ...ANSWER, headline: "Draft" })}`, "deep"),
    ).toBeNull();
});

test("a draft object in the reasoning and the final object after it: the final one wins", () => {
    const draft = JSON.stringify({ ...ANSWER, headline: "Draft headline." });
    const text = `Draft: ${draft}\nOn reflection the final answer is:\n${JSON.stringify(ANSWER)}`;
    expect(parseComment(text, "deep")?.headline).toBe(ANSWER.headline);
});

test("a tool call written as text is skipped", () => {
    const call = JSON.stringify({ name: "stockfish_probe", input: { from: "after", moves: [] } });
    expect(parseComment(`${JSON.stringify(ANSWER)}\n${call}`, "deep")).toEqual(ANSWER);
    expect(parseComment(call, "deep")).toBeNull();
});

test("alternatives given as strings are coerced; bad entries dropped; unknown keys ignored", () => {
    const parsed = parseComment(
        JSON.stringify({
            headline: "Fine move.",
            explanation: "It develops.",
            alternatives: ["Nc3", 42, { idea: "no move" }, { move: "Bb5" }],
            concepts: ["development", 7, ""],
            extra: true,
        }),
        "deep",
    );
    expect(parsed).toEqual({
        headline: "Fine move.",
        explanation: "It develops.",
        alternatives: [
            { move: "Nc3", idea: "" },
            { move: "Bb5", idea: "" },
        ],
        concepts: ["development"],
    });
});

test("missing alternatives and concepts become empty lists", () => {
    expect(parseComment('{"headline": "Good.", "explanation": "It works."}', "brief")).toEqual({
        headline: "Good.",
        explanation: "It works.",
        alternatives: [],
        concepts: [],
    });
});

test("only one of headline / explanation: it serves both roles", () => {
    const parsed = parseComment(
        '{"explanation": "After 14. e4 dxe4 the centre opens. White is better."}',
        "deep",
    );
    expect(parsed?.headline).toBe("After 14. e4 dxe4 the centre opens.");
    expect(parsed?.explanation).toBe("After 14. e4 dxe4 the centre opens. White is better.");
    const headlineOnly = parseComment('{"headline": "A solid developing move."}', "brief");
    expect(headlineOnly?.headline).toBe("A solid developing move.");
    expect(headlineOnly?.explanation).toBe("A solid developing move.");
    expect(parseComment('{"headline": "", "explanation": "  "}', "brief")).toBeNull();
});

test("plain text fallback", () => {
    const parsed = parseComment(
        "This move develops the knight. It also eyes e5 and d4 for later.",
        "brief",
    );
    expect(parsed).toEqual({
        headline: "This move develops the knight.",
        explanation: "It also eyes e5 and d4 for later.",
        alternatives: [],
        concepts: [],
    });
    expect(parseComment("A single sentence about 14. e4 here", "brief")).toEqual({
        headline: "A single sentence about 14. e4 here",
        explanation: "A single sentence about 14. e4 here",
        alternatives: [],
        concepts: [],
    });
});

test("cut-off JSON is never shown as prose", () => {
    const cut = JSON.stringify(ANSWER).slice(0, 80);
    expect(parseComment(cut, "deep")).toBeNull();
    // Even without the opening brace, the field names give the attempt away.
    expect(
        parseComment('"headline": "Ne5 drops the knight", "explanation": "After', "deep"),
    ).toBeNull();
});

test("plainText: false disables the prose fallback", () => {
    expect(
        parseComment("This move develops the knight.", "brief", { plainText: false }),
    ).toBeNull();
    // A complete object is still read from a cut-off turn.
    expect(parseComment(JSON.stringify(ANSWER), "deep", { plainText: false })).toEqual(ANSWER);
});

test("braces and quotes inside strings do not break the object", () => {
    const answer = {
        headline: 'The "quiet" move {really} works.',
        explanation: "Black's idea } is { stopped.",
        alternatives: [],
        concepts: [],
    };
    const parsed = parseComment(`noise ${JSON.stringify(answer)} more`, "deep");
    expect(parsed?.headline).toBe('The "quiet" move (really) works.');
    expect(parsed?.explanation).toBe("Black's idea ) is ( stopped.");
});

test("caps: 4 alternatives -> 3 for deep, 1 for brief; text lengths", () => {
    const alternatives = ["e4", "d4", "Nf3", "c4"].map((move) => ({ move, idea: "x" }));
    const answer = { ...ANSWER, alternatives, concepts: ["a", "b", "c", "d"] };
    expect(parseComment(JSON.stringify(answer), "deep")?.alternatives.map((a) => a.move)).toEqual([
        "e4",
        "d4",
        "Nf3",
    ]);
    expect(parseComment(JSON.stringify(answer), "brief")?.alternatives).toHaveLength(1);
    expect(parseComment(JSON.stringify(answer), "deep")?.concepts).toEqual(["a", "b", "c"]);

    const long = parseComment(
        JSON.stringify({
            headline: "word ".repeat(80),
            explanation: "This is a sentence. ".repeat(100),
            alternatives: [{ move: "e4", idea: "idea ".repeat(100) }],
            concepts: ["a very long concept name that goes on and on and on"],
        }),
        "deep",
    );
    expect(long).not.toBeNull();
    if (long === null) return;
    expect(long.headline.length).toBeLessThanOrEqual(200);
    expect(long.headline.endsWith("…")).toBe(true);
    expect(long.explanation.length).toBeLessThanOrEqual(1500);
    // Cut at a sentence boundary.
    expect(long.explanation.endsWith("sentence.…")).toBe(true);
    expect(long.alternatives[0].idea.length).toBeLessThanOrEqual(300);
    expect(long.concepts[0].length).toBeLessThanOrEqual(40);
});

test("move normalisation of alternatives", () => {
    const parsed = parseComment(
        JSON.stringify({
            ...ANSWER,
            alternatives: [
                { move: "14. e4!", idea: "" },
                { move: "14...Nxe5+", idea: "" },
                { move: " 15... O-O?! ", idea: "" },
                { move: "  ", idea: "empty" },
            ],
        }),
        "deep",
    );
    expect(parsed?.alternatives.map((a) => a.move)).toEqual(["e4", "Nxe5+", "O-O"]);
});

test("empty and broken answers -> null", () => {
    expect(parseComment("", "deep")).toBeNull();
    expect(parseComment("   \n ", "deep")).toBeNull();
    expect(parseComment('{"headline": "x", "explanation": }', "deep")).toBeNull();
    expect(parseComment("[1, 2, 3]", "deep")).toBeNull();
});

test("parseSummary: object, prose fallback, cut-off", () => {
    const summary = {
        summary: "You won a pawn in the opening. The game turned on move 22.",
        takeaways: ["Check every capture.", "", 3, "Develop first."],
    };
    expect(parseSummary(`<think>x</think>${JSON.stringify(summary)}`)).toEqual({
        text: summary.summary,
        takeaways: ["Check every capture.", "Develop first."],
    });
    const many = { summary: "s", takeaways: ["1", "2", "3", "4", "5", "6"] };
    expect(parseSummary(JSON.stringify(many))?.takeaways).toHaveLength(5);
    expect(parseSummary('{"summary": "", "takeaways": []}')).toBeNull();
    expect(parseSummary("White won a long game. Black never recovered.")).toEqual({
        text: "White won a long game. Black never recovered.",
        takeaways: [],
    });
    expect(parseSummary("White won a long game and Black", { plainText: false })).toBeNull();
    expect(parseSummary('{"summary": "White won a long')).toBeNull();
    expect(parseSummary('"summary": "White won a long')).toBeNull();
    expect(parseSummary("")).toBeNull();
});
