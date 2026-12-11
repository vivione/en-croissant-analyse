import { existsSync, mkdirSync, rmSync } from "node:fs";
import type { ReviewResult } from "@/review/types";
import { writeFileAtomic } from "../common";
import type { CoachStops } from "./coachStage";
import { type CompareConfig, chosenPlies, isReplay } from "./config";
import type { AnalysedGame } from "./engineStage";
import { paths, readCapabilities, readRequests, readRunFile, runLabels } from "./layout";
import { aggregateRow, modelTotals, type Row, type SummaryDoc, summaryMarkdown } from "./metrics";
import { renderSheet } from "./sheet";
import type { RequestRecord } from "./telemetry";

export interface OutputPaths {
    summary: string;
    sheet: string;
}

/**
 * Metered cost of every request in the telemetry files of this `out` folder, models no longer in
 * the config included: the budget caps what the folder has cost, not what the current models did.
 */
export function spentSoFar(config: CompareConfig): number {
    let spent = 0;
    for (const label of runLabels(config.out)) {
        for (const request of readRequests(config.out, label)) spent += request.cost ?? 0;
    }
    return spent;
}

/** Builds summary.json, summary.md, sheet.html and sheet-key.json from what is on disk. */
export function writeOutputs(
    config: CompareConfig,
    games: AnalysedGame[],
    stops: CoachStops,
): OutputPaths {
    mkdirSync(config.out, { recursive: true });
    const runs = new Map<string, ReviewResult | null>();
    const runOf = (label: string, language: string, game: AnalysedGame) => {
        const key = JSON.stringify([label, language, game.name]);
        if (!runs.has(key)) {
            const file = readRunFile(
                paths.run(config.out, label, language, game.name),
                game.engine,
            );
            runs.set(key, file.state === "ok" ? file.result : null);
        }
        return runs.get(key) ?? null;
    };

    const rows: Row[] = [];
    const requestsByLabel = new Map<string, RequestRecord[]>();
    for (const model of config.models) {
        const requests = readRequests(config.out, model.label);
        requestsByLabel.set(model.label, requests);
        const capabilities = readCapabilities(config.out, model.label);
        for (const language of config.languages) {
            rows.push(
                aggregateRow({
                    label: model.label,
                    model: isReplay(model) ? model.replay.answers : model.model,
                    replay: isReplay(model),
                    language,
                    runs: games.map((game) => ({
                        game: game.name,
                        engine: game.engine,
                        run: runOf(model.label, language, game),
                        chosen: chosenPlies(config, game.name),
                    })),
                    requests: requests.filter((request) => request.language === language),
                    capabilities,
                }),
            );
        }
    }
    const doc: SummaryDoc = {
        budget: config.budget,
        spent: spentSoFar(config),
        stoppedForBudget: stops.budget,
        stoppedModels: stops.fatal,
        rows,
        totals: modelTotals(rows, requestsByLabel),
    };
    const chosenGames = games.filter((game) => chosenPlies(config, game.name) !== null).length;
    // Left out of summary.json when no game has a ply list, so that such a run writes what it did.
    if (chosenGames > 0) doc.chosenPlies = { games: chosenGames, of: games.length };
    writeFileAtomic(paths.summaryJson(config.out), `${JSON.stringify(doc, null, 2)}\n`);
    writeFileAtomic(paths.summaryMd(config.out), summaryMarkdown(doc));

    const byName = new Map(games.map((game) => [game.name, game]));
    const sheet = renderSheet({
        games: games.map((game) => ({
            name: game.name,
            engine: game.engine,
            chosen: chosenPlies(config, game.name),
        })),
        languages: config.languages,
        labels: config.models.map((model) => model.label),
        run: (label, language, name) => {
            const game = byName.get(name);
            return game === undefined ? null : runOf(label, language, game);
        },
        movesPerGame: config.sheet.movesPerGame,
        blind: config.sheet.blind,
    });
    writeFileAtomic(paths.sheet(config.out), sheet.html);
    const keyPath = paths.sheetKey(config.out);
    if (sheet.key !== null) writeFileAtomic(keyPath, `${JSON.stringify(sheet.key, null, 2)}\n`);
    else if (existsSync(keyPath)) rmSync(keyPath);
    return { summary: paths.summaryMd(config.out), sheet: paths.sheet(config.out) };
}
