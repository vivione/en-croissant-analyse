import type { NormalMove } from "chessops/types";
import { opposite, parseUci } from "chessops/util";
import { BOOK, BRILLIANT, GREAT, LOSS_THRESHOLDS, MISS } from "./constants";
import { legalMoves, parsePosition } from "./game";
import { detectSacrifice, exchangeGain, moveGain, see } from "./material";
import { expectedLoss, moveAccuracy, sameScore, winChanceFor } from "./score";
import type {
    EngineScore,
    MoveClass,
    MoveReview,
    PositionAnalysis,
    ReviewLine,
    ReviewPly,
} from "./types";

export interface ClassifyInput {
    ply: ReviewPly;
    /** Analysis of the position before the move (index ply.ply - 1). */
    before: PositionAnalysis;
    /** Analysis of the position after the move (index ply.ply); may be terminal. */
    after: PositionAnalysis;
    /** The previous ply and its review (the opponent's last move), null for the first ply or when unknown. */
    previousPly: ReviewPly | null;
    previous: MoveReview | null;
    isBook: boolean;
    opening: string | null;
}

/** Grade from the expected-points loss alone (LOSS_THRESHOLDS; above `mistake` is a blunder). */
export function gradeByLoss(loss: number): MoveClass {
    if (loss <= LOSS_THRESHOLDS.excellent) return "excellent";
    if (loss <= LOSS_THRESHOLDS.good) return "good";
    if (loss <= LOSS_THRESHOLDS.inaccuracy) return "inaccuracy";
    if (loss <= LOSS_THRESHOLDS.mistake) return "mistake";
    return "blunder";
}

/** The ply takes an enemy piece (en passant included; castling never). */
function isCaptureMove(ply: ReviewPly): boolean {
    const move = parseUci(ply.uci) as NormalMove;
    // Without the promotion field moveGain counts only the captured piece.
    return moveGain(parsePosition(ply.fenBefore), { from: move.from, to: move.to }) > 0;
}

export function classifyMove(input: ClassifyInput): MoveReview {
    const { ply, before, after, previousPly, previous } = input;
    const mover = ply.color;
    const opponent = opposite(mover);

    // 1. Position and move.
    const pos = parsePosition(ply.fenBefore);
    const move = parseUci(ply.uci) as NormalMove;

    // 2. Flags.
    const forced = legalMoves(pos).length === 1;
    const capture = isCaptureMove(ply);
    const mate = ply.san.endsWith("#");
    const check = mate || ply.san.endsWith("+");
    const recapture =
        capture &&
        previousPly !== null &&
        isCaptureMove(previousPly) &&
        previousPly.uci.slice(2, 4) === ply.uci.slice(2, 4);
    const sacrifice = detectSacrifice(pos, move) !== null;

    // 3. Best line before the move.
    const bestLine: ReviewLine | undefined = before.lines[0];
    const evalBefore: EngineScore | null = bestLine ? bestLine.score : null;
    const winBefore: number | null = bestLine ? winChanceFor(bestLine.score, mover) : null;

    // 4. Rank of the played move.
    const playedLine = before.lines.find((line) => line.uci[0] === ply.uci);
    const playedRank = playedLine ? playedLine.multipv : null;

    // 5. After the move.
    let evalAfter: EngineScore | null = null;
    let winAfter: number | null = null;
    if (after.terminal === "checkmate") {
        winAfter = 100;
    } else if (after.terminal !== null) {
        winAfter = 50;
    } else if (after.lines.length > 0) {
        evalAfter = after.lines[0].score;
        winAfter = winChanceFor(evalAfter, mover);
    }

    // 6. Best move played?
    const playedIsBest =
        forced ||
        mate ||
        playedRank === 1 ||
        (playedLine !== undefined &&
            bestLine !== undefined &&
            sameScore(playedLine.score, bestLine.score));

    // 7. Loss and accuracy.
    let loss: number | null = null;
    let accuracy: number | null = null;
    if (forced || mate) {
        // An only move or a mate is perfect whether or not the engine data is complete.
        loss = 0;
        accuracy = 100;
    } else if (winBefore !== null && winAfter !== null) {
        loss = playedIsBest ? 0 : expectedLoss(winBefore, winAfter);
        accuracy = moveAccuracy(winBefore, winBefore - loss * 100);
    }

    // 8. Best alternative.
    const alternative = before.lines.find((line) => line.uci[0] !== ply.uci);
    const winAlt = alternative ? winChanceFor(alternative.score, mover) : null;
    const onlyGoodMove =
        playedRank === 1 &&
        winAlt !== null &&
        winBefore !== null &&
        winBefore - winAlt >= GREAT.minGap;

    // 9. Grade.
    let classification: MoveClass | null;
    if (input.isBook && !mate && (loss === null || loss <= BOOK.maxLoss)) {
        classification = "book";
    } else if (forced) {
        classification = "forced";
    } else if (loss === null) {
        classification = null;
    } else if (
        sacrifice &&
        loss <= BRILLIANT.maxLoss &&
        winAfter !== null &&
        winAfter >= BRILLIANT.minWinAfter &&
        winAlt !== null &&
        winAlt <= BRILLIANT.maxAlternativeWin &&
        winBefore !== null &&
        winBefore - winAlt >= BRILLIANT.minGap
    ) {
        classification = "brilliant";
    } else if (
        onlyGoodMove &&
        winBefore !== null &&
        winBefore >= GREAT.minWin &&
        !recapture &&
        !mate &&
        !(moveGain(pos, move) > 0 && see(pos, move) >= GREAT.obviousCaptureSee) &&
        !(exchangeGain(pos.board, move.from, opponent) >= GREAT.obviousCaptureSee)
    ) {
        classification = "great";
    } else if (playedIsBest) {
        classification = "best";
    } else if (
        previous !== null &&
        previous.loss !== null &&
        previous.winBefore !== null &&
        previous.loss >= MISS.minPreviousLoss &&
        loss >= MISS.minLoss &&
        winBefore !== null &&
        winBefore >= MISS.minOpportunity &&
        winAfter !== null &&
        winAfter >= 100 - previous.winBefore - MISS.tolerance
    ) {
        classification = "miss";
    } else {
        classification = gradeByLoss(loss);
    }

    return {
        ply: ply.ply,
        classification,
        winBefore,
        winAfter,
        loss,
        accuracy,
        evalBefore,
        evalAfter,
        best: bestLine ? { san: bestLine.san[0], uci: bestLine.uci[0] } : null,
        playedIsBest,
        playedRank,
        opening: classification === "book" ? input.opening : null,
        flags: { capture, check, mate, recapture, sacrifice, onlyGoodMove, forced },
    };
}
