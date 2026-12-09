// @vitest-environment node
// The default test environment (jsdom) would hide a stray `window`, `document` or `localStorage`
// in the core; the Node harness and any future CLI need the core to run without them.
import { makeUci } from "chessops/util";
import { expect, test } from "vitest";
import type { ReviewEngine } from "../types";

test("the core and the providers load and run without DOM globals", async () => {
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
    expect(typeof localStorage).toBe("undefined");

    const core = await import("../index");
    const providers = await import("../coach/providers/index");

    const anthropic = providers.createLlmProvider({
        provider: "anthropic",
        apiKey: "dummy-key",
        model: providers.DEFAULT_ANTHROPIC_MODEL,
    });
    const openai = providers.createLlmProvider({
        provider: "openai-compatible",
        apiKey: "dummy-key",
        baseURL: "http://127.0.0.1:1/v1",
        model: "local-model",
    });
    expect(anthropic.model).toBe(providers.DEFAULT_ANTHROPIC_MODEL);
    expect(openai.model).toBe("local-model");

    const game = core.buildReviewGame(START, ["e4", "e5", "Nf3"]);
    const engine: ReviewEngine = {
        async analyze(queries) {
            return queries.map((query) => {
                const index = query.moves.length;
                const uci =
                    index < game.plies.length
                        ? game.plies[index].uci
                        : makeUci(
                              core.legalMoves(core.parsePosition(core.positionFen(game, index)))[0],
                          );
                return [{ multipv: 1, depth: 10, score: { type: "cp", value: 20 }, uci: [uci] }];
            });
        },
    };
    const session = new core.ReviewSession(game, { engine }, core.defaultReviewOptions());
    const result = await session.start();
    expect(result.phase).toBe("done");
    expect(result.moves.slice(1).map((move) => move?.classification)).toEqual([
        "best",
        "best",
        "best",
    ]);
    expect(result.stats?.white.moves).toBe(2);
});

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
