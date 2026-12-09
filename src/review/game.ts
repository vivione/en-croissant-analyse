import { Chess, normalizeMove } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove, Role } from "chessops/types";
import { kingCastlesTo, makeUci, opposite, parseUci, squareRank } from "chessops/util";
import { ReviewGameError } from "./errors";
import { terminalWinWhite, winChance } from "./score";
import type {
    Color,
    EngineLine,
    GameInfo,
    PositionAnalysis,
    ReviewGame,
    ReviewLine,
    ReviewPly,
    Terminal,
} from "./types";

const PROMOTION_ROLES: readonly Role[] = ["queen", "rook", "bishop", "knight"];

/** chessops position for a FEN (standard chess or Chess960). Throws ReviewGameError. */
export function parsePosition(fen: string): Chess {
    const setup = parseFen(fen);
    if (setup.isErr) {
        throw new ReviewGameError(`Invalid FEN "${fen}": ${setup.error.message}`);
    }
    const pos = Chess.fromSetup(setup.value);
    if (pos.isErr) {
        throw new ReviewGameError(`Illegal position "${fen}": ${pos.error.message}`);
    }
    return pos.value;
}

/** A move in the input list: SAN first, then UCI in either castling notation. */
function parseInputMove(pos: Chess, text: string): NormalMove | null {
    const san = parseSan(pos, text);
    if (san && "from" in san) {
        return normalizeMove(pos, san) as NormalMove;
    }
    const uci = normalizeUci(pos, text);
    return uci === null ? null : (parseUci(uci) as NormalMove);
}

/**
 * Replays `moves` (each one SAN or UCI; SAN is tried first) from `rootFen` and builds the game.
 * Throws ReviewGameError naming the ply when a move is illegal. `rootFen` is kept verbatim.
 */
export function buildReviewGame(rootFen: string, moves: string[], info?: GameInfo): ReviewGame {
    const pos = parsePosition(rootFen);
    const plies: ReviewPly[] = [];
    let fenBefore = rootFen;
    moves.forEach((text, i) => {
        const move = parseInputMove(pos, text.trim());
        if (move === null) {
            throw new ReviewGameError(`Illegal move at ply ${i + 1}: "${text}"`);
        }
        const moveNumber = pos.fullmoves;
        const color = pos.turn;
        const san = makeSan(pos, move);
        const uci = makeUci(move);
        pos.play(move);
        const fenAfter = makeFen(pos.toSetup());
        plies.push({ ply: i + 1, moveNumber, color, san, uci, fenBefore, fenAfter });
        fenBefore = fenAfter;
    });
    return {
        key: gameKey(
            rootFen,
            plies.map((p) => p.san),
        ),
        rootFen,
        plies,
        info: { ...info },
    };
}

function hashFnv1a(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

function hashDjb2(text: string): number {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) {
        hash = (Math.imul(hash, 33) + text.charCodeAt(i)) | 0;
    }
    return hash >>> 0;
}

function hex32(value: number): string {
    return value.toString(16).padStart(8, "0");
}

/** Stable id of root position + main line: two 32-bit string hashes in hex, then "-" and the ply count. */
export function gameKey(rootFen: string, sans: string[]): string {
    const text = `${rootFen}|${sans.join(" ")}`;
    return `${hex32(hashFnv1a(text))}${hex32(hashDjb2(text))}-${sans.length}`;
}

export function getPly(game: ReviewGame, ply: number): ReviewPly {
    if (!Number.isInteger(ply) || ply < 1 || ply > game.plies.length) {
        throw new RangeError(`Ply ${ply} is outside 1..${game.plies.length}`);
    }
    return game.plies[ply - 1];
}

export function positionFen(game: ReviewGame, index: number): string {
    if (!Number.isInteger(index) || index < 0 || index > game.plies.length) {
        throw new RangeError(`Position ${index} is outside 0..${game.plies.length}`);
    }
    return index === 0 ? game.rootFen : game.plies[index - 1].fenAfter;
}

export function positionTurn(game: ReviewGame, index: number): Color {
    const fen = positionFen(game, index);
    return index === 0 ? parsePosition(fen).turn : opposite(game.plies[index - 1].color);
}

/** UCI moves (chessops form) of the first `count` plies. */
export function mainlineUci(game: ReviewGame, count: number): string[] {
    return game.plies.slice(0, Math.max(0, count)).map((p) => p.uci);
}

/** Position-only end of game: no legal move (checkmate or stalemate) or insufficient material. */
export function terminalOf(pos: Chess): Terminal | null {
    const ctx = pos.ctx();
    if (pos.isCheckmate(ctx)) return "checkmate";
    if (pos.isStalemate(ctx)) return "stalemate";
    if (pos.isInsufficientMaterial()) return "insufficient_material";
    return null;
}

/** The first four FEN fields (board, turn, castling, en passant) of a normalised FEN. */
function repetitionKey(fen: string): string {
    return fen.split(" ").slice(0, 4).join(" ");
}

/**
 * End of game at position `index`: `terminalOf` of that position and, for the last position of
 * the game only, the fifty-move rule and threefold repetition.
 */
export function terminalAt(game: ReviewGame, index: number): Terminal | null {
    const pos = parsePosition(positionFen(game, index));
    const terminal = terminalOf(pos);
    if (terminal !== null || index !== game.plies.length) {
        return terminal;
    }
    if (pos.halfmoves >= 100) {
        return "fifty_moves";
    }
    const key = repetitionKey(makeFen(pos.toSetup()));
    // Ply FENs come from makeFen already; the verbatim root is re-serialised so its fields match.
    const keys = [
        repetitionKey(makeFen(parsePosition(game.rootFen).toSetup())),
        ...game.plies.map((p) => repetitionKey(p.fenAfter)),
    ];
    const occurrences = keys.filter((k) => k === key).length;
    return occurrences >= 3 ? "repetition" : null;
}

/** Every legal move: one entry per promotion piece (queen first), castling once (king-takes-rook form). */
export function legalMoves(pos: Chess): NormalMove[] {
    const moves: NormalMove[] = [];
    for (const [from, dests] of pos.allDests()) {
        const isPawn = pos.board.pawn.has(from);
        for (const to of dests) {
            const rank = squareRank(to);
            if (isPawn && (rank === 0 || rank === 7)) {
                for (const promotion of PROMOTION_ROLES) {
                    moves.push({ from, to, promotion });
                }
            } else {
                moves.push({ from, to });
            }
        }
    }
    return moves;
}

/** Castling in chessops form: a king move whose destination holds a rook of the same colour. */
export function isCastling(pos: Chess, move: NormalMove): boolean {
    const piece = pos.board.get(move.from);
    const target = pos.board.get(move.to);
    return (
        piece !== undefined &&
        piece.role === "king" &&
        target !== undefined &&
        target.role === "rook" &&
        target.color === piece.color
    );
}

/** Parses a UCI string in either castling notation; returns the chessops-normalised UCI if the move is legal in `pos`, else null. */
export function normalizeUci(pos: Chess, uci: string): string | null {
    const parsed = parseUci(uci.trim());
    if (parsed === undefined || !("from" in parsed)) {
        return null;
    }
    const move = normalizeMove(pos, parsed) as NormalMove;
    // chessops rewrites any king move onto an own piece or across two files into castling; only
    // the king-takes-rook form and the king's standard castling destination denote castling.
    if (move.to !== parsed.to) {
        const side = move.to > move.from ? "h" : "a";
        if (parsed.to !== kingCastlesTo(pos.turn, side)) {
            return null;
        }
    }
    return pos.isLegal(move) ? makeUci(move) : null;
}

/**
 * Converts a chessops-form UCI move list (from `fen`) to what a UCI engine in standard (non-960)
 * mode expects: castling as the king's two-square move (e1g1). Throws ReviewGameError on an
 * illegal move.
 */
export function toEngineUci(fen: string, moves: string[]): string[] {
    const pos = parsePosition(fen);
    return moves.map((text, i) => {
        const uci = normalizeUci(pos, text);
        if (uci === null) {
            throw new ReviewGameError(`Illegal move ${i + 1} "${text}" from ${fen}`);
        }
        const move = parseUci(uci) as NormalMove;
        let engine = uci;
        if (isCastling(pos, move)) {
            const side = move.to > move.from ? "h" : "a";
            engine = makeUci({ from: move.from, to: kingCastlesTo(pos.turn, side) });
        }
        pos.play(move);
        return engine;
    });
}

/**
 * Converts raw engine lines for the position `fen` into ReviewLine[]: each PV is replayed with
 * chessops; moves are normalised and converted to SAN (with + and #); a PV is cut at its first
 * illegal move; a line whose first move is illegal is dropped; if two lines start with the same
 * move the lower multipv wins; result sorted by multipv.
 */
export function convertLines(fen: string, lines: EngineLine[]): ReviewLine[] {
    const root = parsePosition(fen);
    const sorted = [...lines].sort((a, b) => a.multipv - b.multipv);
    const seen = new Set<string>();
    const result: ReviewLine[] = [];
    for (const line of sorted) {
        const pos = root.clone();
        const uci: string[] = [];
        const san: string[] = [];
        for (const text of line.uci) {
            const normalized = normalizeUci(pos, text);
            if (normalized === null) break;
            const move = parseUci(normalized) as NormalMove;
            san.push(makeSan(pos, move));
            uci.push(normalized);
            pos.play(move);
        }
        if (uci.length === 0 || seen.has(uci[0])) continue;
        seen.add(uci[0]);
        result.push({ multipv: line.multipv, depth: line.depth, score: line.score, uci, san });
    }
    return result;
}

/** Analysed position. `winWhite` = winChance(lines[0].score), null when there is no line. */
export function analysedPosition(
    index: number,
    fen: string,
    lines: EngineLine[],
): PositionAnalysis {
    const converted = convertLines(fen, lines);
    return {
        index,
        fen,
        terminal: null,
        lines: converted,
        winWhite: converted.length > 0 ? winChance(converted[0].score) : null,
    };
}

/** Finished position (mate or any draw kind). `winWhite` from terminalWinWhite. `lines` is empty. */
export function terminalPosition(index: number, fen: string, terminal: Terminal): PositionAnalysis {
    const turn = parsePosition(fen).turn;
    return { index, fen, terminal, lines: [], winWhite: terminalWinWhite(terminal, turn) };
}
