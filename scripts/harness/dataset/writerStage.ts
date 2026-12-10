import type { LlmProvider } from "@/review/coach/llm";
import { type CoachStops, createModelProvider, runGame } from "../compare/coachStage";
import type { CostMeter } from "../compare/cost";
import type { AnalysedGame } from "../compare/engineStage";
import type { Running } from "../compare/running";
import type { RequestContext } from "../compare/telemetry";
import type { DatasetConfig } from "./config";
import type { Selection } from "./select";

export interface WriterStageContext {
    config: DatasetConfig;
    games: AnalysedGame[];
    selection: Selection;
    meter: CostMeter;
    running: Running;
    apiKey: string;
    stops: CoachStops;
}

/**
 * The writer comments the chosen plies of every game in the game's language. `gameRunsInFlight`
 * workers pull the next game from one queue; each has its own provider, so that its requests are
 * counted for the game it runs. A worker told to stop (budget, a fatal error) stops the others
 * before their next game; the runs already going finish.
 */
export async function runWriterStage(ctx: WriterStageContext): Promise<void> {
    const { config, selection } = ctx;
    // A game without a commentable move (all forced, or too short) has nothing to ask.
    const queue = ctx.games.filter((game) => (selection.games[game.name]?.plies.length ?? 0) > 0);
    let next = 0;
    let stopped = false;
    const worker = async () => {
        let context: RequestContext = { game: "", language: "" };
        const provider: LlmProvider = createModelProvider({
            config,
            model: config.writer,
            apiKey: ctx.apiKey,
            meter: ctx.meter,
            context: () => context,
        });
        while (!stopped && !ctx.running.stopping && next < queue.length) {
            const game = queue[next++];
            const { language, plies } = selection.games[game.name];
            context = { game: game.name, language };
            const outcome = await runGame(ctx, config.writer, provider, language, game, plies);
            if (outcome === "stop") stopped = true;
        }
    };
    const workers = Math.min(config.gameRunsInFlight, queue.length);
    await Promise.all(Array.from({ length: workers }, worker));
}
