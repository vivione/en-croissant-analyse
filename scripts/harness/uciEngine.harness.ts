import { existsSync } from "node:fs";
import { INITIAL_FEN } from "chessops/fen";
import { expect, test } from "vitest";
import { ReviewEngineError } from "@/review/errors";
import { createUciEngine } from "./uciEngine";

// Checks of the UCI driver against the real binary. Each test closes its own engine, so no
// process outlives it.

const path = process.env.STOCKFISH_PATH || "/usr/games/stockfish";

test.skipIf(!existsSync(path))(
    "close() during a search rejects it instead of resolving",
    async () => {
        const engine = createUciEngine({ path });
        const search = engine.analyze([{ fen: INITIAL_FEN, moves: [], multipv: 1 }], {
            limit: { type: "depth", value: 60 },
            purpose: "main",
        });
        const outcome = search.then(
            () => "resolved",
            (error: unknown) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        await engine.close();
        const settled = await outcome;
        expect(settled).toBeInstanceOf(ReviewEngineError);
        await expect(
            engine.analyze([{ fen: INITIAL_FEN, moves: [], multipv: 1 }], {
                limit: { type: "depth", value: 1 },
                purpose: "main",
            }),
        ).rejects.toBeInstanceOf(ReviewEngineError);
    },
);
