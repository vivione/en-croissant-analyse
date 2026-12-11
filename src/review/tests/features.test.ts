import { INITIAL_FEN } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { parseUci } from "chessops/util";
import { expect, test } from "vitest";
import {
    describeBalance,
    describeMaterial,
    describePieces,
    describeSacrifice,
    describeTerminal,
    gameMinorHomes,
    moveFacts,
    positionFacts,
} from "../features";
import { buildReviewGame, legalMoves, parsePosition } from "../game";
import { countMaterial } from "../material";

function material(fen: string) {
    return countMaterial(parsePosition(fen));
}

function facts(fen: string, san: string) {
    const pos = parsePosition(fen);
    const move = parseSan(pos, san);
    expect(move, `${san} must be legal in ${fen}`).toBeDefined();
    return moveFacts(pos, move as NormalMove);
}

const GREEK_GIFT_FEN = "r1bq1rk1/pppn1ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R2QK2R w KQ - 0 8";

test("describePieces on the start position and without pawns", () => {
    expect(describePieces(parsePosition(INITIAL_FEN))).toEqual({
        white: "Ke1, Qd1, Ra1, Rh1, Bc1, Bf1, Nb1, Ng1; pawns a2 b2 c2 d2 e2 f2 g2 h2",
        black: "Ke8, Qd8, Ra8, Rh8, Bc8, Bf8, Nb8, Ng8; pawns a7 b7 c7 d7 e7 f7 g7 h7",
    });
    expect(describePieces(parsePosition("4k3/8/8/8/8/8/8/R3K2R w - - 0 1"))).toEqual({
        white: "Ke1, Ra1, Rh1; no pawns",
        black: "Ke8; no pawns",
    });
});

test("pawns are listed by file, then rank", () => {
    const pos = parsePosition("4k3/8/8/8/3P4/4P3/PP3PPP/4K3 w - - 0 1");
    expect(describePieces(pos).white).toBe("Ke1; pawns a2 b2 d4 e3 f2 g2 h2");
});

test("describeMaterial: start position, a lead, equal totals with different pieces", () => {
    expect(describeMaterial(material(INITIAL_FEN))).toBe("Material is level (39 v 39).");
    expect(describeMaterial(material("2b1k3/pppp4/8/8/8/8/PPPP4/R3K3 w - - 0 1"))).toBe(
        "White is ahead by 2 (White: 9, Black: 7): White has a rook for a bishop.",
    );
    expect(describeMaterial(material("4k3/ppp5/8/8/8/8/PPPP4/4K3 w - - 0 1"))).toBe(
        "White is ahead by 1 (White: 4, Black: 3): White has an extra pawn.",
    );
    expect(describeMaterial(material("1q2k3/8/8/8/8/8/8/R3K2R w - - 0 1"))).toBe(
        "White is ahead by 1 (White: 10, Black: 9): White has two rooks for a queen.",
    );
    expect(describeMaterial(material("3qk3/pp6/8/8/8/8/8/4K3 w - - 0 1"))).toBe(
        "Black is ahead by 11 (White: 0, Black: 11): Black has an extra queen and two extra pawns.",
    );
    expect(describeMaterial(material("2b1k3/pppppp2/8/8/8/8/PPPP4/R3K3 w - - 0 1"))).toBe(
        "Material is level (9 v 9), but White has a rook for a bishop and two pawns.",
    );
});

test("describeBalance", () => {
    expect(describeBalance(material(INITIAL_FEN))).toBe("equal");
    expect(describeBalance(material("2b1k3/pppp4/8/8/8/8/PPPP4/R3K3 w - - 0 1"))).toBe("White +2");
    expect(describeBalance(material("2n1k3/pppp4/8/8/8/8/P7/4K3 w - - 0 1"))).toBe("Black +6");
});

test("describeTerminal", () => {
    expect(describeTerminal("checkmate")).toBe("checkmate");
    expect(describeTerminal("stalemate")).toBe("stalemate (draw)");
    expect(describeTerminal("repetition")).toBe("draw by threefold repetition");
    expect(describeTerminal("fifty_moves")).toBe("draw by the fifty-move rule");
    expect(describeTerminal("insufficient_material")).toBe(
        "draw, neither side has enough material to mate",
    );
});

test("positionFacts: a hanging piece is in captures and in enPrise with its SEE", () => {
    const f = positionFacts(parsePosition("4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1"));
    expect(f.turn).toBe("white");
    expect(f.inCheck).toBe(false);
    expect(f.captures.map((c) => [c.san, c.see])).toEqual([["Nxe5", 3]]);
    expect(f.captureCount).toBe(1);
    // If it were Black's move, the e5 knight could take the f3 knight for free.
    expect(f.enPrise.map((c) => [c.san, c.victim, c.see])).toEqual([["Nxf3+", "knight", 3]]);
    expect(f.materialText).toBe("Material is level (3 v 3).");
});

test("positionFacts: a piece attacked only by a pinned piece is not en prise", () => {
    const f = positionFacts(parsePosition("4k3/pppn1ppp/8/1BN5/8/8/PPP2PPP/6K1 w - - 0 1"));
    expect(f.enPrise).toEqual([]);
    expect(f.captures.map((c) => c.san)).toContain("Nxd7");
});

test("positionFacts: enPrise is empty when the side to move is in check", () => {
    const f = positionFacts(parsePosition("4k3/8/8/8/8/5n2/3R4/4K3 w - - 0 1"));
    expect(f.inCheck).toBe(true);
    expect(f.enPrise).toEqual([]);
});

test("positionFacts: checks lists exactly the checking moves", () => {
    const f = positionFacts(parsePosition("4k3/8/8/8/8/8/8/R3K3 w - - 0 1"));
    expect(f.checks).toEqual(["Ra8+"]);
    expect(f.checkCount).toBe(1);
    const quiet = positionFacts(parsePosition(INITIAL_FEN));
    expect(quiet.checks).toEqual([]);
    expect(quiet.checkCount).toBe(0);
    expect(quiet.legalMoves).toBe(20);
});

test("positionFacts: long capture and check lists are cut to six, with the totals kept", () => {
    const fen = "k7/8/8/2ppp3/2pQp3/2ppp3/8/K7 w - - 0 1";
    const pos = parsePosition(fen);
    const f = positionFacts(pos);
    expect(f.captureCount).toBe(8);
    expect(f.captures).toHaveLength(6);
    const sees = f.captures.map((c) => c.see);
    expect([...sees].sort((a, b) => b - a)).toEqual(sees);

    const open = parsePosition("6k1/8/8/8/3Q4/8/8/K7 w - - 0 1");
    const all = legalMoves(open)
        .map((m) => makeSan(open, m))
        .filter((san) => san.endsWith("+") || san.endsWith("#"));
    const g = positionFacts(open);
    expect(all.length).toBeGreaterThan(6);
    expect(g.checkCount).toBe(all.length);
    expect(g.checks).toHaveLength(6);
    for (const san of g.checks) expect(all).toContain(san);
});

test("structure: passed, doubled and isolated pawns, open files, kings", () => {
    const f = positionFacts(parsePosition("4k3/p7/8/1P6/8/2P5/2P1P3/4K3 w - - 0 20"));
    expect(f.structure).toEqual([
        "White passed pawns: c2, c3, e2",
        "White doubled pawns on the c-file",
        "White isolated pawns: e2",
        "Black isolated pawns: a7",
        "Open files: d, f, g, h",
        "White king on e1 (no castling rights left)",
        "Black king on e8 (no castling rights left)",
    ]);
});

test("structure: doubled pawns on several files and black passed pawns", () => {
    const f = positionFacts(parsePosition("4k3/8/8/8/p7/PP1P4/PP1P4/5K2 w - - 0 30"));
    expect(f.structure).toContain("White doubled pawns on the a-, b- and d-files");
    expect(f.structure).not.toContain("Black passed pawns: a4");
    const g = positionFacts(parsePosition("4k3/8/8/8/p7/8/3P4/5K2 w - - 0 30"));
    expect(g.structure).toContain("Black passed pawns: a4");
    expect(g.structure).toContain("White passed pawns: d2");
});

test("structure: bishop pair only with bishops on both colours", () => {
    const pair = positionFacts(parsePosition("2b1k3/8/8/8/8/8/8/2B1KB2 w - - 0 30"));
    expect(pair.structure).toContain("White has the bishop pair");
    const sameColour = positionFacts(parsePosition("4k3/8/8/8/8/8/8/2B1K1B1 w - - 0 30"));
    expect(sameColour.structure.some((s) => s.includes("bishop pair"))).toBe(false);
    const both = positionFacts(parsePosition("2b1kb2/8/8/8/8/8/8/2B1KB2 w - - 0 30"));
    expect(both.structure.some((s) => s.includes("bishop pair"))).toBe(false);
});

test("structure: castling rights and undeveloped minor pieces", () => {
    const start = positionFacts(parsePosition(INITIAL_FEN));
    expect(start.structure).toEqual([
        "White king on e1 (may still castle both sides)",
        "Black king on e8 (may still castle both sides)",
        "Undeveloped minor pieces: White Bc1, Bf1, Nb1, Ng1; Black Bc8, Bf8, Nb8, Ng8",
    ]);
    const some = positionFacts(parsePosition("r3k2r/8/8/8/8/8/8/R3K2R w Kq - 0 1"));
    expect(some.structure).toContain("White king on e1 (may still castle kingside)");
    expect(some.structure).toContain("Black king on e8 (may still castle queenside)");
    const developed = positionFacts(
        parsePosition("r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4"),
    );
    expect(developed.structure).toContain("Undeveloped minor pieces: White Bc1, Nb1; Black Bc8");
    const late = positionFacts(
        parsePosition("r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 16"),
    );
    expect(late.structure.some((s) => s.startsWith("Undeveloped"))).toBe(false);
});

test("moveFacts: quiet move and capture", () => {
    const quiet = facts(INITIAL_FEN, "e4");
    expect(quiet).toMatchObject({
        san: "e4",
        piece: "pawn",
        from: "e2",
        to: "e4",
        captured: null,
        promotion: null,
        castle: null,
        enPassant: false,
        check: false,
        mate: false,
        see: 0,
        sacrifice: null,
        text: "pawn from e2 to e4",
    });
    const capture = facts("4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1", "Nxe5");
    expect(capture).toMatchObject({
        piece: "knight",
        captured: "knight",
        see: 3,
        text: "knight from f3 to e5, capturing a knight",
    });
});

test("moveFacts: en passant and promotion", () => {
    const ep = facts("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2", "exd6");
    expect(ep).toMatchObject({
        enPassant: true,
        captured: "pawn",
        to: "d6",
        text: "pawn from e5 to d6, capturing a pawn en passant",
    });
    const promo = facts("4k3/P7/8/8/8/8/8/4K3 w - - 0 1", "a8=Q+");
    expect(promo).toMatchObject({
        promotion: "queen",
        check: true,
        text: "pawn from a7 to a8, promoting to a queen, with check",
    });
});

test("moveFacts: both castlings report the king's destination", () => {
    const fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
    const pos = parsePosition(fen);
    const short = moveFacts(pos, parseUci("e1h1") as NormalMove);
    expect(short).toMatchObject({
        san: "O-O",
        piece: "king",
        from: "e1",
        to: "g1",
        castle: "kingside",
        captured: null,
        see: 0,
        text: "castles kingside",
    });
    const long = moveFacts(pos, parseUci("e1a1") as NormalMove);
    expect(long).toMatchObject({ san: "O-O-O", to: "c1", castle: "queenside" });
});

test("moveFacts: check and mate", () => {
    expect(facts("4k3/8/8/8/8/8/8/R3K3 w - - 0 1", "Ra8+")).toMatchObject({
        check: true,
        mate: false,
        text: "rook from a1 to a8, with check",
    });
    expect(facts("6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1", "Ra8#")).toMatchObject({
        check: true,
        mate: true,
        text: "rook from a1 to a8, giving checkmate",
    });
});

test("moveFacts: a bishop sacrifice is reported with the capture that takes it", () => {
    const pos = parsePosition(GREEK_GIFT_FEN);
    const move = parseSan(pos, "Bxh7+") as NormalMove;
    const f = moveFacts(pos, move);
    expect(f.see).toBeLessThan(0);
    expect(f.sacrifice).not.toBeNull();
    expect(f.sacrifice?.capture.san).toBe("Kxh7");
    expect(describeSacrifice(pos, move, f.sacrifice!)).toBe(
        "it leaves the bishop on h7 to be taken (Kxh7)",
    );
});

/** The move `san` in `fen`, checked for legality. */
function sanMove(fen: string, san: string): NormalMove {
    const move = parseSan(parsePosition(fen), san) as NormalMove | undefined;
    expect(move, `${san} must be legal in ${fen}`).toBeDefined();
    return move as NormalMove;
}

test("captures and enPrise leave out a recapture by a piece pinned to its king", () => {
    // Nxd4 cxd4 and the f5 knight cannot take back: Rf1 pins it to the king on f8.
    const blackToMove = "5k2/8/2n5/5n2/3N4/2P5/8/5R1K b - - 0 1";
    const captures = positionFacts(parsePosition(blackToMove)).captures;
    expect(captures.map((c) => [c.san, c.see])).toEqual([["Nxd4", 0]]);
    expect(moveFacts(parsePosition(blackToMove), sanMove(blackToMove, "Nxd4")).see).toBe(0);
    const whiteToMove = positionFacts(parsePosition("5k2/8/2n5/5n2/3N4/2P5/8/5R1K w - - 0 1"));
    expect(whiteToMove.enPrise).toEqual([]);
    // Without the pin (no rook on f1) the second knight does take back and Black wins a pawn.
    const unpinned = "5k2/8/2n5/5n2/3N4/2P5/8/7K b - - 0 1";
    expect(moveFacts(parsePosition(unpinned), sanMove(unpinned, "Ncxd4")).see).toBe(1);
    const hanging = positionFacts(parsePosition("5k2/8/2n5/5n2/3N4/2P5/8/7K w - - 0 1")).enPrise;
    expect(hanging.map((c) => [c.victim, c.see])).toEqual([["knight", 1]]);
});

test("undeveloped minor pieces in Chess960 use the game's own starting squares", () => {
    const root = "nrbkrnqb/pppppppp/8/8/8/8/PPPPPPPP/NRBKRNQB w KQkq - 0 1";
    const game = buildReviewGame(root, ["d4", "d5", "e3", "Bf5"]);
    const last = parsePosition(game.plies[3].fenAfter);
    const facts = positionFacts(last, gameMinorHomes(game, 5));
    expect(facts.structure).toContain(
        "Undeveloped minor pieces: White Bc1, Bh1, Na1, Nf1; Black Bh8, Na8, Nf8",
    );
});

test("undeveloped minor pieces: a piece that left and came back is not undeveloped", () => {
    const game = buildReviewGame(INITIAL_FEN, ["Nf3", "Nf6", "Ng1", "Ng8"]);
    const facts = positionFacts(parsePosition(game.plies[3].fenAfter), gameMinorHomes(game, 5));
    expect(facts.structure).toContain(
        "Undeveloped minor pieces: White Bc1, Bf1, Nb1; Black Bc8, Bf8, Nb8",
    );
    // Before the knights moved, all eight count.
    expect(gameMinorHomes(game, 1)?.length).toBe(8);
});

test("undeveloped minor pieces are left out when the game starts from a set-up position", () => {
    const root = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3";
    const game = buildReviewGame(root, ["Bc4"]);
    expect(gameMinorHomes(game, 1)).toBeNull();
    const facts = positionFacts(parsePosition(root), gameMinorHomes(game, 1));
    expect(facts.structure.some((s) => s.startsWith("Undeveloped"))).toBe(false);
});
