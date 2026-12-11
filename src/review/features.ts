import type { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { makeSan } from "chessops/san";
import type { NormalMove, Role, Square } from "chessops/types";
import {
    kingCastlesTo,
    makeSquare,
    opposite,
    parseSquare,
    parseUci,
    squareFile,
    squareRank,
} from "chessops/util";
import { isCastling, legalMoves, parsePosition } from "./game";
import {
    type CaptureInfo,
    countMaterial,
    detectSacrifice,
    legalCaptures,
    type MaterialCount,
    passTurn,
    type SacrificeInfo,
    see,
} from "./material";
import type { Color, ReviewGame, Terminal } from "./types";

type MaterialRole = Exclude<Role, "king">;

const MAX_LISTED = 6;

const PIECE_ORDER: readonly Role[] = ["king", "queen", "rook", "bishop", "knight"];
const MATERIAL_ORDER: readonly MaterialRole[] = ["queen", "rook", "bishop", "knight", "pawn"];
const LETTER: Record<Role, string> = {
    king: "K",
    queen: "Q",
    rook: "R",
    bishop: "B",
    knight: "N",
    pawn: "",
};
const NUMBER_WORDS = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
];

export function sideName(color: Color): string {
    return color === "white" ? "White" : "Black";
}

export function countWord(n: number): string {
    return n < NUMBER_WORDS.length ? NUMBER_WORDS[n] : String(n);
}

/** "a rook", "two pawns" */
function countedPiece(role: MaterialRole, n: number): string {
    return n === 1 ? `a ${role}` : `${countWord(n)} ${role}s`;
}

/** "an extra rook", "two extra pawns" */
function extraPiece(role: MaterialRole, n: number): string {
    return n === 1 ? `an extra ${role}` : `${countWord(n)} extra ${role}s`;
}

/** "a, b and c" */
export function joinAnd(items: string[]): string {
    if (items.length <= 1) return items.join("");
    return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Board order used in every list: by file, then by rank (a1, a2, ..., b1, ...). */
export function byFileThenRank(a: Square, b: Square): number {
    return squareFile(a) - squareFile(b) || squareRank(a) - squareRank(b);
}

function sortedSquares(squares: Iterable<Square>): Square[] {
    return [...squares].sort(byFileThenRank);
}

/** "Nf3" for a piece, "e4" for a pawn. */
export function pieceAt(role: Role, square: Square): string {
    return `${LETTER[role]}${makeSquare(square)}`;
}

export interface PieceLists {
    white: string;
    black: string;
}

/**
 * "Kg1, Qd1, Ra1, Rf1, Bc1, Bd3, Nc3, Nf3; pawns a2 b2 d4 e3 f2 g2 h2": pieces in K, Q, R, B, N
 * order, each kind's squares by file then rank, "no pawns" when none.
 */
export function describePieces(pos: Chess): PieceLists {
    const side = (color: Color): string => {
        const pieces = PIECE_ORDER.flatMap((role) =>
            sortedSquares(pos.board.pieces(color, role)).map((sq) => pieceAt(role, sq)),
        );
        const pawns = sortedSquares(pos.board.pieces(color, "pawn")).map((sq) => makeSquare(sq));
        const pawnText = pawns.length > 0 ? `pawns ${pawns.join(" ")}` : "no pawns";
        return `${pieces.join(", ")}; ${pawnText}`;
    };
    return { white: side("white"), black: side("black") };
}

/** Pieces `color` has more of than the other side, most valuable first. */
function surplus(material: MaterialCount, color: Color): [MaterialRole, number][] {
    const other = opposite(color);
    return MATERIAL_ORDER.flatMap((role): [MaterialRole, number][] => {
        const n = material.pieces[color][role] - material.pieces[other][role];
        return n > 0 ? [[role, n]] : [];
    });
}

/** "White has a rook for a bishop and two pawns" / "White has an extra pawn"; null when the piece counts are identical. */
function imbalance(material: MaterialCount, first: Color): string | null {
    const mine = surplus(material, first);
    const theirs = surplus(material, opposite(first));
    if (mine.length === 0 && theirs.length === 0) return null;
    if (theirs.length === 0) {
        return `${sideName(first)} has ${joinAnd(mine.map(([r, n]) => extraPiece(r, n)))}`;
    }
    if (mine.length === 0) {
        const other = opposite(first);
        return `${sideName(other)} has ${joinAnd(theirs.map(([r, n]) => extraPiece(r, n)))}`;
    }
    const give = joinAnd(mine.map(([r, n]) => countedPiece(r, n)));
    const take = joinAnd(theirs.map(([r, n]) => countedPiece(r, n)));
    return `${sideName(first)} has ${give} for ${take}`;
}

/**
 * "Material is level (31 v 31)." / "White is ahead by 2 (White: 33, Black: 31): White has a rook
 * for a bishop." / "Material is level (31 v 31), but White has a rook for a bishop and two pawns."
 * The imbalance clause is added whenever the piece counts differ; the side that is ahead (White
 * when level) is named first.
 */
export function describeMaterial(material: MaterialCount): string {
    if (material.diff === 0) {
        const head = `Material is level (${material.white} v ${material.black})`;
        const clause = imbalance(material, "white");
        return clause === null ? `${head}.` : `${head}, but ${clause}.`;
    }
    const leader: Color = material.diff > 0 ? "white" : "black";
    const head = `${sideName(leader)} is ahead by ${Math.abs(material.diff)} (White: ${material.white}, Black: ${material.black})`;
    const clause = imbalance(material, leader);
    return clause === null ? `${head}.` : `${head}: ${clause}.`;
}

/** Short form for line summaries: "equal" | "White +2" | "Black +3" (totals only). */
export function describeBalance(material: MaterialCount): string {
    return balanceText(material.diff);
}

/** `describeBalance` from a White-minus-Black difference. */
export function balanceText(diff: number): string {
    if (diff === 0) return "equal";
    return diff > 0 ? `White +${diff}` : `Black +${-diff}`;
}

/**
 * "checkmate" | "stalemate (draw)" | "draw by threefold repetition" |
 * "draw by the fifty-move rule" | "draw, neither side has enough material to mate".
 */
export function describeTerminal(terminal: Terminal): string {
    switch (terminal) {
        case "checkmate":
            return "checkmate";
        case "stalemate":
            return "stalemate (draw)";
        case "repetition":
            return "draw by threefold repetition";
        case "fifty_moves":
            return "draw by the fifty-move rule";
        case "insufficient_material":
            return "draw, neither side has enough material to mate";
    }
}

/** "+1" | "-2" | "even" */
export function formatSee(value: number): string {
    if (value === 0) return "even";
    return value > 0 ? `+${value}` : `${value}`;
}

/** "Nxe5 (knight takes pawn; exchange on e5: +1)" */
export function describeCapture(capture: CaptureInfo): string {
    const square = makeSquare(capture.move.to);
    return `${capture.san} (${capture.attacker} takes ${capture.victim}; exchange on ${square}: ${formatSee(capture.see)})`;
}

export interface PositionFacts {
    fen: string;
    turn: Color;
    moveNumber: number;
    inCheck: boolean;
    legalMoves: number;
    pieces: PieceLists;
    material: MaterialCount;
    materialText: string;
    /** Legal captures of the side to move, best SEE first, at most 6. */
    captures: CaptureInfo[];
    /** How many legal captures there are in total (so that a cut list can say "and N more"). */
    captureCount: number;
    /** Checking moves of the side to move (SAN), at most 6: mates first, then by SEE. */
    checks: string[];
    checkCount: number;
    /**
     * Pieces of the side to move that the opponent could win if it were the opponent's turn: the
     * opponent's legal captures with SEE > 0 in `passTurn(pos)`, the best one per victim square,
     * best first, at most 6. Empty when the side to move is in check. Only legal captures count,
     * in the first capture and in the exchange after it, so a pinned piece wins nothing.
     */
    enPrise: CaptureInfo[];
    /** Short true statements about pawn structure and piece placement. */
    structure: string[];
}

function checkingMoves(pos: Chess): string[] {
    const checks: { san: string; mate: boolean; see: number }[] = [];
    for (const move of legalMoves(pos)) {
        const san = makeSan(pos, move);
        if (san.endsWith("+") || san.endsWith("#")) {
            checks.push({ san, mate: san.endsWith("#"), see: see(pos, move) });
        }
    }
    return checks
        .sort((a, b) => Number(b.mate) - Number(a.mate) || b.see - a.see)
        .map((c) => c.san);
}

function enPriseOf(pos: Chess): CaptureInfo[] {
    const passed = passTurn(pos);
    if (passed === null) return [];
    const seen = new Set<Square>();
    const result: CaptureInfo[] = [];
    for (const capture of legalCaptures(passed)) {
        if (capture.see <= 0 || seen.has(capture.move.to)) continue;
        seen.add(capture.move.to);
        result.push(capture);
    }
    return result.slice(0, MAX_LISTED);
}

function fileLetter(file: number): string {
    return "abcdefgh"[file];
}

/** True when `color`'s pawn on `square` has no enemy pawn ahead of it on its own or an adjacent file. */
function isPassed(pos: Chess, color: Color, square: Square): boolean {
    const file = squareFile(square);
    const rank = squareRank(square);
    for (const enemy of pos.board.pieces(opposite(color), "pawn")) {
        if (Math.abs(squareFile(enemy) - file) > 1) continue;
        const ahead = color === "white" ? squareRank(enemy) > rank : squareRank(enemy) < rank;
        if (ahead) return false;
    }
    return true;
}

function pawnStructure(pos: Chess, color: Color): string[] {
    const name = sideName(color);
    const pawns = sortedSquares(pos.board.pieces(color, "pawn"));
    const perFile = new Array<number>(8).fill(0);
    for (const sq of pawns) perFile[squareFile(sq)]++;
    const out: string[] = [];

    const passed = pawns.filter((sq) => isPassed(pos, color, sq));
    if (passed.length > 0) {
        out.push(`${name} passed pawns: ${passed.map((sq) => makeSquare(sq)).join(", ")}`);
    }
    const doubled = perFile.flatMap((n, file) => (n >= 2 ? [fileLetter(file)] : []));
    if (doubled.length === 1) {
        out.push(`${name} doubled pawns on the ${doubled[0]}-file`);
    } else if (doubled.length > 1) {
        out.push(`${name} doubled pawns on the ${joinAnd(doubled.map((f) => `${f}-`))}files`);
    }
    const isolated = pawns.filter((sq) => {
        const file = squareFile(sq);
        return (file === 0 || perFile[file - 1] === 0) && (file === 7 || perFile[file + 1] === 0);
    });
    if (isolated.length > 0) {
        out.push(`${name} isolated pawns: ${isolated.map((sq) => makeSquare(sq)).join(", ")}`);
    }
    return out;
}

/** Bishops on both square colours: two bishops on the same colour are not the bishop pair. */
function hasBishopPair(pos: Chess, color: Color): boolean {
    let light = false;
    let dark = false;
    for (const sq of pos.board.pieces(color, "bishop")) {
        if ((squareFile(sq) + squareRank(sq)) % 2 === 0) dark = true;
        else light = true;
    }
    return light && dark;
}

function kingText(pos: Chess, color: Color): string | null {
    const king = pos.board.kingOf(color);
    if (king === undefined) return null;
    const rights = pos.castles.rook[color];
    const kingside = rights.h !== undefined;
    const queenside = rights.a !== undefined;
    let note: string;
    if (kingside && queenside) note = "may still castle both sides";
    else if (kingside) note = "may still castle kingside";
    else if (queenside) note = "may still castle queenside";
    else note = "no castling rights left";
    return `${sideName(color)} king on ${makeSquare(king)} (${note})`;
}

/** A minor piece's starting square, used for the "Undeveloped minor pieces" statement. */
export interface MinorHome {
    color: Color;
    role: "bishop" | "knight";
    square: Square;
}

function home(color: Color, role: MinorHome["role"], name: string): MinorHome {
    return { color, role, square: parseSquare(name) as Square };
}

/** The starting squares of the standard chess array. */
export const STANDARD_MINOR_HOMES: readonly MinorHome[] = [
    home("white", "bishop", "c1"),
    home("white", "bishop", "f1"),
    home("white", "knight", "b1"),
    home("white", "knight", "g1"),
    home("black", "bishop", "c8"),
    home("black", "bishop", "f8"),
    home("black", "knight", "b8"),
    home("black", "knight", "g8"),
];

/**
 * Minor pieces of the root position that are still on their starting squares before `ply`, or
 * null when the starting squares are unknown. They are only known when the game starts from a
 * full starting array (standard or Chess960); a game set up from a later position has no
 * reliable starting squares. A square that any earlier move left or reached is dropped, so a
 * piece that went away and came back, or another piece standing there, is never "undeveloped".
 */
export function gameMinorHomes(game: ReviewGame, ply: number): MinorHome[] | null {
    const root = parsePosition(game.rootFen);
    if (!isStartingArray(root)) return null;
    const touched = new Set<Square>();
    for (const p of game.plies) {
        if (p.ply >= ply) break;
        const move = parseUci(p.uci) as NormalMove;
        touched.add(move.from);
        touched.add(move.to);
    }
    const homes: MinorHome[] = [];
    for (const color of ["white", "black"] as const) {
        const rank = color === "white" ? 0 : 7;
        for (let file = 0; file < 8; file++) {
            const square = rank * 8 + file;
            const piece = root.board.get(square);
            if (piece === undefined || touched.has(square)) continue;
            if (piece.role === "bishop" || piece.role === "knight") {
                homes.push({ color, role: piece.role, square });
            }
        }
    }
    // Same order as STANDARD_MINOR_HOMES: bishops before knights, then by file.
    return homes.sort(
        (a, b) => Number(a.role === "knight") - Number(b.role === "knight") || a.square - b.square,
    );
}

/** Every back-rank square holds a piece, every pawn is on its second rank, mirrored by colour. */
function isStartingArray(pos: Chess): boolean {
    for (let file = 0; file < 8; file++) {
        const white = pos.board.get(file);
        const black = pos.board.get(56 + file);
        const whitePawn = pos.board.get(8 + file);
        const blackPawn = pos.board.get(48 + file);
        if (white === undefined || black === undefined) return false;
        if (white.color !== "white" || black.color !== "black") return false;
        if (white.role === "pawn" || white.role !== black.role) return false;
        if (whitePawn?.role !== "pawn" || whitePawn.color !== "white") return false;
        if (blackPawn?.role !== "pawn" || blackPawn.color !== "black") return false;
    }
    return pos.board.occupied.size() === 32;
}

function undeveloped(pos: Chess, color: Color, homes: readonly MinorHome[]): string[] {
    return homes
        .filter((h) => h.color === color)
        .flatMap((h) => {
            const piece = pos.board.get(h.square);
            return piece !== undefined && piece.role === h.role && piece.color === color
                ? [`${LETTER[h.role]}${makeSquare(h.square)}`]
                : [];
        });
}

function structureOf(pos: Chess, homes: readonly MinorHome[] | null): string[] {
    const out: string[] = [...pawnStructure(pos, "white"), ...pawnStructure(pos, "black")];
    for (const color of ["white", "black"] as const) {
        if (hasBishopPair(pos, color) && !hasBishopPair(pos, opposite(color))) {
            out.push(`${sideName(color)} has the bishop pair`);
        }
    }
    const open: string[] = [];
    for (let file = 0; file < 8; file++) {
        const anyPawn = [...pos.board.pawn].some((sq) => squareFile(sq) === file);
        if (!anyPawn) open.push(fileLetter(file));
    }
    if (open.length > 0) out.push(`Open files: ${open.join(", ")}`);
    for (const color of ["white", "black"] as const) {
        const text = kingText(pos, color);
        if (text !== null) out.push(text);
    }
    if (homes !== null && pos.fullmoves <= 15) {
        const white = undeveloped(pos, "white", homes);
        const black = undeveloped(pos, "black", homes);
        if (white.length > 0 || black.length > 0) {
            const list = (items: string[]) => (items.length > 0 ? items.join(", ") : "none");
            out.push(`Undeveloped minor pieces: White ${list(white)}; Black ${list(black)}`);
        }
    }
    return out;
}

/**
 * `homes` are the minor pieces' starting squares for the undeveloped-pieces statement: the
 * standard ones by default; pass `gameMinorHomes` for a game (Chess960 or a set-up position),
 * or null to leave the statement out.
 */
export function positionFacts(
    pos: Chess,
    homes: readonly MinorHome[] | null = STANDARD_MINOR_HOMES,
): PositionFacts {
    const material = countMaterial(pos);
    const captures = legalCaptures(pos);
    const checks = checkingMoves(pos);
    return {
        fen: makeFen(pos.toSetup()),
        turn: pos.turn,
        moveNumber: pos.fullmoves,
        inCheck: pos.isCheck(),
        legalMoves: legalMoves(pos).length,
        pieces: describePieces(pos),
        material,
        materialText: describeMaterial(material),
        captures: captures.slice(0, MAX_LISTED),
        captureCount: captures.length,
        checks: checks.slice(0, MAX_LISTED),
        checkCount: checks.length,
        enPrise: enPriseOf(pos),
        structure: structureOf(pos, homes),
    };
}

export interface MoveFacts {
    san: string;
    piece: Role;
    from: string;
    /** For castling: the king's destination (g1/c1/g8/c8). */
    to: string;
    captured: Role | null;
    promotion: Role | null;
    castle: "kingside" | "queenside" | null;
    enPassant: boolean;
    check: boolean;
    mate: boolean;
    /** SEE of the move (negative: the opponent wins material on that square). */
    see: number;
    sacrifice: SacrificeInfo | null;
    /** One line of plain English: "knight from f3 to e5, capturing a pawn, with check". */
    text: string;
}

/** En passant: a pawn moving diagonally onto the empty en-passant square. */
function isEnPassantMove(pos: Chess, move: NormalMove): boolean {
    return (
        pos.board.pawn.has(move.from) &&
        move.to === pos.epSquare &&
        squareFile(move.from) !== squareFile(move.to) &&
        !pos.board.occupied.has(move.to)
    );
}

/** Square of the piece a legal capture in `pos` removes. */
export function capturedSquare(pos: Chess, move: NormalMove): Square {
    if (!isEnPassantMove(pos, move)) return move.to;
    return pos.turn === "white" ? move.to - 8 : move.to + 8;
}

/** `move` must be legal in `before`, in chessops form (castling written king-takes-rook). */
export function moveFacts(before: Chess, move: NormalMove): MoveFacts {
    const piece = before.board.getRole(move.from);
    if (piece === undefined) {
        throw new RangeError(`No piece on ${makeSquare(move.from)}`);
    }
    const castling = isCastling(before, move);
    const castle = castling ? (move.to > move.from ? "kingside" : "queenside") : null;
    const to = castling ? kingCastlesTo(before.turn, castle === "kingside" ? "h" : "a") : move.to;
    const enPassant = isEnPassantMove(before, move);
    const target = before.board.get(move.to);
    const captured: Role | null = castling
        ? null
        : enPassant
          ? "pawn"
          : target !== undefined && target.color !== before.turn
            ? target.role
            : null;
    const promotion = move.promotion ?? null;
    const san = makeSan(before, move);
    const after = before.clone();
    after.play(move);
    const mate = after.isCheckmate();
    const check = after.isCheck();

    const parts: string[] = [];
    if (castle !== null) {
        parts.push(`castles ${castle}`);
    } else {
        parts.push(`${piece} from ${makeSquare(move.from)} to ${makeSquare(to)}`);
        if (captured !== null) {
            parts.push(`capturing a ${captured}${enPassant ? " en passant" : ""}`);
        }
        if (promotion !== null) parts.push(`promoting to a ${promotion}`);
    }
    if (mate) parts.push("giving checkmate");
    else if (check) parts.push("with check");

    return {
        san,
        piece,
        from: makeSquare(move.from),
        to: makeSquare(to),
        captured,
        promotion,
        castle,
        enPassant,
        check,
        mate,
        see: see(before, move),
        sacrifice: detectSacrifice(before, move),
        text: parts.join(", "),
    };
}

/** "it leaves the knight on b5 to be taken (cxb5)" for a sacrifice of `move` (legal in `before`). */
export function describeSacrifice(
    before: Chess,
    move: NormalMove,
    sacrifice: SacrificeInfo,
): string {
    const after = before.clone();
    after.play(move);
    const square = capturedSquare(after, sacrifice.capture.move);
    return `it leaves the ${sacrifice.capture.victim} on ${makeSquare(square)} to be taken (${sacrifice.capture.san})`;
}
