import type { CoachFailure, ReviewResult } from "@/review/types";

/** Plies a coach comment is written for: graded and not forced (as in ReviewSession). */
export function commentPlies(result: ReviewResult): number[] {
    const plies: number[] = [];
    for (let p = 1; p < result.moves.length; p++) {
        const grade = result.moves[p]?.classification;
        if (grade !== null && grade !== undefined && grade !== "forced") plies.push(p);
    }
    return plies;
}

/** Whether the session asks for a game summary at all (it needs at least two plies). */
export function expectsSummary(result: ReviewResult): boolean {
    return result.game.plies.length >= 2;
}

/**
 * Every comment and the summary are "done". With `chosen` (the game's ply list from the config),
 * only those comments: no summary is asked for such a game.
 */
export function isComplete(result: ReviewResult, chosen: readonly number[] | null = null): boolean {
    if (chosen !== null) return chosen.every((p) => result.coach[p]?.status === "done");
    const comments = commentPlies(result).every((p) => result.coach[p]?.status === "done");
    const summary = !expectsSummary(result) || result.summary?.status === "done";
    return comments && summary;
}

/** Why a chosen ply gets no comment in this engine result, or null when it gets one. */
export function chosenPlyProblem(engine: ReviewResult, ply: number): string | null {
    const last = engine.game.plies.length;
    if (ply > last) return `it is beyond the last move (the game has ${last} plies)`;
    const grade = engine.moves[ply]?.classification;
    if (grade === "forced") return "it is a forced move, which gets no comment";
    if (grade === null || grade === undefined) return "it is not graded, so it gets no comment";
    return null;
}

/**
 * Whether a game run was coached on this engine analysis. A run made before the depth or the
 * perspective changed carries other grades and evaluations, so its comments do not belong to it.
 */
export function matchesEngine(run: ReviewResult, engine: ReviewResult): boolean {
    return (
        run.game.key === engine.game.key &&
        JSON.stringify(run.moves) === JSON.stringify(engine.moves) &&
        JSON.stringify(run.positions) === JSON.stringify(engine.positions)
    );
}

/** Kinds of halt that a new round cannot fix: the key, the account or the model id is wrong. */
const FATAL_HALTS: readonly string[] = ["auth", "permission", "not_found", "bad_request"];

/** The fatal halt of a run (bad key, no credit, unknown model, rejected request), or null. */
export function fatalHalt(result: ReviewResult): CoachFailure | null {
    const halted = result.coachHalted;
    return halted !== null && FATAL_HALTS.includes(halted.kind) ? halted : null;
}
