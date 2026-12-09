import { RECONCILE } from "./constants";
import { winChance, winChanceFor } from "./score";
import type {
    Color,
    EngineScore,
    PositionAnalysis,
    ReviewGame,
    ReviewLine,
    ReviewPly,
} from "./types";

/** What the search of the position a move led to says about that move, seen from before it. */
interface Verdict {
    /** Mover's winning chances. */
    win: number;
    score: EngineScore;
    uci: string[];
    san: string[];
    depth: number;
}

function matesForMover(score: EngineScore, mover: Color): boolean {
    return score.type === "mate" && (mover === "white" ? score.value > 0 : score.value < 0);
}

function verdictOf(position: PositionAnalysis, played: ReviewPly, next: PositionAnalysis): Verdict {
    const mover = played.color;
    const ownDepth = position.lines[0].depth;
    if (next.terminal === "checkmate") {
        const score: EngineScore = { type: "mate", value: mover === "white" ? 1 : -1 };
        return { win: 100, score, uci: [], san: [], depth: ownDepth };
    }
    if (next.terminal !== null) {
        return { win: 50, score: { type: "cp", value: 0 }, uci: [], san: [], depth: ownDepth };
    }
    const top = next.lines[0];
    let score = top.score;
    // The next search counts its mate from after the move; from before it the mover needs one
    // move more. A mate against the mover is counted in the opponent's moves, which do not change.
    if (matesForMover(score, mover)) {
        score = { type: "mate", value: score.value + Math.sign(score.value) };
    }
    return {
        win: winChanceFor(top.score, mover),
        score,
        uci: top.uci,
        san: top.san,
        depth: top.depth,
    };
}

/** Mate value from the mover's point of view: positive when the mover mates. */
function moverMate(score: EngineScore, mover: Color): number {
    return mover === "white" ? score.value : -score.value;
}

/** Negative when `a` is better for the mover than `b`; 0 keeps their order (the sort is stable). */
function compareForMover(a: ReviewLine, b: ReviewLine, mover: Color): number {
    const winA = winChanceFor(a.score, mover);
    const winB = winChanceFor(b.score, mover);
    if (winA !== winB) return winB - winA;
    if (a.score.type === "mate" && b.score.type === "mate") {
        // The quicker mate when the mover mates, the slower one when the mover is mated.
        return moverMate(a.score, mover) - moverMate(b.score, mover);
    }
    return 0;
}

/**
 * One step of the pass. `position`: analysis of the position `played` was made in. `next`: the
 * analysis of the position it led to, already reconciled. Returns `position` itself when nothing
 * changes, otherwise a new object. Never mutates its arguments.
 */
export function reconcilePosition(
    position: PositionAnalysis,
    played: ReviewPly,
    next: PositionAnalysis,
): PositionAnalysis {
    if (position.terminal !== null || position.lines.length === 0) return position;
    if (next.terminal === null && next.lines.length === 0) return position;

    const mover = played.color;
    const verdict = verdictOf(position, played, next);
    const corrected: ReviewLine = {
        multipv: 0,
        depth: verdict.depth,
        score: verdict.score,
        uci: [played.uci, ...verdict.uci],
        san: [played.san, ...verdict.san],
        reconciled: true,
    };

    const index = position.lines.findIndex((line) => line.uci[0] === played.uci);
    let lines: ReviewLine[];
    if (index >= 0) {
        const lineWin = winChanceFor(position.lines[index].score, mover);
        if (Math.abs(lineWin - verdict.win) <= RECONCILE.tolerance) return position;
        lines = position.lines.map((line, i) => (i === index ? corrected : line));
    } else {
        const bestWin = winChanceFor(position.lines[0].score, mover);
        if (verdict.win <= bestWin + RECONCILE.tolerance) return position;
        lines = [...position.lines, corrected];
    }

    const sorted = lines
        .sort((a, b) => compareForMover(a, b, mover))
        .map((line, i) => (line.multipv === i + 1 ? line : { ...line, multipv: i + 1 }));
    return { ...position, lines: sorted, winWhite: winChance(sorted[0].score) };
}

/**
 * The whole game, last position first: out[N] = positions[N];
 * out[i] = reconcilePosition(positions[i], game.plies[i], out[i + 1]) for i = N - 1 .. 0.
 * A null entry stays null, and the position before it is left as it is. Returns a new array;
 * entries that did not change are the very same objects.
 */
export function reconcileGame(
    game: ReviewGame,
    positions: (PositionAnalysis | null)[],
): (PositionAnalysis | null)[] {
    const count = game.plies.length;
    if (positions.length !== count + 1) {
        throw new RangeError(
            `Expected ${count + 1} positions for a game of ${count} plies, got ${positions.length}`,
        );
    }
    const out: (PositionAnalysis | null)[] = new Array(count + 1);
    out[count] = positions[count];
    for (let i = count - 1; i >= 0; i--) {
        const position = positions[i];
        const next = out[i + 1];
        out[i] =
            position === null || next === null
                ? position
                : reconcilePosition(position, game.plies[i], next);
    }
    return out;
}
