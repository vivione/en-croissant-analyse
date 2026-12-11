import type { Chess } from "chessops/chess";
import type { NormalMove, Role } from "chessops/types";
import { makeSquare, opposite, parseUci, roleToChar } from "chessops/util";
import {
    type EarlierCapture,
    type LineCause,
    type LineChange,
    type LostDefence,
    type CaptureVerdict,
    captureVerdict,
    isDefended,
    type MoveChanges,
    moveChanges,
    movedPieceSafety,
    type NewTarget,
    pieceActs,
    type PieceRef,
    type PieceSafety,
    type ReplyCaptures,
    reach,
    replyCaptures,
} from "./changes";
import { CLASS_ORDER, DOSSIER_LINE_PLIES, KEY_CLASSES } from "./constants";
import {
    capturedSquare,
    describeCapture,
    describeSacrifice,
    countWord,
    describeTerminal,
    formatSee,
    joinAnd,
    type MoveFacts,
    moveFacts,
    pieceAt,
    type PositionFacts,
    gameMinorHomes,
    positionFacts,
    sideName,
} from "./features";
import { getPly, parsePosition, terminalAt } from "./game";
import {
    type AnnotatedLine,
    annotateLine,
    countedFrom,
    evalWords,
    formatLine,
    type LineCapture,
    lineCaptures,
    numberedLine,
    tradeText,
} from "./lines";
import { type CaptureInfo, legalCaptures, moveGain } from "./material";
import { formatEval } from "./score";
import type {
    CoachEntry,
    CoachTier,
    Color,
    EngineScore,
    GameInfo,
    GameStats,
    MoveClass,
    MoveReview,
    PositionAnalysis,
    ProbeRecord,
    ReviewGame,
    ReviewPly,
    Terminal,
} from "./types";

/**
 * Version of the request format: raise it whenever the text a model receives changes in
 * substance (a section, a fact or a wording the model relies on), so that a model fine-tuned on
 * one version is served requests of that version.
 */
export const DOSSIER_VERSION = 3;

const MAX_CHANGES = 4;
/** Captures named per side in the Material line. */
const MAX_NAMED_CAPTURES = 3;
/** Defenders and attackers named for one piece that lost a defence. */
const MAX_NAMED_PIECES = 2;
const CONTINUATION_PLIES = 4;
const MAX_KEY_MOMENTS = 12;
const SERIES_STEP = 10;
const NO_LINE = "The engine has no line for this position.";

export interface MoveDossier {
    tier: CoachTier;
    language: string;
    perspective: Color | "both";
    info: GameInfo;
    /** Opening name of the game, when the book lookup found one. */
    opening: string | null;
    ply: ReviewPly;
    review: MoveReview;
    /** Search depth of the lines (from positions[ply-1].lines[0]). */
    depth: number | null;
    before: PositionFacts;
    move: MoveFacts;
    /**
     * Engine lines from the position before the move that are printed (deep: all, brief: the
     * first one, plus the played move's own line when it is listed).
     */
    bestLines: AnnotatedLine[];
    /** MultiPV rank of the played move among the lines of the position before it, null when not listed. */
    playedRank: number | null;
    /**
     * Canonical SAN (as in the line, with + / #) of the first move of every engine line of the
     * position before the move, best first: the only moves the coach may offer as alternatives.
     */
    candidates: string[];
    /** Engine's best play after the move, starting with the opponent's reply. Null when the move ends the game or there is no data. */
    reply: AnnotatedLine | null;
    /** Search depth of the reply line. */
    replyDepth: number | null;
    /** How the game ended at this move, when it did. */
    terminal: Terminal | null;
    /** What the move changes in who defends and attacks what (see changes.ts). */
    changes: MoveChanges;
    /** The bottom line on material in the engine's lines; null when the game ends or there is no line after the move. */
    material: MaterialFacts | null;
    /** The opponent's winning captures after the move, new ones split from earlier ones; null when the game ends. */
    replyCaptures: ReplyCaptures | null;
    /** The opponent's previous move. */
    previous: { text: string; classification: MoveClass | null } | null;
    /** The next plies actually played (numbered notation, at most 4 plies), "" at the end of the game. */
    continuation: string;
    /** Every move the engine data or the game backs, suffixes removed, de-duplicated (see 04-dossier.md). */
    knownMoves: string[];
    /** "it leaves the knight on b5 to be taken (cxb5)" when the move is a sacrifice. */
    sacrificeText: string | null;
    /**
     * What the first move of each of `bestLines` does, same order; null for the move played and
     * for the lines that get no such line (brief: every line but the first).
     */
    lineMoves: (LineMoveFacts | null)[];
    /** What the opponent's reply (the first move of `reply`) does; deep only, else null. */
    replyMove: LineMoveFacts | null;
    /**
     * For each of `replyCaptures.already`: what the engine's first choice does about it (see
     * `captureVerdict`). Null when the move played is the first choice, there is no line, or the
     * first choice gives check (the capture may only be delayed).
     */
    alreadyStopped: CaptureVerdict[] | null;
    /** Who attacks and defends the moved piece on its new square, when an enemy piece attacks it. */
    safety: PieceSafety | null;
}

/** What the first move of an engine line does, from the position before it (see changes.ts). */
export interface LineMoveFacts {
    /** "10. Qb5" */
    move: string;
    /**
     * `MoveFacts.text`, with "(the pawn was defended)" or "(... undefended)" after a capture: whether
     * the captured piece was defended on its square before the move (see `isDefended`).
     */
    text: string;
    /**
     * The square the piece lands on; null for castling and for a checkmate, where nothing else is
     * said of the piece.
     */
    to: string | null;
    /** Enemy pieces (king excluded) the moved piece attacks from `to`. */
    attacks: NewTarget[];
    /** The moved piece itself gives check from `to`. */
    checks: boolean;
    /** Own pieces it defends from `to`. */
    defends: PieceRef[];
    /** `replyCaptures(...).allowed` for this move, at most 2. */
    allowed: CaptureInfo[];
    /** False when the side to move was in check: `allowed` is then every winning capture after it. */
    compared: boolean;
}

/** Captures named in a "What ... does" line. */
const MAX_LINE_CAPTURES = 2;

/** `LineMoveFacts` of `uci` played from `fen`; null when it is not a legal move there. */
export function lineMoveFacts(fen: string, uci: string): LineMoveFacts | null {
    const pos: Chess = parsePosition(fen);
    const move = parseUci(uci);
    if (move === undefined || !("from" in move) || !pos.isLegal(move)) return null;
    const facts = moveFacts(pos, move);
    const after = pos.clone();
    after.play(move);
    let text = facts.text;
    if (facts.captured !== null) {
        const what = `capturing a ${facts.captured}${facts.enPassant ? " en passant" : ""}`;
        const defended = isDefended(pos.board, capturedSquare(pos, move));
        const state = defended ? "defended" : "undefended";
        text = text.replace(what, `${what} (the ${facts.captured} was ${state})`);
    }
    const listed = facts.castle === null && !facts.mate;
    const acts = listed ? pieceActs(after.board, move.to) : { attacks: [], defends: [] };
    const king = after.board.kingOf(after.turn);
    const checks = listed && king !== undefined && reach(after.board, move.to).has(king);
    const split = replyCaptures(pos, move);
    return {
        move: numberedLine(fen, [facts.san]),
        text,
        to: listed ? facts.to : null,
        attacks: acts.attacks,
        checks,
        defends: acts.defends,
        allowed: split.allowed.slice(0, MAX_LINE_CAPTURES),
        compared: split.compared,
    };
}

/** Material along one engine line, as the dossier shows it. */
export interface LineMaterial {
    /** Net change for the side that moved (pawn units), counted from `MaterialFacts.from`. */
    net: number;
    /** "ends in checkmate by White" / "gives White a forced mate (#3)"; null otherwise. */
    mate: string | null;
    /** False when captures go on right after the end of the line shown: no net is given then. */
    settled: boolean;
    captures: LineCapture[];
}

export interface MaterialFacts {
    /**
     * The first of the captures played just before the move ("12. Qxc8+"), when the previous ply
     * captured: the nets are counted from the position before it, so that taking back is not
     * counted as a gain. Null when the nets start at the position before the move.
     */
    from: string | null;
    /** The move played and the engine's line after it. */
    played: LineMaterial;
    /** The engine's first choice, when the move played is not that line. */
    best: (LineMaterial & { firstMove: string }) | null;
    playedIsFirst: boolean;
}

/** Plies looked back for captures that the material count starts from. */
const MAX_PRIOR_CAPTURES = 4;

/** The captures (or promotions) played on the plies just before `p`, oldest first. */
interface PriorCaptures {
    /** Numbered first move of the run, null when the previous ply did not capture. */
    from: string | null;
    /** The whole run, numbered ("15. Bxe5 dxe5"), "" when there is none. */
    moves: string;
    /** What they gained for `mover` (pawn units). */
    gain: number;
    captures: LineCapture[];
}

function priorCaptures(game: ReviewGame, p: number, mover: Color): PriorCaptures {
    let first = p;
    let gain = 0;
    while (first > 1 && p - first < MAX_PRIOR_CAPTURES) {
        const ply = getPly(game, first - 1);
        const g = moveGain(parsePosition(ply.fenBefore), parseUci(ply.uci) as NormalMove);
        if (g === 0) break;
        gain += ply.color === mover ? g : -g;
        first--;
    }
    if (first === p) return { from: null, moves: "", gain: 0, captures: [] };
    const start = getPly(game, first);
    const run = game.plies.slice(first - 1, p - 1);
    const uci = run.map((ply) => ply.uci);
    return {
        from: numberedLine(start.fenBefore, [start.san]),
        moves: numberedLine(
            start.fenBefore,
            run.map((ply) => ply.san),
        ),
        gain,
        captures: lineCaptures(start.fenBefore, uci),
    };
}

function lineMate(line: AnnotatedLine, fen: string): string | null {
    if (line.mateIn !== null && line.mateIn !== 0) {
        const winner = line.mateIn > 0 ? "White" : "Black";
        return line.endsInMate
            ? `ends in checkmate by ${winner}`
            : `gives ${winner} a forced mate (${line.evalText})`;
    }
    if (!line.endsInMate) return null;
    const start = parsePosition(fen).turn;
    const last = line.san.length % 2 === 1 ? start : opposite(start);
    return `ends in checkmate by ${sideName(last)}`;
}

function materialFacts(
    ply: ReviewPly,
    prior: PriorCaptures,
    ownGain: number,
    facts: MoveFacts,
    reply: AnnotatedLine,
    first: AnnotatedLine | null,
    playedRank: number | null,
): MaterialFacts {
    const own: LineCapture[] =
        facts.captured !== null || facts.promotion !== null
            ? [
                  {
                      color: ply.color,
                      captured: facts.captured,
                      promotion: facts.promotion,
                      move: numberedLine(ply.fenBefore, [ply.san]),
                  },
              ]
            : [];
    const played: LineMaterial = {
        net: prior.gain + ownGain + reply.materialDelta,
        mate: lineMate(reply, ply.fenAfter),
        settled: reply.settled,
        captures: [...prior.captures, ...own, ...lineCaptures(ply.fenAfter, reply.uci)],
    };
    const best =
        playedRank !== 1 && first !== null
            ? {
                  net: prior.gain + first.materialDelta,
                  mate: lineMate(first, ply.fenBefore),
                  settled: first.settled,
                  captures: [...prior.captures, ...lineCaptures(ply.fenBefore, first.uci)],
                  firstMove: numberedLine(ply.fenBefore, [first.firstMove]),
              }
            : null;
    return { from: prior.from, played, best, playedIsFirst: playedRank === 1 };
}

/** SAN without check, mate and annotation suffixes. */
function bareSan(san: string): string {
    return san.replace(/[+#!?]+$/, "");
}

export function buildMoveDossier(args: {
    game: ReviewGame;
    positions: (PositionAnalysis | null)[];
    moves: (MoveReview | null)[];
    ply: number;
    tier: CoachTier;
    language: string;
    perspective: Color | "both";
    opening: string | null;
}): MoveDossier {
    const { game, positions, moves, ply: p, tier } = args;
    const ply = getPly(game, p);
    const review = moves[p];
    const beforeAnalysis = positions[p - 1];
    if (!review) throw new Error(`No review for ply ${p}`);
    if (!beforeAnalysis) throw new Error(`No analysis of the position before ply ${p}`);
    const afterAnalysis = positions[p] ?? null;
    const mover = ply.color;

    const beforePos = parsePosition(ply.fenBefore);
    const move = parseUci(ply.uci) as NormalMove;
    const facts = moveFacts(beforePos, move);
    const before = positionFacts(beforePos, gameMinorHomes(game, p));

    const lines = beforeAnalysis.lines;
    const playedLine = lines.find((line) => line.uci[0] === ply.uci);
    const playedRank = playedLine ? playedLine.multipv : null;
    const settle = { settle: true };
    const prior = priorCaptures(game, p, mover);
    const tierLines = lines.map((line) =>
        annotateLine(ply.fenBefore, line, mover, DOSSIER_LINE_PLIES[tier], settle),
    );
    // The lines' own material phrases count from where the Material line does.
    const fromPrior = `${prior.moves} (played just before)`;
    const bestLines = (
        tier === "deep"
            ? tierLines
            : tierLines.filter((line, i) => i === 0 || line.multipv === playedRank)
    ).map((line) =>
        prior.from !== null && prior.gain !== 0
            ? countedFrom(line, mover, prior.gain, fromPrior)
            : line,
    );

    const terminal = afterAnalysis?.terminal ?? terminalAt(game, p);
    const replySource = terminal === null ? (afterAnalysis?.lines[0] ?? null) : null;
    const replyLine = replySource
        ? annotateLine(ply.fenAfter, replySource, mover, DOSSIER_LINE_PLIES[tier], settle)
        : null;
    const ownGain = moveGain(beforePos, move);

    const split = terminal === null ? replyCaptures(beforePos, move) : null;
    const material = replyLine
        ? materialFacts(ply, prior, ownGain, facts, replyLine, tierLines[0] ?? null, playedRank)
        : null;
    const replyOffset = prior.gain + ownGain;
    const playedText = numberedLine(ply.fenBefore, [ply.san]);
    let replyScope = `${playedText} (the move played)`;
    if (prior.from !== null) {
        replyScope =
            ownGain !== 0 ? `${prior.moves} (played just before) and ${replyScope}` : fromPrior;
    }
    const reply =
        replyLine !== null && (replyOffset !== 0 || (prior.from !== null && ownGain !== 0))
            ? countedFrom(replyLine, mover, replyOffset, replyScope)
            : replyLine;

    const previousPly = p >= 2 ? game.plies[p - 2] : null;
    const previous = previousPly
        ? {
              text: numberedLine(previousPly.fenBefore, [previousPly.san]),
              classification: moves[p - 1]?.classification ?? null,
          }
        : null;
    // What the first move of each line does: every engine line's, so that the moves those lines
    // name are known whatever the tier prints.
    const firstMoves = lines.map((line) =>
        line.uci.length > 0 ? lineMoveFacts(ply.fenBefore, line.uci[0]) : null,
    );
    const replyFirst =
        replySource !== null && replySource.uci.length > 0
            ? lineMoveFacts(ply.fenAfter, replySource.uci[0])
            : null;
    const lineMoves = bestLines.map((line, i) => {
        if (line.multipv === playedRank || (tier === "brief" && i > 0)) return null;
        return firstMoves[lines.findIndex((l) => l.multipv === line.multipv)] ?? null;
    });

    const continuation = numberedLine(
        ply.fenAfter,
        game.plies.slice(p, p + CONTINUATION_PLIES).map((next) => next.san),
    );

    // The list is the same for both tiers: it is built from the deep-length lines and every list,
    // whether or not this tier prints it.
    const known = new Set<string>();
    const add = (san: string) => {
        const bare = bareSan(san);
        if (bare !== "") known.add(bare);
    };
    game.plies.forEach((played) => add(played.san));
    for (const line of lines) {
        annotateLine(ply.fenBefore, line, mover, DOSSIER_LINE_PLIES.deep, settle).san.forEach(add);
    }
    if (replySource) {
        annotateLine(ply.fenAfter, replySource, mover, DOSSIER_LINE_PLIES.deep, settle).san.forEach(
            add,
        );
    }
    const listed = split
        ? [
              ...split.allowed.slice(0, MAX_CHANGES),
              ...split.takeBack.slice(0, MAX_CHANGES),
              ...split.already
                  .slice(0, MAX_CHANGES)
                  .flatMap((e) => (e.earlier ? [e.capture, e.earlier] : [e.capture])),
          ]
        : [];
    // The opponent's best captures after the move, as version 1 listed them, stay known.
    const afterCaptures =
        terminal === null ? legalCaptures(parsePosition(ply.fenAfter)).slice(0, MAX_CHANGES) : [];
    for (const list of [before.captures, before.enPrise, listed, afterCaptures]) {
        list.forEach((capture) => add(capture.san));
    }
    before.checks.forEach(add);
    for (const first of [...firstMoves, replyFirst]) {
        first?.allowed.forEach((capture) => add(capture.san));
    }
    if (facts.sacrifice) add(facts.sacrifice.capture.san);

    // No verdict after a first choice that gives check: the capture may only be delayed.
    const firstUci = playedRank !== 1 ? lines[0]?.uci[0] : undefined;
    const firstMove = firstUci !== undefined ? parseUci(firstUci) : undefined;
    const firstFacts =
        firstMove !== undefined && "from" in firstMove && beforePos.isLegal(firstMove)
            ? moveFacts(beforePos, firstMove)
            : null;
    const alreadyStopped =
        split !== null && firstFacts !== null && !firstFacts.check
            ? split.already.map((e) =>
                  captureVerdict(
                      beforePos,
                      firstMove as NormalMove,
                      e.movedFrom ?? capturedSquare(parsePosition(ply.fenAfter), e.capture.move),
                  ),
              )
            : null;

    return {
        tier,
        language: args.language,
        perspective: args.perspective,
        info: game.info,
        opening: args.opening,
        ply,
        review,
        depth: lines[0]?.depth ?? null,
        before,
        move: facts,
        bestLines,
        playedRank,
        candidates: lines.map((line) => line.san[0]),
        reply,
        replyDepth: reply ? (replySource?.depth ?? null) : null,
        terminal,
        changes: moveChanges(beforePos, move),
        material,
        replyCaptures: split,
        previous,
        continuation,
        knownMoves: [...known],
        sacrificeText: facts.sacrifice ? describeSacrifice(beforePos, move, facts.sacrifice) : null,
        lineMoves,
        replyMove: tier === "deep" && reply !== null ? replyFirst : null,
        alreadyStopped,
        safety: movedPieceSafety(beforePos, move),
    };
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

const MAX_HEADER_TEXT = 80;

/**
 * A header value as the model reads it: "?" and blanks are unknown, and whatever a PGN carries
 * stays one line of a sensible length (a name is not a place for line breaks or for a text that
 * every request would repeat).
 */
function knownText(value: string | null | undefined): string | null {
    if (typeof value !== "string") return null;
    const text = value.replace(/\s+/g, " ").trim();
    if (text === "" || text === "?") return null;
    return text.length > MAX_HEADER_TEXT
        ? `${text.slice(0, MAX_HEADER_TEXT - 1).trimEnd()}…`
        : text;
}

function knownRating(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? Math.round(value)
        : null;
}

const RESULTS = new Set(["1-0", "0-1", "1/2-1/2"]);

/** "White: alice (1520) - Black: bob (1498) - Result: 1-0"; null when nothing is known. */
function playersLine(info: GameInfo): string | null {
    const side = (color: Color, name: string | null, rating: number | null) =>
        `${sideName(color)}${name !== null ? `: ${name}` : ""}${rating !== null ? ` (${rating})` : ""}`;
    const white = knownText(info.white);
    const black = knownText(info.black);
    const whiteElo = knownRating(info.whiteElo);
    const blackElo = knownRating(info.blackElo);
    const result = knownText(info.result);
    const hasResult = result !== null && RESULTS.has(result);
    if (white === null && black === null && whiteElo === null && blackElo === null && !hasResult) {
        return null;
    }
    const parts = [side("white", white, whiteElo), side("black", black, blackElo)];
    if (hasResult) parts.push(`Result: ${result}`);
    return parts.join(" - ");
}

function readerLine(perspective: Color | "both"): string {
    if (perspective === "both") {
        return "Reader: neutral. Name the two sides by their colour, in the language of the answer.";
    }
    const me = sideName(perspective);
    const them = sideName(perspective === "white" ? "black" : "white");
    return `Reader: played ${me}. Say "you" for ${me}'s moves and "your opponent" for ${them}'s.`;
}

function percent(value: number): string {
    return `${Math.round(value)}%`;
}

function gradeText(grade: MoveClass | null): string {
    return grade ?? "not graded";
}

function evalOrMissing(score: EngineScore | null): string {
    return score ? formatEval(score) : "not analysed";
}

/** "-3.00 (Black is winning)"; with `when`, "-3.00 before (Black is winning)". */
function evalWithWords(score: EngineScore, when = ""): string {
    return `${formatEval(score)}${when !== "" ? ` ${when}` : ""} (${evalWords(score)})`;
}

function moveUnderReview(d: MoveDossier): string[] {
    const { ply, review, move } = d;
    const mover = sideName(ply.color);
    const played = numberedLine(ply.fenBefore, [ply.san]);
    let role = "";
    if (d.perspective !== "both") {
        role = d.perspective === ply.color ? " (the reader)" : " (the reader's opponent)";
    }
    const out = [
        "MOVE UNDER REVIEW",
        `${played} - played by ${mover}${role}`,
        `What it is: ${move.text}${d.sacrificeText ? `; ${d.sacrificeText}` : ""}`,
        `Engine grade: ${gradeText(review.classification)}`,
    ];
    const opening = knownText(review.opening);
    if (review.classification === "book" && opening !== null) {
        out.push(`Opening position reached: ${opening}`);
    }

    const chancesHead = `Winning chances for ${mover}${role}:`;
    const evalHead = "Evaluation (White's point of view):";
    const before = review.evalBefore;
    const after = review.evalAfter;
    const known = review.winBefore !== null && review.winAfter !== null;
    const lossText =
        review.loss !== null ? ` (expected-points loss ${review.loss.toFixed(2)})` : "";
    const normalChances = () =>
        `${chancesHead} ${percent(review.winBefore as number)} with the best move, ${percent(review.winAfter as number)} after ${played}${lossText}`;
    const keptChances = () =>
        `${chancesHead} ${percent(review.winBefore as number)} (the move played keeps the engine's evaluation)`;

    if (move.mate || d.terminal === "checkmate") {
        out.push(`${chancesHead} the move is checkmate.`);
        out.push(`${evalHead} ${evalOrMissing(before)} before, after: checkmate`);
    } else if (d.terminal !== null) {
        if (known) out.push(review.playedIsBest ? keptChances() : normalChances());
        out.push(
            `${evalHead} ${evalOrMissing(before)} before, after: ${describeTerminal(d.terminal)}`,
        );
    } else if (review.playedIsBest) {
        if (review.winBefore !== null) out.push(keptChances());
        out.push(before ? `${evalHead} ${evalWithWords(before)}` : "Evaluation: not analysed");
    } else {
        if (known) out.push(normalChances());
        if (before === null && after === null) {
            out.push("Evaluation: not analysed");
        } else if (after === null) {
            out.push(
                `${evalHead} ${formatEval(before as EngineScore)} before, after: not analysed`,
            );
        } else {
            const from = before !== null ? evalWithWords(before, "before") : "not analysed before";
            out.push(`${evalHead} ${from}, ${evalWithWords(after, "after")}`);
        }
    }

    const best = d.bestLines[0];
    if (best) {
        out.push(
            d.playedRank === 1
                ? "The move played is the engine's first choice."
                : `Engine's first choice: ${numberedLine(ply.fenBefore, [best.firstMove])}`,
        );
    }
    return out;
}

function listWithMore(items: string[], total: number): string {
    const more = total - items.length;
    return more > 0 ? `${items.join(", ")}, and ${more} more` : items.join(", ");
}

function positionSection(d: MoveDossier): string[] {
    const f = d.before;
    const deep = d.tier === "deep";
    const side = sideName(f.turn);
    const other = sideName(f.turn === "white" ? "black" : "white");
    const out = [
        `POSITION BEFORE THE MOVE (${side} to move)`,
        `FEN: ${f.fen}`,
        `White: ${f.pieces.white}`,
        `Black: ${f.pieces.black}`,
        f.materialText,
    ];
    if (f.inCheck) out.push(`${side} is in check.`);
    if (deep) {
        const captures =
            f.captures.length > 0
                ? listWithMore(f.captures.map(describeCapture), f.captureCount)
                : "none";
        out.push(`Captures available to ${side}: ${captures}`);
        if (f.checks.length > 0) {
            out.push(`Checks available to ${side}: ${listWithMore(f.checks, f.checkCount)}`);
        }
        if (f.enPrise.length > 0) {
            const items = f.enPrise.map((c) => {
                const square = c.move.to;
                const label =
                    c.victim === "pawn"
                        ? `pawn on ${makeSquare(square)}`
                        : pieceAt(c.victim, square);
                return `${label} (${c.san}, wins ${c.see})`;
            });
            out.push(
                `${side} pieces ${other} could win if it were ${other}'s move: ${items.join(", ")}`,
            );
        }
    }
    if ((deep || d.review.classification === "book") && f.structure.length > 0) {
        out.push(`Structure: ${f.structure.join("; ")}`);
    }
    return out;
}

/**
 * "White's winning chances 14%, better than the move played (9%)": the mover's chances after a
 * line of the position before the move, compared with the move played when its own are known.
 */
function lineChances(d: MoveDossier, line: AnnotatedLine): string {
    const head = `${sideName(d.ply.color)}'s winning chances ${line.win}%`;
    if (line.multipv === d.playedRank) return `${head}, the move played`;
    // The move played has one number in the request: its own line's, when that line is printed.
    const own = d.bestLines.find((l) => l.multipv === d.playedRank);
    if (own === undefined && d.review.winAfter === null) return head;
    const played = own !== undefined ? own.win : Math.round(d.review.winAfter as number);
    const diff = line.win - played;
    let verdict = "about the same as";
    if (diff >= 3) verdict = "better than";
    else if (diff <= -3) verdict = "worse than";
    return `${head}, ${verdict} the move played (${played}%)`;
}

/** "   What 10. Qb5 does: queen from b7 to b5. From b5 it attacks: ... It defends: ..." */
export function lineMoveText(facts: LineMoveFacts, opponent: string): string {
    const parts = [`   What ${facts.move} does: ${facts.text}.`];
    if (facts.to !== null) {
        const attacks = facts.attacks.map(
            (t) => `${pieceName(t.piece)} (${t.defended ? "defended" : "undefended"})`,
        );
        parts.push(
            attacks.length > 0
                ? `From ${facts.to} it attacks: ${capped(attacks)}.`
                : `From ${facts.to} it attacks no piece${facts.checks ? " besides the king" : ""}.`,
        );
        if (facts.defends.length > 0) {
            parts.push(`It defends: ${capped(facts.defends.map(pieceName))}.`);
        }
    }
    if (facts.allowed.length > 0) {
        const head = facts.compared
            ? `${opponent} captures made possible by it`
            : `${opponent} captures after it`;
        parts.push(`${head}: ${facts.allowed.map((c) => localCapture(c)).join(", ")}.`);
    }
    return parts.join(" ");
}

function bestMovesSection(d: MoveDossier): string[] {
    const depth = d.depth !== null ? ` (depth ${d.depth})` : "";
    const out = [`ENGINE'S BEST MOVES IN THAT POSITION${depth}`];
    if (d.bestLines.length === 0) {
        out.push(NO_LINE);
        return out;
    }
    const anyMate = d.bestLines.some((line) => line.score.type === "mate");
    const opponent = sideName(opposite(d.ply.color));
    d.bestLines.forEach((line, i) => {
        const noMate = anyMate && line.score.type !== "mate" ? ", no forced mate in this line" : "";
        const words = `${evalWords(line.score)}${noMate}`;
        out.push(formatLine(line, line.multipv, words, lineChances(d, line)));
        const facts = d.lineMoves[i] ?? null;
        if (facts !== null) out.push(lineMoveText(facts, opponent));
    });
    if (d.playedRank !== null) {
        out.push(`The move played is line ${d.playedRank}.`);
    } else {
        const played = numberedLine(d.ply.fenBefore, [d.ply.san]);
        out.push(`The move played, ${played}, is not among these lines.`);
    }
    return out;
}

function afterSection(d: MoveDossier): string[] {
    const depth = d.reply && d.replyDepth !== null ? `, depth ${d.replyDepth}` : "";
    const out = [`AFTER THE MOVE PLAYED (engine's best play for both sides${depth})`];
    if (d.terminal !== null) {
        out.push(`The game ends here: ${describeTerminal(d.terminal)}.`);
        return out;
    }
    out.push(d.reply ? formatLine(d.reply, null) : NO_LINE);
    if (d.replyMove !== null) out.push(lineMoveText(d.replyMove, sideName(d.ply.color)));
    return out;
}

// ---------------------------------------------------------------------------------------------
// What the move changes
// ---------------------------------------------------------------------------------------------

function capitalise(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "the knight on b1" */
function pieceName(piece: PieceRef): string {
    return `the ${piece.role} on ${makeSquare(piece.square)}`;
}

function capped(items: string[], separator = ", "): string {
    const shown = items.slice(0, MAX_CHANGES);
    const more = items.length - shown.length;
    return more > 0
        ? `${shown.join(separator)}${separator}and ${more} more`
        : shown.join(separator);
}

/** "a pawn (3. Nxe5)", "two pawns (21... Rxb2, 22... Nxh3) and a rook (25... Nxb2)" */
function counted(items: { role: Role; move: string }[]): string {
    const groups = new Map<Role, string[]>();
    for (const { role, move } of items) groups.set(role, [...(groups.get(role) ?? []), move]);
    return joinAnd(
        [...groups].map(([role, moves]) =>
            moves.length === 1
                ? `a ${role} (${moves[0]})`
                : `${countWord(moves.length)} ${role}s (${moves.join(", ")})`,
        ),
    );
}

/**
 * "White takes a pawn (3. Nxe5); Black takes a pawn (5... Qxe4+)", sides in order of their first
 * capture, at most three moves named per side.
 */
function capturesText(captures: LineCapture[]): string {
    const order: Color[] = [];
    for (const c of captures) if (!order.includes(c.color)) order.push(c.color);
    return order
        .map((color) => {
            const all = captures.filter((c) => c.color === color);
            const mine = all.slice(0, MAX_NAMED_CAPTURES);
            const takes = mine.flatMap((c) =>
                c.captured ? [{ role: c.captured, move: c.move }] : [],
            );
            const promotes = mine.flatMap((c) =>
                c.promotion ? [{ role: c.promotion, move: c.move }] : [],
            );
            const parts: string[] = [];
            if (takes.length > 0) parts.push(`takes ${counted(takes)}`);
            if (promotes.length > 0) parts.push(`promotes to ${counted(promotes)}`);
            const more = all.length - mine.length;
            const rest =
                more > 0 ? `, and ${more} more ${more === 1 ? "capture" : "captures"}` : "";
            return `${sideName(color)} ${parts.join(" and ")}${rest}`;
        })
        .join("; ");
}

/**
 * "; in short, Black wins a queen for a rook" (`tradeText` of the captures), or "" when there is
 * none or `capturesText` does not name every capture ("and 1 more capture").
 */
function inShort(captures: LineCapture[]): string {
    for (const color of ["white", "black"] as Color[]) {
        if (captures.filter((c) => c.color === color).length > MAX_NAMED_CAPTURES) return "";
    }
    const trade = tradeText(captures);
    return trade !== null ? `; in short, ${trade}` : "";
}

function netText(net: number, mover: string): string {
    if (net === 0) return "nothing is won or lost";
    return net > 0 ? `${mover} gains ${net} in material` : `${mover} loses ${-net} in material`;
}

/**
 * One sentence (lower case, without the final period) on one line's material: `head` names the
 * moves counted, `lineName` the engine's line alone (the subject when it ends in mate).
 */
function lineMaterialText(
    head: string,
    lineName: string,
    line: LineMaterial,
    mover: string,
): string {
    if (line.mate !== null) return `${lineName} ${line.mate}`;
    if (!line.settled) {
        return `in ${head}, captures go on after the last move shown, so no count is given`;
    }
    const captures =
        line.captures.length > 0 ? `: ${capturesText(line.captures)}${inShort(line.captures)}` : "";
    return `in ${head}, ${netText(line.net, mover)}${captures}`;
}

/** A1: the bottom line on material, for the side that moved. */
function materialText(d: MoveDossier): string | null {
    const m = d.material;
    if (m === null) return null;
    const mover = sideName(d.ply.color);
    const label = m.from !== null ? `Material, counted from before ${m.from}:` : "Material:";
    const playedHead = m.playedIsFirst
        ? "the move played (the engine's first choice) and the engine's line after it"
        : "the move played and the engine's line after it";
    const bestHead = m.best ? `the engine's first choice (${m.best.firstMove}) and its line` : null;
    const level = (line: LineMaterial) => line.mate === null && line.settled && line.net === 0;
    if (level(m.played) && (m.best === null || level(m.best))) {
        const where =
            m.played.captures.length > 0
                ? `, where ${capturesText(m.played.captures)}${inShort(m.played.captures)}`
                : "";
        const either = bestHead !== null ? ` Nothing is won or lost in ${bestHead} either.` : "";
        return `${label} nothing is won or lost in ${playedHead}${where}.${either}`;
    }
    const sentences = [
        lineMaterialText(playedHead, "the engine's line after the move played", m.played, mover),
    ];
    if (m.best !== null && bestHead !== null) {
        const bestLine = `the line of the engine's first choice (${m.best.firstMove})`;
        sentences.push(capitalise(lineMaterialText(bestHead, bestLine, m.best, mover)));
    }
    const mate =
        m.played.mate !== null || m.best?.mate != null
            ? " Material does not decide a line that ends in mate."
            : "";
    return `${label} ${sentences.join(". ")}.${mate}`;
}

/** "the knight on c6 and the king on e8", "the knight on c6, the king on e8 and 2 more" */
function fewPieces(pieces: PieceRef[]): string {
    const shown = pieces.slice(0, MAX_NAMED_PIECES).map(pieceName);
    const more = pieces.length - shown.length;
    return more > 0 ? `${shown.join(", ")} and ${more} more` : joinAnd(shown);
}

const DID_NOT_DECIDE = "it could already be won before the move, so this defence did not decide it";

/** `already`: squares of pieces the opponent could already win before the move. */
function lostDefenceText(lost: LostDefence, already: Set<number>): string {
    const status: string[] = [];
    status.push(
        lost.defenders.length > 0
            ? `still defended by ${fewPieces(lost.defenders)}`
            : "now undefended",
    );
    status.push(
        lost.attackers.length > 0 ? `attacked by ${fewPieces(lost.attackers)}` : "not attacked",
    );
    if (already.has(lost.piece.square)) status.push(DID_NOT_DECIDE);
    return `${pieceName(lost.piece)} (${status.join("; ")})`;
}

/** A2 and A3: the moved piece. */
function movedPieceLines(d: MoveDossier): string[] {
    const m = d.changes.moved;
    if (m === null) return [];
    const deep = d.tier === "deep";
    const from = makeSquare(m.before.square);
    const to = makeSquare(m.after.square);
    const was = `the ${m.before.role}`;
    // A promoted pawn is named with what it became, so that "no longer" is about the new piece.
    const name = m.before.role === m.after.role ? was : `${was} (now a ${m.after.role})`;
    const out: string[] = [];
    const lostSquares = new Set(m.lost.map((lost) => lost.piece.square));
    const kept = m.defended.filter((piece) => !lostSquares.has(piece.square)).map(pieceName);
    if (m.defended.length === 0) {
        if (deep) {
            out.push(`From ${from} ${was} defended no piece, so the move gives up no defence.`);
        }
    } else if (m.lost.length > 0) {
        const already = new Set(
            (d.replyCaptures?.already ?? []).map((e) =>
                capturedSquare(parsePosition(d.ply.fenAfter), e.capture.move),
            ),
        );
        const lost = capped(
            m.lost.map((l) => lostDefenceText(l, already)),
            "; ",
        );
        const still = deep && kept.length > 0 ? ` It still defends ${joinAnd(kept)}.` : "";
        out.push(`${capitalise(name)} no longer defends: ${lost}.${still}`);
    } else if (deep) {
        out.push(
            `${capitalise(name)} gives up no defence: from ${to} it still defends ${joinAnd(kept)}.`,
        );
    }
    if (!deep) return out;
    const after = `the ${m.after.role}`;
    if (m.newDefends.length > 0) {
        const verb = m.defended.length > 0 ? "now also defends" : "now defends";
        out.push(`From ${to} ${after} ${verb}: ${capped(m.newDefends.map(pieceName))}.`);
    }
    if (m.newAttacks.length > 0) {
        const items = m.newAttacks.map(
            (t) => `${pieceName(t.piece)} (${t.defended ? "defended" : "undefended"})`,
        );
        out.push(`From ${to} ${after} now attacks: ${capped(items)}.`);
    }
    if (d.safety !== null) {
        const defence =
            d.safety.defenders.length > 0
                ? `defended by ${fewPieces(d.safety.defenders)}`
                : "not defended";
        out.push(
            `On ${to} ${after} is attacked by ${fewPieces(d.safety.attackers)} and ${defence}.`,
        );
    }
    return out;
}

function causeText(cause: LineCause | null): string {
    if (cause === null) return "";
    switch (cause.kind) {
        case "opened":
            return ` (the line through ${makeSquare(cause.square)} is open now)`;
        case "unpinned":
            return " (no longer pinned)";
        case "blocked":
            return ` (blocked by ${pieceName(cause.by)})`;
        case "pinned":
            return " (now pinned to its king)";
    }
}

function lineChangeList(changes: LineChange[], verb: string): string {
    return capped(
        changes.map(
            (c) => `${pieceName(c.piece)} ${verb} ${pieceName(c.target)}${causeText(c.cause)}`,
        ),
        "; ",
    );
}

/** A4: the other pieces' lines through the squares of the move (deep only). */
function otherPieceLines(d: MoveDossier): string[] {
    const c = d.changes;
    const mover = sideName(d.ply.color);
    const opponent = sideName(opposite(d.ply.color));
    const out: string[] = [];
    if (c.newAttacks.length > 0) {
        out.push(
            `New attacks by other ${mover} pieces: ${lineChangeList(c.newAttacks, "now attacks")}.`,
        );
    }
    // An attack on a piece the moved piece stopped defending is already named there.
    const named = new Set(
        (c.moved?.lost ?? []).flatMap((lost) =>
            lost.attackers.map((a) => `${a.square}-${lost.piece.square}`),
        ),
    );
    const exposed = c.exposed.filter((e) => !named.has(`${e.piece.square}-${e.target.square}`));
    if (exposed.length > 0) {
        out.push(
            `New attacks on other ${mover} pieces: ${lineChangeList(exposed, "now attacks")}.`,
        );
    }
    if (c.lostDefences.length > 0) {
        out.push(
            `Defences lost by other ${mover} pieces: ${lineChangeList(c.lostDefences, "no longer defends")}.`,
        );
    }
    if (c.stoppedAttacks.length > 0) {
        out.push(
            `${opponent} attacks that stop: ${lineChangeList(c.stoppedAttacks, "no longer attacks")}.`,
        );
    }
    return out;
}

/** "Nxe5 (knight takes pawn; exchange on e5 alone: +1)": the number is for that one square. */
function localCapture(capture: CaptureInfo, notes: string[] = []): string {
    const square = makeSquare(capture.move.to);
    const exchange = `exchange on ${square} alone: ${formatSee(capture.see)}`;
    return `${capture.san} (${[`${capture.attacker} takes ${capture.victim}`, exchange, ...notes].join("; ")})`;
}

/** `verdict`: what the engine's first choice (`first`, "30. Re1") does about it, when known. */
function earlierText(
    e: EarlierCapture,
    first: string | null,
    verdict: CaptureVerdict | null,
): string {
    const notes: string[] = [];
    if (e.movedFrom !== null) {
        notes.push(`the ${e.capture.victim} could already be won on ${makeSquare(e.movedFrom)}`);
    }
    if (e.earlier !== null) notes.push(`before the move: ${e.earlier.san}`);
    if (first !== null && verdict !== null) {
        const does = verdict === "trades" ? "trades it off" : `${verdict} it`;
        notes.push(`the engine's first choice ${first} ${does}`);
    }
    return localCapture(e.capture, notes);
}

/** A5: the opponent's winning captures, new ones apart from those that were already there. */
function replyCaptureLines(d: MoveDossier): string[] {
    const split = d.replyCaptures;
    if (split === null) return [];
    const opponent = sideName(opposite(d.ply.color));
    const deep = d.tier === "deep";
    // Only captures that come out ahead on their square are listed; the number given with each
    // is for the exchange on that square alone.
    const out: string[] = [];
    if (!split.compared) {
        if (split.allowed.length > 0) {
            out.push(
                `${opponent} captures after the move: ${capped(split.allowed.map((c) => localCapture(c)))}`,
            );
        }
    } else {
        const made = `${opponent} captures made possible or bigger by the move`;
        if (split.allowed.length > 0) {
            out.push(`${made}: ${capped(split.allowed.map((c) => localCapture(c)))}`);
        } else if (deep && split.already.length > 0) {
            out.push(`${made}: none`);
        }
        if (deep && split.already.length > 0) {
            const best = d.bestLines[0];
            const first =
                d.alreadyStopped !== null && best !== undefined
                    ? numberedLine(d.ply.fenBefore, [best.firstMove])
                    : null;
            const items = split.already.map((e, i) =>
                earlierText(e, first, d.alreadyStopped?.[i] ?? null),
            );
            out.push(`Already possible before the move, so not caused by it: ${capped(items)}`);
        }
    }
    if (deep && split.takeBack.length > 0) {
        const square = makeSquare(split.takeBack[0].move.to);
        const items = split.takeBack.map((c) => `${c.san} (${c.attacker} takes ${c.victim})`);
        out.push(`${opponent} can take back on ${square}: ${capped(items)}`);
    }
    return out;
}

function changesSection(d: MoveDossier): string[] {
    const lines: string[] = [];
    const material = materialText(d);
    if (material !== null) lines.push(material);
    lines.push(...movedPieceLines(d));
    if (d.tier === "deep") lines.push(...otherPieceLines(d));
    lines.push(...replyCaptureLines(d));
    return lines.length > 0
        ? ["WHAT THE MOVE CHANGES (computed from the board; exact)", ...lines]
        : [];
}

function contextSection(d: MoveDossier): string[] {
    const out: string[] = [];
    if (d.previous) {
        const by = sideName(d.ply.color === "white" ? "black" : "white");
        out.push(
            `Previous move: ${d.previous.text} by ${by} (engine grade: ${gradeText(d.previous.classification)})`,
        );
    }
    if (d.continuation !== "") out.push(`The game continued: ${d.continuation}`);
    return out.length > 0 ? ["CONTEXT", ...out] : [];
}

function gameSection(info: GameInfo, opening: string | null): string[] {
    const out: string[] = [];
    const players = playersLine(info);
    if (players !== null) out.push(players);
    const name = knownText(opening);
    if (name !== null) out.push(`Opening of the game: ${name}`);
    return out.length > 0 ? ["GAME", ...out] : [];
}

function languageText(language: string): string {
    return knownText(language) ?? "English";
}

/** The user message for the coach. `probes` (tool results from an earlier run) are appended as an extra section when given. */
export function renderMoveDossier(dossier: MoveDossier, probes?: ProbeRecord[]): string {
    const sections: string[][] = [
        [
            "REVIEW REQUEST",
            `Type: ${dossier.tier === "deep" ? "DEEP" : "BRIEF"}`,
            `Write in: ${languageText(dossier.language)}`,
            readerLine(dossier.perspective),
        ],
        gameSection(dossier.info, dossier.opening),
        moveUnderReview(dossier),
        changesSection(dossier),
        positionSection(dossier),
        bestMovesSection(dossier),
        afterSection(dossier),
        contextSection(dossier),
    ];
    const checks = (probes ?? []).filter((probe) => probe.ok);
    if (checks.length > 0) {
        sections.push([
            "EXTRA ENGINE CHECKS",
            ...checks.map(
                (probe) =>
                    `- ${probe.result
                        .split("\n")
                        .map((line) => line.trim())
                        .filter((line) => line !== "")
                        .join(" / ")}`,
            ),
        ]);
    }
    return sections
        .filter((section) => section.length > 0)
        .map((section) => section.join("\n"))
        .join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Game summary
// ---------------------------------------------------------------------------------------------

export interface SummarySide {
    accuracy: number | null;
    counts: Record<MoveClass, number>;
}

export interface KeyMoment {
    ply: number;
    /** "14. Ne5" */
    move: string;
    color: Color;
    classification: MoveClass;
    /** Mover's winning chances before and after the move. */
    winBefore: number | null;
    winAfter: number | null;
    loss: number | null;
    /** Coach headline, or what the engine preferred. Null when there is nothing to add. */
    note: string | null;
}

export interface SummaryDossier {
    language: string;
    perspective: Color | "both";
    info: GameInfo;
    opening: string | null;
    sides: Record<Color, SummarySide>;
    /** White's winning chances: "start", "after move 10", ... (only positions with a value). */
    series: { label: string; winWhite: number }[];
    /** "checkmate, White wins" / a drawn ending / White's last percentage; null when unknown. */
    end: string | null;
    /** The whole main line, numbered ("1. e4 e5 2. Nf3 ..."). */
    moves: string;
    /** At most 12, in game order. */
    keyMoments: KeyMoment[];
    /**
     * What a summary may name without inventing it: every move of the game (suffixes stripped)
     * and, as piece letter + square, every piece on every square it stood on during the game
     * ("your Bc1 never moved" and "the Kg1" after castling name a piece, not a move). The moves
     * the key moments' notes name are known too; the coach adds them.
     */
    knownMoves: string[];
}

function seriesOf(
    game: ReviewGame,
    positions: (PositionAnalysis | null)[],
): { label: string; winWhite: number }[] {
    const n = game.plies.length;
    const out: { label: string; winWhite: number }[] = [];
    const start = positions[0]?.winWhite;
    if (typeof start === "number" && n > 0) out.push({ label: "start", winWhite: start });
    // A game set up from a later position starts past move 10, so the points are the multiples
    // of ten the game actually reaches rather than a count from move 10.
    for (const ply of game.plies) {
        if (ply.color !== "black" || ply.moveNumber % SERIES_STEP !== 0 || ply.ply >= n) continue;
        const win = positions[ply.ply]?.winWhite;
        if (typeof win === "number") {
            out.push({ label: `after move ${ply.moveNumber}`, winWhite: win });
        }
    }
    return out;
}

function summaryKnownMoves(game: ReviewGame): string[] {
    const known = new Set<string>();
    const standing = (fen: string) => {
        for (const [square, piece] of parsePosition(fen).board) {
            if (piece.role === "pawn") continue;
            known.add(`${roleToChar(piece.role).toUpperCase()}${makeSquare(square)}`);
        }
    };
    standing(game.rootFen);
    for (const ply of game.plies) {
        known.add(ply.san.replace(/[+#]+$/, ""));
        standing(ply.fenAfter);
    }
    return [...known];
}

function endOf(game: ReviewGame, positions: (PositionAnalysis | null)[]): string | null {
    const n = game.plies.length;
    const last = positions[n] ?? null;
    const terminal = last?.terminal ?? terminalAt(game, n);
    if (terminal === "checkmate") {
        // The side that made the last move gave the mate.
        const winner = n > 0 ? game.plies[n - 1].color : null;
        return winner === null ? "checkmate" : `checkmate, ${sideName(winner)} wins`;
    }
    if (terminal !== null) return describeTerminal(terminal);
    const win = last?.winWhite;
    return typeof win === "number" ? percent(win) : null;
}

function keyMomentNote(
    ply: ReviewPly,
    review: MoveReview,
    entry: CoachEntry | null,
): string | null {
    const headline = entry?.status === "done" ? entry.comment?.headline : undefined;
    const text = headline?.replace(/\s+/g, " ").trim();
    if (text) return text;
    if (!review.best) return null;
    if (review.best.uci === ply.uci) return "the engine's first choice";
    return `engine preferred ${numberedLine(ply.fenBefore, [review.best.san])}`;
}

export function buildSummaryDossier(args: {
    game: ReviewGame;
    positions: (PositionAnalysis | null)[];
    moves: (MoveReview | null)[];
    coach: (CoachEntry | null)[];
    stats: GameStats;
    language: string;
    perspective: Color | "both";
    opening: string | null;
}): SummaryDossier {
    const { game, positions, moves, coach, stats } = args;
    const candidates: KeyMoment[] = [];
    for (const ply of game.plies) {
        const review = moves[ply.ply];
        if (!review || review.classification === null) continue;
        if (!KEY_CLASSES.includes(review.classification)) continue;
        candidates.push({
            ply: ply.ply,
            move: numberedLine(ply.fenBefore, [ply.san]),
            color: ply.color,
            classification: review.classification,
            winBefore: review.winBefore,
            winAfter: review.winAfter,
            loss: review.loss,
            note: keyMomentNote(ply, review, coach[ply.ply] ?? null),
        });
    }
    const keyMoments =
        candidates.length <= MAX_KEY_MOMENTS
            ? candidates
            : [...candidates]
                  .sort((a, b) => (b.loss ?? 0) - (a.loss ?? 0) || a.ply - b.ply)
                  .slice(0, MAX_KEY_MOMENTS)
                  .sort((a, b) => a.ply - b.ply);
    return {
        language: args.language,
        perspective: args.perspective,
        info: game.info,
        opening: args.opening,
        sides: {
            white: { accuracy: stats.white.accuracy, counts: stats.white.counts },
            black: { accuracy: stats.black.accuracy, counts: stats.black.counts },
        },
        series: seriesOf(game, positions),
        end: endOf(game, positions),
        moves: numberedLine(
            game.rootFen,
            game.plies.map((ply) => ply.san),
        ),
        keyMoments,
        knownMoves: summaryKnownMoves(game),
    };
}

function sideLine(color: Color, side: SummarySide): string {
    const accuracy =
        side.accuracy !== null ? `accuracy ${side.accuracy.toFixed(1)}` : "accuracy not available";
    const counts = CLASS_ORDER.map((grade) => `${grade} ${side.counts[grade] ?? 0}`).join(", ");
    return `${sideName(color)}: ${accuracy} | ${counts}`;
}

function keyMomentLine(moment: KeyMoment): string {
    const side = sideName(moment.color);
    const chances =
        moment.winBefore !== null && moment.winAfter !== null
            ? `; ${side}'s winning chances ${percent(moment.winBefore)} -> ${percent(moment.winAfter)}`
            : "";
    const head = `- ${moment.move} (${side}, ${moment.classification}${chances})`;
    return moment.note !== null ? `${head}: ${moment.note}` : head;
}

export function renderSummaryDossier(dossier: SummaryDossier): string {
    const out = [
        "GAME SUMMARY REQUEST",
        `Write in: ${languageText(dossier.language)}`,
        readerLine(dossier.perspective),
    ];
    const players = playersLine(dossier.info);
    if (players !== null) out.push(players);
    const opening = knownText(dossier.opening);
    if (opening !== null) out.push(`Opening of the game: ${opening}`);
    if (dossier.moves !== "") out.push(`Moves: ${dossier.moves}`);
    out.push(sideLine("white", dossier.sides.white));
    out.push(sideLine("black", dossier.sides.black));
    const points = dossier.series.map((point) =>
        point.label === "start"
            ? `start ${percent(point.winWhite)}`
            : `${point.label}: ${percent(point.winWhite)}`,
    );
    if (dossier.end !== null) points.push(`end: ${dossier.end}`);
    if (points.length > 0) {
        out.push(`How White's winning chances moved: ${points.join(", ")}`);
    }
    out.push("KEY MOMENTS");
    if (dossier.keyMoments.length === 0) {
        out.push("- none");
    } else {
        out.push(...dossier.keyMoments.map(keyMomentLine));
    }
    return out.join("\n");
}
