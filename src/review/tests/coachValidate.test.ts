import { INITIAL_FEN } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import {
    checkComment,
    checkSummary,
    extractMoveTokens,
    knownMoveTokens,
    moveKey,
} from "../coach/validate";
import { classifyMove } from "../classify";
import { buildMoveDossier, type MoveDossier } from "../dossier";
import { analysedPosition, buildReviewGame, parsePosition, positionFen } from "../game";
import type {
    CoachComment,
    CoachTier,
    EngineLine,
    EngineScore,
    MoveReview,
    PositionAnalysis,
} from "../types";

function pv(fen: string, moves: string, score: EngineScore, multipv: number): EngineLine {
    const pos = parsePosition(fen);
    const uci = moves.split(" ").map((san) => {
        const move = parseSan(pos, san) as NormalMove | undefined;
        if (move === undefined) throw new Error(`${san} must be legal in ${fen}`);
        pos.play(move);
        return makeUci(move);
    });
    return { multipv, depth: 18, score, uci };
}

const cp = (value: number): EngineScore => ({ type: "cp", value });

/** Two Knights Defence; ply 10 (5...Nxd5) runs into the Fried Liver. */
function friedLiver(tier: CoachTier): MoveDossier {
    const game = buildReviewGame(
        INITIAL_FEN,
        "e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Nxd5 Nxf7".split(" "),
    );
    const positions: (PositionAnalysis | null)[] = game.plies.map(() => null);
    positions.push(null);
    const at = (index: number, lines: [string, EngineScore][]) => {
        const fen = positionFen(game, index);
        positions[index] = analysedPosition(
            index,
            fen,
            lines.map(([moves, score], k) => pv(fen, moves, score, k + 1)),
        );
    };
    at(9, [
        ["Na5 Bb5+ c6 dxc6 bxc6 Be2 h6 Nf3 e4 Ne5", cp(20)],
        ["b5 Bf1 Nd4 c3 Nxd5 Bxb5+ Bd7", cp(40)],
        ["Nd4 c3 b5 Bf1 Nxd5 cxd4 Qxg5", cp(45)],
    ]);
    at(10, [["Nxf7 Kxf7 Qf3+ Ke6 Nc3 Ncb4 a3 Nxc2+ Kd1 Nxa1", cp(180)]]);
    const moves: (MoveReview | null)[] = game.plies.map(() => null);
    moves.push(null);
    moves[10] = classifyMove({
        ply: game.plies[9],
        before: positions[9] as PositionAnalysis,
        after: positions[10] as PositionAnalysis,
        previousPly: game.plies[8],
        previous: null,
        isBook: false,
        opening: null,
    });
    return buildMoveDossier({
        game,
        positions,
        moves,
        ply: 10,
        tier,
        language: "English",
        perspective: "black",
        opening: "Two Knights Defense",
    });
}

function comment(explanation: string, alternatives: CoachComment["alternatives"] = []) {
    return { headline: "A natural recapture that loses.", explanation, alternatives, concepts: [] };
}

test("extractMoveTokens: pieces, captures, castling, promotions, numbered pushes", () => {
    expect(
        extractMoveTokens(
            "Nf3 and Bxc4, then O-O or 0-0-0; exd5 e8=Q+ 14. e4 14...e5 14... e5 Rxd7+ and Qh4#!",
        ),
    ).toEqual(["Nf3", "Bxc4", "O-O", "O-O-O", "exd5", "e8=Q", "e4", "e5", "Rxd7", "Qh4"]);
    expect(extractMoveTokens("(Nbd2) 15.dxe5 7. Qf3+, Nxe5.")).toEqual([
        "Nbd2",
        "dxe5",
        "Qf3",
        "Nxe5",
    ]);
});

test("extractMoveTokens ignores squares, words and results", () => {
    expect(
        extractMoveTokens(
            "Now the e4 pawn and the f7 square are weak. Bad luck: B4 Kb Nf33 a1b2 1-0 0-1 1/2-1/2 +0.35 #3 Re1x",
        ),
    ).toEqual([]);
    expect(extractMoveTokens("Ra1Rb1 QNf3 e4e5")).toEqual([]);
});

test("the decimals of an evaluation are not a move number", () => {
    expect(extractMoveTokens("The evaluation drops to -1.20. d5 becomes weak.")).toEqual([]);
    expect(extractMoveTokens("L'évaluation passe à +0,35. e4 reste une case forte.")).toEqual([]);
    const d = friedLiver("deep");
    // "6." is the number of White's reply here, and Kxf7 is Black's move in the engine's line:
    // read as "6. Kxf7" it would be an illegal move of the wrong side.
    expect(
        checkComment(comment("White is better by +1.6. Kxf7 is then forced."), d).unverified,
    ).toEqual([]);
    expect(
        checkComment(comment("Les Blancs ont +1,6. Kxf7 est alors forcé."), d).unverified,
    ).toEqual([]);
    // The same text with a real move number is the wrong-side move it looks like.
    expect(checkComment(comment("White is better; 6. Kxf7 is then forced."), d).unverified).toEqual(
        ["Kxf7"],
    );
});

test("moveKey", () => {
    expect(moveKey("Nbd2")).toBe("Nd2");
    expect(moveKey("Nxd2+")).toBe("Nd2");
    expect(moveKey("N1d2")).toBe("Nd2");
    expect(moveKey("exd5")).toBe("d5");
    expect(moveKey("d5")).toBe("d5");
    expect(moveKey("e8=Q+")).toBe("e8=Q");
    expect(moveKey("exf8=N")).toBe("f8=N");
    expect(moveKey("0-0")).toBe("O-O");
    expect(moveKey("O-O-O#")).toBe("O-O-O");
    expect(moveKey("Qh4#")).toBe("Qh4");
});

test("the fixture is what the tests assume", () => {
    const d = friedLiver("deep");
    expect(d.ply.san).toBe("Nxd5");
    expect(d.candidates).toEqual(["Na5", "b5", "Nd4"]);
    expect(d.review.classification).not.toBe("best");
    expect(d.knownMoves).toContain("Qf3");
    expect(d.knownMoves).not.toContain("Bg4");
});

test("realistic coach text backed by the dossier raises no flag", () => {
    const d = friedLiver("deep");
    const texts = [
        "5...Nxd5 walks into 6. Nxf7! Kxf7 7. Qf3+, and your king has to step forward to e6 to protect the knight on d5.",
        "After 6. Nxf7 Kxf7 7. Qf3+ Ke6 8. Nc3 the pinned Nd5 cannot be held for long, and White's attack on the e6 king is very hard to meet.",
        "The better 5...Na5 attacks the Bc4 bishop at once; after 6. Bb5+ c6 7. dxc6 bxc6 you are a pawn down but your pieces come out quickly.",
        "Your Nc6 and Nd5 were both undefended targets, and the f7 square was only guarded by the king.",
        "Après 6. Nxf7 Kxf7 7. Qf3+ votre roi est exposé ; 5...Na5 était plus solide.",
        "Taking on d5 with the knight (Nxd5) is natural, but the Ng5 and Bc4 together hit f7 twice.",
        "Even 5...b5 6. Bf1 Nd4 keeps more play than the game.",
    ];
    for (const text of texts) {
        expect({ text, unverified: checkComment(comment(text), d).unverified }).toEqual({
            text,
            unverified: [],
        });
    }
});

test("loose notation is matched: Nxe5 for Ne5, Nd2 for Nbd2 through extraKnown", () => {
    const d = friedLiver("deep");
    // The engine's best line ends with Ne5; a model writing Nxe5 means the same move.
    expect(checkComment(comment("White would follow with Nxe5 later."), d).unverified).toEqual([]);
    expect(checkComment(comment("Then Nd2 regroups."), d).unverified).toEqual(["Nd2"]);
    expect(checkComment(comment("Then Nd2 regroups."), d, ["Nbd2"]).unverified).toEqual([]);
});

test("a legal move that is in no line is unverified", () => {
    const d = friedLiver("deep");
    const check = checkComment(
        comment("5...Bg4 would have won a pawn, and 6. Qe2 Qd7 holds everything."),
        d,
    );
    expect(check.unverified).toEqual(["Bg4", "Qe2", "Qd7"]);
    // A probe that played those moves backs them.
    expect(
        checkComment(
            comment("5...Bg4 would have won a pawn, and 6. Qe2 Qd7 holds everything."),
            d,
            ["Bg4", "Qe2", "Qd7"],
        ).unverified,
    ).toEqual([]);
});

test("a numbered move must suit its side and position, even when its moveKey is known", () => {
    const d = friedLiver("deep");
    // Qf3, Kxf7 and Nxf7 are all in the engine's line, but played by the other side.
    expect(checkComment(comment("5...Qf3 was the only defence."), d).unverified).toEqual(["Qf3"]);
    expect(checkComment(comment("5… Nxf7 at once."), d).unverified).toEqual(["Nxf7"]);
    expect(checkComment(comment("6. Kxf7 and White is winning."), d).unverified).toEqual(["Kxf7"]);
    // A token is flagged once even when only one of its occurrences is wrong.
    expect(checkComment(comment("Nxf7 is the threat, so 5...Nxf7 fails."), d).unverified).toEqual([
        "Nxf7",
    ]);
    // A number makes the token a move, not a piece standing on its square.
    expect(checkComment(comment("Instead 5...Nc6 keeps everything."), d).unverified).toEqual([
        "Nc6",
    ]);
    // Moves numbered further down a line, and numbers that are not move numbers, are not read.
    expect(
        checkComment(
            comment(
                "After 6. Nxf7 Kxf7 7. Qf3+ Ke6 the king is exposed; the evaluation is +2.6. Kxf7 is forced.",
            ),
            d,
        ).unverified,
    ).toEqual([]);
    // The reply to an alternative counts as the reply.
    expect(checkComment(comment("5...Na5 6. Bb5+ c6 was safer."), d).unverified).toEqual([]);
    // Also when it is legal only after that alternative: after the move played (5...Nxd5) there
    // is no pawn left on d5 to take on c6, after 5...b5 there is.
    expect(checkComment(comment("5...b5 6. dxc6 was the critical test."), d).unverified).toEqual(
        [],
    );
});

test("a number makes a token a move even where a piece stands on that square", () => {
    const d = friedLiver("deep");
    // Black's queen stands on d8: named without a number it is a piece, with one it is a move
    // that no line contains (the number is neither the reviewed move's nor the reply's, so only
    // this rule can flag it).
    expect(checkComment(comment("Your Qd8 stayed at home."), d).unverified).toEqual([]);
    expect(checkComment(comment("Later 9...Qd8 regroups."), d).unverified).toEqual(["Qd8"]);
});

test("a number that ends a sentence or a field does not number the next move", () => {
    const d = friedLiver("deep");
    // Kxf7 is Black's move in the engine's line; "6." is the number of White's reply.
    const flagged = (headline: string, explanation: string) =>
        checkComment({ headline, explanation, alternatives: [], concepts: [] }, d).unverified;
    expect(flagged("Everything turned on move 6.", "Kxf7 is then forced after Nxf7.")).toEqual([]);
    expect(flagged("Lost.", "The game turned on move 6. Kxf7 was then forced.")).toEqual([]);
    expect(flagged("Lost.", "Black must look at move 6.\nKxf7 is the forced reply.")).toEqual([]);
    expect(flagged("Perdu.", "Tout se joue au coup 6. Kxf7 est alors forcé.")).toEqual([]);
    expect(flagged("Lost.", "A line break is not a gap: 6.\nKxf7 is forced.")).toEqual([]);
    // An idea is a field of its own too.
    expect(
        checkComment(
            comment("The knight was needed on move 6.", [
                { move: "Na5", idea: "Kxf7 never comes." },
            ]),
            d,
        ).unverified,
    ).toEqual([]);
});

test("Black's move number may be written with a gap before the dots", () => {
    const d = friedLiver("deep");
    // Qf3 is White's move in the engine's line: numbered as Black's fifth it is not legal.
    for (const text of ["5...Qf3", "5... Qf3", "5. ...Qf3", "5 ...Qf3", "5.. Qf3", "5… Qf3"]) {
        expect(checkComment(comment(`${text} was the only defence.`), d).unverified).toEqual([
            "Qf3",
        ]);
    }
    expect(extractMoveTokens("5. ...c6 and 6 ... e5, then 7.. d5")).toEqual(["c6", "e5", "d5"]);
});

test("a piece named on a square it does not stand on is unverified", () => {
    const d = friedLiver("deep");
    expect(checkComment(comment("Your Bc2 was badly placed."), d).unverified).toEqual(["Bc2"]);
    expect(checkComment(comment("Your Bc4 and Qd8 were badly placed."), d).unverified).toEqual([]);
});

test("alternatives: candidates kept in canonical SAN, others dropped and reported", () => {
    const d = friedLiver("deep");
    const check = checkComment(
        comment("5...Nxd5 loses to 6. Nxf7.", [
            { move: "Nca5", idea: "Attacks the Bc4 bishop; 6. Bb5+ c6 follows." },
            { move: "Na5", idea: "duplicate" },
            { move: "Nxd5", idea: "the move played" },
            { move: "Bg4", idea: "Pins nothing, but Qh4 ideas follow." },
            { move: "Qxd1", idea: "illegal" },
            { move: "b5", idea: "Hits the bishop." },
        ]),
        d,
    );
    expect(check.comment.alternatives).toEqual([
        { move: "Na5", idea: "Attacks the Bc4 bishop; 6. Bb5+ c6 follows." },
        { move: "b5", idea: "Hits the bishop." },
    ]);
    expect(check.droppedAlternatives).toEqual(["Bg4", "Qxd1"]);
    // The idea of a dropped alternative is not checked; the kept ideas are.
    expect(check.unverified).toEqual([]);
    expect(check.comment.headline).toBe("A natural recapture that loses.");
});

test("a kept alternative's idea is checked", () => {
    const d = friedLiver("brief");
    const check = checkComment(
        comment("Nxd5 loses.", [{ move: "Na5", idea: "Then 6. Bb5+ Bd7 is fine." }]),
        d,
    );
    expect(check.comment.alternatives.map((a) => a.move)).toEqual(["Na5"]);
    expect(check.unverified).toEqual([]);
    const invented = checkComment(
        comment("Nxd5 loses.", [{ move: "Na5", idea: "Then Qe2 wins nothing for White." }]),
        d,
    );
    expect(invented.unverified).toEqual(["Qe2"]);
});

test("checkSummary lists only the moves that nothing backs", () => {
    const known = ["Nf3", "Nxd5", "O-O", "Kg1", "Bc1", "exd5", "e4"];
    expect(
        checkSummary(
            {
                text: "After 5...Nxd5 and 6. O-O your Kg1 was safe; 3. e4 was fine.",
                takeaways: ["Develop the Bc1 earlier."],
            },
            known,
        ),
    ).toEqual([]);
    expect(
        checkSummary(
            {
                text: "12. Qh5 would have won on the spot.",
                takeaways: ["Play Nd4 next time.", "Then 0-0-0, and Qh5 again."],
            },
            known,
        ),
    ).toEqual(["Qh5", "Nd4", "O-O-O"]);
    // The comparison is as loose as for a comment: "Nd5" for "Nxd5", any pawn taking on d5.
    expect(checkSummary({ text: "Nd5 and cxd5 were both played.", takeaways: [] }, known)).toEqual(
        [],
    );
    expect(checkSummary({ text: "A quiet game.", takeaways: [] }, [])).toEqual([]);
});

test("knownMoveTokens reads a request loosely: every square it names may be a pawn move", () => {
    const request = "- 5. d3 (White, inaccuracy): Too slow: d4 was the way to open the centre.";
    expect(extractMoveTokens(request)).toEqual(["d3"]);
    expect(knownMoveTokens(request)).toEqual(["d3", "d4"]);
    const summary = { text: "On move 5 White played 5. d3 when 5. d4 was the way.", takeaways: [] };
    expect(checkSummary(summary, extractMoveTokens(request))).toEqual(["d4"]);
    expect(checkSummary(summary, knownMoveTokens(request))).toEqual([]);
});
