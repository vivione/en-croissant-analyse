// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LlmError, type LlmProvider } from "@/review/coach/llm";
import type { ReviewResult } from "@/review/types";
import { type CoachStops, runGame } from "./coachStage";
import { CostMeter } from "./cost";
import { analysedGame } from "./fixtures";
import { paths, readJsonLines, readRunFile } from "./layout";
import { buildSummaryDossier, renderSummaryDossier } from "@/review/dossier";
import { computeStats } from "@/review/stats";
import type { CoachEntry } from "@/review/types";
import { doneEntry, engineResult } from "./fixtures";
import { aggregateRow, modelTotals, summaryMarkdown } from "./metrics";
import { createReplayProvider, type ReplayAnswers, readReplayAnswers } from "./replay";
import { newRunning } from "./running";

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compare-replay-"));
    // No request may leave the machine.
    vi.stubGlobal("fetch", () => {
        throw new Error("a replay model must not make a network request");
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
});

function jsonl(name: string, lines: unknown[]): string {
    const path = join(dir, name);
    writeFileSync(
        path,
        lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"),
    );
    return path;
}

function request(id: string, user: string): unknown {
    return {
        id,
        messages: [
            { role: "system", content: "system" },
            { role: "user", content: user },
        ],
    };
}

const MOVE = { system: "s", effort: "low", maxOutputTokens: 100 } as const;

async function ask(provider: LlmProvider, user: string): Promise<string> {
    return (await provider.startConversation(MOVE).send({ user })).text;
}

// ---------------------------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------------------------

function sampleAnswers(): ReplayAnswers {
    return readReplayAnswers({
        requests: jsonl("requests.jsonl", [
            request("r1", "request one"),
            request("r2", "request two"),
            { id: "no-messages" },
            "not json",
            request("r3", "request three"),
        ]),
        answers: jsonl("answers.jsonl", [
            { id: "r1", answer: "first answer", valid: true },
            { id: "r2", answer: "old answer" },
            { id: "r2", answer: "new answer" },
            { id: "r3" },
            { answer: "no id" },
            "{ torn",
        ]),
    });
}

test("replay: an exact match returns the stored answer, as the label, with zero usage", async () => {
    const provider = createReplayProvider("tuned", sampleAnswers());
    expect(provider.model).toBe("tuned");
    const turn = await provider.startConversation(MOVE).send({ user: "request one" });
    expect(turn).toEqual({
        text: "first answer",
        toolCalls: [],
        stop: "end",
        usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: 0,
        },
        model: "tuned",
    });
});

test("replay: the second turn of a conversation gets the same answer", async () => {
    const conversation = createReplayProvider("tuned", sampleAnswers()).startConversation(MOVE);
    expect((await conversation.send({ user: "request one" })).text).toBe("first answer");
    expect((await conversation.send({ user: "Answer with JSON only." })).text).toBe("first answer");
});

test("replay: the last answer of an id wins; lines without id or answer are skipped", async () => {
    const answers = sampleAnswers();
    expect([...answers.answerById.keys()].sort()).toEqual(["r1", "r2"]);
    expect([...answers.idsByRequest.values()]).toEqual([["r1"], ["r2"], ["r3"]]);
    expect(await ask(createReplayProvider("tuned", answers), "request two")).toBe("new answer");
});

test("replay: a request without stored answer fails, not fatal and not retryable, saying why", async () => {
    const provider = createReplayProvider("tuned", sampleAnswers());
    const unknown = await ask(provider, "request one, other dossier").catch((error) => error);
    expect(unknown).toBeInstanceOf(LlmError);
    expect(unknown.fatal).toBe(false);
    expect(unknown.kind).toBe("unknown");
    expect(unknown.message).toMatch(/dossier version, language or reader/);
    const unanswered = await ask(provider, "request three").catch((error) => error);
    expect(unanswered).toBeInstanceOf(LlmError);
    expect(unanswered.fatal).toBe(false);
    expect(unanswered.message).toMatch(/id "r3".*answers\.jsonl has no answer/);
});

test("replay: the missing-answer message names the games and engine settings too", async () => {
    const provider = createReplayProvider("tuned", sampleAnswers());
    const error = await ask(provider, "request one at another depth").catch((e) => e);
    expect(error.message).toMatch(/other games or other engine settings \(depth, threads, hash/);
});

test("replay: an answer marked unfinished is returned as cut off at the length limit", async () => {
    const answers = readReplayAnswers({
        requests: jsonl("requests.jsonl", [request("a", "text a"), request("b", "text b")]),
        answers: jsonl("answers.jsonl", [
            { id: "a", answer: "The knight jumps to the centre, which", finished: false },
            { id: "b", answer: "done", finished: true },
        ]),
    });
    const provider = createReplayProvider("tuned", answers);
    const cut = await provider.startConversation(MOVE).send({ user: "text a" });
    expect(cut.stop).toBe("max_tokens");
    const whole = await provider.startConversation(MOVE).send({ user: "text b" });
    expect(whole.stop).toBe("end");
});

test("replay: a request text under two ids finds the answer stored under either", async () => {
    const answers = readReplayAnswers({
        requests: jsonl("requests.jsonl", [
            request("gameA:1", "same text"),
            request("gameB:1", "same text"),
            request("gameC:1", "other text"),
            request("gameD:1", "other text"),
        ]),
        answers: jsonl("answers.jsonl", [
            { id: "gameB:1", answer: "ANSWER" },
            { id: "gameD:1", answer: "D" },
            { id: "gameC:1", answer: "C, the last line" },
        ]),
    });
    const provider = createReplayProvider("tuned", answers);
    expect(await ask(provider, "same text")).toBe("ANSWER");
    expect(await ask(provider, "other text")).toBe("C, the last line");
});

test("replay: a byte order mark and CRLF line ends do not lose a line", async () => {
    const requests = join(dir, "bom.jsonl");
    writeFileSync(
        requests,
        `\uFEFF${JSON.stringify(request("x", "text x"))}\r\n${JSON.stringify(request("y", "text y"))}\r\n`,
    );
    const answers = join(dir, "bom-answers.jsonl");
    writeFileSync(answers, `\uFEFF${JSON.stringify({ id: "x", answer: "X" })}\r\n`);
    const read = readReplayAnswers({ requests, answers });
    expect([...read.idsByRequest.values()]).toEqual([["x"], ["y"]]);
    expect(await ask(createReplayProvider("tuned", read), "text x")).toBe("X");
});

/** A game summary request whose key moments carry the headlines of `headlines` (by ply). */
function summaryRequest(headlines: Record<number, string>, language = "English"): string {
    const engine = engineResult(["best", "mistake", "best", "blunder", "best", "best"]);
    const coach: (CoachEntry | null)[] = [...engine.coach];
    for (const [ply, text] of Object.entries(headlines))
        coach[Number(ply)] = doneEntry(Number(ply), text);
    return renderSummaryDossier(
        buildSummaryDossier({
            game: engine.game,
            positions: engine.positions,
            moves: engine.moves,
            coach,
            stats: computeStats(engine.game, engine.positions, engine.moves),
            language,
            perspective: "both",
            opening: null,
        }),
    );
}

test("replay: a game summary request matches whatever the headlines of its key moments", async () => {
    const teacher = summaryRequest({ 2: "teacher two", 4: "teacher four" });
    const tuned = summaryRequest({ 2: "tuned two", 4: "tuned four" });
    // Without a comment the key moment names the engine's preference instead.
    const failed = summaryRequest({ 2: "tuned two" });
    expect(teacher).toContain("teacher two headline");
    expect(tuned).not.toBe(teacher);
    const answers = readReplayAnswers({
        requests: jsonl("requests.jsonl", [request("g:summary", teacher)]),
        answers: jsonl("answers.jsonl", [{ id: "g:summary", answer: "SUMMARY" }]),
    });
    const provider = createReplayProvider("tuned", answers);
    expect(await ask(provider, tuned)).toBe("SUMMARY");
    expect(await ask(provider, failed)).toBe("SUMMARY");
    // Anything else must still match: here the language.
    const french = await ask(provider, summaryRequest({ 2: "tuned two" }, "French")).catch(
        (e) => e,
    );
    expect(french).toBeInstanceOf(LlmError);
    expect(french.message).toMatch(
        /game summary request.*notes of the key moments are not compared/,
    );
});

// ---------------------------------------------------------------------------------------------
// The coach stage with a replay model
// ---------------------------------------------------------------------------------------------

const GOOD = {
    headline: "A calm developing move.",
    explanation: "It keeps the balance and prepares to castle.",
    concepts: ["development"],
};

function goodAnswer(): string {
    // a3 is legal but not among the engine's candidates: the app drops it.
    return JSON.stringify({ ...GOOD, alternatives: [{ move: "a3", idea: "A slow idea." }] });
}

/** A live in-memory provider that records every request text and answers well. */
function recordingProvider(texts: string[]): LlmProvider {
    return {
        id: "fake",
        model: "fake",
        startConversation: (options) => ({
            send: async (input) => {
                if ("user" in input) texts.push(input.user);
                const summary = options.output?.name === "game_summary";
                return {
                    text: summary
                        ? JSON.stringify({ summary: "A quiet game.", takeaways: ["Develop."] })
                        : JSON.stringify({ ...GOOD, alternatives: [] }),
                    toolCalls: [],
                    stop: "end",
                    usage: {
                        inputTokens: 1,
                        outputTokens: 1,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                        requests: 1,
                    },
                    model: "fake",
                };
            },
        }),
    };
}

/** Counts the conversations a provider is asked to start. */
function counted(provider: LlmProvider): { provider: LlmProvider; asked: () => number } {
    let asked = 0;
    return {
        provider: {
            ...provider,
            startConversation: (options) => {
                asked++;
                return provider.startConversation(options);
            },
        },
        asked: () => asked,
    };
}

test("coach stage: a replay model goes through the app's reading and checking of answers", async () => {
    const analysed = await analysedGame();
    const stops: CoachStops = { budget: false, fatal: {} };
    // One request at a time, so that the failures come in a row and stop the session once.
    const ctx = {
        config: { out: dir, depth: 16, perspective: "both" as const, requestsInFlight: 1 },
        meter: new CostMeter(null),
        running: newRunning(),
        stops,
    };

    // A live run records the requests, as the dataset file of a comparison holds them.
    const texts: string[] = [];
    const live = { label: "live", model: "fake" };
    await runGame(ctx, live, recordingProvider(texts), "English", analysed, null);
    const records = readJsonLines(paths.dataset(dir, "live", "English")) as {
        id: string;
        messages: { role: string; content: string }[];
    }[];
    expect(records.length).toBe(9); // 8 comments and the summary
    const key = analysed.engine.game.key;
    const byId = new Map(records.map((record) => [record.id, record]));

    // Ply 3 is unreadable, ply 4 has no request line (another dossier), ply 5 no answer.
    const answers: Record<string, string> = {
        [`${key}:1`]: goodAnswer(),
        [`${key}:2`]: `\`\`\`json\n${goodAnswer()}\n\`\`\``,
        [`${key}:3`]: '{"headline": "Cut',
        [`${key}:6`]: goodAnswer(),
        [`${key}:7`]: goodAnswer(),
        [`${key}:8`]: goodAnswer(),
        [`${key}:summary`]: JSON.stringify({ summary: "A quiet game.", takeaways: ["Develop."] }),
    };
    const requestsFile = jsonl(
        "requests.jsonl",
        records.filter((record) => record.id !== `${key}:4`),
    );
    const answersFile = jsonl(
        "answers.jsonl",
        Object.entries(answers).map(([id, answer]) => ({ id, answer })),
    );
    const replay = {
        label: "tuned",
        replay: { requests: requestsFile, answers: answersFile },
    };
    const first = counted(createReplayProvider("tuned", readReplayAnswers(replay.replay)));
    // The budget is spent: it does not stop a replay model.
    ctx.meter = new CostMeter(0, 1);
    const outcome = await runGame(ctx, replay, first.provider, "English", analysed, null);
    expect(outcome).toBe("continue");
    expect(stops).toEqual({ budget: false, fatal: {} });

    const file = readRunFile(paths.run(dir, "tuned", "English", analysed.name), analysed.engine);
    expect(file.state).toBe("ok");
    const result = (file as { result: ReviewResult }).result;
    const status = (ply: number) => result.coach[ply]?.status;
    // The alternative that is not a candidate is gone, as in the app; the fence is read.
    const kept = { ...GOOD, alternatives: [] };
    expect(result.coach[1]?.comment).toEqual(kept);
    expect(result.coach[2]?.comment).toEqual(kept);
    expect(result.coach[1]?.model).toBe("tuned");
    expect(result.coach[3]?.error?.kind).toBe("invalid_response");
    expect(result.coach[4]?.error?.message).toMatch(/dossier version, language or reader/);
    expect(result.coach[5]?.error?.message).toMatch(/has no answer for that id/);
    // Three failures in a row stopped the session once; the comments after them were still asked.
    expect([6, 7, 8].map(status)).toEqual(["done", "done", "done"]);
    expect(result.summary?.status).toBe("done");
    // Each comment was asked once; the unreadable one got its answer twice in one conversation.
    expect(first.asked()).toBe(9);

    // The dataset holds the stored answers, as written.
    const replayed = readJsonLines(paths.dataset(dir, "tuned", "English")) as typeof records;
    expect(replayed.find((record) => record.id === `${key}:2`)?.messages[2].content).toBe(
        answers[`${key}:2`],
    );
    expect(replayed.find((record) => record.id === `${key}:1`)?.messages[1].content).toBe(
        byId.get(`${key}:1`)?.messages[1].content,
    );
    // No telemetry file: no request was sent.
    expect(readJsonLines(paths.requests(dir, "tuned"))).toEqual([]);

    // A complete run is skipped on the next run: nothing is asked again.
    const complete = jsonl(
        "answers-all.jsonl",
        records.map((record) => ({ id: record.id, answer: record.messages[2].content })),
    );
    const files = { requests: jsonl("requests-all.jsonl", records), answers: complete };
    const all = { label: "all", replay: files };
    const once = counted(createReplayProvider("all", readReplayAnswers(files)));
    await runGame(ctx, all, once.provider, "English", analysed, null);
    expect(once.asked()).toBe(9);
    const again = counted(createReplayProvider("all", readReplayAnswers(files)));
    await runGame(ctx, all, again.provider, "English", analysed, null);
    expect(again.asked()).toBe(0);
    // Same answers, same comments as the live model.
    const liveRun = readRunFile(paths.run(dir, "live", "English", analysed.name), analysed.engine);
    const allRun = readRunFile(paths.run(dir, "all", "English", analysed.name), analysed.engine);
    const comments = (run: typeof liveRun) =>
        (run as { result: ReviewResult }).result.coach.map((entry) => entry?.comment ?? null);
    expect(comments(allRun)).toEqual(comments(liveRun));
});

// ---------------------------------------------------------------------------------------------
// The summary
// ---------------------------------------------------------------------------------------------

test("summary: a replay model has no requests, latency or cost, and says so", async () => {
    const analysed = await analysedGame();
    const row = aggregateRow({
        label: "tuned",
        model: "/data/answers-tuned.jsonl",
        replay: true,
        language: "English",
        runs: [{ game: analysed.name, engine: analysed.engine, run: null }],
        requests: [],
        capabilities: null,
    });
    const text = summaryMarkdown({
        budget: null,
        spent: 0,
        stoppedForBudget: false,
        stoppedModels: {},
        rows: [row],
        totals: modelTotals([row], new Map()),
    });
    expect(text).toContain("Answers read from `/data/answers-tuned.jsonl`.");
    expect(text).toContain("- Response time: none, answers read from a file");
    expect(text).toContain("- Cost: none, answers read from a file");
    expect(text).toContain("no correction turn");
    expect(text).toContain("| n/a | n/a | answers read from a file | answers read from a file |");
    expect(text).not.toMatch(/unknown|0 requests/);
});
