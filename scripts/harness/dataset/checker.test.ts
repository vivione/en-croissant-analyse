// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CostMeter } from "../compare/cost";
import {
    Checker,
    checkerRubric,
    checkerUser,
    parseVerdict,
    rejectsStructuredOutput,
    renderComment,
} from "./checker";
import { datasetPaths } from "./layout";

const COMMENT = {
    headline: "A blunder",
    explanation: "It drops the knight.",
    alternatives: [
        { move: "Nf3", idea: "develops" },
        { move: "d4", idea: "takes the centre" },
    ],
    concepts: ["hanging piece", "development"],
};

test("the comment is rendered one field per line", () => {
    expect(renderComment(COMMENT)).toBe(
        [
            "Headline: A blunder",
            "Explanation: It drops the knight.",
            "Instead: Nf3 - develops",
            "Instead: d4 - takes the centre",
            "Concepts: hanging piece, development",
        ].join("\n"),
    );
    expect(renderComment({ ...COMMENT, alternatives: [], concepts: [] })).toBe(
        "Headline: A blunder\nExplanation: It drops the knight.",
    );
});

test("the user message quotes the request, then the comment", () => {
    expect(checkerUser("DOSSIER", COMMENT)).toBe(
        `THE REQUEST THE WRITER RECEIVED\n\nDOSSIER\n\nTHE WRITER'S COMMENT\n\n${renderComment(COMMENT)}`,
    );
});

test("the rubric names the language", () => {
    expect(checkerRubric("French")).toContain("explain the move in French using only those facts");
    expect(checkerRubric("French")).not.toContain("${language}");
});

test("answers are parsed: plain, fenced, after some text", () => {
    const claims = [{ quote: "drops the knight", why: "the knight is defended" }];
    const json = JSON.stringify({ wrong_claims: claims });
    expect(parseVerdict(json)).toEqual(claims);
    expect(parseVerdict(`\`\`\`json\n${json}\n\`\`\``)).toEqual(claims);
    expect(parseVerdict(`Here is my verdict:\n${json}`)).toEqual(claims);
    expect(parseVerdict('{"wrong_claims": []}')).toEqual([]);
});

test("answers of the wrong shape are refused", () => {
    expect(parseVerdict("no JSON here")).toBe(null);
    expect(parseVerdict("{ not json }")).toBe(null);
    expect(parseVerdict('{"claims": []}')).toBe(null);
    expect(parseVerdict('{"wrong_claims": "none"}')).toBe(null);
    expect(parseVerdict('{"wrong_claims": [{"quote": "x"}]}')).toBe(null);
    expect(parseVerdict('{"wrong_claims": [{"quote": 1, "why": "y"}]}')).toBe(null);
});

test("a 400 that names the answer format is a format refusal", () => {
    expect(rejectsStructuredOutput(400, "response_format json_schema is not supported")).toBe(true);
    expect(rejectsStructuredOutput(400, "This model does not support Structured Output")).toBe(
        true,
    );
    expect(rejectsStructuredOutput(400, "max_tokens is too large")).toBe(false);
    expect(rejectsStructuredOutput(500, "response_format")).toBe(false);
});

let out = "";

beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "dataset-checker-"));
});

afterEach(() => {
    rmSync(out, { recursive: true, force: true });
});

function reply(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function answer(content: string, finish = "stop"): Response {
    return reply(200, {
        model: "judge-1",
        choices: [{ message: { role: "assistant", content }, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.01 },
    });
}

const REQUEST = { game: "g", language: "English", request: "DOSSIER", comment: COMMENT };

function checker(fetch: typeof globalThis.fetch, meter = new CostMeter(null), timeoutMs?: number) {
    return new Checker({
        config: {
            label: "judge",
            model: "vendor/judge",
            maxOutputTokens: 4000,
            extraBody: { reasoning: { enabled: false } },
        },
        baseURL: "https://example.test/v1/",
        apiKey: "secret-key-123",
        out,
        meter,
        fetch,
        sleep: async () => undefined,
        timeoutMs,
    });
}

test("the request carries the schema, the cap, the extra fields and the key", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const meter = new CostMeter(null);
    const judge = checker(async (input, init) => {
        seen.push({ url: String(input), init });
        return answer('{"wrong_claims": []}');
    }, meter);
    expect(await judge.check(REQUEST)).toEqual({ kind: "verdict", wrongClaims: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://example.test/v1/chat/completions");
    const body = JSON.parse(String(seen[0].init?.body));
    expect(body.model).toBe("vendor/judge");
    expect(body.max_tokens).toBe(4000);
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.name).toBe("verdict");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.messages[0]).toEqual({ role: "system", content: checkerRubric("English") });
    expect(body.messages[1]).toEqual({ role: "user", content: checkerUser("DOSSIER", COMMENT) });
    const headers = new Headers(seen[0].init?.headers);
    expect(headers.get("authorization")).toBe("Bearer secret-key-123");
    expect(meter.total).toBeCloseTo(0.01);
    const telemetry = readFileSync(datasetPaths.checkRequests(out, "judge"), "utf8");
    expect(JSON.parse(telemetry.trim())).toMatchObject({ game: "g", status: 200, cost: 0.01 });
    expect(telemetry).not.toContain("secret-key-123");
});

test("a refused answer format is dropped for the rest of the run", async () => {
    const formats: unknown[] = [];
    const judge = checker(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        formats.push(body.response_format ?? null);
        if (body.response_format !== undefined) {
            return reply(400, { error: { message: "response_format is not supported" } });
        }
        return answer('Verdict: {"wrong_claims": []}');
    });
    expect(await judge.check(REQUEST)).toEqual({ kind: "verdict", wrongClaims: [] });
    expect(await judge.check(REQUEST)).toEqual({ kind: "verdict", wrongClaims: [] });
    expect(formats.map((format) => format !== null)).toEqual([true, false, false]);
    expect(judge.structured).toBe(false);
    expect(judge.stopped).toBe(null);
});

test("a refusal that names the format late in a long message is still a format refusal", async () => {
    const formats: boolean[] = [];
    const judge = checker(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        formats.push(body.response_format !== undefined);
        if (body.response_format !== undefined) {
            const message = `${"Invalid request: the parameters were checked. ".repeat(5)}Unsupported field: response_format`;
            return reply(400, { error: { message } });
        }
        return answer('{"wrong_claims": []}');
    });
    expect(await judge.check(REQUEST)).toEqual({ kind: "verdict", wrongClaims: [] });
    expect(formats).toEqual([true, false]);
    expect(judge.stopped).toBe(null);
});

test("no retry and no re-send starts once the budget is reached", async () => {
    let calls = 0;
    const meter = new CostMeter(0.01);
    const judge = checker(async () => {
        calls++;
        return reply(503, { error: { message: "busy" }, usage: { cost: 5 } });
    }, meter);
    expect(await judge.check(REQUEST)).toEqual({ kind: "budget" });
    expect(calls).toBe(1);
    expect(meter.reached).toBe(true);

    let sends = 0;
    const formatMeter = new CostMeter(0.01);
    const refusing = checker(async () => {
        sends++;
        return reply(400, {
            error: { message: "response_format is not supported" },
            usage: { cost: 5 },
        });
    }, formatMeter);
    expect(await refusing.check(REQUEST)).toEqual({ kind: "budget" });
    expect(sends).toBe(1);
});

test("a request that gets no answer times out and is retried", async () => {
    let calls = 0;
    const judge = checker(
        (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
                calls++;
                init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            }),
        new CostMeter(null),
        20,
    );
    const outcome = await judge.check(REQUEST);
    expect(calls).toBe(3);
    expect(outcome).toEqual({
        kind: "failed",
        reason: "3 attempts failed, the last: no answer within 0.02 s",
    });
});
