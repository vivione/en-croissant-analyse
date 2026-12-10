// @vitest-environment node
import { expect, test } from "vitest";
import { doneEntry, doneSummary, engineResult, failedEntry, withCoach } from "./fixtures";
import { aggregateRow, modelTotals, percentile, summaryMarkdown } from "./metrics";
import { isComplete } from "./results";
import type { RequestRecord } from "./telemetry";

const engine = engineResult([
    "book",
    "best",
    "mistake",
    "forced",
    "blunder",
    "good",
    "best",
    "inaccuracy",
]);

function request(overrides: Partial<RequestRecord>): RequestRecord {
    return {
        time: "2026-01-01T00:00:00.000Z",
        game: "g1",
        language: "English",
        status: 200,
        ms: 100,
        provider: "Backend",
        model: "m",
        promptTokens: 10,
        completionTokens: 5,
        reasoningTokens: 0,
        cost: 0.01,
        finishReason: "stop",
        ...overrides,
    };
}

const partial = withCoach(
    engine,
    [
        doneEntry(1, "one", { outputTokens: 40 }),
        doneEntry(2, "two", { outputTokens: 60 }),
        doneEntry(3, "three", { requests: 2, outputTokens: 80, unverified: ["Qh7", "Rb8"] }),
        failedEntry(5, "rate_limit"),
        failedEntry(6, "invalid_response"),
    ],
    doneSummary("sum", 2),
);

const requests = [
    request({ ms: 100 }),
    request({ ms: 300, provider: "Other" }),
    request({ ms: 200, finishReason: "length", reasoningTokens: 5 }),
    request({ ms: 400, cost: null }),
    request({ status: 500, ms: 5, provider: null, cost: null }),
    request({ status: null, ms: 1, provider: null, cost: null }),
];

const row = aggregateRow({
    label: "model-a",
    model: "vendor/model-a",
    language: "English",
    runs: [
        { game: "g1", engine, run: partial },
        { game: "g2", engine, run: null },
    ],
    requests,
    capabilities: { format: "json_object", tools: false, tokenParam: "max_tokens" },
});

test("comments are counted per state over every planned game run", () => {
    expect(row.runsPlanned).toBe(2);
    expect(row.runsFinished).toBe(0);
    // Seven commented plies per game (the forced ply 4 gets no comment).
    expect(row.commentsPlanned).toBe(14);
    expect(row.commentsDone).toBe(3);
    expect(row.commentsFailed).toEqual({ rate_limit: 1, invalid_response: 1 });
    expect(row.commentsMissing).toBe(2 + 7);
    expect(row.summariesPlanned).toBe(2);
    expect(row.summariesDone).toBe(1);
});

test("unverified moves, extra turns and answer length come from the entries", () => {
    expect(row.withUnverified).toBe(1);
    expect(row.unverifiedMoves).toBe(2);
    // One correction turn on ply 3, one on the summary.
    expect(row.extraTurns).toBe(2);
    expect(row.meanOutputTokens).toBe(60);
});

test("request figures come from the telemetry", () => {
    expect(row.requests).toBe(6);
    expect(row.cappedRequests).toBe(1);
    expect(row.reasoningTokens).toBe(5);
    expect(row.latencyMedianMs).toBe(200);
    expect(row.latencyP90Ms).toBe(400);
    expect(row.httpErrors).toEqual({ "500": 1, network: 1 });
    expect(row.cost).toBeCloseTo(0.03);
    expect(row.unpricedRequests).toBe(1);
    expect(row.costPerRun).toBe(null);
    expect(row.providers).toEqual({ Backend: 3, Other: 1 });
    expect(row.format).toBe("json_object");
});

test("a finished run counts, and only the cost of finished runs is shared out over them", () => {
    const plies = [1, 2, 3, 5, 6, 7, 8];
    const complete = withCoach(
        engine,
        plies.map((p) => doneEntry(p, `c${p}`)),
        doneSummary("s"),
    );
    expect(isComplete(complete)).toBe(true);
    expect(isComplete(partial)).toBe(false);
    const done = aggregateRow({
        label: "b",
        model: "b",
        language: "French",
        runs: [
            { game: "g1", engine, run: complete },
            { game: "g2", engine, run: complete },
            { game: "g3", engine, run: partial },
        ],
        requests: [
            request({ cost: 0.5 }),
            request({ cost: 0.25 }),
            request({ game: "g2", cost: 0.15 }),
            // A run that did not finish, and a game no longer in the config.
            request({ game: "g3", cost: 0.4 }),
            request({ game: "old", cost: 0.1 }),
        ],
        capabilities: null,
    });
    expect(done.runsFinished).toBe(2);
    expect(done.cost).toBeCloseTo(1.4);
    expect(done.costPerRun).toBeCloseTo(0.45);
    expect(done.costUnfinished).toBeCloseTo(0.5);
    expect(done.format).toBe(null);
});

test("percentile uses the nearest rank", () => {
    expect(percentile([], 0.5)).toBe(null);
    expect(percentile([5], 0.9)).toBe(5);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
});

test("model totals add up the languages", () => {
    const french = { ...row, language: "French" };
    const totals = modelTotals([row, french], new Map([["model-a", requests]]));
    expect(totals).toHaveLength(1);
    expect(totals[0]).toMatchObject({
        label: "model-a",
        runsPlanned: 4,
        commentsDone: 6,
        commentsFailed: 4,
        commentsMissing: 18,
        withUnverified: 2,
        extraTurns: 4,
        reasoningTokens: 10,
        latencyMedianMs: 200,
    });
});

test("the Markdown says whether the budget stopped the run and flags thinking tokens", () => {
    const totals = modelTotals([row], new Map([["model-a", requests]]));
    const stopped = summaryMarkdown({
        budget: 1,
        spent: 1.2,
        stoppedForBudget: true,
        stoppedModels: { "model-a": { kind: "permission", message: "HTTP 402 | no credit" } },
        rows: [row],
        totals,
    });
    expect(stopped).toContain("The cap was reached");
    expect(stopped).toContain("$1.20");
    expect(stopped).toContain("WARNING");
    expect(stopped).toContain("| model-a | 0/2 |");
    expect(stopped).toContain("model-a stopped early: the server refused the request; the account");
    expect(stopped).toContain("HTTP 402 \\| no credit");
    const free = summaryMarkdown({
        budget: null,
        spent: 0,
        stoppedForBudget: false,
        stoppedModels: {},
        rows: [],
        totals: [],
    });
    expect(free).toContain("no spending cap");
    expect(free).toContain("The cap did not stop the run");
});

test("with a ply list, the planned comments are the listed plies and no summary is planned", () => {
    // Ply 7 is done but not on the list; the summary left by an older full run is not counted.
    const chosenRun = withCoach(
        engine,
        [doneEntry(2, "two"), failedEntry(5, "rate_limit"), doneEntry(7, "seven")],
        doneSummary("old"),
    );
    const listed = aggregateRow({
        label: "c",
        model: "c",
        language: "English",
        runs: [
            { game: "g1", engine, run: chosenRun, chosen: [2, 5, 8] },
            { game: "g2", engine, run: null, chosen: [3] },
            { game: "g3", engine, run: null },
        ],
        requests: [],
        capabilities: null,
    });
    expect(listed.runsPlanned).toBe(3);
    expect(listed.runsFinished).toBe(0);
    // 3 + 1 listed plies, then the 7 commented plies of the unlisted g3.
    expect(listed.commentsPlanned).toBe(3 + 1 + 7);
    expect(listed.commentsDone).toBe(1);
    expect(listed.commentsFailed).toEqual({ rate_limit: 1 });
    expect(listed.commentsMissing).toBe(1 + 1 + 7);
    expect(listed.summariesPlanned).toBe(1);
    expect(listed.summariesDone).toBe(0);
    // Ply 7 and the old summary are kept off the list; the unlisted g3 never counts there.
    expect(listed.keptOffList).toBe(2);

    const finished = withCoach(engine, [doneEntry(2, "two"), doneEntry(5, "five")], null);
    const done = aggregateRow({
        label: "c",
        model: "c",
        language: "English",
        runs: [{ game: "g1", engine, run: finished, chosen: [2, 5] }],
        requests: [],
        capabilities: null,
    });
    expect(done.runsFinished).toBe(1);
    expect(done.commentsPlanned).toBe(2);
    expect(done.commentsDone).toBe(2);
    expect(done.commentsMissing).toBe(0);
    expect(done.summariesPlanned).toBe(0);
    expect(done.keptOffList).toBe(0);
});

test("the Markdown says when only chosen moves were commented, and only then", () => {
    const doc = {
        budget: null,
        spent: 0,
        stoppedForBudget: false,
        stoppedModels: {},
        rows: [row],
        totals: modelTotals([row], new Map([["model-a", requests]])),
    };
    expect(summaryMarkdown(doc)).not.toContain("chosen moves");
    const listedDoc = { ...doc, chosenPlies: { games: 2, of: 3 } };
    const text = summaryMarkdown(listedDoc);
    expect(text).toContain("Only chosen moves were commented in 2 of 3 games");
    expect(text).toContain("no game summary is planned or counted");
    expect(text).not.toContain("earlier runs with another ply list");
    expect(text).not.toContain("Comments and summaries kept outside");
});

test("the Markdown says when listed games keep paid work from an earlier run without the list", () => {
    const kept = { ...row, keptOffList: 3 };
    const text = summaryMarkdown({
        budget: null,
        spent: 0,
        stoppedForBudget: false,
        stoppedModels: {},
        rows: [kept],
        totals: modelTotals([kept], new Map([["model-a", requests]])),
        chosenPlies: { games: 1, of: 2 },
    });
    expect(text).toContain(
        "keep comments or summaries outside the chosen moves (3 in all), from earlier runs with another ply list or none",
    );
    expect(text).toContain("what they cost is still in it");
    expect(text).toContain(
        "- Comments and summaries kept outside the chosen moves, from earlier runs with another ply list or none: 3.",
    );
});
