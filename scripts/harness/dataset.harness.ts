import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createTsvBook } from "./book";
import { findStockfish, onInterrupt, writeFileAtomic } from "./common";
import { type CoachStops, PLACEHOLDER_KEY } from "./compare/coachStage";
import { CostMeter } from "./compare/cost";
import { newRunning, stopRunning } from "./compare/running";
import { assemble, olderVersions, readCosts, writeAssembly } from "./dataset/assemble";
import { type CheckStops, runCheckStage } from "./dataset/checkStage";
import { chosenComments } from "./dataset/comments";
import { loadDatasetConfig } from "./dataset/config";
import { runEngineLanes } from "./dataset/engineLanes";
import { datasetPaths, readVerdicts, spentSoFar } from "./dataset/layout";
import { buildSelection } from "./dataset/select";
import { runWriterStage } from "./dataset/writerStage";

// Builds a checked training set: one engine pass per game, a seeded choice of moves and of one
// language per game, the writer's comments, the checkers' verdicts, then train.jsonl,
// heldout.jsonl, rejected.jsonl and a manifest. Configured by the JSON file named in
// DATASET_CONFIG (see "Building a training set" in docs/game-review.md).

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");

const configPath = process.env.DATASET_CONFIG?.trim() || null;
const stockfish = findStockfish();
const skipReason =
    configPath === null
        ? "training set skipped: set DATASET_CONFIG to a config file (see docs/game-review.md)"
        : stockfish === null
          ? "training set skipped: no Stockfish binary (set STOCKFISH_PATH, or install stockfish so that /usr/games/stockfish or `stockfish` on the PATH exists)"
          : null;
if (skipReason !== null) console.warn(skipReason);

/** The key itself is read here and handed to the requests; it is never printed or written. */
function apiKey(variable: string | undefined): string {
    const value = variable === undefined ? undefined : process.env[variable];
    return value !== undefined && value !== "" ? value : PLACEHOLDER_KEY;
}

function money(value: number): string {
    return `$${value.toFixed(4)}`;
}

test.skipIf(skipReason !== null)("training set", async () => {
    const config = loadDatasetConfig(configPath as string);
    const key = apiKey(config.apiKeyEnv);
    const lanes = Array.from({ length: config.engineProcesses }, newRunning);
    const running = newRunning();
    const all = [...lanes, running];
    const stopInterrupted = onInterrupt(async () => {
        await Promise.all(all.map(stopRunning));
    });
    try {
        const book = createTsvBook(join(REPO, "src-tauri", "data"));
        const games = await runEngineLanes(config, stockfish as string, book, lanes);
        if (all.some((lane) => lane.stopping)) return;
        console.log(`engine: ${games.length} games analysed or reused`);

        const selection = buildSelection(games, config);
        for (const [name, kept] of Object.entries(selection.duplicates)) {
            console.warn(`selection: ${name} left out, it has the same moves as ${kept}`);
        }
        mkdirSync(config.out, { recursive: true });
        writeFileAtomic(
            datasetPaths.selection(config.out),
            `${JSON.stringify(selection, null, 2)}\n`,
        );
        const choices = Object.values(selection.games);
        const chosen = choices.reduce((sum, choice) => sum + choice.plies.length, 0);
        const heldOut = choices.filter((choice) => choice.heldOut).length;
        console.log(
            `selection: ${chosen} moves chosen in ${choices.length} games, ${heldOut} held out`,
        );

        const meter = new CostMeter(config.budget, spentSoFar(config.out));
        const writerStops: CoachStops = { budget: false, fatal: {} };
        await runWriterStage({
            config,
            games,
            selection,
            meter,
            running,
            apiKey: key,
            stops: writerStops,
        });
        // An interrupt cancels the sessions, which lets the stage return before the process exits.
        if (running.stopping) return;
        const comments = chosenComments(config.out, config.writer.label, games, selection);
        const written = comments.filter((comment) => comment.state === "written").length;
        const failed = comments.filter((comment) => comment.state === "failed").length;
        console.log(
            `writer: ${written} of ${comments.length} chosen moves commented, ${failed} failed; ${money(meter.total)} spent so far`,
        );

        const checkStops: CheckStops = { budget: false, checkers: {} };
        const checked = await runCheckStage({
            out: config.out,
            baseURL: config.baseURL,
            apiKey: key,
            checkers: config.checkers,
            checksInFlight: config.checksInFlight,
            comments,
            meter,
            stops: checkStops,
            running,
        });
        if (running.stopping) return;
        console.log(
            `check: ${checked.asked} checks asked, ${checked.answered} answered; ${money(meter.total)} spent so far`,
        );

        const assembly = assemble({
            config,
            selection,
            comments,
            verdicts: new Map(
                config.checkers.map((checker) => [
                    checker.label,
                    readVerdicts(config.out, checker.label),
                ]),
            ),
            costs: readCosts(config.out, config),
            stops: {
                budget: writerStops.budget || checkStops.budget,
                writer: writerStops.fatal[config.writer.label] ?? null,
                checkers: checkStops.checkers,
            },
            now: new Date(),
        });
        const paths = writeAssembly(config.out, assembly);
        const { manifest } = assembly;
        console.log(
            `assembly: ${manifest.kept.train} kept in train, ${manifest.kept.heldOut} in held-out, ${assembly.rejected.length} rejected, ${manifest.notChecked} not checked; ${money(manifest.cost.total)} spent${config.budget === null ? "" : ` of a $${config.budget} budget`}${manifest.cost.stoppedByBudget ? " (the budget stopped the run)" : ""}`,
        );
        for (const version of olderVersions(manifest)) {
            console.warn(
                `assembly: some comments were written from dossier version ${version}, not ${manifest.dossierVersion} (see the summary)`,
            );
        }
        for (const path of Object.values(paths)) console.log(path);
        expect(games.length).toBe(config.games.length);
    } finally {
        stopInterrupted();
        await Promise.all(all.map(stopRunning));
    }
});
