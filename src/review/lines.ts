import type { Chess } from "chessops/chess";
import { makeSan } from "chessops/san";
import type { NormalMove, Role } from "chessops/types";
import { parseUci, squareFile } from "chessops/util";
import { balanceText, sideName } from "./features";
import { isCastling, parsePosition } from "./game";
import { countMaterial } from "./material";
import { formatEval, winChanceFor } from "./score";
import type { Color, EngineScore, ReviewLine } from "./types";

/** Plies a cut line may be extended by to finish an exchange on one square. */
const MAX_EXTENSION = 2;
/** With `settle`: plies a cut line may be extended by while captures go on, on any square. */
const MAX_SETTLE_EXTENSION = 4;
/** With `settle`: plies after the cut at which the material count is compared with the cut. */
const SETTLE_LOOKAHEAD = 2;
const UNSETTLED = "captures go on after the last move shown, so this count is not final";

export interface AnnotateOptions {
    /**
     * Extend the cut while captures go on, on any square (by at most 4 plies), and mark the line
     * as not settled when it is cut during an exchange: one of the last two moves shown is a
     * capture, and the material count two plies after the cut differs from the count at the cut.
     */
    settle?: boolean;
}

/** Numbered notation starting at the position `fen`: "14. e4 dxe4 15. Nxe4" or "14... Nxe5 15. dxe5". */
export function numberedLine(fen: string, san: string[]): string {
    const pos = parsePosition(fen);
    let moveNumber = pos.fullmoves;
    let turn: Color = pos.turn;
    const parts: string[] = [];
    san.forEach((move, i) => {
        if (turn === "white") parts.push(`${moveNumber}. ${move}`);
        else if (i === 0) parts.push(`${moveNumber}... ${move}`);
        else parts.push(move);
        if (turn === "black") moveNumber++;
        turn = turn === "white" ? "black" : "white";
    });
    return parts.join(" ");
}

export interface AnnotatedLine {
    multipv: number;
    /** White POV */
    score: EngineScore;
    /** formatEval(score) */
    evalText: string;
    /** Winning chances (0-100, rounded) of `forColor` for this line. */
    win: number;
    /** The (possibly cut) moves. */
    san: string[];
    uci: string[];
    /** numberedLine of `san`. */
    text: string;
    /** san[0] */
    firstMove: string;
    /**
     * What each side captures along the cut line (promotions included), grouped per side in order
     * of first capture, e.g. ["White: pawn, knight", "Black: pawn, knight"]. Empty when nothing is
     * captured or promoted.
     */
    captures: string[];
    /** Net material change (pawn units) for `forColor` between the start and the end of the cut line: > 0 means `forColor` gained. */
    materialDelta: number;
    /** Material balance (White - Black, pawn units) in the last position of the cut line. */
    balanceAfter: number;
    /** One short true phrase about the material along the line. */
    materialText: string;
    /** Mate distance from the score (White POV sign) or null. */
    mateIn: number | null;
    /** The cut line itself ends in checkmate. */
    endsInMate: boolean;
    /** True when the engine's line was longer than what is shown. */
    truncated: boolean;
    /** False when (with `settle`) the count two plies after the end of the cut line differs. */
    settled: boolean;
}

interface PlayedMove {
    uci: string;
    san: string;
    color: Color;
    /** Square the move lands on (for castling, the rook's square: never a capture). */
    to: number;
    captured: Role | null;
    promotion: Role | null;
}

function capturedBy(pos: Chess, move: NormalMove): Role | null {
    if (isCastling(pos, move)) return null;
    const target = pos.board.get(move.to);
    if (target !== undefined) return target.color !== pos.turn ? target.role : null;
    const enPassant =
        pos.board.pawn.has(move.from) &&
        move.to === pos.epSquare &&
        squareFile(move.from) !== squareFile(move.to);
    return enPassant ? "pawn" : null;
}

/** Replays the line from `pos` up to its first move that is not legal there. */
function replay(pos: Chess, uci: string[]): PlayedMove[] {
    const moves: PlayedMove[] = [];
    for (const text of uci) {
        const parsed = parseUci(text);
        if (parsed === undefined || !("from" in parsed) || !pos.isLegal(parsed)) break;
        const move = parsed as NormalMove;
        moves.push({
            uci: text,
            san: makeSan(pos, move),
            color: pos.turn,
            to: move.to,
            captured: capturedBy(pos, move),
            promotion: move.promotion ?? null,
        });
        pos.play(move);
    }
    return moves;
}

/**
 * How many plies to show: `maxPlies`, plus up to two recaptures on the square of the last capture
 * shown; with `settle`, up to four more plies while each one captures, on any square.
 */
function shownLength(moves: PlayedMove[], maxPlies: number, settle: boolean): number {
    let n = Math.min(Math.max(1, maxPlies), moves.length);
    const limit = Math.min(moves.length, n + (settle ? MAX_SETTLE_EXTENSION : MAX_EXTENSION));
    while (n < limit) {
        const last = moves[n - 1];
        const next = moves[n];
        if (last.captured === null || next.captured === null) break;
        if (!settle && next.to !== last.to) break;
        n++;
    }
    return n;
}

function captureSummary(moves: PlayedMove[]): string[] {
    const groups = new Map<Color, string[]>();
    for (const move of moves) {
        const items: string[] = [];
        if (move.captured !== null) items.push(move.captured);
        if (move.promotion !== null) items.push(`promotion to ${move.promotion}`);
        if (items.length === 0) continue;
        const group = groups.get(move.color) ?? [];
        group.push(...items);
        groups.set(move.color, group);
    }
    return [...groups].map(([color, items]) => `${sideName(color)}: ${items.join(", ")}`);
}

function materialPhrase(
    hasCaptures: boolean,
    delta: number,
    whiteDelta: number,
    balance: number,
    win: number,
    evalText: string,
    scope: string | null = null,
): string {
    if (!hasCaptures) return "no captures";
    const parts: string[] = [];
    if (scope !== null) {
        const result =
            delta === 0
                ? "material unchanged"
                : `${whiteDelta > 0 ? "White" : "Black"} gains ${Math.abs(delta)} in material`;
        parts.push(`${scope}: ${result}; balance afterwards: ${balanceText(balance)}`);
    } else if (delta === 0) {
        parts.push(`material unchanged after the exchanges; balance: ${balanceText(balance)}`);
    } else {
        const gainer = whiteDelta > 0 ? "White" : "Black";
        parts.push(
            `${gainer} gains ${Math.abs(delta)} in material along this line; balance afterwards: ${balanceText(balance)}`,
        );
    }
    if (delta <= -2 && win >= 50) {
        parts.push(`a sacrifice: the engine still rates the position at ${evalText}`);
    }
    if (delta >= 2 && win <= 40) {
        parts.push(
            `the extra material does not help: the engine rates the position at ${evalText}`,
        );
    }
    return parts.join("; ");
}

/**
 * Annotates an engine line that starts from `fen`. The line is cut to `maxPlies`, except that it
 * is extended (by at most 2 plies) while the last shown move is a capture and the next move
 * recaptures on the same square, so that the material summary is not taken in the middle of an
 * exchange; `options.settle` extends it further (see `AnnotateOptions`). Every material fact
 * describes the line as shown.
 */
export function annotateLine(
    fen: string,
    line: ReviewLine,
    forColor: Color,
    maxPlies: number,
    options: AnnotateOptions = {},
): AnnotatedLine {
    const settle = options.settle === true;
    const start = parsePosition(fen);
    const startMaterial = countMaterial(start);
    const all = replay(start.clone(), line.uci);
    const n = shownLength(all, maxPlies, settle);
    const shown = all.slice(0, n);

    const end = start.clone();
    for (const move of shown) end.play(parseUci(move.uci) as NormalMove);
    const endMaterial = countMaterial(end);
    const later = end.clone();
    for (const move of all.slice(n, n + SETTLE_LOOKAHEAD))
        later.play(parseUci(move.uci) as NormalMove);
    // Cut during an exchange: one of the last two moves shown captures, and two plies later the
    // count has moved. A capture that only starts after a quiet end is a new exchange.
    const atCut = shown.slice(-2).some((move) => move.captured !== null);
    const settled = !settle || !atCut || countMaterial(later).diff === endMaterial.diff;

    const whiteDelta = endMaterial.diff - startMaterial.diff;
    const materialDelta = (forColor === "white" ? whiteDelta : -whiteDelta) + 0;
    const win = Math.round(winChanceFor(line.score, forColor));
    const evalText = formatEval(line.score);
    const captures = captureSummary(shown);
    const san = shown.map((m) => m.san);
    const materialText = materialPhrase(
        captures.length > 0,
        materialDelta,
        whiteDelta,
        endMaterial.diff,
        win,
        evalText,
    );

    return {
        multipv: line.multipv,
        score: line.score,
        evalText,
        win,
        san,
        uci: shown.map((m) => m.uci),
        text: numberedLine(fen, san),
        firstMove: san[0] ?? "",
        captures,
        materialDelta,
        balanceAfter: endMaterial.diff,
        materialText:
            settled || captures.length === 0 ? materialText : `${materialText}; ${UNSETTLED}`,
        mateIn: line.score.type === "mate" ? line.score.value : null,
        endsInMate: shown.length > 0 && end.isCheckmate(),
        truncated: n < line.uci.length,
        settled,
    };
}

/**
 * `line` with its material phrase counted from an earlier point: `offset` is what `forColor`
 * gained before the line starts (the move played, or the captures just before it), and `scope`
 * names that point ("counting the move played").
 */
export function countedFrom(
    line: AnnotatedLine,
    forColor: Color,
    offset: number,
    scope: string,
): AnnotatedLine {
    const delta = line.materialDelta + offset;
    const text = materialPhrase(
        true,
        delta,
        forColor === "white" ? delta : -delta,
        line.balanceAfter,
        line.win,
        line.evalText,
        scope,
    );
    return { ...line, materialText: line.settled ? text : `${text}; ${UNSETTLED}` };
}

/** A capture or promotion along a line. */
export interface LineCapture {
    color: Color;
    captured: Role | null;
    promotion: Role | null;
    /** The move with its number: "3. Nxe5", "5... Qxe4+". */
    move: string;
}

/** The captures and promotions of the moves `uci` played from `fen`, in order. */
export function lineCaptures(fen: string, uci: string[]): LineCapture[] {
    const start = parsePosition(fen);
    let moveNumber = start.fullmoves;
    const out: LineCapture[] = [];
    for (const move of replay(start, uci)) {
        const numbered =
            move.color === "white" ? `${moveNumber}. ${move.san}` : `${moveNumber}... ${move.san}`;
        if (move.color === "black") moveNumber++;
        if (move.captured === null && move.promotion === null) continue;
        out.push({
            color: move.color,
            captured: move.captured,
            promotion: move.promotion,
            move: numbered,
        });
    }
    return out;
}

/** "<rank>. [<eval>] <moves>[ ...] | <captures> | <material>" or "... | no captures"; `rank` null omits the number. */
export function formatLine(line: AnnotatedLine, rank: number | null): string {
    const head = `${rank === null ? "" : `${rank}. `}[${line.evalText}] ${line.text}${line.truncated ? " ..." : ""}`;
    if (line.captures.length > 0) {
        return `${head} | ${line.captures.join("; ")} | ${line.materialText}`;
    }
    // A line without captures can still carry a count that starts before it (`countedFrom`).
    return line.materialText === "no captures"
        ? `${head} | no captures`
        : `${head} | no captures | ${line.materialText}`;
}
