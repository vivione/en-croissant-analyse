import type { Chess } from "chessops/chess";
import { makeSan } from "chessops/san";
import type { NormalMove, Role } from "chessops/types";
import { parseUci, squareFile } from "chessops/util";
import { countWord, joinAnd, sideName } from "./features";
import { isCastling, parsePosition } from "./game";
import { countMaterial, legalCaptures, pieceValue } from "./material";
import { formatEval, winChanceFor } from "./score";
import type { Color, EngineScore, ReviewLine } from "./types";

/** Plies a cut line may be extended by to finish an exchange on one square. */
const MAX_EXTENSION = 2;
/** With `settle`: plies a cut line may be extended by while captures go on, on any square. */
const MAX_SETTLE_EXTENSION = 4;
/** With `settle`: plies after the cut at which the material count is compared with the cut. */
const SETTLE_LOOKAHEAD = 2;
/** With `settle`: plies after the cut in which a recapture on the square of a capture at the cut counts. */
const RECAPTURE_LOOKAHEAD = 4;
const UNSETTLED = "captures go on after the last move shown, so this count is not final";

export interface AnnotateOptions {
    /**
     * Extend the cut while captures go on, on any square (by at most 4 plies), and mark the line
     * as not settled when it is cut during an exchange: one of the last two moves shown is a
     * capture, and the material count two plies after the cut differs from the count at the cut,
     * or a capture in the four plies after the cut lands on the square of one of those captures
     * (a check in between does not hide a recapture), or the engine's line stops at a capture that
     * the side to move can take back with a gain (SEE > 0).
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
     * of first capture, e.g. ["White takes: pawn, knight", "Black takes: pawn, knight"]; promotions
     * follow their side's captures as "White: promotion to queen". Empty when nothing is captured or
     * promoted.
     */
    captures: string[];
    /** Net material change (pawn units) for `forColor` between the start and the end of the cut line: > 0 means `forColor` gained. */
    materialDelta: number;
    /** Material balance (White - Black, pawn units) in the last position of the cut line. */
    balanceAfter: number;
    /** One short true phrase about the material along the line. */
    materialText: string;
    /**
     * `tradeText` of the line's own captures, null when there is none or when it is not given: no
     * capture, a promotion, a mate score, a line that ends in mate or a count that is not settled.
     */
    trade: string | null;
    /** Mate distance from the score (White POV sign) or null. */
    mateIn: number | null;
    /** The cut line itself ends in checkmate. */
    endsInMate: boolean;
    /** True when the engine's line was longer than what is shown. */
    truncated: boolean;
    /** False when (with `settle`) the line is cut during an exchange (see `AnnotateOptions`). */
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
    const groups = new Map<Color, { takes: string[]; promotes: string[] }>();
    for (const move of moves) {
        if (move.captured === null && move.promotion === null) continue;
        const group = groups.get(move.color) ?? { takes: [], promotes: [] };
        if (move.captured !== null) group.takes.push(move.captured);
        if (move.promotion !== null) group.promotes.push(`promotion to ${move.promotion}`);
        groups.set(move.color, group);
    }
    // "White takes: queen; White: promotion to queen": a promotion is not something taken.
    return [...groups].flatMap(([color, group]) => {
        const side = sideName(color);
        const out: string[] = [];
        if (group.takes.length > 0) out.push(`${side} takes: ${group.takes.join(", ")}`);
        if (group.promotes.length > 0) out.push(`${side}: ${group.promotes.join(", ")}`);
        return out;
    });
}

type MaterialRole = Exclude<Role, "king">;
const TRADE_ORDER: readonly MaterialRole[] = ["queen", "rook", "bishop", "knight", "pawn"];

/** A capture (or promotion) as `tradeText` reads it. */
export interface TradeItem {
    color: Color;
    captured: Role | null;
    promotion: Role | null;
}

/** "a queen", "a knight and two pawns", most valuable first. */
function pieceList(counts: Map<MaterialRole, number>): string {
    return joinAnd(
        TRADE_ORDER.flatMap((role) => {
            const n = counts.get(role) ?? 0;
            if (n === 0) return [];
            return [n === 1 ? `a ${role}` : `${countWord(n)} ${role}s`];
        }),
    );
}

function listValue(counts: Map<MaterialRole, number>): number {
    let total = 0;
    for (const [role, n] of counts) total += pieceValue(role) * n;
    return total;
}

/**
 * The trade of `captures` in words: equal pieces taken by both sides cancel, then a bishop
 * against a knight; what is left gives "an even trade", "Black wins a pawn", "Black wins a queen
 * for a rook", "White wins the exchange (a rook for a knight)" or, when the two lists are equal in
 * value, "White takes a rook for a bishop and two pawns, even in value" (the side that captured
 * first named, with what it took). Null when there is no capture or one of them is a promotion.
 */
export function tradeText(captures: TradeItem[]): string | null {
    if (captures.length === 0 || captures.some((c) => c.promotion !== null)) return null;
    const order: Color[] = [];
    const taken: Record<Color, Map<MaterialRole, number>> = {
        white: new Map(),
        black: new Map(),
    };
    for (const c of captures) {
        if (c.captured === null || c.captured === "king") continue;
        if (!order.includes(c.color)) order.push(c.color);
        const list = taken[c.color];
        list.set(c.captured, (list.get(c.captured) ?? 0) + 1);
    }
    if (order.length === 0) return null;
    const { white, black } = taken;
    for (const role of TRADE_ORDER) {
        const n = Math.min(white.get(role) ?? 0, black.get(role) ?? 0);
        white.set(role, (white.get(role) ?? 0) - n);
        black.set(role, (black.get(role) ?? 0) - n);
    }
    // A minor piece for a minor piece.
    for (const [a, b] of [
        [white, black],
        [black, white],
    ]) {
        const n = Math.min(a.get("bishop") ?? 0, b.get("knight") ?? 0);
        a.set("bishop", (a.get("bishop") ?? 0) - n);
        b.set("knight", (b.get("knight") ?? 0) - n);
    }
    const whiteValue = listValue(white);
    const blackValue = listValue(black);
    if (whiteValue === 0 && blackValue === 0) return "an even trade";
    if (whiteValue === 0 || blackValue === 0) {
        const winner: Color = whiteValue > 0 ? "white" : "black";
        return `${sideName(winner)} wins ${pieceList(taken[winner])}`;
    }
    if (whiteValue === blackValue) {
        const [first, second] = order.length === 2 ? order : (["white", "black"] as Color[]);
        return `${sideName(first)} takes ${pieceList(taken[first])} for ${pieceList(taken[second])}, even in value`;
    }
    const winner: Color = whiteValue > blackValue ? "white" : "black";
    const mine = taken[winner];
    const theirs = taken[winner === "white" ? "black" : "white"];
    const single = (counts: Map<MaterialRole, number>, roles: MaterialRole[]) =>
        [...counts].filter(([, n]) => n > 0).length === 1 &&
        roles.some((role) => counts.get(role) === 1);
    if (single(mine, ["rook"]) && single(theirs, ["bishop", "knight"])) {
        return `${sideName(winner)} wins the exchange (${pieceList(mine)} for ${pieceList(theirs)})`;
    }
    return `${sideName(winner)} wins ${pieceList(mine)} for ${pieceList(theirs)}`;
}

/** "level" | "White +2" | "Black +3": the material count in an engine line. */
export function materialBalance(diff: number): string {
    if (diff === 0) return "level";
    return diff > 0 ? `White +${diff}` : `Black +${-diff}`;
}

/**
 * Words for an engine score (White's point of view): "White has a forced mate", "about equal"
 * (below 0.30), "Black is slightly better" (below 0.90), "White is clearly better" (below 2.00),
 * "Black is winning". The bounds apply to the value as `formatEval` prints it.
 */
export function evalWords(score: EngineScore): string {
    if (score.type === "mate") {
        return `${score.value > 0 ? "White" : "Black"} has a forced mate`;
    }
    const value = Number(Math.abs(score.value / 100).toFixed(2));
    if (value < 0.3) return "about equal";
    const side = score.value > 0 ? "White" : "Black";
    if (value < 0.9) return `${side} is slightly better`;
    if (value < 2) return `${side} is clearly better`;
    return `${side} is winning`;
}

function gainText(delta: number, whiteDelta: number): string {
    return delta === 0
        ? "nothing is won or lost"
        : `${whiteDelta > 0 ? "White" : "Black"} gains ${Math.abs(delta)} in material`;
}

function materialPhrase(
    hasCaptures: boolean,
    delta: number,
    whiteDelta: number,
    balance: number,
    win: number,
    evalText: string,
    trade: string | null,
    scope: string | null = null,
): string {
    if (!hasCaptures) return "no captures";
    const parts: string[] = [];
    const after = `material afterwards: ${materialBalance(balance)}`;
    if (scope !== null) {
        // "in this line White wins a pawn", "in this line, an even trade".
        const own =
            trade === null
                ? ""
                : `in this line${/^(White|Black) /.test(trade) ? "" : ","} ${trade}; `;
        parts.push(`${own}counting ${scope} as well: ${gainText(delta, whiteDelta)}; ${after}`);
    } else {
        const head = trade !== null ? `${trade}: ` : "";
        parts.push(`${head}${gainText(delta, whiteDelta)} along this line; ${after}`);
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
    // Cut during an exchange: one of the last two moves shown captures, and two plies later the
    // count has moved, or a later capture takes back on the same square. A capture that only
    // starts after a quiet end, or on another square, is a new exchange.
    const atCut = shown.slice(-2).filter((move) => move.captured !== null);
    let settled = true;
    if (settle && atCut.length > 0) {
        const later = end.clone();
        for (const move of all.slice(n, n + SETTLE_LOOKAHEAD)) {
            later.play(parseUci(move.uci) as NormalMove);
        }
        const squares = atCut.map((move) => move.to);
        const recapture = all
            .slice(n, n + RECAPTURE_LOOKAHEAD)
            .some((move) => move.captured !== null && squares.includes(move.to));
        // The engine's line stops right after a capture: a recapture that gains is still there.
        const last = shown[shown.length - 1];
        const open =
            n === all.length &&
            last.captured !== null &&
            legalCaptures(end).some((c) => c.see > 0 && c.move.to === last.to);
        settled = countMaterial(later).diff === endMaterial.diff && !recapture && !open;
    }

    const whiteDelta = endMaterial.diff - startMaterial.diff;
    const materialDelta = (forColor === "white" ? whiteDelta : -whiteDelta) + 0;
    const win = Math.round(winChanceFor(line.score, forColor));
    const evalText = formatEval(line.score);
    const captures = captureSummary(shown);
    const san = shown.map((m) => m.san);
    const endsInMate = shown.length > 0 && end.isCheckmate();
    const trade = settled && !endsInMate && line.score.type !== "mate" ? tradeText(shown) : null;
    const materialText = materialPhrase(
        captures.length > 0,
        materialDelta,
        whiteDelta,
        endMaterial.diff,
        win,
        evalText,
        trade,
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
        trade,
        mateIn: line.score.type === "mate" ? line.score.value : null,
        endsInMate,
        truncated: n < line.uci.length,
        settled,
    };
}

/**
 * `line` with its material phrase counted from an earlier point: `offset` is what `forColor`
 * gained before the line starts (the move played, or the captures just before it), and `scope`
 * names those moves ("12. Qxb6 (the move played)"). The line's own trade comes first:
 * "in this line White wins a pawn; counting 12. Qxb6 (the move played) as well: ...".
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
        line.trade,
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

/**
 * "<rank>. [<eval>, <words>[; <note>]] <moves>[ ...] | <captures> | <material>" or "... | no
 * captures"; `rank` null omits the number, `words` default to `evalWords` of the line's score.
 */
export function formatLine(
    line: AnnotatedLine,
    rank: number | null,
    words: string = evalWords(line.score),
    note: string | null = null,
): string {
    const bracket = `${line.evalText}, ${words}${note !== null ? `; ${note}` : ""}`;
    const head = `${rank === null ? "" : `${rank}. `}[${bracket}] ${line.text}${line.truncated ? " ..." : ""}`;
    if (line.captures.length > 0) {
        return `${head} | ${line.captures.join("; ")} | ${line.materialText}`;
    }
    // A line without captures can still carry a count that starts before it (`countedFrom`).
    return line.materialText === "no captures"
        ? `${head} | no captures`
        : `${head} | no captures | ${line.materialText}`;
}
