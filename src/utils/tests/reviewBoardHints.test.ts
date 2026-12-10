import { INITIAL_FEN } from "chessops/fen";
import { expect, test } from "vitest";
import { CLASS_ORDER } from "@/review/constants";
import { buildReviewGame } from "@/review/game";
import type { MoveClass, MoveReview, PositionAnalysis } from "@/review/types";
import { computeBoardHints, displaySquares, gradeBadgeSvg } from "../review/boardHints";
import { GRADE_STYLE } from "../review/grades";

const CASTLING_FEN = "r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1";

test("displaySquares: a normal move", () => {
    expect(displaySquares(INITIAL_FEN, "g1f3")).toEqual({ from: "g1", to: "f3" });
});

test("displaySquares: castling is drawn from the king to its destination", () => {
    expect(displaySquares(CASTLING_FEN, "e1h1")).toEqual({ from: "e1", to: "g1" });
    expect(displaySquares(CASTLING_FEN, "e1a1")).toEqual({ from: "e1", to: "c1" });
    const black = CASTLING_FEN.replace(" w ", " b ");
    expect(displaySquares(black, "e8a8")).toEqual({ from: "e8", to: "c8" });
    expect(displaySquares(black, "e8h8")).toEqual({ from: "e8", to: "g8" });
});

test("displaySquares: an illegal move or an unreadable FEN gives null", () => {
    expect(displaySquares(INITIAL_FEN, "e2e5")).toBeNull();
    expect(displaySquares(INITIAL_FEN, "zz")).toBeNull();
    expect(displaySquares("not a fen", "e2e4")).toBeNull();
});

test.each(CLASS_ORDER)("gradeBadgeSvg(%s) is plain, safe markup in the grade colour", (grade) => {
    for (const svg of [gradeBadgeSvg(grade), gradeBadgeSvg(grade, "left")]) {
        expect(svg.length).toBeGreaterThan(0);
        expect(svg).toContain(GRADE_STYLE[grade].color);
        expect(svg.toLowerCase()).not.toContain("<script");
        expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
        expect(svg).not.toMatch(/href|url\(|@import/i);
    }
});

test("gradeBadgeSvg: the corner decides where the circle is drawn", () => {
    expect(gradeBadgeSvg("blunder")).toContain('cx="84" cy="16" r="15"');
    expect(gradeBadgeSvg("blunder", "left")).toContain('cx="16" cy="16" r="15"');
    expect(gradeBadgeSvg("blunder")).toContain(">??<");
});

// 1. e4 e5 2. Nf3: ply 3 is Nf3.
const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3"]);
const ply = game.plies[2];

const position: PositionAnalysis = {
    index: 3,
    fen: ply.fenAfter,
    terminal: null,
    lines: [
        {
            multipv: 1,
            depth: 12,
            score: { type: "cp", value: -30 },
            uci: ["b8c6"],
            san: ["Nc6"],
        },
    ],
    winWhite: 47,
};

function review(classification: MoveClass | null, playedIsBest: boolean): MoveReview {
    return {
        ply: 3,
        classification,
        winBefore: 50,
        winAfter: 45,
        loss: 0.05,
        accuracy: 80,
        evalBefore: { type: "cp", value: 30 },
        evalAfter: { type: "cp", value: -30 },
        best: playedIsBest ? { san: "Nf3", uci: "g1f3" } : { san: "d4", uci: "d2d4" },
        playedIsBest,
        playedRank: playedIsBest ? 1 : 2,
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
    };
}

const base = { ply, position, destination: "f3", annotationShown: false, enabled: true };

test("computeBoardHints: only the badge when the move was best", () => {
    const hints = computeBoardHints({ ...base, review: review("best", true) });
    expect(hints.shapes).toHaveLength(1);
    expect(hints.shapes[0].orig).toBe("f3");
    expect(hints.shapes[0].brush).toBeUndefined();
    expect(hints.shapes[0].customSvg).toEqual({
        html: gradeBadgeSvg("best", "right"),
        center: "orig",
    });
    expect(hints.score).toEqual({ value: { type: "cp", value: -30 }, wdl: null });
});

test("computeBoardHints: badge and best-move arrow otherwise", () => {
    const hints = computeBoardHints({ ...base, review: review("inaccuracy", false) });
    expect(hints.shapes).toHaveLength(2);
    expect(hints.shapes[0].customSvg?.html).toBe(gradeBadgeSvg("inaccuracy"));
    expect(hints.shapes[1]).toEqual({ orig: "d2", dest: "d4", brush: "reviewBest" });
});

test("computeBoardHints: nothing drawn when disabled, the score is still given", () => {
    const hints = computeBoardHints({ ...base, review: review("mistake", false), enabled: false });
    expect(hints.shapes).toEqual([]);
    expect(hints.score).toEqual({ value: { type: "cp", value: -30 }, wdl: null });
});

test("computeBoardHints: no badge for an ungraded move", () => {
    const hints = computeBoardHints({ ...base, review: review(null, false) });
    expect(hints.shapes).toEqual([{ orig: "d2", dest: "d4", brush: "reviewBest" }]);
});

test("computeBoardHints: the badge moves to the left corner under an annotation", () => {
    const hints = computeBoardHints({
        ...base,
        review: review("blunder", false),
        annotationShown: true,
    });
    expect(hints.shapes[0].customSvg?.html).toBe(gradeBadgeSvg("blunder", "left"));
});

test("computeBoardHints: nothing off the review, no score without a line", () => {
    const off = computeBoardHints({
        ply: null,
        review: null,
        position: null,
        destination: null,
        annotationShown: false,
        enabled: true,
    });
    expect(off).toEqual({ shapes: [], score: null });
    const noDestination = computeBoardHints({
        ...base,
        review: review("best", true),
        destination: null,
        position: { ...position, lines: [] },
    });
    expect(noDestination).toEqual({ shapes: [], score: null });
});

test("displaySquares: Chess960 castling with a king that stays put draws the rook's path", () => {
    // From the sample Chess960 game: 3. O-O-O with the king already on c1, the rook b1 -> d1.
    const c960 = buildReviewGame("nrkbbqrn/pppppppp/8/8/8/8/PPPPPPPP/NRKBBQRN w GBgb - 0 1", [
        "e4",
        "e5",
        "Be2",
        "Be7",
        "O-O-O",
    ]);
    const castling = c960.plies[4];
    expect(castling.uci).toBe("c1b1");
    expect(displaySquares(castling.fenBefore, castling.uci)).toEqual({ from: "b1", to: "d1" });
});

test("computeBoardHints: no arrow when the best move only differs by the promotion piece", () => {
    const promotion = buildReviewGame("8/6P1/8/8/8/8/k7/4K3 w - - 0 1", ["g8=N"]);
    const played = promotion.plies[0];
    const underpromotion: MoveReview = {
        ...review("mistake", false),
        ply: 1,
        best: { san: "g8=Q", uci: "g7g8q" },
    };
    const hints = computeBoardHints({
        ...base,
        ply: played,
        position: { ...position, index: 1, fen: played.fenAfter },
        destination: "g8",
        review: underpromotion,
    });
    expect(hints.shapes).toHaveLength(1);
    expect(hints.shapes[0].customSvg?.html).toBe(gradeBadgeSvg("mistake"));
    // A best move on other squares keeps its arrow.
    const elsewhere = computeBoardHints({
        ...base,
        ply: played,
        position: { ...position, index: 1, fen: played.fenAfter },
        destination: "g8",
        review: { ...underpromotion, best: { san: "Kd2", uci: "e1d2" } },
    });
    expect(elsewhere.shapes[1]).toEqual({ orig: "e1", dest: "d2", brush: "reviewBest" });
});
