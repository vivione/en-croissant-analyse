import type { TFunction } from "i18next";
import type { MoveReview, ReviewPly, Terminal } from "@/review/types";

/**
 * Interpolation options for values that are data, not markup: i18next HTML-escapes interpolated
 * values by default ("King's Gambit" would read "King&#39;s Gambit"), and React escapes the
 * rendered text already.
 */
export const RAW = { interpolation: { escapeValue: false } } as const;

/** "14. Ne5" for a White move, "14... Nxe5" for a Black one. */
export function numberedSan(ply: Pick<ReviewPly, "moveNumber" | "color">, san: string): string {
    return `${ply.moveNumber}${ply.color === "white" ? "." : "..."} ${san}`;
}

/**
 * The sentence shown for a move without a coach comment. `terminal` is how the move ended the
 * game, if it did (`positions[ply.ply]?.terminal ?? null`).
 */
export function fallbackComment(
    t: TFunction,
    ply: ReviewPly,
    review: MoveReview | null,
    terminal: Terminal | null,
): string {
    const grade = review?.classification ?? null;
    if (review === null || grade === null) return t("Review.Fallback.NotGraded");
    const move = numberedSan(ply, ply.san);
    if (terminal === "checkmate" || review.flags.mate)
        return t("Review.Fallback.Mate", { ...RAW, move });
    if (terminal !== null) return t("Review.Fallback.Draw", { ...RAW, move });
    if (grade === "forced") return t("Review.Fallback.Forced", { ...RAW, move });
    if (grade === "book") {
        return review.opening
            ? t("Review.Fallback.Book", { ...RAW, opening: review.opening })
            : t("Review.Fallback.BookPlain");
    }
    if (review.playedIsBest) return t("Review.Fallback.Best", { ...RAW, move });
    // Never name a best move that does not exist.
    if (review.best === null) return t("Review.Fallback.NotGraded");
    const best = numberedSan(ply, review.best.san);
    switch (grade) {
        case "brilliant":
        case "great":
        case "best":
        case "excellent":
        case "good":
            return t("Review.Fallback.Fine", { ...RAW, move, best });
        case "inaccuracy":
        case "mistake":
        case "miss":
        case "blunder":
            return t("Review.Fallback.Worse", {
                ...RAW,
                move,
                best,
                loss: Math.round((review.loss ?? 0) * 100),
            });
    }
}
