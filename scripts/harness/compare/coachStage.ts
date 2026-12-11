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
import {
    type CompareConfig,
    type CompareModel,
    ConfigError,
    chosenPlies,
    isReplay,
    type ModelConfig,
    type ReplayModelConfig,
} from "./config";
import type { CostMeter } from "./cost";
import type { AnalysedGame } from "./engineStage";
import { paths, readJsonLines, readRunFile } from "./layout";
import { answeredRequests, createReplayProvider, readReplayAnswers } from "./replay";
import { chosenPlyProblem, commentPlies, expectsSummary, fatalHalt, isComplete } from "./results";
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

/** What one game run reads of a config (the comparison's, or the dataset's writer). */
export type GameRunConfig = Pick<
    CompareConfig,
    "out" | "depth" | "perspective" | "requestsInFlight"
>;

/** What one game run needs, whoever schedules it. */
export interface GameRunContext {
    config: GameRunConfig;
    meter: CostMeter;
    running: Running;
    stops: CoachStops;
}

export interface CoachStageContext extends GameRunContext {
    config: CompareConfig;
    games: AnalysedGame[];
    apiKey: string;
}

/**
 * The session's options for one game run. `withSummary` false for a game with a ply list: the
 * session then never asks for the game summary, whatever the summary entry holds.
 */
export function coachOptions(
    config: GameRunConfig,
    language: string,
    withSummary = true,
): ReviewOptions {
    const base = defaultReviewOptions();
    return {
        ...base,
        limit: { type: "depth", value: config.depth },
        perspective: config.perspective,
        language,
        coach: {
            ...base.coach,
            enabled: true,
            concurrency: config.requestsInFlight,
            tools: false,
            summary: base.coach.summary && withSummary,
        },
    };
}

/**
 * Throws when a chosen ply gets no comment in its game (beyond the last move, forced). Called
 * before the first coach request of any model, so that a wrong list costs nothing.
 */
export function checkChosenPlies(config: CompareConfig, games: AnalysedGame[]): void {
    for (const analysed of games) {
        for (const ply of chosenPlies(config, analysed.name) ?? []) {
            const problem = chosenPlyProblem(analysed.engine, ply);
            if (problem !== null) {
                throw new ConfigError(
                    `plies: ply ${ply} of ${analysed.name} cannot be commented: ${problem}. No coach request was sent.`,
                );
            }
        }
    }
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

/** Done and failed comments of the run, or of the chosen plies only. */
function countComments(
    result: ReviewResult,
    chosen: readonly number[] | null,
): { done: number; failed: number } {
    let done = 0;
    let failed = 0;
    const entries = chosen === null ? result.coach : chosen.map((p) => result.coach[p]);
    for (const entry of entries) {
        if (entry?.status === "done") done++;
        else if (entry?.status === "error") failed++;
    }
    return { done, failed };
}

/**
 * The rounds of a replay model. Its answers are read from a file, so asking again gives the same
 * failure: each comment is asked once per game run, and a failed one is not asked again in the
 * next round. Rounds go on while comments are left, because the session stops after three
 * failures in a row and skips the rest; those are asked in the next round.
 */
async function replayRounds(
    session: ReviewSession,
    chosen: number[] | null,
    running: Running,
): Promise<void> {
    const wanted = chosen ?? commentPlies(session.snapshot());
    const tried = new Set<number>();
    let summaryTried = false;
    let ask = wanted.filter((ply) => session.snapshot().coach[ply]?.status !== "done");
    for (;;) {
        await session.retryCoach(ask);
        if (running.stopping) return;
        const snapshot = session.snapshot();
        for (const ply of ask) if (snapshot.coach[ply]?.status === "error") tried.add(ply);
        if (snapshot.summary?.status === "error") summaryTried = true;
        const next = wanted.filter(
            (ply) => snapshot.coach[ply]?.status !== "done" && !tried.has(ply),
        );
        const summaryLeft =
            chosen === null &&
            expectsSummary(snapshot) &&
            snapshot.summary?.status !== "done" &&
            !summaryTried;
        // `next` is part of `ask`: the same length means the round settled no comment (with
        // nothing asked, the summary had its one round), and another would do the same.
        if ((next.length === 0 && !summaryLeft) || next.length === ask.length) return;
        ask = next;
    }
}

function chosenText(chosen: readonly number[]): string {
    return `${chosen.length} chosen move${chosen.length === 1 ? "" : "s"}`;
}

/**
 * Runs the coach rounds of one game run; "stop" when the model must not start another. `chosen`
 * is the game's ply list, or null to comment the whole game and ask for its summary.
 */
export async function runGame(
    ctx: GameRunContext,
    model: CompareModel,
    provider: LlmProvider,
    language: string,
    analysed: AnalysedGame,
    chosen: number[] | null,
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
    if (existing !== null && isComplete(existing, chosen)) {
        const scope = chosen === null ? "" : ` (${chosenText(chosen)})`;
        console.log(`coach: ${name}: already complete${scope}`);
        return "continue";
    }
    // A replay model costs nothing: the budget never stops it.
    const replay = isReplay(model);
    if (meter.reached && !replay) {
        ctx.stops.budget = true;
        console.log(`coach: ${model.label}: budget reached, no new game run is started`);
        return "stop";
    }

    const transcripts: CoachTranscript[] = [];
    // A game with a ply list gets no game summary: a summary of a handful of comments says little
    // and costs a request. The session's own `coach.summary` option turns it off, so no
    // placeholder "done" entry has to be handed in and kept off the disk: the summary entry stays
    // what it was (null for a new run, since the engine result has none). A comment found in an older result file that is not on the list
    // is kept; retryCoach(chosen) asks only for the listed plies that are not done.
    const session = ReviewSession.restore(
        existing ?? analysed.engine,
        { engine: noProbeEngine, book: null, llm: provider },
        coachOptions(config, language, chosen === null),
        { onTranscript: (transcript) => transcripts.push(transcript) },
    );
    running.sessions.add(session);
    try {
        if (replay) await replayRounds(session, chosen, running);
        for (let round = 1; !replay && round <= MAX_ROUNDS; round++) {
            await session.retryCoach(chosen ?? undefined);
            const snapshot = session.snapshot();
            if (running.stopping || isComplete(snapshot, chosen) || meter.reached) break;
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
    const { done, failed } = countComments(result, chosen);
    const comments =
        chosen === null
            ? `${done} comments done, ${failed} failed`
            : `${done} of ${chosenText(chosen)} commented, ${failed} failed`;
    const spent = replay ? "answers read from a file" : `$${meter.total.toFixed(4)} spent so far`;
    console.log(`coach: ${name}: ${comments}; ${spent}`);
    const fatal = fatalHalt(result);
    if (fatal !== null) {
        ctx.stops.fatal[model.label] = fatal;
        console.log(
            `coach: ${model.label}: stopped, the server refused the requests (${fatal.kind}); no new game run is started for this model`,
        );
        return "stop";
    }
    if (!replay && !isComplete(result, chosen) && meter.reached) {
        ctx.stops.budget = true;
        console.log(
            `coach: ${model.label}: budget reached during ${name}, no new game run is started`,
        );
        return "stop";
    }
    return "continue";
}

export interface ModelProviderOptions {
    config: Pick<CompareConfig, "out" | "maxOutputTokens" | "temperature"> & { baseURL: string };
    model: ModelConfig;
    apiKey: string;
    meter: CostMeter;
    /** The game run the next request belongs to. */
    context: () => RequestContext;
}

/**
 * The model's provider: every chat request gets the model's `extraBody`, one line in its
 * `requests.jsonl` and its cost on the meter. One provider serves one game run at a time, since
 * the request context is read from the caller.
 */
export function createModelProvider(options: ModelProviderOptions): LlmProvider {
    const { config, model, apiKey, meter } = options;
    const requestsPath = paths.requests(config.out, model.label);
    mkdirSync(dirname(requestsPath), { recursive: true });
    return createLlmProvider(
        {
            provider: "openai-compatible",
            apiKey,
            baseURL: config.baseURL,
            model: model.model,
            maxOutputTokens: config.maxOutputTokens,
            temperature: config.temperature ?? undefined,
        },
        {
            fetch: instrumentedFetch({
                extraBody: model.extraBody,
                prices: { inputPrice: model.inputPrice, outputPrice: model.outputPrice },
                context: options.context,
                secrets: [apiKey],
                onRecord: (record) => {
                    appendFileSync(requestsPath, `${JSON.stringify(record)}\n`);
                    meter.add(record.cost);
                },
            }),
        },
    );
}

/** The provider of a replay model: its stored answers, and no network. */
function replayProvider(model: ReplayModelConfig): LlmProvider {
    const answers = readReplayAnswers(model.replay);
    console.log(
        `coach: ${model.label}: answers read from files; ${answeredRequests(answers)} of ${answers.idsByRequest.size} requests have a stored answer`,
    );
    return createReplayProvider(model.label, answers);
}

/** Every game run of one model, one after the other, with one provider instance. */
async function runModel(ctx: CoachStageContext, model: CompareModel): Promise<void> {
    const { config } = ctx;
    let context: RequestContext = { game: "", language: "" };
    let provider: LlmProvider;
    if (isReplay(model)) {
        provider = replayProvider(model);
    } else {
        // The config check makes baseURL required as soon as one model is asked through it.
        if (config.baseURL === undefined) throw new ConfigError("baseURL: Required");
        provider = createModelProvider({
            config: { ...config, baseURL: config.baseURL },
            model,
            apiKey: ctx.apiKey,
            meter: ctx.meter,
            context: () => context,
        });
    }
    for (const language of config.languages) {
        for (const analysed of ctx.games) {
            if (ctx.running.stopping) return;
            context = { game: analysed.name, language };
            const chosen = chosenPlies(config, analysed.name);
            if ((await runGame(ctx, model, provider, language, analysed, chosen)) === "stop") {
                return;
            }
        }
    }
}

/** The models run at the same time; inside one model the game runs go one after the other. */
export async function runCoachStage(ctx: CoachStageContext): Promise<void> {
    checkChosenPlies(ctx.config, ctx.games);
    await Promise.all(ctx.config.models.map((model) => runModel(ctx, model)));
}
