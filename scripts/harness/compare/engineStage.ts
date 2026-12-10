import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { defaultReviewOptions, MAIN_PASS } from "@/review/constants";
import { ReviewSession } from "@/review/session";
import type { BookLookup, ReviewGame, ReviewOptions, ReviewResult } from "@/review/types";
import { readGame, writeFileAtomic } from "../common";
import { createUciEngine } from "../uciEngine";
import type { CompareConfig } from "./config";
import { type EngineFile, paths, readEngineFile } from "./layout";
import type { Running } from "./running";

export interface AnalysedGame {
    name: string;
    game: ReviewGame;
    engine: ReviewResult;
}

/** What the engine stage reads of a config (the comparison's, or the dataset's). */
export type EngineStageConfig = Pick<
    CompareConfig,
    "games" | "out" | "depth" | "threads" | "hash" | "perspective"
>;

function engineOptions(config: EngineStageConfig): ReviewOptions {
    const base = defaultReviewOptions();
    return {
        ...base,
        limit: { type: "depth", value: config.depth },
        perspective: config.perspective,
        coach: { ...base.coach, enabled: false },
    };
}

/**
 * One engine pass per game, one game after the other with one engine process, each stored under
 * `<out>/engine/` and reused on the next run. The engine is closed before this returns.
 */
export async function runEngineStage(
    config: EngineStageConfig,
    stockfish: string,
    book: BookLookup,
    running: Running,
): Promise<AnalysedGame[]> {
    const analysed: AnalysedGame[] = [];
    try {
        for (const file of config.games) {
            // Stopped (an interrupt, or another engine lane failed): no new engine is opened.
            if (running.stopping) break;
            const game = readGame(file.path);
            const target = paths.engine(config.out, file.name);
            const stored = readEngineFile(target, game.key, config.depth);
            if (stored !== null) {
                console.log(`engine: ${file.name}: reused ${target}`);
                analysed.push({ name: file.name, game, engine: stored });
                continue;
            }
            running.engine ??= createUciEngine({
                path: stockfish,
                options: {
                    Threads: String(config.threads),
                    Hash: String(Math.max(MAIN_PASS.minHashMb, config.hash)),
                },
            });
            const started = Date.now();
            const session = new ReviewSession(
                game,
                { engine: running.engine, book, llm: null },
                engineOptions(config),
            );
            running.sessions.add(session);
            const result = await session.start().finally(() => running.sessions.delete(session));
            if (result.phase !== "done") {
                throw new Error(
                    `The engine pass of ${file.name} ended in phase "${result.phase}"${result.engineError ? `: ${result.engineError}` : ""}`,
                );
            }
            const record: EngineFile = { gameKey: game.key, depth: config.depth, result };
            mkdirSync(dirname(target), { recursive: true });
            writeFileAtomic(target, `${JSON.stringify(record)}\n`);
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            console.log(
                `engine: ${file.name}: ${game.plies.length} plies analysed in ${seconds} s`,
            );
            analysed.push({ name: file.name, game, engine: result });
        }
    } finally {
        const engine = running.engine;
        running.engine = null;
        await engine?.close();
    }
    return analysed;
}
