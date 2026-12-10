// @vitest-environment node
import { expect, test } from "vitest";
import type { LlmErrorKind } from "@/review/types";
import { doneEntry, doneSummary, engineResult, withCoach } from "./fixtures";
import { chosenPlyProblem, fatalHalt, isComplete, matchesEngine } from "./results";

const engine = engineResult(["book", "best", "mistake", "good"]);

test("a run coached on this engine analysis matches it", () => {
    const run = withCoach(engine, [doneEntry(1, "one")], null);
    expect(matchesEngine(run, engine)).toBe(true);
});

test("a run coached on another analysis (another depth or perspective) does not match", () => {
    const run = withCoach(engine, [doneEntry(1, "one")], null);
    const deeper = engineResult(["book", "best", "blunder", "good"]);
    expect(matchesEngine(run, deeper)).toBe(false);
    const otherWin = {
        ...engine,
        moves: engine.moves.map((move) => (move === null ? null : { ...move, winBefore: 61 })),
    };
    expect(matchesEngine(run, otherWin)).toBe(false);
});

test("only errors a new round cannot fix stop a model", () => {
    const halted = (kind: LlmErrorKind) => ({
        ...engine,
        coachHalted: { kind, message: "m" },
    });
    expect(fatalHalt(engine)).toBe(null);
    expect(fatalHalt(halted("permission"))).toEqual({ kind: "permission", message: "m" });
    expect(fatalHalt(halted("auth"))?.kind).toBe("auth");
    expect(fatalHalt(halted("not_found"))?.kind).toBe("not_found");
    expect(fatalHalt(halted("rate_limit"))).toBe(null);
    expect(fatalHalt(halted("overloaded"))).toBe(null);
});

test("with a ply list, a run is complete when those comments are done; no summary is expected", () => {
    const run = withCoach(engine, [doneEntry(2, "two"), doneEntry(3, "three")], null);
    expect(isComplete(run)).toBe(false);
    expect(isComplete(run, [2, 3])).toBe(true);
    expect(isComplete(run, [3])).toBe(true);
    expect(isComplete(run, [1, 3])).toBe(false);
    // The full run still needs every comment and the summary.
    const full = withCoach(
        engine,
        [1, 2, 3, 4].map((p) => doneEntry(p, `c${p}`)),
        null,
    );
    expect(isComplete(full)).toBe(false);
    expect(isComplete({ ...full, summary: doneSummary("s") })).toBe(true);
});

test("a chosen ply must get a comment: not beyond the last move, not forced, graded", () => {
    const graded = engineResult(["book", "forced", "best", null]);
    expect(chosenPlyProblem(graded, 1)).toBe(null);
    expect(chosenPlyProblem(graded, 3)).toBe(null);
    expect(chosenPlyProblem(graded, 2)).toMatch(/forced move/);
    expect(chosenPlyProblem(graded, 4)).toMatch(/not graded/);
    expect(chosenPlyProblem(graded, 5)).toMatch(/beyond the last move \(the game has 4 plies\)/);
});
