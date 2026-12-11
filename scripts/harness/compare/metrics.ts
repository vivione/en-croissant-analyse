import type { OpenAICapabilities } from "@/review/coach/providers";
import type { CoachFailure, ReviewResult } from "@/review/types";
import { commentPlies, expectsSummary, isComplete } from "./results";
import type { RequestRecord } from "./telemetry";

/** One planned game run: the shared engine result and the run's result file, if any. */
export interface PlannedRun {
    game: string;
    engine: ReviewResult;
    run: ReviewResult | null;
    /** The game's ply list from the config: only those comments, and no summary, are planned. */
    chosen?: readonly number[] | null;
}

export interface RowInput {
    label: string;
    /** The model id, or for a replay model the answers file. */
    model: string;
    /** The answers are read from a file: no request, latency or cost. */
    replay?: boolean;
    language: string;
    runs: PlannedRun[];
    /** The model's requests in this language. */
    requests: RequestRecord[];
    capabilities: OpenAICapabilities | null;
}

export interface Row {
    label: string;
    model: string;
    /** The answers are read from a file: no request, latency or cost. */
    replay: boolean;
    language: string;
    runsPlanned: number;
    runsFinished: number;
    commentsPlanned: number;
    commentsDone: number;
    /** Failed comments by error kind. */
    commentsFailed: Record<string, number>;
    commentsMissing: number;
    summariesPlanned: number;
    summariesDone: number;
    /**
     * In games with a ply list: comments outside the list and summaries that a result file keeps
     * from earlier runs with another list or none. They are not counted above, but their requests
     * are in the cost.
     */
    keptOffList: number;
    /** Comments and summaries whose text names at least one move nothing backs. */
    withUnverified: number;
    unverifiedMoves: number;
    /** Requests beyond the first one for a comment or summary (correction turns, tools off). */
    extraTurns: number;
    /** Requests the server ended because the answer reached the output cap. */
    cappedRequests: number;
    meanOutputTokens: number | null;
    reasoningTokens: number;
    requests: number;
    latencyMedianMs: number | null;
    latencyP90Ms: number | null;
    /** Failed HTTP requests by status ("network" when no response came back). */
    httpErrors: Record<string, number>;
    /** Response format the server ended up accepting, when known. */
    format: string | null;
    cost: number;
    /** Requests whose cost is unknown (no usage.cost and no prices). */
    unpricedRequests: number;
    /** What the finished game runs cost (every request of their games), over their number. */
    costPerRun: number | null;
    /** Cost of the requests of game runs that are not finished. */
    costUnfinished: number;
    /** Backends that served the requests, with counts. */
    providers: Record<string, number>;
}

function bump(counts: Record<string, number>, key: string, by = 1): void {
    counts[key] = (counts[key] ?? 0) + by;
}

/** Nearest-rank percentile of an unsorted list; null when it is empty. */
export function percentile(values: number[], fraction: number): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil(fraction * sorted.length));
    return sorted[Math.min(sorted.length, rank) - 1];
}

/** Whether a comment or summary entry was asked for (and so may have cost something). */
function isBilled(entry: { status: string } | null | undefined): boolean {
    return entry?.status === "done" || entry?.status === "error";
}

export function aggregateRow(input: RowInput): Row {
    const row: Row = {
        label: input.label,
        model: input.model,
        replay: input.replay ?? false,
        language: input.language,
        runsPlanned: input.runs.length,
        runsFinished: 0,
        commentsPlanned: 0,
        commentsDone: 0,
        commentsFailed: {},
        commentsMissing: 0,
        summariesPlanned: 0,
        summariesDone: 0,
        keptOffList: 0,
        withUnverified: 0,
        unverifiedMoves: 0,
        extraTurns: 0,
        cappedRequests: 0,
        meanOutputTokens: null,
        reasoningTokens: 0,
        requests: input.requests.length,
        latencyMedianMs: null,
        latencyP90Ms: null,
        httpErrors: {},
        format: input.capabilities?.format ?? null,
        cost: 0,
        unpricedRequests: 0,
        costPerRun: null,
        costUnfinished: 0,
        providers: {},
    };
    const finishedGames = new Set<string>();
    let outputTokens = 0;
    let finishedCost = 0;
    let answered = 0;
    for (const { game, engine, run, chosen = null } of input.runs) {
        const plies = chosen ?? commentPlies(engine);
        // A summary is never asked for a game with a ply list; one left in an older result file
        // (from a run without the list) is not counted either.
        const withSummary = chosen === null && expectsSummary(engine);
        row.commentsPlanned += plies.length;
        if (withSummary) row.summariesPlanned++;
        if (run === null) {
            row.commentsMissing += plies.length;
            continue;
        }
        if (chosen !== null) {
            const listed = new Set(chosen);
            run.coach.forEach((entry, ply) => {
                if (!listed.has(ply) && isBilled(entry)) row.keptOffList++;
            });
            if (isBilled(run.summary)) row.keptOffList++;
        }
        if (isComplete(run, chosen)) {
            row.runsFinished++;
            finishedGames.add(game);
        }
        for (const ply of plies) {
            const entry = run.coach[ply];
            if (entry?.status === "done") {
                row.commentsDone++;
            } else if (entry?.status === "error") {
                bump(row.commentsFailed, entry.error?.kind ?? "unknown");
            } else {
                row.commentsMissing++;
            }
            if (entry?.status !== "done") continue;
            if (entry.unverified.length > 0) {
                row.withUnverified++;
                row.unverifiedMoves += entry.unverified.length;
            }
            if (entry.usage !== null) {
                row.extraTurns += Math.max(0, entry.usage.requests - 1);
                outputTokens += entry.usage.outputTokens;
                answered++;
            }
        }
        const summary = withSummary ? run.summary : null;
        if (summary?.status === "done") {
            row.summariesDone++;
            if (summary.unverified.length > 0) {
                row.withUnverified++;
                row.unverifiedMoves += summary.unverified.length;
            }
            if (summary.usage !== null) row.extraTurns += Math.max(0, summary.usage.requests - 1);
        }
    }
    row.meanOutputTokens = answered > 0 ? outputTokens / answered : null;

    const latencies: number[] = [];
    for (const request of input.requests) {
        if (request.status === 200) latencies.push(request.ms);
        else bump(row.httpErrors, request.status === null ? "network" : String(request.status));
        if (request.finishReason === "length") row.cappedRequests++;
        row.reasoningTokens += request.reasoningTokens ?? 0;
        if (request.cost !== null) {
            row.cost += request.cost;
            if (finishedGames.has(request.game)) finishedCost += request.cost;
        } else if (request.status === 200) row.unpricedRequests++;
        if (request.provider !== null) bump(row.providers, request.provider);
    }
    row.latencyMedianMs = percentile(latencies, 0.5);
    row.latencyP90Ms = percentile(latencies, 0.9);
    row.costPerRun = row.runsFinished > 0 ? finishedCost / row.runsFinished : null;
    row.costUnfinished = row.cost - finishedCost;
    return row;
}

/** One line per model across its languages, for the comparison table. */
export interface ModelTotal {
    label: string;
    model: string;
    replay: boolean;
    runsPlanned: number;
    runsFinished: number;
    commentsDone: number;
    commentsFailed: number;
    commentsMissing: number;
    withUnverified: number;
    extraTurns: number;
    reasoningTokens: number;
    latencyMedianMs: number | null;
    cost: number;
    unpricedRequests: number;
}

export function modelTotals(
    rows: Row[],
    requestsByLabel: Map<string, RequestRecord[]>,
): ModelTotal[] {
    const totals = new Map<string, ModelTotal>();
    for (const row of rows) {
        let total = totals.get(row.label);
        if (total === undefined) {
            const latencies = (requestsByLabel.get(row.label) ?? [])
                .filter((request) => request.status === 200)
                .map((request) => request.ms);
            total = {
                label: row.label,
                model: row.model,
                replay: row.replay,
                runsPlanned: 0,
                runsFinished: 0,
                commentsDone: 0,
                commentsFailed: 0,
                commentsMissing: 0,
                withUnverified: 0,
                extraTurns: 0,
                reasoningTokens: 0,
                latencyMedianMs: percentile(latencies, 0.5),
                cost: 0,
                unpricedRequests: 0,
            };
            totals.set(row.label, total);
        }
        total.runsPlanned += row.runsPlanned;
        total.runsFinished += row.runsFinished;
        total.commentsDone += row.commentsDone;
        total.commentsFailed += Object.values(row.commentsFailed).reduce((a, b) => a + b, 0);
        total.commentsMissing += row.commentsMissing;
        total.withUnverified += row.withUnverified;
        total.extraTurns += row.extraTurns;
        total.reasoningTokens += row.reasoningTokens;
        total.cost += row.cost;
        total.unpricedRequests += row.unpricedRequests;
    }
    return [...totals.values()];
}

// ---------------------------------------------------------------------------------------------
// summary.md
// ---------------------------------------------------------------------------------------------

export interface SummaryDoc {
    budget: number | null;
    spent: number;
    stoppedForBudget: boolean;
    /** Models stopped by an error a new round cannot fix, by label. */
    stoppedModels: Record<string, CoachFailure>;
    rows: Row[];
    totals: ModelTotal[];
    /** Set only when the config has a ply list: how many of the games have one. */
    chosenPlies?: { games: number; of: number };
}

function money(value: number): string {
    return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** "unknown" when no request had a price, and a note when only some had one. */
function costText(cost: number, unpriced: number): string {
    if (unpriced === 0) return money(cost);
    if (cost === 0) return "unknown";
    return `at least ${money(cost)}`;
}

function counts(record: Record<string, number>): string {
    const entries = Object.entries(record);
    return entries.length === 0 ? "none" : entries.map(([key, n]) => `${key} ${n}`).join(", ");
}

function ms(value: number | null): string {
    return value === null ? "n/a" : `${(value / 1000).toFixed(1)} s`;
}

function cell(text: string): string {
    return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** What a replay model has in place of requests, latency and cost. */
const FROM_FILE = "answers read from a file";

/** The lines of a replay model about its requests: it made none. */
function replayLines(): string[] {
    return [
        `- Extra requests to correct an answer: none, ${FROM_FILE} (one answer per request, so no correction turn)`,
        `- Answers cut off at the length limit: not counted, ${FROM_FILE} (an answer marked "finished": false is read as cut off)`,
        `- Average answer length: not known, ${FROM_FILE}`,
        `- Thinking tokens: not known, ${FROM_FILE}`,
        `- Response time: none, ${FROM_FILE}`,
        `- Failed requests by HTTP status: none, ${FROM_FILE}`,
        `- Answer format the server accepted: none, ${FROM_FILE}`,
        `- Cost: none, ${FROM_FILE}`,
        `- Served by: ${FROM_FILE}`,
    ];
}

/** The lines of a live model about its requests. */
function requestLines(row: Row): string[] {
    return [
        `- Extra requests to correct an answer: ${row.extraTurns}`,
        `- Answers cut off at the length limit: ${row.cappedRequests}`,
        `- Average answer length: ${row.meanOutputTokens === null ? "n/a" : `${Math.round(row.meanOutputTokens)} tokens`}`,
        `- Thinking tokens: ${row.reasoningTokens}${row.reasoningTokens > 0 ? " (WARNING: the model spent tokens thinking; check that reasoning is turned off if you meant it to be)" : ""}`,
        `- Response time: median ${ms(row.latencyMedianMs)}, 90% of requests within ${ms(row.latencyP90Ms)} (${row.requests} requests)`,
        `- Failed requests by HTTP status: ${counts(row.httpErrors)}`,
        `- Answer format the server accepted: ${row.format ?? "unknown"}`,
        `- Cost: ${costText(row.cost, row.unpricedRequests)} in all, ${row.costPerRun === null || row.unpricedRequests > 0 ? "n/a" : money(row.costPerRun)} per finished game${row.costUnfinished > 0 ? ` (${money(row.costUnfinished)} of the total went to games that are not finished)` : ""}${row.unpricedRequests > 0 ? ` (${row.unpricedRequests} requests had no reported cost and no price in the config)` : ""}`,
        `- Served by: ${counts(row.providers)}`,
    ];
}

function rowSection(row: Row): string[] {
    const failed = Object.values(row.commentsFailed).reduce((a, b) => a + b, 0);
    const lines = [
        `### ${row.label} in ${row.language}`,
        "",
        row.replay ? `Answers read from \`${row.model}\`.` : `Model \`${row.model}\`.`,
        "",
        `- Games finished: ${row.runsFinished} of ${row.runsPlanned}`,
        `- Comments written: ${row.commentsDone} of ${row.commentsPlanned}; failed: ${failed}${failed > 0 ? ` (${counts(row.commentsFailed)})` : ""}; missing: ${row.commentsMissing}`,
        `- Game summaries written: ${row.summariesDone} of ${row.summariesPlanned}`,
        ...(row.keptOffList > 0
            ? [
                  `- Comments and summaries kept outside the chosen moves, from earlier runs with another ply list or none: ${row.keptOffList}. They are not counted above, but what they cost is in the cost below.`,
              ]
            : []),
        `- Comments that name a move nothing backs: ${row.withUnverified} (${row.unverifiedMoves} such moves in all)`,
        ...(row.replay ? replayLines() : requestLines(row)),
        "",
    ];
    return lines;
}

/** Plain words for the errors that stop a model (see `fatalHalt`). */
const STOP_REASONS: Record<string, string> = {
    auth: "the server refused the key",
    permission: "the server refused the request; the account may have no credit left",
    not_found: "the server does not know the model id",
    bad_request: "the server rejected the requests as malformed",
};

export function summaryMarkdown(doc: SummaryDoc): string {
    const out: string[] = ["# Model comparison", ""];
    const cap = doc.budget === null ? "no spending cap" : `a cap of ${money(doc.budget)}`;
    out.push(
        doc.stoppedForBudget
            ? `Spent ${money(doc.spent)} with ${cap}. The cap was reached, so some game runs were cut short or not started. Raise \`budget\` and run again to finish them.`
            : `Spent ${money(doc.spent)} with ${cap}. The cap did not stop the run.`,
    );
    if (doc.chosenPlies !== undefined && doc.chosenPlies.games > 0) {
        const { games, of } = doc.chosenPlies;
        out.push("");
        out.push(
            `Only chosen moves were commented in ${games} of ${of} games (the \`plies\` field of the config). For those games the comments planned are the chosen moves, and no game summary is planned or counted.`,
        );
        const kept = doc.rows.reduce((sum, row) => sum + row.keptOffList, 0);
        if (kept > 0) {
            out.push("");
            out.push(
                `The result files of those games also keep comments or summaries outside the chosen moves (${kept} in all), from earlier runs with another ply list or none. They are not counted, but the cost counts every request made for a game, so what they cost is still in it, and in the cost per finished game.`,
            );
        }
    }
    for (const [label, failure] of Object.entries(doc.stoppedModels)) {
        out.push("");
        out.push(
            `${label} stopped early: ${STOP_REASONS[failure.kind] ?? "the server refused its requests"} (${failure.kind}: ${cell(failure.message)}). Its remaining games were not started.`,
        );
    }
    out.push("");
    out.push("## Side by side");
    out.push("");
    out.push(
        "| Model | Games finished | Comments written | Failed | Missing | Naming a move nothing backs | Extra requests | Thinking tokens | Median response time | Cost |",
    );
    out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const total of doc.totals) {
        const [extra, thinking, time, cost] = total.replay
            ? ["n/a", "n/a", FROM_FILE, FROM_FILE]
            : [
                  String(total.extraTurns),
                  String(total.reasoningTokens),
                  ms(total.latencyMedianMs),
                  costText(total.cost, total.unpricedRequests),
              ];
        out.push(
            `| ${cell(total.label)} | ${total.runsFinished}/${total.runsPlanned} | ${total.commentsDone} | ${total.commentsFailed} | ${total.commentsMissing} | ${total.withUnverified} | ${extra} | ${thinking} | ${time} | ${cost} |`,
        );
    }
    out.push("");
    out.push("## Each model in each language");
    out.push("");
    for (const row of doc.rows) out.push(...rowSection(row));
    return `${out.join("\n").trimEnd()}\n`;
}
