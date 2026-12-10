import { CP_CEILING, WIN_CHANCE_K } from "./constants";
import type { Color, EngineScore, Terminal } from "./types";

function clampCp(cp: number): number {
    return Math.max(-CP_CEILING, Math.min(CP_CEILING, cp));
}

/** White-POV centipawn equivalent: cp clamped to +-CP_CEILING; a mate score is +-CP_CEILING by sign. */
export function scoreToCp(score: EngineScore): number {
    if (score.type === "mate") {
        return score.value > 0 ? CP_CEILING : -CP_CEILING;
    }
    return clampCp(score.value);
}

/**
 * White's winning chances, 0..100. Centipawns: 50 + 50 * (2 / (1 + exp(-WIN_CHANCE_K * cp)) - 1)
 * with cp clamped to +-CP_CEILING. A forced mate is a decided game: 100 when White mates, 0 when
 * Black mates (so that giving up a forced mate for "only" +10 costs something).
 */
export function winChance(score: EngineScore): number {
    if (score.type === "mate") {
        return score.value > 0 ? 100 : 0;
    }
    const cp = clampCp(score.value);
    return 50 + 50 * (2 / (1 + Math.exp(-WIN_CHANCE_K * cp)) - 1);
}

/** Same, for the given side (black = 100 - white). */
export function winChanceFor(score: EngineScore, color: Color): number {
    const white = winChance(score);
    return color === "white" ? white : 100 - white;
}

/** White's winning chances in a finished position. `turn` = side to move (the mated side for checkmate). */
export function terminalWinWhite(terminal: Terminal, turn: Color): number {
    if (terminal === "checkmate") {
        return turn === "white" ? 0 : 100;
    }
    return 50;
}

/** max(0, winBefore - winAfter) / 100. Inputs are for the same side. */
export function expectedLoss(winBefore: number, winAfter: number): number {
    return Math.max(0, winBefore - winAfter) / 100;
}

/** Accuracy of one move, 0..100: clamp(103.1668 * exp(-0.04354 * d) - 3.1669 + 1, 0, 100) with d = max(0, winBefore - winAfter). */
export function moveAccuracy(winBefore: number, winAfter: number): number {
    const d = Math.max(0, winBefore - winAfter);
    const raw = 103.1668 * Math.exp(-0.04354 * d) - 3.1669 + 1;
    return Math.max(0, Math.min(100, raw));
}

export function sameScore(a: EngineScore, b: EngineScore): boolean {
    return a.type === b.type && a.value === b.value;
}

/** "+0.35", "-1.20", "0.00", "#3", "#-2" (White POV, two decimals, explicit + sign for positive cp). */
export function formatEval(score: EngineScore): string {
    if (score.type === "mate") {
        return `#${score.value}`;
    }
    const text = Math.abs(score.value / 100).toFixed(2);
    // Values that round to zero (fractional centipawns) are shown unsigned, like 0 itself.
    if (text === "0.00") {
        return text;
    }
    return score.value > 0 ? `+${text}` : `-${text}`;
}
