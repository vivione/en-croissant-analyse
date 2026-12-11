import { attacks, between, bishopAttacks, ray, rookAttacks } from "chessops/attacks";
import type { Board } from "chessops/board";
import type { Chess } from "chessops/chess";
import { SquareSet } from "chessops/squareSet";
import type { Color, NormalMove, Role, Square } from "chessops/types";
import { kingCastlesTo, opposite, rookCastlesTo } from "chessops/util";
import { byFileThenRank, capturedSquare } from "./features";
import { isCastling } from "./game";
import { type CaptureInfo, legalCaptures, moveGain, passTurn } from "./material";

/**
 * What a move changes in who defends and attacks what, from the board alone.
 *
 * A piece "defends" an own piece and "attacks" an enemy piece when it could capture on that
 * square by the rules of movement on the current board: sliders stop at the first piece, pawns
 * act diagonally forward only, and a piece pinned to its own king acts only along the line of the
 * pin. Kings are never defended or attacked here (checks are reported elsewhere); a king can
 * defend and attack, but it counts as a defender only when at most one enemy piece acts on the
 * square (otherwise it could not take back there).
 */

export interface PieceRef {
    color: Color;
    role: Role;
    square: Square;
}

/** Why another piece's line changed. */
export type LineCause =
    | { kind: "opened"; square: Square }
    | { kind: "unpinned" }
    | { kind: "blocked"; by: PieceRef }
    | { kind: "pinned" };

/** `piece` now acts on `target` (a gain) or no longer does (a loss). */
export interface LineChange {
    piece: PieceRef;
    target: PieceRef;
    cause: LineCause | null;
}

/** An own piece the moved piece stopped defending, as it stands after the move. */
export interface LostDefence {
    piece: PieceRef;
    /** The mover's pieces that still defend it. */
    defenders: PieceRef[];
    /** The opponent's pieces that attack it. */
    attackers: PieceRef[];
}

export interface NewTarget {
    piece: PieceRef;
    /** For an attacked enemy piece: whether one of its own pieces defends it. */
    defended: boolean;
}

export interface MovedPieceChanges {
    /** The piece on its old square (a pawn for a promotion). */
    before: PieceRef;
    /** The piece on its new square (the promoted piece for a promotion). */
    after: PieceRef;
    /** Own pieces it defended from the old square. */
    defended: PieceRef[];
    /** Those it does not defend from the new square. */
    lost: LostDefence[];
    /** Own pieces it defends from the new square and did not defend before. */
    newDefends: PieceRef[];
    /** Enemy pieces it attacks from the new square and did not attack before. */
    newAttacks: NewTarget[];
}

export interface MoveChanges {
    /** Null for castling, where only the lines of the other pieces are reported. */
    moved: MovedPieceChanges | null;
    /** Enemy pieces another of the mover's pieces attacks now and did not before. */
    newAttacks: LineChange[];
    /** The mover's other pieces that an enemy piece attacks now and did not before. */
    exposed: LineChange[];
    /** The mover's other pieces that another of its pieces defended before and does not now. */
    lostDefences: LineChange[];
    /** The mover's other pieces that an enemy piece attacked before and does not now. */
    stoppedAttacks: LineChange[];
}

/** The line of the pin when the piece on `square` is pinned to its own king, else null. */
export function pinLine(board: Board, square: Square): SquareSet | null {
    const piece = board.get(square);
    if (piece === undefined || piece.role === "king") return null;
    const king = board.kingOf(piece.color);
    if (king === undefined) return null;
    const snipers = rookAttacks(king, SquareSet.empty())
        .intersect(board.rooksAndQueens())
        .union(bishopAttacks(king, SquareSet.empty()).intersect(board.bishopsAndQueens()))
        .intersect(board[opposite(piece.color)]);
    for (const sniper of snipers) {
        const inBetween = between(king, sniper).intersect(board.occupied);
        if (inBetween.size() === 1 && inBetween.has(square)) return ray(king, sniper);
    }
    return null;
}

/** Squares the piece on `square` acts on (see the module comment). */
export function reach(board: Board, square: Square): SquareSet {
    const piece = board.get(square);
    if (piece === undefined) return SquareSet.empty();
    const all = attacks(piece, square, board.occupied);
    const pin = pinLine(board, square);
    return pin === null ? all : all.intersect(pin);
}

/** Own pieces (king excluded) the piece on `square` defends. */
export function defendedBy(board: Board, square: Square): SquareSet {
    const piece = board.get(square);
    if (piece === undefined) return SquareSet.empty();
    return reach(board, square).intersect(board[piece.color]).diff(board.king);
}

/** Enemy pieces (king excluded) the piece on `square` attacks. */
export function attackedBy(board: Board, square: Square): SquareSet {
    const piece = board.get(square);
    if (piece === undefined) return SquareSet.empty();
    return reach(board, square).intersect(board[opposite(piece.color)]).diff(board.king);
}

function ref(board: Board, square: Square): PieceRef {
    const piece = board.get(square);
    if (piece === undefined) throw new RangeError(`No piece on square ${square}`);
    return { color: piece.color, role: piece.role, square };
}

function refs(board: Board, squares: Iterable<Square>): PieceRef[] {
    return [...squares].sort(byFileThenRank).map((square) => ref(board, square));
}

/** Pieces of `color` (other than the one on `except`) that act on `target`, in board order. */
export function actingOn(board: Board, target: Square, color: Color, except?: Square): PieceRef[] {
    const found: Square[] = [];
    for (const square of board[color]) {
        if (square !== target && square !== except && reach(board, square).has(target)) {
            found.push(square);
        }
    }
    return refs(board, found);
}

/**
 * The pieces of `color` (other than the one on `except`) that defend `target`: those acting on it,
 * without their king when two or more enemy pieces act on it (see the module comment).
 */
export function defendersOf(
    board: Board,
    target: Square,
    color: Color,
    except?: Square,
): PieceRef[] {
    const found = actingOn(board, target, color, except);
    if (actingOn(board, target, opposite(color)).length < 2) return found;
    return found.filter((piece) => piece.role !== "king");
}

/** Whether a piece of the same side defends the piece on `square` (see `defendersOf`). */
export function isDefended(board: Board, square: Square): boolean {
    const piece = board.get(square);
    return piece !== undefined && defendersOf(board, square, piece.color).length > 0;
}

/** What the piece on `square` acts on: enemy pieces it attacks and own pieces it defends. */
export interface PieceActs {
    attacks: NewTarget[];
    defends: PieceRef[];
}

/** `PieceActs` of the piece on `square`, both lists in board order. */
export function pieceActs(board: Board, square: Square): PieceActs {
    return {
        attacks: refs(board, attackedBy(board, square)).map((piece) => ({
            piece,
            defended: isDefended(board, piece.square),
        })),
        defends: refs(board, defendedBy(board, square)),
    };
}

interface MoveSquares {
    from: Square[];
    to: Square[];
    /** Square of the captured piece, if any. */
    captured: Square | null;
}

function moveSquares(before: Chess, move: NormalMove): MoveSquares {
    if (isCastling(before, move)) {
        const side = move.to > move.from ? "h" : "a";
        return {
            from: [move.from, move.to],
            to: [kingCastlesTo(before.turn, side), rookCastlesTo(before.turn, side)],
            captured: null,
        };
    }
    const square = capturedSquare(before, move);
    const victim = before.board.get(square);
    const captured = victim !== undefined && victim.color !== before.turn ? square : null;
    return { from: [move.from], to: [move.to], captured };
}

function squareSet(squares: Square[]): SquareSet {
    return squares.reduce((set, square) => set.with(square), SquareSet.empty());
}

function gainCause(
    before: Board,
    after: Board,
    x: Square,
    y: Square,
    vacated: SquareSet,
): LineCause | null {
    const opened = between(x, y).intersect(vacated).first();
    if (opened !== undefined) return { kind: "opened", square: opened };
    if (pinLine(before, x) !== null && pinLine(after, x) === null) return { kind: "unpinned" };
    return null;
}

function lossCause(after: Board, x: Square, y: Square, occupiedNow: SquareSet): LineCause | null {
    const blocker = between(x, y).intersect(occupiedNow).first();
    if (blocker !== undefined) return { kind: "blocked", by: ref(after, blocker) };
    if (pinLine(after, x) !== null) return { kind: "pinned" };
    return null;
}

function movedPieceChanges(
    before: Board,
    after: Board,
    from: Square,
    to: Square,
): MovedPieceChanges {
    const mover = ref(before, from).color;
    const defended = defendedBy(before, from);
    const defendsNow = defendedBy(after, to);
    const attackedBefore = attackedBy(before, from);
    return {
        before: ref(before, from),
        after: ref(after, to),
        defended: refs(before, defended),
        lost: refs(after, defended.diff(defendsNow)).map((piece) => ({
            piece,
            defenders: defendersOf(after, piece.square, mover, to),
            attackers: actingOn(after, piece.square, opposite(mover)),
        })),
        newDefends: refs(after, defendsNow.diff(defended)),
        newAttacks: refs(after, attackedBy(after, to).diff(attackedBefore)).map((piece) => ({
            piece,
            defended: isDefended(after, piece.square),
        })),
    };
}

/** What `move` (legal in `before`, chessops form) changes on the board; see `MoveChanges`. */
export function moveChanges(before: Chess, move: NormalMove): MoveChanges {
    const mover = before.turn;
    const after = before.clone();
    after.play(move);
    const squares = moveSquares(before, move);
    const fromSet = squareSet(squares.from);
    const toSet = squareSet(squares.to);
    let vacated = fromSet.diff(toSet);
    if (squares.captured !== null && squares.captured !== move.to) {
        vacated = vacated.with(squares.captured);
    }
    const occupiedNow = toSet.diff(before.board.occupied);
    let others = before.board.occupied.diff(fromSet);
    if (squares.captured !== null) others = others.without(squares.captured);

    const result: MoveChanges = {
        moved:
            squares.from.length === 1
                ? movedPieceChanges(before.board, after.board, squares.from[0], squares.to[0])
                : null,
        newAttacks: [],
        exposed: [],
        lostDefences: [],
        stoppedAttacks: [],
    };
    const ordered = [...others].sort(byFileThenRank);
    for (const x of ordered) {
        const piece = ref(before.board, x);
        const reachBefore = reach(before.board, x).intersect(others).diff(before.board.king);
        const reachAfter = reach(after.board, x).intersect(others).diff(after.board.king);
        for (const y of [...reachAfter.diff(reachBefore)].sort(byFileThenRank)) {
            const target = ref(after.board, y);
            if (target.color === piece.color) continue;
            const change = {
                piece,
                target,
                cause: gainCause(before.board, after.board, x, y, vacated),
            };
            if (piece.color === mover) result.newAttacks.push(change);
            else result.exposed.push(change);
        }
        for (const y of [...reachBefore.diff(reachAfter)].sort(byFileThenRank)) {
            const target = ref(before.board, y);
            if (target.color !== mover) continue;
            const change = { piece, target, cause: lossCause(after.board, x, y, occupiedNow) };
            if (piece.color === mover) result.lostDefences.push(change);
            else result.stoppedAttacks.push(change);
        }
    }
    return result;
}

export interface EarlierCapture {
    capture: CaptureInfo;
    /** When the victim is the moved piece: the square it could already be won on. */
    movedFrom: Square | null;
    /**
     * The best capture of that piece before the move, when another piece (or a piece on another
     * square) made it: the capture listed after the move was not possible as such before.
     */
    earlier: CaptureInfo | null;
}

export interface ReplyCaptures {
    /** False when the mover was in check before the move: there is nothing to compare with. */
    compared: boolean;
    /** The opponent's captures after the move with SEE > 0 that the move made possible or better (all of them when not compared). */
    allowed: CaptureInfo[];
    /** Those that won as much or more on the same piece before the move, had it been the opponent's turn. */
    already: EarlierCapture[];
    /**
     * Captures of the moved piece on the square where it has just captured, that gain no more in
     * the exchange there than the move took: they take back what the move took.
     */
    takeBack: CaptureInfo[];
}

/**
 * Splits the opponent's winning captures after `move` (SEE > 0, best first) by whether they are
 * new. Before the move is judged as in `enPrise`: the opponent's legal captures in the same
 * position with the turn passed. A capture is "already" there when the same piece (on its old
 * square, for a moved piece) could be won for at least as much.
 */
export function replyCaptures(before: Chess, move: NormalMove): ReplyCaptures {
    const after = before.clone();
    after.play(move);
    const winning = legalCaptures(after).filter((capture) => capture.see > 0);
    const squares = moveSquares(before, move);
    // What the move itself took, not counting a promotion: a recapture takes back only that.
    const took = squares.captured !== null ? moveGain(before, { from: move.from, to: move.to }) : 0;
    const takeBack: CaptureInfo[] = [];
    const rest: CaptureInfo[] = [];
    for (const capture of winning) {
        const isTakeBack =
            took > 0 && capturedSquare(after, capture.move) === move.to && capture.see <= took;
        (isTakeBack ? takeBack : rest).push(capture);
    }
    const passed = passTurn(before);
    if (passed === null) return { compared: false, allowed: rest, already: [], takeBack };

    const earlier = new Map<Square, CaptureInfo[]>();
    for (const capture of legalCaptures(passed)) {
        const square = capturedSquare(passed, capture.move);
        earlier.set(square, [...(earlier.get(square) ?? []), capture]);
    }
    const origin = new Map<Square, Square>(squares.to.map((to, i) => [to, squares.from[i]]));
    const allowed: CaptureInfo[] = [];
    const already: EarlierCapture[] = [];
    for (const capture of rest) {
        const victim = capturedSquare(after, capture.move);
        const old = origin.get(victim);
        // legalCaptures lists the best first.
        const asGood = (earlier.get(old ?? victim) ?? []).filter((e) => e.see >= capture.see);
        if (asGood.length === 0) {
            allowed.push(capture);
            continue;
        }
        const same = asGood.some((e) => e.move.from === capture.move.from);
        already.push({ capture, movedFrom: old ?? null, earlier: same ? null : asGood[0] });
    }
    return { compared: true, allowed, already, takeBack };
}

/** What a move does about a capture the opponent could already make (see `captureVerdict`). */
export type CaptureVerdict = "stops" | "trades" | "does not stop";

/**
 * What `move` (legal in `before`, chessops form) does about the capture of the mover's piece on
 * `square`: "stops" when after it the opponent has no capture of that piece, on the square where
 * it then stands, that comes out ahead on that square (SEE > 0); "trades" when `move` is that
 * piece capturing and every such capture only takes back as much as it took (SEE no more than
 * that, as `takeBack` in `replyCaptures`); else "does not stop".
 */
export function captureVerdict(before: Chess, move: NormalMove, square: Square): CaptureVerdict {
    const after = before.clone();
    after.play(move);
    const squares = moveSquares(before, move);
    const i = squares.from.indexOf(square);
    const now = i >= 0 ? squares.to[i] : square;
    const took =
        i >= 0 && squares.captured !== null
            ? moveGain(before, { from: move.from, to: move.to })
            : 0;
    const gains = legalCaptures(after)
        .filter((capture) => capture.see > 0 && capturedSquare(after, capture.move) === now)
        .map((capture) => capture.see);
    if (gains.length === 0) return "stops";
    return gains.every((see) => see <= took) ? "trades" : "does not stop";
}

/** The opponent's pieces that act on the moved piece on its new square, and the mover's own. */
export interface PieceSafety {
    attackers: PieceRef[];
    defenders: PieceRef[];
}

/**
 * Who attacks and defends the piece `move` (legal in `before`, chessops form) puts on its square
 * (defenders as `defendersOf`; the enemy king is no attacker of a defended piece, it could not
 * take it); null for castling, a king move, or when no enemy piece attacks it there.
 */
export function movedPieceSafety(before: Chess, move: NormalMove): PieceSafety | null {
    if (isCastling(before, move) || before.board.get(move.from)?.role === "king") return null;
    const after = before.clone();
    after.play(move);
    const defenders = defendersOf(after.board, move.to, before.turn);
    let attackers = actingOn(after.board, move.to, opposite(before.turn));
    if (defenders.length > 0) attackers = attackers.filter((piece) => piece.role !== "king");
    if (attackers.length === 0) return null;
    return { attackers, defenders };
}
