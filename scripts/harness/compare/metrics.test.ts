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
