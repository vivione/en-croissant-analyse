import type { Chess } from "chessops/chess";
import { INITIAL_FEN } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { parseSquare } from "chessops/util";
import { expect, test } from "vitest";
import { buildReviewGame, normalizeUci, parsePosition } from "../game";
import {
    countMaterial,
    detectSacrifice,
    exchangeGain,
    legalCaptures,
    moveGain,
    passTurn,
    pieceValue,
    see,
} from "../material";

/** The position and a SAN move, both checked for legality. */
function setup(fen: string, san: string): { pos: Chess; move: NormalMove } {
    const pos = parsePosition(fen);
    const parsed = parseSan(pos, san);
    expect(parsed, `${san} must be legal in ${fen}`).toBeDefined();
    const move = parsed as NormalMove;
    expect(pos.isLegal(move)).toBe(true);
    return { pos, move };
}

function sq(name: string): number {
    return parseSquare(name) as number;
}

const CASTLE_FEN = "r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R w KQkq - 0 1";
const LEGAL_FEN = "rn1qkbnr/ppp2p1p/3p2p1/4p3/2B1P1b1/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 0 5";
const DESPERADO_FEN = "r2qkbnr/B1pn1p2/1p2p3/3p4/3P3P/4PN2/PPP2PP1/RN1QKB1R w KQkq - 0 8";

test("pieceValue and countMaterial", () => {
    expect(pieceValue("queen")).toBe(9);
    expect(pieceValue("king")).toBe(0);
    const start = countMaterial(parsePosition(INITIAL_FEN));
    expect(start.white).toBe(39);
    expect(start.black).toBe(39);
    expect(start.diff).toBe(0);
    expect(start.pieces.white).toEqual({ pawn: 8, knight: 2, bishop: 2, rook: 2, queen: 1 });
    const odd = countMaterial(parsePosition("4k3/8/4p3/8/8/8/8/3QK3 w - - 0 1"));
    expect(odd.white).toBe(9);
    expect(odd.black).toBe(1);
    expect(odd.diff).toBe(8);
});

test("SEE: queen takes an undefended pawn: +1", () => {
    const { pos, move } = setup("4k3/8/8/3p4/8/8/8/3QK3 w - - 0 1", "Qxd5");
    expect(see(pos, move)).toBe(1);
});

test("SEE: queen takes a pawn defended by a pawn: 1 - 9 = -8", () => {
    const { pos, move } = setup("4k3/8/4p3/3p4/8/8/8/3QK3 w - - 0 1", "Qxd5");
    expect(see(pos, move)).toBe(-8);
});

test("SEE: quiet queen move onto a square attacked by a pawn: -9", () => {
    const { pos, move } = setup("4k3/8/4p3/8/8/8/8/3QK3 w - - 0 1", "Qd5");
    expect(see(pos, move)).toBe(-9);
});

test("SEE: rook takes rook, the king recaptures: 5 - 5 = 0", () => {
    const { pos, move } = setup("3rk3/8/8/8/8/8/8/3RK3 w - - 0 1", "Rxd8+");
    expect(see(pos, move)).toBe(0);
});

test("SEE: x-ray rook behind the capturer joins the exchange", () => {
    // Rxd7 (+5), Rxd7 (-5), Rxd7 with the d1 rook through the vacated d2 (+5), Kxd7 (-5).
    // Gains 5, 0, 5, 0; folding back: min(5, -0) = 0, min(0, -0) = 0, min(5, -0) = 0 => 0.
    const { pos, move } = setup("3rk3/3r4/8/8/8/8/3R4/3RK3 w - - 0 1", "Rxd7");
    expect(see(pos, move)).toBe(0);
});

test("SEE: knight takes a pawn defended by a pawn: 1 - 3 = -2", () => {
    const { pos, move } = setup("4k3/8/2p5/3p4/8/4N3/8/4K3 w - - 0 1", "Nxd5");
    expect(see(pos, move)).toBe(-2);
});

test("SEE: a pawn promoting inside the exchange counts as a queen", () => {
    // Rxb8 (+3) Rxb8 (-5) axb8=Q (+5 +8) Qxb8 (-9): gains 3, 2, 11, -2 => fold 2, -2, 2.
    // The chapter writes "Rxb8+", but the d8 queen shields the h8 king: the SAN is "Rxb8".
    const { pos, move } = setup("rb1q3k/P7/8/8/8/8/8/1R4K1 w - - 0 1", "Rxb8");
    expect(see(pos, move)).toBe(2);
});

test("SEE: a piece pinned to its king does not recapture", () => {
    // ...Nxd4 cxd4, and the f5 knight cannot take back: Rf1 pins it to the king on f8.
    const pinned = setup("5k2/8/2n5/5n2/3N4/2P5/8/5R1K b - - 0 1", "Nxd4");
    expect(see(pinned.pos, pinned.move)).toBe(0);
    // Without the rook the second knight takes back and Black wins a pawn.
    const free = setup("5k2/8/2n5/5n2/3N4/2P5/8/7K b - - 0 1", "Ncxd4");
    expect(see(free.pos, free.move)).toBe(1);
});

test("SEE: a pinned piece still captures along the line of the pin", () => {
    // ...Qe5 pins the rook to the king, but the rook can take the queen itself: 9 - 5.
    const { pos, move } = setup("6k1/8/3p4/7q/8/8/4R3/4K3 b - - 0 1", "Qe5");
    expect(see(pos, move)).toBe(-4);
});

test("SEE: a capture that uncovers a check cannot be answered by recapturing", () => {
    // Rxd5+ opens the a3 bishop's diagonal to f8, so ...exd5 is not legal: the knight is won.
    const { pos, move } = setup("5knr/8/3Rp3/3n3p/5P2/B3PN1P/P7/2R1K3 w - - 1 27", "Rxd5+");
    expect(see(pos, move)).toBe(3);
});

test("SEE: a pin that only appears during the exchange counts", () => {
    // ...Rc6 Rxc6: the d6 rook has left the a3-f8 diagonal, so the e7 knight is now pinned and
    // cannot take back. The rook is simply lost.
    const { pos, move } = setup("5knr/4n3/3Rp3/7p/5P2/B3PN1P/P1r5/R3K3 b Q - 1 25", "Rc6");
    expect(see(pos, move)).toBe(-5);
});

test("SEE and moveGain of en passant", () => {
    const alone = setup("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1", "exd6");
    expect(see(alone.pos, alone.move)).toBe(1);
    expect(moveGain(alone.pos, alone.move)).toBe(1);
    const defended = setup("4k3/2p5/8/3pP3/8/8/8/4K3 w - d6 0 1", "exd6");
    expect(see(defended.pos, defended.move)).toBe(0);
});

test("castling: SEE 0, moveGain 0, not a capture", () => {
    const { pos, move } = setup(CASTLE_FEN, "O-O");
    expect(move.to).toBe(sq("h1"));
    expect(see(pos, move)).toBe(0);
    expect(moveGain(pos, move)).toBe(0);
    const kingCaptures = legalCaptures(pos).filter((c) => c.attacker === "king");
    expect(kingCaptures).toEqual([]);
});

test("castling is not a sacrifice by itself (the rook on its own square is no offer)", () => {
    const { pos, move } = setup("r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1", "O-O");
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("castling away from a piece the king was guarding does leave it", () => {
    // In the chapter's castling position the e1 king guards the d2 queen against Qxd2; after O-O
    // nothing does, so the rule (correctly) reports the queen as offered: Qxd2 wins 9.
    const { pos, move } = setup(CASTLE_FEN, "O-O");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(9);
    expect(sac?.capture.san).toBe("Qxd2");
});

test("moveGain of promotions", () => {
    const push = setup("7k/4P3/8/8/8/8/r7/6K1 w - - 0 1", "e8=Q+");
    expect(moveGain(push.pos, push.move)).toBe(8);
    const take = setup("1n5k/P7/8/8/8/8/8/6K1 w - - 0 1", "axb8=N");
    expect(moveGain(take.pos, take.move)).toBe(5);
});

test("exchangeGain: optional capture, never negative", () => {
    const free = parsePosition("4k3/8/8/3p4/8/8/8/3QK3 w - - 0 1");
    expect(exchangeGain(free.board, sq("d5"), "white")).toBe(1);
    const defended = parsePosition("4k3/8/4p3/3p4/8/8/8/3QK3 w - - 0 1");
    expect(exchangeGain(defended.board, sq("d5"), "white")).toBe(0);
    expect(exchangeGain(defended.board, sq("d4"), "white")).toBe(0);
    expect(exchangeGain(defended.board, sq("d1"), "white")).toBe(0);
    // The e6 pawn is attacked by nothing.
    expect(exchangeGain(defended.board, sq("e6"), "white")).toBe(0);
    // A lone king can take an undefended piece, not a defended one.
    const king = parsePosition("4k3/8/8/8/8/8/3n4/4K3 w - - 0 1");
    expect(exchangeGain(king.board, sq("d2"), "white")).toBe(3);
    const guarded = parsePosition("4k3/8/8/8/8/2p5/3n4/4K3 w - - 0 1");
    expect(exchangeGain(guarded.board, sq("d2"), "white")).toBe(0);
});

test("exchangeGain: a pinned attacker wins nothing", () => {
    const pinned = parsePosition("5k2/8/8/5n2/3N4/8/8/5R1K w - - 0 1");
    expect(exchangeGain(pinned.board, sq("d4"), "black")).toBe(0);
    const free = parsePosition("5k2/8/8/5n2/3N4/8/8/7K w - - 0 1");
    expect(exchangeGain(free.board, sq("d4"), "black")).toBe(3);
});

test("legalCaptures: sorted by SEE then victim, queen promotion only", () => {
    const pos = parsePosition("1n5k/P7/8/8/8/8/8/6K1 w - - 0 1");
    const captures = legalCaptures(pos);
    expect(captures.map((c) => c.san)).toEqual(["axb8=Q+"]);
    expect(captures[0].see).toBe(11);
    expect(captures[0].victim).toBe("knight");
    expect(captures[0].uci).toBe("a7b8q");

    // Rxa7 wins a free rook (+5), Qxd5 a free pawn (+1).
    const mixed = parsePosition("4k3/r7/8/3p4/8/8/8/R2QK3 w - - 0 1");
    const list = legalCaptures(mixed);
    expect(list.map((c) => c.san)).toEqual(["Rxa7", "Qxd5"]);
    expect(list.map((c) => c.see)).toEqual([5, 1]);

    const ep = parsePosition("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1");
    expect(legalCaptures(ep).map((c) => [c.san, c.victim])).toEqual([["exd6", "pawn"]]);
});

test("legalCaptures: equal SEE puts the more valuable victim first", () => {
    // Nxd5 exd5 (3 - 3 = 0) is generated first (c3 < h4), Rxh8+ Kxh8 (5 - 5 = 0) takes a rook.
    const pos = parsePosition("6kr/8/4p3/3n4/7R/2N5/8/4K3 w - - 0 1");
    const list = legalCaptures(pos);
    expect(list.map((c) => [c.san, c.see])).toEqual([
        ["Rxh8+", 0],
        ["Nxd5", 0],
    ]);
});

test("passTurn swaps the side to move and drops en passant", () => {
    const ep = parsePosition("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1");
    const passed = passTurn(ep);
    expect(passed).not.toBe(null);
    expect(passed?.turn).toBe("black");
    expect(passed?.epSquare).toBe(undefined);
    const check = parsePosition("4k3/8/8/8/8/8/8/r3K3 w - - 0 1");
    expect(passTurn(check)).toBe(null);
});

test("sacrifice: queen moved into a pawn's capture, value 9", () => {
    const { pos, move } = setup("4k3/8/4p3/8/8/8/8/3QK3 w - - 0 1", "Qd5");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(9);
    expect(sac?.capture.san).toBe("exd5");
});

test("sacrifice: an even rook trade is not a sacrifice", () => {
    const { pos, move } = setup("3rk3/8/8/8/8/8/8/3RK3 w - - 0 1", "Rxd8+");
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: bishop takes a pawn and the king takes it for nothing, value 3 - 1 = 2", () => {
    const { pos, move } = setup("4k3/5p2/8/8/2B5/8/8/4K3 w - - 0 1", "Bxf7+");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(2);
    expect(sac?.capture.san).toBe("Kxf7");
});

test("sacrifice: a knight that was already hanging is not newly offered", () => {
    const { pos, move } = setup("4k3/8/8/3p4/4N3/8/P7/4K3 w - - 0 1", "a3");
    expect(exchangeGain(pos.board, sq("e4"), "black")).toBe(3);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: the mover wins the queen back elsewhere, so it is not one", () => {
    // After Nd4 cxd4 the h1 rook takes the h5 queen (SEE 9 >= offer 3).
    const { pos, move } = setup("4k3/8/8/2p4q/8/1N6/8/4K2R w - - 0 1", "Nd4");
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: a queen that only a pinned knight attacks is not offered", () => {
    const pinned = setup("5k2/8/8/5n2/8/8/8/3Q1R1K w - - 0 1", "Qd4");
    expect(detectSacrifice(pinned.pos, pinned.move)).toBe(null);
    const free = setup("5k2/8/8/5n2/8/8/8/3Q3K w - - 0 1", "Qd4");
    expect(detectSacrifice(free.pos, free.move)?.value).toBe(9);
});

test("sacrifice: a pawn left en prise is below the threshold", () => {
    const { pos, move } = setup("4k3/8/8/3p4/8/8/4P3/4K3 w - - 0 1", "e4");
    expect(legalCaptures(parsePosition("4k3/8/8/3p4/4P3/8/8/4K3 b - - 0 1"))[0].see).toBe(1);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: a trapped bishop grabbing a defended pawn (desperado) is not one", () => {
    const { pos, move } = setup(DESPERADO_FEN, "Bxb6");
    expect(exchangeGain(pos.board, sq("a7"), "black")).toBe(3);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: a knight forked by a pawn taking a defended pawn is not one", () => {
    const { pos, move } = setup("4k3/p7/1p6/3p4/2N1B3/8/8/4K3 w - - 0 1", "Nxb6");
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: Legal's mate leaves the queen, value 6 - 1 = 5", () => {
    const { pos, move } = setup(LEGAL_FEN, "Nxe5");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(5);
    expect(sac?.capture.san).toBe("Bxd1");
    expect(sac?.capture.see).toBe(6);
    const after = pos.clone();
    after.play(move);
    expect(normalizeUci(after, "g4d1")).toBe("g4d1");
});

/** Opera Game (Morphy, Paris 1858) after 9... b5. */
const OPERA = ["e4", "e5", "Nf3", "d6", "d4", "Bg4", "dxe5", "Bxf3", "Qxf3", "dxe5", "Bc4", "Nf6"];
const OPERA_FEN = buildReviewGame(INITIAL_FEN, [...OPERA, "Qb3", "Qe7", "Nc3", "c6", "Bg5", "b5"])
    .plies[17].fenAfter;

test("sacrifice: Opera Game 10. Nxb5, a knight for two pawns, value 1", () => {
    // cxb5 wins the knight (3) and loses the pawn to Bxb5+ (1); the knight had taken a pawn (1).
    const { pos, move } = setup(OPERA_FEN, "Nxb5");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(1);
    expect(sac?.capture.san).toBe("cxb5");
    expect(sac?.capture.victim).toBe("knight");
});

test("sacrifice: a rook for a bishop and the recapturing pawn, value 1", () => {
    // Rxd6 cxd6 Bxd6: Black wins 5 - 1 = 4 on d6, White took a bishop (3).
    const { pos, move } = setup("7k/2p5/3b4/8/5B2/8/8/3R2K1 w - - 0 1", "Rxd6");
    const sac = detectSacrifice(pos, move);
    expect(sac?.value).toBe(1);
    expect(sac?.capture.san).toBe("cxd6");
    expect(sac?.capture.see).toBe(4);
});

test("sacrifice: a knight traded back with a pawn lost is one pawn down, not a sacrifice", () => {
    // Nc4 Bxc4 dxc4 Nxc4: the knights go off and White has won a pawn (3 - 3 + 1).
    const { pos, move } = setup("6k1/8/1n6/3pN3/8/3B4/8/6K1 b - - 0 1", "Nc4");
    const after = pos.clone();
    after.play(move);
    const taking = legalCaptures(after).filter((capture) => capture.move.to === move.to);
    expect(taking.map((capture) => [capture.victim, capture.see])).toEqual([
        ["knight", 1],
        ["knight", 1],
    ]);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: a pawn that promotes and is taken is one pawn lost, not a queen sacrificed", () => {
    const { pos, move } = setup("3r2k1/2P5/8/8/8/8/8/6K1 w - - 0 1", "c8=Q");
    const after = pos.clone();
    after.play(move);
    expect(
        legalCaptures(after).map((capture) => [capture.san, capture.victim, capture.see]),
    ).toEqual([["Rxc8", "queen", 9]]);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: knight takes a defended bishop is an even trade, not a sacrifice", () => {
    const { pos, move } = setup("4k3/8/2p5/3b4/8/4N3/8/4K3 w - - 0 1", "Nxd5");
    expect(see(pos, move)).toBe(0);
    expect(detectSacrifice(pos, move)).toBe(null);
});

test("sacrifice: one pawn left to be taken (1. e4 e5 2. f4) is not a sacrifice", () => {
    const fen = buildReviewGame(INITIAL_FEN, ["e4", "e5"]).plies[1].fenAfter;
    const { pos, move } = setup(fen, "f4");
    const after = pos.clone();
    after.play(move);
    expect(legalCaptures(after).map((c) => [c.san, c.see])).toEqual([["exf4", 1]]);
    expect(detectSacrifice(pos, move)).toBe(null);
});
