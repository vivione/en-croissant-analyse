import type { MoveClass, ReviewResult } from "@/review/types";
import { commentPlies } from "../compare/results";
import { generator, hashSeed } from "../compare/sheet";

// Which moves of which game are written, in which language, and which games are held out. Every
// choice is a pure function of the config's seed and the engine results, so a run that is started
// again asks for exactly the same comments.

export type Group = "key" | "slip" | "special" | "book" | "routine";

const GROUP_OF: Partial<Record<MoveClass, Group>> = {
    blunder: "key",
    mistake: "key",
    miss: "key",
    inaccuracy: "slip",
    brilliant: "special",
    great: "special",
    book: "book",
    best: "routine",
    excellent: "routine",
    good: "routine",
};

/**
 * The order places are handed out in, again and again: the hard cases come back most often, and
 * every grade gets a place once there are eight.
 */
export const PLACE_CYCLE: readonly Group[] = [
    "key",
    "routine",
    "slip",
    "key",
    "book",
    "routine",
    "key",
    "special",
];

/** Who gets the places a group cannot fill, first to last. */
export const SPARE_ORDER: readonly Group[] = ["key", "slip", "routine", "special", "book"];

export function groupOf(grade: MoveClass | null | undefined): Group | null {
    return grade === null || grade === undefined ? null : (GROUP_OF[grade] ?? null);
}

/** A seeded Fisher-Yates shuffle (the generator of the comparison's blind sheet). */
export function shuffled<T>(items: readonly T[], seedText: string): T[] {
    const order = [...items];
    const random = generator(hashSeed(seedText));
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
}

function emptyCounts(): Record<Group, number> {
    return { key: 0, slip: 0, special: 0, book: 0, routine: 0 };
}

/**
 * Places per group: `movesPerGame` places by going through PLACE_CYCLE, then the places a group
 * cannot fill (it has fewer moves) given to the first groups of SPARE_ORDER that still have moves.
 */
export function placeCounts(
    movesPerGame: number,
    available: Record<Group, number>,
): Record<Group, number> {
    const wanted = emptyCounts();
    for (let i = 0; i < movesPerGame; i++) wanted[PLACE_CYCLE[i % PLACE_CYCLE.length]]++;
    const places = emptyCounts();
    let spare = 0;
    for (const group of SPARE_ORDER) {
        places[group] = Math.min(wanted[group], available[group]);
        spare += wanted[group] - places[group];
    }
    for (const group of SPARE_ORDER) {
        const extra = Math.min(spare, available[group] - places[group]);
        places[group] += extra;
        spare -= extra;
    }
    return places;
}

/** One ply per segment of near-equal size, so that opening, middlegame and endgame all appear. */
function spread(plies: readonly number[], count: number, seedText: string): number[] {
    const sorted = [...plies].sort((a, b) => a - b);
    const random = generator(hashSeed(seedText));
    const picked: number[] = [];
    for (let i = 0; i < count; i++) {
        const start = Math.floor((i * sorted.length) / count);
        const end = Math.floor(((i + 1) * sorted.length) / count);
        picked.push(sorted[start + Math.floor(random() * (end - start))]);
    }
    return picked;
}

/**
 * The plies of one game to comment, sorted. Plies 1 and 2 count as book moves only when the game
 * has no other: the first moves repeat from game to game.
 */
export function choosePlies(engine: ReviewResult, movesPerGame: number, seed: string): number[] {
    const plies = commentPlies(engine);
    if (plies.length <= movesPerGame) return plies;
    const groups: Record<Group, number[]> = {
        key: [],
        slip: [],
        special: [],
        book: [],
        routine: [],
    };
    for (const ply of plies) {
        const group = groupOf(engine.moves[ply]?.classification);
        if (group !== null) groups[group].push(ply);
    }
    const laterBook = groups.book.filter((ply) => ply > 2);
    if (laterBook.length > 0) groups.book = laterBook;

    const available = emptyCounts();
    for (const group of SPARE_ORDER) available[group] = groups[group].length;
    const places = placeCounts(movesPerGame, available);
    const seedOf = (group: Group) => `${seed}:${engine.game.key}:${group}`;
    const chosen: number[] = [];
    for (const group of SPARE_ORDER) {
        if (places[group] === 0) continue;
        chosen.push(
            ...(group === "routine"
                ? spread(groups.routine, places.routine, seedOf(group))
                : shuffled(groups[group], seedOf(group)).slice(0, places[group])),
        );
    }
    return chosen.sort((a, b) => a - b);
}

/**
 * Counts per language by largest-remainder apportionment of the weights; ties go to the language
 * listed first.
 */
export function languageCounts(
    total: number,
    languages: Record<string, number>,
): Record<string, number> {
    const names = Object.keys(languages);
    const weight = names.reduce((sum, name) => sum + languages[name], 0);
    const counts: Record<string, number> = {};
    const remainders: { name: string; rest: number; index: number }[] = [];
    let given = 0;
    names.forEach((name, index) => {
        const quota = (total * languages[name]) / weight;
        counts[name] = Math.floor(quota);
        given += counts[name];
        remainders.push({ name, rest: quota - counts[name], index });
    });
    remainders.sort((a, b) => b.rest - a.rest || a.index - b.index);
    for (let i = 0; i < total - given; i++) counts[remainders[i].name]++;
    return counts;
}

/** Game name -> language: the sorted names shuffled with the seed, then cut by the counts. */
export function assignLanguages(
    names: readonly string[],
    languages: Record<string, number>,
    seed: string,
): Record<string, string> {
    const order = shuffled([...names].sort(), `${seed}:languages`);
    const counts = languageCounts(order.length, languages);
    const assigned: Record<string, string> = {};
    let at = 0;
    for (const language of Object.keys(languages)) {
        for (const name of order.slice(at, at + counts[language])) assigned[name] = language;
        at += counts[language];
    }
    return assigned;
}

/** The held-out games: per language, the first `round(share * count)` of a seeded shuffle. */
export function heldOutGames(
    assigned: Record<string, string>,
    share: number,
    seed: string,
): Set<string> {
    const byLanguage = new Map<string, string[]>();
    for (const [name, language] of Object.entries(assigned)) {
        byLanguage.set(language, [...(byLanguage.get(language) ?? []), name]);
    }
    const held = new Set<string>();
    for (const [language, names] of byLanguage) {
        const order = shuffled([...names].sort(), `${seed}:heldout:${language}`);
        for (const name of order.slice(0, Math.round(share * order.length))) held.add(name);
    }
    return held;
}

export interface GameChoice {
    language: string;
    plies: number[];
    heldOut: boolean;
}

/** What `selection.json` holds. */
export interface Selection {
    seed: string;
    movesPerGame: number;
    games: Record<string, GameChoice>;
    /** Games left out because an earlier one (by name) has the same moves: name -> name kept. */
    duplicates: Record<string, string>;
}

export interface SelectionInput {
    seed: string;
    movesPerGame: number;
    languages: Record<string, number>;
    heldOutShare: number;
}

/**
 * The games with their copies left out: two files with the same moves would share their record
 * ids, and one copy could land in train.jsonl and the other in heldout.jsonl. The first by name
 * is kept.
 */
export function uniqueGames<T extends { name: string; engine: ReviewResult }>(
    games: readonly T[],
): { games: T[]; duplicates: Record<string, string> } {
    const byName = [...games].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const keptByKey = new Map<string, string>();
    const duplicates: Record<string, string> = {};
    for (const game of byName) {
        const kept = keptByKey.get(game.engine.game.key);
        if (kept === undefined) keptByKey.set(game.engine.game.key, game.name);
        else duplicates[game.name] = kept;
    }
    return { games: games.filter((game) => duplicates[game.name] === undefined), duplicates };
}

export function buildSelection(
    all: readonly { name: string; engine: ReviewResult }[],
    input: SelectionInput,
): Selection {
    const { games, duplicates } = uniqueGames(all);
    const assigned = assignLanguages(
        games.map((game) => game.name),
        input.languages,
        input.seed,
    );
    const held = heldOutGames(assigned, input.heldOutShare, input.seed);
    const choices: Record<string, GameChoice> = {};
    for (const game of games) {
        choices[game.name] = {
            language: assigned[game.name],
            plies: choosePlies(game.engine, input.movesPerGame, input.seed),
            heldOut: held.has(game.name),
        };
    }
    return { seed: input.seed, movesPerGame: input.movesPerGame, games: choices, duplicates };
}
