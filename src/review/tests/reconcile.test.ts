import { INITIAL_FEN } from "chessops/fen";
import { makeSan } from "chessops/san";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { RECONCILE } from "../constants";
import {
    analysedPosition,
    buildReviewGame,
    legalMoves,
    parsePosition,
    positionFen,
    positionTurn,
    terminalAt,
    terminalPosition,
} from "../game";
import { reconcileGame, reconcilePosition } from "../reconcile";
import { winChance, winChanceFor } from "../score";
import type {
    Color,
    EngineLine,
    EngineScore,
    PositionAnalysis,
    ReviewGame,
    ReviewLine,
    ReviewPly,
} from "../types";

function cp(value: number): EngineScore {
    return { type: "cp", value };
}

function mate(value: number): EngineScore {
    return { type: "mate", value };
}

function line(uci: string[], score: EngineScore, multipv: number, depth = 20): EngineLine {
    return { multipv, depth, score, uci };
}

/** Analysis of position `index` of `game`; every PV must be legal in full. */
function at(game: ReviewGame, index: number, lines: EngineLine[]): PositionAnalysis {
    const position = analysedPosition(index, positionFen(game, index), lines);
    expect(position.lines.map((l) => l.uci.length)).toEqual(lines.map((l) => l.uci.length));
    return position;
}

/** A terminal position that really ends `game` at `index`. */
function ended(game: ReviewGame, index: number): PositionAnalysis {
    const terminal = terminalAt(game, index);
    expect(terminal).not.toBe(null);
    return terminalPosition(
        index,
        positionFen(game, index),
        terminal as NonNullable<typeof terminal>,
    );
}

function snapshot<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

/** Freezes a value and everything it holds, so that any mutation throws. */
function deepFreeze<T>(value: T): T {
    if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) {
            deepFreeze((value as Record<string, unknown>)[key]);
        }
    }
    return value;
}

/** The adjacent double of `x` (`step` 1 up, -1 down), for exact boundary values. */
function nextDouble(x: number, step: number): number {
    const buffer = new Float64Array([x]);
    const bits = new BigInt64Array(buffer.buffer);
    bits[0] += BigInt(x >= 0 ? step : -step);
    return buffer[0];
}

/**
 * A centipawn score near `target` White winning chances that satisfies `exact` (checked on the
 * doubles around the bisection result): floating-point boundaries have to be found, not typed.
 */
function exactScore(target: number, exact: (value: number) => boolean): number {
    let lo = -1000;
    let hi = 1000;
    for (let i = 0; i < 200; i++) {
        const mid = (lo + hi) / 2;
        if (winChance(cp(mid)) >= target) hi = mid;
        else lo = mid;
    }
    let down = hi;
    let up = hi;
    for (let i = 0; i < 400; i++) {
        if (exact(up)) return up;
        if (exact(down)) return down;
        up = nextDouble(up, 1);
        down = nextDouble(down, -1);
    }
    throw new Error(`No score with exact winning chances near ${target}`);
}

const GAME = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3"]);
const STALEMATE_FEN = "7k/8/5K2/8/8/8/8/6Q1 w - - 0 1";
const SCHOLAR = ["e4", "e5", "Bc4", "Nc6", "Qh5", "Nf6", "Qxf7#"];
const FOOL = ["f3", "e5", "g4", "Qh4#"];
const LEGAL_FEN = "rn1qkbnr/ppp2p1p/3p2p1/4p3/2B1P1b1/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5";
const LEGAL_MATE = ["Nxe5", "Bxd1", "Bxf7+", "Ke7", "Nd5#"];

// ---------------------------------------------------------------------------------------------
// reconcilePosition
// ---------------------------------------------------------------------------------------------

test("agreement within the tolerance leaves the very same object", () => {
    const position = at(GAME, 0, [line(["e2e4"], cp(40), 1), line(["d2d4"], cp(30), 2)]);
    const next = at(GAME, 1, [line(["e7e5"], cp(55), 1)]);
    expect(Math.abs(winChance(cp(40)) - winChance(cp(55)))).toBeLessThan(RECONCILE.tolerance);
    expect(reconcilePosition(position, GAME.plies[0], next)).toBe(position);
});

test("an unlisted move no better than line 1 by more than the tolerance changes nothing", () => {
    const position = at(GAME, 0, [line(["d2d4"], cp(40), 1), line(["c2c4"], cp(30), 2)]);
    const worse = at(GAME, 1, [line(["e7e5"], cp(-100), 1)]);
    expect(reconcilePosition(position, GAME.plies[0], worse)).toBe(position);
    const slightlyBetter = at(GAME, 1, [line(["e7e5"], cp(60), 1)]);
    expect(winChance(cp(60)) - winChance(cp(40))).toBeLessThan(RECONCILE.tolerance);
    expect(reconcilePosition(position, GAME.plies[0], slightlyBetter)).toBe(position);
});

test("exactly at the tolerance the searches still agree (<=)", () => {
    const base = 100;
    const listed = exactScore(
        winChance(cp(base)) - RECONCILE.tolerance,
        (v) => Math.abs(winChance(cp(base)) - winChance(cp(v))) === RECONCILE.tolerance,
    );
    const position = at(GAME, 0, [line(["e2e4"], cp(base), 1), line(["d2d4"], cp(0), 2)]);
    const atBoundary = at(GAME, 1, [line(["e7e5"], cp(listed), 1)]);
    expect(reconcilePosition(position, GAME.plies[0], atBoundary)).toBe(position);
    const beyond = at(GAME, 1, [line(["e7e5"], cp(listed - 1e-6), 1)]);
    expect(reconcilePosition(position, GAME.plies[0], beyond)).not.toBe(position);

    const unlisted = exactScore(
        winChance(cp(base)) + RECONCILE.tolerance,
        (v) => winChance(cp(v)) === winChance(cp(base)) + RECONCILE.tolerance,
    );
    const without = at(GAME, 0, [line(["d2d4"], cp(base), 1), line(["c2c4"], cp(0), 2)]);
    const unlistedAtBoundary = at(GAME, 1, [line(["e7e5"], cp(unlisted), 1)]);
    expect(reconcilePosition(without, GAME.plies[0], unlistedAtBoundary)).toBe(without);
    const unlistedBeyond = at(GAME, 1, [line(["e7e5"], cp(unlisted + 1e-6), 1)]);
    expect(reconcilePosition(without, GAME.plies[0], unlistedBeyond).lines).toHaveLength(3);
});

test("White: the overrated line 1 takes the next search's score and continuation", () => {
    const position = at(GAME, 0, [
        line(["e2e4", "e7e5"], cp(300), 1),
        line(["d2d4", "d7d5"], cp(50), 2),
    ]);
    const next = at(GAME, 1, [
        line(["e7e5", "g1f3"], cp(-200), 1, 18),
        line(["c7c5"], cp(-150), 2, 18),
    ]);
    const before = snapshot({ position, next });
    const result = reconcilePosition(position, GAME.plies[0], next);
    expect(result).toStrictEqual({
        index: 0,
        fen: INITIAL_FEN,
        terminal: null,
        lines: [
            { multipv: 1, depth: 20, score: cp(50), uci: ["d2d4", "d7d5"], san: ["d4", "d5"] },
            {
                multipv: 2,
                depth: 18,
                score: cp(-200),
                uci: ["e2e4", "e7e5", "g1f3"],
                san: ["e4", "e5", "Nf3"],
                reconciled: true,
            },
        ],
        winWhite: winChance(cp(50)),
    });
    expect({ position, next }).toStrictEqual(before);
});

test("White: an underrated line 3 becomes line 1 and the others shift down", () => {
    const position = at(GAME, 0, [
        line(["d2d4"], cp(50), 1),
        line(["c2c4"], cp(40), 2),
        line(["e2e4"], cp(-100), 3),
    ]);
    const next = at(GAME, 1, [line(["c7c5"], cp(200), 1, 17)]);
    const result = reconcilePosition(position, GAME.plies[0], next);
    expect(result.lines).toStrictEqual([
        {
            multipv: 1,
            depth: 17,
            score: cp(200),
            uci: ["e2e4", "c7c5"],
            san: ["e4", "c5"],
            reconciled: true,
        },
        { multipv: 2, depth: 20, score: cp(50), uci: ["d2d4"], san: ["d4"] },
        { multipv: 3, depth: 20, score: cp(40), uci: ["c2c4"], san: ["c4"] },
    ]);
    expect(result.winWhite).toBe(winChance(cp(200)));
});

test("White: an unlisted move the next search finds clearly better is added as line 1", () => {
    const position = at(GAME, 0, [line(["d2d4"], cp(20), 1), line(["c2c4"], cp(10), 2)]);
    const next = at(GAME, 1, [line(["e7e5"], cp(300), 1)]);
    const result = reconcilePosition(position, GAME.plies[0], next);
    expect(result.lines).toHaveLength(3);
    expect(result.lines[0]).toStrictEqual({
        multipv: 1,
        depth: 20,
        score: cp(300),
        uci: ["e2e4", "e7e5"],
        san: ["e4", "e5"],
        reconciled: true,
    });
    expect(result.lines.map((l) => [l.uci[0], l.multipv])).toEqual([
        ["e2e4", 1],
        ["d2d4", 2],
        ["c2c4", 3],
    ]);
    expect(result.winWhite).toBe(winChance(cp(300)));
});

test("Black: the overrated line 1 drops below the alternative", () => {
    const position = at(GAME, 1, [line(["e7e5"], cp(-300), 1), line(["c7c5"], cp(-50), 2)]);
    const next = at(GAME, 2, [line(["g1f3", "b8c6"], cp(200), 1, 18)]);
    const result = reconcilePosition(position, GAME.plies[1], next);
    expect(result.lines).toStrictEqual([
        { multipv: 1, depth: 20, score: cp(-50), uci: ["c7c5"], san: ["c5"] },
        {
            multipv: 2,
            depth: 18,
            score: cp(200),
            uci: ["e7e5", "g1f3", "b8c6"],
            san: ["e5", "Nf3", "Nc6"],
            reconciled: true,
        },
    ]);
    expect(result.winWhite).toBe(winChance(cp(-50)));
});

test("Black: an underrated line 3 (a low White score is good for Black) becomes line 1", () => {
    const position = at(GAME, 1, [
        line(["c7c5"], cp(-50), 1),
        line(["d7d5"], cp(-40), 2),
        line(["e7e5"], cp(100), 3),
    ]);
    const next = at(GAME, 2, [line(["g1f3"], cp(-200), 1)]);
    const result = reconcilePosition(position, GAME.plies[1], next);
    expect(result.lines.map((l) => [l.uci[0], l.multipv, l.score.value, l.reconciled])).toEqual([
        ["e7e5", 1, -200, true],
        ["c7c5", 2, -50, undefined],
        ["d7d5", 3, -40, undefined],
    ]);
    expect(result.winWhite).toBe(winChance(cp(-200)));
});

test("Black: an unlisted move the next search finds clearly better is added as line 1", () => {
    const position = at(GAME, 1, [line(["c7c5"], cp(-20), 1), line(["d7d5"], cp(-10), 2)]);
    const next = at(GAME, 2, [line(["g1f3"], cp(-300), 1)]);
    const result = reconcilePosition(position, GAME.plies[1], next);
    expect(result.lines.map((l) => [l.uci[0], l.multipv, l.score.value, l.reconciled])).toEqual([
        ["e7e5", 1, -300, true],
        ["c7c5", 2, -20, undefined],
        ["d7d5", 3, -10, undefined],
    ]);
    expect(result.winWhite).toBe(winChance(cp(-300)));
});

/** Score of the played move's line after reconciling against a next position scored `score`. */
function correctedScore(index: 0 | 1, score: EngineScore): EngineScore | undefined {
    const position =
        index === 0
            ? at(GAME, 0, [line(["e2e4"], cp(0), 1), line(["d2d4"], cp(0), 2)])
            : at(GAME, 1, [line(["e7e5"], cp(0), 1), line(["c7c5"], cp(0), 2)]);
    const next = at(GAME, index + 1, [line([index === 0 ? "e7e5" : "g1f3"], score, 1)]);
    const result = reconcilePosition(position, GAME.plies[index], next);
    return result.lines.find((l) => l.uci[0] === GAME.plies[index].uci)?.score;
}

test("mate distance: a mate for the mover is one move further away before the move", () => {
    expect(correctedScore(0, mate(2))).toEqual(mate(3));
    expect(correctedScore(0, mate(-2))).toEqual(mate(-2));
    expect(correctedScore(1, mate(-2))).toEqual(mate(-3));
    expect(correctedScore(1, mate(2))).toEqual(mate(2));
});

test("a mating move becomes mate in one, with no continuation and the position's depth", () => {
    const white = buildReviewGame(INITIAL_FEN, SCHOLAR);
    const position = at(white, 6, [line(["h5f7"], cp(500), 1, 15), line(["d2d3"], cp(100), 2, 15)]);
    const result = reconcilePosition(position, white.plies[6], ended(white, 7));
    expect(result.lines).toStrictEqual([
        {
            multipv: 1,
            depth: 15,
            score: mate(1),
            uci: ["h5f7"],
            san: ["Qxf7#"],
            reconciled: true,
        },
        { multipv: 2, depth: 15, score: cp(100), uci: ["d2d3"], san: ["d3"] },
    ]);
    expect(result.winWhite).toBe(100);

    const black = buildReviewGame(INITIAL_FEN, FOOL);
    const blackPosition = at(black, 3, [
        line(["d8h4"], cp(-500), 1, 12),
        line(["b8c6"], cp(-100), 2, 12),
    ]);
    const blackResult = reconcilePosition(blackPosition, black.plies[3], ended(black, 4));
    expect(blackResult.lines[0]).toStrictEqual({
        multipv: 1,
        depth: 12,
        score: mate(-1),
        uci: ["d8h4"],
        san: ["Qh4#"],
        reconciled: true,
    });
    expect(blackResult.winWhite).toBe(0);

    const known = at(white, 6, [line(["h5f7"], mate(1), 1, 15), line(["d2d3"], cp(100), 2, 15)]);
    expect(reconcilePosition(known, white.plies[6], ended(white, 7))).toBe(known);
});

test("a stalemating move becomes 0.00 and falls below the alternative", () => {
    const game = buildReviewGame(STALEMATE_FEN, ["Qg6"]);
    const position = at(game, 0, [line(["g1g6"], cp(900), 1), line(["f6f7"], cp(300), 2)]);
    const next = ended(game, 1);
    expect(next.terminal).toBe("stalemate");
    const result = reconcilePosition(position, game.plies[0], next);
    expect(result.lines).toStrictEqual([
        { multipv: 1, depth: 20, score: cp(300), uci: ["f6f7"], san: ["Kf7"] },
        {
            multipv: 2,
            depth: 20,
            score: cp(0),
            uci: ["g1g6"],
            san: ["Qg6"],
            reconciled: true,
        },
    ]);
    expect(result.winWhite).toBe(winChance(cp(300)));
});

test("tie-break: the quicker mate for the mover comes first", () => {
    const position = at(GAME, 0, [line(["d2d4"], mate(4), 1), line(["e2e4"], cp(100), 2)]);
    const next = at(GAME, 1, [line(["e7e5"], mate(2), 1)]);
    const result = reconcilePosition(position, GAME.plies[0], next);
    expect(result.lines.map((l) => [l.uci[0], l.multipv, l.score])).toEqual([
        ["e2e4", 1, mate(3)],
        ["d2d4", 2, mate(4)],
    ]);
});

test("tie-break: the slower mate against the mover comes first", () => {
    const position = at(GAME, 0, [
        line(["d2d4"], cp(50), 1),
        line(["c2c4"], mate(-2), 2),
        line(["e2e4"], cp(0), 3),
    ]);
    const next = at(GAME, 1, [line(["e7e5"], mate(-4), 1)]);
    const result = reconcilePosition(position, GAME.plies[0], next);
    expect(result.lines.map((l) => [l.uci[0], l.multipv, l.score])).toEqual([
        ["d2d4", 1, cp(50)],
        ["e2e4", 2, mate(-4)],
        ["c2c4", 3, mate(-2)],
    ]);
});

test("tie-break: equal centipawn scores keep their previous order", () => {
    const last = at(GAME, 0, [
        line(["d2d4"], cp(50), 1),
        line(["c2c4"], cp(50), 2),
        line(["e2e4"], cp(400), 3),
    ]);
    const next = at(GAME, 1, [line(["e7e5"], cp(50), 1)]);
    expect(
        reconcilePosition(last, GAME.plies[0], next).lines.map((l) => [l.uci[0], l.multipv]),
    ).toEqual([
        ["d2d4", 1],
        ["c2c4", 2],
        ["e2e4", 3],
    ]);
    const first = at(GAME, 0, [line(["e2e4"], cp(400), 1), line(["d2d4"], cp(50), 2)]);
    const result = reconcilePosition(first, GAME.plies[0], next);
    expect(result.lines.map((l) => [l.uci[0], l.multipv, l.reconciled])).toEqual([
        ["e2e4", 1, true],
        ["d2d4", 2, undefined],
    ]);
});

test("nothing to reconcile: terminal position, no lines, or a next position without value", () => {
    const scholar = buildReviewGame(INITIAL_FEN, SCHOLAR);
    const mated = ended(scholar, 7);
    const next = at(GAME, 1, [line(["e7e5"], cp(-500), 1)]);
    expect(reconcilePosition(mated, GAME.plies[0], next)).toBe(mated);
    const empty = at(GAME, 0, []);
    expect(reconcilePosition(empty, GAME.plies[0], next)).toBe(empty);
    const position = at(GAME, 0, [line(["e2e4"], cp(500), 1)]);
    expect(reconcilePosition(position, GAME.plies[0], at(GAME, 1, []))).toBe(position);
});

// ---------------------------------------------------------------------------------------------
// reconcileGame
// ---------------------------------------------------------------------------------------------

test("reconcileGame: the array must hold one entry per position", () => {
    expect(() => reconcileGame(GAME, [null, null, null])).toThrow(RangeError);
    expect(() => reconcileGame(GAME, [null, null, null, null, null])).toThrow(RangeError);
    expect(reconcileGame(GAME, [null, null, null, null])).toEqual([null, null, null, null]);
});

test("reconcileGame: a correction travels backwards along the game", () => {
    // Position 2 rates 3. Nf3 at +0.30, position 3 at -2.50: Nf3 stays position 2's best line but
    // with -2.50. Only that corrected line makes position 1's line for 1... e5 (+0.25) disagree.
    const positions = [
        at(GAME, 0, [line(["e2e4"], cp(30), 1), line(["d2d4"], cp(20), 2)]),
        at(GAME, 1, [line(["e7e5", "g1f3"], cp(25), 1), line(["c7c5"], cp(40), 2)]),
        at(GAME, 2, [line(["g1f3"], cp(30), 1), line(["f1c4"], cp(-300), 2)]),
        at(GAME, 3, [line(["b8c6", "f1b5"], cp(-250), 1, 16)]),
    ];
    // Against the raw neighbour position 1 agrees.
    expect(reconcilePosition(positions[1], GAME.plies[1], positions[2])).toBe(positions[1]);
    const out = reconcileGame(GAME, positions);
    expect(out[3]).toBe(positions[3]);
    expect(out[2]?.lines[0]).toStrictEqual({
        multipv: 1,
        depth: 16,
        score: cp(-250),
        uci: ["g1f3", "b8c6", "f1b5"],
        san: ["Nf3", "Nc6", "Bb5"],
        reconciled: true,
    });
    expect(out[1]?.lines[0]).toStrictEqual({
        multipv: 1,
        depth: 16,
        score: cp(-250),
        uci: ["e7e5", "g1f3", "b8c6", "f1b5"],
        san: ["e5", "Nf3", "Nc6", "Bb5"],
        reconciled: true,
    });
    expect(out[0]?.lines.map((l) => [l.uci[0], l.score])).toEqual([
        ["d2d4", cp(20)],
        ["e2e4", cp(-250)],
    ]);
});

test("reconcileGame: unchanged entries are the same objects and nothing is mutated", () => {
    const positions = deepFreeze([
        at(GAME, 0, [line(["e2e4"], cp(30), 1), line(["d2d4"], cp(20), 2)]),
        at(GAME, 1, [line(["e7e5"], cp(30), 1), line(["c7c5"], cp(40), 2)]),
        at(GAME, 2, [line(["g1f3"], cp(30), 1), line(["f1c4"], cp(20), 2)]),
        at(GAME, 3, [line(["b8c6"], cp(-250), 1)]),
    ]);
    const before = snapshot(positions);
    const out = reconcileGame(GAME, positions);
    expect(out).not.toBe(positions);
    expect(out[3]).toBe(positions[3]);
    expect(out[2]).not.toBe(positions[2]);
    expect(out[1]).toBe(positions[1]);
    expect(out[0]).toBe(positions[0]);
    expect(out[2]?.lines.map((l) => [l.uci[0], l.multipv, l.reconciled])).toEqual([
        ["f1c4", 1, undefined],
        ["g1f3", 2, true],
    ]);
    expect(positions).toStrictEqual(before);
});

test("reconcileGame: a null entry stays null and cuts the chain", () => {
    const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3", "Nc6"]);
    const positions = deepFreeze([
        at(game, 0, [line(["e2e4"], cp(30), 1), line(["d2d4"], cp(20), 2)]),
        at(game, 1, [line(["e7e5"], cp(900), 1)]),
        null,
        at(game, 3, [line(["b8c6"], cp(30), 1), line(["g8f6"], cp(40), 2)]),
        at(game, 4, [line(["f1b5"], cp(400), 1)]),
    ]);
    const out = reconcileGame(game, positions);
    expect(out[4]).toBe(positions[4]);
    expect(out[3]).not.toBe(positions[3]);
    expect(out[3]?.lines.find((l) => l.reconciled)?.score).toEqual(cp(400));
    expect(out[2]).toBe(null);
    // Position 1 would disagree with anything near +0.30, but its successor is unknown.
    expect(out[1]).toBe(positions[1]);
    expect(out[0]).not.toBe(positions[0]);
});

test("reconcileGame is idempotent", () => {
    const positions = [
        at(GAME, 0, [line(["e2e4"], cp(30), 1), line(["d2d4"], cp(20), 2)]),
        at(GAME, 1, [line(["e7e5", "g1f3"], cp(25), 1), line(["c7c5"], cp(40), 2)]),
        at(GAME, 2, [line(["g1f3"], cp(30), 1), line(["f1c4"], cp(-300), 2)]),
        at(GAME, 3, [line(["b8c6"], cp(-250), 1, 16)]),
    ];
    const first = reconcileGame(GAME, positions);
    const second = reconcileGame(GAME, first);
    expect(second).toHaveLength(first.length);
    second.forEach((entry, i) => expect(entry).toBe(first[i]));
});

// ---------------------------------------------------------------------------------------------
// Property test
// ---------------------------------------------------------------------------------------------

/** Deterministic 32-bit generator (mulberry32). */
function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

type Random = () => number;

function pick<T>(random: Random, items: readonly T[]): T {
    return items[Math.floor(random() * items.length)];
}

function between(random: Random, min: number, max: number): number {
    return min + Math.floor(random() * (max - min + 1));
}

/** Random legal game of 4-30 plies that plays a mate in one when it sees one (most of the time). */
function randomGame(random: Random): ReviewGame {
    if (random() < 0.1) {
        return random() < 0.5
            ? buildReviewGame(INITIAL_FEN, random() < 0.5 ? SCHOLAR : FOOL)
            : buildReviewGame(LEGAL_FEN, LEGAL_MATE);
    }
    const pos = parsePosition(INITIAL_FEN);
    const sans: string[] = [];
    const length = between(random, 4, 30);
    while (sans.length < length) {
        const moves = legalMoves(pos);
        if (moves.length === 0) break;
        const mates = moves.filter((m) => makeSan(pos, m).endsWith("#"));
        const move = mates.length > 0 && random() < 0.8 ? pick(random, mates) : pick(random, moves);
        sans.push(makeSan(pos, move));
        pos.play(move);
    }
    return buildReviewGame(INITIAL_FEN, sans);
}

function randomScore(random: Random): EngineScore {
    if (random() < 0.15) {
        const distance = between(random, 1, 6);
        return mate(random() < 0.5 ? distance : -distance);
    }
    return cp(between(random, -900, 900));
}

/** 1-4 lines with distinct legal first moves, sorted roughly as an engine would. */
function randomLines(random: Random, game: ReviewGame, index: number): EngineLine[] {
    const fen = positionFen(game, index);
    const root = parsePosition(fen);
    const legal = legalMoves(root).map((m) => makeUci(m));
    const count = Math.min(legal.length, between(random, 1, 4));
    const firsts: string[] = [];
    if (index < game.plies.length && random() < 0.6) firsts.push(game.plies[index].uci);
    while (firsts.length < count) {
        const uci = pick(random, legal);
        if (!firsts.includes(uci)) firsts.push(uci);
    }
    const turn = positionTurn(game, index);
    const lines = firsts.map((first) => {
        const pos = root.clone();
        const pv: string[] = [];
        for (let move = legalMoves(pos).find((m) => makeUci(m) === first); move !== undefined;) {
            pv.push(makeUci(move));
            pos.play(move);
            const replies = legalMoves(pos);
            move =
                pv.length < 4 && replies.length > 0 && random() < 0.7
                    ? pick(random, replies)
                    : undefined;
        }
        return { score: randomScore(random), pv, depth: between(random, 10, 20) };
    });
    lines.sort((a, b) => winChanceFor(b.score, turn) - winChanceFor(a.score, turn));
    return lines.map((l, i) => line(l.pv, l.score, i + 1, l.depth));
}

function randomPositions(random: Random, game: ReviewGame): (PositionAnalysis | null)[] {
    const positions: (PositionAnalysis | null)[] = [];
    for (let index = 0; index <= game.plies.length; index++) {
        const terminal = terminalAt(game, index);
        if (random() < 0.05) {
            positions.push(null);
        } else if (terminal !== null) {
            positions.push(terminalPosition(index, positionFen(game, index), terminal));
        } else if (random() < 0.1) {
            positions.push(at(game, index, []));
        } else {
            positions.push(at(game, index, randomLines(random, game, index)));
        }
    }
    return positions;
}

/** The successor's value for the mover, or null when it has none. */
function successorWin(next: PositionAnalysis, mover: Color): number | null {
    if (next.terminal === "checkmate") return 100;
    if (next.terminal !== null) return 50;
    return next.lines.length > 0 ? winChanceFor(next.lines[0].score, mover) : null;
}

/** Step 4's order: mover's winning chances, then mate distance, then previous position. */
function orderKey(a: ReviewLine, b: ReviewLine, mover: Color, origin: (l: ReviewLine) => number) {
    const win = winChanceFor(b.score, mover) - winChanceFor(a.score, mover);
    if (win !== 0) return win;
    if (a.score.type === "mate" && b.score.type === "mate") {
        const sign = mover === "white" ? 1 : -1;
        const distance = sign * a.score.value - sign * b.score.value;
        if (distance !== 0) return distance;
    }
    return origin(a) - origin(b);
}

function checkChanged(old: PositionAnalysis, now: PositionAnalysis, game: ReviewGame) {
    const played = game.plies[old.index];
    const mover = played.color;
    const lines = now.lines;
    expect(lines.map((l) => l.multipv)).toEqual(lines.map((_, i) => i + 1));
    expect(now.winWhite).toBe(winChance(lines[0].score));
    expect({ ...now, lines: [], winWhite: null }).toEqual({ ...old, lines: [], winWhite: null });

    const oldFirsts = old.lines.map((l) => l.uci[0]);
    const nowFirsts = lines.map((l) => l.uci[0]);
    const added = nowFirsts.filter((uci) => !oldFirsts.includes(uci));
    expect(oldFirsts.every((uci) => nowFirsts.includes(uci))).toBe(true);
    expect(added.length === 0 || (added.length === 1 && added[0] === played.uci)).toBe(true);
    expect(lines).toHaveLength(old.lines.length + added.length);

    const reconciled = lines.filter((l) => l.reconciled === true);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0].uci[0]).toBe(played.uci);
    expect(reconciled[0].san[0]).toBe(played.san);
    for (const l of lines) {
        if (l.reconciled) continue;
        const was = old.lines.find((o) => o.uci[0] === l.uci[0]) as ReviewLine;
        expect([l.score, l.uci, l.san, l.depth]).toEqual([was.score, was.uci, was.san, was.depth]);
    }

    const origin = (l: ReviewLine) => {
        const i = oldFirsts.indexOf(l.uci[0]);
        return i >= 0 ? i : oldFirsts.length;
    };
    for (let i = 0; i + 1 < lines.length; i++) {
        expect(orderKey(lines[i], lines[i + 1], mover, origin)).toBeLessThan(0);
    }
}

/**
 * How far position `now` is beyond the consistency statement with its successor (> 0 is a
 * violation), or null when the statement does not apply.
 */
function inconsistency(
    now: PositionAnalysis,
    next: PositionAnalysis | null,
    played: ReviewPly,
): number | null {
    if (next === null || now.terminal !== null || now.lines.length === 0) return null;
    const mover = played.color;
    const succ = successorWin(next, mover);
    if (succ === null) return null;
    const playedLine = now.lines.find((l) => l.uci[0] === played.uci);
    if (playedLine) {
        return Math.abs(winChanceFor(playedLine.score, mover) - succ) - RECONCILE.tolerance;
    }
    return succ - (winChanceFor(now.lines[0].score, mover) + RECONCILE.tolerance);
}

test("property: random games are consistent, idempotent and never mutated", () => {
    const random = seeded(0x5eed);
    const violations: string[] = [];
    let changed = 0;
    let appended = 0;
    for (let round = 0; round < 300; round++) {
        const game = deepFreeze(randomGame(random));
        const positions = deepFreeze(randomPositions(random, game));
        const before = snapshot(positions);
        const out = reconcileGame(game, positions);
        const count = game.plies.length;

        expect(positions).toStrictEqual(before);
        expect(out[count]).toBe(positions[count]);
        const again = reconcileGame(game, out);
        again.forEach((entry, i) => expect(entry).toBe(out[i]));

        for (let i = 0; i < count; i++) {
            const now = out[i];
            const old = positions[i];
            if (now === null || old === null) {
                if (now !== old) violations.push(`round ${round}, position ${i}: null changed`);
                continue;
            }
            if (now !== old) {
                changed++;
                if (now.lines.length > old.lines.length) appended++;
                checkChanged(old, now, game);
            }
            const excess = inconsistency(now, out[i + 1], game.plies[i]);
            if (excess !== null && excess > 0) {
                violations.push(`round ${round}, position ${i}: ${excess} beyond the tolerance`);
            }
        }
    }
    expect(violations).toEqual([]);
    // The generator must exercise both kinds of correction.
    expect(changed).toBeGreaterThan(300);
    expect(appended).toBeGreaterThan(30);
}, 60_000);
