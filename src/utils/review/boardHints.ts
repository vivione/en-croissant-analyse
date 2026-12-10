import type { DrawShape } from "@lichess-org/chessground/draw";
import type { Key } from "@lichess-org/chessground/types";
import type { NormalMove } from "chessops/types";
import { kingCastlesTo, makeSquare, parseUci, rookCastlesTo } from "chessops/util";
import type { Score } from "@/bindings";
import { isCastling, normalizeUci, parsePosition } from "@/review/game";
import type { MoveClass, MoveReview, PositionAnalysis, ReviewPly } from "@/review/types";
import { GRADE_STYLE } from "./grades";

/**
 * From/to squares of a chessops-form UCI move as they should be drawn (castling: king's start ->
 * king's destination g1/c1/g8/c8; in Chess960, when the king already stands there, the rook's
 * start -> its destination, since an arrow from a square to itself is drawn as a ring). Null when
 * the move is not legal in `fen`.
 */
export function displaySquares(fen: string, uci: string): { from: string; to: string } | null {
    try {
        const pos = parsePosition(fen);
        const normalized = normalizeUci(pos, uci);
        if (normalized === null) return null;
        const move = parseUci(normalized) as NormalMove;
        if (!isCastling(pos, move)) return { from: makeSquare(move.from), to: makeSquare(move.to) };
        const side = move.to > move.from ? "h" : "a";
        const kingTo = kingCastlesTo(pos.turn, side);
        if (kingTo === move.from) {
            return { from: makeSquare(move.to), to: makeSquare(rookCastlesTo(pos.turn, side)) };
        }
        return { from: makeSquare(move.from), to: makeSquare(kingTo) };
    } catch {
        // An unreadable FEN draws nothing, like an illegal move.
        return null;
    }
}

/** Five-pointed star centred on the origin. */
function starPoints(outer: number, inner: number): string {
    const points: string[] = [];
    for (let i = 0; i < 10; i++) {
        const radius = i % 2 === 0 ? outer : inner;
        const angle = (Math.PI / 5) * i - Math.PI / 2;
        points.push(
            `${(radius * Math.cos(angle)).toFixed(2)},${(radius * Math.sin(angle)).toFixed(2)}`,
        );
    }
    return points.join(" ");
}

const STROKE =
    'fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"';

/** White icons drawn around the origin, inside a radius of about 9 (the badge's radius is 15). */
function iconMarkup(grade: MoveClass, color: string): string {
    switch (grade) {
        case "best":
            return `<polygon points="${starPoints(9.5, 4)}" fill="#fff"/>`;
        case "excellent":
            return (
                '<path d="M-8 -1h3.5v9h-3.5z" fill="#fff"/>' +
                '<path d="M-3.5 -1l3.5-7.5c1.8 0 2.9 1.2 2.4 3.2l-0.9 3.3h5.2c1.4 0 2.3 1.2 1.9 2.5l-1.9 6.3c-0.3 1-1.1 1.7-2.1 1.7h-8.1z" fill="#fff"/>'
            );
        case "good":
            return `<path d="M-6 0.5L-2 4.5L6.5 -4.5" ${STROKE}/>`;
        case "book":
            return (
                '<path d="M0 -4C-2.5 -6 -5.5 -6.2 -8.5 -5V6C-5.5 4.8 -2.5 5 0 7C2.5 5 5.5 4.8 8.5 6V-5C5.5 -6.2 2.5 -6 0 -4Z" fill="#fff"/>' +
                `<path d="M0 -4V7" stroke="${color}" stroke-width="1.5"/>`
            );
        case "forced":
            return `<path d="M-7 0H6M1 -5L6 0L1 5" ${STROKE}/>`;
        case "miss":
            return `<path d="M-5 -5L5 5M5 -5L-5 5" ${STROKE}/>`;
        default:
            return "";
    }
}

/**
 * Inner SVG (for a 100x100 viewBox whose origin is the square's top-left corner) of the grade
 * badge: a circle of radius 15 in the top-right corner of the square (top-left for corner
 * "left"), white 2px stroke, grade colour fill, white mark inside. Built from constants only: no
 * external font, no script, no user data.
 */
export function gradeBadgeSvg(grade: MoveClass, corner: "right" | "left" = "right"): string {
    const { color, glyph } = GRADE_STYLE[grade];
    const cx = corner === "left" ? 16 : 84;
    const cy = 16;
    const circle = `<circle cx="${cx}" cy="${cy}" r="15" fill="${color}" stroke="#fff" stroke-width="2"/>`;
    const mark =
        glyph !== null
            ? `<text x="0" y="0.5" fill="#fff" font-family="sans-serif" font-weight="bold" font-size="${glyph.length > 1 ? 15 : 19}" text-anchor="middle" dominant-baseline="central">${glyph}</text>`
            : iconMarkup(grade, color);
    return `${circle}<g transform="translate(${cx} ${cy})">${mark}</g>`;
}

export interface BoardHints {
    shapes: DrawShape[];
    score: Score | null;
}

/** Pure: what to draw for the node the user is on. */
export function computeBoardHints(args: {
    /** The reviewed move that led to the current node (null at the root / off the review). */
    ply: ReviewPly | null;
    review: MoveReview | null;
    /** Analysis of the current node's position. */
    position: PositionAnalysis | null;
    /** Square name ("e5") of the played move's destination as the board shows it. */
    destination: string | null;
    /** The board already draws its own annotation marker (!, ?, ...) in the top-right corner of that square. */
    annotationShown: boolean;
    enabled: boolean;
}): BoardHints {
    const { ply, review, position, destination, annotationShown, enabled } = args;
    const best = position?.lines[0];
    const score: Score | null = best ? { value: best.score, wdl: null } : null;
    const shapes: DrawShape[] = [];
    if (enabled && review && ply && destination) {
        if (review.classification !== null) {
            shapes.push({
                orig: destination as Key,
                customSvg: {
                    html: gradeBadgeSvg(review.classification, annotationShown ? "left" : "right"),
                    center: "orig",
                },
            });
        }
        if (!review.playedIsBest && review.best) {
            const squares = displaySquares(ply.fenBefore, review.best.uci);
            const played = displaySquares(ply.fenBefore, ply.uci);
            // Another promotion piece on the same squares: the arrow would cover the move played
            // and say nothing; the move card names the engine's choice.
            const samePath =
                squares !== null &&
                played !== null &&
                squares.from === played.from &&
                squares.to === played.to;
            if (squares !== null && !samePath) {
                shapes.push({
                    orig: squares.from as Key,
                    dest: squares.to as Key,
                    brush: "reviewBest",
                });
            }
        }
    }
    return { shapes, score };
}
