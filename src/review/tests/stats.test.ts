import { INITIAL_FEN } from "chessops/fen";
import { expect, test } from "vitest";
import { CLASS_ORDER } from "../constants";
import { buildReviewGame } from "../game";
import { computeStats, emptyCounts, keyMoments } from "../stats";
import type { MoveClass, MoveReview, PositionAnalysis, ReviewGame } from "../types";

const MOVES = ["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6", "d4", "exd4", "cxd4", "Bb4+"];

function game(): ReviewGame {
    return buildReviewGame(INITIAL_FEN, MOVES);
}

function position(index: number, winWhite: number | null): PositionAnalysis {
    return { index, fen: INITIAL_FEN, terminal: null, lines: [], winWhite };
}

function review(
    ply: number,
    classification: MoveClass | null,
    accuracy: number | null,
): MoveReview {
    return {
        ply,
        classification,
        winBefore: null,
        winAfter: null,
        loss: null,
        accuracy,
        evalBefore: null,
        evalAfter: null,
        best: null,
        playedIsBest: false,
        playedRank: null,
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

function flatPositions(n: number): PositionAnalysis[] {
    return Array.from({ length: n + 1 }, (_, i) => position(i, 50));
}

test("emptyCounts has every grade at 0", () => {
    const counts = emptyCounts();
    expect(Object.keys(counts).sort()).toEqual([...CLASS_ORDER].sort());
    expect(Object.values(counts).every((v) => v === 0)).toBe(true);
    counts.best++;
    expect(emptyCounts().best).toBe(0);
});

test("every move at 100 gives 100 for both sides", () => {
    const g = game();
    const moves = [null, ...g.plies.map((p) => review(p.ply, "best", 100))];
    const stats = computeStats(g, flatPositions(12), moves);
    expect(stats.white.accuracy).toBeCloseTo(100, 10);
    expect(stats.black.accuracy).toBeCloseTo(100, 10);
    expect(stats.white.moves).toBe(6);
    expect(stats.black.moves).toBe(6);
    expect(stats.white.counts.best).toBe(6);
});

test("a single disastrous move lowers only that side", () => {
    const g = game();
    const wins = [50, 52, 50, 52, 50, 52, 50, 52, 50, 10, 10, 10, 10];
    const positions = wins.map((w, i) => position(i, w));
    const moves = [null, ...g.plies.map((p) => review(p.ply, "best", 100))];
    moves[9] = review(9, "blunder", 5);
    const stats = computeStats(g, positions, moves);
    expect(stats.black.accuracy).toBeCloseTo(100, 10);
    expect(stats.white.accuracy).toBeLessThan(80);
    expect(stats.white.counts.blunder).toBe(1);
    expect(stats.white.counts.best).toBe(5);
});

test("flat game: weights clamp to 0.5 so the weighted mean is the plain mean", () => {
    const g = game();
    const accuracies = [90, 80, 70, 60, 50, 40, 30, 20, 10, 100, 95, 85];
    const moves = [null, ...g.plies.map((p) => review(p.ply, "good", accuracies[p.ply - 1]))];
    const stats = computeStats(g, flatPositions(12), moves);
    const white = accuracies.filter((_, i) => i % 2 === 0);
    const plainMean = white.reduce((s, v) => s + v, 0) / white.length;
    const harmonic = white.length / white.reduce((s, v) => s + 1 / v, 0);
    expect(stats.white.accuracy).toBeCloseTo((plainMean + harmonic) / 2, 10);
});

test("volatile windows weigh more than calm ones", () => {
    // N = 12 -> window size 2. Ply 1 sits in a calm window (50, 50), ply 11 in a swing (50 -> 10).
    const g = game();
    const wins = [50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10];
    const positions = wins.map((w, i) => position(i, w));
    const moves: (MoveReview | null)[] = new Array(13).fill(null);
    moves[1] = review(1, "best", 100);
    moves[11] = review(11, "blunder", 20);
    const stats = computeStats(g, positions, moves);
    // Weights: ply 1 -> 0.5, ply 11 -> stddev(50, 10) = 20 clamped to 12.
    const weighted = (100 * 0.5 + 20 * 12) / 12.5;
    const harmonic = 2 / (1 / 100 + 1 / 20);
    expect(stats.white.accuracy).toBeCloseTo((weighted + harmonic) / 2, 10);
    expect(stats.black.accuracy).toBe(null);
});

test("null positions and null moves are tolerated", () => {
    const g = game();
    const positions: (PositionAnalysis | null)[] = new Array(13).fill(null);
    positions[4] = position(4, 70);
    const moves: (MoveReview | null)[] = new Array(13).fill(null);
    moves[2] = review(2, "excellent", 90);
    moves[5] = review(5, null, null);
    const stats = computeStats(g, positions, moves);
    expect(stats.black.accuracy).toBeCloseTo(90, 10);
    expect(stats.white.accuracy).toBe(null);
    expect(stats.white.moves).toBe(6);
    expect(Object.values(stats.white.counts).reduce((s, v) => s + v, 0)).toBe(0);
    expect(stats.black.counts.excellent).toBe(1);
});

test("an accuracy of 0 is floored at 1 in the harmonic mean", () => {
    const g = buildReviewGame(INITIAL_FEN, ["e4"]);
    const stats = computeStats(g, flatPositions(1), [null, review(1, "blunder", 0)]);
    expect(stats.white.accuracy).toBeCloseTo((0 + 1) / 2, 10);
});

test("counts add up per side", () => {
    const g = game();
    const grades: MoveClass[] = [
        "book",
        "book",
        "best",
        "inaccuracy",
        "great",
        "mistake",
        "excellent",
        "good",
        "blunder",
        "miss",
        "forced",
        "brilliant",
    ];
    const moves = [null, ...g.plies.map((p) => review(p.ply, grades[p.ply - 1], 80))];
    const stats = computeStats(g, flatPositions(12), moves);
    const total = (counts: Record<MoveClass, number>) =>
        Object.values(counts).reduce((s, v) => s + v, 0);
    expect(total(stats.white.counts)).toBe(6);
    expect(total(stats.black.counts)).toBe(6);
    expect(stats.white.counts.book).toBe(1);
    expect(stats.black.counts.book).toBe(1);
    expect(stats.white.counts.blunder).toBe(1);
    expect(stats.black.counts.brilliant).toBe(1);
});

test("keyMoments lists key grades in ply order", () => {
    const moves: (MoveReview | null)[] = [
        null,
        review(1, "book", 100),
        review(2, "blunder", 10),
        null,
        review(4, "great", 100),
        review(5, "inaccuracy", 70),
        review(6, "miss", 40),
        review(7, null, null),
        review(8, "brilliant", 100),
        review(9, "mistake", 50),
    ];
    expect(keyMoments(moves)).toEqual([2, 4, 6, 8, 9]);
    expect(keyMoments([])).toEqual([]);
});

test("empty game", () => {
    const g = buildReviewGame(INITIAL_FEN, []);
    const stats = computeStats(g, [null], [null]);
    expect(stats.white).toEqual({ moves: 0, accuracy: null, counts: emptyCounts() });
    expect(stats.black).toEqual({ moves: 0, accuracy: null, counts: emptyCounts() });
});
