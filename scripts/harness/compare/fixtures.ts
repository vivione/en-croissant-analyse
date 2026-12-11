import { INITIAL_FEN } from "chessops/fen";
import { makeUci } from "chessops/util";
import { defaultReviewOptions } from "@/review/constants";
import { buildReviewGame, legalMoves, parsePosition, positionFen } from "@/review/game";
import { ReviewSession } from "@/review/session";
import type {
    CoachComment,
    CoachEntry,
    EngineLine,
    MoveClass,
    MoveReview,
    ReviewEngine,
    ReviewResult,
    SummaryEntry,
} from "@/review/types";
import type { AnalysedGame } from "./engineStage";

// Small hand-made review results for the unit tests of the comparison.

const SANS = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6"];

function moveReview(ply: number, classification: MoveClass | null): MoveReview {
    return {
        ply,
        classification,
        winBefore: 50,
        winAfter: classification === "blunder" ? 20 : 48,
        loss: 0,
        accuracy: 90,
        evalBefore: null,
        evalAfter: null,
        best: { san: "d4", uci: "d2d4" },
        playedIsBest: classification === "best",
        playedRank: 1,
        opening: null,
        flags: {
            capture: false,
            check: false,
            mate: false,
            recapture: false,
            sacrifice: false,
            onlyGoodMove: false,
            forced: classification === "forced",
        },
    };
}

/** An engine result (no coach) of an 8-ply game graded with `grades` (index 0 is ply 1). */
export function engineResult(grades: (MoveClass | null)[]): ReviewResult {
    const game = buildReviewGame(INITIAL_FEN, SANS.slice(0, grades.length), {
        white: "Alice Player",
        black: "Bob Player",
        whiteElo: 1500,
        blackElo: null,
        result: "1-0",
    });
    const n = game.plies.length;
    return {
        game,
        phase: "done",
        positions: new Array(n + 1).fill(null),
        moves: [null, ...grades.map((grade, i) => moveReview(i + 1, grade))],
        coach: new Array(n + 1).fill(null),
        stats: null,
        summary: null,
        usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: 0,
        },
        coachHalted: null,
        engineError: null,
    };
}

export function comment(text: string): CoachComment {
    return {
        headline: `${text} headline`,
        explanation: `${text} explanation`,
        alternatives: [{ move: "d4", idea: `${text} idea` }],
        concepts: [`${text} concept`],
    };
}

export function doneEntry(
    ply: number,
    text: string,
    options: { requests?: number; outputTokens?: number; unverified?: string[] } = {},
): CoachEntry {
    return {
        ply,
        tier: "brief",
        status: "done",
        comment: comment(text),
        unverified: options.unverified ?? [],
        probes: [],
        error: null,
        usage: {
            inputTokens: 100,
            outputTokens: options.outputTokens ?? 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: options.requests ?? 1,
        },
        model: "m",
    };
}

export function failedEntry(ply: number, kind: "rate_limit" | "invalid_response"): CoachEntry {
    return {
        ply,
        tier: "brief",
        status: "error",
        comment: null,
        unverified: [],
        probes: [],
        error: { kind, message: "it failed" },
        usage: null,
        model: null,
    };
}

export function doneSummary(text: string, requests = 1): SummaryEntry {
    return {
        status: "done",
        summary: { text, takeaways: [`${text} takeaway`] },
        unverified: [],
        error: null,
        usage: {
            inputTokens: 10,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests,
        },
        model: "m",
    };
}

/** A copy of `engine` with the given coach entries and summary. */
export function withCoach(
    engine: ReviewResult,
    entries: CoachEntry[],
    summary: SummaryEntry | null,
): ReviewResult {
    const coach = [...engine.coach];
    for (const entry of entries) coach[entry.ply] = entry;
    return { ...engine, coach, summary };
}

/**
 * A real engine pass (positions, grades) over the 8-ply game, with a fake engine that finds the
 * played move best at an even score: what the coach stage needs to build its requests.
 */
export async function analysedGame(name = "fixture"): Promise<AnalysedGame> {
    const game = buildReviewGame(INITIAL_FEN, SANS, {
        white: "Alice Player",
        black: "Bob Player",
        result: "1-0",
    });
    const engine: ReviewEngine = {
        analyze: async (queries, options) =>
            queries.map((query, index) => {
                const at = query.moves.length;
                const next =
                    at < game.plies.length
                        ? game.plies[at].uci
                        : makeUci(legalMoves(parsePosition(positionFen(game, at)))[0]);
                const lines: EngineLine[] = [
                    { multipv: 1, depth: 12, score: { type: "cp", value: 0 }, uci: [next] },
                ];
                options.onResult?.(index, lines);
                return lines;
            }),
    };
    const base = defaultReviewOptions();
    const session = new ReviewSession(
        game,
        { engine, book: null, llm: null },
        { ...base, coach: { ...base.coach, enabled: false } },
    );
    return { name, game, engine: await session.start() };
}
