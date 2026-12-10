// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CostMeter } from "../compare/cost";
import {
    type CheckStageOptions,
    type CheckStops,
    PROGRESS_EVERY,
    runCheckStage,
} from "./checkStage";
import { canonicalAnswer, type WrittenComment } from "./comments";
import { answerHash, datasetPaths, readVerdicts, type Verdict } from "./layout";

let out = "";

beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "dataset-check-"));
});

afterEach(() => {
    rmSync(out, { recursive: true, force: true });
});

function written(ply: number, options: { unverified?: string[] } = {}): WrittenComment {
    const comment = {
        headline: `comment ${ply}`,
        explanation: "explanation",
        alternatives: [],
        concepts: [],
    };
    const target = canonicalAnswer(comment);
    return {
        state: "written",
        id: `key:${ply}`,
        game: "g",
        ply,
        language: "English",
        heldOut: false,
        record: {
            id: `key:${ply}`,
            tier: "brief",
            classification: "mistake",
            model: "writer-1",
            dossierVersion: 2,
            unverified: options.unverified ?? [],
            messages: [
                { role: "system", content: "SYSTEM" },
                { role: "user", content: `DOSSIER OF PLY ${ply}` },
                { role: "assistant", content: `{"headline":"comment ${ply}"}` },
            ],
        },
        comment,
        target,
        tidied: true,
        unverified: options.unverified ?? [],
        answerHash: answerHash(target),
    };
}

interface Call {
    model: string;
    ply: number;
}

type Behaviour = (call: Call, attempt: number) => Response | Promise<Response>;

function ok(claims: { quote: string; why: string }[] = [], cost = 0.01): Response {
    return new Response(
        JSON.stringify({
            choices: [
                {
                    message: { content: JSON.stringify({ wrong_claims: claims }) },
                    finish_reason: "stop",
                },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, cost },
        }),
        { status: 200 },
    );
}

function status(code: number): Response {
    return new Response(JSON.stringify({ error: { message: `failure ${code}` } }), {
        status: code,
    });
}

/** A fake server: `behaviour` answers each call; `calls` records who was asked about what. */
function server(behaviour: Behaviour) {
    const calls: Call[] = [];
    const attempts = new Map<string, number>();
    const fetch: typeof globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        const ply = Number(/DOSSIER OF PLY (\d+)/.exec(body.messages[1].content)?.[1]);
        const call = { model: body.model as string, ply };
        calls.push(call);
        const key = `${call.model}:${ply}`;
        const attempt = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, attempt);
        return behaviour(call, attempt);
    };
    return { calls, fetch };
}

const CHECKERS = [
    { label: "cheap", model: "cheap-judge", maxOutputTokens: 4000 },
    { label: "strong", model: "strong-judge", maxOutputTokens: 4000 },
];

function options(
    fetch: typeof globalThis.fetch,
    comments: WrittenComment[],
    extra: Partial<CheckStageOptions> = {},
): CheckStageOptions & { stops: CheckStops; pauses: number[]; lines: string[] } {
    const pauses: number[] = [];
    const lines: string[] = [];
    return {
        out,
        baseURL: "https://example.test/v1",
        apiKey: "k-123456",
        checkers: CHECKERS,
        checksInFlight: 2,
        comments,
        meter: new CostMeter(null),
        stops: { budget: false, checkers: {} },
        fetch,
        sleep: async (ms) => {
            pauses.push(ms);
        },
        now: () => new Date("2026-01-01T00:00:00Z"),
        log: (line) => {
            lines.push(line);
        },
        pauses,
        lines,
        ...extra,
    };
}

test("checkers run in order and a flagged comment never reaches the next one", async () => {
    const { calls, fetch } = server((call) =>
        call.model === "cheap-judge" && call.ply === 2
            ? ok([{ quote: "comment 2", why: "wrong" }])
            : ok(),
    );
    await runCheckStage(options(fetch, [written(1), written(2), written(3)]));
    const cheap = calls.filter((call) => call.model === "cheap-judge").map((call) => call.ply);
    const strong = calls.filter((call) => call.model === "strong-judge").map((call) => call.ply);
    expect(cheap.sort()).toEqual([1, 2, 3]);
    expect(strong.sort()).toEqual([1, 3]);
    // For each comment the cheap checker answered before the strong one was asked.
    for (const ply of [1, 3]) {
        const first = calls.findIndex((call) => call.ply === ply && call.model === "cheap-judge");
        const second = calls.findIndex((call) => call.ply === ply && call.model === "strong-judge");
        expect(first).toBeLessThan(second);
    }
    const verdicts = readVerdicts(out, "cheap");
    expect(verdicts.get("key:2")).toEqual({
        id: "key:2",
        game: "g",
        ply: 2,
        language: "English",
        answerHash: written(2).answerHash,
        wrongClaims: [{ quote: "comment 2", why: "wrong" }],
        time: "2026-01-01T00:00:00.000Z",
    });
    expect(readVerdicts(out, "strong").has("key:2")).toBe(false);
});

test("a comment that names a move nothing backs is never sent", async () => {
    const { calls, fetch } = server(() => ok());
    await runCheckStage(options(fetch, [written(1, { unverified: ["Qh7"] }), written(2)]));
    expect(calls.map((call) => call.ply)).toEqual([2, 2]);
});

function storeVerdict(label: string, verdict: Verdict): void {
    mkdirSync(datasetPaths.checker(out, label), { recursive: true });
    appendFileSync(datasetPaths.verdicts(out, label), `${JSON.stringify(verdict)}\n`);
}

test("a stored verdict for the same answer is reused; one for another answer is not", async () => {
    const stored = (ply: number, hash: string): Verdict => ({
        id: `key:${ply}`,
        game: "g",
        ply,
        language: "English",
        answerHash: hash,
        wrongClaims: [],
        time: "2025-01-01T00:00:00Z",
    });
    storeVerdict("cheap", stored(1, written(1).answerHash));
    storeVerdict("cheap", stored(2, "0000000000000000"));
    const { calls, fetch } = server(() => ok());
    const counts = await runCheckStage(options(fetch, [written(1), written(2)]));
    const cheap = calls.filter((call) => call.model === "cheap-judge").map((call) => call.ply);
    expect(cheap).toEqual([2]);
    // The stored pass of ply 1 lets it go on to the strong checker.
    expect(
        calls
            .filter((call) => call.model === "strong-judge")
            .map((c) => c.ply)
            .sort(),
    ).toEqual([1, 2]);
    expect(counts).toEqual({ asked: 3, answered: 3 });
    // The last line for an id wins.
    expect(readVerdicts(out, "cheap").get("key:2")?.answerHash).toBe(written(2).answerHash);
    // A second run asks nothing.
    const again = server(() => ok());
    expect(await runCheckStage(options(again.fetch, [written(1), written(2)]))).toEqual({
        asked: 0,
        answered: 0,
    });
    expect(again.calls).toEqual([]);
});

test("retries: a server error, a cut answer and an answer that is not the JSON", async () => {
    const { calls, fetch } = server((call, attempt) => {
        if (call.model === "strong-judge") return ok();
        if (attempt === 1) return status(503);
        if (attempt === 2) {
            return new Response(
                JSON.stringify({
                    choices: [{ message: { content: '{"wrong_cl' }, finish_reason: "length" }],
                }),
                { status: 200 },
            );
        }
        return ok();
    });
    const run = options(fetch, [written(1)]);
    await runCheckStage(run);
    expect(calls.filter((call) => call.model === "cheap-judge")).toHaveLength(3);
    expect(run.pauses).toEqual([2000, 8000]);
    expect(readVerdicts(out, "cheap").has("key:1")).toBe(true);

    const prose = server((call, attempt) =>
        attempt < 3 && call.model === "cheap-judge"
            ? new Response(
                  JSON.stringify({
                      choices: [{ message: { content: "Looks fine." }, finish_reason: "stop" }],
                  }),
              )
            : ok(),
    );
    await runCheckStage(options(prose.fetch, [written(5)]));
    expect(prose.calls.filter((call) => call.model === "cheap-judge")).toHaveLength(3);
    expect(readVerdicts(out, "cheap").has("key:5")).toBe(true);
});

test("after three failed attempts the comment is left without a verdict", async () => {
    const { calls, fetch } = server((call) => (call.model === "cheap-judge" ? status(429) : ok()));
    const run = options(fetch, [written(1)]);
    const counts = await runCheckStage(run);
    expect(calls).toHaveLength(3);
    expect(counts).toEqual({ asked: 1, answered: 0 });
    expect(readVerdicts(out, "cheap").size).toBe(0);
    expect(run.stops.checkers).toEqual({});
    // A network error counts the same way.
    const network = await runCheckStage(
        options(async () => Promise.reject(new TypeError("fetch failed")), [written(2)]),
    );
    expect(network).toEqual({ asked: 1, answered: 0 });
});

test("a refused key stops that checker for the run, and the reason is kept", async () => {
    const { calls, fetch } = server((call) => (call.model === "cheap-judge" ? status(401) : ok()));
    const run = options(fetch, [written(1), written(2), written(3), written(4)], {
        checksInFlight: 1,
    });
    await runCheckStage(run);
    expect(calls).toEqual([{ model: "cheap-judge", ply: 1 }]);
    expect(run.stops.checkers.cheap).toMatch(/HTTP 401: failure 401/);
    expect(run.stops.checkers.cheap).not.toContain("k-123456");
    expect(run.stops.checkers.strong).toBe(undefined);
});

test("the budget stops new checks", async () => {
    const { calls, fetch } = server(() => ok([], 0.01));
    const run = options(fetch, [written(1), written(2), written(3)], {
        checksInFlight: 1,
        meter: new CostMeter(0.03, 0.005),
    });
    await runCheckStage(run);
    // 0.005 + 3 * 0.01 reaches 0.03 after the third request.
    expect(calls).toHaveLength(3);
    expect(run.stops.budget).toBe(true);
});

test("no more than checksInFlight comments are checked at the same time", async () => {
    let inFlight = 0;
    let most = 0;
    const { fetch } = server(async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return ok();
    });
    const comments = Array.from({ length: 10 }, (_, i) => written(i + 1));
    await runCheckStage(options(fetch, comments, { checksInFlight: 3 }));
    expect(most).toBe(3);
});

test("a retry the budget does not allow leaves the comment unchecked and says why", async () => {
    const { calls, fetch } = server(
        () =>
            new Response(JSON.stringify({ error: { message: "busy" }, usage: { cost: 1 } }), {
                status: 503,
            }),
    );
    const run = options(fetch, [written(1), written(2)], {
        checksInFlight: 1,
        meter: new CostMeter(0.5),
    });
    expect(await runCheckStage(run)).toEqual({ asked: 1, answered: 0 });
    expect(calls).toHaveLength(1);
    expect(run.stops.budget).toBe(true);
    expect(readVerdicts(out, "cheap").size).toBe(0);
});

test("a progress line every hundred comments checked, and one for the rest", async () => {
    expect(PROGRESS_EVERY).toBe(100);
    const { fetch } = server((call) =>
        (call.model === "cheap-judge" && call.ply % 10 === 0) ||
        (call.model === "strong-judge" && call.ply % 25 === 0)
            ? ok([{ quote: "q", why: "w" }])
            : ok(),
    );
    const comments = Array.from({ length: 250 }, (_, i) => written(i + 1));
    // One at a time, so that the figures of each line are fixed.
    const run = options(fetch, comments, { checksInFlight: 1 });
    await runCheckStage(run);
    // Cheap flags 10, 20, ...; strong sees the rest and flags 25, 75, 125, ...
    expect(run.lines).toEqual([
        "check: 100 of 250 comments done; flagged in this run: cheap 10, strong 2; $1.9000 spent so far",
        "check: 200 of 250 comments done; flagged in this run: cheap 20, strong 4; $3.8000 spent so far",
        "check: 250 of 250 comments done; flagged in this run: cheap 25, strong 5; $4.7500 spent so far",
    ]);

    // A second run reuses every stored verdict: nothing is flagged or spent in this run.
    const again = options(server(() => ok()).fetch, comments, { checksInFlight: 3 });
    await runCheckStage(again);
    expect(again.lines).toEqual(
        [100, 200, 250].map(
            (done) =>
                `check: ${done} of 250 comments done; flagged in this run: cheap 0, strong 0; $0.0000 spent so far`,
        ),
    );
});

test("no progress line when there is nothing to check, none extra on a full batch", async () => {
    const empty = options(server(() => ok()).fetch, []);
    await runCheckStage(empty);
    expect(empty.lines).toEqual([]);
    const full = options(
        server(() => ok()).fetch,
        Array.from({ length: 100 }, (_, i) => written(i + 1)),
        { checkers: [CHECKERS[0]] },
    );
    await runCheckStage(full);
    expect(full.lines).toEqual([
        "check: 100 of 100 comments done; flagged in this run: cheap 0; $1.0000 spent so far",
    ]);
});

test("comments left without a verdict after a budget stop are not counted as done", async () => {
    // A budget stop after 5 checks: the rest of the queue drains at once and is not done.
    const comments = Array.from({ length: 250 }, (_, i) => written(i + 1));
    const budget = options(server(() => ok()).fetch, comments, {
        checkers: [CHECKERS[0]],
        checksInFlight: 1,
        meter: new CostMeter(0.05),
    });
    expect(await runCheckStage(budget)).toEqual({ asked: 5, answered: 5 });
    expect(budget.stops.budget).toBe(true);
    expect(budget.lines).toEqual([
        "check: 5 of 250 comments done; 245 not checked in this run; flagged in this run: cheap 0; $0.0500 spent so far",
    ]);
});

test("a checker stopped by a fatal error leaves every comment not done", async () => {
    const comments = Array.from({ length: 250 }, (_, i) => written(i + 1));
    const fatal = options(server(() => status(401)).fetch, comments, {
        checkers: [CHECKERS[0]],
        checksInFlight: 4,
    });
    expect(await runCheckStage(fatal)).toEqual({ asked: 4, answered: 0 });
    expect(fatal.lines).toEqual([
        "check: cheap: stopped (HTTP 401: failure 401); no further request goes to it in this run",
        "check: 0 of 250 comments done; 250 not checked in this run; flagged in this run: cheap 0; $0.0000 spent so far",
    ]);
});

test("an interrupt leaves the rest of the queue not done, and a full batch still gets its line", async () => {
    const running = { stopping: false };
    let answers = 0;
    const { fetch } = server(() => {
        answers++;
        if (answers === 100) running.stopping = true;
        return ok();
    });
    const comments = Array.from({ length: 150 }, (_, i) => written(i + 1));
    const run = options(fetch, comments, {
        checkers: [CHECKERS[0]],
        checksInFlight: 1,
        running,
    });
    await runCheckStage(run);
    expect(run.lines).toEqual([
        "check: 100 of 150 comments done; flagged in this run: cheap 0; $1.0000 spent so far",
        "check: 100 of 150 comments done; 50 not checked in this run; flagged in this run: cheap 0; $1.0000 spent so far",
    ]);
});
