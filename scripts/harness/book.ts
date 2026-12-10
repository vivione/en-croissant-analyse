import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { INITIAL_FEN } from "chessops/fen";
import { parsePosition } from "@/review/game";
import type { BookLookup } from "@/review/types";

const FILES = ["a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv"];

/** Board, side to move, castling rights and en-passant square: a position without move counters. */
function positionKey(fen: string): string {
    return makeFen(parsePosition(fen).toSetup()).split(" ").slice(0, 4).join(" ");
}

/** The position after a line of the opening table ("1. e4 e5 2. Nf3"); null when a move is illegal. */
function replay(pgn: string): string | null {
    const pos = parsePosition(INITIAL_FEN);
    for (const token of pgn.split(/\s+/)) {
        if (token === "" || /^\d+\.+$/.test(token)) continue;
        const move = parseSan(pos, token.replace(/^\d+\.+/, ""));
        if (move === undefined) return null;
        pos.play(move);
    }
    return makeFen(pos.toSetup());
}

/**
 * The opening table the app ships (`src-tauri/data/{a..e}.tsv`, columns eco, name, pgn) as a
 * `BookLookup`: each line is replayed and its name stored under the position it reaches. When
 * several lines reach the same position the first one in the files wins.
 */
export function createTsvBook(dataDir: string): BookLookup {
    const names = new Map<string, string>();
    for (const file of FILES) {
        const rows = readFileSync(join(dataDir, file), "utf8").split("\n");
        for (const row of rows.slice(1)) {
            const [, name, pgn] = row.split("\t");
            if (!name || !pgn) continue;
            const fen = replay(pgn.trim());
            if (fen === null) continue;
            const key = positionKey(fen);
            if (!names.has(key)) names.set(key, name.trim());
        }
    }
    return async (fens) =>
        fens.map((fen) => {
            try {
                return names.get(positionKey(fen)) ?? null;
            } catch {
                return null;
            }
        });
}
