import { INITIAL_FEN } from "chessops/fen";
import { makeUci } from "chessops/util";
import { beforeEach, expect, test, vi } from "vitest";
import { defaultReviewOptions } from "@/review/constants";
import { buildReviewGame, legalMoves, parsePosition, positionFen } from "@/review/game";
import { ReviewSession } from "@/review/session";
import type { CoachEntry, ReviewEngine, ReviewGame, ReviewResult } from "@/review/types";
import type { ReviewMeta } from "@/state/store/review";
import {
    deleteReview,
    isSavable,
    loadReview,
    parseSavedReview,
    REVIEW_FILE_VERSION,
    reviewFileName,
    sanitizeResult,
    saveReview,
    serializeReview,
} from "../review/persistence";

type Fs = {
    mkdir: (path: string, options?: unknown) => Promise<void>;
    writeTextFile: (path: string, text: string, options?: unknown) => Promise<void>;
    readTextFile: (path: string, options?: unknown) => Promise<string>;
    exists: (path: string, options?: unknown) => Promise<boolean>;
    remove: (path: string, options?: unknown) => Promise<void>;
    warn: (message: string) => Promise<void>;
};

const fs = vi.hoisted(() => {
    const files = new Map<string, string>();
    return {
        files,
        mkdir: vi.fn<Fs["mkdir"]>(async () => undefined),
        writeTextFile: vi.fn<Fs["writeTextFile"]>(async (path, text) => {
            files.set(path, text);
        }),
        readTextFile: vi.fn<Fs["readTextFile"]>(async (path) => {
            const text = files.get(path);
            if (text === undefined) throw new Error(`no file ${path}`);
            return text;
        }),
        exists: vi.fn<Fs["exists"]>(async (path) => files.has(path)),
        remove: vi.fn<Fs["remove"]>(async (path) => {
            files.delete(path);
        }),
        warn: vi.fn<Fs["warn"]>(async () => undefined),
    };
});

vi.mock("@tauri-apps/plugin-fs", () => ({
    BaseDirectory: { AppData: 14 },
    mkdir: fs.mkdir,
    writeTextFile: fs.writeTextFile,
    readTextFile: fs.readTextFile,
    exists: fs.exists,
    remove: fs.remove,
}));
vi.mock("@tauri-apps/plugin-log", () => ({ warn: fs.warn }));

beforeEach(() => {
    fs.files.clear();
    vi.clearAllMocks();
});

const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3", "Nc6"], {
    white: "alice",
    black: "bob",
});

const meta: ReviewMeta = {
    engineId: "sf",
    engineName: "Stockfish 16",
    limit: { type: "depth", value: 12 },
    provider: "anthropic",
    model: "claude-opus-5-5",
    perspective: "white",
    language: "English",
    savedAt: null,
};

/** Every position answered with the game's own next move (or any legal move at the end). */
function engineFor(g: ReviewGame): ReviewEngine {
    return {
        async analyze(queries, options) {
            const lines = queries.map((query) => {
                const index = query.moves.length;
                const uci =
                    index < g.plies.length
                        ? g.plies[index].uci
                        : makeUci(legalMoves(parsePosition(positionFen(g, index)))[0]);
                return [
                    {
                        multipv: 1,
                        depth: 12,
                        score: { type: "cp" as const, value: 20 },
                        uci: [uci],
                    },
                ];
            });
            lines.forEach((l, i) => options.onResult?.(i, l));
            return lines;
        },
    };
}

/** A real, complete result as the session produces it (no coach). */
async function finishedResult(): Promise<ReviewResult> {
    const options = defaultReviewOptions();
    const session = new ReviewSession(
        game,
        { engine: engineFor(game) },
        { ...options, coach: { ...options.coach, enabled: false } },
    );
    return session.start();
}

function coachEntry(ply: number, status: CoachEntry["status"]): CoachEntry {
    return {
        ply,
        tier: "brief",
        status,
        comment:
            status === "done"
                ? { headline: "Fine.", explanation: "Develops.", alternatives: [], concepts: [] }
                : null,
        unverified: [],
        probes: [],
        error: null,
        usage: null,
        model: status === "done" ? "claude-opus-5-5" : null,
    };
}

test("round trip: what is saved is loaded back", async () => {
    const result = await finishedResult();
    expect(result.phase).toBe("done");
    const withComments: ReviewResult = {
        ...result,
        coach: [
            null,
            coachEntry(1, "done"),
            coachEntry(2, "error"),
            null,
            coachEntry(4, "skipped"),
        ],
    };
    const savedAt = await saveReview(withComments, meta);
    expect(savedAt).not.toBeNull();
    expect(fs.mkdir).toHaveBeenCalledWith("reviews", expect.objectContaining({ recursive: true }));
    expect([...fs.files.keys()]).toEqual([`reviews/${game.key}.json`]);

    const loaded = await loadReview(game.key);
    expect(loaded).not.toBeNull();
    expect(loaded?.version).toBe(REVIEW_FILE_VERSION);
    expect(loaded?.savedAt).toBe(savedAt);
    expect(loaded?.meta).toEqual({ ...meta, savedAt });
    expect(loaded?.result).toEqual(withComments);
});

test("nothing but the result's own fields is written", async () => {
    const result = await finishedResult();
    const tainted = {
        ...result,
        transcript: { system: "SYSTEM PROMPT" },
        coach: [null, { ...coachEntry(1, "done"), apiKey: "sk-secret" }, null, null, null],
    } as unknown as ReviewResult;
    await saveReview(tainted, { ...meta, apiKey: "sk-secret" } as unknown as ReviewMeta);
    const text = fs.files.get(`reviews/${game.key}.json`) ?? "";
    expect(text).not.toContain("sk-secret");
    expect(text).not.toContain("SYSTEM PROMPT");
});

test("sanitizeResult rewrites transient statuses and a non-final phase", async () => {
    const result = await finishedResult();
    const running: ReviewResult = {
        ...result,
        phase: "coach",
        coach: [
            null,
            coachEntry(1, "queued"),
            coachEntry(2, "running"),
            coachEntry(3, "done"),
            coachEntry(4, "error"),
        ],
        summary: {
            status: "running",
            summary: null,
            unverified: [],
            error: null,
            usage: null,
            model: null,
        },
    };
    const clean = sanitizeResult(running);
    expect(clean).not.toBe(running);
    expect(clean.phase).toBe("cancelled");
    expect(clean.coach.map((c) => c?.status ?? null)).toEqual([
        null,
        "skipped",
        "skipped",
        "done",
        "error",
    ]);
    expect(clean.coach[3]).toBe(running.coach[3]);
    expect(clean.summary?.status).toBe("skipped");
    expect(running.coach[1]?.status).toBe("queued");
    expect(running.phase).toBe("coach");
    expect(sanitizeResult({ ...result, phase: "error" }).phase).toBe("error");
});

test("parseSavedReview rejects a wrong version, a wrong key, truncated JSON and bad arrays", async () => {
    const result = await finishedResult();
    const text = serializeReview(result, meta, new Date("2026-12-09T10:00:00.000Z"));
    expect(parseSavedReview(text, game.key)?.savedAt).toBe("2026-12-09T10:00:00.000Z");

    const raw = JSON.parse(text);
    expect(parseSavedReview(JSON.stringify({ ...raw, version: 2 }), game.key)).toBeNull();
    expect(parseSavedReview(text, "another-key")).toBeNull();
    expect(parseSavedReview(text.slice(0, text.length / 2), game.key)).toBeNull();
    expect(parseSavedReview("null", game.key)).toBeNull();

    const shortMoves = { ...raw, result: { ...raw.result, moves: raw.result.moves.slice(1) } };
    expect(parseSavedReview(JSON.stringify(shortMoves), game.key)).toBeNull();
    const longCoach = { ...raw, result: { ...raw.result, coach: [...raw.result.coach, null] } };
    expect(parseSavedReview(JSON.stringify(longCoach), game.key)).toBeNull();
    const misplaced = {
        ...raw,
        result: { ...raw.result, moves: [null, raw.result.moves[2], ...raw.result.moves.slice(2)] },
    };
    expect(parseSavedReview(JSON.stringify(misplaced), game.key)).toBeNull();
    const badShape = { ...raw, result: { ...raw.result, phase: "exploded" } };
    expect(parseSavedReview(JSON.stringify(badShape), game.key)).toBeNull();
});

test("parseSavedReview strips unknown keys", async () => {
    const result = await finishedResult();
    const raw = JSON.parse(serializeReview(result, meta, new Date()));
    raw.extra = 1;
    raw.result.extra = 2;
    const parsed = parseSavedReview(JSON.stringify(raw), game.key);
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty("extra");
    expect(parsed?.result).not.toHaveProperty("extra");
});

test("loadReview ignores an invalid file with a warning that does not contain it", async () => {
    fs.files.set(`reviews/${game.key}.json`, '{"version":1,"secret":"do-not-log"');
    expect(await loadReview(game.key)).toBeNull();
    expect(fs.warn).toHaveBeenCalledTimes(1);
    expect(fs.warn.mock.calls[0][0]).not.toContain("do-not-log");
    expect(await loadReview("missing")).toBeNull();
});

test("saveReview refuses an incomplete engine pass", async () => {
    const result = await finishedResult();
    const incomplete: ReviewResult = {
        ...result,
        phase: "cancelled",
        moves: [null, result.moves[1], null, null, null],
        stats: null,
    };
    expect(isSavable(incomplete)).toBe(false);
    expect(isSavable(result)).toBe(true);
    expect(await saveReview(incomplete, meta)).toBeNull();
    expect(fs.writeTextFile).not.toHaveBeenCalled();
});

test("a failing write gives null, no exception", async () => {
    const result = await finishedResult();
    fs.writeTextFile.mockRejectedValueOnce(new Error("disk full"));
    await expect(saveReview(result, meta)).resolves.toBeNull();
    expect(fs.warn).toHaveBeenCalledTimes(1);
});

test("deleteReview removes the file and never throws", async () => {
    const result = await finishedResult();
    await saveReview(result, meta);
    await deleteReview(game.key);
    expect(fs.files.size).toBe(0);
    await expect(deleteReview(game.key)).resolves.toBeUndefined();
    fs.exists.mockRejectedValueOnce(new Error("denied"));
    await expect(deleteReview(game.key)).resolves.toBeUndefined();
    await expect(deleteReview("../x")).resolves.toBeUndefined();
});

test("reviewFileName rejects a key that is not a plain name", () => {
    expect(reviewFileName("abc_DEF-123")).toBe("reviews/abc_DEF-123.json");
    expect(() => reviewFileName("../x")).toThrow("game key");
    expect(() => reviewFileName("a/b")).toThrow("game key");
    expect(() => reviewFileName("")).toThrow("game key");
});
