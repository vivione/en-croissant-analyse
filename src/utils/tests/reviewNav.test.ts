import { INITIAL_FEN } from "chessops/fen";
import { expect, test } from "vitest";
import { buildReviewGame } from "@/review/game";
import type { MoveClass, MoveReview, ReviewLine } from "@/review/types";
import { lineClick, nextPlyWithGrade } from "../review/reviewNav";

// 1. e4 e5 2. Nf3 Nc6 3. Bb5 a6
const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6"]);

function graded(grades: (MoveClass | null)[]): (MoveReview | null)[] {
    return [
        null,
        ...grades.map((classification, i) =>
            classification === null
                ? null
                : ({ ply: i + 1, classification } as unknown as MoveReview),
        ),
    ];
}

function line(san: string): ReviewLine {
    const moves = san.split(" ");
    return { multipv: 1, depth: 12, score: { type: "cp", value: 0 }, uci: moves, san: moves };
}

const moves = graded(["best", "mistake", "mistake", "best", "mistake", "blunder"]);

test("nextPlyWithGrade finds the next move of that grade by that side, wrapping", () => {
    // Black's only mistake is ply 2 (ply 6 is a blunder).
    expect(nextPlyWithGrade(moves, game, 0, "mistake", "black")).toBe(2);
    expect(nextPlyWithGrade(moves, game, 2, "mistake", "black")).toBe(2);
    // White's mistakes: plies 3 and 5.
    expect(nextPlyWithGrade(moves, game, 0, "mistake", "white")).toBe(3);
    expect(nextPlyWithGrade(moves, game, 3, "mistake", "white")).toBe(5);
    expect(nextPlyWithGrade(moves, game, 5, "mistake", "white")).toBe(3);
    expect(nextPlyWithGrade(moves, game, 6, "mistake", "white")).toBe(3);
    expect(nextPlyWithGrade(moves, game, 4, "blunder", "black")).toBe(6);
});

test("nextPlyWithGrade returns null when no move matches", () => {
    expect(nextPlyWithGrade(moves, game, 0, "brilliant", "white")).toBeNull();
    expect(nextPlyWithGrade(moves, game, 0, "blunder", "white")).toBeNull();
    expect(
        nextPlyWithGrade(graded([null, null, null, null, null, null]), game, 1, "best", "white"),
    ).toBeNull();
    expect(
        nextPlyWithGrade([null], buildReviewGame(INITIAL_FEN, []), 0, "best", "white"),
    ).toBeNull();
});

test("lineClick: a variation that leaves the game is playable", () => {
    // Position 2 (after 1... e5): the game went 2. Nf3, the line plays 2. Bc4.
    const l = line("Bc4 Nf6 d3");
    for (let k = 0; k < 3; k++) expect(lineClick(game, 6, 2, l, k)).toBe("play");
});

test("lineClick: every chip of the last position's line is blocked", () => {
    const l = line("Ba4 Nf6 O-O");
    for (let k = 0; k < 3; k++) expect(lineClick(game, 6, 6, l, k)).toBe("blocked");
});

test("lineClick: a line that follows the game to its end is playable up to the end only", () => {
    // From position 3 the game continues 2... Nc6 3. Bb5 a6; the line repeats it, then goes on.
    // Check and mate signs do not take part in the comparison.
    const l = line("Nc6 Bb5+ a6 Ba4 Nf6");
    expect(lineClick(game, 6, 3, l, 0)).toBe("play");
    expect(lineClick(game, 6, 3, l, 1)).toBe("play");
    expect(lineClick(game, 6, 3, l, 2)).toBe("play");
    expect(lineClick(game, 6, 3, l, 3)).toBe("blocked");
    expect(lineClick(game, 6, 3, l, 4)).toBe("blocked");
});

test("lineClick: a line that only shares a few moves with the game is playable", () => {
    const l = line("Nc6 Bc4 Bc5");
    for (let k = 0; k < 3; k++) expect(lineClick(game, 6, 3, l, k)).toBe("play");
});

test("lineClick: a position beyond what still matches the tree is blocked", () => {
    const l = line("Bc4 Nf6 d3");
    expect(lineClick(game, 1, 2, l, 0)).toBe("blocked");
    expect(lineClick(game, -1, 0, line("d4"), 0)).toBe("blocked");
    expect(lineClick(game, 2, 2, l, 0)).toBe("play");
});

test("lineClick: an index outside the line is blocked", () => {
    expect(lineClick(game, 6, 2, line("Bc4"), 1)).toBe("blocked");
    expect(lineClick(game, 6, 2, line("Bc4"), -1)).toBe("blocked");
});
