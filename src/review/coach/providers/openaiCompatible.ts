import OpenAI from "openai";
import type { LlmUsage } from "../../types";
import type {
    LlmConversation,
    LlmConversationOptions,
    LlmInput,
    LlmProvider,
    LlmStop,
    LlmToolCall,
    LlmTurn,
} from "../llm";
import { LlmError } from "../llm";
import { type ClassifiedError, requestTimeout, scrubSecrets, toLlmError } from "./errors";

type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion;
type CreateParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
type MessageParam = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type FunctionToolCall = OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall;

export interface OpenAICompatibleConfig {
    /** "" allowed for local servers (a placeholder is sent: the SDK requires a string). */
    apiKey: string;
    /** "" = https://api.openai.com/v1 */
    baseURL: string;
    model: string;
    fetch?: typeof fetch;
    dangerouslyAllowBrowser?: boolean;
    /** Default 1: a slow local server should not be asked three times. */
    maxRetries?: number;
    /** Default 600 000 ms: local models on modest hardware are slow. */
    timeoutMs?: number;
    /** Sent only when defined. */
    temperature?: number;
    /**
     * Upper bound for the output cap of every request (the coach's budgets are sized for Claude,
     * whose thinking counts toward the cap; a small local model's context cannot hold them).
     */
    maxOutputTokens?: number;
}

export interface OpenAICapabilities {
    format: "json_schema" | "json_object" | "none";
    tools: boolean;
    tokenParam: "max_completion_tokens" | "max_tokens";
}

export interface OpenAICompatibleProvider extends LlmProvider {
    /** What the server has accepted so far (a copy). */
    readonly capabilities: OpenAICapabilities;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const PLACEHOLDER_KEY = "no-key";
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_DOWNGRADES = 4;

const CONTEXT_PATTERN =
    /context (length|window)|maximum context|too many tokens|reduce the length|max_model_len|exceeds? .*context/i;
const MODEL_NOT_FOUND_PATTERN = /model .*(not found|does not exist|unknown)/i;
const TOKEN_PARAM_PATTERN = /max_tokens|max_completion_tokens/i;
const TOOLS_PATTERN = /tool_choice|\btools?\b|function/i;
const FORMAT_PATTERN = /response_format|json_schema|schema/i;

const CONTEXT_MESSAGE =
    "The request does not fit the model's context window. Lower the maximum answer length in the AI coach settings, or serve the model with a larger context.";

function baseUrlOf(config: { baseURL: string }): string {
    return config.baseURL.trim() === "" ? DEFAULT_BASE_URL : config.baseURL.trim();
}

function initialTokenParam(baseURL: string): OpenAICapabilities["tokenParam"] {
    try {
        return new URL(baseURL).hostname === "api.openai.com"
            ? "max_completion_tokens"
            : "max_tokens";
    } catch {
        return "max_tokens";
    }
}

/**
 * A FastAPI/pydantic `detail` reduced to "loc: msg" pairs. Each entry also carries `input` (often
 * the whole request: prompt, dossier, schemas) and `ctx`, which must never reach an error message.
 * The field path in `loc` is what names the rejected feature. Anything else is dropped.
 */
function detailText(detail: unknown): string | undefined {
    if (typeof detail === "string") return detail;
    const entries = Array.isArray(detail) ? detail : [detail];
    const parts: string[] = [];
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
        if (typeof msg !== "string") continue;
        const path = Array.isArray(loc)
            ? loc.filter((p) => typeof p === "string" || typeof p === "number").join(".")
            : "";
        parts.push(path ? `${path}: ${msg}` : msg);
    }
    return parts.length > 0 ? parts.join("; ") : undefined;
}

/**
 * Some servers (older vLLM, FastAPI-based ones) put the error message at the top level of the
 * body instead of under `error`; the SDK then reports "status code (no body)". This wrapper moves
 * such a message under `error` so that the SDK's error carries it.
 */
function normalisingFetch(base: typeof fetch | undefined): typeof fetch {
    return async (input, init) => {
        const response = await (base ?? globalThis.fetch)(input, init);
        if (response.ok) return response;
        const text = await response.text();
        let body: unknown;
        try {
            body = JSON.parse(text);
        } catch {
            body = null;
        }
        let normalised = text;
        if (body !== null && typeof body === "object" && !("error" in body)) {
            const record = body as Record<string, unknown>;
            const message =
                typeof record.message === "string" ? record.message : detailText(record.detail);
            if (message !== undefined) {
                normalised = JSON.stringify({
                    error: {
                        message,
                        type: typeof record.type === "string" ? record.type : undefined,
                        code: typeof record.code === "string" ? record.code : undefined,
                    },
                });
            }
        }
        return new Response(normalised, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    };
}

function makeClient(config: Omit<OpenAICompatibleConfig, "model">): OpenAI {
    return new OpenAI({
        apiKey: config.apiKey !== "" ? config.apiKey : PLACEHOLDER_KEY,
        baseURL: baseUrlOf(config),
        fetch: normalisingFetch(config.fetch),
        dangerouslyAllowBrowser: config.dangerouslyAllowBrowser ?? false,
        maxRetries: config.maxRetries ?? 1,
        // Requests made by the client itself (the model list); completions pass their own.
        timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
}

/** The server's free-text message, wherever the SDK put it. */
function serverMessage(error: InstanceType<typeof OpenAI.APIError>): string {
    const body: unknown = error.error;
    if (typeof body === "string") return body;
    if (body !== null && typeof body === "object" && "message" in body) {
        const message = (body as { message: unknown }).message;
        if (typeof message === "string") return message;
    }
    return error.message;
}

function classifyOpenAIError(error: Error): ClassifiedError | null {
    if (error instanceof OpenAI.APIConnectionTimeoutError) return { type: "timeout" };
    if (error instanceof OpenAI.APIUserAbortError) return { type: "user_abort" };
    if (error instanceof OpenAI.APIConnectionError) return { type: "connection" };
    if (error instanceof OpenAI.APIError && typeof error.status === "number") {
        const body: unknown = error.error;
        const hasMessage =
            typeof body === "string" ||
            (body !== null && typeof body === "object" && "message" in body);
        return {
            type: "status",
            status: error.status,
            apiMessage: hasMessage ? serverMessage(error) : null,
            billing: error.status === 429 && error.code === "insufficient_quota",
        };
    }
    return null;
}

function isFeatureRejection(error: unknown): error is InstanceType<typeof OpenAI.APIError> {
    return error instanceof OpenAI.APIError && (error.status === 400 || error.status === 422);
}

/** Which optional features the rejected request actually carried. */
interface SentFeatures {
    format: boolean;
    tools: boolean;
}

/**
 * The next weaker capability record, or null when nothing is left to give up. A feature the
 * rejected request did not carry is never given up: the retry would be the same request, and the
 * record would claim a rejection the server never made.
 */
function downgrade(
    caps: OpenAICapabilities,
    sent: SentFeatures,
    message: string,
    tokenSwapped: boolean,
): { caps: OpenAICapabilities; swappedToken: boolean } | null {
    const weakerFormat = (): OpenAICapabilities | null =>
        !sent.format
            ? null
            : caps.format === "json_schema"
              ? { ...caps, format: "json_object" }
              : caps.format === "json_object"
                ? { ...caps, format: "none" }
                : null;
    const otherToken = (): OpenAICapabilities => ({
        ...caps,
        tokenParam: caps.tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens",
    });
    const noTools = (): OpenAICapabilities | null =>
        sent.tools && caps.tools ? { ...caps, tools: false } : null;

    // A parameter name is the most specific hint, so it is checked before the broader words.
    if (TOKEN_PARAM_PATTERN.test(message) && !tokenSwapped) {
        return { caps: otherToken(), swappedToken: true };
    }
    if (TOOLS_PATTERN.test(message)) {
        const next = noTools();
        if (next) return { caps: next, swappedToken: false };
    }
    if (FORMAT_PATTERN.test(message)) {
        const next = weakerFormat();
        if (next) return { caps: next, swappedToken: false };
    }
    const format = weakerFormat();
    if (format) return { caps: format, swappedToken: false };
    if (!tokenSwapped) return { caps: otherToken(), swappedToken: true };
    const tools = noTools();
    if (tools) return { caps: tools, swappedToken: false };
    return null;
}

export function mapFinishReason(
    finish: ChatCompletion["choices"][number]["finish_reason"] | null | undefined,
    hasToolCalls: boolean,
    refusal: string | null | undefined,
): LlmStop {
    if (refusal) return "refusal";
    if (finish === "tool_calls" || (hasToolCalls && (finish === "stop" || finish == null))) {
        return "tool_use";
    }
    switch (finish) {
        case "stop":
            return "end";
        case "length":
            return "max_tokens";
        case "content_filter":
            return "refusal";
        default:
            return "other";
    }
}

function mapUsage(completion: ChatCompletion): LlmUsage {
    const usage = completion.usage;
    if (!usage) {
        return {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: 1,
        };
    }
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    return {
        inputTokens: Math.max(0, (usage.prompt_tokens ?? 0) - cached),
        outputTokens: usage.completion_tokens ?? 0,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        requests: 1,
    };
}

function parseArguments(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

interface ProviderState {
    capabilities: OpenAICapabilities;
}

class OpenAIConversation implements LlmConversation {
    private readonly messages: MessageParam[];

    constructor(
        private readonly client: OpenAI,
        private readonly config: OpenAICompatibleConfig,
        private readonly state: ProviderState,
        private readonly options: LlmConversationOptions,
    ) {
        this.messages = [{ role: "system", content: options.system }];
    }

    private outputCap(): number {
        return Math.min(this.options.maxOutputTokens, this.config.maxOutputTokens ?? Infinity);
    }

    private params(messages: MessageParam[], caps: OpenAICapabilities): CreateParams {
        const { options, config } = this;
        const params: CreateParams = { model: config.model, messages };
        if (caps.tokenParam === "max_completion_tokens") {
            params.max_completion_tokens = this.outputCap();
        } else {
            params.max_tokens = this.outputCap();
        }
        if (config.temperature !== undefined) params.temperature = config.temperature;
        if (caps.tools && options.tools && options.tools.length > 0) {
            params.tools = options.tools.map((tool) => ({
                type: "function" as const,
                function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.inputSchema,
                },
            }));
            params.tool_choice = "auto";
        }
        if (options.output && caps.format === "json_schema") {
            params.response_format = {
                type: "json_schema",
                json_schema: {
                    name: options.output.name,
                    schema: options.output.schema,
                    strict: true,
                },
            };
        } else if (options.output && caps.format === "json_object") {
            params.response_format = { type: "json_object" };
        }
        return params;
    }

    private sentFeatures(caps: OpenAICapabilities): SentFeatures {
        const { options } = this;
        return {
            format: options.output !== undefined && caps.format !== "none",
            tools: caps.tools && options.tools !== undefined && options.tools.length > 0,
        };
    }

    private timeout(): number {
        return (
            this.config.timeoutMs ?? Math.max(DEFAULT_TIMEOUT_MS, requestTimeout(this.outputCap()))
        );
    }

    /**
     * Writes back only the fields this send changed, so that a concurrent conversation's own
     * finding on the shared record is not overwritten with this send's stale copy.
     */
    private recordDowngrade(initial: OpenAICapabilities, accepted: OpenAICapabilities): void {
        const record = { ...this.state.capabilities };
        if (accepted.format !== initial.format) record.format = accepted.format;
        if (accepted.tools !== initial.tools) record.tools = accepted.tools;
        if (accepted.tokenParam !== initial.tokenParam) record.tokenParam = accepted.tokenParam;
        this.state.capabilities = record;
    }

    /** One completion, downgrading the capability record on feature rejections. */
    private async complete(
        messages: MessageParam[],
        signal?: AbortSignal,
    ): Promise<ChatCompletion> {
        const classify = (error: unknown) =>
            toLlmError(error, signal, classifyOpenAIError, [this.config.apiKey]);
        const initial: OpenAICapabilities = { ...this.state.capabilities };
        let caps: OpenAICapabilities = { ...initial };
        let tokenSwapped = false;
        let firstError: unknown = null;

        for (let attempt = 0; attempt <= MAX_DOWNGRADES; attempt++) {
            try {
                const completion = await this.client.chat.completions.create(
                    this.params(messages, caps),
                    { signal, timeout: this.timeout() },
                );
                if (attempt > 0) this.recordDowngrade(initial, caps);
                return completion;
            } catch (error) {
                if (signal?.aborted || !isFeatureRejection(error)) throw classify(error);
                const message = serverMessage(error);
                if (CONTEXT_PATTERN.test(message)) {
                    throw new LlmError("bad_request", CONTEXT_MESSAGE, error.status);
                }
                if (MODEL_NOT_FOUND_PATTERN.test(message) || error.code === "model_not_found") {
                    throw new LlmError(
                        "not_found",
                        scrubSecrets(
                            `The model was not found on the server. Check the model name. (${message})`,
                            [this.config.apiKey],
                        ),
                        error.status,
                    );
                }
                firstError ??= error;
                const next = downgrade(caps, this.sentFeatures(caps), message, tokenSwapped);
                if (!next) break;
                caps = next.caps;
                tokenSwapped ||= next.swappedToken;
            }
        }
        const first = classify(firstError);
        throw new LlmError("bad_request", first.message, first.status);
    }

    async send(input: LlmInput, signal?: AbortSignal): Promise<LlmTurn> {
        const added: MessageParam[] =
            "user" in input
                ? [{ role: "user", content: input.user }]
                : input.toolResults.map((result) => ({
                      role: "tool" as const,
                      tool_call_id: result.id,
                      content: result.isError ? `ERROR: ${result.content}` : result.content,
                  }));
        const messages = [...this.messages, ...added];
        const completion = await this.complete(messages, signal);

        const choice = completion.choices?.[0];
        if (!choice || !choice.message) {
            throw new LlmError("invalid_response", "The server returned no completion choices.");
        }
        const message = choice.message;
        const functionCalls = (message.tool_calls ?? []).filter(
            (call): call is FunctionToolCall => call.type === "function",
        );
        const toolCalls: LlmToolCall[] = functionCalls.map((call) => ({
            id: call.id,
            name: call.function.name,
            input: parseArguments(call.function.arguments),
        }));

        this.messages.push(...added, {
            role: "assistant",
            content: message.content ?? "",
            ...(functionCalls.length > 0 ? { tool_calls: functionCalls } : {}),
        });

        return {
            text: message.content ?? "",
            toolCalls,
            stop: mapFinishReason(choice.finish_reason, toolCalls.length > 0, message.refusal),
            usage: mapUsage(completion),
            model: completion.model ?? null,
        };
    }
}

export function createOpenAICompatibleProvider(
    config: OpenAICompatibleConfig,
): OpenAICompatibleProvider {
    const client = makeClient(config);
    const state: ProviderState = {
        capabilities: {
            format: "json_schema",
            tools: true,
            tokenParam: initialTokenParam(baseUrlOf(config)),
        },
    };
    return {
        id: "openai-compatible",
        model: config.model,
        get capabilities(): OpenAICapabilities {
            return { ...state.capabilities };
        },
        startConversation(options: LlmConversationOptions): LlmConversation {
            return new OpenAIConversation(client, config, state, options);
        },
    };
}

/** Model ids the server lists (GET /models), sorted; rejects with LlmError. */
export async function listOpenAICompatibleModels(
    config: Omit<OpenAICompatibleConfig, "model">,
    signal?: AbortSignal,
): Promise<string[]> {
    const client = makeClient(config);
    try {
        const page = await client.models.list({ signal });
        return page.data.map((model) => model.id).sort();
    } catch (error) {
        throw toLlmError(error, signal, classifyOpenAIError, [config.apiKey]);
    }
}
