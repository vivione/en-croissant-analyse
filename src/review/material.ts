import {
    bishopAttacks,
    kingAttacks,
    knightAttacks,
    pawnAttacks,
    rookAttacks,
} from "chessops/attacks";
import type { Board } from "chessops/board";
import { Chess } from "chessops/chess";
import { makeSan } from "chessops/san";
import type { SquareSet } from "chessops/squareSet";
import type { Color, NormalMove, Role, Square } from "chessops/types";
import { kingCastlesTo, makeUci, opposite, squareFile, squareRank } from "chessops/util";
import { BRILLIANT, PIECE_VALUES } from "./constants";
import { isCastling, legalMoves } from "./game";

/** Least valuable first: the order in which an exchange brings in its attackers. */
const EXCHANGE_ORDER: readonly Role[] = ["pawn", "knight", "bishop", "rook", "queen", "king"];

const PROMOTION_BONUS = PIECE_VALUES.queen - PIECE_VALUES.pawn;

export function pieceValue(role: Role): number {
    return PIECE_VALUES[role];
}

export interface MaterialCount {
    /** Total in pawn units, kings excluded. */
    white: number;
    black: number;
    /** white - black */
    diff: number;
    pieces: Record<Color, Record<Exclude<Role, "king">, number>>;
}

export function countMaterial(pos: Chess): MaterialCount {
    const side = (color: Color) => ({
        pawn: pos.board.pieces(color, "pawn").size(),
        knight: pos.board.pieces(color, "knight").size(),
        bishop: pos.board.pieces(color, "bishop").size(),
        rook: pos.board.pieces(color, "rook").size(),
        queen: pos.board.pieces(color, "queen").size(),
    });
    const total = (counts: ReturnType<typeof side>) =>
        counts.pawn * PIECE_VALUES.pawn +
        counts.knight * PIECE_VALUES.knight +
        counts.bishop * PIECE_VALUES.bishop +
        counts.rook * PIECE_VALUES.rook +
        counts.queen * PIECE_VALUES.queen;
    const pieces = { white: side("white"), black: side("black") };
    const white = total(pieces.white);
    const black = total(pieces.black);
    return { white, black, diff: white - black, pieces };
}

/** Every piece of `color` that attacks `square` given `occupied` (pieces off `occupied` are gone). */
function attackersOf(board: Board, square: Square, color: Color, occupied: SquareSet): SquareSet {
    return board[color].intersect(occupied).intersect(
        rookAttacks(square, occupied)
            .intersect(board.rooksAndQueens())
            .union(bishopAttacks(square, occupied).intersect(board.bishopsAndQueens()))
            .union(knightAttacks(square).intersect(board.knight))
            .union(kingAttacks(square).intersect(board.king))
            .union(pawnAttacks(opposite(color), square).intersect(board.pawn)),
    );
}

/** True when a pawn of `color` arriving on `square` promotes. */
function promotes(color: Color, square: Square): boolean {
    return squareRank(square) === (color === "white" ? 7 : 0);
}

interface Capturer {
    square: Square;
    role: Role;
}

/**
 * The least valuable piece of `color` that can legally capture on `target` under `occupied`. A
 * capture that would leave the capturer's own king attacked does not count: a piece pinned to its
 * king, a king taking a defended piece, or any capture that does not answer a check which an
 * earlier capture of the exchange gave or uncovered.
 */
function leastValuableAttacker(
    board: Board,
    target: Square,
    color: Color,
    occupied: SquareSet,
): Capturer | null {
    const attackers = attackersOf(board, target, color, occupied);
    const opponent = opposite(color);
    const king = board.kingOf(color);
    for (const role of EXCHANGE_ORDER) {
        for (const square of attackers.intersect(board[role])) {
            const kingSquare = role === "king" ? target : king;
            if (kingSquare !== undefined) {
                // After the capture the capturer stands on `target` and whatever stood there is
                // gone, so that square blocks lines but never gives check.
                const after = occupied.without(square).with(target);
                const checkers = attackersOf(board, kingSquare, opponent, after).without(target);
                if (checkers.nonEmpty()) continue;
            }
            return { square, role };
        }
    }
    return null;
}

/**
 * The swap sequence on `target` after a first capture (or move) that produced `firstGain` and
 * left a piece worth `standing` on the square; `side` captures next. Returns the folded result.
 */
function swap(
    board: Board,
    target: Square,
    occupied: SquareSet,
    firstGain: number,
    standing: number,
    side: Color,
): number {
    const gains = [firstGain];
    let occ = occupied;
    let onTarget = standing;
    let toMove = side;
    for (;;) {
        const capturer = leastValuableAttacker(board, target, toMove, occ);
        if (capturer === null) break;
        const promotion = capturer.role === "pawn" && promotes(toMove, target);
        const bonus = promotion ? PROMOTION_BONUS : 0;
        gains.push(onTarget + bonus - gains[gains.length - 1]);
        onTarget = promotion ? PIECE_VALUES.queen : pieceValue(capturer.role);
        occ = occ.without(capturer.square);
        toMove = opposite(toMove);
    }
    for (let d = gains.length - 1; d >= 1; d--) {
        gains[d - 1] = -Math.max(-gains[d - 1], gains[d]);
    }
    // Avoid returning -0, which strict equality checks treat as different from 0.
    return gains[0] + 0;
}

function isEnPassant(pos: Chess, move: NormalMove): boolean {
    return (
        pos.board.pawn.has(move.from) &&
        move.to === pos.epSquare &&
        squareFile(move.from) !== squareFile(move.to) &&
        !pos.board.occupied.has(move.to)
    );
}

/** Square of the pawn removed by an en-passant capture landing on `to`. */
function enPassantVictim(mover: Color, to: Square): Square {
    return mover === "white" ? to - 8 : to + 8;
}

/** The enemy piece a (non-castling) move takes, if any. */
function capturedRole(pos: Chess, move: NormalMove): Role | null {
    if (isCastling(pos, move)) return null;
    if (isEnPassant(pos, move)) return "pawn";
    const target = pos.board.get(move.to);
    return target !== undefined && target.color !== pos.turn ? target.role : null;
}

/**
 * Static exchange evaluation of a legal move: the material (pawn units) the mover ends up
 * winning (> 0) or losing (< 0) on the destination square when both sides then keep capturing
 * there with their least valuable piece that can legally do so, and may stop whenever continuing
 * would lose material. Only legal captures take part, so the value is what the exchange on that
 * square really gives; what happens elsewhere on the board is not looked at. Castling: 0.
 */
export function see(pos: Chess, move: NormalMove): number {
    if (isCastling(pos, move)) return 0;
    const mover = pos.turn;
    const role = pos.board.getRole(move.from);
    if (role === undefined) return 0;
    let occupied = pos.board.occupied.without(move.from);
    if (isEnPassant(pos, move)) {
        occupied = occupied.without(enPassantVictim(mover, move.to));
    }
    const victim = capturedRole(pos, move);
    const promotion = move.promotion !== undefined ? pieceValue(move.promotion) - 1 : 0;
    const firstGain = (victim !== null ? pieceValue(victim) : 0) + promotion;
    const standing = pieceValue(move.promotion ?? role);
    return swap(pos.board, move.to, occupied, firstGain, standing, opposite(mover));
}

/**
 * Board-only version for "could `attacker` win material by capturing on `target` right now":
 * best result of starting the exchange with their least valuable attacker; 0 when there is no
 * attacker or no enemy piece on the square, never negative (the capture is optional).
 * Ignores whose turn it is; a capture that would expose the capturer's own king does not count.
 */
export function exchangeGain(board: Board, target: Square, attacker: Color): number {
    const victim = board.get(target);
    if (victim === undefined || victim.color === attacker) return 0;
    const first = leastValuableAttacker(board, target, attacker, board.occupied);
    if (first === null) return 0;
    const promotion = first.role === "pawn" && promotes(attacker, target);
    const firstGain = pieceValue(victim.role) + (promotion ? PROMOTION_BONUS : 0);
    const standing = promotion ? PIECE_VALUES.queen : pieceValue(first.role);
    const occupied = board.occupied.without(first.square);
    return Math.max(0, swap(board, target, occupied, firstGain, standing, opposite(attacker)));
}

export interface CaptureInfo {
    move: NormalMove;
    san: string;
    /** chessops form */
    uci: string;
    attacker: Role;
    /** "pawn" for en passant */
    victim: Role;
    see: number;
}

/**
 * Legal captures of the side to move, highest SEE first (ties: more valuable victim first):
 * moves whose destination holds an enemy piece, plus en passant. Castling is not a capture. A
 * capturing promotion is listed only for the queen.
 */
export function legalCaptures(pos: Chess): CaptureInfo[] {
    const captures: CaptureInfo[] = [];
    for (const move of legalMoves(pos)) {
        if (move.promotion !== undefined && move.promotion !== "queen") continue;
        const victim = capturedRole(pos, move);
        const attacker = pos.board.getRole(move.from);
        if (victim === null || attacker === undefined) continue;
        captures.push({
            move,
            san: makeSan(pos, move),
            uci: makeUci(move),
            attacker,
            victim,
            see: see(pos, move),
        });
    }
    return captures.sort((a, b) => b.see - a.see || pieceValue(b.victim) - pieceValue(a.victim));
}

/** The same position with the other side to move and no en-passant square; null when the side to move is in check or the result is not a legal position. */
export function passTurn(pos: Chess): Chess | null {
    if (pos.isCheck()) return null;
    const setup = pos.toSetup();
    const passed = Chess.fromSetup({ ...setup, turn: opposite(pos.turn), epSquare: undefined });
    return passed.isOk ? passed.value : null;
}

/** Material won by the move itself: value of the captured enemy piece (1 for en passant) plus, for a promotion, value(promoted piece) - 1. Castling: 0. */
export function moveGain(before: Chess, move: NormalMove): number {
    if (isCastling(before, move)) return 0;
    const victim = capturedRole(before, move);
    const promotion = move.promotion !== undefined ? pieceValue(move.promotion) - 1 : 0;
    return (victim !== null ? pieceValue(victim) : 0) + promotion;
}

export interface SacrificeInfo {
    /** Net material (pawn units) the opponent can win by taking the offer. */
    value: number;
    /** The opponent's capture that takes it. */
    capture: CaptureInfo;
}

/** Square of the piece a capture removes (the passed pawn's square for en passant). */
function victimSquare(pos: Chess, move: NormalMove): Square {
    return isEnPassant(pos, move) ? enPassantVictim(pos.turn, move.to) : move.to;
}

/**
 * A move is a sacrifice when it newly leaves material that the opponent can simply take, and the
 * mover does not get it straight back by a capture elsewhere. What counts is the net material the
 * opponent's capture wins: at least BRILLIANT.minPieceSacrifice when that capture takes a knight,
 * bishop, rook or queen and nets more than a pawn (a piece given up for less than its value, such
 * as a knight for two pawns), at least BRILLIANT.minSacrifice otherwise: one pawn is never a
 * sacrifice, whether it is left to be taken, lost at the end of a piece trade, or promoted and
 * taken. `move` must be legal in `before`.
 */
export function detectSacrifice(before: Chess, move: NormalMove): SacrificeInfo | null {
    const mover = before.turn;
    const opponent = opposite(mover);
    const castling = isCastling(before, move);
    const gain = moveGain(before, move);
    const after = before.clone();
    after.play(move);
    const movedTo = castling ? kingCastlesTo(mover, move.to > move.from ? "h" : "a") : move.to;

    let best: SacrificeInfo | null = null;
    for (const capture of legalCaptures(after)) {
        if (capture.see <= 0) continue;
        const square = victimSquare(after, capture.move);
        let offer: number;
        if (square === movedTo) {
            // Only what the moved piece loses beyond what it was already losing where it stood
            // counts: a trapped or attacked piece grabbing something on its way out is not a sacrifice.
            offer = capture.see - gain - exchangeGain(before.board, move.from, opponent);
        } else {
            if (exchangeGain(before.board, square, opponent) > 0) continue;
            offer = capture.see - gain;
        }
        // A piece that is traded back with a pawn lost (knight takes knight, pawn takes back,
        // bishop takes the pawn) and a pawn that promotes only to be taken are one pawn down.
        const promotedAndTaken = square === movedTo && move.promotion !== undefined;
        const pieceGivenUp =
            capture.victim !== "pawn" && capture.see > PIECE_VALUES.pawn && !promotedAndTaken;
        const needed = pieceGivenUp ? BRILLIANT.minPieceSacrifice : BRILLIANT.minSacrifice;
        if (offer < needed) continue;
        const after2 = after.clone();
        after2.play(capture.move);
        let regain = 0;
        for (const reply of legalCaptures(after2)) {
            if (reply.move.to !== capture.move.to) regain = Math.max(regain, reply.see);
        }
        if (regain >= offer) continue;
        if (best === null || offer > best.value) best = { value: offer, capture };
    }
    return best;
}
