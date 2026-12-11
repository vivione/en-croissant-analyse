import { INITIAL_FEN } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { MAX_PROBE_MOVES, PROBE_TOOL, parseProbeInput, runProbe } from "../coach/probe";
import { PROBE_TOOL_DESCRIPTION } from "../coach/prompts";
import { ReviewAbortError, ReviewEngineError } from "../errors";
import {
    analysedPosition,
    buildReviewGame,
    mainlineUci,
    parsePosition,
    positionFen,
} from "../game";
import type {
    EngineLine,
    EngineQuery,
    EngineRunOptions,
    EngineScore,
    PositionAnalysis,
    ReviewEngine,
    ReviewGame,
} from "../types";

function pv(fen: string, moves: string, score: EngineScore, depth = 14): EngineLine {
    const pos = parsePosition(fen);
    const uci = moves.split(" ").map((san) => {
        const move = parseSan(pos, san) as NormalMove | undefined;
        if (move === undefined) throw new Error(`${san} must be legal in ${fen}`);
        pos.play(move);
        return makeUci(move);
    });
    return { multipv: 1, depth, score, uci };
}

interface FakeEngine extends ReviewEngine {
    calls: { queries: EngineQuery[]; options: EngineRunOptions }[];
}

function fakeEngine(answer: (query: EngineQuery) => EngineLine[] | Error): FakeEngine {
    const calls: FakeEngine["calls"] = [];
    return {
        calls,
        async analyze(queries, options) {
            calls.push({ queries, options });
            return queries.map((query) => {
                const result = answer(query);
                if (result instanceof Error) throw result;
                return result;
            });
        },
    };
}

/** 1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5: ply 7 (4. Ng5) is reviewed. */
const TWO_KNIGHTS = buildReviewGame(INITIAL_FEN, "e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5".split(" "));
const LIMIT = { type: "depth", value: 12 } as const;

function context(
    engine: ReviewEngine,
    positions: (PositionAnalysis | null)[] = [],
    game = TWO_KNIGHTS,
) {
    return { game, ply: 7, positions, engine, limit: LIMIT };
}

test("the tool declaration", () => {
    expect(PROBE_TOOL.name).toBe("stockfish_probe");
    expect(PROBE_TOOL.description).toBe(PROBE_TOOL_DESCRIPTION);
    expect(PROBE_TOOL.inputSchema).toEqual({
        type: "object",
        properties: {
            from: { type: "string", enum: ["before", "after"] },
            moves: { type: "array", items: { type: "string" } },
        },
        required: ["from", "moves"],
        additionalProperties: false,
    });
});

test("parseProbeInput: valid, moves as one string, limits, garbage", () => {
    expect(parseProbeInput({ from: "before", moves: ["d4", "exd4"] })).toEqual({
        from: "before",
        moves: ["d4", "exd4"],
    });
    expect(parseProbeInput({ from: "after", moves: [] })).toEqual({ from: "after", moves: [] });
    expect(parseProbeInput({ from: "after", moves: "4...d5 5. exd5 Nxd5, 6.Nxf7" })).toEqual({
        from: "after",
        moves: ["d5", "exd5", "Nxd5", "Nxf7"],
    });
    // The dossier prints Black's moves with a space after the number.
    expect(parseProbeInput({ from: "after", moves: "4... d5 5. exd5" })).toEqual({
        from: "after",
        moves: ["d5", "exd5"],
    });
    expect(parseProbeInput({ from: "after", moves: "14… Nxe5 15. dxe5 1... e5" })).toEqual({
        from: "after",
        moves: ["Nxe5", "dxe5", "e5"],
    });
    const seventeen = Array.from({ length: MAX_PROBE_MOVES + 1 }, () => "Nf3");
    expect(parseProbeInput({ from: "after", moves: seventeen })).toBeNull();
    expect(parseProbeInput({ from: "after", moves: seventeen.join(" ") })).toBeNull();
    expect(parseProbeInput({ from: "after", moves: seventeen.slice(1) })).not.toBeNull();
    expect(parseProbeInput({ from: "later", moves: [] })).toBeNull();
    expect(parseProbeInput({ moves: ["e4"] })).toBeNull();
    expect(parseProbeInput({ from: "after", moves: [1, 2] })).toBeNull();
    expect(parseProbeInput("after e4")).toBeNull();
    expect(parseProbeInput(null)).toBeNull();
});

test("legal line from 'before': query keeps the game history, result has the continuation", async () => {
    const reached = "r1bqkb1r/pppp1ppp/2n2n2/8/2BpP3/5N2/PPP2PPP/RNBQK2R w KQkq - 0 5";
    const engine = fakeEngine(() => [
        pv(reached, "e5 d5 Bb5 Ne4 Nxd4 Bd7", { type: "cp", value: 30 }),
    ]);
    const outcome = await runProbe(context(engine), { from: "before", moves: ["d4", "exd4"] });

    expect(engine.calls).toHaveLength(1);
    expect(engine.calls[0].queries).toEqual([
        {
            fen: TWO_KNIGHTS.rootFen,
            moves: [...mainlineUci(TWO_KNIGHTS, 6), "d2d4", "e5d4"],
            multipv: 1,
        },
    ]);
    expect(engine.calls[0].options.purpose).toBe("probe");
    expect(engine.calls[0].options.limit).toEqual(LIMIT);

    const { record } = outcome;
    expect(record).toMatchObject({ from: "before", moves: ["d4", "exd4"], ok: true });
    const lines = record.result.split("\n");
    expect(lines[0]).toBe("Played from the position before 4. Ng5: 4. d4 exd4");
    expect(lines[1]).toBe(`Position reached (White to move): ${reached}`);
    expect(lines[2]).toBe(
        "Engine evaluation (depth 14, White's point of view): +0.30; winning chances for White: 53%",
    );
    expect(lines[3]).toBe(
        "Engine's best continuation: [+0.30, White is slightly better] 5. e5 d5 6. Bb5 Ne4 7. Nxd4 Bd7 | White takes: pawn | White wins a pawn: White gains 1 in material along this line; material afterwards: level",
    );
    expect(lines[4]).toBe(
        "Material in the position reached, before that continuation: Black is ahead by 1 (White: 38, Black: 39): Black has an extra pawn.",
    );
    expect(lines).toHaveLength(5);
    expect(outcome.knownMoves).toEqual(["d4", "exd4", "e5", "d5", "Bb5", "Ne4", "Nxd4", "Bd7"]);
});

test("legal line from 'after' with an exchange along the continuation", async () => {
    const start = positionFen(TWO_KNIGHTS, 7);
    const pos = parsePosition(start);
    for (const san of ["d5", "exd5", "Nxd5", "Nxf7"]) pos.play(parseSan(pos, san) as NormalMove);
    const engine = fakeEngine((query) => {
        expect(query.moves.slice(0, 7)).toEqual(mainlineUci(TWO_KNIGHTS, 7));
        return [
            pv(
                "r1bqkb1r/ppp2Npp/2n5/3np3/2B5/8/PPPP1PPP/RNBQK2R b KQkq - 0 6",
                "Kxf7 Qf3+ Ke6 Nc3",
                { type: "cp", value: 60 },
            ),
        ];
    });
    const outcome = await runProbe(context(engine), {
        from: "after",
        moves: ["4...d5", "exd5", "Nxd5+", "Nxf7!"],
    });
    expect(outcome.record.ok).toBe(true);
    expect(engine.calls[0].queries[0].moves).toHaveLength(11);
    const text = outcome.record.result;
    expect(text).toContain("Played from the position after 4. Ng5: 4... d5 5. exd5 Nxd5 6. Nxf7");
    expect(text).toContain("(Black to move)");
    expect(text).toContain(
        "Engine's best continuation: [+0.60, White is slightly better] 6... Kxf7 7. Qf3+ Ke6 8. Nc3 | Black takes: knight |",
    );
    expect(text).toContain("Material in the position reached, before that continuation:");
    expect(outcome.knownMoves).toContain("Qf3");
    expect(outcome.knownMoves).toContain("Nxf7");
});

test("an illegal move lists the legal moves", async () => {
    const engine = fakeEngine(() => []);
    const outcome = await runProbe(context(engine), { from: "after", moves: ["d5", "Bxf9"] });
    expect(engine.calls).toHaveLength(0);
    expect(outcome.record.ok).toBe(false);
    expect(outcome.knownMoves).toEqual([]);
    const text = outcome.record.result;
    expect(
        text.startsWith(
            'Illegal move "Bxf9" (item 2 of the list). The position there is r1bqkb1r/ppp2ppp/2n2n2/3pp1N1/2B1P3/8/PPPP1PPP/RNBQK2R w KQkq - 0 5; legal moves: ',
        ),
    ).toBe(true);
    expect(text).toContain("legal moves: ");
    expect(text).toContain("exd5");
    expect(text).toContain("Nxf7");
    const listed = text.slice(text.indexOf("legal moves: ") + 13).split(", ");
    expect(listed.length).toBeLessThanOrEqual(40);

    const wrongSide = await runProbe(context(engine), { from: "after", moves: ["Bxf7+"] });
    expect(wrongSide.record.result).toContain('Illegal move "Bxf7+" (item 1 of the list)');
});

test("'pass' flips the side, sends a bare FEN and adds the hypothetical line", async () => {
    const passedFen = "r1bqkb1r/pppp1ppp/2n2n2/4p1N1/2B1P3/8/PPPP1PPP/RNBQK2R w KQkq - 5 5";
    const engine = fakeEngine(() => [pv(passedFen, "Nxf7 Qe7 Nxh8", { type: "cp", value: 500 })]);
    const outcome = await runProbe(context(engine), { from: "after", moves: ["PASS"] });
    expect(engine.calls[0].queries).toEqual([{ fen: passedFen, moves: [], multipv: 1 }]);
    const text = outcome.record.result;
    expect(outcome.record.ok).toBe(true);
    expect(text).toContain("Played from the position after 4. Ng5: 4... (pass)");
    expect(text).toContain(`Position reached (White to move): ${passedFen}`);
    expect(text).toContain(
        "This position is hypothetical (Black skipped a move): it shows what White threatens, it is not an evaluation of the game.",
    );
    expect(text).toContain(
        "Engine's best continuation: [+5.00, White is winning] 5. Nxf7 Qe7 6. Nxh8 | White takes: pawn, rook |",
    );
    expect(text.split("\n").at(-1)).toContain("This position is hypothetical");
});

test("'pass' is rejected while in check and when it is not last", async () => {
    const engine = fakeEngine(() => []);
    const inCheck = await runProbe(context(engine), {
        from: "after",
        moves: ["Nxe4", "Bxf7+", "pass"],
    });
    expect(inCheck.record.ok).toBe(false);
    expect(inCheck.record.result).toContain("Black is in check");
    const notLast = await runProbe(context(engine), { from: "after", moves: ["pass", "d5"] });
    expect(notLast.record.ok).toBe(false);
    expect(notLast.record.result).toContain('"pass" is only allowed as the last item');
    expect(engine.calls).toHaveLength(0);
});

test("checkmate reached: no engine call", async () => {
    const fools = buildReviewGame(INITIAL_FEN, ["f3", "e5", "g4"]);
    const engine = fakeEngine(() => []);
    const outcome = await runProbe(
        { game: fools, ply: 3, positions: [], engine, limit: LIMIT },
        { from: "after", moves: ["Qh4#"] },
    );
    expect(engine.calls).toHaveLength(0);
    expect(outcome.record.ok).toBe(true);
    const lines = outcome.record.result.split("\n");
    expect(lines[0]).toBe("Played from the position after 2. g4: 2... Qh4#");
    expect(lines[1]).toMatch(/^Position reached \(White to move\): /);
    expect(lines[2]).toBe("That is checkmate: White is mated.");
    expect(lines).toHaveLength(3);
    expect(outcome.knownMoves).toEqual(["Qh4"]);
});

test("an empty list is answered from the existing analysis", async () => {
    const fen = positionFen(TWO_KNIGHTS, 7);
    const positions: (PositionAnalysis | null)[] = [];
    positions[7] = analysedPosition(7, fen, [
        pv(fen, "d5 exd5 Na5 Bb5+", { type: "cp", value: -20 }, 18),
    ]);
    const engine = fakeEngine(() => []);
    const outcome = await runProbe(context(engine, positions), { from: "after", moves: [] });
    expect(engine.calls).toHaveLength(0);
    const text = outcome.record.result;
    expect(text).toContain("Played from the position after 4. Ng5: No extra moves.");
    expect(text).toContain(
        "Engine evaluation (depth 18, White's point of view): -0.20; winning chances for White:",
    );
    expect(text).toContain("4... d5 5. exd5 Na5 6. Bb5+");
    expect(outcome.knownMoves).toEqual(["d5", "exd5", "Na5", "Bb5"]);

    // Without analysis the engine is asked, with the game history only.
    const asked = fakeEngine(() => [pv(fen, "d5", { type: "cp", value: 0 })]);
    await runProbe(context(asked), { from: "after", moves: [] });
    expect(asked.calls[0].queries[0]).toEqual({
        fen: TWO_KNIGHTS.rootFen,
        moves: mainlineUci(TWO_KNIGHTS, 7),
        multipv: 1,
    });
});

test("engine failure -> ok false without raw error text; no line -> ok false", async () => {
    const broken = fakeEngine(
        () => new ReviewEngineError("stockfish died at /usr/games/stockfish"),
    );
    const outcome = await runProbe(context(broken), { from: "after", moves: ["d5"] });
    expect(outcome.record).toEqual({
        from: "after",
        moves: ["d5"],
        ok: false,
        result: "The engine check failed.",
    });
    expect(outcome.knownMoves).toEqual([]);

    const empty = fakeEngine(() => []);
    const none = await runProbe(context(empty), { from: "after", moves: ["d5"] });
    expect(none.record.ok).toBe(false);
    expect(none.record.result).toBe("The engine returned no result for this position.");
});

test("abort propagates", async () => {
    const aborting = fakeEngine(() => new ReviewAbortError());
    await expect(
        runProbe(context(aborting), { from: "after", moves: ["d5"] }),
    ).rejects.toBeInstanceOf(ReviewAbortError);

    const controller = new AbortController();
    controller.abort();
    const idle = fakeEngine(() => []);
    await expect(
        runProbe({ ...context(idle), signal: controller.signal }, { from: "after", moves: ["d5"] }),
    ).rejects.toBeInstanceOf(ReviewAbortError);
    expect(idle.calls).toHaveLength(0);
});

test("castling written with zeros and a game set up from a FEN", async () => {
    const fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
    const game: ReviewGame = buildReviewGame(fen, ["Kd1"]);
    const reached = "2kr3r/8/8/8/8/8/8/R2K3R w - - 2 2";
    const engine = fakeEngine(() => [pv(reached, "Ke2", { type: "cp", value: 0 })]);
    const outcome = await runProbe(
        { game, ply: 1, positions: [], engine, limit: LIMIT },
        { from: "after", moves: ["0-0-0"] },
    );
    expect(outcome.record.ok).toBe(true);
    expect(outcome.record.result).toContain("1... O-O-O");
    expect(engine.calls[0].queries[0].moves).toEqual(["e1d1", "e8a8"]);
});
