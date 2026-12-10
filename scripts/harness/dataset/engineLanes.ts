import type { BookLookup } from "@/review/types";
import { type AnalysedGame, type EngineStageConfig, runEngineStage } from "../compare/engineStage";
import { type Running, stopRunning } from "../compare/running";

/** The items dealt round-robin into `count` lanes (fewer when there are fewer items). */
export function splitLanes<T>(items: readonly T[], count: number): T[][] {
    const lanes: T[][] = Array.from({ length: Math.min(count, items.length) }, () => []);
    items.forEach((item, index) => lanes[index % lanes.length].push(item));
    return lanes;
}

/**
 * The comparison's engine stage in `runnings.length` lanes, each with its own Stockfish process.
 * When a lane fails, the others are stopped. The result follows the config's order of games.
 */
export async function runEngineLanes(
    config: EngineStageConfig,
    stockfish: string,
    book: BookLookup,
    runnings: Running[],
): Promise<AnalysedGame[]> {
    const lanes = splitLanes(config.games, runnings.length);
    const settled = await Promise.allSettled(
        lanes.map((games, index) =>
            runEngineStage({ ...config, games }, stockfish, book, runnings[index]).catch(
                async (error: unknown) => {
                    await Promise.all(runnings.map(stopRunning));
                    throw error;
                },
            ),
        ),
    );
    const failed = settled.find((lane) => lane.status === "rejected");
    if (failed !== undefined) throw failed.reason;
    const byName = new Map<string, AnalysedGame>();
    for (const lane of settled) {
        if (lane.status === "fulfilled") for (const game of lane.value) byName.set(game.name, game);
    }
    return config.games.flatMap((file) => byName.get(file.name) ?? []);
}
