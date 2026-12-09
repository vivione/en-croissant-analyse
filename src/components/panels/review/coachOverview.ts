import type { CoachEntry, MoveReview } from "@/review/types";

export interface CoachOverview {
    /** At least one coach entry exists (the coach ran, or started to, for this review). */
    anyEntry: boolean;
    /** Some entry failed. */
    anyError: boolean;
    /** Some graded, non-forced move has no entry or a "skipped" one. */
    anyMissing: boolean;
    /** Every graded, non-forced move has a written comment. */
    allDone: boolean;
}

/** Where the coach stands on the moves of a review. */
export function coachOverview(
    moves: (MoveReview | null)[],
    coach: (CoachEntry | null)[],
): CoachOverview {
    let anyEntry = false;
    let anyError = false;
    let anyMissing = false;
    let allDone = true;
    for (let ply = 1; ply < moves.length; ply++) {
        const entry = coach[ply] ?? null;
        if (entry !== null) anyEntry = true;
        if (entry?.status === "error") anyError = true;
        const grade = moves[ply]?.classification ?? null;
        if (grade === null || grade === "forced") continue;
        if (entry === null || entry.status === "skipped") anyMissing = true;
        if (entry?.status !== "done") allDone = false;
    }
    return { anyEntry, anyError, anyMissing, allDone };
}
