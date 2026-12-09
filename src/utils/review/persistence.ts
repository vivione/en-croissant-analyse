import {
    BaseDirectory,
    exists,
    mkdir,
    readTextFile,
    remove,
    writeTextFile,
} from "@tauri-apps/plugin-fs";
import { warn } from "@tauri-apps/plugin-log";
import { z } from "zod";
import type { CoachEntry, ReviewResult, SessionPhase, SummaryEntry } from "@/review/types";
import type { ReviewMeta } from "@/state/store/review";

/**
 * Finished reviews cached under AppData so that reopening a game costs nothing. Only data the
 * session emitted is stored: never an API key, a request header, a prompt or a transcript.
 */

export const REVIEW_FILE_VERSION = 1;

export interface SavedReview {
    version: number;
    /** ISO date. */
    savedAt: string;
    /** `meta.savedAt` equals `savedAt`. */
    meta: ReviewMeta;
    result: ReviewResult;
}

const REVIEW_DIR = "reviews";
const FS_OPTIONS = { baseDir: BaseDirectory.AppData };

// ---------------------------------------------------------------------------------------------
// Schema (mirrors src/review/types.ts; zod strips unknown keys, so a file written by a newer
// build with extra fields still loads)
// ---------------------------------------------------------------------------------------------

const color = z.enum(["white", "black"]);
const engineScore = z.discriminatedUnion("type", [
    z.object({ type: z.literal("cp"), value: z.number() }),
    z.object({ type: z.literal("mate"), value: z.number() }),
]);
const engineLimit = z.discriminatedUnion("type", [
    z.object({ type: z.literal("depth"), value: z.number() }),
    z.object({ type: z.literal("time"), value: z.number() }),
    z.object({ type: z.literal("nodes"), value: z.number() }),
]);
const moveClass = z.enum([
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
]);
const terminal = z.enum([
    "checkmate",
    "stalemate",
    "insufficient_material",
    "repetition",
    "fifty_moves",
]);
const phase = z.enum(["idle", "engine", "coach", "done", "cancelled", "error"]);
const coachStatus = z.enum(["queued", "running", "done", "error", "skipped"]);
const llmErrorKind = z.enum([
    "auth",
    "permission",
    "not_found",
    "bad_request",
    "rate_limit",
    "overloaded",
    "network",
    "timeout",
    "refusal",
    "aborted",
    "invalid_response",
    "unknown",
]);

const gameInfo = z.object({
    white: z.string().nullish(),
    black: z.string().nullish(),
    whiteElo: z.number().nullish(),
    blackElo: z.number().nullish(),
    result: z.string().nullish(),
    event: z.string().nullish(),
    site: z.string().nullish(),
    date: z.string().nullish(),
    timeControl: z.string().nullish(),
});

const reviewPly = z.object({
    ply: z.number(),
    moveNumber: z.number(),
    color,
    san: z.string(),
    uci: z.string(),
    fenBefore: z.string(),
    fenAfter: z.string(),
});

const reviewGame = z.object({
    key: z.string(),
    rootFen: z.string(),
    plies: z.array(reviewPly),
    info: gameInfo,
});

const reviewLine = z.object({
    multipv: z.number(),
    depth: z.number(),
    score: engineScore,
    uci: z.array(z.string()),
    san: z.array(z.string()),
    reconciled: z.boolean().optional(),
});

const positionAnalysis = z.object({
    index: z.number(),
    fen: z.string(),
    terminal: terminal.nullable(),
    lines: z.array(reviewLine),
    winWhite: z.number().nullable(),
});

const moveRef = z.object({ san: z.string(), uci: z.string() });

const moveFlags = z.object({
    capture: z.boolean(),
    check: z.boolean(),
    mate: z.boolean(),
    recapture: z.boolean(),
    sacrifice: z.boolean(),
    onlyGoodMove: z.boolean(),
    forced: z.boolean(),
});

const moveReview = z.object({
    ply: z.number(),
    classification: moveClass.nullable(),
    winBefore: z.number().nullable(),
    winAfter: z.number().nullable(),
    loss: z.number().nullable(),
    accuracy: z.number().nullable(),
    evalBefore: engineScore.nullable(),
    evalAfter: engineScore.nullable(),
    best: moveRef.nullable(),
    playedIsBest: z.boolean(),
    playedRank: z.number().nullable(),
    opening: z.string().nullable(),
    flags: moveFlags,
});

const classCounts = z.object({
    brilliant: z.number(),
    great: z.number(),
    best: z.number(),
    excellent: z.number(),
    good: z.number(),
    book: z.number(),
    forced: z.number(),
    inaccuracy: z.number(),
    mistake: z.number(),
    miss: z.number(),
    blunder: z.number(),
});

const sideStats = z.object({
    moves: z.number(),
    accuracy: z.number().nullable(),
    counts: classCounts,
});

const llmUsage = z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    requests: z.number(),
});

const coachFailure = z.object({ kind: llmErrorKind, message: z.string() });

const probeRecord = z.object({
    from: z.enum(["before", "after"]),
    moves: z.array(z.string()),
    ok: z.boolean(),
    result: z.string(),
});

const coachComment = z.object({
    headline: z.string(),
    explanation: z.string(),
    alternatives: z.array(z.object({ move: z.string(), idea: z.string() })),
    concepts: z.array(z.string()),
});

const coachEntry = z.object({
    ply: z.number(),
    tier: z.enum(["brief", "deep"]),
    status: coachStatus,
    comment: coachComment.nullable(),
    unverified: z.array(z.string()),
    probes: z.array(probeRecord),
    error: coachFailure.nullable(),
    usage: llmUsage.nullable(),
    model: z.string().nullable(),
});

const summaryEntry = z.object({
    status: coachStatus,
    summary: z.object({ text: z.string(), takeaways: z.array(z.string()) }).nullable(),
    unverified: z.array(z.string()),
    error: coachFailure.nullable(),
    usage: llmUsage.nullable(),
    model: z.string().nullable(),
});

const reviewResultSchema: z.ZodType<ReviewResult, z.ZodTypeDef, unknown> = z.object({
    game: reviewGame,
    phase,
    positions: z.array(positionAnalysis.nullable()),
    moves: z.array(moveReview.nullable()),
    coach: z.array(coachEntry.nullable()),
    stats: z.object({ white: sideStats, black: sideStats }).nullable(),
    summary: summaryEntry.nullable(),
    usage: llmUsage,
    coachHalted: coachFailure.nullable(),
    engineError: z.string().nullable(),
});

const reviewMetaSchema: z.ZodType<ReviewMeta, z.ZodTypeDef, unknown> = z.object({
    engineId: z.string().nullable(),
    engineName: z.string(),
    limit: engineLimit,
    provider: z.enum(["anthropic", "openai-compatible"]).nullable(),
    model: z.string().nullable(),
    perspective: z.union([color, z.literal("both")]),
    language: z.string(),
    savedAt: z.string().nullable(),
});

const savedReviewSchema = z.object({
    version: z.number(),
    savedAt: z.string(),
    meta: reviewMetaSchema,
    result: reviewResultSchema,
});

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/** "reviews/<key>.json". Throws on a key that is not [A-Za-z0-9_-]+ (it becomes a path). */
export function reviewFileName(gameKey: string): string {
    if (!KEY_PATTERN.test(gameKey)) {
        throw new Error("A review file name needs a game key made of letters, digits, _ and -");
    }
    return `${REVIEW_DIR}/${gameKey}.json`;
}

const FINAL_PHASES: readonly SessionPhase[] = ["done", "cancelled", "error"];

function settledEntry(entry: CoachEntry | null): CoachEntry | null {
    if (entry === null || (entry.status !== "queued" && entry.status !== "running")) return entry;
    return { ...entry, status: "skipped" };
}

function settledSummary(summary: SummaryEntry | null): SummaryEntry | null {
    if (summary === null || summary.status !== "running") return summary;
    return { ...summary, status: "skipped" };
}

/**
 * Makes a result safe to store: a job that was queued or running when the snapshot was taken is
 * not coming back, so it is "skipped" (the panel then offers to ask the coach again), and a
 * non-final phase becomes "cancelled". Returns a new object.
 */
export function sanitizeResult(result: ReviewResult): ReviewResult {
    return {
        ...result,
        phase: FINAL_PHASES.includes(result.phase) ? result.phase : "cancelled",
        positions: [...result.positions],
        moves: [...result.moves],
        coach: result.coach.map(settledEntry),
        summary: settledSummary(result.summary),
        usage: { ...result.usage },
    };
}

/** True when every ply has a MoveReview (the engine pass completed): only such results are saved. */
export function isSavable(result: ReviewResult): boolean {
    const length = result.game.plies.length + 1;
    if (result.moves.length !== length) return false;
    for (let ply = 1; ply < length; ply++) {
        if (result.moves[ply] === null || result.moves[ply] === undefined) return false;
    }
    return true;
}

/**
 * The file text. The result goes through the schema, so only the fields of the contract are
 * written, whatever else an object may carry at run time. Throws when the result does not fit it.
 */
export function serializeReview(result: ReviewResult, meta: ReviewMeta, now: Date): string {
    const savedAt = now.toISOString();
    const saved: SavedReview = {
        version: REVIEW_FILE_VERSION,
        savedAt,
        meta: reviewMetaSchema.parse({ ...meta, savedAt }),
        result: reviewResultSchema.parse(sanitizeResult(result)),
    };
    return JSON.stringify(saved);
}

type ParseOutcome = { review: SavedReview } | { reason: string };

function invariantProblem(result: ReviewResult, expectedKey: string): string | null {
    if (result.game.key !== expectedKey) return "it belongs to another game";
    const length = result.game.plies.length + 1;
    if (
        result.positions.length !== length ||
        result.moves.length !== length ||
        result.coach.length !== length
    ) {
        return "its arrays do not match the game";
    }
    for (let i = 0; i < length; i++) {
        if (
            (result.positions[i] !== null && result.positions[i]?.index !== i) ||
            (result.moves[i] !== null && result.moves[i]?.ply !== i) ||
            (result.coach[i] !== null && result.coach[i]?.ply !== i)
        ) {
            return "an entry is stored at the wrong index";
        }
    }
    return null;
}

/** The reason is generic on purpose: it is logged, and the file content must not be. */
function parseOutcome(text: string, expectedKey: string): ParseOutcome {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return { reason: "it is not valid JSON" };
    }
    if (
        typeof raw !== "object" ||
        raw === null ||
        (raw as { version?: unknown }).version !== REVIEW_FILE_VERSION
    ) {
        return { reason: "it has another format version" };
    }
    const parsed = savedReviewSchema.safeParse(raw);
    if (!parsed.success) return { reason: "it does not have the expected shape" };
    const problem = invariantProblem(parsed.data.result, expectedKey);
    if (problem !== null) return { reason: problem };
    const { savedAt } = parsed.data;
    return {
        review: {
            version: parsed.data.version,
            savedAt,
            meta: { ...parsed.data.meta, savedAt },
            result: parsed.data.result,
        },
    };
}

/** Null when the text is not valid JSON, has another version, fails validation, or is for another game key. */
export function parseSavedReview(text: string, expectedKey: string): SavedReview | null {
    const outcome = parseOutcome(text, expectedKey);
    return "review" in outcome ? outcome.review : null;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function logWarning(message: string): void {
    try {
        warn(message).catch(() => undefined);
    } catch {
        // Logging must never break saving or loading.
    }
}

/** Returns `savedAt`, or null when the result is not savable or the write failed. Never throws. */
export async function saveReview(result: ReviewResult, meta: ReviewMeta): Promise<string | null> {
    if (!isSavable(result)) return null;
    try {
        const now = new Date();
        const text = serializeReview(result, meta, now);
        const file = reviewFileName(result.game.key);
        await mkdir(REVIEW_DIR, { ...FS_OPTIONS, recursive: true });
        await writeTextFile(file, text, FS_OPTIONS);
        return now.toISOString();
    } catch (error) {
        logWarning(`Could not save the game review: ${errorText(error)}`);
        return null;
    }
}

/** The saved review of this game, or null (none, unreadable or invalid). Never throws. */
export async function loadReview(gameKey: string): Promise<SavedReview | null> {
    try {
        const file = reviewFileName(gameKey);
        if (!(await exists(file, FS_OPTIONS))) return null;
        const outcome = parseOutcome(await readTextFile(file, FS_OPTIONS), gameKey);
        if ("review" in outcome) return outcome.review;
        logWarning(`Ignoring the saved game review ${file}: ${outcome.reason}`);
        return null;
    } catch (error) {
        logWarning(`Could not read the saved game review: ${errorText(error)}`);
        return null;
    }
}

/** Never throws. */
export async function deleteReview(gameKey: string): Promise<void> {
    try {
        const file = reviewFileName(gameKey);
        if (await exists(file, FS_OPTIONS)) await remove(file, FS_OPTIONS);
    } catch (error) {
        logWarning(`Could not delete the saved game review: ${errorText(error)}`);
    }
}
