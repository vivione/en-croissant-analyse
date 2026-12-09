/**
 * Shared contracts of the game-review core.
 *
 * Everything under `src/review` is plain TypeScript: no React, no Tauri, no jotai/zustand and no
 * import from the rest of the app. The same code runs in the webview, in unit tests and in the
 * Node harness (`scripts/harness`). Whatever touches the outside world (the chess engine, the
 * opening book, the LLM transport) is injected through the interfaces declared here.
 *
 * Indexing convention used everywhere:
 *  - A game has N plies (half-moves). `game.plies[ply - 1]` is ply number `ply` (1-based).
 *  - Position `i` (0..N) is the position after `i` plies; position 0 is the root position.
 *  - Per-ply arrays (`positions`, `moves`, `coach`) have length N + 1 and are indexed by that same
 *    number: `moves[i]` reviews the move that led to `positions[i]`. `moves[0]` and `coach[0]` are
 *    always null.
 */

export type Color = "white" | "black";

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

/**
 * Engine evaluation, always from White's point of view.
 * `mate` > 0: White mates in that many moves; `mate` < 0: Black mates. `mate` 0 is never used
 * (positions without legal moves are handled before the engine is asked).
 */
export type EngineScore = { type: "cp"; value: number } | { type: "mate"; value: number };

/** One principal variation as returned by an engine adapter. */
export interface EngineLine {
    /** 1-based MultiPV rank. */
    multipv: number;
    depth: number;
    score: EngineScore;
    /** UCI moves as printed by the engine (either castling notation). Never empty. */
    uci: string[];
    nodes?: number;
}

export interface EngineQuery {
    /** Root FEN. */
    fen: string;
    /** UCI moves played from the root; either castling notation is accepted. */
    moves: string[];
    /** Number of lines wanted. */
    multipv: number;
}

export type EngineLimit =
    | { type: "depth"; value: number }
    | { type: "time"; value: number }
    | { type: "nodes"; value: number };

export interface EngineRunOptions {
    limit: EngineLimit;
    /** "main": the full pass over the game. "probe": a short side search (adapters may run it lighter). */
    purpose: "main" | "probe";
    signal?: AbortSignal;
    /** Called once per query, as soon as its lines are known (in any order). */
    onResult?: (index: number, lines: EngineLine[]) => void;
}

export interface ReviewEngine {
    /**
     * Analyses every query and resolves with one entry per query, in the same order. An entry is
     * an empty array when the engine produced no line (callers never send positions without legal
     * moves). Rejects with `ReviewAbortError` when `signal` aborts and with `ReviewEngineError` when
     * the engine fails.
     *
     * The queries of one call are searched one after the other, in the order given, by the same
     * engine process without clearing its hash table in between. The review relies on it: it
     * sends the positions of a game last-first, so that each search starts from what the engine
     * found in the position the game went to next.
     */
    analyze(queries: EngineQuery[], options: EngineRunOptions): Promise<EngineLine[][]>;
}

/**
 * Opening book lookup: for each FEN, the name of the known opening position or null.
 * Implementations compare positions without move counters.
 */
export type BookLookup = (fens: string[]) => Promise<(string | null)[]>;

// ---------------------------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------------------------

export interface GameInfo {
    white?: string | null;
    black?: string | null;
    whiteElo?: number | null;
    blackElo?: number | null;
    result?: string | null;
    event?: string | null;
    site?: string | null;
    date?: string | null;
    timeControl?: string | null;
}

export interface ReviewPly {
    /** 1-based index in the main line. */
    ply: number;
    /** Full-move number of this move, as printed in notation. */
    moveNumber: number;
    /** Side that played the move. */
    color: Color;
    san: string;
    /** UCI in chessops form (castling written king-takes-rook, e.g. e1h1). */
    uci: string;
    fenBefore: string;
    fenAfter: string;
}

export interface ReviewGame {
    /** Stable identifier of root position + main line (see `gameKey`). */
    key: string;
    rootFen: string;
    plies: ReviewPly[];
    info: GameInfo;
}

// ---------------------------------------------------------------------------------------------
// Analysis results
// ---------------------------------------------------------------------------------------------

/**
 * A position in which the game is over. "checkmate" and "stalemate" have no legal move;
 * "insufficient_material" is a dead position; "repetition" (threefold) and "fifty_moves" are only
 * reported for the last position of a game. Everything except "checkmate" is a draw.
 */
export type Terminal =
    | "checkmate"
    | "stalemate"
    | "insufficient_material"
    | "repetition"
    | "fifty_moves";

/** An engine line converted to SAN and normalised UCI, legal from its position. */
export interface ReviewLine {
    multipv: number;
    depth: number;
    score: EngineScore;
    /** chessops-form UCI, same length as `san`. */
    uci: string[];
    san: string[];
    /**
     * Set by `reconcileGame`: the score and the continuation of this line were taken from the
     * search of the position the game went to, which looked one ply deeper along this move than
     * the search of this position did (the two disagreed).
     */
    reconciled?: boolean;
}

export interface PositionAnalysis {
    /** Position index: 0 = root, i = after ply i. */
    index: number;
    fen: string;
    terminal: Terminal | null;
    /**
     * Sorted by `multipv`, best for the side to move first. Empty for terminal positions or when
     * the engine returned nothing. Once the engine pass is complete the lines are reconciled with
     * the searches of the following positions (`reconcileGame`): what is stored, graded and shown
     * is the reconciled form.
     */
    lines: ReviewLine[];
    /** White's winning chances, 0-100, with best play (50 for a drawn terminal position). Null when unknown. */
    winWhite: number | null;
}

export type MoveClass =
    | "brilliant"
    | "great"
    | "best"
    | "excellent"
    | "good"
    | "book"
    | "forced"
    | "inaccuracy"
    | "mistake"
    | "miss"
    | "blunder";

export interface MoveRef {
    san: string;
    uci: string;
}

export interface MoveFlags {
    capture: boolean;
    check: boolean;
    mate: boolean;
    /** Captures on the square where the opponent captured on the previous ply. */
    recapture: boolean;
    /** Leaves material to be taken, see `material.ts`. */
    sacrifice: boolean;
    /** The best alternative is at least GREAT.minGap win-points worse than the best move. */
    onlyGoodMove: boolean;
    /** It was the only legal move. */
    forced: boolean;
}

export interface MoveReview {
    ply: number;
    /** Null when the engine data needed to judge the move is missing. */
    classification: MoveClass | null;
    /** Mover's winning chances (0-100) with best play before the move. */
    winBefore: number | null;
    /** Mover's winning chances (0-100) after the move that was played. */
    winAfter: number | null;
    /** Expected-points loss, 0..1. */
    loss: number | null;
    /** 0..100. */
    accuracy: number | null;
    /** White-POV evaluation of the engine's best line before the move. */
    evalBefore: EngineScore | null;
    /** White-POV evaluation after the move. Null when the move ends the game or data is missing. */
    evalAfter: EngineScore | null;
    /** Engine's first choice in the position before the move. */
    best: MoveRef | null;
    playedIsBest: boolean;
    /** MultiPV rank of the played move in the position before the move, when it is listed. */
    playedRank: number | null;
    /** Name of the last opening position reached at or before this ply (book moves only). */
    opening: string | null;
    flags: MoveFlags;
}

export interface SideStats {
    /** Number of moves played by this side. */
    moves: number;
    /** Game accuracy 0..100, null when no move could be judged. */
    accuracy: number | null;
    counts: Record<MoveClass, number>;
}

export interface GameStats {
    white: SideStats;
    black: SideStats;
}

// ---------------------------------------------------------------------------------------------
// Coach (LLM)
// ---------------------------------------------------------------------------------------------

export type LlmEffort = "low" | "medium" | "high";

export interface LlmUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** Number of API requests. */
    requests: number;
}

export type LlmErrorKind =
    | "auth"
    | "permission"
    | "not_found"
    | "bad_request"
    | "rate_limit"
    | "overloaded"
    | "network"
    | "timeout"
    | "refusal"
    | "aborted"
    | "invalid_response"
    | "unknown";

export type CoachTier = "brief" | "deep";

export interface CoachAlternative {
    /** SAN of the first move of one of the engine's lines for the position before the reviewed move. */
    move: string;
    /** One sentence; may be empty. */
    idea: string;
}

export interface CoachComment {
    headline: string;
    explanation: string;
    alternatives: CoachAlternative[];
    concepts: string[];
}

/**
 * "skipped": abandoned before an answer was kept (the run was stopped, the coach halted, the
 * request was aborted). A ply the coach was never asked about (no provider when the review ran, a
 * forced move, an ungraded move) has no entry at all (null).
 */
export type CoachStatus = "queued" | "running" | "done" | "error" | "skipped";

export interface CoachFailure {
    kind: LlmErrorKind;
    message: string;
}

/** One `stockfish_probe` tool call made while explaining a move. */
export interface ProbeRecord {
    from: "before" | "after";
    moves: string[];
    ok: boolean;
    /** Text that was returned to the model. */
    result: string;
}

export interface CoachEntry {
    ply: number;
    tier: CoachTier;
    status: CoachStatus;
    comment: CoachComment | null;
    /** Moves mentioned by the model that neither the engine data nor the game backs. */
    unverified: string[];
    probes: ProbeRecord[];
    error: CoachFailure | null;
    usage: LlmUsage | null;
    /** Model that produced the comment. */
    model: string | null;
}

/**
 * Everything that went to and came back from the model for one coach job. Used by the harness to
 * write fine-tuning datasets; never persisted by the app.
 */
export interface CoachTranscript {
    /** Null for the game summary. */
    ply: number | null;
    tier: CoachTier | "summary";
    system: string;
    user: string;
    /**
     * The same request with the results of the engine probes appended ("EXTRA ENGINE CHECKS"), so
     * that every fact the answer may rely on is in one input. Null when no probe succeeded.
     */
    userWithChecks: string | null;
    /** The model's final text. */
    answer: string;
    probes: ProbeRecord[];
    model: string | null;
    usage: LlmUsage;
}

export interface GameSummary {
    text: string;
    takeaways: string[];
}

export interface SummaryEntry {
    status: CoachStatus;
    summary: GameSummary | null;
    /** Moves named in the summary that are neither moves of the game nor in the request it answers. */
    unverified: string[];
    error: CoachFailure | null;
    usage: LlmUsage | null;
    model: string | null;
}

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------

export interface CoachOptions {
    enabled: boolean;
    /** Maximum number of LLM conversations running at the same time. */
    concurrency: number;
    /** Offer the `stockfish_probe` tool on deep reviews. */
    tools: boolean;
    /** Maximum number of engine probes per reviewed move. */
    maxProbes: number;
    /** Ask for a whole-game summary at the end. */
    summary: boolean;
    /** Pause before the single retry of a job that failed for a transient reason (rate limit, overload, timeout, network). */
    retryDelayMs: number;
    effort: { brief: LlmEffort; deep: LlmEffort; summary: LlmEffort };
    maxOutputTokens: { brief: number; deep: number; summary: number };
}

export interface ReviewOptions {
    /** Search limit per position for the main pass. */
    limit: EngineLimit;
    /** Lines per position for the main pass. */
    multipv: number;
    /** Search limit for probes requested by the coach. */
    probeLimit: EngineLimit;
    /**
     * Which side the reader played: the coach says "you" for that side. "both" keeps a neutral
     * third-person voice.
     */
    perspective: Color | "both";
    /** English name of the language the coach writes in, e.g. "English", "French". */
    language: string;
    coach: CoachOptions;
}

export type SessionPhase = "idle" | "engine" | "coach" | "done" | "cancelled" | "error";

/** Snapshot of a review. Arrays are indexed by ply, see the convention at the top of this file. */
export interface ReviewResult {
    game: ReviewGame;
    phase: SessionPhase;
    positions: (PositionAnalysis | null)[];
    moves: (MoveReview | null)[];
    coach: (CoachEntry | null)[];
    stats: GameStats | null;
    summary: SummaryEntry | null;
    /** Cumulative LLM usage of the session. */
    usage: LlmUsage;
    /** Set when the coach stopped early because of a fatal error (bad key, unknown model, ...). */
    coachHalted: CoachFailure | null;
    /** Set when the engine pass failed. */
    engineError: string | null;
}

/** Callbacks fired by a `ReviewSession`. Every payload is a fresh object (never mutated later). */
export interface SessionListener {
    onPhase?(phase: SessionPhase): void;
    onEngineProgress?(done: number, total: number): void;
    onPosition?(position: PositionAnalysis): void;
    onMove?(move: MoveReview): void;
    onStats?(stats: GameStats): void;
    onCoach?(entry: CoachEntry): void;
    onSummary?(entry: SummaryEntry): void;
    onUsage?(usage: LlmUsage): void;
    onCoachHalted?(failure: CoachFailure | null): void;
    /** Fired once per finished coach job (moves and summary) with the raw exchange. */
    onTranscript?(transcript: CoachTranscript): void;
}
