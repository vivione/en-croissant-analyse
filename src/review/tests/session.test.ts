import { INITIAL_FEN, makeFen } from "chessops/fen";
import type { NormalMove } from "chessops/types";
import { makeUci, parseUci } from "chessops/util";
import { expect, test } from "vitest";
import { LlmError, type LlmProvider, type LlmToolCall, type LlmTurn } from "../coach/llm";
import { PROBE_TOOL } from "../coach/probe";
import { defaultReviewOptions } from "../constants";
import { ReviewAbortError, ReviewEngineError } from "../errors";
import { buildReviewGame, legalMoves, normalizeUci, parsePosition, positionFen } from "../game";
import { ReviewSession, type SessionDeps } from "../session";
import type {
    BookLookup,
    CoachOptions,
    EngineLine,
    EngineQuery,
    EngineRunOptions,
    EngineScore,
    LlmErrorKind,
    LlmUsage,
    ReviewEngine,
    ReviewGame,
    ReviewOptions,
    ReviewResult,
    SessionListener,
} from "../types";

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const cp = (value: number): EngineScore => ({ type: "cp", value });

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits `ms`, rejecting with `make()` as soon as `signal` fires. */
function wait(ms: number, signal: AbortSignal | undefined, make: () => Error): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(make());
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(make());
            },
            { once: true },
        );
    });
}

function game(sans: string, fen = INITIAL_FEN): ReviewGame {
    return buildReviewGame(fen, sans.split(" "), { white: "alice", black: "bob" });
}

function options(coach: Partial<CoachOptions> = {}): ReviewOptions {
    const base = defaultReviewOptions();
    return { ...base, coach: { ...base.coach, retryDelayMs: 0, ...coach } };
}

function firstLegal(fen: string): string {
    return makeUci(legalMoves(parsePosition(fen))[0]);
}

/** FEN reached by a query (root FEN + moves in either castling notation). */
function queryFen(query: EngineQuery): string {
    const pos = parsePosition(query.fen);
    for (const text of query.moves) {
        pos.play(parseUci(normalizeUci(pos, text) as string) as NormalMove);
    }
    return makeFen(pos.toSetup());
}

// ---------------------------------------------------------------------------------------------
// Fake engine
// ---------------------------------------------------------------------------------------------

interface EngineConfig {
    /** Lines of a position (by index); default: the game's next move (or any legal move) at `evals`. */
    lines?: Record<number, EngineLine[]>;
    /** White-POV score of the default line of position `index`. */
    evals?: (index: number) => EngineScore;
    /** Depth of the default line of position `index`. */
    depth?: (index: number) => number;
    /** How `onResult` is called: as each query is done, all at the end in reverse, or never. */
    report?: "given" | "reversed" | "none";
    /** Pause before each main query (honours the signal). */
    perQueryMs?: number;
    /** Pause after the last main query before `analyze` resolves. */
    resolveMs?: number;
    /** Reject with ReviewEngineError after this many main results. */
    failAfter?: number;
    probeMs?: number;
    log?: string[];
}

interface FakeEngine {
    engine: ReviewEngine;
    calls: { queries: EngineQuery[]; options: EngineRunOptions }[];
    probes: EngineQuery[];
    maxActiveProbes: number;
}

function fakeEngine(g: ReviewGame, config: EngineConfig = {}): FakeEngine {
    const n = g.plies.length;
    const calls: FakeEngine["calls"] = [];
    const probes: EngineQuery[] = [];
    let activeProbes = 0;
    const fake: FakeEngine = { engine: { analyze }, calls, probes, maxActiveProbes: 0 };

    function linesOf(index: number): EngineLine[] {
        const scripted = config.lines?.[index];
        if (scripted !== undefined) return scripted;
        const next = index < n ? g.plies[index].uci : firstLegal(positionFen(g, index));
        return [
            {
                multipv: 1,
                depth: config.depth?.(index) ?? 12,
                score: config.evals?.(index) ?? cp(0),
                uci: [next],
            },
        ];
    }

    async function analyze(
        queries: EngineQuery[],
        runOptions: EngineRunOptions,
    ): Promise<EngineLine[][]> {
        calls.push({ queries, options: runOptions });
        const abort = () => new ReviewAbortError();
        if (runOptions.purpose === "probe") {
            probes.push(...queries);
            activeProbes++;
            fake.maxActiveProbes = Math.max(fake.maxActiveProbes, activeProbes);
            try {
                await wait(config.probeMs ?? 5, runOptions.signal, abort);
                return queries.map((query) => [
                    { multipv: 1, depth: 8, score: cp(0), uci: [firstLegal(queryFen(query))] },
                ]);
            } finally {
                activeProbes--;
            }
        }
        const results: EngineLine[][] = [];
        for (let q = 0; q < queries.length; q++) {
            const query = queries[q];
            expect(query.fen).toBe(g.rootFen);
            if (config.perQueryMs) await wait(config.perQueryMs, runOptions.signal, abort);
            if (runOptions.signal?.aborted) throw abort();
            if (config.failAfter !== undefined && q >= config.failAfter) {
                throw new ReviewEngineError("engine process died");
            }
            const lines = linesOf(query.moves.length);
            results.push(lines);
            if ((config.report ?? "given") === "given") runOptions.onResult?.(q, lines);
        }
        if (config.report === "reversed") {
            for (let q = queries.length - 1; q >= 0; q--) runOptions.onResult?.(q, results[q]);
        }
        if (config.resolveMs) await wait(config.resolveMs, runOptions.signal, abort);
        config.log?.push("engine resolved");
        return results;
    }

    return fake;
}

// ---------------------------------------------------------------------------------------------
// Fake LLM provider
// ---------------------------------------------------------------------------------------------

const USAGE: LlmUsage = {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    requests: 1,
};

const COMMENT = JSON.stringify({
    headline: "A sound move.",
    explanation: "It keeps the balance and develops the game.",
    alternatives: [],
    concepts: ["development"],
});

const SUMMARY = JSON.stringify({
    summary: "A balanced game in which both sides developed quietly.",
    takeaways: ["Develop the pieces before attacking."],
});

function turn(text: string, extra: Partial<LlmTurn> = {}): LlmTurn {
    return { text, toolCalls: [], stop: "end", usage: USAGE, model: "fake-model", ...extra };
}

interface LlmRequest {
    kind: "move" | "summary";
    /** Ply under review (null for the summary). */
    ply: number | null;
    /** Index of this conversation among those of the same ply (0 = first attempt). */
    attempt: number;
    tools: boolean;
    signal: AbortSignal | undefined;
}

type Behaviour = (request: LlmRequest) => LlmTurn | Error | Promise<LlmTurn | Error>;

interface FakeLlm {
    provider: LlmProvider;
    /** First message of every conversation, in the order they were sent. */
    requests: LlmRequest[];
    /** Messages of every kind (first messages and tool results). */
    sends: number;
    active: number;
    maxActive: number;
    behaviour: Behaviour;
}

/** "MOVE UNDER REVIEW\n3... Nc6 - played by ..." -> 6. */
function plyOf(user: string): number {
    const match = /MOVE UNDER REVIEW\n(\d+)(\.\.\.|\.)/.exec(user);
    if (match === null) throw new Error("no move under review in the request");
    return (Number(match[1]) - 1) * 2 + (match[2] === "..." ? 2 : 1);
}

function fakeLlm(behaviour?: Behaviour): FakeLlm {
    const attempts = new Map<string, number>();
    const fake: FakeLlm = {
        requests: [],
        sends: 0,
        active: 0,
        maxActive: 0,
        behaviour: behaviour ?? (() => turn("")),
        provider: {
            id: "fake",
            model: "fake-default",
            startConversation(conversation) {
                const kind = conversation.output?.name === "game_summary" ? "summary" : "move";
                const tools = (conversation.tools ?? []).some((t) => t.name === PROBE_TOOL.name);
                let first = true;
                return {
                    async send(input, signal) {
                        fake.sends++;
                        if ("toolResults" in input)
                            return turn(kind === "move" ? COMMENT : SUMMARY);
                        const ply = kind === "move" && first ? plyOf(input.user) : null;
                        const key = `${kind}:${ply}`;
                        const attempt = attempts.get(key) ?? 0;
                        if (first) attempts.set(key, attempt + 1);
                        const request: LlmRequest = { kind, ply, attempt, tools, signal };
                        if (first) fake.requests.push(request);
                        first = false;
                        fake.active++;
                        fake.maxActive = Math.max(fake.maxActive, fake.active);
                        try {
                            const result = await fake.behaviour(request);
                            if (result instanceof Error) throw result;
                            if (result.text !== "" || result.toolCalls.length > 0) return result;
                            return turn(kind === "move" ? COMMENT : SUMMARY);
                        } finally {
                            fake.active--;
                        }
                    },
                };
            },
        },
    };
    return fake;
}

const aborted = () => new LlmError("aborted", "The request was cancelled.");

/** Answers after `ms`, or rejects as an aborted request when the signal fires first. */
function slow(ms: number): Behaviour {
    return async (request) => {
        await wait(ms, request.signal, aborted);
        return turn("");
    };
}

// ---------------------------------------------------------------------------------------------
// Listener recording
// ---------------------------------------------------------------------------------------------

interface Recorder {
    listener: SessionListener;
    events: string[];
    count: () => number;
}

function recorder(log: string[] = [], extra: SessionListener = {}): Recorder {
    const listener: SessionListener = {
        onPhase: (phase) => {
            log.push(`phase:${phase}`);
            extra.onPhase?.(phase);
        },
        onEngineProgress: (done, total) => {
            log.push(`progress:${done}/${total}`);
            extra.onEngineProgress?.(done, total);
        },
        onPosition: (position) => {
            log.push(`position:${position.index}`);
            extra.onPosition?.(position);
        },
        onMove: (move) => {
            log.push(`move:${move.ply}`);
            extra.onMove?.(move);
        },
        onStats: (stats) => {
            log.push("stats");
            extra.onStats?.(stats);
        },
        onCoach: (entry) => {
            log.push(`coach:${entry.ply}:${entry.status}`);
            extra.onCoach?.(entry);
        },
        onSummary: (entry) => {
            log.push(`summary:${entry.status}`);
            extra.onSummary?.(entry);
        },
        onUsage: (usage) => {
            log.push(`usage:${usage.requests}`);
            extra.onUsage?.(usage);
        },
        onCoachHalted: (failure) => {
            log.push(`halted:${failure?.kind ?? "null"}`);
            extra.onCoachHalted?.(failure);
        },
        onTranscript: (transcript) => {
            log.push(`transcript:${transcript.ply ?? "summary"}`);
            extra.onTranscript?.(transcript);
        },
    };
    return { listener, events: log, count: () => log.length };
}

/** The invariant of every resolved snapshot. */
function expectSettled(result: ReviewResult) {
    const unsettled = result.coach.filter(
        (entry) => entry !== null && (entry.status === "queued" || entry.status === "running"),
    );
    expect(unsettled).toEqual([]);
    expect(result.summary?.status).not.toBe("running");
}

/** Nothing may be emitted once the promise resolved: waits a little and compares. */
async function expectSilentAfter(rec: Recorder) {
    const before = rec.count();
    await sleep(40);
    expect(rec.events.slice(before)).toEqual([]);
}

function lastIndex(events: string[], predicate: (event: string) => boolean): number {
    let last = -1;
    events.forEach((event, i) => {
        if (predicate(event)) last = i;
    });
    return last;
}

function firstIndex(events: string[], predicate: (event: string) => boolean): number {
    return events.findIndex(predicate);
}

function sumUsage(usages: (LlmUsage | null | undefined)[]): LlmUsage {
    const total: LlmUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 0,
    };
    for (const usage of usages) {
        if (!usage) continue;
        total.inputTokens += usage.inputTokens;
        total.outputTokens += usage.outputTokens;
        total.cacheReadTokens += usage.cacheReadTokens;
        total.cacheWriteTokens += usage.cacheWriteTokens;
        total.requests += usage.requests;
    }
    return total;
}

// ---------------------------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------------------------

/** Six quiet plies: every move is the engine's only line, so every grade is "best". */
const ITALIAN = "e4 e5 Nf3 Nc6 Bc4 Nf6";

/**
 * 2...f5 is a mistake (White is +2 afterwards) and 4...g6 is the only legal move. With `evals`
 * below and position 1 scripted with another move, the grades are: 1 best, 2 mistake, 3 best,
 * 4 forced, 5 best, 6 best.
 */
const MISTAKE_GAME = "e4 f5 Qh5+ g6 Nc3 e5";

function mistakeEngine(g: ReviewGame, config: EngineConfig = {}): FakeEngine {
    return fakeEngine(g, {
        evals: (index) => cp(index >= 2 ? 200 : 0),
        lines: {
            1: [{ multipv: 1, depth: 12, score: cp(0), uci: ["e7e5"] }],
        },
        ...config,
    });
}

// ---------------------------------------------------------------------------------------------
// Engine pass and grading
// ---------------------------------------------------------------------------------------------

test("no coach: every position and every move, in the right order", async () => {
    const g = game(ITALIAN);
    const n = g.plies.length;
    const fake = fakeEngine(g);
    const rec = recorder();
    const session = new ReviewSession(g, { engine: fake.engine }, options(), rec.listener);
    const result = await session.start();

    expect(result.phase).toBe("done");
    expect(result.positions).toHaveLength(n + 1);
    expect(result.moves).toHaveLength(n + 1);
    expect(result.coach).toHaveLength(n + 1);
    expect(result.moves[0]).toBe(null);
    expect(result.coach[0]).toBe(null);
    expect(result.coach.every((entry) => entry === null)).toBe(true);
    for (let i = 0; i <= n; i++) {
        expect(result.positions[i]?.index).toBe(i);
        expect(rec.events).toContain(`position:${i}`);
    }
    for (let p = 1; p <= n; p++) {
        expect(result.moves[p]?.ply).toBe(p);
        expect(result.moves[p]?.classification).toBe("best");
    }
    const moveEvents = rec.events.filter((e) => e.startsWith("move:"));
    expect(moveEvents).toEqual(g.plies.map((p) => `move:${p.ply}`));
    const lastProgress = lastIndex(rec.events, (e) => e.startsWith("progress:"));
    expect(rec.events[lastProgress]).toBe(`progress:${n + 1}/${n + 1}`);
    expect(firstIndex(rec.events, (e) => e.startsWith("move:"))).toBeGreaterThan(lastProgress);
    expect(rec.events.filter((e) => e === "stats")).toHaveLength(1);
    expect(rec.events.indexOf("stats")).toBeGreaterThan(
        lastIndex(rec.events, (e) => e.startsWith("move:")),
    );
    expect(rec.events.filter((e) => e.startsWith("phase:"))).toEqual([
        "phase:engine",
        "phase:done",
    ]);
    expect(result.stats?.white.moves).toBe(3);
    expect(result.stats?.black.counts.best).toBe(3);
    expect(session.busy).toBe(false);
    await expectSilentAfter(rec);
});

test("the engine is asked last position first and its answers land on the right positions", async () => {
    const g = game(ITALIAN);
    const n = g.plies.length;
    const fake = fakeEngine(g, { depth: (index) => 100 + index, evals: (index) => cp(index) });
    const session = new ReviewSession(g, { engine: fake.engine }, options());
    const result = await session.start();

    expect(fake.calls).toHaveLength(1);
    const { queries, options: run } = fake.calls[0];
    expect(run.purpose).toBe("main");
    expect(run.limit).toEqual(options().limit);
    expect(queries).toHaveLength(n + 1);
    expect(queries[0].moves).toHaveLength(n);
    expect(queries[n].moves).toHaveLength(0);
    queries.forEach((query, q) => {
        expect(query.moves).toEqual(g.plies.slice(0, n - q).map((p) => p.uci));
        expect(query.multipv).toBe(3);
    });
    for (let i = 0; i <= n; i++) {
        expect(result.positions[i]?.lines[0].depth).toBe(100 + i);
        expect(result.positions[i]?.lines[0].score).toEqual(cp(i));
    }
});

test("a game ending in checkmate: the last position is terminal and never sent to the engine", async () => {
    const g = game("f3 e5 g4 Qh4#");
    const fake = fakeEngine(g);
    const result = await new ReviewSession(g, { engine: fake.engine }, options()).start();

    const queries = fake.calls[0].queries;
    expect(queries).toHaveLength(4);
    expect(queries[0].moves).toHaveLength(3);
    expect(queries.every((q) => q.moves.length < 4)).toBe(true);
    expect(result.positions[4]?.terminal).toBe("checkmate");
    expect(result.positions[4]?.winWhite).toBe(0);
    expect(result.moves[4]?.classification).toBe("best");
    expect(result.moves[4]?.flags.mate).toBe(true);
});

/**
 * White wins Black's last pawn on ply 3 and only the kings and a bishop are left: positions 3, 4
 * and 5 are dead.
 */
function bishopEnding(): ReviewGame {
    return game("Kd2 Kd8 Bxg2 Kc8 Kc2", "4k3/8/8/8/8/8/6p1/4K2B w - - 0 1");
}

test("dead positions before the end are not sent; query indices map back to positions", async () => {
    for (const report of ["given", "none", "reversed"] as const) {
        const g = bishopEnding();
        const fake = fakeEngine(g, { report, depth: (index) => 100 + index });
        const result = await new ReviewSession(g, { engine: fake.engine }, options()).start();

        expect(fake.calls[0].queries.map((q) => q.moves.length)).toEqual([2, 1, 0]);
        for (const index of [3, 4, 5]) {
            expect(result.positions[index]?.terminal).toBe("insufficient_material");
            expect(result.positions[index]?.winWhite).toBe(50);
        }
        for (const index of [0, 1, 2]) {
            expect(result.positions[index]?.terminal).toBe(null);
            expect(result.positions[index]?.lines[0].depth).toBe(100 + index);
        }
        expect(result.moves[3]?.winAfter).toBe(50);
        expect(result.moves.slice(1).every((m) => m !== null)).toBe(true);
    }
});

test("onResult out of order or never called gives the same result", async () => {
    const results: string[] = [];
    for (const report of ["given", "reversed", "none"] as const) {
        const g = game(MISTAKE_GAME);
        const fake = mistakeEngine(g, { report });
        const result = await new ReviewSession(g, { engine: fake.engine }, options()).start();
        results.push(JSON.stringify(result));
    }
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
});

test("reconciliation: a position the next search contradicts is stored, emitted and graded reconciled", async () => {
    const g = game(ITALIAN);
    const fake = fakeEngine(g, {
        evals: (index) => cp(index >= 1 ? -200 : 0),
        lines: {
            0: [
                { multipv: 1, depth: 12, score: cp(300), uci: ["e2e4", "e7e5"] },
                { multipv: 2, depth: 12, score: cp(50), uci: ["d2d4", "d7d5"] },
            ],
        },
    });
    const emitted: { index: number; reconciled: boolean }[] = [];
    const rec = recorder([], {
        onPosition: (position) =>
            emitted.push({
                index: position.index,
                reconciled: position.lines.some((line) => line.reconciled === true),
            }),
    });
    const result = await new ReviewSession(
        g,
        { engine: fake.engine },
        options(),
        rec.listener,
    ).start();

    const root = result.positions[0];
    expect(root?.lines.map((line) => line.san[0])).toEqual(["d4", "e4"]);
    expect(root?.lines[1].reconciled).toBe(true);
    expect(root?.lines[1].score).toEqual(cp(-200));
    expect(emitted.filter((e) => e.index === 0)).toEqual([
        { index: 0, reconciled: false },
        { index: 0, reconciled: true },
    ]);
    for (let i = 1; i <= g.plies.length; i++) {
        expect(emitted.filter((e) => e.index === i)).toHaveLength(1);
    }
    expect(result.moves[1]?.playedRank).toBe(2);
    expect(result.moves[1]?.playedIsBest).toBe(false);
    expect(result.moves[1]?.classification).not.toBe("best");
});

test("nothing is graded and nothing is asked of the coach before the engine pass has completed", async () => {
    const g = game(MISTAKE_GAME);
    const log: string[] = [];
    const fake = mistakeEngine(g, { perQueryMs: 5, resolveMs: 30, log });
    const llm = fakeLlm((request) => {
        log.push(`llm:${request.kind}`);
        return turn("");
    });
    const rec = recorder(log);
    const result = await new ReviewSession(
        g,
        { engine: fake.engine, llm: llm.provider },
        options(),
        rec.listener,
    ).start();

    const resolved = log.indexOf("engine resolved");
    expect(resolved).toBeGreaterThan(0);
    expect(firstIndex(log, (e) => e.startsWith("move:"))).toBeGreaterThan(resolved);
    expect(log.indexOf("stats")).toBeGreaterThan(resolved);
    expect(firstIndex(log, (e) => e.startsWith("llm:"))).toBeGreaterThan(resolved);
    expect(firstIndex(log, (e) => e.startsWith("position:"))).toBeLessThan(resolved);
    expect(result.phase).toBe("done");
});

test("phase coach comes after the grades and the stats and before the first comment", async () => {
    const g = game(MISTAKE_GAME);
    const llm = fakeLlm();
    const rec = recorder();
    const result = await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine, llm: llm.provider },
        options(),
        rec.listener,
    ).start();

    const e = rec.events;
    const coachPhase = e.indexOf("phase:coach");
    expect(coachPhase).toBeGreaterThan(lastIndex(e, (x) => x.startsWith("move:")));
    expect(coachPhase).toBeGreaterThan(e.indexOf("stats"));
    expect(coachPhase).toBeLessThan(firstIndex(e, (x) => x.startsWith("coach:")));
    expect(e.filter((x) => x.startsWith("phase:"))).toEqual([
        "phase:engine",
        "phase:coach",
        "phase:done",
    ]);
    expectSettled(result);
});

test("phase coach is emitted even when no ply is eligible for a comment", async () => {
    const g = game(ITALIAN);
    const empty: Record<number, EngineLine[]> = {};
    for (let i = 0; i <= g.plies.length; i++) empty[i] = [];
    const llm = fakeLlm();
    const rec = recorder();
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g, { lines: empty }).engine, llm: llm.provider },
        options(),
        rec.listener,
    ).start();

    expect(result.moves.slice(1).every((m) => m !== null && m.classification === null)).toBe(true);
    expect(rec.events.filter((x) => x.startsWith("phase:"))).toEqual([
        "phase:engine",
        "phase:coach",
        "phase:done",
    ]);
    expect(result.coach.every((entry) => entry === null)).toBe(true);
    expect(llm.requests.filter((r) => r.kind === "move")).toHaveLength(0);
});

// ---------------------------------------------------------------------------------------------
// Book
// ---------------------------------------------------------------------------------------------

function firstPliesBook(count: number, delayMs = 0, seen?: string[][]): BookLookup {
    return async (fens) => {
        seen?.push(fens);
        if (delayMs > 0) await sleep(delayMs);
        return fens.map((_, i) => (i < count ? `Opening ${i + 1}` : null));
    };
}

test("book: the first plies the lookup knows are graded book", async () => {
    const g = game(ITALIAN);
    const seen: string[][] = [];
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, book: firstPliesBook(4, 0, seen) },
        options(),
    ).start();

    expect(seen).toEqual([g.plies.map((p) => p.fenAfter)]);
    expect(result.moves.slice(1, 5).map((m) => m?.classification)).toEqual([
        "book",
        "book",
        "book",
        "book",
    ]);
    expect(result.moves[4]?.opening).toBe("Opening 4");
    expect(result.moves[5]?.classification).toBe("best");
});

test("book: a rejecting lookup means no book and the review still completes", async () => {
    const g = game(ITALIAN);
    const book: BookLookup = () => Promise.reject(new Error("no table"));
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, book },
        options(),
    ).start();
    expect(result.phase).toBe("done");
    expect(result.moves.slice(1).every((m) => m?.classification === "best")).toBe(true);
});

test("book timing: a lookup that settles after the engine still grades every ply", async () => {
    const g = game(ITALIAN);
    const done = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, book: firstPliesBook(4, 50) },
        options(),
    ).start();
    expect(done.moves.slice(1).map((m) => m?.classification)).toEqual([
        "book",
        "book",
        "book",
        "book",
        "best",
        "best",
    ]);

    const late: BookLookup = async () => {
        await sleep(50);
        throw new Error("lookup failed late");
    };
    const failed = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, book: late },
        options(),
    ).start();
    expect(failed.phase).toBe("done");
    expect(failed.moves.slice(1).every((m) => m?.classification === "best")).toBe(true);
});

test("a game object that does not hold together ends the review as an error, never as a rejection", async () => {
    const g = game("e4 e5 Nf3 Nc6");
    // The third position cannot be parsed: the pass throws while it prepares its queries.
    const broken: ReviewGame = {
        ...g,
        plies: g.plies.map((ply) => (ply.ply === 2 ? { ...ply, fenAfter: "not a position" } : ply)),
    };
    const events: string[] = [];
    const session = new ReviewSession(
        broken,
        { engine: fakeEngine(g).engine, llm: null },
        options({ enabled: false }),
        {
            onPhase: (phase) => events.push(`phase:${phase}`),
            onMove: (move) => events.push(`move:${move.ply}`),
            onStats: () => events.push("stats"),
        },
    );
    const result = await session.start();
    expect(result.phase).toBe("error");
    expect(result.engineError).toMatch(/^The analysis stopped on an unexpected error: /);
    expect(result.moves.every((move) => move === null)).toBe(true);
    expect(result.stats).toBeNull();
    expect(events).toEqual(["phase:engine", "phase:error"]);
    expect(session.busy).toBe(false);
});

test("book timing: cancel() during the wait for a lookup that never settles ends the run", async () => {
    const g = game(ITALIAN);
    const asked: string[][] = [];
    const never: BookLookup = (fens) => {
        asked.push(fens);
        return new Promise(() => {});
    };
    const log: string[] = [];
    let session: ReviewSession | null = null;
    const rec = recorder(log, {
        onEngineProgress: (done, total) => {
            if (done === total) setTimeout(() => session?.cancel(), 10);
        },
    });
    session = new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, book: never },
        options(),
        rec.listener,
    );
    const outcome = await Promise.race([
        session.start().then((result) => result.phase),
        sleep(1000).then(() => "still waiting"),
    ]);

    expect(asked).toHaveLength(1);
    expect(outcome).toBe("cancelled");
    expect(log).not.toContain("stats");
    expect(log.some((event) => event.startsWith("move:"))).toBe(false);
    await expectSilentAfter(rec);
});

// ---------------------------------------------------------------------------------------------
// Endings
// ---------------------------------------------------------------------------------------------

test("a game ending in a threefold repetition: the last position is a draw, not sent", async () => {
    const g = game("Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8");
    const fake = fakeEngine(g);
    const result = await new ReviewSession(g, { engine: fake.engine }, options()).start();
    expect(result.positions[8]?.terminal).toBe("repetition");
    expect(result.positions[8]?.winWhite).toBe(50);
    expect(fake.calls[0].queries.map((q) => q.moves.length)).toEqual([7, 6, 5, 4, 3, 2, 1, 0]);
    expect(result.moves[8]?.classification).not.toBe(null);
});

// ---------------------------------------------------------------------------------------------
// Coach
// ---------------------------------------------------------------------------------------------

test("coach: one comment per graded, non-forced ply, tiers, usage, transcripts, summary last", async () => {
    const g = game(MISTAKE_GAME);
    const llm = fakeLlm();
    const transcripts: (number | null)[] = [];
    const rec = recorder([], { onTranscript: (t) => transcripts.push(t.ply) });
    const result = await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine, llm: llm.provider },
        options(),
        rec.listener,
    ).start();

    expect(result.moves.slice(1).map((m) => m?.classification)).toEqual([
        "best",
        "mistake",
        "best",
        "forced",
        "best",
        "best",
    ]);
    expect(result.coach[4]).toBe(null);
    for (const p of [1, 2, 3, 5, 6]) {
        expect(result.coach[p]?.status).toBe("done");
        expect(result.coach[p]?.tier).toBe(p === 2 ? "deep" : "brief");
        expect(result.coach[p]?.comment?.headline).toBe("A sound move.");
        expect(result.coach[p]?.model).toBe("fake-model");
    }
    expect(
        llm.requests
            .filter((r) => r.kind === "move")
            .map((r) => r.ply)
            .sort(),
    ).toEqual([1, 2, 3, 5, 6]);
    expect(result.summary?.status).toBe("done");
    expect(result.summary?.summary?.takeaways).toEqual(["Develop the pieces before attacking."]);
    expect(result.usage).toEqual(
        sumUsage([...result.coach.map((entry) => entry?.usage), result.summary?.usage]),
    );
    expect(transcripts.slice(0, 5).sort()).toEqual([1, 2, 3, 5, 6]);
    expect(transcripts[5]).toBe(null);
    expect(transcripts).toHaveLength(6);
    const e = rec.events;
    expect(e.indexOf("summary:running")).toBeGreaterThan(
        lastIndex(e, (x) => x.startsWith("coach:")),
    );
    expect(lastIndex(e, (x) => x.startsWith("usage:"))).toBeGreaterThan(-1);
    expectSettled(result);
    await expectSilentAfter(rec);
});

test("coach: key moments run before routine moves, and focus() moves a queued job to the front", async () => {
    const g = game(MISTAKE_GAME);
    const llm = fakeLlm(slow(5));
    await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 1 }),
    ).start();
    expect(llm.requests.filter((r) => r.kind === "move").map((r) => r.ply)).toEqual([
        2, 1, 3, 5, 6,
    ]);

    const focused = fakeLlm(slow(5));
    let session: ReviewSession | null = null;
    const listener: SessionListener = {
        onCoach: (entry) => {
            if (entry.ply === 2 && entry.status === "running") session?.focus(6);
        },
    };
    session = new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine, llm: focused.provider },
        options({ concurrency: 1 }),
        listener,
    );
    await session.start();
    expect(focused.requests.filter((r) => r.kind === "move").map((r) => r.ply)).toEqual([
        2, 6, 1, 3, 5,
    ]);
});

test("a focus() made during the engine pass puts that ply's job first", async () => {
    const g = game(MISTAKE_GAME);
    const llm = fakeLlm(slow(2));
    let session: ReviewSession | null = null;
    session = new ReviewSession(
        g,
        { engine: mistakeEngine(g, { perQueryMs: 3 }).engine, llm: llm.provider },
        options({ concurrency: 1 }),
        { onPosition: () => session?.focus(5) },
    );
    await session.start();
    expect(llm.requests[0].ply).toBe(5);
    expect(llm.requests.filter((r) => r.kind === "move").map((r) => r.ply)).toEqual([
        5, 2, 1, 3, 6,
    ]);
});

test("probes go to the engine as probe searches, one at a time across the session", async () => {
    // Two mistakes (plies 2 and 3) give two deep jobs that run side by side.
    const g = game("e4 f5 d4 g5");
    const fake = fakeEngine(g, {
        lines: {
            1: [{ multipv: 1, depth: 12, score: cp(0), uci: ["e7e5"] }],
            2: [{ multipv: 1, depth: 12, score: cp(200), uci: ["b1c3"] }],
            3: [{ multipv: 1, depth: 12, score: cp(0), uci: ["g8f6"] }],
        },
        probeMs: 15,
    });
    const llm = fakeLlm((request) =>
        request.tools
            ? turn("", {
                  stop: "tool_use",
                  toolCalls: [
                      { id: "a", name: PROBE_TOOL.name, input: { from: "after", moves: ["pass"] } },
                      {
                          id: "b",
                          name: PROBE_TOOL.name,
                          input: { from: "before", moves: ["pass"] },
                      },
                  ] satisfies LlmToolCall[],
              })
            : turn(""),
    );
    const result = await new ReviewSession(
        g,
        { engine: fake.engine, llm: llm.provider },
        options({ concurrency: 3 }),
    ).start();

    const deep = result.coach.filter((entry) => entry?.tier === "deep");
    expect(deep.length).toBeGreaterThanOrEqual(2);
    for (const entry of deep) {
        expect(entry?.status).toBe("done");
        expect(entry?.probes).toHaveLength(2);
        expect(entry?.probes.every((p) => p.ok)).toBe(true);
    }
    const probeCalls = fake.calls.filter((call) => call.options.purpose === "probe");
    expect(probeCalls.length).toBe(deep.length * 2);
    for (const call of probeCalls) {
        expect(call.options.limit).toEqual(options().probeLimit);
        expect(call.queries).toHaveLength(1);
        expect(call.queries[0].multipv).toBe(1);
    }
    expect(fake.maxActiveProbes).toBe(1);
    expect(
        result.coach
            .filter((entry) => entry?.tier === "brief")
            .every((e) => e?.probes.length === 0),
    ).toBe(true);
});

// ---------------------------------------------------------------------------------------------
// Coach failures
// ---------------------------------------------------------------------------------------------

/** Eight quiet plies: eight brief jobs. */
const LONG_GAME = "e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Be7";

test("a fatal error halts the coach once, even when three running jobs fail with it", async () => {
    const g = game(LONG_GAME);
    const llm = fakeLlm(async (request) => {
        await sleep(10);
        return request.kind === "move" ? new LlmError("auth", "Invalid API key", 401) : turn("");
    });
    const rec = recorder();
    const session = new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 3 }),
        rec.listener,
    );
    const result = await session.start();

    expect(result.phase).toBe("done");
    expect(result.coachHalted).toEqual({ kind: "auth", message: "Invalid API key" });
    expect(rec.events.filter((e) => e.startsWith("halted:"))).toEqual(["halted:auth"]);
    const statuses = result.coach.slice(1).map((entry) => entry?.status);
    expect(statuses.filter((s) => s === "error")).toHaveLength(3);
    expect(statuses.filter((s) => s === "skipped")).toHaveLength(5);
    expect(llm.requests).toHaveLength(3);
    expect(result.summary).toBe(null);
    expect(result.moves.slice(1).every((m) => m !== null)).toBe(true);
    expectSettled(result);

    // The key is fixed: a retry fills every gap and writes the summary.
    llm.behaviour = () => turn("");
    const mark = rec.count();
    await session.retryCoach();
    const after = session.snapshot();
    expect(rec.events.slice(mark).filter((e) => e.startsWith("halted:"))).toEqual(["halted:null"]);
    expect(after.coachHalted).toBe(null);
    expect(after.coach.slice(1).every((entry) => entry?.status === "done")).toBe(true);
    expect(after.summary?.status).toBe("done");
    expect(after.phase).toBe("done");
    expectSettled(after);
});

function failing(kind: LlmErrorKind): LlmError {
    return new LlmError(kind, `failure: ${kind}`);
}

test("three counted failures in a row halt the coach", async () => {
    const g = game(LONG_GAME);
    const llm = fakeLlm((request) =>
        request.kind === "move" ? failing("invalid_response") : turn(""),
    );
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 1 }),
    ).start();
    expect(result.coachHalted?.kind).toBe("invalid_response");
    expect(llm.requests).toHaveLength(3);
    const statuses = result.coach.slice(1).map((entry) => entry?.status);
    expect(statuses.filter((s) => s === "error")).toHaveLength(3);
    expect(statuses.filter((s) => s === "skipped")).toHaveLength(5);
    expect(result.phase).toBe("done");
});

test("a failure between successes does not halt the coach", async () => {
    const g = game(LONG_GAME);
    let count = 0;
    const llm = fakeLlm((request) => {
        if (request.kind === "summary") return turn("");
        count++;
        return count % 2 === 0 ? failing("refusal") : turn("");
    });
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 1 }),
    ).start();
    expect(result.coachHalted).toBe(null);
    const statuses = result.coach.slice(1).map((entry) => entry?.status);
    expect(statuses.filter((s) => s === "error")).toHaveLength(4);
    expect(statuses.filter((s) => s === "done")).toHaveLength(4);
    expect(result.summary?.status).toBe("done");
});

test("three simultaneous rate-limit failures count once: retried, then no halt", async () => {
    const g = game(LONG_GAME);
    const failed = new Set<number>();
    const llm = fakeLlm(async (request) => {
        if (request.kind === "summary") return turn("");
        const ply = request.ply as number;
        if (request.attempt === 0 && failed.size < 3) failed.add(ply);
        await sleep(5);
        return failed.has(ply) ? failing("rate_limit") : turn("");
    });
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 3 }),
    ).start();

    expect(result.coachHalted).toBe(null);
    expect(failed.size).toBe(3);
    for (const ply of failed) {
        expect(result.coach[ply]?.status).toBe("error");
        expect(result.coach[ply]?.error?.kind).toBe("rate_limit");
        expect(llm.requests.filter((r) => r.ply === ply)).toHaveLength(2);
    }
    const done = result.coach.filter((entry) => entry?.status === "done");
    expect(done).toHaveLength(5);
    expect(result.summary?.status).toBe("done");
});

test("a transient failure is retried once and the second answer is kept", async () => {
    const g = game(ITALIAN);
    const llm = fakeLlm((request) =>
        request.kind === "move" && request.ply === 1 && request.attempt === 0
            ? failing("overloaded")
            : turn(""),
    );
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 1 }),
    ).start();
    expect(result.coach[1]?.status).toBe("done");
    expect(llm.requests.filter((r) => r.ply === 1)).toHaveLength(2);
    expect(result.coach.slice(1).every((entry) => entry?.status === "done")).toBe(true);
});

test("retryCoach() on a review whose coach never ran creates the jobs (restore, focus, no start)", async () => {
    const g = game(MISTAKE_GAME);
    const first = await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine },
        options(),
    ).start();
    expect(first.coach.every((entry) => entry === null)).toBe(true);

    const llm = fakeLlm(slow(5));
    const rec = recorder();
    const session = ReviewSession.restore(
        first,
        { engine: mistakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 1 }),
        rec.listener,
    );
    session.focus(5);
    const promise = session.retryCoach();
    expect(session.busy).toBe(true);
    expect(session.retryCoach()).toBe(promise);
    expect(() => session.start()).toThrow(/restored/);
    await promise;

    const result = session.snapshot();
    expect(llm.requests.filter((r) => r.kind === "move").map((r) => r.ply)).toEqual([
        5, 2, 1, 3, 6,
    ]);
    expect(result.coach.slice(1).map((entry) => entry?.status ?? null)).toEqual([
        "done",
        "done",
        "done",
        null,
        "done",
        "done",
    ]);
    expect(result.summary?.status).toBe("done");
    expect(result.phase).toBe("done");
    expect(rec.events.filter((e) => e.startsWith("phase:"))).toEqual(["phase:coach", "phase:done"]);
    expect(session.busy).toBe(false);
    await expectSilentAfter(rec);
});

test("retryCoach() restricted to some plies leaves the others alone", async () => {
    const g = game(MISTAKE_GAME);
    const first = await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine },
        options(),
    ).start();
    const llm = fakeLlm();
    const session = ReviewSession.restore(
        first,
        { engine: mistakeEngine(g).engine, llm: llm.provider },
        options({ summary: false }),
    );
    await session.retryCoach([2, 4]);
    const result = session.snapshot();
    expect(result.coach.slice(1).map((entry) => entry?.status ?? null)).toEqual([
        null,
        "done",
        null,
        null,
        null,
        null,
    ]);
    expect(result.summary).toBe(null);
});

test("retryCoach() without an LLM is a no-op", async () => {
    const g = game(ITALIAN);
    const session = new ReviewSession(g, { engine: fakeEngine(g).engine }, options());
    expect(() => session.retryCoach()).toThrow(/has run or was restored/);
    const result = await session.start();
    await session.retryCoach();
    expect(session.snapshot()).toEqual(result);
});

// ---------------------------------------------------------------------------------------------
// Stopping
// ---------------------------------------------------------------------------------------------

test("engine failure: phase error, the positions that arrived are kept, nothing is graded", async () => {
    const g = game(ITALIAN);
    const fake = fakeEngine(g, { failAfter: 2 });
    const llm = fakeLlm();
    const rec = recorder();
    const result = await new ReviewSession(
        g,
        { engine: fake.engine, llm: llm.provider },
        options(),
        rec.listener,
    ).start();

    expect(result.phase).toBe("error");
    expect(result.engineError).toBe("engine process died");
    expect(result.moves.every((m) => m === null)).toBe(true);
    expect(result.stats).toBe(null);
    expect(result.positions.filter((p) => p !== null).map((p) => p?.index)).toEqual([5, 6]);
    expect(rec.events.some((e) => e.startsWith("move:") || e === "stats")).toBe(false);
    expect(llm.requests).toHaveLength(0);
    expect(rec.events.filter((e) => e.startsWith("phase:"))).toEqual([
        "phase:engine",
        "phase:error",
    ]);
    await expectSilentAfter(rec);
});

test("cancel during the engine pass: phase cancelled, nothing graded, nothing emitted afterwards", async () => {
    const g = game(ITALIAN);
    const fake = fakeEngine(g, { perQueryMs: 10 });
    let session: ReviewSession | null = null;
    const rec = recorder([], {
        onPosition: () => session?.cancel(),
    });
    session = new ReviewSession(g, { engine: fake.engine }, options(), rec.listener);
    const result = await session.start();

    expect(result.phase).toBe("cancelled");
    expect(result.moves.every((m) => m === null)).toBe(true);
    expect(result.stats).toBe(null);
    expect(result.positions.filter((p) => p !== null)).toHaveLength(1);
    expect(rec.events.at(-1)).toBe("phase:cancelled");
    await expectSilentAfter(rec);
    session.cancel();
});

test("cancel while two coach jobs run: both skipped, resolves only after both ended", async () => {
    const g = game(ITALIAN);
    let ended = 0;
    let session: ReviewSession | null = null;
    const llm = fakeLlm(async (request) => {
        // Both requests are in flight: cancel the review.
        if (llm.active === 2) queueMicrotask(() => session?.cancel());
        try {
            await wait(10_000, request.signal, aborted);
            return turn("");
        } catch (error) {
            // A slow transport: the abort takes a moment to come back.
            await sleep(20);
            throw error;
        } finally {
            ended++;
        }
    });
    const rec = recorder();
    session = new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options({ concurrency: 2 }),
        rec.listener,
    );
    const result = await session.start();

    expect(llm.requests).toHaveLength(2);
    expect(ended).toBe(2);
    expect(result.phase).toBe("cancelled");
    expect(result.coach.slice(1).every((entry) => entry?.status === "skipped")).toBe(true);
    expect(result.summary).toBe(null);
    expect(result.moves.slice(1).every((m) => m !== null)).toBe(true);
    expectSettled(result);
    expect(rec.events.at(-1)).toBe("phase:cancelled");
    await expectSilentAfter(rec);

    // The engine pass had finished, so a later retry closes as "done".
    llm.behaviour = () => turn("");
    await session.retryCoach();
    expect(session.snapshot().phase).toBe("done");
    expect(
        session
            .snapshot()
            .coach.slice(1)
            .every((entry) => entry?.status === "done"),
    ).toBe(true);
});

test("cancel during the summary: the summary is skipped", async () => {
    const g = game(ITALIAN);
    const llm = fakeLlm(async (request) => {
        if (request.kind === "summary") await wait(10_000, request.signal, aborted);
        return turn("");
    });
    let session: ReviewSession | null = null;
    const rec = recorder([], {
        onSummary: (entry) => {
            if (entry.status === "running") session?.cancel();
        },
    });
    session = new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: llm.provider },
        options(),
        rec.listener,
    );
    const result = await session.start();
    expect(result.summary?.status).toBe("skipped");
    expect(result.phase).toBe("cancelled");
    expect(result.coach.slice(1).every((entry) => entry?.status === "done")).toBe(true);
    await expectSilentAfter(rec);
});

test("cancel() before start(): start resolves at once as cancelled", async () => {
    const g = game(ITALIAN);
    const fake = fakeEngine(g);
    const rec = recorder();
    const session = new ReviewSession(g, { engine: fake.engine }, options(), rec.listener);
    session.cancel();
    session.cancel();
    const result = await session.start();
    expect(result.phase).toBe("cancelled");
    expect(fake.calls).toHaveLength(0);
    expect(result.positions.every((p) => p === null)).toBe(true);
    expect(() => session.start()).toThrow(/already called/);
    await expectSilentAfter(rec);
});

test("restore turns interrupted entries into skipped ones and adopts the stored state", async () => {
    const g = game(MISTAKE_GAME);
    const done = await new ReviewSession(
        g,
        { engine: mistakeEngine(g).engine, llm: fakeLlm().provider },
        options(),
    ).start();
    const stored: ReviewResult = {
        ...done,
        phase: "coach",
        coach: done.coach.map((entry, p) =>
            entry === null
                ? null
                : { ...entry, status: p === 1 ? "running" : p === 2 ? "queued" : entry.status },
        ),
        summary: done.summary ? { ...done.summary, status: "running" } : null,
    };
    const session = ReviewSession.restore(stored, { engine: mistakeEngine(g).engine }, options());
    const result = session.snapshot();
    expect(result.phase).toBe("cancelled");
    expect(result.coach[1]?.status).toBe("skipped");
    expect(result.coach[2]?.status).toBe("skipped");
    expect(result.coach[3]?.status).toBe("done");
    expect(result.summary?.status).toBe("skipped");
    expect(stored.coach[1]?.status).toBe("running");
    expect(result.usage).toEqual(done.usage);
    expect(result.moves).toEqual(done.moves);
    expectSettled(result);
});

test("a listener that throws does not break the review", async () => {
    const g = game(ITALIAN);
    const listener: SessionListener = {
        onPosition: () => {
            throw new Error("listener bug");
        },
        onMove: () => {
            throw new Error("listener bug");
        },
    };
    const result = await new ReviewSession(
        g,
        { engine: fakeEngine(g).engine, llm: fakeLlm().provider },
        options(),
        listener,
    ).start();
    expect(result.phase).toBe("done");
    expect(result.coach.slice(1).every((entry) => entry?.status === "done")).toBe(true);
});

test("payloads are fresh objects: a stored entry is never mutated after it was emitted", async () => {
    const g = game(MISTAKE_GAME);
    const seen: { entry: unknown; copy: string }[] = [];
    const listener: SessionListener = {
        onCoach: (entry) => seen.push({ entry, copy: JSON.stringify(entry) }),
        onPosition: (position) => seen.push({ entry: position, copy: JSON.stringify(position) }),
        onUsage: (usage) => seen.push({ entry: usage, copy: JSON.stringify(usage) }),
    };
    const deps: SessionDeps = { engine: mistakeEngine(g).engine, llm: fakeLlm().provider };
    await new ReviewSession(g, deps, options(), listener).start();
    for (const { entry, copy } of seen) expect(JSON.stringify(entry)).toBe(copy);
});

test("a result the engine reports after its promise settled is ignored", async () => {
    const g = game(ITALIAN);
    const engine: ReviewEngine = {
        analyze: (queries, run) =>
            new Promise((_, reject) => {
                run.signal?.addEventListener("abort", () => {
                    reject(new ReviewAbortError());
                    setTimeout(() => run.onResult?.(0, []), 5);
                });
            }),
    };
    const rec = recorder();
    const session = new ReviewSession(g, { engine }, options(), rec.listener);
    const promise = session.start();
    session.cancel();
    const result = await promise;
    expect(result.phase).toBe("cancelled");
    await expectSilentAfter(rec);
    expect(session.snapshot().positions.every((p) => p === null)).toBe(true);
});
