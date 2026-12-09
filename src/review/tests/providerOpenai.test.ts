import { expect, test } from "vitest";
import { LlmError, type LlmConversationOptions } from "../coach/llm";
import { testProvider } from "../coach/providers/index";
import {
    type OpenAICompatibleConfig,
    createOpenAICompatibleProvider,
    listOpenAICompatibleModels,
} from "../coach/providers/openaiCompatible";

const API_KEY = "sk-openai-test-SECRET-456";
const LOCAL = "http://localhost:8000/v1";

interface Recorded {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
}

type Reply = { status: number; body: unknown } | ((body: Record<string, unknown>) => Reply);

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
        let reply = replies.shift();
        if (!reply) throw new Error("no canned reply left");
        if (typeof reply === "function") reply = reply(body);
        if (typeof reply === "function") throw new Error("nested reply function");
        return new Response(JSON.stringify(reply.body), {
            status: reply.status,
            headers: { "content-type": "application/json" },
        });
    };
    return { fetch: fn as typeof fetch, requests };
}

function completion(message: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return {
        status: 200,
        body: {
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 0,
            model: "served-model",
            choices: [
                {
                    index: 0,
                    finish_reason: "stop",
                    logprobs: null,
                    message: { role: "assistant", content: "hello", refusal: null, ...message },
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            ...extra,
        },
    };
}

function finish(reason: string, message: Record<string, unknown> = {}) {
    const reply = completion(message);
    (reply.body.choices[0] as { finish_reason: string }).finish_reason = reason;
    return reply;
}

function badRequest(message: string, status = 400, code: string | null = null) {
    return { status, body: { error: { message, type: "invalid_request_error", code } } };
}

function setup(replies: Reply[], config: Partial<OpenAICompatibleConfig> = {}) {
    const fake = fakeFetch(replies);
    const provider = createOpenAICompatibleProvider({
        apiKey: API_KEY,
        baseURL: LOCAL,
        model: "my-model",
        fetch: fake.fetch,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
        ...config,
    });
    return { provider, requests: fake.requests };
}

const SCHEMA = {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
};

const TOOL_SCHEMA = {
    type: "object",
    properties: { moves: { type: "array", items: { type: "string" } } },
    required: ["moves"],
    additionalProperties: false,
};

const OPTIONS: LlmConversationOptions = {
    system: "You are a chess coach.",
    effort: "high",
    maxOutputTokens: 4000,
    output: { name: "comment", schema: SCHEMA },
    tools: [{ name: "stockfish_probe", description: "Analyse a line.", inputSchema: TOOL_SCHEMA }],
};

async function failure(promise: Promise<unknown>): Promise<LlmError> {
    const error = await promise.then(
        () => null,
        (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LlmError);
    return error as LlmError;
}

test("request shape: messages, tools, json_schema, max_tokens for a local server", async () => {
    const { provider, requests } = setup([completion({})]);
    const turn = await provider.startConversation(OPTIONS).send({ user: "Explain 1. e4" });
    expect(turn.text).toBe("hello");
    expect(turn.stop).toBe("end");
    expect(turn.model).toBe("served-model");

    const { url, body, headers } = requests[0];
    expect(url).toBe("http://localhost:8000/v1/chat/completions");
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(body).toEqual({
        model: "my-model",
        messages: [
            { role: "system", content: "You are a chess coach." },
            { role: "user", content: "Explain 1. e4" },
        ],
        max_tokens: 4000,
        tools: [
            {
                type: "function",
                function: {
                    name: "stockfish_probe",
                    description: "Analyse a line.",
                    parameters: TOOL_SCHEMA,
                },
            },
        ],
        tool_choice: "auto",
        response_format: {
            type: "json_schema",
            json_schema: { name: "comment", schema: SCHEMA, strict: true },
        },
    });
});

test("api.openai.com uses max_completion_tokens; temperature only when set; no effort", async () => {
    const { provider, requests } = setup([completion({})], {
        baseURL: "",
        temperature: 0.2,
    });
    await provider.startConversation({ ...OPTIONS, tools: [], output: undefined }).send({
        user: "x",
    });
    const { url, body } = requests[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(body.max_completion_tokens).toBe(4000);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.temperature).toBe(0.2);
    for (const key of ["tools", "tool_choice", "response_format", "reasoning_effort"]) {
        expect(body).not.toHaveProperty(key);
    }
    expect(provider.capabilities.tokenParam).toBe("max_completion_tokens");
});

test("config.maxOutputTokens caps the output", async () => {
    const { provider, requests } = setup([completion({})], { maxOutputTokens: 1500 });
    await provider.startConversation(OPTIONS).send({ user: "x" });
    expect(requests[0].body.max_tokens).toBe(1500);
});

test("json_schema rejected: downgraded to json_object, remembered for the next conversation", async () => {
    const { provider, requests } = setup([
        badRequest("response_format json_schema is not supported"),
        completion({}),
        completion({}),
    ]);
    await provider.startConversation(OPTIONS).send({ user: "a" });
    expect(requests[0].body.response_format).toMatchObject({ type: "json_schema" });
    expect(requests[1].body.response_format).toEqual({ type: "json_object" });
    expect(provider.capabilities).toEqual({
        format: "json_object",
        tools: true,
        tokenParam: "max_tokens",
    });

    await provider.startConversation(OPTIONS).send({ user: "b" });
    expect(requests[2].body.response_format).toEqual({ type: "json_object" });
});

test("a 400 naming tools: retried without tools", async () => {
    const { provider, requests } = setup([
        badRequest('"auto" tool choice requires --enable-auto-tool-choice'),
        completion({}),
        completion({}),
    ]);
    const conversation = provider.startConversation(OPTIONS);
    await conversation.send({ user: "a" });
    expect(requests[1].body).not.toHaveProperty("tools");
    expect(requests[1].body).not.toHaveProperty("tool_choice");
    expect(requests[1].body.response_format).toMatchObject({ type: "json_schema" });
    expect(provider.capabilities.tools).toBe(false);
    // options.tools are ignored from now on.
    await conversation.send({ user: "b" });
    expect(requests[2].body).not.toHaveProperty("tools");
});

test("a 422 naming the token parameter: swapped", async () => {
    const { provider, requests } = setup([
        badRequest("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens'.", 422),
        completion({}),
    ]);
    await provider.startConversation(OPTIONS).send({ user: "a" });
    expect(requests[1].body.max_completion_tokens).toBe(4000);
    expect(requests[1].body).not.toHaveProperty("max_tokens");
    expect(provider.capabilities.tokenParam).toBe("max_completion_tokens");
});

test("unnamed 400s: format first, then the token parameter, then tools", async () => {
    const { provider, requests } = setup([
        badRequest("bad request"),
        badRequest("bad request"),
        badRequest("bad request"),
        badRequest("bad request"),
        completion({}),
    ]);
    await provider.startConversation(OPTIONS).send({ user: "a" });
    expect(requests.map((r) => (r.body.response_format as { type?: string })?.type)).toEqual([
        "json_schema",
        "json_object",
        undefined,
        undefined,
        undefined,
    ]);
    expect(requests[3].body.max_completion_tokens).toBe(4000);
    expect(requests[4].body).not.toHaveProperty("tools");
    expect(provider.capabilities).toEqual({
        format: "none",
        tools: false,
        tokenParam: "max_completion_tokens",
    });
});

test("nothing works: bad_request with the first error, record unchanged", async () => {
    const replies: Reply[] = [badRequest("first problem")];
    for (let i = 0; i < 4; i++) replies.push(badRequest(`later problem ${i}`));
    const { provider, requests } = setup(replies);
    const error = await failure(provider.startConversation(OPTIONS).send({ user: "a" }));
    expect(error.kind).toBe("bad_request");
    expect(error.message).toContain("first problem");
    expect(requests).toHaveLength(5);
    expect(provider.capabilities).toEqual({
        format: "json_schema",
        tools: true,
        tokenParam: "max_tokens",
    });
});

test("context-length 400: no retry, record unchanged, the context-window message", async () => {
    const { provider, requests } = setup([
        badRequest(
            "This model's maximum context length is 8192 tokens. However, you requested 12000 tokens.",
        ),
    ]);
    const error = await failure(provider.startConversation(OPTIONS).send({ user: "a" }));
    expect(error.kind).toBe("bad_request");
    expect(error.message).toBe(
        "The request does not fit the model's context window. Lower the maximum answer length in the AI coach settings, or serve the model with a larger context.",
    );
    expect(requests).toHaveLength(1);
    expect(provider.capabilities.format).toBe("json_schema");
});

test("model-not-found 400 maps to not_found, also by error code", async () => {
    const a = setup([badRequest("The model `llama-9` does not exist")]);
    expect((await failure(a.provider.startConversation(OPTIONS).send({ user: "a" }))).kind).toBe(
        "not_found",
    );
    expect(a.requests).toHaveLength(1);
    const b = setup([badRequest("nope", 400, "model_not_found")]);
    expect((await failure(b.provider.startConversation(OPTIONS).send({ user: "a" }))).kind).toBe(
        "not_found",
    );
});

test("a top-level error message (vLLM style) is still read", async () => {
    const { provider } = setup([
        {
            status: 400,
            body: { object: "error", message: "max_model_len is 4096", type: "BadRequestError" },
        },
    ]);
    const error = await failure(provider.startConversation(OPTIONS).send({ user: "a" }));
    expect(error.message).toContain("context window");
});

/** A FastAPI/pydantic 422 that names one field and echoes the whole request in `input`. */
function pydanticRejection(field: string, body: Record<string, unknown>): Reply {
    return {
        status: 422,
        body: {
            detail: [
                {
                    type: "extra_forbidden",
                    loc: ["body", field],
                    msg: "Extra inputs are not permitted",
                    input: body,
                    ctx: { request: body },
                },
            ],
        },
    };
}

test("a pydantic 422 never puts the echoed request into the error message", async () => {
    const prompt = "UNIQUE-PROMPT-TEXT";
    const reject = (body: Record<string, unknown>) => pydanticRejection("tool_choice", body);
    const replies: Reply[] = [reject, reject, reject, reject, reject];
    const { provider } = setup(replies);
    const error = await failure(provider.startConversation(OPTIONS).send({ user: prompt }));
    expect(error.kind).toBe("bad_request");
    expect(error.message).toContain("body.tool_choice: Extra inputs are not permitted");
    expect(error.message).not.toContain(prompt);
    expect(error.message).not.toContain(OPTIONS.system);
    expect(error.message).not.toContain("stockfish_probe");
});

test("a pydantic 422 naming tool_choice downgrades only tools, not the token parameter", async () => {
    const reply: Reply = (body) =>
        "tool_choice" in body ? pydanticRejection("tool_choice", body) : completion({});
    const { provider, requests } = setup([reply, reply]);
    await provider.startConversation(OPTIONS).send({ user: "a" });
    expect(requests).toHaveLength(2);
    expect(requests[1].body).not.toHaveProperty("tools");
    expect(requests[1].body.max_tokens).toBe(4000);
    expect(provider.capabilities).toEqual({
        format: "json_schema",
        tools: false,
        tokenParam: "max_tokens",
    });
});

test("features a request does not carry are neither retried nor recorded as unsupported", async () => {
    const reply: Reply = (body) =>
        "max_tokens" in body ? badRequest("Unsupported value") : completion({});
    const { provider, requests } = setup([reply, reply]);
    const plain: LlmConversationOptions = {
        system: "s",
        effort: "low",
        maxOutputTokens: 100,
    };
    await provider.startConversation(plain).send({ user: "a" });
    expect(requests).toHaveLength(2);
    expect(requests[0].body.max_tokens).toBe(100);
    expect(requests[1].body.max_completion_tokens).toBe(100);
    expect(provider.capabilities).toEqual({
        format: "json_schema",
        tools: true,
        tokenParam: "max_completion_tokens",
    });
});

test("HTTP errors map like Anthropic; insufficient_quota is a permission problem", async () => {
    const cases: [Reply, string][] = [
        [{ status: 401, body: { error: { message: "bad key" } } }, "auth"],
        [{ status: 403, body: { error: { message: "forbidden" } } }, "permission"],
        [{ status: 404, body: { error: { message: "no route" } } }, "not_found"],
        [
            { status: 429, body: { error: { message: "slow", code: "rate_limit_exceeded" } } },
            "rate_limit",
        ],
        [
            { status: 429, body: { error: { message: "quota", code: "insufficient_quota" } } },
            "permission",
        ],
        [{ status: 500, body: { error: { message: "boom" } } }, "unknown"],
    ];
    for (const [reply, kind] of cases) {
        const { provider } = setup([reply]);
        const error = await failure(provider.startConversation(OPTIONS).send({ user: "a" }));
        expect(error.kind).toBe(kind);
        expect(error.message).not.toContain(API_KEY);
    }
});

test("tool call round trip: assistant tool_calls then tool messages with ERROR prefix", async () => {
    const toolCalls = [
        {
            id: "call_1",
            type: "function",
            function: { name: "stockfish_probe", arguments: '{"moves":["e2e4"]}' },
        },
        {
            id: "call_2",
            type: "function",
            function: { name: "stockfish_probe", arguments: "{oops" },
        },
    ];
    const { provider, requests } = setup([
        finish("tool_calls", { content: null, tool_calls: toolCalls }),
        completion({}),
    ]);
    const conversation = provider.startConversation(OPTIONS);
    const turn = await conversation.send({ user: "a" });
    expect(turn.stop).toBe("tool_use");
    expect(turn.text).toBe("");
    expect(turn.toolCalls).toEqual([
        { id: "call_1", name: "stockfish_probe", input: { moves: ["e2e4"] } },
        { id: "call_2", name: "stockfish_probe", input: "{oops" },
    ]);
    await conversation.send({
        toolResults: [
            { id: "call_1", content: "+0.3" },
            { id: "call_2", content: "unparsable arguments", isError: true },
        ],
    });
    expect(requests[1].body.messages).toEqual([
        { role: "system", content: "You are a chess coach." },
        { role: "user", content: "a" },
        { role: "assistant", content: "", tool_calls: toolCalls },
        { role: "tool", tool_call_id: "call_1", content: "+0.3" },
        { role: "tool", tool_call_id: "call_2", content: "ERROR: unparsable arguments" },
    ]);
});

test("finish_reason mapping and refusal", async () => {
    const toolCall = {
        id: "c",
        type: "function",
        function: { name: "stockfish_probe", arguments: "{}" },
    };
    const cases: [Reply, string][] = [
        [finish("stop"), "end"],
        [finish("length"), "max_tokens"],
        [finish("content_filter"), "refusal"],
        [finish("function_call"), "other"],
        [finish("stop", { tool_calls: [toolCall] }), "tool_use"],
        [finish("stop", { content: null, refusal: "I can't help with that." }), "refusal"],
    ];
    for (const [reply, stop] of cases) {
        const { provider } = setup([reply]);
        const turn = await provider.startConversation(OPTIONS).send({ user: "a" });
        expect(turn.stop).toBe(stop);
    }
});

test("usage with and without cached tokens; missing usage gives zeros", async () => {
    const cached = completion(
        {},
        {
            usage: {
                prompt_tokens: 100,
                completion_tokens: 10,
                total_tokens: 110,
                prompt_tokens_details: { cached_tokens: 60 },
            },
        },
    );
    const plain = completion({});
    const none = completion({}, { usage: undefined });
    const { provider } = setup([cached, plain, none]);
    const c = provider.startConversation(OPTIONS);
    expect((await c.send({ user: "a" })).usage).toEqual({
        inputTokens: 40,
        outputTokens: 10,
        cacheReadTokens: 60,
        cacheWriteTokens: 0,
        requests: 1,
    });
    expect((await c.send({ user: "b" })).usage).toEqual({
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 1,
    });
    expect((await c.send({ user: "c" })).usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 1,
    });
});

test("empty choices: invalid_response, history unchanged", async () => {
    const { provider, requests } = setup([completion({}, { choices: [] }), completion({})]);
    const conversation = provider.startConversation(OPTIONS);
    const error = await failure(conversation.send({ user: "a" }));
    expect(error.kind).toBe("invalid_response");
    await conversation.send({ user: "b" });
    expect(requests[1].body.messages).toEqual([
        { role: "system", content: "You are a chess coach." },
        { role: "user", content: "b" },
    ]);
});

test("empty apiKey still produces a request with a placeholder key; custom baseURL used", async () => {
    const { provider, requests } = setup([completion({})], {
        apiKey: "",
        baseURL: "http://127.0.0.1:11434/v1",
    });
    await provider.startConversation(OPTIONS).send({ user: "a" });
    expect(requests[0].url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(requests[0].headers.authorization).toMatch(/^Bearer \S+$/);
});

test("testProvider sends the output schema and the test tool, reports structured and capabilities", async () => {
    const { provider, requests } = setup([completion({ content: '{"ok": "yes"}' })]);
    const result = await testProvider(provider);
    expect(result).toEqual({
        model: "served-model",
        text: '{"ok": "yes"}',
        structured: true,
        capabilities: { format: "json_schema", tools: true, tokenParam: "max_tokens" },
    });
    const body = requests[0].body;
    expect(body.max_tokens).toBe(1024);
    expect(body.response_format).toMatchObject({
        type: "json_schema",
        json_schema: { name: "connection_test", strict: true },
    });
    expect((body.tools as { function: { name: string } }[])[0].function.name).toBe(
        "connection_test_tool",
    );
});

test("testProvider: a tool call is not an error, text is empty", async () => {
    const { provider } = setup([
        finish("tool_calls", {
            content: "calling",
            tool_calls: [
                {
                    id: "c",
                    type: "function",
                    function: { name: "connection_test_tool", arguments: '{"value":"x"}' },
                },
            ],
        }),
    ]);
    const result = await testProvider(provider);
    expect(result.text).toBe("");
    expect(result.structured).toBe(false);
});

test("listOpenAICompatibleModels parses { data: [{ id }] } and sorts", async () => {
    const fake = fakeFetch([
        { status: 200, body: { object: "list", data: [{ id: "zeta" }, { id: "alpha" }] } },
    ]);
    const models = await listOpenAICompatibleModels({
        apiKey: "",
        baseURL: LOCAL,
        fetch: fake.fetch,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    });
    expect(models).toEqual(["alpha", "zeta"]);
    expect(fake.requests[0].url).toBe("http://localhost:8000/v1/models");
});

test("listOpenAICompatibleModels rejects with LlmError", async () => {
    const fake = fakeFetch([{ status: 401, body: { error: { message: "no" } } }]);
    const error = await failure(
        listOpenAICompatibleModels({
            apiKey: API_KEY,
            baseURL: LOCAL,
            fetch: fake.fetch,
            dangerouslyAllowBrowser: true,
            maxRetries: 0,
        }),
    );
    expect(error.kind).toBe("auth");
});

test("an aborted signal maps to aborted; a refused address to permission", async () => {
    const controller = new AbortController();
    controller.abort();
    const a = setup([completion({})]);
    const aborted = await failure(
        a.provider.startConversation(OPTIONS).send({ user: "a" }, controller.signal),
    );
    expect(aborted.kind).toBe("aborted");

    const refusing = createOpenAICompatibleProvider({
        apiKey: API_KEY,
        baseURL: "http://192.168.1.5:8080/v1",
        model: "m",
        fetch: (async () => {
            throw new Error("url not allowed on the configured scope: http://192.168.1.5:8080");
        }) as typeof fetch,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    });
    const refused = await failure(refusing.startConversation(OPTIONS).send({ user: "a" }));
    expect(refused.kind).toBe("permission");
    expect(refused.message).toBe(
        "The app is not allowed to contact this address. Check the base URL in the AI coach settings.",
    );
});
