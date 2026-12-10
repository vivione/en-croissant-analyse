import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createTsvBook } from "./book";
import { findStockfish, onInterrupt } from "./common";
import { type CoachStops, PLACEHOLDER_KEY, runCoachStage } from "./compare/coachStage";
import { loadConfig } from "./compare/config";
import { CostMeter } from "./compare/cost";
import { runEngineStage } from "./compare/engineStage";
import { spentSoFar, writeOutputs } from "./compare/outputs";
import { newRunning, stopRunning } from "./compare/running";

// Compares several models on the same games: one engine pass per game, then the coach stage
// replayed through every model and language on that analysis. Configured by the JSON file named
// in COMPARE_CONFIG (see "Comparing models" in docs/game-review.md).

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");

const configPath = process.env.COMPARE_CONFIG?.trim() || null;
const stockfish = findStockfish();
const skipReason =
    configPath === null
        ? "model comparison skipped: set COMPARE_CONFIG to a config file (see docs/game-review.md)"
        : stockfish === null
          ? "model comparison skipped: no Stockfish binary (set STOCKFISH_PATH, or install stockfish so that /usr/games/stockfish or `stockfish` on the PATH exists)"
          : null;
if (skipReason !== null) console.warn(skipReason);

/** The key itself is read here and handed to the provider; it is never printed or written. */
function apiKey(variable: string | undefined): string {
    const value = variable === undefined ? undefined : process.env[variable];
    return value !== undefined && value !== "" ? value : PLACEHOLDER_KEY;
}

test.skipIf(skipReason !== null)("model comparison", async () => {
    const config = loadConfig(configPath as string);
    const running = newRunning();
    const stopInterrupted = onInterrupt(() => stopRunning(running));
    try {
        const book = createTsvBook(join(REPO, "src-tauri", "data"));
        const games = await runEngineStage(config, stockfish as string, book, running);
        const meter = new CostMeter(config.budget, spentSoFar(config));
        const stops: CoachStops = { budget: false, fatal: {} };
        await runCoachStage({
            config,
            games,
            meter,
            running,
            apiKey: apiKey(config.apiKeyEnv),
            stops,
        });
        // An interrupt cancels the sessions, which lets the stage return before the process exits.
        if (running.stopping) return;
        const written = writeOutputs(config, games, stops);
        console.log(
            `spent $${meter.total.toFixed(4)}${config.budget === null ? "" : ` of a $${config.budget} budget`}${stops.budget ? " (the budget stopped the run)" : ""}`,
        );
        console.log(`summary: ${written.summary}`);
        console.log(`sheet: ${written.sheet}`);
        expect(games.length).toBe(config.games.length);
    } finally {
        stopInterrupted();
        await stopRunning(running);
    }
});
