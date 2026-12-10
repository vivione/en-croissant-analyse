import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { LlmProvider } from "@/review/coach/llm";
import { createLlmProvider, type OpenAICapabilities } from "@/review/coach/providers";
import { defaultReviewOptions } from "@/review/constants";
import { ReviewSession } from "@/review/session";
import type {
    CoachFailure,
    CoachTranscript,
    ReviewEngine,
    ReviewOptions,
    ReviewResult,
} from "@/review/types";
import { datasetRecord, writeFileAtomic } from "../common";
import type { CompareConfig, ModelConfig } from "./config";
import type { CostMeter } from "./cost";
import type { AnalysedGame } from "./engineStage";
import { paths, readJsonLines, readRunFile } from "./layout";
import { fatalHalt, isComplete } from "./results";
import type { Running } from "./running";
import { instrumentedFetch, type RequestContext } from "./telemetry";

/** Calls of retryCoach() per game run, and the pause between them. */
const MAX_ROUNDS = 3;
const ROUND_PAUSE_MS = 5000;

/** Sent when the config names no key variable, or it is empty: a proxy in front adds the key. */
export const PLACEHOLDER_KEY = "proxy-injected";

/** The coach stage never asks the engine anything: probes are off (coach.tools = false). */
export const noProbeEngine: ReviewEngine = {
    analyze: () => Promise.reject(new Error("Engine probes are off in a model comparison.")),
};

/** Why the coach stage stopped before the end, as the summary reports it. */
export interface CoachStops {
    /** The budget was reached: a game run was cut short or not started. */
    budget: boolean;
    /** Models stopped by an error a new round cannot fix (key, credit, model id), by label. */
    fatal: Record<string, CoachFailure>;
}

export interface CoachStageContext {
    config: CompareConfig;
    games: AnalysedGame[];
    meter: CostMeter;
    running: Running;
    apiKey: string;
    stops: CoachStops;
}

export function coachOptions(config: CompareConfig, language: string): ReviewOptions {
    const base = defaultReviewOptions();
    return {
        ...base,
        limit: { type: "depth", value: config.depth },
        perspective: config.perspective,
        language,
        coach: { ...base.coach, enabled: true, concurrency: config.requestsInFlight, tools: false },
    };
}

function capabilitiesOf(provider: LlmProvider): OpenAICapabilities | null {
    if (!("capabilities" in provider)) return null;
    const caps = (provider as { capabilities: unknown }).capabilities;
    return caps !== null && typeof caps === "object" ? { ...(caps as OpenAICapabilities) } : null;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Rewrites the dataset with the new records; a record with the same id replaces the old one.
 * With `fresh`, the game's earlier records are dropped first: the run starts again from the
 * engine result, so they belong to a result that is gone.
 */
function writeDataset(
    path: string,
    result: ReviewResult,
    transcripts: CoachTranscript[],
    fresh: boolean,
): void {
    const records = new Map<string, unknown>();
    const prefix = `${result.game.key}:`;
    for (const value of readJsonLines(path)) {
        const id = (value as { id?: unknown } | null)?.id;
        if (typeof id !== "string" || (fresh && id.startsWith(prefix))) continue;
        records.set(id, value);
    }
    for (const transcript of transcripts) {
        const record = datasetRecord(result, transcript);
        records.set(record.id as string, record);
    }
    const lines = [...records.values()].map((record) => JSON.stringify(record));
    writeFileAtomic(path, lines.length > 0 ? `${lines.join("\n")}\n` : "");
}

function countComments(result: ReviewResult): { done: number; failed: number } {
    let done = 0;
    let failed = 0;
    for (const entry of result.coach) {
        if (entry?.status === "done") done++;
        else if (entry?.status === "error") failed++;
    }
    return { done, failed };
}

/** Runs the coach rounds of one game run; "stop" when the model must not start another. */
async function runGame(
    ctx: CoachStageContext,
    model: ModelConfig,
    provider: LlmProvider,
    language: string,
    analysed: AnalysedGame,
): Promise<"continue" | "stop"> {
    const { config, meter, running } = ctx;
    const name = `${model.label} ${language} ${analysed.name}`;
    const target = paths.run(config.out, model.label, language, analysed.name);
    const file = readRunFile(target, analysed.engine);
    if (file.state === "stale") {
        console.log(
            `coach: ${name}: the result file was made on another engine analysis (depth or perspective changed); starting it again`,
        );
    }
    const existing = file.state === "ok" ? file.result : null;
    if (existing !== null && isComplete(existing)) {
        console.log(`coach: ${name}: already complete`);
        return "continue";
    }
    if (meter.reached) {
        ctx.stops.budget = true;
        console.log(`coach: ${model.label}: budget reached, no new game run is started`);
        return "stop";
    }

    const transcripts: CoachTranscript[] = [];
    const session = ReviewSession.restore(
        existing ?? analysed.engine,
        { engine: noProbeEngine, book: null, llm: provider },
        coachOptions(config, language),
        { onTranscript: (transcript) => transcripts.push(transcript) },
    );
    running.sessions.add(session);
    try {
        for (let round = 1; round <= MAX_ROUNDS; round++) {
            await session.retryCoach();
            const snapshot = session.snapshot();
            if (running.stopping || isComplete(snapshot) || meter.reached) break;
            if (fatalHalt(snapshot) !== null) break;
            if (round < MAX_ROUNDS) await sleep(ROUND_PAUSE_MS);
        }
    } finally {
        running.sessions.delete(session);
    }
    if (running.stopping) return "stop";
    const result = session.snapshot();
    mkdirSync(dirname(target), { recursive: true });
    // The dataset first: if the run stops between the two writes, the result file still says
    // what is missing, and the records written again next time replace these by id.
    writeDataset(
        paths.dataset(config.out, model.label, language),
        result,
        transcripts,
        existing === null,
    );
    writeFileAtomic(target, `${JSON.stringify(result)}\n`);
    const caps = capabilitiesOf(provider);
    if (caps !== null) {
        writeFileAtomic(paths.capabilities(config.out, model.label), `${JSON.stringify(caps)}\n`);
    }
    const { done, failed } = countComments(result);
    console.log(
        `coach: ${name}: ${done} comments done, ${failed} failed; $${meter.total.toFixed(4)} spent so far`,
    );
    const fatal = fatalHalt(result);
    if (fatal !== null) {
        ctx.stops.fatal[model.label] = fatal;
        console.log(
            `coach: ${model.label}: stopped, the server refused the requests (${fatal.kind}); no new game run is started for this model`,
        );
        return "stop";
    }
    if (!isComplete(result) && meter.reached) {
        ctx.stops.budget = true;
        console.log(
            `coach: ${model.label}: budget reached during ${name}, no new game run is started`,
        );
        return "stop";
    }
    return "continue";
}

/** Every game run of one model, one after the other, with one provider instance. */
async function runModel(ctx: CoachStageContext, model: ModelConfig): Promise<void> {
    const { config, meter } = ctx;
    const requestsPath = paths.requests(config.out, model.label);
    mkdirSync(dirname(requestsPath), { recursive: true });
    let context: RequestContext = { game: "", language: "" };
    const provider = createLlmProvider(
        {
            provider: "openai-compatible",
            apiKey: ctx.apiKey,
            baseURL: config.baseURL,
            model: model.model,
            maxOutputTokens: config.maxOutputTokens,
            temperature: config.temperature ?? undefined,
        },
        {
            fetch: instrumentedFetch({
                extraBody: model.extraBody,
                prices: { inputPrice: model.inputPrice, outputPrice: model.outputPrice },
                context: () => context,
                secrets: [ctx.apiKey],
                onRecord: (record) => {
                    appendFileSync(requestsPath, `${JSON.stringify(record)}\n`);
                    meter.add(record.cost);
                },
            }),
        },
    );
    for (const language of config.languages) {
        for (const analysed of ctx.games) {
            if (ctx.running.stopping) return;
            context = { game: analysed.name, language };
            if ((await runGame(ctx, model, provider, language, analysed)) === "stop") return;
        }
    }
}

/** The models run at the same time; inside one model the game runs go one after the other. */
export async function runCoachStage(ctx: CoachStageContext): Promise<void> {
    await Promise.all(ctx.config.models.map((model) => runModel(ctx, model)));
}
