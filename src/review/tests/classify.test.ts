import { INITIAL_FEN } from "chessops/fen";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { classifyMove, gradeByLoss } from "../classify";
import { BOOK, BRILLIANT, LOSS_THRESHOLDS, RECONCILE, WIN_CHANCE_K } from "../constants";
import {
    analysedPosition,
    buildReviewGame,
    getPly,
    legalMoves,
    parsePosition,
    terminalAt,
    terminalPosition,
} from "../game";
import { reconcileGame } from "../reconcile";
import { winChance, winChanceFor } from "../score";
import type {
    EngineLine,
    EngineScore,
    MoveReview,
    PositionAnalysis,
    ReviewGame,
    Terminal,
} from "../types";

/** Centipawns whose White winning chances are `win` (inverse of the logistic curve). */
function cpFor(win: number): number {
    return Math.round(Math.log(win / (100 - win)) / WIN_CHANCE_K);
}

function cp(value: number): EngineScore {
    return { type: "cp", value };
}

function mate(value: number): EngineScore {
    return { type: "mate", value };
}

interface LineSpec {
    /** Raw engine UCI moves; "played" stands for the reviewed move. Omitted: any other legal move. */
    pv?: string[];
    score: EngineScore;
}

interface Case {
    fen?: string;
    moves: string[];
    /** The ply to classify; defaults to the last one. */
    ply?: number;
    before: LineSpec[];
    after: LineSpec[] | Terminal;
    previous?: MoveReview | null;
    isBook?: boolean;
    opening?: string | null;
}

/** Engine lines for `fen`; lines without a PV get distinct legal moves other than `played`. */
function engineLines(fen: string, specs: LineSpec[], played: string | null): EngineLine[] {
    const pos = parsePosition(fen);
    const named = specs.flatMap((s) => (s.pv ? [s.pv[0] === "played" ? played : s.pv[0]] : []));
    const spare = legalMoves(pos)
        .map((m) => makeUci(m))
        .filter((uci) => uci !== played && !named.includes(uci));
    return specs.map((spec, i) => {
        const pv = spec.pv
            ? spec.pv.map((m) => (m === "played" ? (played as string) : m))
            : [spare.shift() as string];
        return { multipv: i + 1, depth: 20, score: spec.score, uci: pv };
    });
}

function run(c: Case): MoveReview {
    const game = buildReviewGame(c.fen ?? INITIAL_FEN, c.moves);
    const plyNo = c.ply ?? game.plies.length;
    const ply = getPly(game, plyNo);
    const rawBefore = engineLines(ply.fenBefore, c.before, ply.uci);
    const before = analysedPosition(plyNo - 1, ply.fenBefore, rawBefore);
    // Every PV used by a test must be legal in full.
    expect(before.lines.map((l) => l.uci.length)).toEqual(rawBefore.map((l) => l.uci.length));
    const terminal = typeof c.after === "string" ? c.after : null;
    const rawAfter = typeof c.after === "string" ? [] : engineLines(ply.fenAfter, c.after, null);
    const after =
        terminal !== null
            ? terminalPosition(plyNo, ply.fenAfter, terminal)
            : analysedPosition(plyNo, ply.fenAfter, rawAfter);
    // A terminal "after" must really end the game there; engine PVs after it must be legal.
    expect(terminalAt(game, plyNo)).toBe(terminal);
    expect(after.lines.map((l) => l.uci.length)).toEqual(rawAfter.map((l) => l.uci.length));
    return classifyMove({
        ply,
        before,
        after,
        previousPly: plyNo > 1 ? getPly(game, plyNo - 1) : null,
        previous: c.previous ?? null,
        isBook: c.isBook ?? false,
        opening: c.opening ?? null,
    });
}

/** A previous-move review with the fields the miss rule reads. */
function previousReview(ply: number, winBefore: number, loss: number): MoveReview {
    return {
        ply,
        classification: gradeByLoss(loss),
        winBefore,
        winAfter: winBefore - loss * 100,
        loss,
        accuracy: null,
        evalBefore: null,
        evalAfter: null,
        best: null,
        playedIsBest: false,
        playedRank: null,
        opening: null,
        flags: {
            capture: false,
            check: false,
            mate: false,
            recapture: false,
            sacrifice: false,
            onlyGoodMove: false,
            forced: false,
        },
    };
}

const SAFE_CASTLE_FEN = "r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1";
const LEGAL_FEN = "rn1qkbnr/ppp2p1p/3p2p1/4p3/2B1P1b1/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5";

test("gradeByLoss follows LOSS_THRESHOLDS", () => {
    expect(gradeByLoss(0)).toBe("excellent");
    expect(gradeByLoss(LOSS_THRESHOLDS.excellent)).toBe("excellent");
    expect(gradeByLoss(0.03)).toBe("good");
    expect(gradeByLoss(0.07)).toBe("inaccuracy");
    expect(gradeByLoss(0.15)).toBe("mistake");
    expect(gradeByLoss(LOSS_THRESHOLDS.mistake)).toBe("mistake");
    expect(gradeByLoss(0.21)).toBe("blunder");
});

// Mover's winning chances drop from 60 by these many points (losses 0.01 ... 0.30).
const BANDS = [
    ["excellent", 1],
    ["good", 3.5],
    ["inaccuracy", 7.5],
    ["mistake", 15],
    ["blunder", 30],
] as const;

test.each(BANDS)("White loss band: %s", (grade, drop) => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["d2d4"], score: cp(cpFor(60)) }],
        after: [{ score: cp(cpFor(60 - drop)) }],
    });
    expect(review.classification).toBe(grade);
    expect(review.loss).toBeCloseTo(drop / 100, 2);
    expect(review.playedIsBest).toBe(false);
    expect(review.playedRank).toBe(null);
    expect(review.best).toEqual({ san: "d4", uci: "d2d4" });
});

test.each(BANDS)("Black loss band (White-POV score goes up): %s", (grade, drop) => {
    // Black has 60 % before, so White has 40 %; a Black error raises White's chances.
    const review = run({
        moves: ["e4", "e5"],
        before: [{ pv: ["c7c5"], score: cp(cpFor(40)) }],
        after: [{ score: cp(cpFor(40 + drop)) }],
    });
    expect(review.classification).toBe(grade);
    expect(review.winBefore).toBeCloseTo(60, 1);
    expect(review.winAfter).toBeCloseTo(60 - drop, 1);
});

test("best: the played move is line 1", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["played", "e7e5"], score: cp(30) }, { score: cp(25) }],
        after: [{ score: cp(10) }],
    });
    expect(review.classification).toBe("best");
    expect(review.playedRank).toBe(1);
    expect(review.loss).toBe(0);
    expect(review.accuracy).toBe(100);
    expect(review.evalBefore).toEqual(cp(30));
    expect(review.evalAfter).toEqual(cp(10));
});

test("best: line 2 with the same score as line 1", () => {
    const review = run({
        moves: ["e4"],
        before: [
            { pv: ["d2d4"], score: cp(30) },
            { pv: ["played"], score: cp(30) },
        ],
        after: [{ score: cp(5) }],
    });
    expect(review.playedRank).toBe(2);
    expect(review.playedIsBest).toBe(true);
    expect(review.classification).toBe("best");
});

test("excellent, not best: unlisted move whose evaluation did not drop", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["d2d4"], score: cp(30) }],
        after: [{ score: cp(30) }],
    });
    expect(review.playedIsBest).toBe(false);
    expect(review.loss).toBe(0);
    expect(review.classification).toBe("excellent");
});

test("book overrides a small loss and keeps the opening name", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["d2d4"], score: cp(cpFor(55)) }],
        after: [{ score: cp(cpFor(51)) }],
        isBook: true,
        opening: "King's Pawn Game",
    });
    expect(review.loss).toBeLessThanOrEqual(BOOK.maxLoss);
    expect(review.classification).toBe("book");
    expect(review.opening).toBe("King's Pawn Game");
});

test("Fool's Mate: 2. g4 is a book move that blunders, 2... Qh4# is best, not book", () => {
    const moves = ["f3", "e5", "g4", "Qh4#"];
    const g4 = run({
        moves,
        ply: 3,
        before: [{ pv: ["e2e4"], score: cp(-60) }],
        after: [{ pv: ["d8h4"], score: mate(-1) }],
        isBook: true,
        opening: "Barnes Opening: Fool's Mate",
    });
    expect(g4.loss).toBeGreaterThan(BOOK.maxLoss);
    expect(g4.classification).toBe("blunder");
    expect(g4.opening).toBe(null);

    const qh4 = run({
        moves,
        before: [{ pv: ["played"], score: mate(-1) }, { score: cp(-300) }],
        after: "checkmate",
        isBook: true,
        opening: "Barnes Opening: Fool's Mate",
    });
    expect(qh4.flags.mate).toBe(true);
    expect(qh4.flags.check).toBe(true);
    expect(qh4.classification).toBe("best");
    expect(qh4.accuracy).toBe(100);
    expect(qh4.winAfter).toBe(100);
    expect(qh4.evalAfter).toBe(null);
});

test("forced overrides the loss, with or without engine data", () => {
    const fen = "7k/7p/8/8/8/8/1r6/K7 w - - 0 1";
    expect(legalMoves(parsePosition(fen))).toHaveLength(1);
    const withData = run({
        fen,
        moves: ["Kxb2"],
        before: [{ pv: ["played"], score: cp(300) }],
        after: [{ score: cp(-300) }],
    });
    expect(withData.flags.forced).toBe(true);
    expect(withData.classification).toBe("forced");
    expect(withData.loss).toBe(0);
    expect(withData.accuracy).toBe(100);

    const noData = run({ fen, moves: ["Kxb2"], before: [], after: [] });
    expect(noData.classification).toBe("forced");
    expect(noData.loss).toBe(0);
    expect(noData.accuracy).toBe(100);
    expect(noData.winBefore).toBe(null);
    expect(noData.winAfter).toBe(null);
});

test("a pawn whose only moves are the four promotions is not forced", () => {
    const fen = "k7/4P3/8/8/8/8/4nr2/7K w - - 0 1";
    expect(legalMoves(parsePosition(fen))).toHaveLength(4);
    const review = run({
        fen,
        moves: ["e8=Q+"],
        before: [{ pv: ["played"], score: cp(200) }],
        after: [{ score: cp(200) }],
    });
    expect(review.flags.forced).toBe(false);
    expect(review.classification).not.toBe("forced");
});

test("a checkmating move is best with accuracy 100, even without engine data", () => {
    const fen = "6k1/5ppp/8/8/8/8/r4PPP/3R2K1 w - - 0 1";
    const listed = run({
        fen,
        moves: ["Rd8#"],
        before: [{ pv: ["played"], score: mate(1) }, { score: cp(-200) }],
        after: "checkmate",
    });
    expect(listed.flags.onlyGoodMove).toBe(true);
    expect(listed.classification).toBe("best");
    expect(listed.accuracy).toBe(100);

    const unknown = run({ fen, moves: ["Rd8#"], before: [], after: "checkmate" });
    expect(unknown.classification).toBe("best");
    expect(unknown.loss).toBe(0);
    expect(unknown.accuracy).toBe(100);
    expect(unknown.winBefore).toBe(null);
    expect(unknown.winAfter).toBe(100);
});

test("stalemating a won position is a blunder", () => {
    const review = run({
        fen: "7k/8/5K2/8/8/8/8/6Q1 w - - 0 1",
        moves: ["Qg6"],
        before: [{ pv: ["g1g7"], score: mate(1) }],
        after: "stalemate",
    });
    expect(review.winAfter).toBe(50);
    expect(review.loss).toBeCloseTo(0.5, 10);
    expect(review.classification).toBe("blunder");
});

test("repeating into a draw from a won position is a blunder", () => {
    const moves = ["Ke7", "Ke2", "Ke8", "Ke1", "Ke7", "Ke2", "Ke8", "Ke1"];
    const review = run({
        fen: "4k3/8/8/8/8/8/8/Q3K3 b - - 0 1",
        moves,
        before: [{ pv: ["a1a8"], score: cp(900) }],
        after: "repetition",
    });
    expect(review.winAfter).toBe(50);
    expect(review.classification).toBe("blunder");
});

test("castling: O-O is no capture and no sacrifice", () => {
    const review = run({
        fen: SAFE_CASTLE_FEN,
        moves: ["O-O"],
        before: [{ pv: ["played"], score: cp(20) }],
        after: [{ score: cp(20) }],
    });
    expect(review.flags.capture).toBe(false);
    expect(review.flags.sacrifice).toBe(false);
});

test("castling played e1h1 matches the engine's e1g1", () => {
    const review = run({
        fen: SAFE_CASTLE_FEN,
        moves: ["e1h1"],
        before: [{ pv: ["e1g1", "e8g8"], score: cp(20) }, { score: cp(10) }],
        after: [{ pv: ["e8g8"], score: cp(20) }],
    });
    expect(review.playedRank).toBe(1);
    expect(review.best).toEqual({ san: "O-O", uci: "e1h1" });
    expect(review.classification).toBe("best");
});

test("great: the only good move", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["played"], score: cp(30) }, { score: cp(-300) }],
        after: [{ score: cp(30) }],
    });
    expect(review.flags.onlyGoodMove).toBe(true);
    expect(review.classification).toBe("great");
});

test("not great: the only good move is a recapture", () => {
    const review = run({
        moves: ["e4", "d5", "exd5", "Qxd5"],
        before: [{ pv: ["played"], score: cp(-10) }, { score: cp(300) }],
        after: [{ score: cp(-10) }],
    });
    expect(review.flags.capture).toBe(true);
    expect(review.flags.recapture).toBe(true);
    expect(review.flags.onlyGoodMove).toBe(true);
    expect(review.classification).toBe("best");
});

test("not great: the mover is worse than GREAT.minWin even with the best move", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["played"], score: cp(-300) }, { score: cp(-900) }],
        after: [{ score: cp(-300) }],
    });
    expect(review.flags.onlyGoodMove).toBe(true);
    expect(review.classification).toBe("best");
});

test("not great: an only-winning promotion is obvious", () => {
    const review = run({
        fen: "7k/4P3/8/8/8/8/r7/6K1 w - - 0 1",
        moves: ["e8=Q+"],
        before: [{ pv: ["played"], score: cp(500) }, { score: cp(-300) }],
        after: [{ score: cp(500) }],
    });
    expect(review.flags.onlyGoodMove).toBe(true);
    expect(review.classification).toBe("best");
});

test("not great: a mate in one that is the only good move", () => {
    const review = run({
        fen: "6k1/5ppp/8/8/8/8/r4PPP/3R2K1 w - - 0 1",
        moves: ["Rd8#"],
        before: [{ pv: ["played"], score: mate(1) }, { score: cp(-300) }],
        after: "checkmate",
    });
    expect(review.classification).toBe("best");
});

test("not great: an attacked piece stepping to safety", () => {
    const review = run({
        fen: "4k3/8/8/3p4/4N3/8/8/4K3 w - - 0 1",
        moves: ["Ng3"],
        before: [
            { pv: ["played"], score: cp(200) },
            { pv: ["e1d2"], score: cp(-100) },
        ],
        after: [{ score: cp(200) }],
    });
    expect(review.flags.onlyGoodMove).toBe(true);
    expect(review.classification).toBe("best");
});

test("brilliant: a sound sacrifice when the alternative is not already winning", () => {
    const review = run({
        fen: LEGAL_FEN,
        moves: ["Nxe5"],
        before: [
            { pv: ["played", "d6e5", "d1g4"], score: cp(150) },
            { pv: ["e1g1"], score: cp(0) },
        ],
        after: [{ pv: ["d6e5", "d1g4"], score: cp(150) }],
    });
    expect(review.flags.sacrifice).toBe(true);
    expect(review.classification).toBe("brilliant");
});

test("Legal's mate line converts with the mate sign", () => {
    const game = buildReviewGame(LEGAL_FEN, ["Nxe5"]);
    const after = analysedPosition(1, game.plies[0].fenAfter, [
        { multipv: 1, depth: 20, score: mate(2), uci: ["g4d1", "c4f7", "e8e7", "c3d5"] },
    ]);
    expect(after.lines[0].san).toEqual(["Bxd1", "Bxf7+", "Ke7", "Nd5#"]);
});

test("not brilliant: the alternative already wins", () => {
    const review = run({
        fen: LEGAL_FEN,
        moves: ["Nxe5"],
        before: [
            { pv: ["played"], score: cp(900) },
            { pv: ["e1g1"], score: cp(800) },
        ],
        after: [{ score: cp(900) }],
    });
    expect(winChance(cp(800))).toBeGreaterThan(93);
    expect(review.flags.sacrifice).toBe(true);
    expect(review.classification).toBe("best");
});

test("not brilliant: a rook given away in an ending that other moves draw as well", () => {
    // K+R v K+B is drawn; 50... Rc3 51. Bxc3 is drawn too (insufficient material). Nothing is lost
    // by the engine's numbers, and nothing is found either.
    const review = run({
        fen: "8/8/4k3/8/2r5/8/3BK3/8 b - - 0 50",
        moves: ["Rc3"],
        before: [
            { pv: ["played", "d2c3"], score: cp(0) },
            { pv: ["e6f5"], score: cp(0) },
        ],
        after: [{ pv: ["d2c3"], score: cp(0) }],
    });
    expect(review.flags.sacrifice).toBe(true);
    expect(review.loss).toBe(0);
    expect(review.classification).toBe("best");
});

test("brilliant needs the sacrifice to be ahead of the best other move by BRILLIANT.minGap", () => {
    const graded = (alternative: number) =>
        run({
            fen: LEGAL_FEN,
            moves: ["Nxe5"],
            before: [
                { pv: ["played", "d6e5", "d1g4"], score: cp(150) },
                { pv: ["e1g1"], score: cp(alternative) },
            ],
            after: [{ pv: ["d6e5", "d1g4"], score: cp(150) }],
        });
    const gap = (alternative: number) => winChance(cp(150)) - winChance(cp(alternative));
    expect(gap(140)).toBeLessThan(BRILLIANT.minGap);
    expect(graded(140).classification).toBe("best");
    expect(gap(120)).toBeGreaterThanOrEqual(BRILLIANT.minGap);
    expect(graded(120).classification).toBe("brilliant");
});

test("not brilliant: the sacrifice leaves the mover below BRILLIANT.minWinAfter", () => {
    const review = run({
        fen: LEGAL_FEN,
        moves: ["Nxe5"],
        before: [
            { pv: ["played"], score: cp(-100) },
            { pv: ["e1g1"], score: cp(-500) },
        ],
        after: [{ score: cp(-100) }],
    });
    expect(review.flags.sacrifice).toBe(true);
    expect(review.winAfter).toBeLessThan(BRILLIANT.minWinAfter);
    expect(review.classification).toBe("great");
});

test("miss: failing to punish the opponent's error", () => {
    // White had 52 %; 1. e4 lost 0.25, so Black has 75 %; Black gives back 0.30 and ends at 45 %,
    // within the tolerance of the 48 % Black had before the gift.
    const review = run({
        moves: ["e4", "e5"],
        before: [{ pv: ["c7c5"], score: cp(cpFor(25)) }],
        after: [{ score: cp(cpFor(55)) }],
        previous: previousReview(1, 52, 0.25),
    });
    expect(review.loss).toBeCloseTo(0.3, 2);
    expect(review.classification).toBe("miss");
});

test("not a miss: ending much worse than before the gift is a blunder", () => {
    const review = run({
        moves: ["e4", "e5"],
        before: [{ pv: ["c7c5"], score: cp(cpFor(25)) }],
        after: [{ score: cp(cpFor(75)) }],
        previous: previousReview(1, 52, 0.25),
    });
    expect(review.classification).toBe("blunder");
});

test("not a miss without a previous move", () => {
    const review = run({
        moves: ["e4", "e5"],
        before: [{ pv: ["c7c5"], score: cp(cpFor(25)) }],
        after: [{ score: cp(cpFor(55)) }],
        previous: null,
    });
    expect(review.classification).toBe("blunder");
});

test("not a miss: lost before and after the gift", () => {
    // White-POV -6.00 -> -2.50 (Black's error) -> -6.00 (White's error).
    const blackBefore = 100 - winChance(cp(-600));
    const blackLoss = (blackBefore - (100 - winChance(cp(-250)))) / 100;
    const review = run({
        moves: ["e4", "e5", "Nf3"],
        before: [{ pv: ["d2d4"], score: cp(-250) }],
        after: [{ score: cp(-600) }],
        previous: previousReview(2, blackBefore, blackLoss),
    });
    expect(blackLoss).toBeGreaterThanOrEqual(0.1);
    expect(review.loss).toBeGreaterThanOrEqual(0.1);
    expect(review.winBefore).toBeLessThan(50);
    expect(review.loss).toBeLessThanOrEqual(LOSS_THRESHOLDS.mistake);
    expect(review.classification).toBe("mistake");
});

test("giving up a forced mate for +12 costs 0.025: good, not excellent", () => {
    const review = run({
        moves: ["e4"],
        before: [{ pv: ["d2d4"], score: mate(3) }],
        after: [{ score: cp(1200) }],
    });
    expect(review.loss).toBeCloseTo(0.025, 3);
    expect(review.accuracy).toBeLessThan(100);
    expect(review.classification).toBe("good");
});

test("missing data: no line before the move gives no grade unless book or forced", () => {
    const plain = run({ moves: ["e4"], before: [], after: [{ score: cp(20) }] });
    expect(plain.classification).toBe(null);
    expect(plain.loss).toBe(null);
    expect(plain.accuracy).toBe(null);
    expect(plain.best).toBe(null);
    const book = run({
        moves: ["e4"],
        before: [],
        after: [{ score: cp(20) }],
        isBook: true,
        opening: "King's Pawn Game",
    });
    expect(book.classification).toBe("book");
    const noAfter = run({ moves: ["e4"], before: [{ score: cp(20) }], after: [] });
    expect(noAfter.classification).toBe(null);
});

test("brilliant: Opera Game 10. Nxb5, a knight for two pawns that keeps the evaluation", () => {
    const opera = ["e4", "e5", "Nf3", "d6", "d4", "Bg4", "dxe5", "Bxf3", "Qxf3", "dxe5"];
    const review = run({
        moves: [...opera, "Bc4", "Nf6", "Qb3", "Qe7", "Nc3", "c6", "Bg5", "b5", "Nxb5"],
        before: [
            { pv: ["played", "c6b5", "c4b5"], score: cp(200) },
            { pv: ["c4d3"], score: cp(50) },
        ],
        after: [{ pv: ["c6b5", "c4b5"], score: cp(200) }],
    });
    expect(winChance(cp(50))).toBeLessThan(BRILLIANT.maxAlternativeWin);
    expect(review.playedRank).toBe(1);
    expect(review.flags.capture).toBe(true);
    expect(review.flags.sacrifice).toBe(true);
    expect(review.classification).toBe("brilliant");
});

/** Grades ply 1 of `game` from the positions before and after it. */
function gradeFirst(game: ReviewGame, positions: (PositionAnalysis | null)[]): MoveReview {
    return classifyMove({
        ply: game.plies[0],
        before: positions[0] as PositionAnalysis,
        after: positions[1] as PositionAnalysis,
        previousPly: null,
        previous: null,
        isBook: false,
        opening: null,
    });
}

function analysed(game: ReviewGame, index: number, lines: EngineLine[]): PositionAnalysis {
    const fen = index === 0 ? game.rootFen : game.plies[index - 1].fenAfter;
    const position = analysedPosition(index, fen, lines);
    expect(position.lines).toHaveLength(lines.length);
    return position;
}

test("reconciled: the refuted first choice is a blunder, not the only good move", () => {
    const game = buildReviewGame(INITIAL_FEN, ["e4"]);
    const positions = [
        analysed(game, 0, [
            { multipv: 1, depth: 16, score: cp(260), uci: ["e2e4", "e7e5"] },
            { multipv: 2, depth: 16, score: cp(40), uci: ["d2d4"] },
            { multipv: 3, depth: 16, score: cp(10), uci: ["c2c4"] },
        ]),
        analysed(game, 1, [{ multipv: 1, depth: 16, score: mate(-2), uci: ["e7e5"] }]),
    ];
    const raw = gradeFirst(game, positions);
    expect(raw.playedIsBest).toBe(true);
    expect(raw.flags.onlyGoodMove).toBe(true);
    expect(raw.loss).toBe(0);

    const fixed = gradeFirst(game, reconcileGame(game, positions));
    expect(fixed.playedRank).toBe(3);
    expect(fixed.playedIsBest).toBe(false);
    expect(fixed.best).toEqual({ san: "d4", uci: "d2d4" });
    expect(fixed.winBefore).toBe(winChanceFor(cp(40), "white"));
    expect(fixed.winAfter).toBe(0);
    expect(fixed.classification).toBe("blunder");
});

test("reconciled: an unlisted winning move is the only good move, graded great", () => {
    // 1. Nf3: quiet, takes nothing, and g1 is not attacked, so no GREAT exclusion applies.
    const game = buildReviewGame(INITIAL_FEN, ["Nf3"]);
    const positions = [
        analysed(game, 0, [
            { multipv: 1, depth: 16, score: cp(30), uci: ["e2e4"] },
            { multipv: 2, depth: 16, score: cp(10), uci: ["d2d4"] },
            { multipv: 3, depth: 16, score: cp(0), uci: ["c2c4"] },
        ]),
        analysed(game, 1, [{ multipv: 1, depth: 16, score: cp(450), uci: ["d7d5"] }]),
    ];
    const raw = gradeFirst(game, positions);
    expect(raw.playedRank).toBe(null);
    expect(raw.playedIsBest).toBe(false);
    expect(raw.winBefore).toBeCloseTo(52.8, 1);
    expect(raw.classification).toBe("excellent");

    const fixed = gradeFirst(game, reconcileGame(game, positions));
    expect(fixed.playedRank).toBe(1);
    expect(fixed.playedIsBest).toBe(true);
    expect(fixed.loss).toBe(0);
    expect(fixed.winBefore).toBe(fixed.winAfter);
    expect(fixed.best).toEqual({ san: "Nf3", uci: "g1f3" });
    expect(fixed.flags.onlyGoodMove).toBe(true);
    expect(fixed.classification).toBe("great");
});

test("reconciled: a first choice the next search finds an inaccuracy is not shown as best", () => {
    // The tolerance is the `good` bound in points; with a wider one this loss would stay hidden.
    expect(RECONCILE.tolerance).toBe(LOSS_THRESHOLDS.good * 100);
    const game = buildReviewGame(INITIAL_FEN, ["e4"]);
    // Line 1 promises 60.0 % for 1. e4. The search after it sees 54.5 %: 5.5 points less, and
    // 5.3 points below the 59.8 % of 1. d4.
    const positions = [
        analysed(game, 0, [
            { multipv: 1, depth: 16, score: cp(110), uci: ["e2e4", "e7e5"] },
            { multipv: 2, depth: 16, score: cp(108), uci: ["d2d4"] },
        ]),
        analysed(game, 1, [{ multipv: 1, depth: 16, score: cp(49), uci: ["e7e5"] }]),
    ];
    const raw = gradeFirst(game, positions);
    expect(raw.playedIsBest).toBe(true);
    expect(raw.classification).toBe("best");

    const fixed = gradeFirst(game, reconcileGame(game, positions));
    expect(fixed.playedRank).toBe(2);
    expect(fixed.playedIsBest).toBe(false);
    expect(fixed.best).toEqual({ san: "d4", uci: "d2d4" });
    expect(fixed.loss).toBeGreaterThan(LOSS_THRESHOLDS.good);
    expect(fixed.loss).toBeLessThan(LOSS_THRESHOLDS.inaccuracy);
    expect(fixed.classification).toBe("inaccuracy");
});
