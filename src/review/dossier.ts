import type { NormalMove } from "chessops/types";
import { makeSquare, parseUci, roleToChar } from "chessops/util";
import { CLASS_ORDER, DOSSIER_LINE_PLIES, KEY_CLASSES } from "./constants";
import {
    describeCapture,
    describeSacrifice,
    describeTerminal,
    type MoveFacts,
    moveFacts,
    pieceAt,
    type PositionFacts,
    gameMinorHomes,
    positionFacts,
    sideName,
} from "./features";
import { getPly, parsePosition, terminalAt } from "./game";
import { type AnnotatedLine, annotateLine, formatLine, numberedLine } from "./lines";
import { type CaptureInfo, legalCaptures } from "./material";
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

const MAX_REPLY_CAPTURES = 4;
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
    /** What the opponent can capture after the move (deep only; at most 4, SEE > 0 first). */
    repliesCapturing: CaptureInfo[];
    /** The opponent's previous move. */
    previous: { text: string; classification: MoveClass | null } | null;
    /** The next plies actually played (numbered notation, at most 4 plies), "" at the end of the game. */
    continuation: string;
    /** Every move the engine data or the game backs, suffixes removed, de-duplicated (see 04-dossier.md). */
    knownMoves: string[];
    /** "it leaves the knight on b5 to be taken (cxb5)" when the move is a sacrifice. */
    sacrificeText: string | null;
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
    const tierLines = lines.map((line) =>
        annotateLine(ply.fenBefore, line, mover, DOSSIER_LINE_PLIES[tier]),
    );
    const bestLines =
        tier === "deep"
            ? tierLines
            : tierLines.filter((line, i) => i === 0 || line.multipv === playedRank);

    const terminal = afterAnalysis?.terminal ?? terminalAt(game, p);
    const replySource = terminal === null ? (afterAnalysis?.lines[0] ?? null) : null;
    const reply = replySource
        ? annotateLine(ply.fenAfter, replySource, mover, DOSSIER_LINE_PLIES[tier])
        : null;

    const afterCaptures = terminal === null ? legalCaptures(parsePosition(ply.fenAfter)) : [];
    const repliesCapturing = afterCaptures.slice(0, MAX_REPLY_CAPTURES);

    const previousPly = p >= 2 ? game.plies[p - 2] : null;
    const previous = previousPly
        ? {
              text: numberedLine(previousPly.fenBefore, [previousPly.san]),
              classification: moves[p - 1]?.classification ?? null,
          }
        : null;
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
        annotateLine(ply.fenBefore, line, mover, DOSSIER_LINE_PLIES.deep).san.forEach(add);
    }
    if (replySource) {
        annotateLine(ply.fenAfter, replySource, mover, DOSSIER_LINE_PLIES.deep).san.forEach(add);
    }
    for (const list of [before.captures, before.enPrise, repliesCapturing]) {
        list.forEach((capture) => add(capture.san));
    }
    before.checks.forEach(add);
    if (facts.sacrifice) add(facts.sacrifice.capture.san);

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
        repliesCapturing: tier === "deep" ? repliesCapturing : [],
        previous,
        continuation,
        knownMoves: [...known],
        sacrificeText: facts.sacrifice ? describeSacrifice(beforePos, move, facts.sacrifice) : null,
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
    if (perspective === "both") return "Reader: neutral. Call the players White and Black.";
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

    const chancesHead = `Winning chances for ${mover}:`;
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
        out.push(before ? `${evalHead} ${formatEval(before)}` : "Evaluation: not analysed");
    } else {
        if (known) out.push(normalChances());
        if (before === null && after === null) {
            out.push("Evaluation: not analysed");
        } else if (after === null) {
            out.push(
                `${evalHead} ${formatEval(before as EngineScore)} before, after: not analysed`,
            );
        } else {
            out.push(`${evalHead} ${evalOrMissing(before)} before, ${formatEval(after)} after`);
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

function bestMovesSection(d: MoveDossier): string[] {
    const depth = d.depth !== null ? ` (depth ${d.depth})` : "";
    const out = [`ENGINE'S BEST MOVES IN THAT POSITION${depth}`];
    if (d.bestLines.length === 0) {
        out.push(NO_LINE);
        return out;
    }
    for (const line of d.bestLines) out.push(formatLine(line, line.multipv));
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
    if (d.tier === "deep" && d.repliesCapturing.length > 0) {
        const played = numberedLine(d.ply.fenBefore, [d.ply.san]);
        const opponent = sideName(d.ply.color === "white" ? "black" : "white");
        out.push(
            `After ${played} ${opponent} can capture: ${d.repliesCapturing.map(describeCapture).join(", ")}`,
        );
    }
    return out;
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
