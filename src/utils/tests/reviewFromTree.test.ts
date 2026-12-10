import { INITIAL_FEN } from "chessops/fen";
import { expect, test, vi } from "vitest";
import type { Token } from "@/bindings";
import { innerParsePGN } from "../chess";
import {
    detectPerspective,
    detectPerspectiveDetail,
    gameFromTree,
    isReviewableVariant,
    mainlineSans,
    pathOfPly,
    plyOfPath,
    treeGameKey,
    treeMatch,
} from "../review/fromTree";
import type { ChessComSession, LichessSession, Session } from "../session";
import type { GameHeaders, TreeNode } from "../treeReducer";

vi.mock("@/bindings", () => ({ commands: {} }));

function san(moves: string): Token[] {
    return moves
        .split(/\s+/)
        .filter((m) => m !== "")
        .map((value) => ({ type: "San", value }));
}

function tree(tokens: Token[], fen: string = INITIAL_FEN): TreeNode {
    return innerParsePGN(tokens, fen).root;
}

function headers(extra: Partial<GameHeaders> = {}): GameHeaders {
    return {
        id: 0,
        fen: INITIAL_FEN,
        event: "",
        site: "",
        white: "?",
        black: "?",
        result: "*",
        ...extra,
    };
}

// 3. exd6 is an en-passant capture; both sides castle short later.
const EP_AND_CASTLING = "e4 Nf6 e5 d5 exd6 exd6 Nf3 Be7 Bc4 O-O O-O Bg4";

function mainlineNodes(root: TreeNode): TreeNode[] {
    const nodes: TreeNode[] = [];
    let node: TreeNode | undefined = root;
    while (node) {
        nodes.push(node);
        node = node.children[0];
    }
    return nodes;
}

test("mainlineSans follows first children only", () => {
    const root = tree([
        ...san("e4 e5"),
        { type: "ParenOpen" },
        ...san("c5 Nf3"),
        { type: "ParenClose" },
        ...san("Nf3"),
    ]);
    expect(mainlineSans(root)).toEqual(["e4", "e5", "Nf3"]);
    expect(mainlineSans(tree([]))).toEqual([]);
});

test("pathOfPly and plyOfPath", () => {
    expect(pathOfPly(0)).toEqual([]);
    expect(pathOfPly(3)).toEqual([0, 0, 0]);
    expect(plyOfPath([])).toBe(0);
    expect(plyOfPath([0, 0, 0, 0])).toBe(4);
    expect(plyOfPath([0, 1])).toBeNull();
    expect(plyOfPath([1])).toBeNull();
    for (const ply of [0, 1, 7]) expect(plyOfPath(pathOfPly(ply))).toBe(ply);
});

test("every main-line node of a parsed tree has the fen of the review game", () => {
    const root = tree(san(EP_AND_CASTLING));
    const game = gameFromTree(root, headers());
    const nodes = mainlineNodes(root);
    expect(game.plies).toHaveLength(12);
    expect(nodes).toHaveLength(13);
    expect(nodes[0].fen).toBe(game.rootFen);
    game.plies.forEach((ply, i) => {
        expect(nodes[i + 1].fen).toBe(ply.fenAfter);
        expect(nodes[i + 1].san).toBe(ply.san);
    });
    // The en-passant opportunity and both castlings went through.
    expect(nodes[4].fen.split(" ")[3]).toBe("d6");
    expect(game.plies[4].san).toBe("exd6");
    expect(game.plies[9].san).toBe("O-O");
    expect(game.plies[9].uci).toBe("e8h8");
    expect(game.plies[10].uci).toBe("e1h1");
    expect(treeMatch(root, game)).toBe(12);
});

test("castling round-trips from a set-up position", () => {
    const fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
    const root = tree(san("O-O-O O-O"), fen);
    const game = gameFromTree(root, headers({ fen }));
    expect(game.rootFen).toBe(fen);
    expect(game.plies.map((p) => p.san)).toEqual(["O-O-O", "O-O"]);
    expect(mainlineNodes(root)[2].fen).toBe(game.plies[1].fenAfter);
    expect(treeMatch(root, game)).toBe(2);
});

test("game key: variations and comments do not change it, a different main-line move does", () => {
    const plain = tree(san("e4 e5 Nf3 Nc6"));
    const annotated = tree([
        { type: "Comment", value: "start" },
        ...san("e4 e5"),
        { type: "ParenOpen" },
        ...san("c5"),
        { type: "ParenClose" },
        { type: "Comment", value: "a comment" },
        ...san("Nf3 Nc6"),
    ]);
    const other = tree(san("e4 e5 Nf3 Nf6"));
    const key = treeGameKey(plain);
    expect(key).not.toBe("");
    expect(treeGameKey(annotated)).toBe(key);
    expect(treeGameKey(other)).not.toBe(key);
    expect(gameFromTree(plain, headers()).key).toBe(key);
    expect(gameFromTree(other, headers()).key).toBe(treeGameKey(other));
    // Cached: the same answer on repeated calls.
    expect(treeGameKey(plain)).toBe(key);
});

test("game key of an empty or illegal main line", () => {
    expect(treeGameKey(tree([]))).toBe("");
    const root = tree(san("e4 e5"));
    root.children[0].children[0].san = "Ke7";
    const key = treeGameKey(root);
    expect(key.startsWith("invalid-")).toBe(true);
    expect(() => gameFromTree(root, headers())).toThrow('Illegal move at ply 2: "Ke7"');
});

test("game info comes from the headers, placeholders dropped", () => {
    const root = tree(san("d4"));
    const game = gameFromTree(
        root,
        headers({
            white: "Alice",
            black: "?",
            white_elo: 1850,
            black_elo: 0,
            result: "1-0",
            event: "Club",
            site: "",
            time_control: "300+3",
        }),
    );
    expect(game.info).toEqual({
        white: "Alice",
        black: null,
        whiteElo: 1850,
        blackElo: null,
        result: "1-0",
        event: "Club",
        site: null,
        date: null,
        timeControl: "300+3",
    });
});

test("treeMatch: full match, changed move, extra moves, different root", () => {
    const game = gameFromTree(tree(san("e4 e5 Nf3 Nc6 Bb5")), headers());
    expect(treeMatch(tree(san("e4 e5 Nf3 Nc6 Bb5")), game)).toBe(5);
    expect(treeMatch(tree(san("e4 e5 Nf3 Nf6 Nxe5")), game)).toBe(3);
    expect(treeMatch(tree(san("e4 e5 Nf3 Nc6 Bb5 a6 Ba4")), game)).toBe(5);
    expect(treeMatch(tree(san("e4 e5")), game)).toBe(2);
    expect(treeMatch(tree([]), game)).toBe(0);
    const otherRoot = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
    expect(treeMatch(tree(san("e5"), otherRoot), game)).toBe(-1);
    // A variation added to the reviewed main line changes nothing.
    const withVariation = tree([
        ...san("e4 e5 Nf3"),
        { type: "ParenOpen" },
        ...san("Bc4"),
        { type: "ParenClose" },
        ...san("Nc6 Bb5"),
    ]);
    expect(treeMatch(withVariation, game)).toBe(5);
});

test("reviewable variants", () => {
    expect(isReviewableVariant(headers())).toBe(true);
    expect(isReviewableVariant(headers({ variant: "Standard" }))).toBe(true);
    expect(isReviewableVariant(headers({ variant: "From Position" }))).toBe(true);
    expect(isReviewableVariant(headers({ variant: "chess960" }))).toBe(true);
    expect(isReviewableVariant(headers({ variant: "Chess 960" }))).toBe(true);
    expect(isReviewableVariant(headers({ variant: "Fischerandom" }))).toBe(true);
    expect(isReviewableVariant(headers({ variant: "Atomic" }))).toBe(false);
    expect(isReviewableVariant(headers({ variant: "Crazyhouse" }))).toBe(false);
});

function session(extra: Partial<Session>): Session {
    return { updatedAt: 0, ...extra };
}

test("perspective from a session username", () => {
    const sessions = [
        session({
            lichess: {
                username: "MagnusFan",
                account: { id: "magnusfan", username: "MagnusFan" },
            } as LichessSession,
        }),
        session({
            chessCom: { username: "hikaru_fan", stats: {} } as ChessComSession,
            player: "Me",
        }),
    ];
    expect(detectPerspective(headers({ white: "magnusfan", black: "x" }), sessions)).toBe("white");
    expect(detectPerspective(headers({ white: "x", black: "Hikaru_Fan" }), sessions)).toBe("black");
    expect(detectPerspective(headers({ white: "me", black: "MagnusFan" }), sessions)).toBe("both");
    expect(detectPerspective(headers({ white: "x", black: "y" }), sessions)).toBe("both");
});

test("perspective of games played in the app", () => {
    const site = "En Croissant";
    expect(
        detectPerspective(
            headers({ site, event: "Engine Match", white: "Stockfish", black: "Komodo" }),
            [],
        ),
    ).toBe("both");
    expect(
        detectPerspective(
            headers({
                site,
                event: "Player vs Engine",
                white: "Player",
                black: "SF",
                black_elo: 2000,
            }),
            [],
        ),
    ).toBe("white");
    expect(
        detectPerspective(
            headers({ site, event: "Player vs Engine", white: "SF", white_elo: 1500, black: "P" }),
            [],
        ),
    ).toBe("black");
    expect(
        detectPerspective(headers({ site, event: "Player Match", white: "A", black: "B" }), []),
    ).toBe("both");
    // The orientation header is ignored: auto-flip rewrites it on every move.
    expect(detectPerspective(headers({ white: "A", black: "B", orientation: "black" }), [])).toBe(
        "both",
    );
    // A rated side outside the app says nothing about the user.
    expect(detectPerspective(headers({ white: "A", black: "B", white_elo: 2100 }), [])).toBe(
        "both",
    );
});

test("detectPerspectiveDetail tells a finding from the fallback", () => {
    const sessions = [session({ player: "Me" })];
    const site = "En Croissant";
    expect(detectPerspectiveDetail(headers({ white: "me", black: "x" }), sessions)).toEqual({
        perspective: "white",
        recognised: true,
    });
    expect(detectPerspectiveDetail(headers({ white: "Me", black: "me" }), sessions)).toEqual({
        perspective: "both",
        recognised: true,
    });
    expect(
        detectPerspectiveDetail(
            headers({ site, event: "Engine Match", white: "Stockfish", black: "Komodo" }),
            [],
        ),
    ).toEqual({ perspective: "both", recognised: true });
    expect(
        detectPerspectiveDetail(
            headers({ site, event: "Player vs Engine", white: "P", black: "SF", black_elo: 2000 }),
            [],
        ),
    ).toEqual({ perspective: "white", recognised: true });
    // Nothing recognised: "both" by default.
    expect(detectPerspectiveDetail(headers({ white: "x", black: "y" }), sessions)).toEqual({
        perspective: "both",
        recognised: false,
    });
    expect(
        detectPerspectiveDetail(
            headers({ site, event: "Player Match", white: "A", black: "B" }),
            [],
        ),
    ).toEqual({ perspective: "both", recognised: false });
});
