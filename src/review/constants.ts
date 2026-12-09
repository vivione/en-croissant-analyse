import type { MoveClass, ReviewOptions } from "./types";

/**
 * Tunable numbers of the review. They are re-implemented from public descriptions of how
 * chess.com and Lichess grade moves; nothing here is copied from their code. Change them here,
 * not at the call sites.
 */

/** Material values in pawns. */
export const PIECE_VALUES = {
    pawn: 1,
    knight: 3,
    bishop: 3,
    rook: 5,
    queen: 9,
    king: 0,
} as const;

/**
 * Centipawn scores are clamped to +-CP_CEILING before being turned into winning chances. A forced
 * mate is not mapped through the curve: it counts as a decided game (100 / 0).
 */
export const CP_CEILING = 1000;

/** Slope of the logistic curve that maps centipawns to winning chances. */
export const WIN_CHANCE_K = 0.00368208;

/** Upper bounds of expected-points loss (0..1) for each grade; anything above is a blunder. */
export const LOSS_THRESHOLDS = {
    excellent: 0.02,
    good: 0.05,
    inaccuracy: 0.1,
    mistake: 0.2,
} as const;

export const BRILLIANT = {
    /** The move must be best or lose at most this much. */
    maxLoss: 0.02,
    /** Net material (pawns) the move leaves to be taken when what can be taken is a pawn. */
    minSacrifice: 2,
    /**
     * ... and when it is a knight, bishop, rook or queen whose capture nets the opponent more
     * than a pawn: a piece given up for less than its value is a sacrifice from a net loss of 1
     * (a knight for two pawns, a rook for a bishop and a pawn). A piece that is traded back with
     * a pawn lost is only a pawn down.
     */
    minPieceSacrifice: 1,
    /**
     * Mover's winning chances after the move must be at least this: roughly equal or better. A
     * sound long-term sacrifice often shows as slightly worse (about -0.5) at review depth.
     */
    minWinAfter: 45,
    /** ... and the best other move must not already be completely winning. */
    maxAlternativeWin: 93,
    /**
     * The sacrifice must be the engine's first choice, ahead of the best other move by at least
     * this many winning-chance points. Material given away where other moves do as well (a rook
     * thrown in for a dead-drawn ending that was drawn anyway) is not a find. In the reference
     * games every sacrifice worth the name is ahead by 3 points or more.
     */
    minGap: 2,
} as const;

export const GREAT = {
    /** Winning-chance gap (points) between the best move and the best other move. */
    minGap: 10,
    /** Mover's winning chances with the best move must be at least this. */
    minWin: 35,
    /**
     * "Obvious" moves are not great: taking (or promoting for) at least this much material by
     * static exchange, or moving a piece the opponent could have won this much from.
     */
    obviousCaptureSee: 2,
} as const;

export const MISS = {
    /** The opponent's previous move must have lost at least this much. */
    minPreviousLoss: 0.1,
    /** ... and this move must lose at least this much. */
    minLoss: 0.1,
    /** ... after the opponent's error the mover must have had at least this (winning chances). */
    minOpportunity: 50,
    /** ... without leaving the mover worse (by more than this many points) than before the gift. */
    tolerance: 5,
} as const;

/** Engine set-up of the pass over the game. */
export const MAIN_PASS = {
    /**
     * Smallest hash table (MB) for the pass. It goes from the last position to the first and
     * relies on the engine still holding the previous search; with Stockfish's default of 16 MB
     * part of that is overwritten at review depths and consecutive searches start to contradict
     * each other again (measured at depth 16 on five sharp games: no contradiction with 128 MB,
     * a few per game with 16 MB, one of them worth 49 winning-chance points).
     */
    minHashMb: 128,
} as const;

export const RECONCILE = {
    /**
     * Two searches of the same move (the line of the position before it, and the search of the
     * position after it) that differ by more than this many win-points disagree: the deeper one
     * then replaces the line's score. Smaller differences are search noise and are left alone.
     * It is the `good` bound of LOSS_THRESHOLDS in points: a move that the next search would
     * grade as an inaccuracy or worse never stays the engine's first choice.
     */
    tolerance: 5,
} as const;

export const BOOK = {
    /** Plies after this one are never book. */
    maxPly: 40,
    /** Book ends once more than this many consecutive plies are unknown to the opening table. */
    maxGap: 2,
    /**
     * A move of the opening table that loses more expected points than this is graded by the
     * normal rules (the table also lists traps and helpmates).
     */
    maxLoss: 0.1,
} as const;

/** Moves shown as "key moments". */
export const KEY_CLASSES: readonly MoveClass[] = [
    "brilliant",
    "great",
    "miss",
    "mistake",
    "blunder",
];

/** Moves that get the detailed coach treatment (more thinking, alternatives, engine probes). */
export const DEEP_CLASSES: readonly MoveClass[] = [
    "brilliant",
    "great",
    "inaccuracy",
    "miss",
    "mistake",
    "blunder",
];

/** Display order of the grades, best first. */
export const CLASS_ORDER: readonly MoveClass[] = [
    "brilliant",
    "great",
    "best",
    "excellent",
    "good",
    "book",
    "forced",
    "inaccuracy",
    "mistake",
    "miss",
    "blunder",
];

/** Engine lines are cut to this many plies when they are shown to the LLM. */
export const DOSSIER_LINE_PLIES = { brief: 6, deep: 10 } as const;

export function defaultReviewOptions(): ReviewOptions {
    return {
        limit: { type: "depth", value: 16 },
        multipv: 3,
        probeLimit: { type: "depth", value: 14 },
        perspective: "both",
        language: "English",
        coach: {
            enabled: true,
            concurrency: 3,
            tools: true,
            maxProbes: 3,
            summary: true,
            retryDelayMs: 8000,
            effort: { brief: "low", deep: "medium", summary: "medium" },
            maxOutputTokens: { brief: 4000, deep: 12000, summary: 6000 },
        },
    };
}
