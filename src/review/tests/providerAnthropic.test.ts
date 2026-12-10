import { afterEach, expect, test, vi } from "vitest";
import { LlmError, type LlmConversationOptions } from "../coach/llm";
import { createAnthropicProvider } from "../coach/providers/anthropic";
import { requestTimeout } from "../coach/providers/errors";
import { testProvider } from "../coach/providers/index";

const API_KEY = "sk-ant-test-SECRET-123";

interface Recorded {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
}

type Reply =
    | { status: number; body: unknown }
    | { reject: unknown }
    | ((init: RequestInit | undefined) => Promise<Response>);

function fakeFetch(replies: Reply[]) {
    const requests: Recorded[] = [];
    const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
            headers[key] = value;
        });
        const body =
            typeof init?.body === "string"
                ? (JSON.parse(init.body) as Record<string, unknown>)
                : {};
        requests.push({ url, headers, body });
        const reply = replies.shift();
        if (!reply) throw new Error("no canned reply left");
        if (typeof reply === "function") return reply(init);
        if ("reject" in reply) throw reply.reject;
        return new Response(JSON.stringify(reply.body), {
            status: reply.status,
            headers: { "content-type": "application/json" },
        });
    };
    return { fetch: fn as typeof fetch, requests };
}

function message(overrides: Record<string, unknown> = {}) {
    return {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: '{"ok":"yes"}' }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 30,
        },
        ...overrides,
    };
}

function apiError(status: number, type: string, msg: string, details?: unknown) {
    return {
        status,
        body: { type: "error", error: { type, message: msg, ...(details ? { details } : {}) } },
    };
}

function provider(replies: Reply[], model = "claude-opus-5-5", extra: { timeoutMs?: number } = {}) {
    const fake = fakeFetch(replies);
    const p = createAnthropicProvider({
        apiKey: API_KEY,
        model,
        fetch: fake.fetch,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
        ...extra,
    });
    return { provider: p, requests: fake.requests };
}

const OPTIONS: LlmConversationOptions = {
    system: "You are a chess coach.",
    effort: "medium",
    maxOutputTokens: 4000,
    output: {
        name: "comment",
        schema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
        },
    },
    tools: [
        {
            name: "stockfish_probe",
            description: "Analyse a line.",
            inputSchema: {
                type: "object",
                properties: { moves: { type: "array", items: { type: "string" } } },
                required: ["moves"],
                additionalProperties: false,
            },
        },
    ],
};

async function sendError(p: ReturnType<typeof provider>["provider"]): Promise<LlmError> {
    const error = await p
        .startConversation(OPTIONS)
        .send({ user: "hi" })
        .then(
            () => null,
            (e: unknown) => e,
        );
    expect(error).toBeInstanceOf(LlmError);
    return error as LlmError;
}

test("requestTimeout follows the SDK's estimate with a floor", () => {
    expect(requestTimeout(4_000)).toBe(172_500);
    expect(requestTimeout(12_000)).toBe(397_500);
    expect(requestTimeout(100)).toBe(120_000);
});

test("request body carries model, caching, effort, format, strict tools and fallbacks", async () => {
    const { provider: p, requests } = provider([{ status: 200, body: message() }]);
    const turn = await p.startConversation(OPTIONS).send({ user: "Explain 1. e4" });
    expect(turn.text).toBe('{"ok":"yes"}');
    expect(turn.stop).toBe("end");

    const { body, headers, url } = requests[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.max_tokens).toBe(4000);
    expect(body.system).toEqual([
        { type: "text", text: "You are a chess coach.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.output_config).toEqual({
        effort: "medium",
        format: { type: "json_schema", schema: OPTIONS.output?.schema },
    });
    expect(body.tools).toEqual([
        {
            name: "stockfish_probe",
            description: "Analyse a line.",
            input_schema: OPTIONS.tools?.[0].inputSchema,
            strict: true,
        },
    ]);
    expect(body.messages).toEqual([{ role: "user", content: "Explain 1. e4" }]);
    expect(body.fallbacks).toBe("default");
    expect(headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    // SDK 1.18.0 sends the API key as a bearer token, not in `x-api-key`.
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers).not.toHaveProperty("x-api-key");
    // The per-request timeout (requestTimeout(4000) ms) is announced by the SDK in whole seconds.
    expect(headers["x-stainless-timeout"]).toBe("172");
    for (const key of ["thinking", "temperature", "top_p", "top_k", "tool_choice", "betas"]) {
        expect(body).not.toHaveProperty(key);
    }
});

test("no output schema: output_config has only the effort", async () => {
    const { provider: p, requests } = provider([{ status: 200, body: message() }]);
    await p.startConversation({ ...OPTIONS, output: undefined, tools: undefined }).send({
        user: "x",
    });
    expect(requests[0].body.output_config).toEqual({ effort: "medium" });
    expect(requests[0].body).not.toHaveProperty("tools");
});

test("fallbacks are sent for every model except Claude Haiku 5.5", async () => {
    for (const model of ["claude-sonnet-5-5", "claude-fable-5-2", "my-custom-model"]) {
        const { provider: p, requests } = provider([{ status: 200, body: message() }], model);
        await p.startConversation(OPTIONS).send({ user: "x" });
        expect(requests[0].body.model).toBe(model);
        expect(requests[0].body.fallbacks).toBe("default");
        expect(requests[0].headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    }
    const { provider: haiku, requests } = provider(
        [{ status: 200, body: message() }],
        "claude-haiku-5-5",
    );
    await haiku.startConversation(OPTIONS).send({ user: "x" });
    expect(requests[0].body).not.toHaveProperty("fallbacks");
    expect(requests[0].headers["anthropic-beta"]).toBeUndefined();
    expect(requests[0].body.output_config).toEqual({
        effort: "medium",
        format: { type: "json_schema", schema: OPTIONS.output?.schema },
    });
});

test("tool_use round trip keeps the assistant content unchanged, thinking included", async () => {
    const assistantContent = [
        { type: "thinking", thinking: "", signature: "sig-abc" },
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_1", name: "stockfish_probe", input: { moves: ["e2e4"] } },
    ];
    const { provider: p, requests } = provider([
        { status: 200, body: message({ content: assistantContent, stop_reason: "tool_use" }) },
        { status: 200, body: message() },
    ]);
    const conversation = p.startConversation(OPTIONS);
    const first = await conversation.send({ user: "Explain" });
    expect(first.stop).toBe("tool_use");
    expect(first.text).toBe("Let me check.");
    expect(first.toolCalls).toEqual([
        { id: "toolu_1", name: "stockfish_probe", input: { moves: ["e2e4"] } },
    ]);

    await conversation.send({
        toolResults: [
            { id: "toolu_1", content: "eval +0.3" },
            { id: "toolu_2", content: "illegal move", isError: true },
        ],
    });
    expect(requests[1].body.messages).toEqual([
        { role: "user", content: "Explain" },
        { role: "assistant", content: assistantContent },
        {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "toolu_1",
                    content: "eval +0.3",
                    is_error: false,
                },
                {
                    type: "tool_result",
                    tool_use_id: "toolu_2",
                    content: "illegal move",
                    is_error: true,
                },
            ],
        },
    ]);
    // System and tools are byte-identical between the turns (prompt cache, preserved thinking).
    expect(requests[1].body.system).toEqual(requests[0].body.system);
    expect(requests[1].body.tools).toEqual(requests[0].body.tools);
});

test("a fallback block: the echoed turn drops model-internal blocks before the last boundary", async () => {
    const content = [
        { type: "thinking", thinking: "", signature: "s1" },
        { type: "text", text: "partial " },
        { type: "tool_use", id: "toolu_x", name: "stockfish_probe", input: { moves: [] } },
        { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} },
        { type: "mystery_block", foo: 1 },
        {
            type: "fallback",
            from: { model: "claude-opus-5-5" },
            to: { model: "claude-opus-4-8" },
            trigger: { type: "refusal", category: "cyber" },
        },
        { type: "thinking", thinking: "", signature: "s2" },
        { type: "text", text: "answer" },
    ];
    const { provider: p, requests } = provider([
        { status: 200, body: message({ content, model: "claude-opus-4-8" }) },
        { status: 200, body: message() },
    ]);
    const conversation = p.startConversation(OPTIONS);
    const turn = await conversation.send({ user: "q" });
    expect(turn.model).toBe("claude-opus-4-8");
    expect(turn.text).toBe("partial answer");
    await conversation.send({ user: "next" });
    const messages = requests[1].body.messages as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({
        role: "assistant",
        content: [
            { type: "text", text: "partial " },
            content[5],
            { type: "thinking", thinking: "", signature: "s2" },
            { type: "text", text: "answer" },
        ],
    });
});

test("two fallback blocks: the earlier one stays in place, paired MCP blocks are kept", async () => {
    const first = { type: "fallback", from: { model: "A" }, to: { model: "B" } };
    const last = { type: "fallback", from: { model: "B" }, to: { model: "C" } };
    const content = [
        { type: "thinking", thinking: "", signature: "a" },
        first,
        { type: "thinking", thinking: "", signature: "b" },
        { type: "text", text: "t1" },
        { type: "mcp_tool_use", id: "mcp_1", name: "n", server_name: "s", input: {} },
        { type: "mcp_tool_result", tool_use_id: "mcp_1", is_error: false, content: "r" },
        { type: "mcp_tool_use", id: "mcp_2", name: "n", server_name: "s", input: {} },
        last,
        { type: "text", text: "t2" },
    ];
    const { provider: p, requests } = provider([
        { status: 200, body: message({ content, model: "C" }) },
        { status: 200, body: message() },
    ]);
    const conversation = p.startConversation(OPTIONS);
    await conversation.send({ user: "q" });
    await conversation.send({ user: "next" });
    const messages = requests[1].body.messages as { role: string; content: unknown }[];
    expect(messages[1].content).toEqual([
        first,
        { type: "text", text: "t1" },
        content[4],
        content[5],
        last,
        { type: "text", text: "t2" },
    ]);
});

test("stop reasons map: refusal, max_tokens, stop_sequence, pause_turn", async () => {
    const cases: [string, string][] = [
        ["refusal", "refusal"],
        ["max_tokens", "max_tokens"],
        ["stop_sequence", "end"],
        ["pause_turn", "other"],
    ];
    for (const [reason, expected] of cases) {
        const content = reason === "refusal" ? [] : [{ type: "text", text: "x" }];
        const { provider: p } = provider([
            { status: 200, body: message({ stop_reason: reason, content }) },
        ]);
        const turn = await p.startConversation(OPTIONS).send({ user: "x" });
        expect(turn.stop).toBe(expected);
    }
});

test("a refusal with empty content is not echoed as an empty assistant turn", async () => {
    const { provider: p, requests } = provider([
        { status: 200, body: message({ stop_reason: "refusal", content: [] }) },
        { status: 200, body: message() },
    ]);
    const conversation = p.startConversation(OPTIONS);
    await conversation.send({ user: "a" });
    await conversation.send({ user: "b" });
    expect(requests[1].body.messages).toEqual([
        { role: "user", content: "a" },
        { role: "user", content: "b" },
    ]);
});

test("usage maps cache fields; null cache fields become 0", async () => {
    const { provider: p } = provider([
        {
            status: 200,
            body: message({
                usage: {
                    input_tokens: 7,
                    output_tokens: 3,
                    cache_read_input_tokens: null,
                    cache_creation_input_tokens: null,
                },
            }),
        },
        { status: 200, body: message() },
    ]);
    const c = p.startConversation(OPTIONS);
    expect((await c.send({ user: "a" })).usage).toEqual({
        inputTokens: 7,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 1,
    });
    expect((await c.send({ user: "b" })).usage).toEqual({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        cacheWriteTokens: 30,
        requests: 1,
    });
});

test("usage is summed over iterations when a fallback_message entry is present", async () => {
    const iteration = (type: string, n: number) => ({
        type,
        model: "m",
        input_tokens: n,
        output_tokens: n * 2,
        cache_read_input_tokens: n * 3,
        cache_creation_input_tokens: n * 4,
        cache_creation: null,
    });
    const { provider: p } = provider([
        {
            status: 200,
            body: message({
                usage: {
                    input_tokens: 10,
                    output_tokens: 20,
                    cache_read_input_tokens: 30,
                    cache_creation_input_tokens: 40,
                    iterations: [iteration("message", 1), iteration("fallback_message", 10)],
                },
            }),
        },
    ]);
    const turn = await p.startConversation(OPTIONS).send({ user: "a" });
    expect(turn.usage).toEqual({
        inputTokens: 11,
        outputTokens: 22,
        cacheReadTokens: 33,
        cacheWriteTokens: 44,
        requests: 1,
    });
});

test("HTTP errors map to LlmError kinds; the key never appears in a message", async () => {
    const cases: [Reply, string, boolean][] = [
        [apiError(401, "authentication_error", "invalid x-api-key"), "auth", true],
        [apiError(402, "billing_error", "credit balance too low"), "permission", true],
        [apiError(403, "permission_error", "nope"), "permission", true],
        [apiError(404, "not_found_error", "model: nope"), "not_found", true],
        [apiError(400, "invalid_request_error", "bad"), "bad_request", true],
        [apiError(409, "conflict_error", "conflict"), "bad_request", true],
        [apiError(429, "rate_limit_error", "slow down"), "rate_limit", false],
        [
            apiError(429, "rate_limit_error", "cap", {
                error_code: "enforced_spend_limit_reached",
            }),
            "permission",
            true,
        ],
        [apiError(529, "overloaded_error", "overloaded"), "overloaded", false],
        [apiError(500, "api_error", "boom"), "unknown", false],
        [{ reject: new TypeError("fetch failed") }, "network", false],
        [
            { reject: new Error("url not allowed on the configured scope: https://x") },
            "permission",
            true,
        ],
    ];
    for (const [reply, kind, fatal] of cases) {
        const { provider: p } = provider([reply]);
        const error = await sendError(p);
        expect(error.kind).toBe(kind);
        expect(error.fatal).toBe(fatal);
        expect(error.message).not.toContain(API_KEY);
    }
});

afterEach(() => {
    vi.unstubAllEnvs();
});

test("an empty key with no other credential is a fatal auth error and sends nothing", async () => {
    for (const name of [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_PROFILE",
        "ANTHROPIC_FEDERATION_RULE_ID",
        "ANTHROPIC_IDENTITY_TOKEN",
        "ANTHROPIC_IDENTITY_TOKEN_FILE",
    ]) {
        vi.stubEnv(name, "");
    }
    vi.stubEnv("ANTHROPIC_CONFIG_DIR", "/nonexistent/anthropic-config-for-tests");
    const fake = fakeFetch([{ status: 200, body: message() }]);
    const p = createAnthropicProvider({
        apiKey: "",
        model: "claude-opus-5-5",
        fetch: fake.fetch,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    });
    const error = await sendError(p);
    expect(error.kind).toBe("auth");
    expect(error.fatal).toBe(true);
    expect(error.status).toBeNull();
    expect(fake.requests).toHaveLength(0);
});

test("the API's message is included; status is kept", async () => {
    const { provider: p } = provider([apiError(400, "invalid_request_error", "messages: bad")]);
    const error = await sendError(p);
    expect(error.status).toBe(400);
    expect(error.message).toContain("messages: bad");
});

test("an error message that echoes the key is scrubbed", async () => {
    const { provider: p } = provider([
        apiError(401, "authentication_error", `invalid key ${API_KEY}`),
    ]);
    const error = await sendError(p);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).toContain("[redacted]");
});

test("the SDK's timer aborting a Tauri-style transport maps to timeout", async () => {
    const hanging = (init: RequestInit | undefined) =>
        new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("Request cancelled")));
        });
    const { provider: p } = provider([hanging], "claude-opus-5-5", { timeoutMs: 20 });
    const error = await sendError(p);
    expect(error.kind).toBe("timeout");
});

test("an aborted signal maps to aborted, also when the body fails with a bare string", async () => {
    const controller = new AbortController();
    const { provider: p } = provider([
        async () => {
            controller.abort();
            const body = new ReadableStream({
                start(c) {
                    c.error("Request cancelled");
                },
            });
            return new Response(body, {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        },
    ]);
    await expect(
        p.startConversation(OPTIONS).send({ user: "x" }, controller.signal),
    ).rejects.toMatchObject({ kind: "aborted" });

    const already = new AbortController();
    already.abort();
    const { provider: p2 } = provider([{ status: 200, body: message() }]);
    await expect(
        p2.startConversation(OPTIONS).send({ user: "x" }, already.signal),
    ).rejects.toMatchObject({ kind: "aborted" });
});

test("a failed send leaves the history unchanged", async () => {
    const { provider: p, requests } = provider([
        apiError(529, "overloaded_error", "overloaded"),
        { status: 200, body: message() },
    ]);
    const conversation = p.startConversation(OPTIONS);
    await expect(conversation.send({ user: "first" })).rejects.toMatchObject({
        kind: "overloaded",
    });
    await conversation.send({ user: "retry" });
    expect(requests[1].body.messages).toEqual([{ role: "user", content: "retry" }]);
});

test("testProvider sends the schema and the test tool; capabilities null for Anthropic", async () => {
    const { provider: p, requests } = provider([{ status: 200, body: message() }]);
    const result = await testProvider(p);
    expect(result).toEqual({
        model: "claude-opus-5-5",
        text: '{"ok":"yes"}',
        structured: true,
        capabilities: null,
    });
    const body = requests[0].body;
    expect(body.max_tokens).toBe(1024);
    expect((body.output_config as { effort: string }).effort).toBe("low");
    expect((body.tools as { name: string }[])[0].name).toBe("connection_test_tool");
});
