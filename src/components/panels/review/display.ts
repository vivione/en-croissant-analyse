import { formatEval } from "@/review/score";
import type { GameInfo, MoveReview } from "@/review/types";

/**
 * Coach text is model output: a long token (a URL, moves run together) must wrap inside the
 * panel instead of widening it.
 */
export const WRAP_ANYWHERE = { overflowWrap: "anywhere" } as const;

function percent(value: number): string {
    return `${Math.round(value)}%`;
}

/**
 * The numbers of a move card: the mover's winning chances ("53% → 34%") and White's evaluation
 * ("+0.35 → -1.20"). One value each when the move lost nothing measurable: when it was the
 * engine's choice, or when the two searches merely disagree by noise ("61% → 62%" on a move that
 * was not the engine's choice would read as a gain). The value shown is then the evaluation before
 * the move, the one the grade was judged against. Values that are null are left out.
 */
export function moveNumbers(review: MoveReview): { win: string; eval: string } {
    const { winBefore, winAfter } = review;
    const noLoss =
        review.playedIsBest ||
        (winBefore !== null && winAfter !== null && Math.round(winAfter) >= Math.round(winBefore));
    const wins = noLoss ? [winBefore] : [winBefore, winAfter];
    const evals = noLoss ? [review.evalBefore] : [review.evalBefore, review.evalAfter];
    return {
        win: wins.flatMap((w) => (w === null ? [] : [percent(w)])).join(" → "),
        eval: evals.flatMap((e) => (e === null ? [] : [formatEval(e)])).join(" → "),
    };
}

/**
 * A BCP 47 locale for `Intl` from the app's language setting ("fr-FR", "fr_FR" or "fr"), or
 * undefined (the runtime's default) when there is none or it is not a valid tag.
 */
export function displayLocale(language: string | undefined | null): string | undefined {
    if (!language) return undefined;
    try {
        return Intl.getCanonicalLocales(language.replace("_", "-"))[0];
    } catch {
        return undefined;
    }
}

export function formatCount(value: number, locale: string | undefined): string {
    return new Intl.NumberFormat(locale).format(value);
}

export function formatDateTime(iso: string, locale: string | undefined): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
        date,
    );
}

/**
 * True when the review was made for a game between other players than the one on the board: the
 * game key only follows the moves, so a game with the same moves finds the other game's review,
 * whose coach texts can name its players. A name the review does not know never counts.
 */
export function reviewedOtherPlayers(reviewed: GameInfo, board: GameInfo): boolean {
    const differs = (a: string | null | undefined, b: string | null | undefined) =>
        !!a && a !== (b ?? null);
    return differs(reviewed.white, board.white) || differs(reviewed.black, board.black);
}
