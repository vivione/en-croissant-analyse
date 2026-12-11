import { INITIAL_FEN } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { parsePosition } from "../game";
import {
    annotateLine,
    countedFrom,
    evalWords,
    formatLine,
    materialBalance,
    numberedLine,
    type TradeItem,
    tradeText,
} from "../lines";
import { winChanceFor } from "../score";
import type { Color, EngineScore, ReviewLine } from "../types";

function cp(value: number): EngineScore {
    return { type: "cp", value };
}

/** A legal ReviewLine from SAN moves (space separated). */
function line(fen: string, moves: string, score: EngineScore, multipv = 1): ReviewLine {
    const pos = parsePosition(fen);
    const uci: string[] = [];
    const san: string[] = [];
    for (const text of moves.split(" ")) {
        const move = parseSan(pos, text) as NormalMove | undefined;
        expect(move, `${text} must be legal`).toBeDefined();
        san.push(makeSan(pos, move as NormalMove));
        uci.push(makeUci(move as NormalMove));
        pos.play(move as NormalMove);
    }
    return { multipv, depth: 18, score, uci, san };
}

const GREEK_GIFT_FEN = "r1bq1rk1/pppn1ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R2QK2R w KQ - 0 8";
const HANGING_KNIGHT_FEN = "4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1";
const MATE_FEN = "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1";
const ROOK_CHAIN_FEN = "7k/3r4/3r4/3p4/8/2N5/3R4/3R2K1 w - - 0 1";

test("numberedLine: White to move, Black to move, move numbers from the FEN", () => {
    expect(numberedLine(INITIAL_FEN, ["e4", "e5", "Nf3"])).toBe("1. e4 e5 2. Nf3");
    expect(numberedLine("4k3/8/8/8/8/8/8/4K3 b - - 0 14", ["Nxe5", "dxe5", "Nd7"])).toBe(
        "14... Nxe5 15. dxe5 Nd7",
    );
    expect(numberedLine("4k3/8/8/8/8/8/8/4K3 w - - 0 31", ["Kd2"])).toBe("31. Kd2");
    expect(numberedLine(INITIAL_FEN, [])).toBe("");
});

test("annotateLine: a line without captures", () => {
    const a = annotateLine(INITIAL_FEN, line(INITIAL_FEN, "e4 e5 Nf3", cp(35), 2), "white", 10);
    expect(a).toEqual({
        multipv: 2,
        score: cp(35),
        evalText: "+0.35",
        win: Math.round(winChanceFor(cp(35), "white")),
        san: ["e4", "e5", "Nf3"],
        uci: ["e2e4", "e7e5", "g1f3"],
        text: "1. e4 e5 2. Nf3",
        firstMove: "e4",
        captures: [],
        materialDelta: 0,
        balanceAfter: 0,
        materialText: "no captures",
        trade: null,
        mateIn: null,
        endsInMate: false,
        truncated: false,
        settled: true,
    });
    expect(formatLine(a, 2)).toBe(
        "2. [+0.35, White is slightly better] 1. e4 e5 2. Nf3 | no captures",
    );
});

test("annotateLine: exchanges that leave the material unchanged", () => {
    const a = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 Qxd5 Nc3 Qa5", cp(30)),
        "black",
        10,
    );
    expect(a.captures).toEqual(["White takes: pawn", "Black takes: pawn"]);
    expect(a.materialDelta).toBe(0);
    expect(a.balanceAfter).toBe(0);
    expect(a.trade).toBe("an even trade");
    expect(a.materialText).toBe(
        "an even trade: nothing is won or lost along this line; material afterwards: level",
    );
    expect(a.win).toBe(Math.round(winChanceFor(cp(30), "black")));
    expect(formatLine(a, 1)).toBe(
        "1. [+0.30, White is slightly better] 1. e4 d5 2. exd5 Qxd5 3. Nc3 Qa5 | White takes: pawn; Black takes: pawn | an even trade: nothing is won or lost along this line; material afterwards: level",
    );
});

test("annotateLine: change and balance differ when the start is not level", () => {
    const fen = "4k3/8/8/8/1p6/P1N5/8/4K3 b - - 0 1";
    const a = annotateLine(fen, line(fen, "bxa3 Kd2", cp(500)), "white", 10);
    expect(a.captures).toEqual(["Black takes: pawn"]);
    expect(a.materialDelta).toBe(-1);
    expect(a.balanceAfter).toBe(2);
    expect(a.materialText).toBe(
        "Black wins a pawn: Black gains 1 in material along this line; material afterwards: White +2",
    );
    const forBlack = annotateLine(fen, line(fen, "bxa3 Kd2", cp(500)), "black", 10);
    expect(forBlack.materialDelta).toBe(1);
    expect(forBlack.materialText).toBe(a.materialText);
    expect(forBlack.text).toBe("1... bxa3 2. Kd2");
});

test("annotateLine: the sacrifice note", () => {
    const sac = line(GREEK_GIFT_FEN, "Bxh7+ Kxh7 Ng5+ Kg8 Qh5", cp(250));
    const a = annotateLine(GREEK_GIFT_FEN, sac, "white", 10);
    expect(a.captures).toEqual(["White takes: pawn", "Black takes: bishop"]);
    expect(a.materialDelta).toBe(-2);
    expect(a.balanceAfter).toBe(-2);
    expect(a.materialText).toBe(
        "Black wins a bishop for a pawn: Black gains 2 in material along this line; material afterwards: Black +2; a sacrifice: the engine still rates the position at +2.50",
    );
    const losing = annotateLine(GREEK_GIFT_FEN, { ...sac, score: cp(-250) }, "white", 10);
    expect(losing.materialText).toBe(
        "Black wins a bishop for a pawn: Black gains 2 in material along this line; material afterwards: Black +2",
    );
});

test("annotateLine: the extra material does not help", () => {
    const grab = line(HANGING_KNIGHT_FEN, "Nxe5 Kd8", cp(-300));
    const a = annotateLine(HANGING_KNIGHT_FEN, grab, "white", 10);
    expect(a.materialDelta).toBe(3);
    expect(a.materialText).toBe(
        "White wins a knight: White gains 3 in material along this line; material afterwards: White +3; the extra material does not help: the engine rates the position at -3.00",
    );
    const good = annotateLine(HANGING_KNIGHT_FEN, { ...grab, score: cp(300) }, "white", 10);
    expect(good.materialText).toBe(
        "White wins a knight: White gains 3 in material along this line; material afterwards: White +3",
    );
});

test("annotateLine: a capturing promotion lists the capture apart from the promotion", () => {
    const fen = "1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1";
    const a = annotateLine(fen, line(fen, "axb8=Q+ Kd7", cp(1500)), "white", 10);
    expect(a.captures).toEqual(["White takes: rook", "White: promotion to queen"]);
    expect(a.trade).toBeNull();
});

test("annotateLine: a promotion counts as a material change", () => {
    const fen = "4k3/P7/8/8/8/8/8/4K3 w - - 0 1";
    const a = annotateLine(fen, line(fen, "a8=Q+ Kd7", cp(900)), "white", 10);
    expect(a.captures).toEqual(["White: promotion to queen"]);
    expect(a.materialDelta).toBe(8);
    expect(a.trade).toBeNull();
    expect(a.materialText).toBe(
        "White gains 8 in material along this line; material afterwards: White +9",
    );
});

test("annotateLine: cut at maxPlies", () => {
    const long = line(INITIAL_FEN, "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6", cp(30));
    const a = annotateLine(INITIAL_FEN, long, "white", 4);
    expect(a.san).toEqual(["e4", "e5", "Nf3", "Nc6"]);
    expect(a.uci).toHaveLength(4);
    expect(a.text).toBe("1. e4 e5 2. Nf3 Nc6");
    expect(a.truncated).toBe(true);
    expect(formatLine(a, 1)).toBe(
        "1. [+0.30, White is slightly better] 1. e4 e5 2. Nf3 Nc6 ... | no captures",
    );
});

test("annotateLine: a cut inside an exchange is extended to the recapture", () => {
    const exchange = line(INITIAL_FEN, "e4 d5 exd5 Qxd5", cp(30));
    const a = annotateLine(INITIAL_FEN, exchange, "white", 3);
    expect(a.san).toEqual(["e4", "d5", "exd5", "Qxd5"]);
    expect(a.truncated).toBe(false);
    expect(a.materialDelta).toBe(0);
    expect(annotateLine(INITIAL_FEN, exchange, "white", 2).san).toEqual(["e4", "d5"]);
});

test("annotateLine: the extension is at most two plies", () => {
    const chain = line(ROOK_CHAIN_FEN, "Nxd5 Rxd5 Rxd5 Rxd5 Rxd5", cp(-200));
    const one = annotateLine(ROOK_CHAIN_FEN, chain, "white", 1);
    expect(one.san).toEqual(["Nxd5", "Rxd5", "Rxd5"]);
    expect(one.truncated).toBe(true);
    expect(one.captures).toEqual(["White takes: pawn, rook", "Black takes: knight"]);
    const two = annotateLine(ROOK_CHAIN_FEN, chain, "white", 2);
    expect(two.san).toHaveLength(4);
    expect(two.truncated).toBe(true);
});

test("annotateLine: mate scores and a line that ends in mate", () => {
    const mate = annotateLine(
        MATE_FEN,
        line(MATE_FEN, "Ra8#", { type: "mate", value: 1 }),
        "white",
        10,
    );
    expect(mate.mateIn).toBe(1);
    expect(mate.endsInMate).toBe(true);
    expect(mate.evalText).toBe("#1");
    expect(mate.win).toBe(100);
    expect(mate.truncated).toBe(false);

    const long = line(INITIAL_FEN, "e4 e5 Nf3", { type: "mate", value: -3 });
    const cut = annotateLine(INITIAL_FEN, long, "black", 1);
    expect(cut.mateIn).toBe(-3);
    expect(cut.endsInMate).toBe(false);
    expect(cut.win).toBe(100);
    expect(cut.evalText).toBe("#-3");
    expect(annotateLine(INITIAL_FEN, long, "white", 10).win).toBe(0);
});

test("annotateLine with settle: the cut goes on through captures on other squares", () => {
    // 5. Bxc6 dxc6 6. Nxe5 Nxe4: the last two captures are on two squares.
    const moves = "e4 e5 Nf3 Nc6 Bb5 Nf6 Bxc6 dxc6 Nxe5 Nxe4";
    const plain = annotateLine(INITIAL_FEN, line(INITIAL_FEN, moves, cp(0)), "white", 9);
    expect(plain.san).toHaveLength(9);
    expect(plain.materialDelta).toBe(1);
    const settled = annotateLine(INITIAL_FEN, line(INITIAL_FEN, moves, cp(0)), "white", 9, {
        settle: true,
    });
    expect(settled.san).toHaveLength(10);
    expect(settled.materialDelta).toBe(0);
    expect(settled.settled).toBe(true);
});

test("annotateLine with settle: a capture that starts after a quiet end is a new exchange", () => {
    // Cut after 3... a6; 4. Bxc6 follows, but nothing was being exchanged at the cut.
    const a = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 e5 Nf3 Nc6 Bb5 a6 Bxc6", cp(0)),
        "white",
        6,
        { settle: true },
    );
    expect(a.san).toHaveLength(6);
    expect(a.settled).toBe(true);
    expect(a.materialText).toBe("no captures");
    // A cut right after a capture, with two quiet plies after it, is settled.
    const cut = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 Nf6 c4 c6 dxc6", cp(0)),
        "white",
        3,
        { settle: true },
    );
    expect(cut.san).toEqual(["e4", "d5", "exd5"]);
    expect(cut.settled).toBe(true);
    expect(formatLine(cut, 1)).toBe(
        "1. [0.00, about equal] 1. e4 d5 2. exd5 ... | White takes: pawn | White wins a pawn: White gains 1 in material along this line; material afterwards: White +1",
    );
});

test("annotateLine with settle: a cut just after a capture is final only when the count holds two plies on", () => {
    // Cut after 2. exd5; 2... Nf6 3. Bb5+ are quiet: the count two plies on is the same.
    const a = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 Nf6 Bb5+ c6 dxc6", cp(0)),
        "white",
        3,
        { settle: true },
    );
    expect(a.settled).toBe(true);
    // Cut after 2. exd5; after 2... c6 3. dxc6 the count has moved again.
    const b = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 c6 dxc6 Nxc6", cp(0)),
        "white",
        3,
        { settle: true },
    );
    expect(b.san).toHaveLength(3);
    expect(b.settled).toBe(false);
    expect(b.materialText).toContain(
        "captures go on after the last move shown, so this count is not final",
    );
});

test("annotateLine with settle: a check in between does not hide a recapture", () => {
    // 1... Qxd4 2. Ne7+ Kh8 3. Rxd4: two plies after the cut the count is the same, but the
    // rook takes back on d4.
    const fen = "6k1/8/1q6/3N4/3Q4/8/8/3R3K b - - 0 1";
    const a = annotateLine(fen, line(fen, "Qxd4 Ne7+ Kh8 Rxd4", cp(0)), "black", 1, {
        settle: true,
    });
    expect(a.san).toEqual(["Qxd4"]);
    expect(a.settled).toBe(false);
    expect(a.trade).toBeNull();
    expect(a.materialText).toContain("so this count is not final");
});

test("annotateLine with settle: a line that stops at a capture that can be taken back with a gain", () => {
    // 2. exd5 ends the engine's line, and 2... Qxd5 wins the pawn back.
    const open = annotateLine(INITIAL_FEN, line(INITIAL_FEN, "e4 d5 exd5", cp(0)), "white", 3, {
        settle: true,
    });
    expect(open.truncated).toBe(false);
    expect(open.settled).toBe(false);
    expect(open.trade).toBeNull();
    // 2. dxe5 ends it, and nothing can take on e5.
    const kept = annotateLine(INITIAL_FEN, line(INITIAL_FEN, "d4 e5 dxe5", cp(0)), "white", 3, {
        settle: true,
    });
    expect(kept.settled).toBe(true);
    expect(kept.trade).toBe("White wins a pawn");
});

/** Captures for `tradeText`: "w:queen b:rook" (w/b = the side that takes). */
function taken(spec: string): TradeItem[] {
    return spec.split(" ").map((item) => {
        const [side, role] = item.split(":");
        const color: Color = side === "w" ? "white" : "black";
        if (role.startsWith("=")) {
            return { color, captured: null, promotion: role.slice(1) as TradeItem["captured"] };
        }
        return { color, captured: role as TradeItem["captured"], promotion: null };
    });
}

test("tradeText: equal pieces cancel, then a bishop against a knight", () => {
    expect(tradeText(taken("w:queen b:queen"))).toBe("an even trade");
    expect(tradeText(taken("w:pawn b:pawn w:knight b:knight"))).toBe("an even trade");
    expect(tradeText(taken("w:bishop b:knight"))).toBe("an even trade");
    expect(tradeText(taken("b:bishop w:knight w:bishop b:bishop"))).toBe("an even trade");
    expect(tradeText(taken("b:pawn"))).toBe("Black wins a pawn");
    expect(tradeText(taken("w:knight b:pawn w:pawn w:pawn"))).toBe(
        "White wins a knight and a pawn",
    );
    expect(tradeText(taken("w:pawn w:pawn w:pawn"))).toBe("White wins three pawns");
});

test("tradeText: both sides keep something", () => {
    expect(tradeText(taken("w:rook b:queen"))).toBe("Black wins a queen for a rook");
    expect(tradeText(taken("w:rook b:knight"))).toBe(
        "White wins the exchange (a rook for a knight)",
    );
    expect(tradeText(taken("b:rook w:bishop"))).toBe(
        "Black wins the exchange (a rook for a bishop)",
    );
    // Not the exchange: two pieces on one side.
    expect(tradeText(taken("w:rook w:pawn b:knight"))).toBe(
        "White wins a rook and a pawn for a knight",
    );
    expect(tradeText(taken("w:rook b:knight b:pawn"))).toBe(
        "White wins a rook for a knight and a pawn",
    );
    // Equal value: the side that captured first, with what it took.
    expect(tradeText(taken("b:rook w:bishop w:pawn w:pawn"))).toBe(
        "Black takes a rook for a bishop and two pawns, even in value",
    );
    expect(tradeText(taken("w:queen w:pawn b:rook b:knight b:pawn b:pawn"))).toBe(
        "White takes a queen for a rook, a knight and a pawn, even in value",
    );
});

test("tradeText: none without captures or with a promotion", () => {
    expect(tradeText([])).toBeNull();
    expect(tradeText(taken("w:pawn b:=queen"))).toBeNull();
});

test("evalWords: the bounds", () => {
    const mate = (value: number): EngineScore => ({ type: "mate", value });
    expect(evalWords(mate(3))).toBe("White has a forced mate");
    expect(evalWords(mate(-1))).toBe("Black has a forced mate");
    expect(evalWords(cp(0))).toBe("about equal");
    expect(evalWords(cp(29))).toBe("about equal");
    expect(evalWords(cp(-29))).toBe("about equal");
    // The printed value decides: 29.6 prints as +0.30.
    expect(evalWords(cp(29.6))).toBe("White is slightly better");
    expect(evalWords(cp(30))).toBe("White is slightly better");
    expect(evalWords(cp(-89))).toBe("Black is slightly better");
    expect(evalWords(cp(-90))).toBe("Black is clearly better");
    expect(evalWords(cp(199))).toBe("White is clearly better");
    expect(evalWords(cp(200))).toBe("White is winning");
    expect(evalWords(cp(-633))).toBe("Black is winning");
});

test("materialBalance: never 'equal'", () => {
    expect(materialBalance(0)).toBe("level");
    expect(materialBalance(3)).toBe("White +3");
    expect(materialBalance(-4)).toBe("Black +4");
});

test("annotateLine: the trade comes first; none for a mate score, a mate or an unsettled count", () => {
    const fen = "4k3/8/8/3q4/8/8/3R4/3RK3 w - - 0 1";
    const a = annotateLine(fen, line(fen, "Rxd5 Ke7", cp(900)), "white", 10);
    expect(a.trade).toBe("White wins a queen");
    expect(a.materialText).toBe(
        "White wins a queen: White gains 9 in material along this line; material afterwards: White +10",
    );
    const mated = annotateLine(fen, line(fen, "Rxd5 Ke7", { type: "mate", value: 5 }), "white", 10);
    expect(mated.trade).toBeNull();
    expect(mated.materialText).toBe(
        "White gains 9 in material along this line; material afterwards: White +10",
    );
    const mateFen = "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1";
    const endsInMate = annotateLine(mateFen, line(mateFen, "Ra8#", cp(2000)), "white", 10);
    expect(endsInMate.trade).toBeNull();
    const open = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 c6 dxc6 Nxc6", cp(0)),
        "white",
        3,
        { settle: true },
    );
    expect(open.settled).toBe(false);
    expect(open.trade).toBeNull();
});

test("countedFrom: the line's own trade, then the count from the earlier point in plain words", () => {
    const fen = "4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1";
    const a = annotateLine(fen, line(fen, "Nxe5 Kd8", cp(300)), "white", 10);
    expect(countedFrom(a, "white", -3, "16... Nxd4 (played just before)").materialText).toBe(
        "in this line White wins a knight; counting 16... Nxd4 (played just before) as well: nothing is won or lost; material afterwards: White +3",
    );
    expect(countedFrom(a, "white", 1, "16. Nxe5 (the move played)").materialText).toBe(
        "in this line White wins a knight; counting 16. Nxe5 (the move played) as well: White gains 4 in material; material afterwards: White +3",
    );
    const even = annotateLine(
        INITIAL_FEN,
        line(INITIAL_FEN, "e4 d5 exd5 Qxd5", cp(30)),
        "white",
        10,
    );
    expect(countedFrom(even, "black", 1, "1. e4 (the move played)").materialText).toBe(
        "in this line, an even trade; counting 1. e4 (the move played) as well: Black gains 1 in material; material afterwards: level",
    );
    const quiet = annotateLine(INITIAL_FEN, line(INITIAL_FEN, "e4 e5", cp(30)), "white", 10);
    expect(formatLine(countedFrom(quiet, "white", 3, "1. Nxe5 (played just before)"), 1)).toBe(
        "1. [+0.30, White is slightly better] 1. e4 e5 | no captures | counting 1. Nxe5 (played just before) as well: White gains 3 in material; material afterwards: level",
    );
});

test("formatLine: words and a note inside the brackets", () => {
    const a = annotateLine(INITIAL_FEN, line(INITIAL_FEN, "e4 e5", cp(-451)), "white", 10);
    expect(formatLine(a, null)).toBe("[-4.51, Black is winning] 1. e4 e5 | no captures");
    expect(
        formatLine(
            a,
            2,
            "Black is winning, no forced mate in this line",
            "White's winning chances 14%, better than the move played (9%)",
        ),
    ).toBe(
        "2. [-4.51, Black is winning, no forced mate in this line; White's winning chances 14%, better than the move played (9%)] 1. e4 e5 | no captures",
    );
});
