import { expect, test } from "vitest";
import {
    displayLocale,
    formatCount,
    formatDateTime,
    moveNumbers,
    reviewedOtherPlayers,
} from "@/components/panels/review/display";
import type { MoveReview } from "@/review/types";

function review(overrides: Partial<MoveReview>): MoveReview {
    return {
        ply: 12,
        classification: "excellent",
        winBefore: 61.2,
        winAfter: 55.4,
        loss: 0.06,
        accuracy: 90,
        evalBefore: { type: "cp", value: 124 },
        evalAfter: { type: "cp", value: 80 },
        best: { san: "Qb3", uci: "d1b3" },
        playedIsBest: false,
        playedRank: 2,
        opening: null,
        flags: {
            capture: false,
            check: false,
            mate: false,
            recapture: false,
            sacrifice: false,
            onlyGoodMove: false,
            forced: false,
        },
        ...overrides,
    };
}

test("moveNumbers: a move that lost something shows before → after", () => {
    expect(moveNumbers(review({}))).toEqual({ win: "61% → 55%", eval: "+1.24 → +0.80" });
});

test("moveNumbers: the engine's choice shows one value each", () => {
    expect(moveNumbers(review({ playedIsBest: true, winAfter: 63 }))).toEqual({
        win: "61%",
        eval: "+1.24",
    });
});

test("moveNumbers: search noise on a move that was not the engine's choice never reads as a gain", () => {
    // QA: "Excellent 6. Bc4 · 61% → 62% · +1.24 → +1.31" next to "the engine preferred 6. Qb3".
    expect(
        moveNumbers(
            review({ winBefore: 61.2, winAfter: 62.1, evalAfter: { type: "cp", value: 131 } }),
        ),
    ).toEqual({ win: "61%", eval: "+1.24" });
    // Equal once rounded ("63% → 63%"): no measurable loss either.
    expect(moveNumbers(review({ winBefore: 63.4, winAfter: 62.6 }))).toEqual({
        win: "63%",
        eval: "+1.24",
    });
});

test("moveNumbers: for Black the winning chances are Black's, the evaluation stays White's", () => {
    const mistake = review({
        classification: "mistake",
        winBefore: 23,
        winAfter: 12,
        evalBefore: { type: "cp", value: 324 },
        evalAfter: { type: "cp", value: 548 },
    });
    expect(moveNumbers(mistake)).toEqual({ win: "23% → 12%", eval: "+3.24 → +5.48" });
});

test("moveNumbers: null values are left out", () => {
    expect(moveNumbers(review({ evalAfter: null, winAfter: null }))).toEqual({
        win: "61%",
        eval: "+1.24",
    });
    expect(
        moveNumbers(review({ winBefore: null, winAfter: null, evalBefore: null, evalAfter: null })),
    ).toEqual({ win: "", eval: "" });
});

test("displayLocale follows the app language, in either spelling", () => {
    expect(displayLocale("fr-FR")).toBe("fr-FR");
    expect(displayLocale("fr_FR")).toBe("fr-FR");
    expect(displayLocale("fr")).toBe("fr");
    expect(displayLocale("")).toBeUndefined();
    expect(displayLocale(undefined)).toBeUndefined();
    expect(displayLocale("not a locale!")).toBeUndefined();
});

test("counts and dates are written in the app language, not the runtime's", () => {
    const fr = displayLocale("fr-FR");
    // French groups thousands with a (narrow) no-break space.
    expect(formatCount(78492, fr)).toMatch(/^78\s492$/u);
    expect(formatCount(78492, displayLocale("en-US"))).toBe("78,492");
    const iso = "2026-12-09T21:58:12.000Z";
    expect(formatDateTime(iso, fr)).toBe(
        new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short" }).format(
            new Date(iso),
        ),
    );
    expect(formatDateTime(iso, fr)).not.toMatch(/PM|AM/);
    expect(formatDateTime("not a date", fr)).toBe("not a date");
});

test("reviewedOtherPlayers: a review of the same moves made for other players is recognised", () => {
    const board = { white: "Paul Morphy", black: "Duke Karl / Count Isouard" };
    expect(reviewedOtherPlayers({ ...board }, board)).toBe(false);
    expect(
        reviewedOtherPlayers(
            { white: "Maximilian von Habsburg", black: "Wolfgang Amadeus" },
            board,
        ),
    ).toBe(true);
    expect(reviewedOtherPlayers({ white: "Paul Morphy", black: "Someone else" }, board)).toBe(true);
    // Names the review did not know cannot appear in its comments.
    expect(reviewedOtherPlayers({ white: null, black: null }, board)).toBe(false);
    // The board lost the names the review was made with.
    expect(reviewedOtherPlayers({ white: "Paul Morphy" }, { white: null, black: null })).toBe(true);
});
