import { INITIAL_FEN } from "chessops/fen";
import { makeUci } from "chessops/util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GoMode } from "@/bindings";
import { LlmError, type LlmProvider, type LlmTurn } from "@/review/coach/llm";
import { ReviewAbortError, ReviewEngineError } from "@/review/errors";
import { buildReviewGame, legalMoves, parsePosition, positionFen } from "@/review/game";
import type {
    CoachEntry,
    EngineLine,
    EngineRunOptions,
    LlmUsage,
    ReviewEngine,
    ReviewGame,
} from "@/review/types";
import {
    getReviewStore,
    isGameRunningElsewhere,
    isReviewTabClosed,
    peekReviewStore,
    subscribeRunningGames,
} from "@/state/store/review";
import type { LocalEngine } from "@/utils/engines";
import type { CoachAvailability, CoachSetup } from "../review/coachSetup";
import {
    __setReviewControllerDeps,
    cancelReview,
    CHECKPOINT_INTERVAL_MS,
    consumeReviewAutoStart,
    discardReview,
    disposeReview,
    ensureReviewLoaded,
    flushReviewCheckpoints,
    focusReviewPly,
    isReviewRunning,
    refreshReviewFromDisk,
    requestReviewAutoStart,
    retryReviewCoach,
    saveReviewsOnUnload,
    startReview,
} from "../review/controller";
import { isSavable, parseSavedReview, serializeReview } from "../review/persistence";

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

/** Lets every pending promise chain run (no timer is involved). */
async function flush(): Promise<void> {
    for (let i = 0; i < 300; i++) await Promise.resolve();
}

// 1. e4 e5 2. Nf3 Nc6 3. Bb5 a6
const GAME = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6"], {
    white: "alice",
    black: "bob",
});
const OTHER_GAME = buildReviewGame(INITIAL_FEN, ["d4", "d5", "c4", "e6"]);

const ENGINE: LocalEngine = {
    type: "local",
    id: "sf",
    name: "Stockfish",
    version: "16",
    path: "/usr/games/stockfish",
    settings: [],
};

const DEPTH: GoMode = { t: "Depth", c: 12 };

let tabCounter = 0;
function newTab(): string {
    tabCounter += 1;
    return `tab-${tabCounter}`;
}

// ---------------------------------------------------------------------------------------------
// Fake engine: the game's own next move at `score`; optionally held until `gate` resolves
// ---------------------------------------------------------------------------------------------

interface EngineScript {
    score?: number;
    gate?: Promise<void>;
    /** Keep going after an abort (to produce late callbacks). */
    ignoreSignal?: boolean;
    fail?: string;
}

interface EngineLog {
    created: number;
    signals: AbortSignal[];
}

function scriptedEngine(script: EngineScript, log: EngineLog): ReviewEngine {
    return {
        async analyze(queries, options: EngineRunOptions): Promise<EngineLine[][]> {
            if (options.signal) log.signals.push(options.signal);
            if (script.gate) {
                const aborted = new Promise<never>((_, reject) => {
                    if (script.ignoreSignal) return;
                    options.signal?.addEventListener("abort", () => reject(new ReviewAbortError()));
                });
                await Promise.race([script.gate, aborted]);
            }
            if (script.fail) throw new ReviewEngineError(script.fail);
            const results = queries.map((query) => {
                const game = buildReviewGame(query.fen, query.moves);
                const index = query.moves.length;
                const owner = [GAME, OTHER_GAME].find((g) =>
                    g.plies.slice(0, index).every((p, i) => p.uci === game.plies[i]?.uci),
                ) as ReviewGame;
                const uci =
                    index < owner.plies.length
                        ? owner.plies[index].uci
                        : makeUci(legalMoves(parsePosition(positionFen(owner, index)))[0]);
                const line: EngineLine = {
                    multipv: 1,
                    depth: 12,
                    score: { type: "cp", value: script.score ?? 20 },
                    uci: [uci],
                };
                return [line];
            });
            results.forEach((lines, q) => options.onResult?.(q, lines));
            return results;
        },
    };
}

// ---------------------------------------------------------------------------------------------
// Fake LLM provider: answers at once, fails, or waits until the test releases the request
// ---------------------------------------------------------------------------------------------

const USAGE: LlmUsage = {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 1,
};

const COMMENT = JSON.stringify({
    headline: "A sound move.",
    explanation: "It keeps the balance and develops the game.",
    alternatives: [],
    concepts: ["development"],
});

const SUMMARY = JSON.stringify({
    summary: "A quiet opening in which both sides developed.",
    takeaways: ["Develop the pieces first."],
});

interface Pending {
    kind: "move" | "summary";
    release(): void;
}

/** "MOVE UNDER REVIEW\n3. Bb5 - played by ..." -> 5. */
function plyOf(user: string): number | null {
    const match = /MOVE UNDER REVIEW\n(\d+)(\.\.\.|\.)/.exec(user);
    return match === null ? null : (Number(match[1]) - 1) * 2 + (match[2] === "..." ? 2 : 1);
}

class FakeLlm {
    mode: "answer" | "hold" | LlmError = "answer";
    requests = 0;
    /** Ply of every move request, in the order they were sent. */
    plies: (number | null)[] = [];
    pending: Pending[] = [];
    readonly provider: LlmProvider;

    constructor(model = "fake-model") {
        this.provider = {
            id: "fake",
            model,
            startConversation: (options) => {
                const kind = options.output?.name === "game_summary" ? "summary" : "move";
                return {
                    send: async (input, signal) => {
                        this.requests++;
                        if (kind === "move" && "user" in input) this.plies.push(plyOf(input.user));
                        if (this.mode instanceof LlmError) throw this.mode;
                        if (this.mode === "hold") {
                            await new Promise<void>((resolve, reject) => {
                                this.pending.push({ kind, release: resolve });
                                signal?.addEventListener("abort", () =>
                                    reject(new LlmError("aborted", "The request was cancelled.")),
                                );
                            });
                        }
                        const turn: LlmTurn = {
                            text: kind === "move" ? COMMENT : SUMMARY,
                            toolCalls: [],
                            stop: "end",
                            usage: USAGE,
                            model,
                        };
                        return turn;
                    },
                };
            },
        };
    }

    /** Releases the first `count` held move requests. */
    releaseMoves(count: number): void {
        for (let i = 0; i < count; i++) {
            const index = this.pending.findIndex((p) => p.kind === "move");
            if (index < 0) return;
            this.pending.splice(index, 1)[0].release();
        }
    }

    releaseAll(): void {
        for (const p of this.pending.splice(0)) p.release();
    }
}

// ---------------------------------------------------------------------------------------------
// Fake controller dependencies
// ---------------------------------------------------------------------------------------------

interface SaveRecord {
    key: string;
    phase: string;
    statuses: (string | null)[];
    model: string | null;
}

interface Env {
    files: Map<string, string>;
    saves: SaveRecord[];
    loads: number;
    removes: number;
    engineLog: EngineLog;
    engineScript: EngineScript;
    /** Script per created engine, used in creation order before `engineScript`. */
    engineScripts: EngineScript[];
    llm: FakeLlm | null;
    model: string;
    setupGate: Promise<void> | null;
    saveGate: Promise<void> | null;
    removeGate: Promise<void> | null;
    loadGate: Promise<void> | null;
    statusCalls: number;
    concurrency: number;
}

let env: Env;

function availability(): CoachAvailability {
    return {
        unavailable: env.llm === null ? "missing-key" : null,
        providerId: "anthropic",
        model: env.model,
        concurrency: env.concurrency,
        tools: false,
        language: "English",
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    env = {
        files: new Map(),
        saves: [],
        loads: 0,
        removes: 0,
        engineLog: { created: 0, signals: [] },
        engineScript: {},
        engineScripts: [],
        llm: null,
        model: "fake-model",
        setupGate: null,
        saveGate: null,
        removeGate: null,
        loadGate: null,
        statusCalls: 0,
        concurrency: 3,
    };
    __setReviewControllerDeps({
        createEngine: () => {
            const script = env.engineScripts[env.engineLog.created] ?? env.engineScript;
            env.engineLog.created++;
            return scriptedEngine(script, env.engineLog);
        },
        book: async (fens) => fens.map(() => null),
        readCoachStatus: () => {
            env.statusCalls++;
            return availability();
        },
        readCoachSetup: async (): Promise<CoachSetup> => {
            const gate = env.setupGate;
            const llm = env.llm;
            const status = availability();
            if (gate) await gate;
            return { ...status, provider: llm?.provider ?? null };
        },
        save: async (result, meta) => {
            if (env.saveGate) await env.saveGate;
            if (!isSavable(result)) return null;
            const now = new Date();
            env.files.set(result.game.key, serializeReview(result, meta, now));
            env.saves.push({
                key: result.game.key,
                phase: result.phase,
                statuses: result.coach.map((c) => c?.status ?? null),
                model: meta.model,
            });
            return now.toISOString();
        },
        load: async (key) => {
            env.loads++;
            if (env.loadGate) await env.loadGate;
            const text = env.files.get(key);
            return text === undefined ? null : parseSavedReview(text, key);
        },
        remove: async (key) => {
            if (env.removeGate) await env.removeGate;
            env.removes++;
            env.files.delete(key);
        },
        pauseLiveEngines: () => undefined,
    });
});

afterEach(() => {
    __setReviewControllerDeps(null);
    vi.useRealTimers();
});

function start(tabId: string, game: ReviewGame = GAME, goMode: GoMode = DEPTH): Promise<void> {
    return startReview({ tabId, game, engine: ENGINE, goMode, perspective: "white" });
}

function eligiblePlies(tabId: string): number[] {
    const moves = getReviewStore(tabId).getState().moves;
    return moves
        .filter((m) => m !== null && m.classification !== null && m.classification !== "forced")
        .map((m) => m?.ply as number);
}

function statuses(tabId: string): (string | null)[] {
    return getReviewStore(tabId)
        .getState()
        .coach.map((c: CoachEntry | null) => c?.status ?? null);
}

/** A finished review of GAME saved without comments, then rewritten by `edit`. */
async function seedSavedReview(edit?: (coach: (CoachEntry | null)[]) => void): Promise<void> {
    const tab = newTab();
    await start(tab);
    const state = getReviewStore(tab).getState();
    disposeReview(tab);
    if (edit === undefined) return;
    const result = {
        game: GAME,
        phase: state.phase,
        positions: state.positions,
        moves: state.moves,
        coach: [...state.coach],
        stats: state.stats,
        summary: state.summary,
        usage: state.usage,
        coachHalted: state.coachHalted,
        engineError: state.engineError,
    };
    edit(result.coach);
    env.files.set(GAME.key, serializeReview(result, state.meta!, new Date()));
    env.saves = [];
}

function failedEntry(ply: number): CoachEntry {
    return {
        ply,
        tier: "brief",
        status: "error",
        comment: null,
        unverified: [],
        probes: [],
        error: { kind: "overloaded", message: "The provider is overloaded." },
        usage: null,
        model: null,
    };
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

test("a review without a coach provider fills the store, finishes and is saved exactly once", async () => {
    const tab = newTab();
    const run = start(tab);
    expect(isReviewRunning(tab)).toBe(true);
    expect(getReviewStore(tab).getState().phase).toBe("engine");
    await run;

    const s = getReviewStore(tab).getState();
    expect(s.running).toBe(false);
    expect(s.phase).toBe("done");
    expect(s.gameKey).toBe(GAME.key);
    expect(s.positions.every((p) => p !== null)).toBe(true);
    expect(s.moves.slice(1).every((m) => m !== null)).toBe(true);
    expect(s.stats).not.toBeNull();
    expect(s.coach.every((c) => c === null)).toBe(true);
    expect(s.summary).toBeNull();
    expect(s.meta).toMatchObject({
        engineId: "sf",
        engineName: "Stockfish",
        limit: { type: "depth", value: 12 },
        provider: null,
        model: null,
        perspective: "white",
    });
    expect(env.saves).toHaveLength(1);
    expect(env.saves[0].phase).toBe("done");
    expect(s.meta?.savedAt).not.toBeNull();
    disposeReview(tab);
});

test("a second start replaces the first: its late callbacks do not touch the store", async () => {
    const tab = newTab();
    const firstGate = deferred();
    env.engineScripts = [
        { score: 999, gate: firstGate.promise, ignoreSignal: true },
        { score: 20 },
    ];
    const first = start(tab);
    await flush();
    expect(env.engineLog.created).toBe(1);

    await start(tab);
    expect(env.engineLog.signals[0].aborted).toBe(true);
    const done = getReviewStore(tab).getState();
    expect(done.phase).toBe("done");

    // The replaced engine answers only now, with very different scores.
    firstGate.resolve();
    await first;
    await flush();
    const after = getReviewStore(tab).getState();
    expect(after).toBe(done);
    const scores = after.positions.flatMap((p) => p?.lines.map((l) => l.score.value) ?? []);
    expect(scores.length).toBeGreaterThan(0);
    expect(scores).not.toContain(999);
    expect(env.saves).toHaveLength(1);
    expect(env.files.get(GAME.key)).not.toContain("999");
    disposeReview(tab);
});

test("a start superseded while it awaited the coach setup never builds a session", async () => {
    const tab = newTab();
    const gate = deferred();
    env.setupGate = gate.promise;
    const first = start(tab);
    const second = start(tab, OTHER_GAME);
    env.setupGate = null;
    gate.resolve();
    await Promise.all([first, second]);
    expect(env.engineLog.created).toBe(1);
    expect(getReviewStore(tab).getState().gameKey).toBe(OTHER_GAME.key);
    expect(getReviewStore(tab).getState().phase).toBe("done");
    disposeReview(tab);
});

test("cancel during the engine pass: phase cancelled, nothing saved", async () => {
    const tab = newTab();
    env.engineScript = { gate: deferred().promise };
    const run = start(tab);
    await flush();
    cancelReview(tab);
    await run;
    const s = getReviewStore(tab).getState();
    expect(s.phase).toBe("cancelled");
    expect(s.running).toBe(false);
    expect(s.moves.every((m) => m === null)).toBe(true);
    expect(env.saves).toHaveLength(0);
    disposeReview(tab);
});

test("cancel while the coach setup is still pending stops the run before the engine works", async () => {
    const tab = newTab();
    const gate = deferred();
    env.setupGate = gate.promise;
    const run = start(tab);
    cancelReview(tab);
    gate.resolve();
    await run;
    expect(getReviewStore(tab).getState().phase).toBe("cancelled");
    expect(isReviewRunning(tab)).toBe(false);
    expect(env.saves).toHaveLength(0);
    disposeReview(tab);
});

test("an engine failure ends up in the store", async () => {
    const tab = newTab();
    env.engineScript = { fail: "engine process died" };
    await start(tab);
    const s = getReviewStore(tab).getState();
    expect(s.phase).toBe("error");
    expect(s.engineError).toContain("engine process died");
    expect(s.engineErrorSeen).toBe(false);
    expect(s.running).toBe(false);
    expect(env.saves).toHaveLength(0);
    disposeReview(tab);
});

test("an invalid goMode rejects and leaves everything untouched", async () => {
    const tab = newTab();
    await expect(start(tab, GAME, { t: "Infinite" })).rejects.toThrow("depth, time or nodes");
    expect(peekReviewStore(tab)).toBeUndefined();
    expect(env.statusCalls).toBe(0);
    expect(env.engineLog.created).toBe(0);

    const loaded = newTab();
    getReviewStore(loaded)
        .getState()
        .begin(OTHER_GAME, {
            engineId: null,
            engineName: "x",
            limit: { type: "depth", value: 1 },
            provider: null,
            model: null,
            perspective: "both",
            language: "English",
            savedAt: null,
        });
    const before = getReviewStore(loaded).getState();
    await expect(
        start(loaded, GAME, { t: "PlayersTime", c: { white: 1, black: 1, winc: 0, binc: 0 } }),
    ).rejects.toThrow("depth, time or nodes");
    expect(getReviewStore(loaded).getState()).toBe(before);
    disposeReview(tab);
    disposeReview(loaded);
});

test("disposeReview cancels the run and removes the store", async () => {
    const tab = newTab();
    env.engineScript = { gate: deferred().promise };
    requestReviewAutoStart(tab);
    const run = start(tab);
    await flush();
    disposeReview(tab);
    expect(env.engineLog.signals[0].aborted).toBe(true);
    expect(peekReviewStore(tab)).toBeUndefined();
    expect(isReviewRunning(tab)).toBe(false);
    expect(consumeReviewAutoStart(tab)).toBe(false);
    await run;
    await flush();
    expect(peekReviewStore(tab)).toBeUndefined();
    // Abandoned during the engine pass: nothing to keep.
    expect(env.saves).toHaveLength(0);
});

test("focusReviewPly reaches the session: the focused ply is explained first", async () => {
    const tab = newTab();
    focusReviewPly(tab, 3);
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    env.concurrency = 1;
    const engineGate = deferred();
    env.engineScript = { gate: engineGate.promise };
    const run = start(tab);
    await flush();
    // Given during the engine pass, after an earlier focus made before the run existed.
    focusReviewPly(tab, 5);
    engineGate.resolve();
    await flush();
    expect(llm.plies).toEqual([5]);
    llm.mode = "answer";
    llm.releaseAll();
    await run;
    expect(getReviewStore(tab).getState().phase).toBe("done");
    disposeReview(tab);
});

test("a focus given before the session exists is handed to it", async () => {
    const tab = newTab();
    const gate = deferred();
    env.setupGate = gate.promise;
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    env.concurrency = 1;
    const run = start(tab);
    focusReviewPly(tab, 4);
    gate.resolve();
    await flush();
    expect(llm.plies).toEqual([4]);
    llm.mode = "answer";
    llm.releaseAll();
    await run;
    disposeReview(tab);
});

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

test("ensureReviewLoaded adopts a saved review, then is a no-op", async () => {
    await seedSavedReview();
    const tab = newTab();
    const loadsBefore = env.loads;
    await expect(ensureReviewLoaded(tab, GAME.key)).resolves.toBe(true);
    const s = getReviewStore(tab).getState();
    expect(s.gameKey).toBe(GAME.key);
    expect(s.running).toBe(false);
    expect(s.phase).toBe("done");
    expect(s.meta?.savedAt).not.toBeNull();
    expect(env.loads).toBe(loadsBefore + 1);

    await expect(ensureReviewLoaded(tab, GAME.key)).resolves.toBe(true);
    expect(env.loads).toBe(loadsBefore + 1);
    expect(getReviewStore(tab).getState()).toBe(s);
    disposeReview(tab);
});

test("ensureReviewLoaded: nothing saved -> false, concurrent calls share one load", async () => {
    const tab = newTab();
    const a = ensureReviewLoaded(tab, "nothing-here");
    const b = ensureReviewLoaded(tab, "nothing-here");
    expect(b).toBe(a);
    await expect(a).resolves.toBe(false);
    expect(env.loads).toBe(1);
    expect(getReviewStore(tab).getState().gameKey).toBeNull();
    disposeReview(tab);
});

test("a load that resolves after startReview was called does not adopt", async () => {
    await seedSavedReview();
    const tab = newTab();
    const gate = deferred();
    env.loadGate = gate.promise;
    const loading = ensureReviewLoaded(tab, GAME.key);
    await flush();
    env.engineScript = { gate: deferred().promise };
    const run = start(tab);
    await flush();
    gate.resolve();
    await expect(loading).resolves.toBe(false);
    const s = getReviewStore(tab).getState();
    expect(s.running).toBe(true);
    expect(s.phase).toBe("engine");
    expect(s.moves.every((m) => m === null)).toBe(true);
    await expect(ensureReviewLoaded(tab, OTHER_GAME.key)).resolves.toBe(false);
    cancelReview(tab);
    await run;
    disposeReview(tab);
});

// ---------------------------------------------------------------------------------------------
// Coach retries
// ---------------------------------------------------------------------------------------------

test("retryReviewCoach on a loaded review fills the failed entries and saves", async () => {
    await seedSavedReview((coach) => {
        coach[2] = failedEntry(2);
        coach[5] = failedEntry(5);
    });
    const tab = newTab();
    await ensureReviewLoaded(tab, GAME.key);
    expect(statuses(tab)[2]).toBe("error");

    env.llm = new FakeLlm();
    await retryReviewCoach({ tabId: tab, engine: null });
    const s = getReviewStore(tab).getState();
    expect(s.running).toBe(false);
    expect(s.coach[2]?.status).toBe("done");
    expect(s.coach[5]?.status).toBe("done");
    expect(s.summary?.status).toBe("done");
    expect(s.meta?.model).toBe("fake-model");
    expect(env.saves.length).toBeGreaterThanOrEqual(1);
    const last = env.saves[env.saves.length - 1];
    expect(last.statuses[2]).toBe("done");
    expect(last.statuses[5]).toBe("done");
    disposeReview(tab);
});

test("only the given plies are retried", async () => {
    await seedSavedReview((coach) => {
        coach[2] = failedEntry(2);
        coach[5] = failedEntry(5);
    });
    const tab = newTab();
    await ensureReviewLoaded(tab, GAME.key);
    env.llm = new FakeLlm();
    await retryReviewCoach({ tabId: tab, plies: [5], engine: ENGINE });
    expect(statuses(tab)[2]).toBe("error");
    expect(statuses(tab)[5]).toBe("done");
    disposeReview(tab);
});

test("a retry without a provider does nothing", async () => {
    await seedSavedReview((coach) => {
        coach[2] = failedEntry(2);
    });
    const tab = newTab();
    await ensureReviewLoaded(tab, GAME.key);
    await retryReviewCoach({ tabId: tab, engine: null });
    expect(isReviewRunning(tab)).toBe(false);
    expect(statuses(tab)[2]).toBe("error");
    expect(env.saves).toHaveLength(0);
    disposeReview(tab);
});

test("halted on a bad key, then a working provider: the retry fills the entries and updates the model", async () => {
    const tab = newTab();
    env.llm = new FakeLlm("old-model");
    env.model = "old-model";
    env.llm.mode = new LlmError("auth", "invalid x-api-key", 401);
    await start(tab);
    let s = getReviewStore(tab).getState();
    expect(s.coachHalted?.kind).toBe("auth");
    expect(s.meta?.model).toBe("old-model");
    expect(s.coach.some((c) => c?.status === "done")).toBe(false);

    env.llm = new FakeLlm("new-model");
    env.model = "new-model";
    await retryReviewCoach({ tabId: tab, engine: ENGINE });
    s = getReviewStore(tab).getState();
    expect(s.coachHalted).toBeNull();
    for (const ply of eligiblePlies(tab)) expect(s.coach[ply]?.status).toBe("done");
    expect(s.summary?.status).toBe("done");
    expect(s.meta?.model).toBe("new-model");
    expect(s.meta?.provider).toBe("anthropic");
    const saved = parseSavedReview(env.files.get(GAME.key) ?? "", GAME.key);
    expect(saved?.meta.model).toBe("new-model");
    disposeReview(tab);
});

test("a review that ran without a provider gets comments for every eligible ply once one appears", async () => {
    const tab = newTab();
    await start(tab);
    expect(statuses(tab).every((x) => x === null)).toBe(true);
    const eligible = eligiblePlies(tab);
    expect(eligible.length).toBeGreaterThan(0);

    env.llm = new FakeLlm();
    await retryReviewCoach({ tabId: tab, engine: null });
    const s = getReviewStore(tab).getState();
    for (const ply of eligible) {
        expect(s.coach[ply]?.status).toBe("done");
        expect(s.coach[ply]?.comment?.headline).toBe("A sound move.");
    }
    expect(s.meta?.provider).toBe("anthropic");
    expect(s.meta?.model).toBe("fake-model");
    disposeReview(tab);
});

test("retryReviewCoach is a no-op while a run is in flight", async () => {
    const tab = newTab();
    env.engineScript = { gate: deferred().promise };
    const run = start(tab);
    await flush();
    env.llm = new FakeLlm();
    await retryReviewCoach({ tabId: tab, engine: null });
    expect(env.llm.requests).toBe(0);
    expect(isReviewRunning(tab)).toBe(true);
    cancelReview(tab);
    await run;
    disposeReview(tab);
});

// ---------------------------------------------------------------------------------------------
// Checkpoints
// ---------------------------------------------------------------------------------------------

test("checkpoints: saved when the engine pass is complete, then throttled while comments arrive", async () => {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const run = start(tab);
    await flush();

    // Engine pass complete, the coach has started, no comment yet.
    expect(getReviewStore(tab).getState().phase).toBe("coach");
    expect(llm.pending.length).toBeGreaterThan(0);
    expect(statuses(tab).includes("done")).toBe(false);
    expect(env.saves).toHaveLength(1);
    expect(env.saves[0].phase).toBe("cancelled");
    expect(env.saves[0].statuses.includes("queued")).toBe(false);
    expect(env.saves[0].statuses.includes("running")).toBe(false);

    // Three comments within a second: one write at once, the rest waits for the interval.
    llm.releaseMoves(1);
    await flush();
    vi.advanceTimersByTime(300);
    llm.releaseMoves(1);
    await flush();
    vi.advanceTimersByTime(300);
    llm.releaseMoves(1);
    await flush();
    expect(env.saves).toHaveLength(2);
    expect(env.saves[1].statuses.filter((x) => x === "done")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CHECKPOINT_INTERVAL_MS - 1000);
    await flush();
    expect(env.saves).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(env.saves).toHaveLength(3);
    expect(env.saves[2].statuses.filter((x) => x === "done")).toHaveLength(3);

    // The end of the run: the trailing timer is dropped and the final save happens.
    llm.mode = "answer";
    llm.releaseAll();
    await flush();
    llm.releaseAll();
    await run;
    await flush();
    const finalSave = env.saves[env.saves.length - 1];
    expect(finalSave.phase).toBe("done");
    expect(getReviewStore(tab).getState().phase).toBe("done");
    const count = env.saves.length;
    await vi.advanceTimersByTimeAsync(CHECKPOINT_INTERVAL_MS * 2);
    await flush();
    expect(env.saves).toHaveLength(count);
    disposeReview(tab);
});

test("disposeReview during the coach phase leaves a saved review that a new tab adopts", async () => {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const run = start(tab);
    await flush();
    llm.releaseMoves(2);
    await flush();
    const done = statuses(tab)
        .map((x, ply) => (x === "done" ? ply : null))
        .filter((ply) => ply !== null);
    expect(done).toHaveLength(2);

    disposeReview(tab);
    await run;
    await flush();
    expect(peekReviewStore(tab)).toBeUndefined();

    const next = newTab();
    await expect(ensureReviewLoaded(next, GAME.key)).resolves.toBe(true);
    const s = getReviewStore(next).getState();
    expect(s.phase).toBe("cancelled");
    for (const ply of done) expect(s.coach[ply as number]?.status).toBe("done");
    expect(s.coach.some((c) => c?.status === "queued" || c?.status === "running")).toBe(false);
    expect(s.coach.some((c) => c?.status === "skipped")).toBe(true);
    expect(s.moves.slice(1).every((m) => m !== null)).toBe(true);
    disposeReview(next);
});

test("a start that replaces a run in its coach phase saves the old run first", async () => {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const first = start(tab);
    await flush();
    llm.releaseMoves(1);
    await flush();
    const before = env.saves.length;

    env.engineScript = { gate: deferred().promise };
    const second = start(tab, OTHER_GAME);
    await flush();
    expect(env.saves).toHaveLength(before + 1);
    const last = env.saves[before];
    expect(last.key).toBe(GAME.key);
    expect(last.phase).toBe("cancelled");
    expect(last.statuses.filter((x) => x === "done")).toHaveLength(1);
    expect(last.statuses.includes("queued") || last.statuses.includes("running")).toBe(false);
    await first;
    await flush();
    expect(env.saves).toHaveLength(before + 1);
    expect(getReviewStore(tab).getState().gameKey).toBe(OTHER_GAME.key);
    cancelReview(tab);
    await second;
    disposeReview(tab);
});

test("discardReview during the coach phase: no file afterwards, although a write was queued", async () => {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const saves = deferred();
    env.saveGate = saves.promise;
    const run = start(tab);
    await flush();
    llm.releaseMoves(1);
    await flush();
    // The engine-pass checkpoint and one comment checkpoint wait in the queue.
    expect(env.files.has(GAME.key)).toBe(false);

    const discarded = discardReview(tab);
    expect(getReviewStore(tab).getState().gameKey).toBeNull();
    saves.resolve();
    await discarded;
    await run;
    await flush();
    expect(env.saves.length).toBeGreaterThanOrEqual(1);
    expect(env.removes).toBe(1);
    expect(env.files.has(GAME.key)).toBe(false);
    expect(getReviewStore(tab).getState().gameKey).toBeNull();
    disposeReview(tab);
});

test("discardReview then ensureReviewLoaded at once: the read waits for the delete", async () => {
    const tab = newTab();
    await start(tab);
    expect(env.files.has(GAME.key)).toBe(true);

    const gate = deferred();
    env.removeGate = gate.promise;
    const discarded = discardReview(tab);
    const loading = ensureReviewLoaded(tab, GAME.key);
    await flush();
    expect(env.loads).toBe(0);
    gate.resolve();
    await discarded;
    await expect(loading).resolves.toBe(false);
    expect(getReviewStore(tab).getState().gameKey).toBeNull();
    disposeReview(tab);
});

test("nothing is saved for a run abandoned during the engine pass", async () => {
    const tab = newTab();
    env.engineScripts = [{ gate: deferred().promise }, { gate: deferred().promise }];
    const first = start(tab);
    await flush();
    const second = start(tab);
    await flush();
    await first;
    disposeReview(tab);
    await second;
    await flush();
    expect(env.saves).toHaveLength(0);
    expect(env.files.size).toBe(0);
});

test("two tabs on one game: a retry in the tab with older data keeps the other tab's comments", async () => {
    await seedSavedReview((coach) => {
        coach[2] = failedEntry(2);
        coach[3] = failedEntry(3);
    });
    const a = newTab();
    const b = newTab();
    await ensureReviewLoaded(a, GAME.key);
    await ensureReviewLoaded(b, GAME.key);
    env.llm = new FakeLlm();

    vi.setSystemTime(Date.now() + 1000);
    await retryReviewCoach({ tabId: a, engine: null });
    const written = env.saves[env.saves.length - 1].statuses;
    expect(written.slice(1).every((status) => status === "done")).toBe(true);

    vi.setSystemTime(Date.now() + 1000);
    getReviewStore(b).getState().setLastPly(4);
    await retryReviewCoach({ tabId: b, plies: [2], engine: null });
    const sb = getReviewStore(b).getState();
    expect(sb.running).toBe(false);
    expect(sb.lastPly).toBe(4);
    expect(statuses(b)).toEqual(written);
    const file = parseSavedReview(env.files.get(GAME.key) as string, GAME.key);
    expect(file?.result.coach.map((c) => c?.status ?? null)).toEqual(written);
    disposeReview(a);
    disposeReview(b);
});

test("a failing save or delete never rejects startReview or discardReview", async () => {
    const tab = newTab();
    __setReviewControllerDeps({
        createEngine: () => scriptedEngine({}, env.engineLog),
        book: async (fens) => fens.map(() => null),
        readCoachStatus: availability,
        readCoachSetup: async () => ({ ...availability(), provider: null }),
        save: () => Promise.reject(new Error("disk")),
        load: async () => null,
        remove: () => Promise.reject(new Error("disk")),
        pauseLiveEngines: () => undefined,
    });
    await expect(start(tab)).resolves.toBeUndefined();
    const s = getReviewStore(tab).getState();
    expect(s.phase).toBe("done");
    expect(s.meta?.savedAt).toBeNull();
    await expect(discardReview(tab)).resolves.toBeUndefined();
    expect(getReviewStore(tab).getState().gameKey).toBeNull();
    disposeReview(tab);
});

test("calls that arrive after disposeReview do not rebuild the tab's state", async () => {
    await seedSavedReview();
    const tab = newTab();
    await start(tab);
    disposeReview(tab);
    await expect(ensureReviewLoaded(tab, GAME.key)).resolves.toBe(false);
    await discardReview(tab);
    expect(peekReviewStore(tab)).toBeUndefined();
    expect(env.files.has(GAME.key)).toBe(true);
    await start(tab);
    expect(getReviewStore(tab).getState().phase).toBe("done");
    disposeReview(tab);
});

// ---------------------------------------------------------------------------------------------
// One-click start
// ---------------------------------------------------------------------------------------------

test("requestReviewAutoStart / consumeReviewAutoStart: true once, false after dispose", () => {
    const tab = newTab();
    expect(consumeReviewAutoStart(tab)).toBe(false);
    requestReviewAutoStart(tab);
    expect(consumeReviewAutoStart(tab)).toBe(true);
    expect(consumeReviewAutoStart(tab)).toBe(false);
    requestReviewAutoStart(tab);
    disposeReview(tab);
    expect(consumeReviewAutoStart(tab)).toBe(false);
});

test("disposeReview marks the tab closed; a new start in it reopens it", async () => {
    const tab = newTab();
    await start(tab);
    expect(isReviewTabClosed(tab)).toBe(false);
    disposeReview(tab);
    expect(isReviewTabClosed(tab)).toBe(true);
    await start(tab);
    expect(isReviewTabClosed(tab)).toBe(false);
    disposeReview(tab);
});

// ---------------------------------------------------------------------------------------------
// Closing the app
// ---------------------------------------------------------------------------------------------

/** A tab in its coach phase with one comment written to disk and a second one waiting for the throttle. */
async function runWithThrottledComment(): Promise<{
    tab: string;
    llm: FakeLlm;
    run: Promise<void>;
}> {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const run = start(tab);
    await flush();
    llm.releaseMoves(1);
    await flush();
    vi.advanceTimersByTime(300);
    llm.releaseMoves(1);
    await flush();
    const written = env.saves[env.saves.length - 1].statuses.filter((x) => x === "done");
    expect(written).toHaveLength(1);
    return { tab, llm, run };
}

async function endRun(tab: string, llm: FakeLlm, run: Promise<void>): Promise<void> {
    cancelReview(tab);
    llm.releaseAll();
    await run;
    disposeReview(tab);
}

test("flushReviewCheckpoints writes the comments the throttle still holds, at once", async () => {
    const { tab, llm, run } = await runWithThrottledComment();
    const count = env.saves.length;
    await flushReviewCheckpoints();
    expect(env.saves).toHaveLength(count + 1);
    expect(env.saves[count].statuses.filter((x) => x === "done")).toHaveLength(2);
    // The trailing write is not made again afterwards.
    await vi.advanceTimersByTimeAsync(CHECKPOINT_INTERVAL_MS);
    await flush();
    expect(env.saves).toHaveLength(count + 1);
    await endRun(tab, llm, run);
});

test("flushReviewCheckpoints resolves only once the queued write is on disk", async () => {
    const { tab, llm, run } = await runWithThrottledComment();
    const gate = deferred();
    env.saveGate = gate.promise;
    let resolved = false;
    const flushing = flushReviewCheckpoints().then(() => {
        resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    gate.resolve();
    await flushing;
    const file = parseSavedReview(env.files.get(GAME.key) as string, GAME.key);
    expect(file?.result.coach.filter((c) => c?.status === "done")).toHaveLength(2);
    env.saveGate = null;
    await endRun(tab, llm, run);
});

test("a page that goes away saves the comments the throttle still holds", async () => {
    const { tab, llm, run } = await runWithThrottledComment();
    const unregister = saveReviewsOnUnload();
    const count = env.saves.length;
    window.dispatchEvent(new Event("beforeunload"));
    await flush();
    expect(env.saves).toHaveLength(count + 1);
    expect(env.saves[count].statuses.filter((x) => x === "done")).toHaveLength(2);
    unregister();
    window.dispatchEvent(new Event("beforeunload"));
    await flush();
    expect(env.saves).toHaveLength(count + 1);
    await endRun(tab, llm, run);
});

// ---------------------------------------------------------------------------------------------
// Two tabs on one game
// ---------------------------------------------------------------------------------------------

test("a run in one tab blocks a coach retry on the same game in another tab", async () => {
    const a = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    let notified = 0;
    const unsubscribe = subscribeRunningGames(() => {
        notified++;
    });
    const run = start(a);
    await flush();
    expect(notified).toBe(1);
    expect(isGameRunningElsewhere("other", GAME.key)).toBe(true);
    expect(isGameRunningElsewhere(a, GAME.key)).toBe(false);
    // The engine-pass checkpoint is on disk: the second tab loads it.
    const b = newTab();
    await expect(ensureReviewLoaded(b, GAME.key)).resolves.toBe(true);
    const requests = llm.requests;
    await retryReviewCoach({ tabId: b, engine: null });
    await flush();
    expect(getReviewStore(b).getState().running).toBe(false);
    expect(llm.requests).toBe(requests);

    llm.mode = "answer";
    llm.releaseAll();
    await run;
    await flush();
    expect(notified).toBe(2);
    expect(isGameRunningElsewhere(b, GAME.key)).toBe(false);
    unsubscribe();
    disposeReview(a);
    disposeReview(b);
});

test("the running entry goes only once the final save is written", async () => {
    const a = newTab();
    const gate = deferred();
    const run = start(a);
    env.saveGate = gate.promise;
    await flush();
    expect(getReviewStore(a).getState().running).toBe(false);
    expect(isGameRunningElsewhere("other", GAME.key)).toBe(true);
    gate.resolve();
    await run;
    expect(isGameRunningElsewhere("other", GAME.key)).toBe(false);
    disposeReview(a);
});

test("a tab that loaded a checkpoint takes over the newer file, keeping its place", async () => {
    const a = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const run = start(a);
    await flush();
    const b = newTab();
    await ensureReviewLoaded(b, GAME.key);
    expect(
        getReviewStore(b)
            .getState()
            .coach.some((c) => c?.status === "done"),
    ).toBe(false);
    getReviewStore(b).getState().setTreeMatch(6);
    getReviewStore(b).getState().setLastPly(3);

    vi.setSystemTime(Date.now() + 1000);
    llm.mode = "answer";
    llm.releaseAll();
    await run;
    await flush();
    await refreshReviewFromDisk(b);
    const sb = getReviewStore(b).getState();
    expect(sb.phase).toBe("done");
    expect(statuses(b)).toEqual(statuses(a));
    expect(sb.running).toBe(false);
    expect(sb.lastPly).toBe(3);
    expect(sb.treeMatch).toBe(6);
    disposeReview(a);
    disposeReview(b);
});

test("a tab does not take back its own final save after its run", async () => {
    const tab = newTab();
    const llm = new FakeLlm();
    llm.mode = "hold";
    env.llm = llm;
    const run = start(tab);
    await flush();
    vi.setSystemTime(Date.now() + 60_000);
    const gate = deferred();
    env.saveGate = gate.promise;
    llm.mode = "answer";
    llm.releaseAll();
    await flush();
    const store = getReviewStore(tab);
    expect(store.getState().running).toBe(false);
    const game = store.getState().game;
    // The loader refreshes as soon as `running` turns false, before the final write is done.
    const refresh = refreshReviewFromDisk(tab);
    gate.resolve();
    env.saveGate = null;
    await run;
    await refresh;
    expect(store.getState().game).toBe(game);
    disposeReview(tab);
});

test("refreshReviewFromDisk does nothing while the tab itself runs", async () => {
    await seedSavedReview();
    const tab = newTab();
    env.engineScript = { gate: deferred().promise };
    const run = start(tab);
    await flush();
    const loads = env.loads;
    await refreshReviewFromDisk(tab);
    expect(env.loads).toBe(loads);
    expect(getReviewStore(tab).getState().running).toBe(true);
    cancelReview(tab);
    await run;
    disposeReview(tab);
});
