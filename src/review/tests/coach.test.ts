import { INITIAL_FEN } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { explainMove, summarizeGame } from "../coach/coach";
import {
    LlmError,
    type LlmConversationOptions,
    type LlmInput,
    type LlmProvider,
    type LlmToolCall,
    type LlmTurn,
} from "../coach/llm";
import { PROBE_TOOL, type ProbeInput, type ProbeOutcome } from "../coach/probe";
import {
    COACH_SYSTEM_PROMPT,
    correctionMessage,
    JSON_RETRY_MESSAGE,
    NO_PROBES_LEFT_MESSAGE,
    probeInputError,
    SUMMARY_SYSTEM_PROMPT,
    TRUNCATED_RETRY_MESSAGE,
    summaryCorrectionMessage,
} from "../coach/prompts";
import { COMMENT_SCHEMA, SUMMARY_SCHEMA } from "../coach/schema";
import { classifyMove } from "../classify";
import { defaultReviewOptions } from "../constants";
import {
    buildMoveDossier,
    type MoveDossier,
    renderMoveDossier,
    renderSummaryDossier,
    type SummaryDossier,
} from "../dossier";
import { ReviewAbortError } from "../errors";
import { analysedPosition, buildReviewGame, parsePosition, positionFen } from "../game";
import { emptyCounts } from "../stats";
import type {
    CoachOptions,
    CoachTier,
    EngineLine,
    EngineScore,
    LlmUsage,
    MoveReview,
    PositionAnalysis,
} from "../types";

// ---------------------------------------------------------------------------------------------
// Fixture: Two Knights Defence, ply 10 (5...Nxd5) runs into the Fried Liver.
// ---------------------------------------------------------------------------------------------

function pv(fen: string, moves: string, score: EngineScore, multipv: number): EngineLine {
    const pos = parsePosition(fen);
    const uci = moves.split(" ").map((san) => {
        const move = parseSan(pos, san) as NormalMove;
        pos.play(move);
        return makeUci(move);
    });
    return { multipv, depth: 18, score, uci };
}

const cp = (value: number): EngineScore => ({ type: "cp", value });

function friedLiver(tier: CoachTier): MoveDossier {
    const game = buildReviewGame(
        INITIAL_FEN,
        "e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Nxd5 Nxf7".split(" "),
        { white: "alice", black: "bob", result: "1-0" },
    );
    const positions: (PositionAnalysis | null)[] = [...game.plies.map(() => null), null];
    const at = (index: number, lines: [string, EngineScore][]) => {
        const fen = positionFen(game, index);
        positions[index] = analysedPosition(
            index,
            fen,
            lines.map(([moves, score], k) => pv(fen, moves, score, k + 1)),
        );
    };
    at(9, [
        ["Na5 Bb5+ c6 dxc6 bxc6 Be2 h6 Nf3 e4 Ne5", cp(20)],
        ["b5 Bf1 Nd4 c3 Nxd5 Bxb5+ Bd7", cp(40)],
        ["Nd4 c3 b5 Bf1 Nxd5 cxd4 Qxg5", cp(45)],
    ]);
    at(10, [["Nxf7 Kxf7 Qf3+ Ke6 Nc3 Ncb4 a3 Nxc2+ Kd1 Nxa1", cp(180)]]);
    const moves: (MoveReview | null)[] = [...game.plies.map(() => null), null];
    moves[10] = classifyMove({
        ply: game.plies[9],
        before: positions[9] as PositionAnalysis,
        after: positions[10] as PositionAnalysis,
        previousPly: game.plies[8],
        previous: null,
        isBook: false,
        opening: null,
    });
    return buildMoveDossier({
        game,
        positions,
        moves,
        ply: 10,
        tier,
        language: "English",
        perspective: "black",
        opening: "Two Knights Defense",
    });
}

// ---------------------------------------------------------------------------------------------
// Fake provider and probe
// ---------------------------------------------------------------------------------------------

type Step = (input: LlmInput, signal?: AbortSignal) => LlmTurn | Error | Promise<LlmTurn>;

interface Fake {
    provider: LlmProvider;
    inputs: LlmInput[];
    options: LlmConversationOptions[];
}

function fakeProvider(steps: Step[]): Fake {
    const inputs: LlmInput[] = [];
    const options: LlmConversationOptions[] = [];
    const provider: LlmProvider = {
        id: "fake",
        model: "fake-default",
        startConversation(conversationOptions) {
            options.push(conversationOptions);
            let next = 0;
            return {
                async send(input, signal) {
                    inputs.push(input);
                    const step = steps[next++];
                    if (step === undefined) throw new Error(`no scripted turn ${next}`);
                    const result = await step(input, signal);
                    if (result instanceof Error) throw result;
                    return result;
                },
            };
        },
    };
    return { provider, inputs, options };
}

const USAGE: LlmUsage = {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 800,
    cacheWriteTokens: 50,
    requests: 1,
};

function turn(text: string, extra: Partial<LlmTurn> = {}): LlmTurn {
    return { text, toolCalls: [], stop: "end", usage: USAGE, model: "fake-model-1", ...extra };
}

function calls(...list: [string, string, unknown][]): LlmTurn {
    return turn("", {
        stop: "tool_use",
        toolCalls: list.map(([id, name, input]): LlmToolCall => ({ id, name, input })),
    });
}

const reply =
    (value: LlmTurn | Error): Step =>
    () =>
        value;

function answer(
    explanation: string,
    alternatives = [{ move: "Na5", idea: "Hits the Bc4 bishop." }],
) {
    return JSON.stringify({
        headline: "A natural recapture that walks into an attack.",
        explanation,
        alternatives,
        concepts: ["king safety"],
    });
}

const GOOD = answer("5...Nxd5 walks into 6. Nxf7! Kxf7 7. Qf3+, and your king must go to e6.");
const ONE_UNVERIFIED = answer("5...Bg4 was the move; now 6. Nxf7 Kxf7 7. Qf3+ wins.");
const TWO_UNVERIFIED = answer("5...Bg4 or 5...Qe7 were the moves; now 6. Nxf7 wins.");

function coachOptions(patch: Partial<CoachOptions> = {}): CoachOptions {
    return { ...defaultReviewOptions().coach, ...patch };
}

function okProbe(
    known: string[],
    result = "Played from the position after 5... Nxd5: ...",
): {
    probe: (input: ProbeInput) => Promise<ProbeOutcome>;
    seen: ProbeInput[];
} {
    const seen: ProbeInput[] = [];
    return {
        seen,
        probe: async (input) => {
            seen.push(input);
            const ok = !input.moves.includes("Bxf9");
            return {
                record: {
                    from: input.from,
                    moves: input.moves,
                    ok,
                    result: ok ? result : 'Illegal move "Bxf9" (item 1 of the list).',
                },
                knownMoves: ok ? known : [],
            };
        },
    };
}

async function rejection(promise: Promise<unknown>): Promise<LlmError> {
    const error = await promise.then(
        () => null,
        (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(LlmError);
    return error as LlmError;
}

// ---------------------------------------------------------------------------------------------
// explainMove
// ---------------------------------------------------------------------------------------------

test("plain answer: one turn, conversation options, result and transcript", async () => {
    const dossier = friedLiver("deep");
    const fake = fakeProvider([reply(turn(GOOD))]);
    const { probe } = okProbe([]);
    const result = await explainMove({
        provider: fake.provider,
        dossier,
        options: coachOptions(),
        probe,
    });

    expect(fake.options).toEqual([
        {
            system: COACH_SYSTEM_PROMPT,
            tools: [PROBE_TOOL],
            output: { name: "move_comment", schema: COMMENT_SCHEMA },
            effort: "medium",
            maxOutputTokens: 12000,
        },
    ]);
    expect(fake.inputs).toEqual([{ user: renderMoveDossier(dossier) }]);
    expect(result.comment.headline).toBe("A natural recapture that walks into an attack.");
    expect(result.comment.alternatives).toEqual([{ move: "Na5", idea: "Hits the Bc4 bishop." }]);
    expect(result.unverified).toEqual([]);
    expect(result.probes).toEqual([]);
    expect(result.usage).toEqual(USAGE);
    expect(result.model).toBe("fake-model-1");
    expect(result.transcript).toEqual({
        ply: 10,
        tier: "deep",
        system: COACH_SYSTEM_PROMPT,
        user: renderMoveDossier(dossier),
        userWithChecks: null,
        answer: GOOD,
        probes: [],
        model: "fake-model-1",
        usage: USAGE,
    });
});

test("the model falls back to the provider's name when turns do not report one", async () => {
    const fake = fakeProvider([reply(turn(GOOD, { model: null }))]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("brief"),
        options: coachOptions(),
    });
    expect(result.model).toBe("fake-default");
    expect(result.transcript.model).toBe("fake-default");
});

test("tool call -> result -> answer; probe moves back the answer", async () => {
    const dossier = friedLiver("deep");
    const { probe, seen } = okProbe(["Bg4", "Qe2"], "Probe result line 1\nProbe result line 2");
    const fake = fakeProvider([
        reply(calls(["c1", "stockfish_probe", { from: "before", moves: ["Bg4"] }])),
        reply(turn(ONE_UNVERIFIED)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier,
        options: coachOptions(),
        probe,
    });

    expect(seen).toEqual([{ from: "before", moves: ["Bg4"] }]);
    expect(fake.inputs[1]).toEqual({
        toolResults: [
            { id: "c1", content: "Probe result line 1\nProbe result line 2", isError: false },
        ],
    });
    expect(result.unverified).toEqual([]);
    expect(result.probes).toEqual([
        {
            from: "before",
            moves: ["Bg4"],
            ok: true,
            result: "Probe result line 1\nProbe result line 2",
        },
    ]);
    expect(result.usage.requests).toBe(2);
    expect(result.transcript.userWithChecks).toBe(renderMoveDossier(dossier, result.probes));
    expect(result.transcript.userWithChecks).toContain(
        "EXTRA ENGINE CHECKS\n- Probe result line 1 / Probe result line 2",
    );
    expect(result.transcript.answer).toBe(ONE_UNVERIFIED);
});

test("every call of a turn is answered in one send; budget counts only successful probes", async () => {
    const dossier = friedLiver("deep");
    const { probe, seen } = okProbe(["Bg4"]);
    const fake = fakeProvider([
        reply(
            calls(
                ["a", "stockfish_probe", { from: "after", moves: ["Bxf9"] }],
                ["b", "stockfish_probe", { from: "sideways", moves: [] }],
                ["c", "web_search", { query: "fried liver" }],
                ["d", "stockfish_probe", { from: "before", moves: ["Bg4"] }],
            ),
        ),
        reply(calls(["e", "stockfish_probe", { from: "before", moves: ["Na5"] }])),
        reply(turn(GOOD)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier,
        options: coachOptions({ maxProbes: 1 }),
        probe,
    });

    expect(fake.inputs[1]).toEqual({
        toolResults: [
            { id: "a", content: 'Illegal move "Bxf9" (item 1 of the list).', isError: true },
            { id: "b", content: probeInputError({ from: "sideways", moves: [] }), isError: true },
            { id: "c", content: 'Unknown tool "web_search".', isError: true },
            { id: "d", content: "Played from the position after 5... Nxd5: ...", isError: false },
        ],
    });
    // The failed probe did not use the budget of one; the successful one did.
    expect(fake.inputs[2]).toEqual({
        toolResults: [{ id: "e", content: NO_PROBES_LEFT_MESSAGE, isError: true }],
    });
    expect(seen.map((input) => input.moves)).toEqual([["Bxf9"], ["Bg4"]]);
    expect(result.probes.map((record) => record.ok)).toEqual([false, true]);
    expect(result.unverified).toEqual([]);
});

test("a probe that throws something other than an abort becomes an error result", async () => {
    const fake = fakeProvider([
        reply(calls(["a", "stockfish_probe", { from: "after", moves: [] }])),
        reply(turn(GOOD)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
        probe: async () => {
            throw new Error("engine path /secret/stockfish missing");
        },
    });
    expect(fake.inputs[1]).toEqual({
        toolResults: [{ id: "a", content: "The engine check failed.", isError: true }],
    });
    expect(result.probes).toEqual([]);
});

test("JSON retry once, then success", async () => {
    const fake = fakeProvider([reply(turn("Sure! {broken json")), reply(turn(GOOD))]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(fake.inputs[1]).toEqual({ user: JSON_RETRY_MESSAGE });
    expect(result.transcript.answer).toBe(GOOD);
    expect(result.usage.requests).toBe(2);
});

test("JSON retry once, then error", async () => {
    const fake = fakeProvider([reply(turn("{nope")), reply(turn("{still not it"))]);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
        }),
    );
    expect(error.kind).toBe("invalid_response");
    expect(fake.inputs).toHaveLength(2);
});

test("cut-off answer -> truncation retry (also for cut-off prose)", async () => {
    const fake = fakeProvider([
        reply(turn(GOOD.slice(0, 60), { stop: "max_tokens" })),
        reply(turn(GOOD)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(fake.inputs[1]).toEqual({ user: TRUNCATED_RETRY_MESSAGE });
    expect(result.transcript.answer).toBe(GOOD);

    const prose = fakeProvider([
        reply(turn("The knight recapture looks natural but", { stop: "max_tokens" })),
        reply(turn(GOOD)),
    ]);
    await explainMove({
        provider: prose.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(prose.inputs[1]).toEqual({ user: TRUNCATED_RETRY_MESSAGE });
});

test("correction retry once: a clean second answer is taken", async () => {
    const dossier = friedLiver("deep");
    const badAlternative = answer("5...Bg4 was the move.", [
        { move: "h6", idea: "Kicks the knight." },
    ]);
    const fake = fakeProvider([reply(turn(badAlternative)), reply(turn(GOOD))]);
    const result = await explainMove({ provider: fake.provider, dossier, options: coachOptions() });
    expect(fake.inputs[1]).toEqual({ user: correctionMessage(["Bg4"], ["h6"]) });
    expect((fake.inputs[1] as { user: string }).user).toBe(
        "These moves in your answer are not in the request or in your engine checks, or cannot be played at the move number you wrote before them (14. is White's move, 14... is Black's): Bg4. These alternatives are not among the engine's best moves for the position: h6. Rewrite your answer so that it mentions only moves that appear in the request or in your engine checks, with alternatives taken from the engine's best moves. Answer with the JSON object only.",
    );
    expect(result.unverified).toEqual([]);
    expect(result.transcript.answer).toBe(GOOD);
});

test("correction retry once: the better answer is kept, a tie goes to the later one", async () => {
    const worse = fakeProvider([reply(turn(ONE_UNVERIFIED)), reply(turn(TWO_UNVERIFIED))]);
    const kept = await explainMove({
        provider: worse.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(kept.unverified).toEqual(["Bg4"]);
    expect(kept.transcript.answer).toBe(ONE_UNVERIFIED);
    expect(kept.usage.requests).toBe(2);

    const tie = answer("5...Qe7 was the move; now 6. Nxf7 wins.");
    const same = fakeProvider([reply(turn(ONE_UNVERIFIED)), reply(turn(tie))]);
    const later = await explainMove({
        provider: same.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(later.unverified).toEqual(["Qe7"]);
    expect(later.transcript.answer).toBe(tie);
});

test("only one retry message per move: a JSON retry uses it up", async () => {
    const fake = fakeProvider([reply(turn("{oops")), reply(turn(ONE_UNVERIFIED))]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(fake.inputs).toHaveLength(2);
    expect(result.unverified).toEqual(["Bg4"]);
});

test("after a correction, any failure of the second turn still returns the first answer", async () => {
    const { probe, seen } = okProbe([]);
    const failures: [string, Step[]][] = [
        ["unreadable", [reply(turn("I cannot format that {"))]],
        ["prose", [reply(turn("Understood. Here is the corrected answer without those moves."))]],
        ["refused", [reply(turn("", { stop: "refusal" }))]],
        ["cut off", [reply(turn(GOOD.slice(0, 50), { stop: "max_tokens" }))]],
        [
            "cut-off tool call",
            [
                reply({
                    ...calls(["x", "stockfish_probe", { from: "after", moves: ["Nxf7"] }]),
                    stop: "max_tokens",
                }),
            ],
        ],
        ["rate limited", [reply(new LlmError("rate_limit", "Rate limit reached.", 429))]],
        ["foreign error", [reply(new TypeError("fetch failed"))]],
        [
            "turn limit",
            Array.from({ length: 10 }, (_, i) =>
                reply(calls([`t${i}`, "stockfish_probe", { from: "nowhere", moves: [] }])),
            ),
        ],
    ];
    for (const [name, second] of failures) {
        const fake = fakeProvider([reply(turn(ONE_UNVERIFIED)), ...second]);
        const result = await explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            probe,
        });
        expect({ name, unverified: result.unverified, answer: result.transcript.answer }).toEqual({
            name,
            unverified: ["Bg4"],
            answer: ONE_UNVERIFIED,
        });
        expect(result.comment.explanation).toContain("5...Bg4");
    }
    expect(seen).toEqual([]);
});

test("refusal without a kept answer -> LlmError refusal", async () => {
    const fake = fakeProvider([reply(turn("", { stop: "refusal" }))]);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
        }),
    );
    expect(error.kind).toBe("refusal");
});

test("max_tokens with tool calls -> error, and no probe is run", async () => {
    const { probe, seen } = okProbe([]);
    const fake = fakeProvider([
        reply({
            ...calls(["x", "stockfish_probe", { from: "after", moves: ["Nxf7"] }]),
            stop: "max_tokens",
        }),
    ]);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            probe,
        }),
    );
    expect(error.kind).toBe("invalid_response");
    expect(error.message).toBe("The model ran out of output tokens.");
    expect(seen).toEqual([]);
});

test("turn limit: maxProbes + 4 turns, then an error", async () => {
    const { probe } = okProbe(["Nxf7"]);
    const steps = Array.from({ length: 20 }, (_, i) =>
        reply(calls([`t${i}`, "stockfish_probe", { from: "after", moves: ["Nxf7"] }])),
    );
    const fake = fakeProvider(steps);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions({ maxProbes: 2 }),
            probe,
        }),
    );
    expect(error.kind).toBe("invalid_response");
    expect(error.message).toBe("The model did not give a final answer.");
    expect(fake.inputs).toHaveLength(6);
});

test("errors from send: LlmError kept as is, others wrapped without their message", async () => {
    const overloaded = fakeProvider([
        reply(new LlmError("overloaded", "The model is overloaded.")),
    ]);
    const error = await rejection(
        explainMove({
            provider: overloaded.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
        }),
    );
    expect(error.kind).toBe("overloaded");

    const foreign = fakeProvider([reply(new Error("key sk-ant-secret rejected"))]);
    const wrapped = await rejection(
        explainMove({
            provider: foreign.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
        }),
    );
    expect(wrapped.kind).toBe("unknown");
    expect(wrapped.message).not.toContain("sk-ant");
});

test("usage is summed over all turns", async () => {
    const { probe } = okProbe([]);
    const fake = fakeProvider([
        reply(calls(["a", "stockfish_probe", { from: "after", moves: [] }])),
        reply(turn(ONE_UNVERIFIED, { usage: { ...USAGE, outputTokens: 7 } })),
        reply(turn(GOOD, { model: "fake-model-2" })),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
        probe,
    });
    expect(result.usage).toEqual({
        inputTokens: 3000,
        outputTokens: 407,
        cacheReadTokens: 2400,
        cacheWriteTokens: 150,
        requests: 3,
    });
    expect(result.model).toBe("fake-model-2");
});

test("abort -> LlmError aborted, even with a kept answer", async () => {
    const controller = new AbortController();
    const fake = fakeProvider([
        reply(turn(ONE_UNVERIFIED)),
        () => {
            controller.abort();
            return new LlmError("aborted", "The request was cancelled.");
        },
    ]);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            signal: controller.signal,
        }),
    );
    expect(error.kind).toBe("aborted");

    // A turn that arrives after the signal fired is not used either.
    const late = new AbortController();
    const lateFake = fakeProvider([
        () => {
            late.abort();
            return turn(GOOD);
        },
    ]);
    const lateError = await rejection(
        explainMove({
            provider: lateFake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            signal: late.signal,
        }),
    );
    expect(lateError.kind).toBe("aborted");

    const already = new AbortController();
    already.abort();
    const unused = fakeProvider([]);
    const earlyError = await rejection(
        explainMove({
            provider: unused.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            signal: already.signal,
        }),
    );
    expect(earlyError.kind).toBe("aborted");
    expect(unused.inputs).toEqual([]);
});

test("an abort inside a probe propagates as LlmError aborted, even with a kept answer", async () => {
    const fake = fakeProvider([
        reply(turn(ONE_UNVERIFIED)),
        reply(calls(["a", "stockfish_probe", { from: "after", moves: [] }])),
    ]);
    const error = await rejection(
        explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            probe: async () => {
                throw new ReviewAbortError();
            },
        }),
    );
    expect(error.kind).toBe("aborted");
});

test("the brief tier never gets tools, and a call it makes anyway is not run", async () => {
    const { probe, seen } = okProbe(["Bg4"]);
    const fake = fakeProvider([
        reply(calls(["a", "stockfish_probe", { from: "before", moves: ["Bg4"] }])),
        reply(turn(GOOD)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("brief"),
        options: coachOptions(),
        probe,
    });
    expect(fake.options[0].tools).toBeUndefined();
    expect(fake.options[0].effort).toBe("low");
    expect(fake.options[0].maxOutputTokens).toBe(4000);
    expect(fake.inputs[1]).toEqual({
        toolResults: [{ id: "a", content: 'Unknown tool "stockfish_probe".', isError: true }],
    });
    expect(seen).toEqual([]);
    expect(result.comment.alternatives).toHaveLength(1);
    expect(result.transcript.tier).toBe("brief");
});

test("deep tier without the tools option or without a probe gets no tools", async () => {
    const { probe } = okProbe([]);
    const off = fakeProvider([reply(turn(GOOD))]);
    await explainMove({
        provider: off.provider,
        dossier: friedLiver("deep"),
        options: coachOptions({ tools: false }),
        probe,
    });
    expect(off.options[0].tools).toBeUndefined();
    const none = fakeProvider([reply(turn(GOOD))]);
    await explainMove({
        provider: none.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
    });
    expect(none.options[0].tools).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------
// summarizeGame
// ---------------------------------------------------------------------------------------------

const SUMMARY_DOSSIER: SummaryDossier = {
    language: "English",
    perspective: "black",
    info: { white: "alice", black: "bob", result: "1-0" },
    opening: "Two Knights Defense",
    sides: {
        white: { accuracy: 91.2, counts: emptyCounts() },
        black: { accuracy: 64.5, counts: emptyCounts() },
    },
    series: [{ label: "start", winWhite: 53 }],
    end: "checkmate, White wins",
    moves: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 d5 5. exd5 Nxd5 6. Nxf7 Kxf7",
    keyMoments: [],
    knownMoves: [],
};

/** The same game with one key moment, so that the request names moves. */
const SUMMARY_WITH_MOVES: SummaryDossier = {
    ...SUMMARY_DOSSIER,
    keyMoments: [
        {
            ply: 10,
            move: "5... Nxd5",
            color: "black",
            classification: "mistake",
            winBefore: 45,
            winAfter: 22,
            loss: 0.23,
            note: "engine preferred 5... Na5",
        },
    ],
    knownMoves: [
        "e4",
        "e5",
        "Nf3",
        "Nc6",
        "Bc4",
        "Nf6",
        "Ng5",
        "d5",
        "exd5",
        "Nxd5",
        "Nxf7",
        "Kxf7",
    ].concat(["Bc1", "Ke8", "Ke1"]),
};

function summaryJson(summary: string, takeaways: string[] = []): string {
    return JSON.stringify({ summary, takeaways });
}

const INVENTED_SUMMARY = summaryJson("You missed 12. Qh5, which won on the spot.");
const CLEAN_SUMMARY = summaryJson("After 5...Nxd5 the knight sacrifice 6. Nxf7 decided the game.");

function summarize(steps: Step[], signal?: AbortSignal) {
    const fake = fakeProvider(steps);
    const result = summarizeGame({
        provider: fake.provider,
        dossier: SUMMARY_WITH_MOVES,
        options: coachOptions(),
        signal,
    });
    return { fake, result };
}

const SUMMARY = JSON.stringify({
    summary: "You walked into the Fried Liver attack. White never let go.",
    takeaways: ["Know the main traps of your opening."],
});

test("summarizeGame: one turn, options, transcript", async () => {
    const fake = fakeProvider([reply(turn(SUMMARY))]);
    const result = await summarizeGame({
        provider: fake.provider,
        dossier: SUMMARY_DOSSIER,
        options: coachOptions(),
    });
    expect(fake.options).toEqual([
        {
            system: SUMMARY_SYSTEM_PROMPT,
            output: { name: "game_summary", schema: SUMMARY_SCHEMA },
            effort: "medium",
            maxOutputTokens: 6000,
        },
    ]);
    expect(fake.options[0].tools).toBeUndefined();
    expect(fake.inputs).toEqual([{ user: renderSummaryDossier(SUMMARY_DOSSIER) }]);
    expect(result.summary).toEqual({
        text: "You walked into the Fried Liver attack. White never let go.",
        takeaways: ["Know the main traps of your opening."],
    });
    expect(result.transcript).toEqual({
        ply: null,
        tier: "summary",
        system: SUMMARY_SYSTEM_PROMPT,
        user: renderSummaryDossier(SUMMARY_DOSSIER),
        userWithChecks: null,
        answer: SUMMARY,
        probes: [],
        model: "fake-model-1",
        usage: USAGE,
    });
});

test("summarizeGame: one retry (JSON / truncated), then an error; refusal throws", async () => {
    const retried = fakeProvider([reply(turn("[1]")), reply(turn(SUMMARY))]);
    const ok = await summarizeGame({
        provider: retried.provider,
        dossier: SUMMARY_DOSSIER,
        options: coachOptions(),
    });
    expect(retried.inputs[1]).toEqual({ user: JSON_RETRY_MESSAGE });
    expect(ok.usage.requests).toBe(2);

    const cut = fakeProvider([
        reply(turn("You walked into the Fried", { stop: "max_tokens" })),
        reply(turn(SUMMARY)),
    ]);
    await summarizeGame({
        provider: cut.provider,
        dossier: SUMMARY_DOSSIER,
        options: coachOptions(),
    });
    expect(cut.inputs[1]).toEqual({ user: TRUNCATED_RETRY_MESSAGE });

    const twice = fakeProvider([reply(turn("{x")), reply(turn("{y"))]);
    const error = await rejection(
        summarizeGame({
            provider: twice.provider,
            dossier: SUMMARY_DOSSIER,
            options: coachOptions(),
        }),
    );
    expect(error.kind).toBe("invalid_response");

    const refused = fakeProvider([reply(turn("", { stop: "refusal" }))]);
    const refusal = await rejection(
        summarizeGame({
            provider: refused.provider,
            dossier: SUMMARY_DOSSIER,
            options: coachOptions(),
        }),
    );
    expect(refusal.kind).toBe("refusal");
});

test("summarizeGame: moves of the game, of the request and pieces on their squares raise no flag", async () => {
    const text = summaryJson(
        "After 5...Nxd5 6. Nxf7 your king was dragged out; 5...Na5 was the move.",
        ["Your Bc1 never moved: develop before you grab material."],
    );
    const { fake, result } = summarize([reply(turn(text))]);
    const summary = await result;
    expect(summary.unverified).toEqual([]);
    expect(fake.inputs).toHaveLength(1);
});

test("summarizeGame: an invented move gets one correction and the corrected summary is returned", async () => {
    const { fake, result } = summarize([reply(turn(INVENTED_SUMMARY)), reply(turn(CLEAN_SUMMARY))]);
    const summary = await result;
    expect(fake.inputs[1]).toEqual({ user: summaryCorrectionMessage(["Qh5"]) });
    expect(summary.summary.text).toBe(
        "After 5...Nxd5 the knight sacrifice 6. Nxf7 decided the game.",
    );
    expect(summary.unverified).toEqual([]);
    expect(summary.transcript.answer).toBe(CLEAN_SUMMARY);
    expect(summary.usage.requests).toBe(2);
});

test("summarizeGame: a failed correction returns the kept summary with its unverified moves", async () => {
    const failures: Step[] = [
        reply(turn("{x")),
        reply(turn("Understood, here is the corrected summary.")),
        reply(turn("", { stop: "refusal" })),
        reply(turn('{"summary": "You missed', { stop: "max_tokens" })),
        reply(new LlmError("rate_limit", "Too many requests.", 429)),
        reply(new Error("socket hang up")),
        // Worse than the kept answer: two invented moves.
        reply(turn(summaryJson("12. Qh5 or 12. Qg4 both won."))),
    ];
    for (const failure of failures) {
        const { fake, result } = summarize([reply(turn(INVENTED_SUMMARY)), failure]);
        const summary = await result;
        expect(summary.summary.text).toBe("You missed 12. Qh5, which won on the spot.");
        expect(summary.unverified).toEqual(["Qh5"]);
        expect(summary.transcript.answer).toBe(INVENTED_SUMMARY);
        expect(fake.inputs).toHaveLength(2);
    }
    // As many unbacked moves in the second answer: the later one is taken.
    const tie = summaryJson("You missed 12. Qg4.");
    const { result } = summarize([reply(turn(INVENTED_SUMMARY)), reply(turn(tie))]);
    const later = await result;
    expect(later.unverified).toEqual(["Qg4"]);
    expect(later.transcript.answer).toBe(tie);
});

test("summarizeGame: the one retry is not followed by a correction", async () => {
    const { fake, result } = summarize([reply(turn("[1]")), reply(turn(INVENTED_SUMMARY))]);
    const summary = await result;
    expect(fake.inputs).toEqual([
        { user: renderSummaryDossier(SUMMARY_WITH_MOVES) },
        { user: JSON_RETRY_MESSAGE },
    ]);
    expect(summary.unverified).toEqual(["Qh5"]);
});

test("summarizeGame: a tool call nobody offered is answered before anything else", async () => {
    // First turn: only a tool call. Its results are the one retry; the answer after them is taken.
    const stray = summarize([
        reply(calls(["c1", "stockfish_probe", {}])),
        reply(turn(CLEAN_SUMMARY)),
    ]);
    const summary = await stray.result;
    expect(stray.fake.inputs[1]).toEqual({
        toolResults: [{ id: "c1", content: 'Unknown tool "stockfish_probe".', isError: true }],
    });
    expect(summary.transcript.answer).toBe(CLEAN_SUMMARY);
    expect(summary.usage.requests).toBe(2);

    // A turn that calls a tool is not an answer, even when it also carries readable JSON: no
    // user message may follow an unanswered call.
    const both = summarize([
        reply(
            turn(INVENTED_SUMMARY, {
                stop: "tool_use",
                toolCalls: [{ id: "c2", name: "x", input: {} }],
            }),
        ),
        reply(turn(CLEAN_SUMMARY)),
    ]);
    await both.result;
    expect(both.fake.inputs[1]).toEqual({
        toolResults: [{ id: "c2", content: 'Unknown tool "x".', isError: true }],
    });

    // After a kept summary the retry is spent: a tool call ends the exchange with the kept one.
    const late = summarize([
        reply(turn(INVENTED_SUMMARY)),
        reply(calls(["c3", "stockfish_probe", {}])),
    ]);
    const kept = await late.result;
    expect(kept.unverified).toEqual(["Qh5"]);
    expect(late.fake.inputs).toHaveLength(2);

    // A cut-off call cannot be answered at all.
    const cut = summarize([
        reply(turn("", { stop: "max_tokens", toolCalls: [{ id: "c4", name: "x", input: {} }] })),
    ]);
    expect((await rejection(cut.result)).kind).toBe("invalid_response");
    expect(cut.fake.inputs).toHaveLength(1);
});

test("summarizeGame: a pawn move the request names without a number is known", async () => {
    const dossier: SummaryDossier = {
        ...SUMMARY_WITH_MOVES,
        keyMoments: [
            {
                ...SUMMARY_WITH_MOVES.keyMoments[0],
                note: "Too slow: d4 was the way to open the centre.",
            },
        ],
    };
    const fake = fakeProvider([reply(turn(summaryJson("White should have played 5. d4.")))]);
    const result = await summarizeGame({
        provider: fake.provider,
        dossier,
        options: coachOptions(),
    });
    expect(result.unverified).toEqual([]);
    expect(fake.inputs).toHaveLength(1);
});

test("summarizeGame: a player's name is no source of moves", async () => {
    // "Qxf7" and "Bxh7" appear in the request only as a name; neither was played.
    const dossier: SummaryDossier = {
        ...SUMMARY_WITH_MOVES,
        info: { white: "Qxf7 Bxh7", black: "bob", result: "1-0" },
    };
    expect(renderSummaryDossier(dossier)).toContain("White: Qxf7 Bxh7");
    const answer = summaryJson("White crashed through with Qxf7 and Bxh7.");
    const fake = fakeProvider([reply(turn(answer)), reply(turn(answer))]);
    const result = await summarizeGame({
        provider: fake.provider,
        dossier,
        options: coachOptions(),
    });
    expect(result.unverified).toEqual(["Qxf7", "Bxh7"]);
});

test("summarizeGame: an abort wins over a kept summary", async () => {
    const controller = new AbortController();
    const { result } = summarize(
        [
            reply(turn(INVENTED_SUMMARY)),
            () => {
                controller.abort();
                return new LlmError("aborted", "The request was cancelled.");
            },
        ],
        controller.signal,
    );
    expect((await rejection(result)).kind).toBe("aborted");
});

test("summarizeGame: abort", async () => {
    const controller = new AbortController();
    const fake = fakeProvider([
        () => {
            controller.abort();
            return new LlmError("aborted", "The request was cancelled.");
        },
    ]);
    const error = await rejection(
        summarizeGame({
            provider: fake.provider,
            dossier: SUMMARY_DOSSIER,
            options: coachOptions(),
            signal: controller.signal,
        }),
    );
    expect(error.kind).toBe("aborted");
});

test("after a correction the model may probe before it answers, and the probe backs the move", async () => {
    const { probe, seen } = okProbe(["Bg4"]);
    const fake = fakeProvider([
        reply(turn(ONE_UNVERIFIED)),
        reply(calls(["p", "stockfish_probe", { from: "before", moves: ["Bg4"] }])),
        reply(turn(ONE_UNVERIFIED)),
    ]);
    const result = await explainMove({
        provider: fake.provider,
        dossier: friedLiver("deep"),
        options: coachOptions(),
        probe,
    });
    expect(fake.inputs[1]).toEqual({ user: correctionMessage(["Bg4"], []) });
    expect(seen).toHaveLength(1);
    expect(result.unverified).toEqual([]);
    expect(result.usage.requests).toBe(3);
});

test("a kept answer is checked again against probes made after it was kept", async () => {
    const probeTurn = reply(calls(["p", "stockfish_probe", { from: "before", moves: ["Bg4"] }]));
    const ending: [string, Step][] = [
        ["refused", reply(turn("", { stop: "refusal" }))],
        ["rate limited", reply(new LlmError("rate_limit", "Rate limit reached.", 429))],
        // The later answer has one flag left (Qe7); the kept one, checked again, has none.
        ["worse answer", reply(turn(TWO_UNVERIFIED))],
    ];
    for (const [name, last] of ending) {
        const { probe } = okProbe(["Bg4"]);
        const fake = fakeProvider([reply(turn(ONE_UNVERIFIED)), probeTurn, last]);
        const result = await explainMove({
            provider: fake.provider,
            dossier: friedLiver("deep"),
            options: coachOptions(),
            probe,
        });
        expect({ name, unverified: result.unverified, answer: result.transcript.answer }).toEqual({
            name,
            unverified: [],
            answer: ONE_UNVERIFIED,
        });
        expect(result.transcript.userWithChecks).not.toBeNull();
    }
});

test("the fixed messages are worded as specified", () => {
    expect(JSON_RETRY_MESSAGE).toBe(
        "Your answer could not be read as the JSON object described. Answer again with the JSON object only.",
    );
    expect(TRUNCATED_RETRY_MESSAGE).toBe(
        "Your answer was cut off before the JSON object was complete. Answer again, more briefly, with the JSON object only.",
    );
    expect(NO_PROBES_LEFT_MESSAGE).toBe(
        "No engine checks left for this move. Give your final answer now.",
    );
    expect(correctionMessage([], [])).toBe(
        "Rewrite your answer so that it mentions only moves that appear in the request or in your engine checks, with alternatives taken from the engine's best moves. Answer with the JSON object only.",
    );
    expect(correctionMessage(["Bg4", "Qe2"], [])).toMatch(
        /^These moves in your answer are not in the request or in your engine checks, or cannot be played at the move number you wrote before them \(14\. is White's move, 14\.\.\. is Black's\): Bg4, Qe2\. Rewrite/,
    );
    expect(probeInputError({ from: "x", moves: "a".repeat(300) })).toBe(
        `Invalid input ${JSON.stringify({ from: "x", moves: "a".repeat(300) }).slice(0, 200)}. Expected {"from": "before" or "after", "moves": ["SAN", ...]} with at most 16 moves, for example {"from": "after", "moves": ["Nxe5", "dxe5"]}.`,
    );
    expect(probeInputError(undefined)).toMatch(/^Invalid input undefined\. Expected/);
});
