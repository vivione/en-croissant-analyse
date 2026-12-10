import { expect, test } from "vitest";
import {
    expectedLoss,
    formatEval,
    moveAccuracy,
    sameScore,
    scoreToCp,
    terminalWinWhite,
    winChance,
    winChanceFor,
} from "../score";

test("winChance follows the logistic curve for centipawns", () => {
    expect(winChance({ type: "cp", value: 0 })).toBeCloseTo(50, 5);
    expect(winChance({ type: "cp", value: 100 })).toBeCloseTo(59.1, 1);
    expect(winChance({ type: "cp", value: -100 })).toBeCloseTo(40.9, 1);
    expect(winChance({ type: "cp", value: 300 })).toBeCloseTo(75.1, 1);
    expect(winChance({ type: "cp", value: 1000 })).toBeCloseTo(97.5, 1);
});

test("winChance clamps centipawns at the ceiling", () => {
    expect(winChance({ type: "cp", value: 5000 })).toBe(winChance({ type: "cp", value: 1000 }));
    expect(winChance({ type: "cp", value: -5000 })).toBe(winChance({ type: "cp", value: -1000 }));
});

test("a forced mate is a decided game", () => {
    expect(winChance({ type: "mate", value: 3 })).toBe(100);
    expect(winChance({ type: "mate", value: -1 })).toBe(0);
});

test("winChanceFor mirrors for Black", () => {
    const score = { type: "cp", value: 100 } as const;
    expect(winChanceFor(score, "white")).toBeCloseTo(59.1, 1);
    expect(winChanceFor(score, "black")).toBeCloseTo(40.9, 1);
    expect(winChanceFor({ type: "mate", value: -2 }, "black")).toBe(100);
});

test("scoreToCp clamps and maps mates to the ceiling", () => {
    expect(scoreToCp({ type: "cp", value: 35 })).toBe(35);
    expect(scoreToCp({ type: "cp", value: 4000 })).toBe(1000);
    expect(scoreToCp({ type: "cp", value: -4000 })).toBe(-1000);
    expect(scoreToCp({ type: "mate", value: 5 })).toBe(1000);
    expect(scoreToCp({ type: "mate", value: -5 })).toBe(-1000);
});

test("terminalWinWhite: mated side loses, every draw is 50", () => {
    expect(terminalWinWhite("checkmate", "white")).toBe(0);
    expect(terminalWinWhite("checkmate", "black")).toBe(100);
    for (const draw of [
        "stalemate",
        "insufficient_material",
        "repetition",
        "fifty_moves",
    ] as const) {
        expect(terminalWinWhite(draw, "white")).toBe(50);
        expect(terminalWinWhite(draw, "black")).toBe(50);
    }
});

test("expectedLoss is never negative", () => {
    expect(expectedLoss(60, 50)).toBeCloseTo(0.1, 10);
    expect(expectedLoss(50, 60)).toBe(0);
});

test("moveAccuracy reference values", () => {
    expect(moveAccuracy(50, 50)).toBe(100);
    expect(moveAccuracy(60, 50)).toBeCloseTo(64.6, 1);
    expect(moveAccuracy(50, 70)).toBe(100);
    expect(moveAccuracy(100, 0)).toBe(0);
    for (let d = 0; d <= 100; d += 5) {
        const accuracy = moveAccuracy(100, 100 - d);
        expect(accuracy).toBeGreaterThanOrEqual(0);
        expect(accuracy).toBeLessThanOrEqual(100);
    }
});

test("sameScore compares type and value", () => {
    expect(sameScore({ type: "cp", value: 10 }, { type: "cp", value: 10 })).toBe(true);
    expect(sameScore({ type: "cp", value: 10 }, { type: "cp", value: 11 })).toBe(false);
    expect(sameScore({ type: "mate", value: 2 }, { type: "cp", value: 2 })).toBe(false);
    expect(sameScore({ type: "mate", value: -2 }, { type: "mate", value: -2 })).toBe(true);
});

test("formatEval prints White-POV values", () => {
    expect(formatEval({ type: "cp", value: 35 })).toBe("+0.35");
    expect(formatEval({ type: "cp", value: -120 })).toBe("-1.20");
    expect(formatEval({ type: "cp", value: 0 })).toBe("0.00");
    expect(formatEval({ type: "cp", value: -0.2 })).toBe("0.00");
    expect(formatEval({ type: "mate", value: 3 })).toBe("#3");
    expect(formatEval({ type: "mate", value: -2 })).toBe("#-2");
});
