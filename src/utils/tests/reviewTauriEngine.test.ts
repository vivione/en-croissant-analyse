import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MAIN_PASS } from "@/review/constants";
import { ReviewAbortError, ReviewEngineError } from "@/review/errors";
import type { EngineLine, EngineQuery } from "@/review/types";
import type { LocalEngine } from "@/utils/engines";
import {
    createTauriReviewEngine,
    goModeToLimit,
    limitToGoMode,
    reviewUciOptions,
} from "../review/tauriEngine";

type Payload = { id: string; index: number; lines: RawLine[] };
type RawLine = {
    nodes: number;
    depth: number;
    score: { value: { type: "cp" | "mate"; value: number }; wdl: null };
    uciMoves: string[];
    sanMoves: string[];
    multipv: number;
    nps: number;
};
type Result = { status: "ok"; data: RawLine[][] } | { status: "error"; error: string };

const mocks = vi.hoisted(() => {
    const listeners = new Set<(event: { payload: unknown }) => void>();
    return {
        listeners,
        analyzePositions: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
        cancelAnalysis: vi.fn<(id: string) => Promise<unknown>>(),
        clearProgress: vi.fn<(id: string) => Promise<void>>(),
        unlisten: vi.fn<() => void>(),
        listen: vi.fn<(callback: (event: { payload: unknown }) => void) => Promise<() => void>>(
            (callback) => {
                listeners.add(callback);
                return Promise.resolve(() => {
                    listeners.delete(callback);
                    mocks.unlisten();
                });
            },
        ),
    };
});

vi.mock("@/bindings", () => ({
    commands: {
        analyzePositions: mocks.analyzePositions,
        cancelAnalysis: mocks.cancelAnalysis,
        clearProgress: mocks.clearProgress,
    },
    events: { positionAnalysisEvent: { listen: mocks.listen } },
}));

function emit(payload: Payload) {
    for (const listener of [...mocks.listeners]) listener({ payload });
}

function raw(multipv: number, uci: string[], score: RawLine["score"]["value"]): RawLine {
    return {
        nodes: 1000 * multipv,
        depth: 12,
        score: { value: score, wdl: null },
        uciMoves: uci,
        sanMoves: [],
        multipv,
        nps: 1,
    };
}

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const engine: LocalEngine = {
    type: "local",
    id: "sf",
    name: "Stockfish",
    version: "16",
    path: "/usr/games/stockfish",
    settings: [
        { name: "MultiPV", value: 3 },
        { name: "Threads", value: 4 },
        { name: "Hash", value: 256 },
        { name: "UCI_ShowWDL", value: true },
        { name: "SyzygyPath", value: null },
    ],
};

function queries(count: number): EngineQuery[] {
    return Array.from({ length: count }, (_, i) => ({
        fen: START,
        moves: i === 0 ? [] : ["e2e4"],
        multipv: 3,
    }));
}

function idOfCall(call: number): string {
    return mocks.analyzePositions.mock.calls[call][0] as string;
}

beforeEach(() => {
    mocks.listeners.clear();
    mocks.analyzePositions.mockReset();
    mocks.cancelAnalysis.mockReset().mockResolvedValue({ status: "ok", data: null });
    mocks.clearProgress.mockReset().mockResolvedValue(undefined);
    mocks.unlisten.mockReset();
    mocks.listen.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
});

test("go modes and limits convert both ways", () => {
    expect(goModeToLimit({ t: "Depth", c: 18 })).toEqual({ type: "depth", value: 18 });
    expect(goModeToLimit({ t: "Time", c: 500 })).toEqual({ type: "time", value: 500 });
    expect(goModeToLimit({ t: "Nodes", c: 1e6 })).toEqual({ type: "nodes", value: 1e6 });
    expect(goModeToLimit({ t: "Infinite" })).toBeNull();
    expect(
        goModeToLimit({ t: "PlayersTime", c: { white: 1, black: 1, winc: 0, binc: 0 } }),
    ).toBeNull();
    expect(limitToGoMode({ type: "depth", value: 16 })).toEqual({ t: "Depth", c: 16 });
    expect(limitToGoMode({ type: "time", value: 300 })).toEqual({ t: "Time", c: 300 });
    expect(limitToGoMode({ type: "nodes", value: 5 })).toEqual({ t: "Nodes", c: 5 });
});

test("uci options drop nulls and MultiPV, stringify values and lighten probes", () => {
    expect(reviewUciOptions(engine, "main")).toEqual([
        { name: "Threads", value: "4" },
        { name: "Hash", value: "256" },
        { name: "UCI_ShowWDL", value: "true" },
    ]);
    expect(reviewUciOptions(engine, "probe")).toEqual([
        { name: "Threads", value: "1" },
        { name: "Hash", value: "16" },
        { name: "UCI_ShowWDL", value: "true" },
    ]);
    expect(reviewUciOptions({ settings: [{ name: "Ponder", value: false }] }, "probe")).toEqual([
        { name: "Ponder", value: "false" },
    ]);
    expect(reviewUciOptions({ settings: null }, "main")).toEqual([]);
});

test("main pass raises a small Hash to MAIN_PASS.minHashMb and keeps a larger one", () => {
    expect(MAIN_PASS.minHashMb).toBe(128);
    expect(reviewUciOptions({ settings: [{ name: "Hash", value: 16 }] }, "main")).toEqual([
        { name: "Hash", value: String(MAIN_PASS.minHashMb) },
    ]);
    expect(reviewUciOptions({ settings: [{ name: "hash", value: "16" }] }, "main")).toEqual([
        { name: "hash", value: String(MAIN_PASS.minHashMb) },
    ]);
    expect(reviewUciOptions({ settings: [{ name: "Hash", value: 512 }] }, "main")).toEqual([
        { name: "Hash", value: "512" },
    ]);
    expect(reviewUciOptions({ settings: [{ name: "Threads", value: 2 }] }, "main")).toEqual([
        { name: "Threads", value: "2" },
    ]);
    expect(reviewUciOptions({ settings: [{ name: "Hash", value: 16 }] }, "probe")).toEqual([
        { name: "Hash", value: "16" },
    ]);
});

test("empty query list resolves without calling Rust", async () => {
    const review = createTauriReviewEngine({ tabId: "t", engine });
    await expect(
        review.analyze([], { limit: { type: "depth", value: 10 }, purpose: "main" }),
    ).resolves.toEqual([]);
    expect(mocks.analyzePositions).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
});

test("one command call with the queries in order; events forwarded once, the rest back-filled", async () => {
    mocks.analyzePositions.mockImplementation(async (id) => {
        const lines1 = [raw(1, ["e7e5", "g1f3"], { type: "cp", value: 30 })];
        emit({ id: id as string, index: 1, lines: lines1 });
        emit({ id: id as string, index: 1, lines: lines1 });
        emit({ id: "someone-else", index: 0, lines: lines1 });
        const result: Result = {
            status: "ok",
            data: [
                [
                    raw(2, ["d2d4"], { type: "cp", value: 20 }),
                    raw(1, ["e2e4", "e7e5"], { type: "cp", value: 25 }),
                    raw(3, [], { type: "cp", value: 0 }),
                ],
                lines1,
                [raw(1, ["h7h5"], { type: "mate", value: -2 })],
            ],
        };
        return result;
    });
    const received: [number, EngineLine[]][] = [];
    const review = createTauriReviewEngine({ tabId: "tab1", engine });
    const qs = queries(3);
    const lines = await review.analyze(qs, {
        limit: { type: "depth", value: 14 },
        purpose: "main",
        onResult: (index, l) => received.push([index, l]),
    });

    expect(mocks.analyzePositions).toHaveBeenCalledTimes(1);
    const [id, path, goMode, positions, uciOptions] = mocks.analyzePositions.mock.calls[0];
    expect(id).toMatch(/^review_tab1_[0-9a-z]+_\d+$/);
    expect(path).toBe("/usr/games/stockfish");
    expect(goMode).toEqual({ t: "Depth", c: 14 });
    expect(positions).toEqual(qs.map((q) => ({ fen: q.fen, moves: q.moves, multipv: 3 })));
    expect(uciOptions).toEqual(reviewUciOptions(engine, "main"));

    expect(received.map(([index]) => index)).toEqual([1, 0, 2]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual([
        { multipv: 2, depth: 12, score: { type: "cp", value: 20 }, uci: ["d2d4"], nodes: 2000 },
        {
            multipv: 1,
            depth: 12,
            score: { type: "cp", value: 25 },
            uci: ["e2e4", "e7e5"],
            nodes: 1000,
        },
    ]);
    expect(lines[2][0].score).toEqual({ type: "mate", value: -2 });
    expect(received[0][1]).toEqual(lines[1]);
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
    expect(mocks.clearProgress).toHaveBeenCalledWith(id);
});

test("ids are never reused", async () => {
    mocks.analyzePositions.mockResolvedValue({ status: "ok", data: [[]] });
    const review = createTauriReviewEngine({ tabId: "t", engine });
    const options = { limit: { type: "depth", value: 5 }, purpose: "main" } as const;
    await review.analyze(queries(1), options);
    await review.analyze(queries(1), options);
    await createTauriReviewEngine({ tabId: "t", engine }).analyze(queries(1), options);
    const ids = new Set([idOfCall(0), idOfCall(1), idOfCall(2)]);
    expect(ids.size).toBe(3);
});

test("abort cancels the run, repeats the cancel until Rust stops, and rejects with ReviewAbortError", async () => {
    vi.useFakeTimers();
    let finish: (value: Result) => void = () => undefined;
    mocks.analyzePositions.mockImplementation(
        () => new Promise<Result>((resolve) => (finish = resolve)),
    );
    // The first cancel arrives before Rust registered the flag and is lost.
    mocks.cancelAnalysis.mockImplementation(async () => {
        if (mocks.cancelAnalysis.mock.calls.length >= 2) {
            finish({ status: "error", error: "Analysis cancelled" });
        }
        return { status: "ok", data: null };
    });
    const controller = new AbortController();
    const review = createTauriReviewEngine({ tabId: "t", engine });
    const promise = review.analyze(queries(2), {
        limit: { type: "depth", value: 20 },
        purpose: "main",
        signal: controller.signal,
    });
    const settled = promise.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(mocks.cancelAnalysis).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(await settled).toBeInstanceOf(ReviewAbortError);

    const id = idOfCall(0);
    expect(mocks.cancelAnalysis).toHaveBeenCalledWith(id);
    expect(mocks.cancelAnalysis).toHaveBeenCalledTimes(2);
    expect(mocks.clearProgress).toHaveBeenCalledWith(id);
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.cancelAnalysis).toHaveBeenCalledTimes(2);
});

test("a signal aborted before the start rejects without running the engine", async () => {
    const controller = new AbortController();
    controller.abort();
    const review = createTauriReviewEngine({ tabId: "t", engine });
    await expect(
        review.analyze(queries(1), {
            limit: { type: "depth", value: 20 },
            purpose: "main",
            signal: controller.signal,
        }),
    ).rejects.toBeInstanceOf(ReviewAbortError);
    expect(mocks.analyzePositions).not.toHaveBeenCalled();
});

test("an engine error rejects with ReviewEngineError and still clears the progress", async () => {
    mocks.analyzePositions.mockResolvedValueOnce({ status: "error", error: "engine crashed" });
    const review = createTauriReviewEngine({ tabId: "t", engine });
    const options = { limit: { type: "depth", value: 5 }, purpose: "main" } as const;
    const failure = review.analyze(queries(1), options);
    await expect(failure).rejects.toBeInstanceOf(ReviewEngineError);
    await expect(failure).rejects.toThrow("engine crashed");
    expect(mocks.clearProgress).toHaveBeenCalledWith(idOfCall(0));

    mocks.analyzePositions.mockRejectedValueOnce(new Error("invoke failed"));
    mocks.clearProgress.mockRejectedValueOnce(new Error("no such id"));
    await expect(review.analyze(queries(1), options)).rejects.toThrow(ReviewEngineError);
    expect(mocks.clearProgress).toHaveBeenCalledWith(idOfCall(1));
    expect(mocks.unlisten).toHaveBeenCalledTimes(2);
});

test("probes run one at a time; the main pass does not wait for them", async () => {
    const pending: ((value: Result) => void)[] = [];
    mocks.analyzePositions.mockImplementation(
        () => new Promise<Result>((resolve) => pending.push(resolve)),
    );
    const review = createTauriReviewEngine({ tabId: "t", engine });
    const probe = { limit: { type: "nodes", value: 1000 }, purpose: "probe" } as const;
    const first = review.analyze(queries(1), probe);
    const second = review.analyze(queries(1), probe);
    await vi.waitFor(() => expect(mocks.analyzePositions).toHaveBeenCalledTimes(1));
    expect(mocks.analyzePositions.mock.calls[0][4]).toEqual(reviewUciOptions(engine, "probe"));

    const main = review.analyze(queries(1), {
        limit: { type: "depth", value: 5 },
        purpose: "main",
    });
    await vi.waitFor(() => expect(mocks.analyzePositions).toHaveBeenCalledTimes(2));

    pending[0]({ status: "error", error: "engine crashed" });
    await expect(first).rejects.toBeInstanceOf(ReviewEngineError);
    await vi.waitFor(() => expect(mocks.analyzePositions).toHaveBeenCalledTimes(3));

    pending[1]({ status: "ok", data: [[]] });
    pending[2]({ status: "ok", data: [[raw(1, ["e2e4"], { type: "cp", value: 10 })]] });
    await expect(main).resolves.toEqual([[]]);
    await expect(second).resolves.toHaveLength(1);
});
