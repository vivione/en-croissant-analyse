// @vitest-environment node
import { expect, test } from "vitest";
import type { LlmErrorKind } from "@/review/types";
import { doneEntry, engineResult, withCoach } from "./fixtures";
import { fatalHalt, matchesEngine } from "./results";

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
