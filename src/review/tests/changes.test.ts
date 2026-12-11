import { INITIAL_FEN } from "chessops/fen";
import { Chess } from "chessops/chess";
import { kingAttacks } from "chessops/attacks";
import type { SquareSet } from "chessops/squareSet";
import type { Color, NormalMove, Square } from "chessops/types";
import { makeSquare, opposite, parseSquare, parseUci } from "chessops/util";
import { expect, test } from "vitest";
import {
    actingOn,
    attackedBy,
    defendedBy,
    captureVerdict,
    defendersOf,
    isDefended,
    type LineChange,
    moveChanges,
    movedPieceSafety,
    type PieceRef,
    pieceActs,
    replyCaptures,
} from "../changes";
import { buildReviewGame, legalMoves, parsePosition } from "../game";

function sq(name: string): Square {
    return parseSquare(name) as Square;
}

function names(squares: Iterable<Square>): string[] {
    return [...squares].map((s) => makeSquare(s)).sort();
}

function piece(p: PieceRef): string {
    return `${p.color} ${p.role} ${makeSquare(p.square)}`;
}

function change(c: LineChange): string {
    const cause = c.cause === null ? "" : ` (${c.cause.kind})`;
    return `${piece(c.piece)} -> ${piece(c.target)}${cause}`;
}

function changesOf(fen: string, uci: string) {
    const pos = parsePosition(fen);
    const move = parseUci(uci) as NormalMove;
    expect(pos.isLegal(move), `${uci} must be legal in ${fen}`).toBe(true);
    return moveChanges(pos, move);
}

function capturesOf(fen: string, uci: string) {
    return replyCaptures(parsePosition(fen), parseUci(uci) as NormalMove);
}

const BB7_FEN = "2r1kb1r/4pppp/5n2/p1p1n3/2PpB3/P6P/1P1P1P1P/RNB2RK1 w k - 1 16";
const RE1_FEN = "1r2kb1r/4pppp/B7/p1p3n1/2Pp4/P2P3P/1P3P1P/RN3R1K w k - 0 21";

test("16. Bb7: the bishop defended only the knight on b1, never the pawn on c4", () => {
    const c = changesOf(BB7_FEN, "e4b7");
    const moved = c.moved;
    expect(moved).not.toBeNull();
    if (moved === null) return;
    expect(moved.defended.map(piece)).toEqual(["white knight b1"]);
    expect(moved.lost.map((l) => piece(l.piece))).toEqual(["white knight b1"]);
    expect(moved.lost[0].defenders.map(piece)).toEqual(["white rook a1"]);
    expect(moved.lost[0].attackers).toEqual([]);
    const c4 = sq("c4");
    expect(moved.defended.some((p) => p.square === c4)).toBe(false);
    expect(moved.lost.some((l) => l.piece.square === c4)).toBe(false);
    expect(moved.newAttacks.map((t) => `${piece(t.piece)} ${t.defended}`)).toEqual([
        "black rook c8 false",
    ]);

    const split = capturesOf(BB7_FEN, "e4b7");
    expect(split.compared).toBe(true);
    expect(split.allowed.map((x) => x.san)).toEqual([]);
    expect(split.already.map((x) => x.capture.san)).toContain("Nxc4");
});

test("21. Re1: the rook never defended b2, and Rxb2 was already possible", () => {
    const c = changesOf(RE1_FEN, "f1e1");
    const moved = c.moved;
    if (moved === null) throw new Error("moved");
    const b2 = sq("b2");
    expect(moved.defended.map(piece)).toEqual(["white knight b1", "white pawn f2"]);
    expect(moved.defended.some((p) => p.square === b2)).toBe(false);
    expect(moved.lost.map((l) => piece(l.piece))).toEqual(["white pawn f2"]);
    expect(moved.newAttacks.map((t) => piece(t.piece))).toEqual(["black pawn e7"]);

    const split = capturesOf(RE1_FEN, "f1e1");
    expect(split.allowed).toEqual([]);
    expect(split.already.map((x) => x.capture.san).sort()).toEqual(["Nxh3", "Rxb2"]);
});

test("a knight pinned to its king defends and attacks nothing off the line of the pin", () => {
    // The bishop on b4 pins the knight on c3 to the king on e1.
    const board = parsePosition("4k3/8/8/3p4/1b2P3/2N5/8/4K3 w - - 0 1").board;
    expect(names(defendedBy(board, sq("c3")))).toEqual([]);
    expect(names(attackedBy(board, sq("c3")))).toEqual([]);
    // Unpinned, the same knight defends e4 and attacks d5.
    const free = parsePosition("4k3/8/8/3p4/4P3/2N5/8/4K3 w - - 0 1").board;
    expect(names(defendedBy(free, sq("c3")))).toEqual(["e4"]);
    expect(names(attackedBy(free, sq("c3")))).toEqual(["d5"]);
});

test("a pinned bishop still attacks its pinner along the line of the pin", () => {
    const board = parsePosition("4k3/8/8/8/1b6/8/3B4/4K3 w - - 0 1").board;
    expect(names(attackedBy(board, sq("d2")))).toEqual(["b4"]);
});

test("a pawn defends diagonally forward, not the piece in front of it", () => {
    const c = changesOf("4k3/8/8/8/2NB4/8/2P5/4K3 w - - 0 1", "c2c3");
    expect(c.moved?.defended).toEqual([]);
    expect(c.moved?.newDefends.map(piece)).toEqual(["white bishop d4"]);
    expect(
        defendedBy(parsePosition("4k3/8/8/8/2N5/2P5/8/4K3 w - - 0 1").board, sq("c3")).size(),
    ).toBe(0);
});

test("a discovered attack: the rook behind the bishop now attacks the knight", () => {
    const c = changesOf("3nk3/8/8/8/8/3B4/8/3RK3 w - - 0 1", "d3c2");
    expect(c.newAttacks.map(change)).toEqual(["white rook d1 -> black knight d8 (opened)"]);
    expect(c.newAttacks[0].cause).toEqual({ kind: "opened", square: sq("d3") });
});

test("an exposed piece: moving the bishop off the file lets the rook attack the knight", () => {
    const c = changesOf("4r1k1/8/8/8/8/4B3/4N3/6K1 w - - 0 1", "e3c5");
    expect(c.exposed.map(change)).toEqual(["black rook e8 -> white knight e2 (opened)"]);
});

test("a blocked defence: a rook moving between the queen and the pawn it defended", () => {
    const c = changesOf("4k3/8/8/8/3P4/8/R7/3QK3 w - - 0 1", "a2d2");
    expect(c.lostDefences.map(change)).toEqual(["white queen d1 -> white pawn d4 (blocked)"]);
    expect(c.lostDefences[0].cause).toEqual({
        kind: "blocked",
        by: { color: "white", role: "rook", square: sq("d2") },
    });
    expect(c.moved?.newDefends.map(piece)).toEqual(["white queen d1", "white pawn d4"]);
});

test("a blocked attack: interposing a knight on the rook's line", () => {
    const c = changesOf("4k3/8/8/r3B3/8/1N6/8/4K3 w - - 0 1", "b3c5");
    expect(c.stoppedAttacks.map(change)).toEqual(["black rook a5 -> white bishop e5 (blocked)"]);
    // The knight itself is now attacked, but it is the moved piece, not one of the others.
    expect(c.exposed).toEqual([]);
});

test("a move that pins an enemy piece stops its attacks off the line", () => {
    // Bb5 pins the knight on c6 to the king on e8: it no longer attacks the bishop on d4.
    const c = changesOf("4k3/8/2n5/8/3B4/8/8/4KB2 w - - 0 1", "f1b5");
    expect(c.stoppedAttacks.map(change)).toEqual(["black knight c6 -> white bishop d4 (pinned)"]);
});

test("castling: no moved-piece lines, the king's departure unpins the bishop", () => {
    const fen = "4r1k1/8/8/8/2n5/8/4B3/4K2R w K - 0 1";
    const c = changesOf(fen, "e1h1");
    expect(c.moved).toBeNull();
    expect(c.newAttacks.map(change)).toEqual(["white bishop e2 -> black knight c4 (unpinned)"]);
    expect(c.exposed).toEqual([]);
    expect(c.lostDefences).toEqual([]);
    expect(c.stoppedAttacks).toEqual([]);
});

test("en passant: the captured pawn's square opens the rank; the pawn attacks from d6", () => {
    const fen = "4k3/4n3/8/R2pP2n/8/8/8/4K3 w - d6 0 2";
    const c = changesOf(fen, "e5d6");
    expect(c.moved?.newAttacks.map((t) => piece(t.piece))).toEqual(["black knight e7"]);
    expect(c.newAttacks.map(change)).toEqual(["white rook a5 -> black knight h5 (opened)"]);
    // The pawn on d5 is gone: it is never a target.
    const all = [...c.newAttacks, ...c.exposed, ...c.lostDefences, ...c.stoppedAttacks];
    expect(all.some((x) => x.target.square === sq("d5"))).toBe(false);
});

test("promotion: the piece on the new square is the promoted piece", () => {
    const c = changesOf("r2N4/4P1k1/8/7b/8/8/8/4K3 w - - 0 1", "e7e8q");
    const moved = c.moved;
    if (moved === null) throw new Error("moved");
    expect(piece(moved.before)).toBe("white pawn e7");
    expect(piece(moved.after)).toBe("white queen e8");
    expect(moved.defended.map(piece)).toEqual(["white knight d8"]);
    expect(moved.lost).toEqual([]);
    expect(moved.newAttacks.map((t) => `${piece(t.piece)} ${t.defended}`)).toEqual([
        "black bishop h5 false",
    ]);
});

test("a capture: the captured piece is not listed among the new attacks", () => {
    const fen = "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3";
    const c = changesOf(fen, "f3e5");
    const moved = c.moved;
    if (moved === null) throw new Error("moved");
    expect(moved.newAttacks.map((t) => piece(t.piece))).toEqual(["black pawn d7", "black pawn f7"]);
    expect(moved.newAttacks.every((t) => t.defended)).toBe(true);
});

test("replyCaptures: a move that leaves a piece to be taken is the cause; no split in check", () => {
    // The knight leaves c3 and no longer defends the pawn on e4.
    const fen = "rnbqkb1r/pppp1ppp/5n2/4p3/4P3/2N5/PPPP1PPP/R1BQKBNR w KQkq - 2 3";
    const split = capturesOf(fen, "c3d5");
    expect(split.compared).toBe(true);
    expect(split.allowed.map((x) => x.san)).toEqual(["Nxe4"]);
    // The side to move is in check: nothing to compare with.
    const check = capturesOf("4k3/8/8/1B6/8/8/3n4/4K3 b - - 0 1", "e8e7");
    expect(check.compared).toBe(false);
});

test("replyCaptures: a piece that was already en prise and moves to another attacked square", () => {
    // The knight on c3 was attacked by the pawn on b4; on a4 the queen takes it for as much.
    const fen = "4k3/3q4/8/8/1p6/2N5/8/4K3 w - - 0 1";
    const split = capturesOf(fen, "c3a4");
    expect(split.allowed).toEqual([]);
    expect(split.already.map((x) => [x.capture.san, x.movedFrom])).toEqual([["Qxa4", sq("c3")]]);
});

test("replyCaptures: a capture that only another piece could make before names that capture", () => {
    // Before Qa3+, the queen on d6 covered b6: only axb6 could take the rook. After the check
    // only Kxb6 can: new as a move, but the rook could already be won, so it is listed with the
    // earlier capture.
    const fen = "B7/p7/1R1Q4/k3p2p/4P3/2PP3P/b4PP1/2R4K w - - 1 27";
    const split = capturesOf(fen, "d6a3");
    expect(split.allowed).toEqual([]);
    expect(split.already.map((x) => [x.capture.san, x.earlier?.san ?? null])).toEqual([
        ["Kxb6", "axb6"],
    ]);
});

test("replyCaptures: after a capture, taking the moved piece back is apart from new captures", () => {
    // 8. Nxd4 takes a knight; Bxd4 and exd4 take back a knight, no more.
    const fen = "r1b1k1nr/ppp2ppp/3p1q2/2b1p3/2BnP3/2NP1N1P/PPP2PP1/R1BQ1RK1 w kq - 2 8";
    const split = capturesOf(fen, "f3d4");
    expect(split.takeBack.map((x) => x.san).sort()).toEqual(["Bxd4", "exd4"]);
    expect(split.allowed).toEqual([]);
    // A queen that takes a defended pawn can be taken for more than the pawn: that is new.
    const queen = capturesOf("4k3/8/2b5/3p4/8/8/8/3QK3 w - - 0 1", "d1d5");
    expect(queen.takeBack).toEqual([]);
    expect(queen.allowed.map((x) => x.san)).toEqual(["Bxd5"]);
});

test("a piece that keeps attacking the same target from its new square is not a new attack", () => {
    // The queen slides from a1 to a3 and attacks the knight on a4 from both squares.
    const c = changesOf("4k3/8/8/8/n7/8/8/Q3K3 w - - 0 1", "a1a3");
    const moved = c.moved;
    if (moved === null) throw new Error("moved");
    expect(moved.newAttacks.map((t) => piece(t.piece))).toEqual([]);
});

// ---------------------------------------------------------------------------------------------
// Cross-check of the relation against legal captures
// ---------------------------------------------------------------------------------------------

const GAMES = [
    "e4 e5 Nf3 d6 Bc4 Bg4 Nc3 g6 Nxe5 Bxd1 Bxf7+ Ke7 Nd5#",
    "e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#",
    "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Nf6 Qd3 e5 dxe5 Qa5+ Bd2 Qxe5 O-O-O Nxe4 Qd8+ Kxd8 Bg5+ Kc7 Bd8#",
];

/**
 * Independent slow relation: X acts on Y exactly when, with X's side to move (and Y's colour
 * flipped when Y is X's own piece), X capturing on Y's square is legal. A king acts on its
 * neighbours (a legal king capture also depends on what else covers the square). Returns the
 * pieces of `color` that act on `y`, or null when that position cannot be set up.
 */
function slowActingOn(pos: Chess, y: Square, color: Color): Square[] | null {
    const target = pos.board.get(y);
    if (target === undefined) return null;
    const setup = pos.toSetup();
    const board = setup.board.clone();
    if (target.color === color) board.set(y, { ...target, color: opposite(color) });
    const flipped = Chess.fromSetup({ ...setup, board, turn: color, epSquare: undefined });
    if (flipped.isErr) return null;
    const found: Square[] = [];
    for (const x of pos.board[color]) {
        if (x === y) continue;
        const acts =
            pos.board.get(x)?.role === "king"
                ? kingAttacks(x).has(y)
                : flipped.value.dests(x).has(y);
        if (acts) found.push(x);
    }
    return found;
}

function slowActsOn(pos: Chess, x: Square, y: Square): boolean | null {
    const actor = pos.board.get(x);
    if (actor === undefined) return null;
    return slowActingOn(pos, y, actor.color)?.includes(x) ?? null;
}

function crossCheck(pos: Chess): { compared: number; skipped: number } {
    let compared = 0;
    let skipped = 0;
    for (const color of ["white", "black"] as const) {
        // A side in check could only capture to answer the check: the relation does not apply.
        if (pos.turn === color && pos.isCheck()) continue;
        const fast = new Map<Square, SquareSet>();
        for (const x of pos.board[color]) {
            fast.set(x, defendedBy(pos.board, x).union(attackedBy(pos.board, x)));
        }
        for (const y of pos.board.occupied.diff(pos.board.king)) {
            const slow = slowActingOn(pos, y, color);
            if (slow === null) {
                skipped++;
                continue;
            }
            for (const [x, acts] of fast) {
                if (x === y) continue;
                expect(acts.has(y), `${makeSquare(x)} on ${makeSquare(y)}`).toBe(slow.includes(x));
                compared++;
            }
        }
    }
    return { compared, skipped };
}

test("defends and attacks agree with legal captures in every position of the bundled games and one move beyond", () => {
    let positions = 0;
    let compared = 0;
    let skipped = 0;
    let pinned = 0;
    for (const sans of GAMES) {
        const game = buildReviewGame(INITIAL_FEN, sans.split(" "));
        const fens = [game.rootFen, ...game.plies.map((p) => p.fenAfter)];
        for (const fen of fens) {
            const pos = parsePosition(fen);
            const next = legalMoves(pos).map((move) => {
                const child = pos.clone();
                child.play(move);
                return child;
            });
            for (const p of [pos, ...next]) {
                positions++;
                const counts = crossCheck(p);
                compared += counts.compared;
                skipped += counts.skipped;
                pinned += p.ctx().blockers.intersect(p.board[p.turn]).size();
            }
        }
    }
    expect(positions).toBeGreaterThan(1000);
    expect(compared).toBeGreaterThan(100000);
    // Pins occur often enough for the comparison to cover them.
    expect(pinned).toBeGreaterThan(100);
    // Positions that cannot be set up with the other side to move are few.
    expect(skipped).toBeLessThan(compared / 50);
}, 60_000);

test("the cross-check itself sees a pin", () => {
    const pos = parsePosition("4k3/8/8/3p4/1b2P3/2N5/8/4K3 w - - 0 1");
    expect(slowActsOn(pos, sq("c3"), sq("d5"))).toBe(false);
    expect(slowActsOn(pos, sq("c3"), sq("e4"))).toBe(false);
    expect(slowActsOn(pos, sq("b4"), sq("c3"))).toBe(true);
});

test("pieceActs, isDefended and actingOn follow the module's rules", () => {
    // The knight on e5 attacks c6, d7 and f7 (the king on e8 is not attacked) and defends d3.
    const pos = parsePosition("r3k3/3p1p2/2n5/4N3/8/3P4/8/4K3 w - - 0 1");
    const acts = pieceActs(pos.board, sq("e5"));
    expect(acts.attacks.map((t) => `${piece(t.piece)}${t.defended ? " defended" : ""}`)).toEqual([
        "black knight c6 defended",
        "black pawn d7 defended",
        "black pawn f7 defended",
    ]);
    expect(acts.defends.map(piece)).toEqual(["white pawn d3"]);
    // The king defends; the knight on e5 has no defender.
    expect(isDefended(pos.board, sq("f7"))).toBe(true);
    expect(isDefended(pos.board, sq("e5"))).toBe(false);
    expect(actingOn(pos.board, sq("d7"), "black").map(piece)).toEqual(["black king e8"]);
    expect(actingOn(pos.board, sq("c6"), "black").map(piece)).toEqual(["black pawn d7"]);
    expect(pieceActs(pos.board, sq("h1"))).toEqual({ attacks: [], defends: [] });
});

test("captureVerdict: the piece moved away, defended, still hanging, or traded off", () => {
    // Nxf6+ wins the queen on f6.
    const pos = parsePosition("4k1n1/6p1/5q2/3N4/8/8/8/6K1 b - - 0 1");
    const move = (uci: string) => parseUci(uci) as NormalMove;
    expect(captureVerdict(pos, move("f6d8"), sq("f6"))).toBe("stops");
    expect(captureVerdict(pos, move("e8d8"), sq("f6"))).toBe("does not stop");
    // The queen moves to a square where the knight wins it again.
    expect(captureVerdict(pos, move("f6e7"), sq("f6"))).toBe("does not stop");
    // dxe5 wins the pawn on e5; 3... exd4 moves it by taking, and 4. Nxd4 only takes it back.
    const philidor = parsePosition(
        "rnbqkbnr/ppp2ppp/3p4/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R b KQkq - 0 3",
    );
    expect(captureVerdict(philidor, move("e5d4"), sq("e5"))).toBe("trades");
    expect(captureVerdict(philidor, move("c8g4"), sq("e5"))).toBe("does not stop");
    // The knight on e4 takes a defended knight on f6 and is taken back: traded, not kept.
    const knights = parsePosition("4k3/6p1/5n2/8/4N3/8/8/4K3 w - - 0 1");
    expect(captureVerdict(knights, move("e4f6"), sq("e4"))).toBe("trades");
    // It takes a defended pawn instead: the recapture wins more than it took.
    const pawn = parsePosition("4k3/6p1/5p2/8/4N3/8/8/4K3 w - - 0 1");
    expect(captureVerdict(pawn, move("e4f6"), sq("e4"))).toBe("does not stop");
});

test("defendersOf: a king defends only when at most one enemy piece acts on the square", () => {
    // f7 is defended only by the king on g8: attacked by the queen alone, the king can take back.
    const one = parsePosition("6k1/5p2/8/8/8/8/8/K4Q2 w - - 0 1");
    expect(defendersOf(one.board, sq("f7"), "black").map(piece)).toEqual(["black king g8"]);
    expect(isDefended(one.board, sq("f7"))).toBe(true);
    // A rook on f2 behind the queen does not act on f7; one on b7 does: the king no longer counts.
    const two = parsePosition("6k1/1R3p2/8/8/8/8/8/K4Q2 w - - 0 1");
    expect(defendersOf(two.board, sq("f7"), "black")).toEqual([]);
    expect(isDefended(two.board, sq("f7"))).toBe(false);
    expect(pieceActs(two.board, sq("f1")).attacks).toEqual([
        { piece: { color: "black", role: "pawn", square: sq("f7") }, defended: false },
    ]);
});

test("movedPieceSafety: attackers and defenders on the new square, none for castling", () => {
    const pos = parsePosition("4k1n1/6p1/5q2/3N4/8/8/8/6K1 b - - 0 1");
    const safety = movedPieceSafety(pos, parseUci("g8e7") as NormalMove);
    expect(safety?.attackers.map(piece)).toEqual(["white knight d5"]);
    expect(safety?.defenders.map(piece)).toEqual(["black king e8", "black queen f6"]);
    // Not attacked on its new square.
    expect(movedPieceSafety(pos, parseUci("g8h6") as NormalMove)).toBeNull();
    // Castling and king moves are not reported.
    const castle = parsePosition("4k3/8/8/8/8/8/8/4K2R w K - 0 1");
    expect(movedPieceSafety(castle, parseUci("e1h1") as NormalMove)).toBeNull();
    expect(movedPieceSafety(castle, parseUci("e1f2") as NormalMove)).toBeNull();
});

test("movedPieceSafety: the enemy king attacks only a piece that is not defended", () => {
    // Qf6: attacked by the king on g7 alone and defended by the pawn on e5: no sentence.
    const pos = parsePosition("8/6k1/8/4P3/8/8/8/K4Q2 w - - 0 1");
    expect(movedPieceSafety(pos, parseUci("f1f6") as NormalMove)).toBeNull();
    // Defended by nothing, the king is an attacker.
    const alone = parsePosition("8/6k1/8/8/8/8/8/K4Q2 w - - 0 1");
    expect(movedPieceSafety(alone, parseUci("f1f6") as NormalMove)).toEqual({
        attackers: [{ color: "black", role: "king", square: sq("g7") }],
        defenders: [],
    });
    // With a knight also attacking f6, only the knight is named.
    const knight = parsePosition("8/3n2k1/8/4P3/8/8/8/K4Q2 w - - 0 1");
    expect(movedPieceSafety(knight, parseUci("f1f6") as NormalMove)?.attackers.map(piece)).toEqual([
        "black knight d7",
    ]);
    // d5: defended only by the king on e6, the pawn is attacked by the queen on d1 and the pawn
    // on e4, so the king could not take back.
    const pawn = parsePosition("8/8/3pk3/8/4P3/8/8/K2Q4 b - - 0 1");
    const safety = movedPieceSafety(pawn, parseUci("d6d5") as NormalMove);
    expect(safety?.attackers.map(piece)).toEqual(["white queen d1", "white pawn e4"]);
    expect(safety?.defenders).toEqual([]);
});
