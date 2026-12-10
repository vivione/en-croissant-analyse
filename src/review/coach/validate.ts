import type { Chess } from "chessops/chess";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove, Role } from "chessops/types";
import { charToRole, makeUci, parseSquare } from "chessops/util";
import type { MoveDossier } from "../dossier";
import { legalMoves, parsePosition } from "../game";
import type { CoachAlternative, CoachComment, GameSummary } from "../types";

// A token must not be glued to other letters or digits: "Bad", "Now", "a1b2" and "B4" are words
// or squares, not moves.
const BEFORE = "(?<![\\p{L}\\p{N}])";
const AFTER = "(?=[+#!?]*(?![\\p{L}\\p{N}]))";

/** Castling, piece moves, pawn captures (with promotion) and promotions. */
const MOVE_TOKEN = new RegExp(
    `${BEFORE}(?:O-O-O|O-O|0-0-0|0-0|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][18]=[QRBN])${AFTER}`,
    "gu",
);

// A move number is not glued to a word, and it is not the decimals of an evaluation: the "20." of
// "-1.20. d5 is weak" and the "5." of "+1,5. Nxf7" number nothing.
const BEFORE_NUMBER = "(?<![\\p{L}\\p{N}.,])";
// Between a number and its move there are spaces at most, never a line break: a number that ends
// a sentence does not number the first move of the next line.
const GAP = "[ \\t]*";
// "14." is White's move; "14...", "14..", "14…", "14. ..." and "14 ..." are Black's.
const NUMBER = `(\\d+)(${GAP}\\.${GAP}(?:\\.{2,3}|…)|${GAP}(?:\\.{2,3}|…)|\\.)`;

/**
 * A bare pawn push counts only right after a move number ("14. e4", "14...e5", "14... e5"):
 * anywhere else "e4" is far more often the name of a square.
 */
const NUMBERED_PUSH = new RegExp(
    `${BEFORE_NUMBER}${NUMBER}${GAP}([a-h][1-8])(?=[+#!?]*(?![\\p{L}\\p{N}=]))`,
    "gu",
);

/** The move number written right before a token: "14. ", "14...", "14… ", "14. ...". */
const NUMBER_BEFORE = new RegExp(`${BEFORE_NUMBER}${NUMBER}${GAP}$`, "u");

/**
 * "The game turned on move 6. Kxf7 was forced": after the word for "move" a number ends a
 * sentence, it does not number the move that follows. (The languages the coach is offered in
 * that put the word before the number.)
 */
const AFTER_MOVE_WORD =
    /(?<![\p{L}\p{N}])(?:moves?|coups?|zuge?|jugadas?|movimientos?|mossa|lance|jogada|ruchu?|trekk|hamle|ход[уе]?|хід|ході)[ \t]+$/iu;

/** A move number names the side: "14." is White's move, "14..." and "14…" are Black's. */
interface MoveNumber {
    fullmoves: number;
    black: boolean;
}

interface FoundToken {
    index: number;
    token: string;
    number: MoveNumber | null;
}

function readNumber(digits: string, dots: string): MoveNumber {
    return { fullmoves: Number(digits), black: dots !== "." };
}

/** The move number that ends `before`, when it is one. */
function numberAtEnd(before: string): MoveNumber | null {
    const match = NUMBER_BEFORE.exec(before);
    if (match === null || AFTER_MOVE_WORD.test(before.slice(0, match.index))) return null;
    return readNumber(match[1], match[2]);
}

function normaliseCastling(token: string): string {
    if (token === "0-0-0") return "O-O-O";
    if (token === "0-0") return "O-O";
    return token;
}

/** Move-like tokens in free text, suffixes stripped, "0-0" normalised to "O-O", de-duplicated in order of appearance. */
export function extractMoveTokens(text: string): string[] {
    return [...new Set(findMoveTokens(text).map((f) => f.token))];
}

/** Every occurrence, in order, with the move number written right before it. */
function findMoveTokens(text: string): FoundToken[] {
    const found: FoundToken[] = [];
    for (const match of text.matchAll(MOVE_TOKEN)) {
        found.push({
            index: match.index,
            token: normaliseCastling(match[0]),
            number: numberAtEnd(text.slice(0, match.index)),
        });
    }
    for (const match of text.matchAll(NUMBERED_PUSH)) {
        if (AFTER_MOVE_WORD.test(text.slice(0, match.index))) continue;
        found.push({
            index: match.index + match[0].length - match[3].length,
            token: match[3],
            number: readNumber(match[1], match[2]),
        });
    }
    found.sort((a, b) => a.index - b.index);
    return found;
}

/**
 * Loose identity of a move for comparison. Castling → "O-O" / "O-O-O"; piece moves → piece letter
 * + destination ("Nbd2", "Nxd2+", "N1d2" → "Nd2"); pawn moves → destination + promotion
 * ("exd5" → "d5", "e8=Q+" → "e8=Q").
 */
export function moveKey(san: string): string {
    const bare = san.trim().replace(/[+#!?]+$/, "");
    if (bare === "O-O-O" || bare === "0-0-0") return "O-O-O";
    if (bare === "O-O" || bare === "0-0") return "O-O";
    const piece = /^([KQRBN])[a-h]?[1-8]?[-x]?([a-h][1-8])$/.exec(bare);
    if (piece) return `${piece[1]}${piece[2]}`;
    const pawn = /^(?:[a-h][-x]?)?([a-h][1-8])(?:=?([QRBN]))?$/.exec(bare);
    if (pawn) return pawn[2] ? `${pawn[1]}=${pawn[2]}` : pawn[1];
    return bare;
}

export interface CommentCheck {
    /** The comment with its alternatives cleaned. */
    comment: CoachComment;
    /** Tokens from headline/explanation/kept ideas not backed by the data. */
    unverified: string[];
    /** As written by the model. */
    droppedAlternatives: string[];
}

/** An alternative as a model writes it, read tolerantly in the position before the move. */
function parseAlternative(pos: Chess, text: string): NormalMove | null {
    const attempts = [text, text.split(/\s+/)[0] ?? ""];
    for (const attempt of attempts) {
        const cleaned = normaliseCastling(
            attempt
                .trim()
                .replace(/^\d+\s*(?:\.+|…)\s*/, "")
                .replace(/[+#!?]+$/, ""),
        );
        if (cleaned === "") continue;
        const move = parseSan(pos, cleaned);
        if (move !== undefined && "from" in move) return move;
    }
    return null;
}

/** "Bc2" naming a bishop that stands on c2 is a piece, not a move. */
function namesStandingPiece(token: string, positions: Chess[]): boolean {
    const match = /^([KQRBN])([a-h][1-8])$/.exec(token);
    if (!match) return false;
    const role = charToRole(match[1]) as Role;
    const square = parseSquare(match[2]);
    if (square === undefined) return false;
    return positions.some((pos) => pos.board.getRole(square) === role);
}

function bare(san: string): string {
    return san.replace(/[+#!?]+$/, "");
}

function legalKeys(pos: Chess, into: Set<string>) {
    for (const move of legalMoves(pos)) into.add(moveKey(makeSan(pos, move)));
}

/**
 * The legality check behind a numbered token. Matching by `moveKey` alone ignores the side and the
 * position, so "6...Bd3" would pass on the strength of White's 8. Bd3 in some line. A token
 * numbered as the reviewed move must be legal in the position before it; one numbered as the
 * reply must be legal after the played move or after any other legal move, because the coach may
 * be talking about the reply to an alternative. Other numbers are not checked: those positions
 * depend on lines the text does not pin down.
 */
function numberedLegality(before: Chess) {
    const reviewed: MoveNumber = { fullmoves: before.fullmoves, black: before.turn === "black" };
    const reply: MoveNumber = reviewed.black
        ? { fullmoves: reviewed.fullmoves + 1, black: false }
        : { fullmoves: reviewed.fullmoves, black: true };
    let reviewedKeys: Set<string> | null = null;
    let replyKeys: Set<string> | null = null;
    const same = (a: MoveNumber, b: MoveNumber) =>
        a.fullmoves === b.fullmoves && a.black === b.black;
    return (token: string, number: MoveNumber | null): boolean => {
        if (number === null) return true;
        if (same(number, reviewed)) {
            if (reviewedKeys === null) {
                reviewedKeys = new Set();
                legalKeys(before, reviewedKeys);
            }
            return reviewedKeys.has(moveKey(token));
        }
        if (same(number, reply)) {
            if (replyKeys === null) {
                const keys = new Set<string>();
                for (const move of legalMoves(before)) {
                    const pos = before.clone();
                    pos.play(move);
                    legalKeys(pos, keys);
                }
                replyKeys = keys;
            }
            return replyKeys.has(moveKey(token));
        }
        return true;
    };
}

export function checkComment(
    comment: CoachComment,
    dossier: MoveDossier,
    extraKnown?: Iterable<string>,
): CommentCheck {
    const before = parsePosition(dossier.ply.fenBefore);
    const after = parsePosition(dossier.ply.fenAfter);
    const candidates = new Set(dossier.candidates.map(bare));

    const alternatives: CoachAlternative[] = [];
    const droppedAlternatives: string[] = [];
    for (const alternative of comment.alternatives) {
        const move = parseAlternative(before, alternative.move);
        if (move === null) {
            droppedAlternatives.push(alternative.move);
            continue;
        }
        // The played move offered as its own alternative is noise, not an invented move.
        if (makeUci(move) === dossier.ply.uci) continue;
        const san = makeSan(before, move);
        if (!candidates.has(bare(san))) {
            droppedAlternatives.push(alternative.move);
            continue;
        }
        if (alternatives.some((kept) => kept.move === san)) continue;
        alternatives.push({ move: san, idea: alternative.idea });
    }

    const known = new Set<string>();
    for (const san of dossier.knownMoves) known.add(moveKey(san));
    for (const san of extraKnown ?? []) known.add(moveKey(san));

    // Field by field: a number that ends the headline does not number the explanation's first move.
    const fields = [
        comment.headline,
        comment.explanation,
        ...alternatives.map((alternative) => alternative.idea),
    ];
    const legal = numberedLegality(before);
    const unverified: string[] = [];
    for (const { token, number } of fields.flatMap(findMoveTokens)) {
        if (unverified.includes(token)) continue;
        const backed = known.has(moveKey(token));
        // A move number makes the token a move, never the name of a standing piece.
        const standing = number === null && namesStandingPiece(token, [before, after]);
        if (!(backed || standing) || !legal(token, number)) unverified.push(token);
    }

    return {
        comment: { ...comment, alternatives },
        unverified,
        droppedAlternatives,
    };
}

/**
 * The move tokens of a game summary that nothing backs. `known` holds what the summary may name:
 * the moves and piece placements of the game (`SummaryDossier.knownMoves`) and the moves of the
 * request. Compared by `moveKey`, like the moves of a comment; a summary speaks about the whole
 * game, so no position pins a numbered move down and none is checked for legality.
 */
export function checkSummary(summary: GameSummary, known: Iterable<string>): string[] {
    const keys = new Set<string>();
    for (const san of known) keys.add(moveKey(san));
    const tokens = [summary.text, ...summary.takeaways].flatMap(extractMoveTokens);
    return [...new Set(tokens)].filter((token) => !keys.has(moveKey(token)));
}

const SQUARE = new RegExp(`${BEFORE}[a-h][1-8](?![\\p{L}\\p{N}])`, "gu");

/**
 * What a request text makes known, read more loosely than an answer: its move tokens and every
 * square it names. A headline quoted in the request may name a pawn move without its number
 * ("d4 was the way to open the centre"), and the summary then writes it with one ("5. d4").
 */
export function knownMoveTokens(request: string): string[] {
    return [...new Set([...extractMoveTokens(request), ...(request.match(SQUARE) ?? [])])];
}
