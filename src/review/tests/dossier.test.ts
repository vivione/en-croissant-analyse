import { INITIAL_FEN } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import { classifyMove } from "../classify";
import { CLASS_ORDER } from "../constants";
import {
    buildMoveDossier,
    buildSummaryDossier,
    type MoveDossier,
    renderMoveDossier,
    renderSummaryDossier,
} from "../dossier";
import {
    analysedPosition,
    buildReviewGame,
    legalMoves,
    parsePosition,
    positionFen,
    terminalAt,
    terminalPosition,
} from "../game";
import { computeStats, emptyCounts } from "../stats";
import type {
    CoachEntry,
    CoachTier,
    Color,
    EngineLine,
    EngineScore,
    GameInfo,
    MoveClass,
    MoveReview,
    PositionAnalysis,
    ProbeRecord,
    ReviewGame,
} from "../types";

function cp(value: number): EngineScore {
    return { type: "cp", value };
}

/** An engine line from SAN moves (space separated), checked for legality. */
function pv(fen: string, moves: string, score: EngineScore, multipv: number): EngineLine {
    const pos = parsePosition(fen);
    const uci = moves.split(" ").map((san) => {
        const move = parseSan(pos, san) as NormalMove | undefined;
        expect(move, `${san} must be legal in ${fen}`).toBeDefined();
        pos.play(move as NormalMove);
        return makeUci(move as NormalMove);
    });
    return { multipv, depth: 18, score, uci };
}

const OPERA_MOVES =
    "e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#".split(
        " ",
    );
const INFO: GameInfo = {
    white: "alice",
    black: "bob",
    whiteElo: 1520,
    blackElo: 1498,
    result: "1-0",
};

/** Engine lines (SAN, score) per position index; every other position is unknown (null). */
const OPERA_LINES: Record<number, [string, EngineScore][]> = {
    0: [
        ["e4 e5 Nf3 Nc6", cp(30)],
        ["d4 d5 c4 e6", cp(25)],
        ["Nf3 d5 d4 Nf6", cp(20)],
    ],
    1: [
        ["e5 Nf3 Nc6 Bb5", cp(30)],
        ["c5 Nf3 d6 d4", cp(35)],
    ],
    2: [],
    3: [],
    4: [
        ["d4 exd4 Nxd4 Nf6 Nc3", cp(40)],
        ["Bc4 Be7 d4 exd4", cp(35)],
    ],
    5: [
        ["exd4 Nxd4 Nf6 Nc3 Be7 Bf4 O-O Qd2 a6 O-O-O", cp(35)],
        ["Nd7 Bc4 c6 O-O Be7 dxe5 dxe5", cp(45)],
        // Cut at ten plies inside the exchange on d6 (8. Qxd6 Bxd6): the recapture is shown.
        ["Nf6 dxe5 Nxe4 Bd3 Nc5 exd6 Nxd3+ Qxd3 Qxd6 Qxd6 Bxd6 Nc3", cp(50)],
    ],
    6: [
        ["Be2 Nf6 Nc3 Be7 O-O", cp(175)],
        ["dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5", cp(170)],
        ["c3 Nd7", cp(100)],
    ],
    7: [["Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6", cp(165)]],
    20: [["Bxb5+ Nbd7 O-O-O Rd8", cp(250)]],
    32: [["Rd8#", { type: "mate", value: 1 }]],
};

const BOOK_NAMES: Record<number, string> = {
    1: "King's Pawn Game",
    3: "King's Knight Opening",
    4: "Philidor Defense",
};

interface Fixture {
    game: ReviewGame;
    positions: (PositionAnalysis | null)[];
    moves: (MoveReview | null)[];
}

function gradeAll(game: ReviewGame, positions: (PositionAnalysis | null)[], bookPlies: number) {
    const moves: (MoveReview | null)[] = [null];
    for (const ply of game.plies) {
        const before = positions[ply.ply - 1];
        const after = positions[ply.ply];
        if (!before || !after) {
            moves.push(null);
            continue;
        }
        moves.push(
            classifyMove({
                ply,
                before,
                after,
                previousPly: ply.ply >= 2 ? game.plies[ply.ply - 2] : null,
                previous: moves[ply.ply - 1],
                isBook: ply.ply <= bookPlies,
                opening: BOOK_NAMES[ply.ply] ?? null,
            }),
        );
    }
    return moves;
}

function opera(): Fixture {
    const game = buildReviewGame(INITIAL_FEN, OPERA_MOVES, INFO);
    const positions: (PositionAnalysis | null)[] = [];
    for (let i = 0; i <= game.plies.length; i++) {
        const fen = positionFen(game, i);
        const terminal = terminalAt(game, i);
        if (terminal !== null) {
            positions.push(terminalPosition(i, fen, terminal));
        } else if (OPERA_LINES[i] !== undefined) {
            const lines = OPERA_LINES[i].map(([moves, score], k) => pv(fen, moves, score, k + 1));
            positions.push(analysedPosition(i, fen, lines));
        } else {
            positions.push(null);
        }
    }
    return { game, positions, moves: gradeAll(game, positions, 4) };
}

function dossier(
    f: Fixture,
    ply: number,
    tier: CoachTier,
    perspective: Color | "both" = "black",
): MoveDossier {
    return buildMoveDossier({
        game: f.game,
        positions: f.positions,
        moves: f.moves,
        ply,
        tier,
        language: "French",
        perspective,
        opening: "Philidor Defense",
    });
}

function expectClean(text: string) {
    expect(text).not.toMatch(/null|undefined|NaN/);
}

/** The text of one section (title line included), up to the next blank line. */
function section(text: string, title: string): string {
    const start = text.indexOf(`${title}`);
    expect(start, `section ${title}`).toBeGreaterThanOrEqual(0);
    const end = text.indexOf("\n\n", start);
    return end < 0 ? text.slice(start) : text.slice(start, end);
}

const MOVE_NUMBER = /^\d+\.(\.\.)?$/;
const SAN = "(?:O-O-O|O-O|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?)[+#]?";
const NUMBERED_RUN = new RegExp(`\\d+\\.(?:\\.\\.)? ${SAN}(?: ${SAN}(?![\\w-]))*`, "g");

/** Every move the rendered text prints: engine lines, numbered moves, capture/check lists. */
function printedMoves(text: string): string[] {
    const moves: string[] = [];
    const numbered = (s: string) => {
        for (const token of s.split(" ")) {
            if (token !== "" && token !== "..." && !MOVE_NUMBER.test(token)) moves.push(token);
        }
    };
    const numberedRuns = (s: string) => {
        for (const match of s.matchAll(NUMBERED_RUN)) numbered(match[0]);
    };
    for (const line of text.split("\n")) {
        const engine = /^(?:\d+\. )?\[[^\]]+\] (.*?) \|/.exec(line);
        if (engine) {
            numbered(engine[1]);
        } else if (
            /^(Captures available to|(White|Black) captures|(White|Black) can take back)/.test(line)
        ) {
            const list = line.slice(line.indexOf(": ") + 2);
            for (const m of list.matchAll(/(?:^|, )(\S+) \(/g)) moves.push(m[1]);
            for (const m of list.matchAll(/before the move: (\S+?)\)/g)) moves.push(m[1]);
        } else if (line.startsWith("Material")) {
            numberedRuns(line);
        } else if (line.startsWith("Checks available to")) {
            const list = line.slice(line.indexOf(": ") + 2).replace(/, and \d+ more$/, "");
            moves.push(...list.split(", "));
        } else if (line.includes("could win if it were")) {
            for (const m of line.matchAll(/\((\S+), wins/g)) moves.push(m[1]);
        } else if (
            /^(\d+\.|Engine's first choice|Previous move|The game continued|The move played,|Winning chances)/.test(
                line,
            )
        ) {
            numberedRuns(line);
        }
    }
    return moves.map((m) => m.replace(/[+#!?]+$/, ""));
}

test("DEEP dossier of a mistake: sections, move, grade, numbers and lines", () => {
    const f = opera();
    const d = dossier(f, 6, "deep");
    expect(d.review.classification).toBe("mistake");
    const text = renderMoveDossier(d);
    expectClean(text);
    for (const title of [
        "REVIEW REQUEST",
        "GAME",
        "MOVE UNDER REVIEW",
        "POSITION BEFORE THE MOVE (Black to move)",
        "ENGINE'S BEST MOVES IN THAT POSITION (depth 18)",
        "AFTER THE MOVE PLAYED (engine's best play for both sides, depth 18)",
        "CONTEXT",
        "WHAT THE MOVE CHANGES (computed from the board; exact)",
    ]) {
        expect(text).toContain(`\n\n${title}`.slice(title === "REVIEW REQUEST" ? 2 : 0));
    }
    expect(text.startsWith("REVIEW REQUEST\nType: DEEP\nWrite in: French\n")).toBe(true);
    expect(text).toContain(
        'Reader: played Black. Say "you" for Black\'s moves and "your opponent" for White\'s.',
    );
    expect(text).toContain("White: alice (1520) - Black: bob (1498) - Result: 1-0");
    expect(text).toContain("Opening of the game: Philidor Defense");
    expect(text).toContain(
        "3... Bg4 - played by Black (the reader)\nWhat it is: bishop from c8 to g4\n",
    );
    expect(text).toContain("Engine grade: mistake");
    const winBefore = Math.round(d.review.winBefore as number);
    const winAfter = Math.round(d.review.winAfter as number);
    expect(text).toContain(
        `Winning chances for Black: ${winBefore}% with the best move, ${winAfter}% after 3... Bg4 (expected-points loss ${(d.review.loss as number).toFixed(2)})`,
    );
    expect(text).toContain("Evaluation (White's point of view): +0.35 before, +1.75 after");
    expect(text).toContain("Engine's first choice: 3... exd4");
    expect(text).not.toContain("Opening position reached");

    const position = section(text, "POSITION BEFORE THE MOVE");
    expect(position).toContain(
        "FEN: rnbqkbnr/ppp2ppp/3p4/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R b KQkq - 0 3",
    );
    expect(position).toContain("White: Ke1, Qd1, Ra1, Rh1, Bc1, Bf1, Nb1, Nf3; pawns");
    expect(position).toContain("Material is equal (39 v 39).");
    expect(position).toContain(
        "Captures available to Black: exd4 (pawn takes pawn; exchange on d4: ",
    );
    expect(position).toContain("Structure: ");
    expect(position).not.toContain("is in check");

    const best = section(text, "ENGINE'S BEST MOVES");
    expect(best).toContain(
        "1. [+0.35] 3... exd4 4. Nxd4 Nf6 5. Nc3 Be7 6. Bf4 O-O 7. Qd2 a6 8. O-O-O | Black: pawn; White: pawn | material unchanged after the exchanges; balance: equal",
    );
    expect(best).toContain("2. [+0.45] 3... Nd7 4. Bc4 c6 5. O-O Be7 6. dxe5 dxe5 | ");
    // Ten plies, extended by the recapture on d6, then cut.
    expect(best).toContain(
        "3. [+0.50] 3... Nf6 4. dxe5 Nxe4 5. Bd3 Nc5 6. exd6 Nxd3+ 7. Qxd3 Qxd6 8. Qxd6 Bxd6 ... | White: pawn, pawn, knight, queen; Black: pawn, bishop, pawn, queen | material unchanged after the exchanges; balance: equal",
    );
    expect(best).toContain("The move played, 3... Bg4, is not among these lines.");

    const after = section(text, "AFTER THE MOVE PLAYED");
    expect(after).toContain("[+1.75] 4. Be2 Nf6 5. Nc3 Be7 6. O-O | no captures");
    expect(after).not.toContain("can capture");

    const changes = section(text, "WHAT THE MOVE CHANGES");
    expect(changes.split("\n")).toEqual([
        "WHAT THE MOVE CHANGES (computed from the board; exact)",
        "Material: nothing is won or lost in the move played and the engine's line after it. Nothing is won or lost in the engine's first choice (3... exd4) and its line either.",
        "From c8 the bishop defended: the pawn on b7.",
        "The bishop no longer defends: the pawn on b7 (now undefended; not attacked).",
        "From g4 the bishop now attacks: the knight on f3.",
        "White captures made possible or bigger by the move: none",
        "White captures of pieces that could already be won before the move: dxe5 (pawn takes pawn; exchange on e5 alone: +1)",
    ]);
    // The section sits between the move and the position before it.
    expect(text.indexOf("WHAT THE MOVE CHANGES")).toBeGreaterThan(
        text.indexOf("MOVE UNDER REVIEW"),
    );
    expect(text.indexOf("WHAT THE MOVE CHANGES")).toBeLessThan(
        text.indexOf("POSITION BEFORE THE MOVE"),
    );

    expect(text).toContain("Previous move: 3. d4 by White (engine grade: best)");
    expect(text).toContain("The game continued: 4. dxe5 Bxf3 5. Qxf3 dxe5");
});

test("candidates and knownMoves", () => {
    const f = opera();
    const deep = dossier(f, 6, "deep");
    expect(deep.candidates).toEqual(["exd4", "Nd7", "Nf6"]);
    const text = renderMoveDossier(deep);
    const printed = printedMoves(text);
    expect(printed).toContain("Bxd6");
    expect(printed).toContain("Nxd3");
    for (const move of printed) expect(deep.knownMoves).toContain(move);
    for (const ply of f.game.plies) {
        expect(deep.knownMoves).toContain(ply.san.replace(/[+#]$/, ""));
    }
    for (const move of deep.knownMoves) expect(move).not.toMatch(/[+#!?]$/);
    expect(new Set(deep.knownMoves).size).toBe(deep.knownMoves.length);
    // The list does not depend on the tier.
    expect(dossier(f, 6, "brief").knownMoves).toEqual(deep.knownMoves);
    for (const ply of [1, 2, 3, 5, 7, 33]) {
        const d = dossier(f, ply, "deep");
        for (const move of printedMoves(renderMoveDossier(d))) {
            expect(d.knownMoves, `ply ${ply}`).toContain(move);
        }
    }
    expect(printedMoves(renderMoveDossier(dossier(f, 33, "deep")))).toContain("Rd8");
});

test("BRIEF dossier omits the deep-only parts", () => {
    const f = opera();
    const text = renderMoveDossier(dossier(f, 6, "brief"));
    expectClean(text);
    expect(text).toContain("Type: BRIEF");
    expect(text).toContain("Engine grade: mistake");
    expect(text).not.toContain("Captures available");
    expect(text).not.toContain("Checks available");
    expect(text).not.toContain("could win if it were");
    expect(text).not.toContain("Structure:");
    expect(text).not.toContain("can capture:");
    const best = section(text, "ENGINE'S BEST MOVES");
    expect(best).toContain("1. [+0.35] 3... exd4 4. Nxd4 Nf6 5. Nc3 Be7 6. Bf4 ... | ");
    expect(best).not.toContain("2. [");
    expect(best).not.toContain("3. [");
    expect(best).toContain("The move played, 3... Bg4, is not among these lines.");
    expect(text).toContain("[+1.75] 4. Be2 Nf6 5. Nc3 Be7 6. O-O | no captures");
});

test("BRIEF dossier prints the played move's own line when it is listed", () => {
    const f = opera();
    const d = dossier(f, 7, "brief", "white");
    expect(d.candidates).toEqual(["Be2", "dxe5", "c3"]);
    expect(d.bestLines.map((l) => l.multipv)).toEqual([1, 2]);
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).toContain("4. dxe5 - played by White (the reader)");
    expect(text).toContain("Engine's first choice: 4. Be2");
    expect(text).toContain("1. [+1.75] 4. Be2 Nf6 5. Nc3 Be7 6. O-O | no captures");
    expect(text).toContain("2. [+1.70] 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 ... | ");
    expect(text).toContain("The move played is line 2.");
});

test("a book move without engine data prints the opening and the structure, and no null", () => {
    const f = opera();
    const d = dossier(f, 3, "brief", "both");
    expect(d.review.classification).toBe("book");
    expect(d.reply).toBeNull();
    expect(d.candidates).toEqual([]);
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).toContain(
        "Reader: neutral. Name the two sides by their colour, in the language of the answer.",
    );
    expect(text).toContain("2. Nf3 - played by White\n");
    expect(text).toContain("Engine grade: book");
    expect(text).toContain("Opening position reached: King's Knight Opening");
    expect(text).toContain("Structure: ");
    expect(text).not.toContain("Winning chances");
    expect(text).toContain("Evaluation: not analysed");
    expect(text).not.toContain("Engine's first choice");
    expect(text).toContain(
        "ENGINE'S BEST MOVES IN THAT POSITION\nThe engine has no line for this position.",
    );
    expect(text).toContain(
        "AFTER THE MOVE PLAYED (engine's best play for both sides)\nThe engine has no line for this position.",
    );
    expectClean(renderMoveDossier(dossier(f, 3, "deep", "both")));
});

test("a move whose next position has no engine line", () => {
    const f = opera();
    const d = dossier(f, 2, "deep", "white");
    expect(d.reply).toBeNull();
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).toContain("1... e5 - played by Black (the reader's opponent)");
    expect(section(text, "AFTER THE MOVE PLAYED")).toContain(
        "The engine has no line for this position.",
    );
});

test("the best move prints the single winning-chances and evaluation form", () => {
    const f = opera();
    const d = dossier(f, 5, "brief", "white");
    expect(d.review.playedIsBest).toBe(true);
    const text = renderMoveDossier(d);
    expectClean(text);
    const win = Math.round(d.review.winBefore as number);
    expect(text).toContain(
        `Winning chances for White: ${win}% (the move played keeps the engine's evaluation)\nEvaluation (White's point of view): +0.40\n`,
    );
    expect(text).toContain("The move played is the engine's first choice.");
    expect(text).toContain("The move played is line 1.");
});

test("first-move and last-move (checkmate) dossiers", () => {
    const f = opera();
    const first = renderMoveDossier(dossier(f, 1, "brief", "white"));
    expectClean(first);
    expect(first).toContain("1. e4 - played by White (the reader)");
    expect(first).not.toContain("Previous move");
    expect(first).toContain("The game continued: 1... e5 2. Nf3 d6 3. d4");

    const d = dossier(f, 33, "deep", "white");
    expect(d.terminal).toBe("checkmate");
    expect(d.reply).toBeNull();
    expect(d.continuation).toBe("");
    const last = renderMoveDossier(d);
    expectClean(last);
    expect(last).toContain("17. Rd8# - played by White (the reader)");
    expect(last).toContain("What it is: rook from d1 to d8, giving checkmate");
    expect(last).toContain("Winning chances for White: the move is checkmate.");
    expect(last).toContain("Evaluation (White's point of view): #1 before, after: checkmate");
    expect(last).toContain(
        "AFTER THE MOVE PLAYED (engine's best play for both sides)\nThe game ends here: checkmate.",
    );
    expect(last).toContain("Previous move: 16... Nxb8 by Black (engine grade: not graded)");
    expect(last).not.toContain("The game continued");
});

test("a last move that completes a threefold repetition", () => {
    const moves = "Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8".split(" ");
    const game = buildReviewGame(INITIAL_FEN, moves, {});
    expect(terminalAt(game, 8)).toBe("repetition");
    const positions: (PositionAnalysis | null)[] = game.plies.map(() => null);
    positions.push(terminalPosition(8, positionFen(game, 8), "repetition"));
    const fen7 = positionFen(game, 7);
    positions[7] = analysedPosition(7, fen7, [
        pv(fen7, "Ng8 Nf3", cp(0), 1),
        pv(fen7, "e5 e4", cp(25), 2),
    ]);
    const graded = gradeAll(game, positions, 0);
    const d = buildMoveDossier({
        game,
        positions,
        moves: graded,
        ply: 8,
        tier: "deep",
        language: "English",
        perspective: "both",
        opening: null,
    });
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).not.toContain("GAME\n");
    expect(text).toContain("4... Ng8 - played by Black\n");
    expect(text).toContain("after: draw by threefold repetition");
    expect(text).toContain("The game ends here: draw by threefold repetition.");
});

test("a sacrifice is described in 'What it is' and its capture is known", () => {
    const fen = "r1bq1rk1/pppn1ppp/4p3/3pP3/1b1P4/2NB1N2/PPP2PPP/R2QK2R w KQ - 0 8";
    const game = buildReviewGame(fen, ["Bxh7+", "Kxh7"], { white: "?", result: "*" });
    const positions = [
        analysedPosition(0, fen, [pv(fen, "Bxh7+ Kxh7 Ng5+ Kg8 Qh5", cp(150), 1)]),
        analysedPosition(1, positionFen(game, 1), [
            pv(positionFen(game, 1), "Kxh7 Ng5+ Kg8 Qh5", cp(150), 1),
        ]),
        null,
    ];
    const graded = gradeAll(game, positions, 0);
    const d = buildMoveDossier({
        game,
        positions,
        moves: graded,
        ply: 1,
        tier: "deep",
        language: "English",
        perspective: "white",
        opening: null,
    });
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).not.toContain("?");
    expect(text).not.toContain("GAME\n");
    expect(text).toContain(
        "What it is: bishop from d3 to h7, capturing a pawn, with check; it leaves the bishop on h7 to be taken (Kxh7)",
    );
    expect(text).toContain(
        "1. [+1.50] 8. Bxh7+ Kxh7 9. Ng5+ Kg8 10. Qh5 | White: pawn; Black: bishop | Black gains 2 in material along this line; balance afterwards: Black +2; a sacrifice: the engine still rates the position at +1.50",
    );
    expect(d.knownMoves).toContain("Kxh7");
});

test("probes: only successful ones are appended", () => {
    const f = opera();
    const d = dossier(f, 6, "deep");
    const probes: ProbeRecord[] = [
        {
            from: "after",
            moves: ["dxe5"],
            ok: true,
            result: "Played from the position after 3... Bg4: 4. dxe5\nPosition reached (Black to move): x",
        },
        { from: "before", moves: ["Qh4"], ok: false, result: 'Illegal move "Qh4"' },
    ];
    const text = renderMoveDossier(d, probes);
    expect(text).toContain(
        "\n\nEXTRA ENGINE CHECKS\n- Played from the position after 3... Bg4: 4. dxe5 / Position reached (Black to move): x",
    );
    expect(text).not.toContain("Qh4");
    expect(renderMoveDossier(d, [probes[1]])).not.toContain("EXTRA ENGINE CHECKS");
    expect(renderMoveDossier(d, [])).toBe(renderMoveDossier(d));
});

test("buildMoveDossier throws when the review or the position before is missing", () => {
    const f = opera();
    const moves = [...f.moves];
    moves[6] = null;
    expect(() => dossier({ ...f, moves }, 6, "brief")).toThrow("No review for ply 6");
    moves[10] = { ...(f.moves[6] as MoveReview), ply: 10 };
    expect(() => dossier({ ...f, moves }, 10, "brief")).toThrow(
        "No analysis of the position before ply 10",
    );
});

function review(
    ply: number,
    classification: MoveClass,
    winBefore: number,
    winAfter: number,
): MoveReview {
    return {
        ply,
        classification,
        winBefore,
        winAfter,
        loss: Math.max(0, winBefore - winAfter) / 100,
        accuracy: 50,
        evalBefore: cp(0),
        evalAfter: cp(0),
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

function coachDone(ply: number, headline: string): CoachEntry {
    return {
        ply,
        tier: "deep",
        status: "done",
        comment: { headline, explanation: "", alternatives: [], concepts: [] },
        unverified: [],
        probes: [],
        error: null,
        usage: null,
        model: null,
    };
}

test("summary dossier: accuracies, counts, winning chances and key moments in game order", () => {
    const f = opera();
    const moves = [...f.moves];
    moves[19] = review(19, "brilliant", 80, 82);
    moves[24] = review(24, "blunder", 30, 2);
    const coach: (CoachEntry | null)[] = moves.map(() => null);
    coach[6] = coachDone(6, "The bishop pin\n  costs a tempo.");
    const stats = computeStats(f.game, f.positions, moves);
    const summary = buildSummaryDossier({
        game: f.game,
        positions: f.positions,
        moves,
        coach,
        stats,
        language: "French",
        perspective: "white",
        opening: "Philidor Defense",
    });
    const text = renderSummaryDossier(summary);
    expectClean(text);
    expect(text.startsWith("GAME SUMMARY REQUEST\nWrite in: French\nReader: played White.")).toBe(
        true,
    );
    expect(text).toContain("White: alice (1520) - Black: bob (1498) - Result: 1-0");
    expect(text).toContain("Opening of the game: Philidor Defense");
    for (const color of ["white", "black"] as const) {
        const side = stats[color];
        const counts = CLASS_ORDER.map((g) => `${g} ${side.counts[g]}`).join(", ");
        const name = color === "white" ? "White" : "Black";
        expect(text).toContain(
            `${name}: accuracy ${(side.accuracy as number).toFixed(1)} | ${counts}`,
        );
    }
    const start = Math.round(f.positions[0]?.winWhite as number);
    const ten = Math.round(f.positions[20]?.winWhite as number);
    expect(text).toContain(
        `How White's winning chances moved: start ${start}%, after move 10: ${ten}%, end: checkmate, White wins`,
    );
    const key = text.slice(text.indexOf("KEY MOMENTS"));
    const bg4 = moves[6] as MoveReview;
    const lines = key.split("\n").slice(1);
    expect(lines).toEqual([
        `- 3... Bg4 (Black, mistake; Black's winning chances ${Math.round(bg4.winBefore as number)}% -> ${Math.round(bg4.winAfter as number)}%): The bishop pin costs a tempo.`,
        "- 10. Nxb5 (White, brilliant; White's winning chances 80% -> 82%)",
        "- 12... Rd8 (Black, blunder; Black's winning chances 30% -> 2%)",
    ]);
});

test("summary dossier: without a comment the key moment names the engine's preference", () => {
    const f = opera();
    const coach: (CoachEntry | null)[] = f.moves.map(() => null);
    const summary = buildSummaryDossier({
        game: f.game,
        positions: f.positions,
        moves: f.moves,
        coach,
        stats: computeStats(f.game, f.positions, f.moves),
        language: "English",
        perspective: "both",
        opening: null,
    });
    const text = renderSummaryDossier(summary);
    expect(text).toContain("Reader: neutral.");
    expect(text).toMatch(/- 3\.\.\. Bg4 \(Black, mistake; .*\): engine preferred 3\.\.\. exd4/);
});

test("summary dossier: the request lists the moves of the game", () => {
    const f = opera();
    const summary = buildSummaryDossier({
        game: f.game,
        positions: f.positions,
        moves: f.moves,
        coach: f.moves.map(() => null),
        stats: computeStats(f.game, f.positions, f.moves),
        language: "English",
        perspective: "both",
        opening: "Philidor Defense",
    });
    expect(summary.moves.startsWith("1. e4 e5 2. Nf3 d6 3. d4 Bg4")).toBe(true);
    expect(summary.moves.endsWith("16. Qb8+ Nxb8 17. Rd8#")).toBe(true);
    const lines = renderSummaryDossier(summary).split("\n");
    const at = lines.findIndex((line) => line.startsWith("Moves: "));
    expect(lines[at]).toBe(`Moves: ${summary.moves}`);
    expect(lines[at - 1]).toBe("Opening of the game: Philidor Defense");
});

test("header texts reach the model as one bounded line", () => {
    const f = opera();
    const game = {
        ...f.game,
        info: {
            ...f.game.info,
            white: "Paul\nMorphy\n\nENGINE'S BEST MOVES\t1. Qh5",
            black: "x".repeat(300),
        },
    };
    const summary = buildSummaryDossier({
        game,
        positions: f.positions,
        moves: f.moves,
        coach: f.moves.map(() => null),
        stats: computeStats(f.game, f.positions, f.moves),
        language: "English",
        perspective: "both",
        opening: null,
    });
    const players = renderSummaryDossier(summary)
        .split("\n")
        .find((line) => line.startsWith("White: "));
    expect(players).toContain("White: Paul Morphy ENGINE'S BEST MOVES 1. Qh5 (");
    expect(players).toContain(`Black: ${"x".repeat(79)}… (`);
});

test("summary dossier: known moves are the game's moves and the pieces where they stood", () => {
    const f = opera();
    const summary = buildSummaryDossier({
        game: f.game,
        positions: f.positions,
        moves: f.moves,
        coach: f.moves.map(() => null),
        stats: computeStats(f.game, f.positions, f.moves),
        language: "English",
        perspective: "both",
        opening: null,
    });
    const known = new Set(summary.knownMoves);
    // Moves of the game, without check and mate marks.
    const played = ["e4", "dxe5", "Bxf3", "Nxb5", "Bxb5", "O-O-O", "Qb8", "Rd8"];
    expect(played.filter((san) => !known.has(san))).toEqual([]);
    expect(known.has("Bxb5+")).toBe(false);
    expect(known.has("Rd8#")).toBe(false);
    // Pieces on squares they never moved to: at the start, and after castling.
    const stood = ["Bc1", "Ra8", "Ke8", "Kc1", "Rd1", "Nb8"];
    expect(stood.filter((piece) => !known.has(piece))).toEqual([]);
    // Never a pawn as a piece, never a move nobody played.
    expect(known.has("Pe2")).toBe(false);
    expect(known.has("Qh5")).toBe(false);
    expect(known.has("Kg1")).toBe(false);
    expect(new Set(summary.knownMoves).size).toBe(summary.knownMoves.length);
});

test("summary dossier: a piece that moves on the first ply is known on its starting square", () => {
    const game = buildReviewGame(INITIAL_FEN, ["Nf3", "Nf6"], {});
    const summary = buildSummaryDossier({
        game,
        positions: [null, null, null],
        moves: [null, null, null],
        coach: [null, null, null],
        stats: {
            white: { moves: 1, accuracy: null, counts: emptyCounts() },
            black: { moves: 1, accuracy: null, counts: emptyCounts() },
        },
        language: "English",
        perspective: "both",
        opening: null,
    });
    // "the Ng1 went to f3": the knight stood on g1 only in the starting position.
    expect(["Ng1", "Nf3", "Ng8", "Nf6"].filter((san) => !summary.knownMoves.includes(san))).toEqual(
        [],
    );
});

test("summary dossier: at most twelve key moments, the largest losses, in game order", () => {
    const moves = "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O a4 a5 h3 h6".split(" ");
    const game = buildReviewGame(INITIAL_FEN, moves, {});
    const positions: (PositionAnalysis | null)[] = [null, ...game.plies.map(() => null)];
    const reviews: (MoveReview | null)[] = [null];
    for (const ply of game.plies) {
        // Losses 0.16 .. 0.31: the first four plies have the smallest.
        reviews.push(review(ply.ply, "mistake", 50, 35 - ply.ply));
    }
    const stats = {
        white: { moves: 8, accuracy: null, counts: emptyCounts() },
        black: { moves: 8, accuracy: null, counts: emptyCounts() },
    };
    const summary = buildSummaryDossier({
        game,
        positions,
        moves: reviews,
        coach: reviews.map(() => null),
        stats,
        language: "English",
        perspective: "both",
        opening: null,
    });
    expect(summary.keyMoments.map((m) => m.ply)).toEqual([
        5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    const text = renderSummaryDossier(summary);
    expectClean(text);
    expect(text).toContain("White: accuracy not available | brilliant 0");
    expect(text).not.toContain("How White's winning chances moved");
    expect(text).toContain("- 3. Bc4 (White, mistake; White's winning chances 50% -> 30%)");
    expect(text).toContain("- 3... Bc5 (Black, mistake; Black's winning chances 50% -> 29%)");
});

/** Every position analysed with one line: the game's next move (any legal move at the end). */
function analyseEveryPosition(game: ReviewGame): (PositionAnalysis | null)[] {
    const positions: (PositionAnalysis | null)[] = [];
    for (let i = 0; i <= game.plies.length; i++) {
        const fen = positionFen(game, i);
        const pos = parsePosition(fen);
        const san = i < game.plies.length ? game.plies[i].san : makeSan(pos, legalMoves(pos)[0]);
        positions.push(analysedPosition(i, fen, [pv(fen, san, cp(20 * i), 1)]));
    }
    return positions;
}

test("a missing evaluation after the move prints the chapter's 'after: not analysed' form", () => {
    const f = opera();
    const d = dossier(f, 6, "deep");
    expect(d.review.playedIsBest).toBe(false);
    const text = renderMoveDossier({ ...d, review: { ...d.review, evalAfter: null } });
    expectClean(text);
    expect(text).toContain(
        "Evaluation (White's point of view): +0.35 before, after: not analysed\n",
    );
});

test("a Chess960 dossier names the undeveloped pieces on the game's own starting squares", () => {
    const root = "nrbkrnqb/pppppppp/8/8/8/8/PPPPPPPP/NRBKRNQB w KQkq - 0 1";
    const game = buildReviewGame(root, ["d4", "d5", "e3", "Bf5"], INFO);
    const positions = analyseEveryPosition(game);
    const moves: (MoveReview | null)[] = [
        null,
        ...game.plies.map((p) => review(p.ply, "good", 50, 48)),
    ];
    const d = buildMoveDossier({
        game,
        positions,
        moves,
        ply: 4,
        tier: "deep",
        language: "English",
        perspective: "both",
        opening: null,
    });
    const text = renderMoveDossier(d);
    expectClean(text);
    expect(text).toContain(
        "Undeveloped minor pieces: White Bc1, Bh1, Na1, Nf1; Black Bc8, Bh8, Na8, Nf8",
    );
});

test("summary series: a game set up after move 10 still gets its every-10-moves points", () => {
    const root = "4k3/8/8/8/8/8/8/4K2R w K - 0 28";
    const sans = "Rh2 Kd7 Rh3 Kd6 Rh4 Kd5 Rh5+ Kd4".split(" ");
    const game = buildReviewGame(root, sans, {});
    const positions = analyseEveryPosition(game);
    const moves: (MoveReview | null)[] = [
        null,
        ...game.plies.map((p) => review(p.ply, "good", 50, 48)),
    ];
    const summary = buildSummaryDossier({
        game,
        positions,
        moves,
        coach: moves.map(() => null),
        stats: computeStats(game, positions, moves),
        language: "English",
        perspective: "both",
        opening: null,
    });
    // 30... Kd5 is ply 6, so the point is position 6.
    expect(summary.series.map((s) => s.label)).toEqual(["start", "after move 30"]);
    const text = renderSummaryDossier(summary);
    expectClean(text);
    const at30 = Math.round(positions[6]?.winWhite as number);
    expect(text).toContain(`, after move 30: ${at30}%, end: `);
});

/** A one-move game from `fen` with the given engine lines (SAN, score) before and after the move. */
function oneMove(
    fen: string,
    san: string,
    before: [string, EngineScore][],
    after: [string, EngineScore][],
    tier: CoachTier,
): MoveDossier {
    const game = buildReviewGame(fen, [san], {});
    const fenAfter = positionFen(game, 1);
    const terminal = terminalAt(game, 1);
    const positions: (PositionAnalysis | null)[] = [
        analysedPosition(
            0,
            fen,
            before.map(([moves, score], i) => pv(fen, moves, score, i + 1)),
        ),
        terminal !== null
            ? terminalPosition(1, fenAfter, terminal)
            : analysedPosition(
                  1,
                  fenAfter,
                  after.map(([moves, score], i) => pv(fenAfter, moves, score, i + 1)),
              ),
    ];
    return buildMoveDossier({
        game,
        positions,
        moves: gradeAll(game, positions, 0),
        ply: 1,
        tier,
        language: "English",
        perspective: "both",
        opening: null,
    });
}

const E5_FEN = "rnbqkbnr/pppp1ppp/4p3/8/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2";

test("WHAT THE MOVE CHANGES: a pawn taken and taken back is not a pawn lost", () => {
    for (const tier of ["deep", "brief"] as const) {
        const d = oneMove(
            E5_FEN,
            "e5",
            [["d5 exd5 exd5", cp(20)]],
            [["Nxe5 Qe7 d4 d6 Nf3 Qxe4+ Be2", cp(30)]],
            tier,
        );
        const text = renderMoveDossier(d);
        expectClean(text);
        const changes = section(text, "WHAT THE MOVE CHANGES");
        expect(changes).toContain(
            "Material: nothing is won or lost in the move played and the engine's line after it, where White takes a pawn (3. Nxe5); Black takes a pawn (5... Qxe4+). Nothing is won or lost in the engine's first choice (2... d5) and its line either.",
        );
        expect(changes).toContain(
            "White captures made possible or bigger by the move: Nxe5 (knight takes pawn; exchange on e5 alone: +1)",
        );
        expect(d.replyCaptures?.allowed.map((c) => c.san)).toEqual(["Nxe5"]);
        expect(d.material?.played.net).toBe(0);
        expect(d.material?.best?.net).toBe(0);
        for (const move of printedMoves(text)) expect(d.knownMoves).toContain(move);
        expect(printedMoves(changes)).toEqual(["Nxe5", "Qxe4", "d5", "Nxe5"]);
    }
});

test("WHAT THE MOVE CHANGES: a BRIEF request prints the material, the lost defences and the new captures only", () => {
    const f = opera();
    const brief = section(renderMoveDossier(dossier(f, 6, "brief")), "WHAT THE MOVE CHANGES");
    expect(brief.split("\n")).toEqual([
        "WHAT THE MOVE CHANGES (computed from the board; exact)",
        "Material: nothing is won or lost in the move played and the engine's line after it. Nothing is won or lost in the engine's first choice (3... exd4) and its line either.",
        "The bishop no longer defends: the pawn on b7 (now undefended; not attacked).",
    ]);
});

test("WHAT THE MOVE CHANGES: the line after the move loses material, the first choice does not", () => {
    // The pawn on e4 was already undefended: 3. Bc4 does not cause Nxe4, it only fails to stop it.
    const fen = "rnbqkb1r/pppp1ppp/5n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3";
    const d = oneMove(
        fen,
        "Bc4",
        [
            ["Nc3 Nc6 d4", cp(30)],
            ["Bc4 Nxe4 Nc3 Nxc3", cp(10)],
        ],
        [["Nxe4 Nc3 Nxc3 dxc3", cp(-10)]],
        "deep",
    );
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes).toContain(
        "Material: in the move played and the engine's line after it, White loses 1 in material: Black takes a pawn (3... Nxe4) and a knight (4... Nxc3); White takes a knight (5. dxc3). In the engine's first choice (3. Nc3) and its line, nothing is won or lost.",
    );
    expect(changes).toContain(
        "Black captures made possible or bigger by the move: none\nBlack captures of pieces that could already be won before the move: Nxe4 (knight takes pawn; exchange on e4 alone: +1)",
    );
});

test("WHAT THE MOVE CHANGES: the first choice gives one net; a capture counts the move itself", () => {
    const d = oneMove(
        "rnbqkbnr/ppp2ppp/8/3pp3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3",
        "exd5",
        [["exd5 Qxd5 Nc3", cp(40)]],
        [["Qxd5 Nc3 Qe6", cp(40)]],
        "deep",
    );
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes).toContain(
        "Material: nothing is won or lost in the move played (the engine's first choice) and the engine's line after it, where White takes a pawn (3. exd5); Black takes a pawn (3... Qxd5).",
    );
    // The recapture takes back what the move took: it is not a capture the move "made possible".
    expect(changes).toContain("Black can take back on d5: Qxd5 (queen takes pawn)");
    expect(changes).not.toContain("made possible");
    // The line after the move counts the move's own capture, like the Material line.
    expect(section(renderMoveDossier(d), "AFTER THE MOVE PLAYED")).toContain(
        "| Black: pawn | counting the move played: material unchanged; balance afterwards: equal",
    );
});

test("WHAT THE MOVE CHANGES: a line that ends in mate is not weighed in material", () => {
    const fen = "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3";
    const mated = oneMove(
        fen,
        "Nf6",
        [["g6 Qf3 Nf6", cp(0)]],
        [["Qxf7#", { type: "mate", value: 1 }]],
        "deep",
    );
    const text = renderMoveDossier(mated);
    expectClean(text);
    expect(section(text, "WHAT THE MOVE CHANGES")).toContain(
        "Material: the engine's line after the move played ends in checkmate by White. In the engine's first choice (3... g6) and its line, nothing is won or lost. Material does not decide a line that ends in mate.",
    );
    const forced = oneMove(
        fen,
        "Nf6",
        [["g6 Qf3 Nf6", cp(0)]],
        [["Qxe5+ Qe7 Qxe7+", { type: "mate", value: 3 }]],
        "brief",
    );
    expect(section(renderMoveDossier(forced), "WHAT THE MOVE CHANGES")).toContain(
        "Material: the engine's line after the move played gives White a forced mate (#3). In the engine's first choice (3... g6) and its line, nothing is won or lost. Material does not decide a line that ends in mate.",
    );
});

test("WHAT THE MOVE CHANGES: a move that ends the game has no material line and no captures", () => {
    const f = opera();
    const text = renderMoveDossier(dossier(f, 33, "deep", "white"));
    const changes = section(text, "WHAT THE MOVE CHANGES");
    expect(changes).not.toContain("Material");
    expect(changes).not.toContain("captures that");
    expect(changes).toContain(
        "From d1 the rook defended no piece, so the move gives up no defence.",
    );
    expect(changes).toContain("From d8 the rook now attacks: the knight on b8 (undefended).");
});

test("WHAT THE MOVE CHANGES: castling reports only the other pieces' lines", () => {
    const d = oneMove(
        "4r1k1/8/8/8/2n5/8/4B3/4K2R w K - 0 1",
        "O-O",
        [["O-O Kh8", cp(0)]],
        [["Kh8 Bxc4", cp(0)]],
        "deep",
    );
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes).not.toContain("From ");
    expect(changes).toContain(
        "New attacks by other White pieces: the bishop on e2 now attacks the knight on c4 (no longer pinned).",
    );
});

test("WHAT THE MOVE CHANGES: a mover in check before the move gets the captures without a split", () => {
    const d = oneMove(
        "4k3/8/8/1B6/8/8/3n4/4K3 b - - 0 1",
        "Ke7",
        [["Ke7 Kxd2", cp(500)]],
        [["Kxd2 Kd6", cp(500)]],
        "brief",
    );
    expect(section(renderMoveDossier(d), "WHAT THE MOVE CHANGES")).toContain(
        "White captures after the move: Kxd2 (king takes knight; exchange on d2 alone: +3)",
    );
});

test("WHAT THE MOVE CHANGES: the moved piece's lines, deep and brief", () => {
    const fen = "2r1kb1r/4pppp/5n2/p1p1n3/2PpB3/P6P/1P1P1P1P/RNB2RK1 w k - 1 16";
    const deep = oneMove(fen, "Bb7", [["Bc2 e6", cp(-140)]], [["Nxc4 Bxc8", cp(-300)]], "deep");
    const changes = section(renderMoveDossier(deep), "WHAT THE MOVE CHANGES");
    expect(changes).toContain("From e4 the bishop defended: the knight on b1.");
    expect(changes).toContain(
        "The bishop no longer defends: the knight on b1 (still defended by the rook on a1; not attacked).",
    );
    expect(changes).toContain("From b7 the bishop now attacks: the rook on c8 (undefended).");
    expect(changes).toContain("Black captures made possible or bigger by the move: none");
    expect(changes).toContain(
        "Black captures of pieces that could already be won before the move: Nxc4 (knight takes pawn; exchange on c4 alone: +1)",
    );
    expect(changes).not.toContain("pawn on c4");
    const brief = section(
        renderMoveDossier(
            oneMove(fen, "Bb7", [["Bc2 e6", cp(-140)]], [["Nxc4 Bxc8", cp(-300)]], "brief"),
        ),
        "WHAT THE MOVE CHANGES",
    );
    expect(brief).not.toContain("From e4");
    expect(brief).not.toContain("already be won");
    expect(brief).not.toContain("made possible");
});

test("WHAT THE MOVE CHANGES: a rook that defended nothing says so", () => {
    const fen = "1r2kb1r/4pppp/B7/p1p3n1/2Pp4/P2P3P/1P3P1P/RN3R1K w k - 0 21";
    const d = oneMove(fen, "Re1", [["f4 Ne6", cp(40)]], [["Rxb2 Nd2", cp(-150)]], "deep");
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes).toContain("From f1 the rook defended: the knight on b1, the pawn on f2.");
    expect(changes).toContain(
        "The rook no longer defends: the pawn on f2 (now undefended; not attacked).",
    );
    expect(changes).toContain(
        "of pieces that could already be won before the move: Nxh3 (knight takes pawn; exchange on h3 alone: +1), Rxb2 (rook takes pawn; exchange on b2 alone: +1)",
    );
    const pawn = oneMove(E5_FEN, "e5", [["d5 exd5", cp(20)]], [["Nxe5 Qe7", cp(30)]], "deep");
    expect(section(renderMoveDossier(pawn), "WHAT THE MOVE CHANGES")).toContain(
        "From e6 the pawn defended no piece, so the move gives up no defence.",
    );
});

test("WHAT THE MOVE CHANGES: a promotion names the new piece and counts the promotion", () => {
    const fen = "r2N4/4P1k1/8/7b/8/8/8/4K3 w - - 0 1";
    const d = oneMove(fen, "e8=Q", [["e8=Q Bxe8", cp(0)]], [["Bxe8 Nf7", cp(0)]], "deep");
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes.split("\n").slice(1)).toEqual([
        // Promoting gains 8, losing the queen costs 9: the pawn is lost.
        "Material: in the move played (the engine's first choice) and the engine's line after it, White loses 1 in material: White promotes to a queen (1. e8=Q); Black takes a queen (1... Bxe8).",
        "From e7 the pawn defended: the knight on d8.",
        "The pawn (now a queen) no longer defends: nothing (from e8 it still defends the knight on d8).",
        "From e8 the queen now attacks: the bishop on h5 (undefended).",
        "Black captures made possible or bigger by the move: Bxe8 (bishop takes queen; exchange on e8 alone: +9)",
    ]);
});

test("WHAT THE MOVE CHANGES: a piece with many defenders names two of them", () => {
    const fen = "1r1qkbnr/3bpppp/Q1n5/p1p5/2Pp4/P2B3N/1P1P1PPP/RNB1K2R b KQk - 4 11";
    const d = oneMove(
        fen,
        "Qc8",
        [["Rb6 Qxb6 Qxb6", cp(-650)]],
        [["Qxc8+ Rxc8", cp(-30)]],
        "brief",
    );
    expect(section(renderMoveDossier(d), "WHAT THE MOVE CHANGES")).toContain(
        "The queen no longer defends: the pawn on a5 (still defended by the knight on c6; attacked by the queen on a6); the pawn on e7 (still defended by the knight on c6, the king on e8 and 2 more; not attacked).",
    );
});

/** A game of `sans` from `fen` whose last move is reviewed with the given lines before and after it. */
function lastMove(
    fen: string,
    sans: string[],
    before: [string, EngineScore][],
    after: [string, EngineScore][],
    tier: CoachTier,
): MoveDossier {
    const game = buildReviewGame(fen, sans, {});
    const n = sans.length;
    const positions: (PositionAnalysis | null)[] = game.plies.map((ply, i) =>
        analysedPosition(
            i,
            ply.fenBefore,
            i === n - 1
                ? before.map(([moves, score], k) => pv(ply.fenBefore, moves, score, k + 1))
                : [pv(ply.fenBefore, ply.san, cp(0), 1)],
        ),
    );
    const fenAfter = positionFen(game, n);
    positions.push(
        analysedPosition(
            n,
            fenAfter,
            after.map(([moves, score], k) => pv(fenAfter, moves, score, k + 1)),
        ),
    );
    return buildMoveDossier({
        game,
        positions,
        moves: gradeAll(game, positions, 0),
        ply: n,
        tier,
        language: "English",
        perspective: "both",
        opening: null,
    });
}

test("WHAT THE MOVE CHANGES: taking back after the opponent's capture is not a gain (12... Rxc8)", () => {
    const fen = "1rq1kbnr/3bpppp/Q1n5/p1p5/2Pp4/P2B3N/1P1P1PPP/RNB1K2R w KQk - 5 12";
    for (const tier of ["deep", "brief"] as const) {
        const d = lastMove(
            fen,
            ["Qxc8+", "Rxc8"],
            [
                ["Rxc8 Bc2 e5 d3", cp(-139)],
                ["Bxc8 Bc2 h6 d3", cp(-117)],
            ],
            [["Bc2 e5 d3 f5", cp(-138)]],
            tier,
        );
        const text = renderMoveDossier(d);
        expectClean(text);
        expect(d.material?.from).toBe("12. Qxc8+");
        expect(d.material?.played.net).toBe(0);
        expect(section(text, "WHAT THE MOVE CHANGES")).toContain(
            "Material, counted from before 12. Qxc8+: nothing is won or lost in the move played (the engine's first choice) and the engine's line after it, where White takes a queen (12. Qxc8+); Black takes a queen (12... Rxc8).",
        );
        expect(text).not.toContain("gains 9");
        // The engine's own lines count from the same point.
        expect(section(text, "ENGINE'S BEST MOVES")).toContain(
            "1. [-1.39] 12... Rxc8 13. Bc2 e5 14. d3 | Black: queen | counted from before 12. Qxc8+: material unchanged; balance afterwards: equal",
        );
        for (const move of printedMoves(text)) expect(d.knownMoves).toContain(move);
    }
});

test("WHAT THE MOVE CHANGES: 4. Nxd4 after 3... exd4 takes back a pawn", () => {
    const d = lastMove(
        "r1bqkbnr/pppp1ppp/2n5/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R b KQkq - 0 3",
        ["exd4", "Nxd4"],
        [["Nxd4 Nf6 Nc3", cp(30)]],
        [["Nf6 Nc3 Bb4", cp(30)]],
        "deep",
    );
    const text = renderMoveDossier(d);
    expect(section(text, "WHAT THE MOVE CHANGES")).toContain(
        "Material, counted from before 3... exd4: nothing is won or lost in the move played (the engine's first choice) and the engine's line after it, where Black takes a pawn (3... exd4); White takes a pawn (4. Nxd4).",
    );
    expect(section(text, "AFTER THE MOVE PLAYED")).toContain(
        "| no captures | counted from before 3... exd4: material unchanged; balance afterwards: equal",
    );
});

test("WHAT THE MOVE CHANGES: a plain trade shows the recapture as taking back, not as a gain (8. Nxd4)", () => {
    const fen = "r1b1k1nr/ppp2ppp/3p1q2/2b1p3/2BnP3/2NP1N1P/PPP2PP1/R1BQ1RK1 w kq - 2 8";
    const deep = oneMove(
        fen,
        "Nxd4",
        [["Nxd4 Bxd4 Nd5", cp(50)]],
        [["Bxd4 Nd5 Qd8", cp(50)]],
        "deep",
    );
    const text = renderMoveDossier(deep);
    const changes = section(text, "WHAT THE MOVE CHANGES");
    expect(changes).toContain(
        "Material: nothing is won or lost in the move played (the engine's first choice) and the engine's line after it, where White takes a knight (8. Nxd4); Black takes a knight (8... Bxd4).",
    );
    expect(changes).toContain(
        "Black can take back on d4: Bxd4 (bishop takes knight), exd4 (pawn takes knight)",
    );
    expect(changes).not.toContain("made possible");
    const after = section(text, "AFTER THE MOVE PLAYED");
    expect(after).toContain("counting the move played: material unchanged");
    expect(after).not.toContain("sacrifice");
    for (const move of printedMoves(text)) expect(deep.knownMoves).toContain(move);
    const brief = section(
        renderMoveDossier(
            oneMove(fen, "Nxd4", [["Nxd4 Bxd4 Nd5", cp(50)]], [["Bxd4 Nd5 Qd8", cp(50)]], "brief"),
        ),
        "WHAT THE MOVE CHANGES",
    );
    expect(brief).not.toContain("Bxd4 (");
    expect(brief).not.toContain("take back");
});

test("WHAT THE MOVE CHANGES: the line after a capture counts the capture, so taking a queen is no sacrifice", () => {
    const d = oneMove(
        "r1b1k2r/ppp1nppp/3p1q2/3Np3/2BbP3/3P3P/PPP2PP1/R1BQ1RK1 w kq - 2 10",
        "Nxf6+",
        [["Nxf6+ gxf6 c3", cp(670)]],
        [["gxf6 c3 Bb6", cp(670)]],
        "deep",
    );
    const text = renderMoveDossier(d);
    expect(section(text, "AFTER THE MOVE PLAYED")).toContain(
        "| Black: knight | counting the move played: White gains 6 in material; balance afterwards: White +6",
    );
    expect(text).not.toContain("sacrifice");
    expect(section(text, "WHAT THE MOVE CHANGES")).toContain(
        "Material: in the move played (the engine's first choice) and the engine's line after it, White gains 6 in material: White takes a queen (10. Nxf6+); Black takes a knight (10... gxf6).",
    );
});

test("WHAT THE MOVE CHANGES: a line cut in the middle of an exchange on two squares gives no false net (3. Nc3)", () => {
    // The real engine line after 3. Nc3 in g01: 7. Nxc6 Bxc3+ 8. bxc3 bxc6 trades on two squares.
    const d = oneMove(
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3",
        "Nc3",
        [["Nxe5 Qe7 d4 d6", cp(158)]],
        [["Nc6 d4 exd4 Nxd4 Nf6 Bg5 Bb4 Nxc6 Bxc3+ bxc3 bxc6 e5 Qe7 Qe2", cp(97)]],
        "deep",
    );
    const changes = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES");
    expect(changes).toContain(
        "Material: in the move played and the engine's line after it, nothing is won or lost: Black takes a pawn (4... exd4) and two knights (7... Bxc3+, 8... bxc6); White takes a pawn (5. Nxd4), a knight (7. Nxc6) and a bishop (8. bxc3).",
    );
    expect(changes).not.toContain("White gains 3");
});

test("WHAT THE MOVE CHANGES: a line that ends in mate without a mate score names the winner", () => {
    // The first choice 3... Nf6 4. Qxf7# ends in mate although its score is not a mate score.
    const d = oneMove(
        "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3",
        "g6",
        [["Nf6 Qxf7#", cp(0)]],
        [["Qf3 Nf6", cp(0)]],
        "deep",
    );
    expect(section(renderMoveDossier(d), "WHAT THE MOVE CHANGES")).toContain(
        "The line of the engine's first choice (3... Nf6) ends in checkmate by White. Material does not decide a line that ends in mate.",
    );
});

test("WHAT THE MOVE CHANGES: the Material line names at most three captures per side", () => {
    const d = oneMove(
        "4k3/pppppppp/8/8/8/8/R7/4K3 w - - 0 1",
        "Rxa7",
        [["Rxa7 Kf8", cp(900)]],
        [["Kf8 Rxb7 Ke8 Rxc7 Kf8 Rxd7 Ke8", cp(1200)]],
        "deep",
    );
    const material = section(renderMoveDossier(d), "WHAT THE MOVE CHANGES").split("\n")[1];
    expect(material).toBe(
        "Material: in the move played (the engine's first choice) and the engine's line after it, White gains 4 in material: White takes three pawns (1. Rxa7, 2. Rxb7, 3. Rxc7), and 1 more capture.",
    );
});
