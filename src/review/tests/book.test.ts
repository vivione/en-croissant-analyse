import { expect, test } from "vitest";
import { computeBook } from "../book";
import { BOOK } from "../constants";

test("no known position: no book", () => {
    const book = computeBook([null, null, null, null], 4);
    expect(book.lastBookPly).toBe(0);
    expect(book.opening).toBe(null);
    expect(book.openingAt).toEqual([null, null, null, null, null]);
});

test("unknown plies between known ones are book", () => {
    const book = computeBook(["A", null, null, "B", null, null, null, "C"], 8);
    expect(book.lastBookPly).toBe(4);
    expect(book.opening).toBe("B");
    expect(book.openingAt).toEqual([null, "A", "A", "A", "B", null, null, null, null]);
});

test("a game that transposes back into theory after the gap is not book again", () => {
    // Plies 3, 4, 5 are unknown: 5 - 2 > maxGap, so the walk stops before ply 6.
    expect(BOOK.maxGap).toBe(2);
    const book = computeBook(["A", "B", null, null, null, "C"], 6);
    expect(book.lastBookPly).toBe(2);
    expect(book.opening).toBe("B");
});

test("leading unknown plies are book moves without a name", () => {
    // After 1. e4 the game is not yet a Sicilian: the name only appears once it is reached.
    const book = computeBook([null, null, "Sicilian"], 3);
    expect(book.lastBookPly).toBe(3);
    expect(book.opening).toBe("Sicilian");
    expect(book.openingAt).toEqual([null, null, null, "Sicilian"]);
    // Three leading unknown plies end the walk before anything is known.
    expect(computeBook([null, null, null, "Sicilian"], 4).lastBookPly).toBe(0);
});

test("a name holds from the ply it is reached until the next one", () => {
    const book = computeBook([null, "A", null, "B"], 4);
    expect(book.lastBookPly).toBe(4);
    expect(book.openingAt).toEqual([null, null, "A", "A", "B"]);
    expect(book.opening).toBe("B");
});

test("book never goes past BOOK.maxPly, plyCount or the names given", () => {
    const names = new Array(60).fill("Theory") as string[];
    const book = computeBook(names, 60);
    expect(book.lastBookPly).toBe(BOOK.maxPly);
    expect(book.openingAt).toHaveLength(61);
    expect(book.openingAt[BOOK.maxPly + 1]).toBe(null);
    expect(computeBook(["A", "B", "C"], 2).lastBookPly).toBe(2);
    expect(computeBook(["A"], 5).lastBookPly).toBe(1);
    expect(computeBook(["A"], 5).openingAt).toHaveLength(6);
});

test("empty game", () => {
    expect(computeBook([], 0)).toEqual({ lastBookPly: 0, openingAt: [null], opening: null });
});
