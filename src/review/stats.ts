import { CLASS_ORDER, KEY_CLASSES } from "./constants";
import type {
    Color,
    GameStats,
    MoveClass,
    MoveReview,
    PositionAnalysis,
    ReviewGame,
    SideStats,
} from "./types";

const MIN_WEIGHT = 0.5;
const MAX_WEIGHT = 12;

export function emptyCounts(): Record<MoveClass, number> {
    const counts = {} as Record<MoveClass, number>;
    for (const grade of CLASS_ORDER) {
        counts[grade] = 0;
    }
    return counts;
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

function populationStdDev(values: number[]): number {
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
}

/** Volatility-weighted mean averaged with the harmonic mean; null without any judged move. */
function sideAccuracy(samples: { accuracy: number; weight: number }[]): number | null {
    if (samples.length === 0) return null;
    let weighted = 0;
    let totalWeight = 0;
    let inverseSum = 0;
    for (const { accuracy, weight } of samples) {
        weighted += accuracy * weight;
        totalWeight += weight;
        inverseSum += 1 / Math.max(accuracy, 1);
    }
    const weightedMean = weighted / totalWeight;
    const harmonicMean = samples.length / inverseSum;
    return (weightedMean + harmonicMean) / 2;
}

export function computeStats(
    game: ReviewGame,
    positions: (PositionAnalysis | null)[],
    moves: (MoveReview | null)[],
): GameStats {
    const n = game.plies.length;

    const wins: number[] = [];
    let last = 50;
    for (let i = 0; i <= n; i++) {
        const known = positions[i]?.winWhite;
        if (known !== null && known !== undefined) last = known;
        wins.push(last);
    }

    const windowSize = Math.min(clamp(Math.floor(n / 10), 2, 8), n + 1);

    const sides: Record<Color, SideStats> = {
        white: { moves: 0, accuracy: null, counts: emptyCounts() },
        black: { moves: 0, accuracy: null, counts: emptyCounts() },
    };
    const samples: Record<Color, { accuracy: number; weight: number }[]> = {
        white: [],
        black: [],
    };

    for (const ply of game.plies) {
        const side = ply.color;
        sides[side].moves++;
        const review = moves[ply.ply];
        if (!review) continue;
        if (review.classification !== null) {
            sides[side].counts[review.classification]++;
        }
        if (review.accuracy !== null) {
            const end = Math.max(ply.ply, windowSize - 1);
            const window = wins.slice(end - windowSize + 1, end + 1);
            const weight = clamp(populationStdDev(window), MIN_WEIGHT, MAX_WEIGHT);
            samples[side].push({ accuracy: review.accuracy, weight });
        }
    }

    sides.white.accuracy = sideAccuracy(samples.white);
    sides.black.accuracy = sideAccuracy(samples.black);
    return sides;
}

/** Plies (ascending) whose grade is in KEY_CLASSES. */
export function keyMoments(moves: (MoveReview | null)[]): number[] {
    return moves
        .filter(
            (m): m is MoveReview =>
                m !== null &&
                m !== undefined &&
                m.classification !== null &&
                KEY_CLASSES.includes(m.classification),
        )
        .map((m) => m.ply)
        .sort((a, b) => a - b);
}
