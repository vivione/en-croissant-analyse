import { INITIAL_FEN } from "chessops/fen";
import { expect, test } from "vitest";
import { emptyUsage } from "@/review/coach/llm";
import { buildReviewGame } from "@/review/game";
import type { CoachEntry, MoveReview, PositionAnalysis, ReviewResult } from "@/review/types";
import {
    disposeReviewStore,
    EMPTY_REVIEW_STORE,
    getReviewStore,
    peekReviewStore,
    type ReviewMeta,
} from "@/state/store/review";

const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3"]);

const meta: ReviewMeta = {
    engineId: "sf",
    engineName: "Stockfish",
    limit: { type: "depth", value: 12 },
    provider: null,
    model: null,
    perspective: "both",
    language: "English",
    savedAt: null,
};

function position(index: number): PositionAnalysis {
    return { index, fen: "x", terminal: null, lines: [], winWhite: 50 };
}

function move(ply: number): MoveReview {
    return {
        ply,
        classification: "best",
        winBefore: 50,
        winAfter: 50,
        loss: 0,
        accuracy: 100,
        evalBefore: null,
        evalAfter: null,
        best: null,
        playedIsBest: true,
        playedRank: 1,
        opening: null,
        flags: {
            capture: false,
            check: false,
            mate: false,
            recapture: false,
            sacrifice: false,
            onlyGoodMove: false,
            forced: false,
        },
    };
}

function entry(ply: number): CoachEntry {
    return {
        ply,
        tier: "brief",
        status: "queued",
        comment: null,
        unverified: [],
        probes: [],
        error: null,
        usage: null,
        model: null,
    };
}

function result(overrides: Partial<ReviewResult> = {}): ReviewResult {
    return {
        game,
        phase: "done",
        positions: [0, 1, 2, 3].map(position),
        moves: [null, move(1), move(2), move(3)],
        coach: [null, null, null, null],
        stats: null,
        summary: null,
        usage: emptyUsage(),
        coachHalted: null,
        engineError: null,
        ...overrides,
    };
}

test("one store per tab, created on first use and dropped on dispose", () => {
    expect(peekReviewStore("store-a")).toBeUndefined();
    const store = getReviewStore("store-a");
    expect(getReviewStore("store-a")).toBe(store);
    expect(peekReviewStore("store-a")).toBe(store);
    expect(getReviewStore("store-b")).not.toBe(store);
    disposeReviewStore("store-a");
    expect(peekReviewStore("store-a")).toBeUndefined();
    expect(getReviewStore("store-a")).not.toBe(store);
});

test("begin resets the store with arrays of length N + 1", () => {
    const store = getReviewStore("store-begin");
    store.getState().setTreeMatch(2);
    store.getState().setLastPly(2);
    store.getState().markEngineErrorSeen();
    store.getState().begin(game, meta);
    const s = store.getState();
    expect(s.gameKey).toBe(game.key);
    expect(s.phase).toBe("engine");
    expect(s.running).toBe(true);
    expect(s.positions).toEqual([null, null, null, null]);
    expect(s.moves).toHaveLength(4);
    expect(s.coach).toHaveLength(4);
    expect(s.treeMatch).toBe(-1);
    expect(s.lastPly).toBeNull();
    expect(s.engineErrorSeen).toBe(false);
    expect(s.meta).toBe(meta);
    expect(s.engineProgress).toEqual({ done: 0, total: 4 });
});

test("begin accepts a game without moves", () => {
    const store = getReviewStore("store-empty");
    store.getState().begin(buildReviewGame(INITIAL_FEN, []), meta);
    expect(store.getState().positions).toEqual([null]);
});

test("put* replace the array, ignore out-of-range indices", () => {
    const store = getReviewStore("store-put");
    store.getState().begin(game, meta);
    const before = store.getState().positions;
    const p = position(2);
    store.getState().putPosition(p);
    const after = store.getState().positions;
    expect(after).not.toBe(before);
    expect(before[2]).toBeNull();
    expect(after[2]).toBe(p);

    store.getState().putPosition(position(4));
    store.getState().putPosition(position(-1));
    expect(store.getState().positions).toBe(after);

    const m = move(3);
    store.getState().putMove(m);
    expect(store.getState().moves[3]).toBe(m);
    store.getState().putMove(move(9));
    expect(store.getState().moves).toHaveLength(4);

    const c = entry(1);
    store.getState().putCoach(c);
    expect(store.getState().coach[1]).toBe(c);
    store.getState().putCoach(entry(7));
    expect(store.getState().coach).toHaveLength(4);
});

test("adopt shows a finished review; an old engine error is not announced again", () => {
    const store = getReviewStore("store-adopt");
    store.getState().begin(game, meta);
    store.getState().setTreeMatch(3);
    store.getState().adopt(result(), { ...meta, savedAt: "2026-01-01T00:00:00.000Z" });
    let s = store.getState();
    expect(s.running).toBe(false);
    expect(s.phase).toBe("done");
    expect(s.gameKey).toBe(game.key);
    expect(s.moves[2]?.ply).toBe(2);
    expect(s.treeMatch).toBe(-1);
    expect(s.engineErrorSeen).toBe(false);
    expect(s.meta?.savedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(s.engineProgress).toEqual({ done: 4, total: 4 });

    store.getState().adopt(result({ phase: "error", engineError: "engine died" }), meta);
    s = store.getState();
    expect(s.engineError).toBe("engine died");
    expect(s.engineErrorSeen).toBe(true);
});

test("finish keeps meta, treeMatch and lastPly and stops running", () => {
    const store = getReviewStore("store-finish");
    store.getState().begin(game, meta);
    store.getState().setTreeMatch(3);
    store.getState().setLastPly(2);
    store.getState().finish(result({ phase: "cancelled" }));
    const s = store.getState();
    expect(s.running).toBe(false);
    expect(s.phase).toBe("cancelled");
    expect(s.meta).toBe(meta);
    expect(s.treeMatch).toBe(3);
    expect(s.lastPly).toBe(2);
});

test("setSavedAt updates the meta; reset forgets everything", () => {
    const store = getReviewStore("store-reset");
    store.getState().setSavedAt("2026-01-01T00:00:00.000Z");
    expect(store.getState().meta).toBeNull();
    store.getState().begin(game, meta);
    store.getState().setSavedAt("2026-01-01T00:00:00.000Z");
    expect(store.getState().meta?.savedAt).toBe("2026-01-01T00:00:00.000Z");
    store.getState().setTreeMatch(2);
    store.getState().reset();
    const s = store.getState();
    expect(s.game).toBeNull();
    expect(s.gameKey).toBeNull();
    expect(s.meta).toBeNull();
    expect(s.running).toBe(false);
    expect(s.phase).toBe("idle");
    expect(s.positions).toEqual([]);
    expect(s.treeMatch).toBe(-1);
});

test("the empty store never changes", () => {
    const before = EMPTY_REVIEW_STORE.getState();
    before.begin(game, meta);
    before.adopt(result(), meta);
    before.setTreeMatch(3);
    expect(EMPTY_REVIEW_STORE.getState()).toBe(before);
    expect(before.gameKey).toBeNull();
    expect(before.treeMatch).toBe(-1);
});
