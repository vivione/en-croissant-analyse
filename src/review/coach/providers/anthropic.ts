import Anthropic from "@anthropic-ai/sdk";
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
import { type ClassifiedError, requestTimeout, toLlmError } from "./errors";

type BetaContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaTool = Anthropic.Beta.Messages.BetaTool;
type BetaUsage = Anthropic.Beta.Messages.BetaUsage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

export interface AnthropicProviderConfig {
    /** "" = let the SDK resolve its own credentials (environment, profile). */
    apiKey: string;
    model: string;
    /** Injected transport (Tauri's plugin-http fetch in the app). Default: the SDK's. */
    fetch?: typeof fetch;
    /** Must be true in the webview and under jsdom. */
    dangerouslyAllowBrowser?: boolean;
    /** Default 2. */
    maxRetries?: number;
    /** Per-request timeout; default: `requestTimeout(maxOutputTokens)`. */
    timeoutMs?: number;
    /** Tests only. */
    baseURL?: string;
}

export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * Claude Haiku 5.5 has no server-side fallback; the migration guide says not to send the
 * `fallbacks` parameter to it at all (a declined request stays declined either way).
 */
function supportsServerSideFallback(model: string): boolean {
    return !model.startsWith("claude-haiku-5-5");
}

/**
 * In front of the last `fallback` block, only text, earlier `fallback` blocks (the API validates
 * thinking against their positions) and server-run tool calls that carry their result may be
 * sent back; everything else there (thinking, redacted thinking, client tool use, unpaired or
 * unknown blocks) belongs to a declined attempt and must be omitted.
 */
const TOOL_USE_TYPES: ReadonlySet<string> = new Set(["server_tool_use", "mcp_tool_use"]);
const TOOL_RESULT_TYPES: ReadonlySet<string> = new Set([
    "mcp_tool_result",
    "web_search_tool_result",
    "web_fetch_tool_result",
    "code_execution_tool_result",
    "bash_code_execution_tool_result",
    "text_editor_code_execution_tool_result",
    "tool_search_tool_result",
    "advisor_tool_result",
]);

/**
 * Applies the echo rule for turns that contain a `fallback` block; returns the content unchanged
 * (same array) when there is none, so ordinary turns go back byte-identical.
 */
export function echoContent(content: BetaContentBlock[]): BetaContentBlock[] {
    let boundary = -1;
    content.forEach((block, i) => {
        if (block.type === "fallback") boundary = i;
    });
    if (boundary < 0) return content;

    const head = content.slice(0, boundary);
    const requested = new Set<string>();
    const answered = new Set<string>();
    for (const block of head) {
        if (TOOL_USE_TYPES.has(block.type) && "id" in block) requested.add(block.id);
        else if (TOOL_RESULT_TYPES.has(block.type) && "tool_use_id" in block) {
            answered.add(block.tool_use_id);
        }
    }
    const paired = (id: string) => requested.has(id) && answered.has(id);
    const before = head.filter((block) => {
        if (block.type === "text" || block.type === "fallback") return true;
        if (TOOL_USE_TYPES.has(block.type) && "id" in block) return paired(block.id);
        return (
            TOOL_RESULT_TYPES.has(block.type) && "tool_use_id" in block && paired(block.tool_use_id)
        );
    });
    return [...before, ...content.slice(boundary)];
}

function mapStop(reason: BetaMessage["stop_reason"]): LlmStop {
    switch (reason) {
        case "end_turn":
        case "stop_sequence":
            return "end";
        case "tool_use":
            return "tool_use";
        case "max_tokens":
            return "max_tokens";
        case "refusal":
            return "refusal";
        default:
            return "other";
    }
}

/**
 * Top-level usage covers only the attempt that produced the message; after a server-side
 * fallback the per-attempt entries in `iterations` are the full bill.
 */
export function mapUsage(usage: BetaUsage | null | undefined): LlmUsage {
    const iterations = usage?.iterations ?? [];
    if (iterations.some((entry) => entry.type === "fallback_message")) {
        const result: LlmUsage = {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: 1,
        };
        for (const entry of iterations) {
            if (entry.type !== "message" && entry.type !== "fallback_message") continue;
            result.inputTokens += entry.input_tokens ?? 0;
            result.outputTokens += entry.output_tokens ?? 0;
            result.cacheReadTokens += entry.cache_read_input_tokens ?? 0;
            result.cacheWriteTokens += entry.cache_creation_input_tokens ?? 0;
        }
        return result;
    }
    return {
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
        requests: 1,
    };
}

function classifyAnthropicError(error: Error): ClassifiedError | null {
    if (error instanceof Anthropic.APIConnectionTimeoutError) return { type: "timeout" };
    if (error instanceof Anthropic.APIUserAbortError) return { type: "user_abort" };
    if (error instanceof Anthropic.APIConnectionError) return { type: "connection" };
    if (error instanceof Anthropic.CredentialsError) return { type: "missing_credentials" };
    if (error instanceof Anthropic.APIError && typeof error.status === "number") {
        return {
            type: "status",
            status: error.status,
            apiMessage: error.apiMessage,
            overloaded: error instanceof Anthropic.OverloadedError,
            // A 429 for a monthly spend cap is a billing state, not a passing rate limit.
            billing:
                error.errorCode === "enforced_spend_limit_reached" ||
                error.errorCode === "contract_spend_limit_reached",
        };
    }
    return null;
}

function buildTools(options: LlmConversationOptions): BetaTool[] | undefined {
    if (!options.tools || options.tools.length === 0) return undefined;
    return options.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: { ...tool.inputSchema, type: "object" as const },
        strict: true,
    }));
}

class AnthropicConversation implements LlmConversation {
    private readonly messages: BetaMessageParam[] = [];

    constructor(
        private readonly client: Anthropic,
        private readonly config: AnthropicProviderConfig,
        private readonly options: LlmConversationOptions,
        private readonly tools: BetaTool[] | undefined,
    ) {}

    private params(messages: BetaMessageParam[]): CreateParams {
        const { options, config } = this;
        const params: CreateParams = {
            model: config.model,
            max_tokens: options.maxOutputTokens,
            system: [{ type: "text", text: options.system, cache_control: { type: "ephemeral" } }],
            cache_control: { type: "ephemeral" },
            messages,
            output_config: options.output
                ? {
                      effort: options.effort,
                      format: { type: "json_schema", schema: options.output.schema },
                  }
                : { effort: options.effort },
        };
        if (this.tools) params.tools = this.tools;
        if (supportsServerSideFallback(config.model)) {
            params.betas = [SERVER_SIDE_FALLBACK_BETA];
            params.fallbacks = "default";
        }
        return params;
    }

    async send(input: LlmInput, signal?: AbortSignal): Promise<LlmTurn> {
        const userMessage: BetaMessageParam =
            "user" in input
                ? { role: "user", content: input.user }
                : {
                      role: "user",
                      content: input.toolResults.map((result) => ({
                          type: "tool_result" as const,
                          tool_use_id: result.id,
                          content: result.content,
                          is_error: result.isError ?? false,
                      })),
                  };
        const messages = [...this.messages, userMessage];

        let response: BetaMessage;
        try {
            response = await this.client.beta.messages.create(this.params(messages), {
                signal,
                timeout: this.config.timeoutMs ?? requestTimeout(this.options.maxOutputTokens),
            });
        } catch (error) {
            throw toLlmError(error, signal, classifyAnthropicError, [this.config.apiKey]);
        }
        if (!response || !Array.isArray(response.content)) {
            throw new LlmError("invalid_response", "The model returned a malformed response.");
        }

        this.messages.push(userMessage);
        // An empty content array (a refusal before any output) is not a valid assistant turn.
        if (response.content.length > 0) {
            this.messages.push({ role: "assistant", content: echoContent(response.content) });
        }

        const toolCalls: LlmToolCall[] = [];
        let text = "";
        for (const block of response.content) {
            if (block.type === "text") text += block.text;
            else if (block.type === "tool_use") {
                toolCalls.push({ id: block.id, name: block.name, input: block.input });
            }
        }
        return {
            text,
            toolCalls,
            stop: mapStop(response.stop_reason),
            usage: mapUsage(response.usage),
            model: response.model ?? null,
        };
    }
}

export function createAnthropicProvider(config: AnthropicProviderConfig): LlmProvider {
    const client = new Anthropic({
        ...(config.apiKey !== "" ? { apiKey: config.apiKey } : {}),
        ...(config.fetch ? { fetch: config.fetch } : {}),
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        dangerouslyAllowBrowser: config.dangerouslyAllowBrowser ?? false,
        maxRetries: config.maxRetries ?? 2,
    });
    return {
        id: "anthropic",
        model: config.model,
        startConversation(options: LlmConversationOptions): LlmConversation {
            return new AnthropicConversation(client, config, options, buildTools(options));
        },
    };
}
