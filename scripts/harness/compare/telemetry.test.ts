// @vitest-environment node
import { expect, test } from "vitest";
import {
    errorSnippet,
    instrumentedFetch,
    mergeChatBody,
    type RequestRecord,
    responseFacts,
} from "./telemetry";

const CHAT = "https://example.test/v1/chat/completions";

test("extra fields are added to a chat body", () => {
    const body = JSON.stringify({ model: "m", messages: [] });
    const merged = JSON.parse(
        mergeChatBody(body, { reasoning: { enabled: false }, provider: { only: ["p"] } }),
    );
    expect(merged).toEqual({
        model: "m",
        messages: [],
        reasoning: { enabled: false },
        provider: { only: ["p"] },
    });
});

test("fields already in the body are never overwritten", () => {
    const body = JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 10,
    });
    const merged = JSON.parse(
        mergeChatBody(body, { model: "other", messages: [], max_tokens: 99, seed: 1 }),
    );
    expect(merged.model).toBe("m");
    expect(merged.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(merged.max_tokens).toBe(10);
    expect(merged.seed).toBe(1);
});

test("a body that is not a JSON object is left alone", () => {
    expect(mergeChatBody("not json", { a: 1 })).toBe("not json");
    expect(mergeChatBody("[1,2]", { a: 1 })).toBe("[1,2]");
    expect(mergeChatBody('{"a":1}', undefined)).toBe('{"a":1}');
});

interface Seen {
    url: string;
    body: unknown;
}

function fakeServer(seen: Seen[], reply: () => Response): typeof fetch {
    return async (input, init) => {
        if (input instanceof Request) seen.push({ url: input.url, body: await input.text() });
        else seen.push({ url: String(input), body: init?.body });
        return reply();
    };
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function setup(reply: () => Response, prices = {}) {
    const seen: Seen[] = [];
    const records: RequestRecord[] = [];
    let clock = 0;
    const wrapped = instrumentedFetch({
        base: fakeServer(seen, reply),
        extraBody: { reasoning: { enabled: false } },
        prices,
        context: () => ({ game: "g1", language: "French" }),
        onRecord: (record) => records.push(record),
        secrets: ["sk-secret-value"],
        now: () => (clock += 25),
    });
    return { seen, records, wrapped };
}

test("chat requests are merged, timed and recorded with the server's facts", async () => {
    const { seen, records, wrapped } = setup(() =>
        json(200, {
            model: "vendor/m",
            provider: "Backend",
            choices: [{ finish_reason: "length", message: { content: "{}" } }],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 40,
                cost: 0.0012,
                completion_tokens_details: { reasoning_tokens: 7 },
            },
        }),
    );
    const response = await wrapped(CHAT, {
        method: "POST",
        headers: { authorization: "Bearer sk-secret-value" },
        body: JSON.stringify({ model: "m", messages: [] }),
    });
    // The caller still gets the whole body.
    expect((await response.json()).model).toBe("vendor/m");
    expect(JSON.parse(seen[0].body as string).reasoning).toEqual({ enabled: false });
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record).toMatchObject({
        game: "g1",
        language: "French",
        status: 200,
        ms: 25,
        provider: "Backend",
        model: "vendor/m",
        promptTokens: 100,
        completionTokens: 40,
        reasoningTokens: 7,
        cost: 0.0012,
        finishReason: "length",
    });
    expect(record.error).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain("sk-secret-value");
});

test("other requests pass through untouched and are not recorded", async () => {
    const { seen, records, wrapped } = setup(() => json(200, { data: [] }));
    await wrapped("https://example.test/v1/models", { method: "GET" });
    await wrapped(CHAT, { method: "GET" });
    expect(seen.map((s) => s.body)).toEqual([undefined, undefined]);
    expect(records).toHaveLength(0);
});

test("a non-JSON chat body is sent as it is", async () => {
    const { seen, wrapped } = setup(() => json(200, {}));
    await wrapped(CHAT, { method: "POST", body: "plain text" });
    expect(seen[0].body).toBe("plain text");
});

test("extra fields also reach the server when the body is inside a Request object", async () => {
    const { seen, records, wrapped } = setup(() => json(200, {}));
    await wrapped(
        new Request(CHAT, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) }),
    );
    expect(JSON.parse(seen[0].body as string)).toEqual({
        model: "m",
        messages: [],
        reasoning: { enabled: false },
    });
    expect(records).toHaveLength(1);
});

test("a chat body that is not text is refused rather than sent without the extra fields", async () => {
    const { seen, records, wrapped } = setup(() => json(200, {}));
    await expect(
        wrapped(CHAT, { method: "POST", body: new TextEncoder().encode("{}") }),
    ).rejects.toThrow(/extraBody/);
    expect(seen).toHaveLength(0);
    expect(records).toHaveLength(0);
});

test("failures keep the status and the start of the message, without secrets", async () => {
    const long = `bad key sk-secret-value ${"x".repeat(400)}`;
    const { records, wrapped } = setup(() => json(401, { error: { message: long } }));
    const response = await wrapped(CHAT, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(records[0].status).toBe(401);
    expect(records[0].error).toMatch(/^bad key \*\*\* x+$/);
    expect(records[0].error?.length).toBe(200);
});

test("a network failure is recorded with no status and rethrown", async () => {
    const records: RequestRecord[] = [];
    const wrapped = instrumentedFetch({
        base: async () => {
            throw new TypeError("fetch failed");
        },
        prices: {},
        context: () => ({ game: "g", language: "English" }),
        onRecord: (record) => records.push(record),
        secrets: [],
    });
    await expect(wrapped(CHAT, { method: "POST", body: "{}" })).rejects.toThrow("fetch failed");
    expect(records[0]).toMatchObject({ status: null, error: "TypeError: fetch failed" });
});

test("cost falls back to the config's prices when the server reports none", async () => {
    const { records, wrapped } = setup(
        () => json(200, { usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } }),
        { inputPrice: 0.2, outputPrice: 0.4 },
    );
    await wrapped(CHAT, { method: "POST", body: "{}" });
    expect(records[0].cost).toBeCloseTo(0.4);
});

test("response facts tolerate odd bodies", () => {
    expect(responseFacts(null, "")).toMatchObject({ provider: null, error: null });
    expect(responseFacts(null, "upstream timeout").error).toBe("upstream timeout");
    expect(responseFacts({ message: "top-level" }, "").error).toBe("top-level");
    expect(responseFacts({ usage: { prompt_tokens: "3" } }, "").promptTokens).toBe(null);
});

test("error snippets collapse whitespace", () => {
    expect(errorSnippet("a\n\n  b", [])).toBe("a b");
});
