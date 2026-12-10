import { INITIAL_FEN } from "chessops/fen";
import { parseUci } from "chessops/util";
import type { NormalMove } from "chessops/types";
import { expect, test } from "vitest";
import { ReviewGameError } from "../errors";
import {
    analysedPosition,
    buildReviewGame,
    convertLines,
    gameKey,
    getPly,
    isCastling,
    legalMoves,
    mainlineUci,
    normalizeUci,
    parsePosition,
    positionFen,
    positionTurn,
    terminalAt,
    terminalOf,
    terminalPosition,
    toEngineUci,
} from "../game";
import { winChance } from "../score";

const CASTLE_FEN = "r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R w KQkq - 0 1";

test("parsePosition accepts standard and Chess960 FENs and rejects bad ones", () => {
    expect(parsePosition(INITIAL_FEN).turn).toBe("white");
    // Shredder-FEN castling of a Chess960 start position.
    const pos = parsePosition("bqnbrkrn/pppppppp/8/8/8/8/PPPPPPPP/BQNBRKRN w GEge - 0 1");
    expect(pos.castles.castlingRights.size()).toBe(4);
    expect(() => parsePosition("not a fen")).toThrow(ReviewGameError);
    // Two white kings.
    expect(() => parsePosition("4k3/8/8/8/8/8/8/K3K3 w - - 0 1")).toThrow(ReviewGameError);
});

test("buildReviewGame replays SAN and UCI and regenerates SAN with suffixes", () => {
    const game = buildReviewGame(INITIAL_FEN, ["e4", "e7e5", "Bc4", "Nc6", "Qh5", "g8f6", "Qxf7"], {
        white: "A",
    });
    expect(game.rootFen).toBe(INITIAL_FEN);
    expect(game.info).toEqual({ white: "A" });
    expect(game.plies.map((p) => p.san)).toEqual(["e4", "e5", "Bc4", "Nc6", "Qh5", "Nf6", "Qxf7#"]);
    expect(game.plies.map((p) => p.uci)).toEqual([
        "e2e4",
        "e7e5",
        "f1c4",
        "b8c6",
        "d1h5",
        "g8f6",
        "h5f7",
    ]);
    expect(game.plies.map((p) => p.moveNumber)).toEqual([1, 1, 2, 2, 3, 3, 4]);
    expect(game.plies.map((p) => p.color)).toEqual([
        "white",
        "black",
        "white",
        "black",
        "white",
        "black",
        "white",
    ]);
    expect(game.plies[0].fenBefore).toBe(INITIAL_FEN);
    expect(game.plies[0].fenAfter).toBe(
        "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
    );
    for (let i = 1; i < game.plies.length; i++) {
        expect(game.plies[i].fenBefore).toBe(game.plies[i - 1].fenAfter);
    }
    expect(game.key).toBe(
        gameKey(
            INITIAL_FEN,
            game.plies.map((p) => p.san),
        ),
    );
});

test("buildReviewGame keeps a non-canonical root FEN verbatim", () => {
    // The en-passant square is not capturable, makeFen would drop it.
    const root = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1";
    const game = buildReviewGame(root, ["e5"]);
    expect(game.rootFen).toBe(root);
    expect(game.plies[0].fenBefore).toBe(root);
});

test("castling is stored king-takes-rook whatever the input notation", () => {
    for (const input of ["O-O", "e1g1", "e1h1"]) {
        const game = buildReviewGame(CASTLE_FEN, [input]);
        expect(game.plies[0].uci).toBe("e1h1");
        expect(game.plies[0].san).toBe("O-O");
    }
    expect(buildReviewGame(CASTLE_FEN, ["e1c1"]).plies[0].uci).toBe("e1a1");
});

test("an empty move list is a valid game", () => {
    const game = buildReviewGame(INITIAL_FEN, []);
    expect(game.plies).toEqual([]);
    expect(game.key.endsWith("-0")).toBe(true);
    expect(positionFen(game, 0)).toBe(INITIAL_FEN);
});

test("buildReviewGame names the ply of an illegal move", () => {
    expect(() => buildReviewGame(INITIAL_FEN, ["e4", "e5", "Ke3"])).toThrow(/ply 3/);
    expect(() => buildReviewGame(INITIAL_FEN, ["e4", "e5", "Ke3"])).toThrow(ReviewGameError);
});

test("gameKey is deterministic and depends on root and moves", () => {
    const a = gameKey(INITIAL_FEN, ["e4", "e5"]);
    expect(a).toMatch(/^[0-9a-f]{16}-2$/);
    expect(gameKey(INITIAL_FEN, ["e4", "e5"])).toBe(a);
    expect(gameKey(INITIAL_FEN, ["e4", "c5"])).not.toBe(a);
    expect(gameKey(CASTLE_FEN, ["e4", "e5"])).not.toBe(a);
});

test("ply and position helpers", () => {
    const game = buildReviewGame(INITIAL_FEN, ["e4", "e5", "Nf3"]);
    expect(getPly(game, 1).san).toBe("e4");
    expect(() => getPly(game, 0)).toThrow(RangeError);
    expect(() => getPly(game, 4)).toThrow(RangeError);
    expect(positionFen(game, 2)).toBe(game.plies[1].fenAfter);
    expect(() => positionFen(game, 4)).toThrow(RangeError);
    expect(positionTurn(game, 0)).toBe("white");
    expect(positionTurn(game, 1)).toBe("black");
    expect(positionTurn(game, 3)).toBe("black");
    expect(mainlineUci(game, 2)).toEqual(["e2e4", "e7e5"]);
    expect(mainlineUci(game, 0)).toEqual([]);
});

test("terminalOf detects mate, stalemate and insufficient material", () => {
    expect(terminalOf(parsePosition("6k1/5ppp/8/8/8/8/r4PPP/3R2K1 w - - 0 1"))).toBe(null);
    expect(terminalOf(parsePosition("3R2k1/5ppp/8/8/8/8/r4PPP/6K1 b - - 1 1"))).toBe("checkmate");
    expect(terminalOf(parsePosition("7k/8/6QK/8/8/8/8/8 b - - 0 1"))).toBe("stalemate");
    expect(terminalOf(parsePosition("7k/8/8/8/8/8/8/5BK1 w - - 0 1"))).toBe(
        "insufficient_material",
    );
});

test("terminalAt: repetition and fifty moves only at the last position", () => {
    const shuffle = ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1", "Ng8"];
    const game = buildReviewGame(INITIAL_FEN, shuffle);
    expect(terminalAt(game, 8)).toBe("repetition");
    expect(terminalAt(game, 4)).toBe(null);
    const longer = buildReviewGame(INITIAL_FEN, [...shuffle, "e4"]);
    expect(terminalAt(longer, 8)).toBe(null);
    expect(terminalAt(longer, 9)).toBe(null);
    // Twice is not enough.
    expect(terminalAt(buildReviewGame(INITIAL_FEN, shuffle.slice(0, 4)), 4)).toBe(null);

    const fifty = buildReviewGame("4k3/8/8/8/8/8/8/R3K3 w - - 99 80", ["Ra2"]);
    expect(terminalAt(fifty, 1)).toBe("fifty_moves");
    expect(terminalAt(fifty, 0)).toBe(null);
    const mate = buildReviewGame(INITIAL_FEN, ["f3", "e5", "g4", "Qh4#"]);
    expect(terminalAt(mate, 4)).toBe("checkmate");
});

test("legalMoves lists promotions queen first and castling once", () => {
    const promo = parsePosition("7k/4P3/8/8/8/8/r7/6K1 w - - 0 1");
    const pawnMoves = legalMoves(promo).filter((m) => m.from === 52);
    expect(pawnMoves.map((m) => m.promotion)).toEqual(["queen", "rook", "bishop", "knight"]);
    const castle = parsePosition(CASTLE_FEN);
    const kingMoves = legalMoves(castle).filter((m) => m.from === 4);
    expect(kingMoves.filter((m) => m.to === 7)).toHaveLength(1);
    expect(kingMoves.filter((m) => m.to === 6)).toHaveLength(0);
    expect(legalMoves(parsePosition(INITIAL_FEN))).toHaveLength(20);
});

test("isCastling recognises king-takes-rook only", () => {
    const pos = parsePosition(CASTLE_FEN);
    expect(isCastling(pos, parseUci("e1h1") as NormalMove)).toBe(true);
    expect(isCastling(pos, parseUci("e1a1") as NormalMove)).toBe(true);
    expect(isCastling(pos, parseUci("e1f1") as NormalMove)).toBe(false);
    expect(isCastling(pos, parseUci("a1b1") as NormalMove)).toBe(false);
});

test("normalizeUci accepts both castling notations and rejects illegal moves", () => {
    const pos = parsePosition(CASTLE_FEN);
    expect(normalizeUci(pos, "e1g1")).toBe("e1h1");
    expect(normalizeUci(pos, "e1h1")).toBe("e1h1");
    expect(normalizeUci(pos, "e1c1")).toBe("e1a1");
    expect(normalizeUci(pos, "c3d5")).toBe("c3d5");
    expect(normalizeUci(pos, "e1e3")).toBe(null);
    expect(normalizeUci(pos, "zz")).toBe(null);
    const noRights = parsePosition("r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R w kq - 0 1");
    expect(normalizeUci(noRights, "e1g1")).toBe(null);
    const promo = parsePosition("7k/4P3/8/8/8/8/r7/6K1 w - - 0 1");
    expect(normalizeUci(promo, "e7e8")).toBe(null);
    expect(normalizeUci(promo, "e7e8n")).toBe("e7e8n");
});

test("normalizeUci rejects king moves that chessops would rewrite into castling", () => {
    const fen = "r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R w KQkq - 0 1";
    const pos = parsePosition(fen);
    for (const uci of ["e1d2", "e1f2", "e1c3", "e1a2", "e1h2", "e1e1"]) {
        expect(normalizeUci(pos, uci)).toBe(null);
    }
    expect(normalizeUci(pos, "e1g1")).toBe("e1h1");
    expect(normalizeUci(pos, "e1c1")).toBe("e1a1");
    const blackPos = parsePosition("r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R b KQkq - 0 1");
    expect(normalizeUci(blackPos, "e8f7")).toBe(null);
    expect(normalizeUci(blackPos, "e8d7")).toBe(null);
    expect(normalizeUci(blackPos, "e8g8")).toBe("e8h8");
    const noRights = parsePosition("r3k2r/pppq1ppp/2n5/8/8/2N5/PPPQ1PPP/R3K2R w - - 0 1");
    expect(normalizeUci(noRights, "e1d2")).toBe(null);
    expect(normalizeUci(noRights, "e1h1")).toBe(null);
    expect(() => buildReviewGame(fen, ["e1d2"])).toThrow(ReviewGameError);
    expect(() => toEngineUci(fen, ["e1d2"])).toThrow(ReviewGameError);
    const lines = convertLines(fen, [
        { multipv: 1, depth: 1, score: { type: "cp", value: 0 }, uci: ["a2a3", "e8d7"] },
    ]);
    expect(lines[0].uci).toEqual(["a2a3"]);
});

test("normalizeUci in Chess960 accepts only king-takes-rook castling", () => {
    const pos = parsePosition("4rkr1/pppppppp/8/8/8/8/PPPPPPPP/4RKR1 w GEge - 0 1");
    expect(normalizeUci(pos, "f1g1")).toBe("f1g1");
    expect(normalizeUci(pos, "f1e1")).toBe("f1e1");
    expect(normalizeUci(pos, "f1h1")).toBe(null);
    expect(normalizeUci(pos, "f1d1")).toBe(null);
});

test("toEngineUci writes castling as the king's two-square move", () => {
    expect(toEngineUci(CASTLE_FEN, ["e1h1", "e8a8", "c3d5"])).toEqual(["e1g1", "e8c8", "c3d5"]);
    expect(toEngineUci(CASTLE_FEN, ["e1g1"])).toEqual(["e1g1"]);
    expect(() => toEngineUci(CASTLE_FEN, ["e1h1", "e1e2"])).toThrow(ReviewGameError);
});

test("convertLines normalises, cuts, drops and deduplicates", () => {
    const lines = convertLines(CASTLE_FEN, [
        { multipv: 3, depth: 10, score: { type: "cp", value: 5 }, uci: ["c3d5"] },
        { multipv: 1, depth: 12, score: { type: "cp", value: 30 }, uci: ["e1g1", "e8g8", "a1a5"] },
        { multipv: 2, depth: 12, score: { type: "cp", value: 20 }, uci: ["e1h1", "e8c8"] },
        { multipv: 4, depth: 12, score: { type: "cp", value: 0 }, uci: ["e1e3", "e8g8"] },
    ]);
    expect(lines.map((l) => l.multipv)).toEqual([1, 3]);
    // a1a5 is blocked by the a2 pawn: the PV is cut there.
    expect(lines[0].uci).toEqual(["e1h1", "e8h8"]);
    expect(lines[0].san).toEqual(["O-O", "O-O"]);
    expect(lines[1].san).toEqual(["Nd5"]);
});

test("convertLines adds check and mate suffixes", () => {
    const lines = convertLines("6k1/5ppp/8/8/8/8/r4PPP/3R2K1 w - - 0 1", [
        { multipv: 1, depth: 5, score: { type: "mate", value: 1 }, uci: ["d1d8"] },
    ]);
    expect(lines[0].san).toEqual(["Rd8#"]);
});

test("analysedPosition and terminalPosition", () => {
    const analysed = analysedPosition(0, CASTLE_FEN, [
        { multipv: 1, depth: 12, score: { type: "cp", value: 100 }, uci: ["e1g1"] },
    ]);
    expect(analysed.terminal).toBe(null);
    expect(analysed.winWhite).toBeCloseTo(winChance({ type: "cp", value: 100 }), 10);
    expect(analysedPosition(0, CASTLE_FEN, []).winWhite).toBe(null);

    const mated = terminalPosition(3, "3R2k1/5ppp/8/8/8/8/r4PPP/6K1 b - - 1 1", "checkmate");
    expect(mated.winWhite).toBe(100);
    expect(mated.lines).toEqual([]);
    const stalemate = terminalPosition(5, "7k/8/6QK/8/8/8/8/8 b - - 0 1", "stalemate");
    expect(stalemate.winWhite).toBe(50);
});
