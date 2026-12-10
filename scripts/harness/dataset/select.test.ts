// @vitest-environment node
import { expect, test } from "vitest";
import type { MoveClass, ReviewResult } from "@/review/types";
import {
    assignLanguages,
    buildSelection,
    choosePlies,
    type Group,
    groupOf,
    heldOutGames,
    languageCounts,
    placeCounts,
    shuffled,
    uniqueGames,
} from "./select";

/** Only what the selection reads: the game key and the grades (index 0 is ply 1). */
function graded(key: string, grades: (MoveClass | null)[]): ReviewResult {
    return {
        game: { key },
        moves: [null, ...grades.map((classification) => ({ classification }))],
    } as unknown as ReviewResult;
}

function plenty(n: number): Record<Group, number> {
    return { key: n, slip: n, special: n, book: n, routine: n };
}

/** A long game: two book moves at the start, book again later, every kind of grade. */
function longGame(key = "game-1"): ReviewResult {
    const grades: (MoveClass | null)[] = ["book", "book", "book", "book"];
    for (let i = 0; i < 60; i++) {
        const cycle: MoveClass[] = ["best", "good", "excellent", "forced", "best"];
        grades.push(cycle[i % cycle.length]);
    }
    grades[10] = "blunder";
    grades[20] = "mistake";
    grades[30] = "miss";
    grades[35] = "blunder";
    grades[40] = "inaccuracy";
    grades[41] = "inaccuracy";
    grades[50] = "brilliant";
    grades[55] = "great";
    grades[60] = null;
    return graded(key, grades);
}

function groupsOf(engine: ReviewResult, plies: number[]): Record<Group, number> {
    const counts: Record<Group, number> = { key: 0, slip: 0, special: 0, book: 0, routine: 0 };
    for (const ply of plies) {
        const group = groupOf(engine.moves[ply]?.classification);
        if (group !== null) counts[group]++;
    }
    return counts;
}

test("grades fall into their groups; forced and ungraded moves into none", () => {
    expect(groupOf("blunder")).toBe("key");
    expect(groupOf("miss")).toBe("key");
    expect(groupOf("inaccuracy")).toBe("slip");
    expect(groupOf("great")).toBe("special");
    expect(groupOf("book")).toBe("book");
    expect(groupOf("excellent")).toBe("routine");
    expect(groupOf("forced")).toBe(null);
    expect(groupOf(null)).toBe(null);
});

test("places go round the cycle", () => {
    expect(placeCounts(8, plenty(20))).toEqual({
        key: 3,
        routine: 2,
        slip: 1,
        book: 1,
        special: 1,
    });
    expect(placeCounts(1, plenty(20))).toEqual({
        key: 1,
        routine: 0,
        slip: 0,
        book: 0,
        special: 0,
    });
    expect(placeCounts(4, plenty(20))).toEqual({
        key: 2,
        routine: 1,
        slip: 1,
        book: 0,
        special: 0,
    });
    expect(placeCounts(12, plenty(20))).toEqual({
        key: 5,
        routine: 3,
        slip: 2,
        book: 1,
        special: 1,
    });
});

test("spare places go to the groups that still have moves, in the spare order", () => {
    // key can fill 1 of 3 and special none of 1: three spare places.
    const places = placeCounts(8, { key: 1, slip: 2, special: 0, book: 5, routine: 30 });
    // slip takes one more (all it has), routine the other two.
    expect(places).toEqual({ key: 1, slip: 2, special: 0, book: 1, routine: 4 });
    expect(Object.values(places).reduce((a, b) => a + b, 0)).toBe(8);
    // Not enough moves anywhere: every move is taken.
    expect(placeCounts(8, { key: 1, slip: 0, special: 1, book: 1, routine: 2 })).toEqual({
        key: 1,
        slip: 0,
        special: 1,
        book: 1,
        routine: 2,
    });
});

test("the same seed gives the same choice; another seed changes it", () => {
    const engine = longGame();
    const first = choosePlies(engine, 8, "1");
    expect(choosePlies(engine, 8, "1")).toEqual(first);
    expect(first).toHaveLength(8);
    expect([...first].sort((a, b) => a - b)).toEqual(first);
    const others = ["2", "3", "4", "5"].map((seed) => choosePlies(engine, 8, seed));
    expect(others.some((plies) => JSON.stringify(plies) !== JSON.stringify(first))).toBe(true);
    // The game key is part of the seed too.
    const otherGames = ["g2", "g3", "g4"].map((key) => choosePlies(longGame(key), 8, "1"));
    expect(otherGames.some((plies) => JSON.stringify(plies) !== JSON.stringify(first))).toBe(true);
});

test("eight places take three key moves, two routine, one slip, one book, one special", () => {
    const engine = longGame();
    expect(groupsOf(engine, choosePlies(engine, 8, "7"))).toEqual({
        key: 3,
        routine: 2,
        slip: 1,
        book: 1,
        special: 1,
    });
});

test("forced and ungraded plies are never chosen", () => {
    const engine = longGame();
    for (const seed of ["1", "2", "3", "4", "5", "6"]) {
        for (const ply of choosePlies(engine, 30, seed)) {
            const grade = engine.moves[ply]?.classification;
            expect(grade).not.toBe("forced");
            expect(grade).not.toBe(null);
        }
    }
});

test("plies 1 and 2 are book picks only when the game has no other book move", () => {
    const engine = longGame();
    for (const seed of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
        const plies = choosePlies(engine, 8, seed);
        expect(plies).not.toContain(1);
        expect(plies).not.toContain(2);
    }
    const early = longGame();
    early.moves[3] = { classification: "best" } as ReviewResult["moves"][number];
    early.moves[4] = { classification: "best" } as ReviewResult["moves"][number];
    const picks = ["1", "2", "3"].map((seed) => choosePlies(early, 8, seed));
    for (const plies of picks) {
        expect(plies.filter((ply) => ply <= 2)).toHaveLength(1);
    }
});

test("routine moves are spread over the game", () => {
    const grades: MoveClass[] = Array.from({ length: 90 }, () => "best");
    const engine = graded("routine-game", grades);
    for (const seed of ["1", "2", "3"]) {
        const plies = choosePlies(engine, 3, seed);
        // Three places, all routine: one in each third of the game.
        expect(plies).toHaveLength(3);
        expect(plies[0]).toBeLessThanOrEqual(30);
        expect(plies[1]).toBeGreaterThan(30);
        expect(plies[1]).toBeLessThanOrEqual(60);
        expect(plies[2]).toBeGreaterThan(60);
    }
});

test("a small game gets every commentable ply", () => {
    const engine = graded("short", ["book", "book", "forced", "blunder", "best"]);
    expect(choosePlies(engine, 8, "1")).toEqual([1, 2, 4, 5]);
    expect(choosePlies(graded("none", ["forced"]), 8, "1")).toEqual([]);
});

test("languages are counted as close to the weights as whole numbers allow", () => {
    expect(languageCounts(10, { English: 1, French: 1 })).toEqual({ English: 5, French: 5 });
    expect(languageCounts(7, { English: 1, French: 1 })).toEqual({ English: 4, French: 3 });
    expect(languageCounts(10, { English: 3, French: 1, German: 1 })).toEqual({
        English: 6,
        French: 2,
        German: 2,
    });
    // 7 * 2/3 = 4.67 and 7 * 1/3 = 2.33: the larger remainder gets the spare game.
    expect(languageCounts(7, { French: 1, English: 2 })).toEqual({ French: 2, English: 5 });
    expect(languageCounts(0, { English: 1 })).toEqual({ English: 0 });
});

test("each game gets one language, by the counts, the same way every time", () => {
    const names = Array.from({ length: 20 }, (_, i) => `game-${String(i).padStart(2, "0")}`);
    const assigned = assignLanguages(names, { English: 3, French: 1 }, "1");
    expect(Object.keys(assigned).sort()).toEqual(names);
    const english = Object.values(assigned).filter((language) => language === "English");
    expect(english).toHaveLength(15);
    // The order the names come in does not matter.
    expect(assignLanguages([...names].reverse(), { English: 3, French: 1 }, "1")).toEqual(assigned);
    expect(assignLanguages(names, { English: 3, French: 1 }, "2")).not.toEqual(assigned);
});

test("games are held out per language, whole games only", () => {
    const assigned: Record<string, string> = {};
    for (let i = 0; i < 40; i++) assigned[`en-${i}`] = "English";
    for (let i = 0; i < 10; i++) assigned[`fr-${i}`] = "French";
    const held = heldOutGames(assigned, 0.1, "1");
    expect([...held].filter((name) => name.startsWith("en-"))).toHaveLength(4);
    expect([...held].filter((name) => name.startsWith("fr-"))).toHaveLength(1);
    expect(heldOutGames(assigned, 0.1, "1")).toEqual(held);
    expect(heldOutGames(assigned, 0, "1").size).toBe(0);
});

test("the selection holds a language, plies and the split for every game", () => {
    const games = ["a", "b", "c", "d"].map((name) => ({ name, engine: longGame(name) }));
    const input = {
        seed: "1",
        movesPerGame: 8,
        languages: { English: 1, French: 1 },
        heldOutShare: 0.5,
    };
    const selection = buildSelection(games, input);
    expect(selection.seed).toBe("1");
    expect(selection.movesPerGame).toBe(8);
    const choices = Object.values(selection.games);
    expect(choices).toHaveLength(4);
    expect(choices.filter((choice) => choice.language === "English")).toHaveLength(2);
    // One held-out game per language.
    expect(choices.filter((choice) => choice.heldOut)).toHaveLength(2);
    expect(
        new Set(choices.filter((choice) => choice.heldOut).map((choice) => choice.language)).size,
    ).toBe(2);
    for (const choice of choices) expect(choice.plies).toHaveLength(8);
    expect(buildSelection(games, input)).toEqual(selection);
});

test("a game with the same moves as another is left out; the first by name is kept", () => {
    const games = [
        { name: "copy-b", engine: longGame("same") },
        { name: "other", engine: longGame("other") },
        { name: "copy-a", engine: longGame("same") },
        { name: "copy-c", engine: longGame("same") },
    ];
    expect(uniqueGames(games)).toEqual({
        games: [games[1], games[2]],
        duplicates: { "copy-b": "copy-a", "copy-c": "copy-a" },
    });
    const input = { seed: "2", movesPerGame: 4, languages: { English: 1 }, heldOutShare: 0.5 };
    const selection = buildSelection(games, input);
    // Only one copy can be written, so it is never in both train.jsonl and heldout.jsonl.
    expect(Object.keys(selection.games).sort()).toEqual(["copy-a", "other"]);
    expect(selection.duplicates).toEqual({ "copy-b": "copy-a", "copy-c": "copy-a" });
    expect(Object.values(selection.games).filter((choice) => choice.heldOut)).toHaveLength(1);
});

test("the seeded shuffle keeps every item", () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const order = shuffled(items, "x");
    expect([...order].sort((a, b) => a - b)).toEqual(items);
    expect(shuffled(items, "x")).toEqual(order);
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
});
