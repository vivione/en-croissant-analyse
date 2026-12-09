import type { LlmProvider } from "../llm";
import { createAnthropicProvider } from "./anthropic";
import { type OpenAICapabilities, createOpenAICompatibleProvider } from "./openaiCompatible";

export type LlmProviderConfig =
    | { provider: "anthropic"; apiKey: string; model: string }
    | {
          provider: "openai-compatible";
          apiKey: string;
          baseURL: string;
          model: string;
          temperature?: number;
          maxOutputTokens?: number;
      };

export interface ProviderDeps {
    fetch?: typeof fetch;
    dangerouslyAllowBrowser?: boolean;
}

export function createLlmProvider(config: LlmProviderConfig, deps: ProviderDeps = {}): LlmProvider {
    if (config.provider === "anthropic") {
        return createAnthropicProvider({
            apiKey: config.apiKey,
            model: config.model,
            fetch: deps.fetch,
            dangerouslyAllowBrowser: deps.dangerouslyAllowBrowser,
        });
    }
    return createOpenAICompatibleProvider({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        model: config.model,
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
        fetch: deps.fetch,
        dangerouslyAllowBrowser: deps.dangerouslyAllowBrowser,
    });
}

export interface ProviderTestResult {
    model: string | null;
    text: string;
    /** Whether the answer came back as the requested JSON object. */
    structured: boolean;
    /** What an OpenAI-compatible server accepted (null for Anthropic). */
    capabilities: OpenAICapabilities | null;
}

function isStructured(text: string): boolean {
    try {
        const value: unknown = JSON.parse(text);
        return (
            value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            typeof (value as Record<string, unknown>).ok === "string"
        );
    } catch {
        return false;
    }
}

function capabilitiesOf(provider: LlmProvider): OpenAICapabilities | null {
    if (!("capabilities" in provider)) return null;
    const caps = (provider as { capabilities: unknown }).capabilities;
    return caps !== null && typeof caps === "object" ? { ...(caps as OpenAICapabilities) } : null;
}

/**
 * One tiny round trip with the same kind of request a review sends (structured output and a
 * tool), so that a server rejecting either fails here instead of on every move. Rejects with
 * `LlmError`.
 */
export async function testProvider(
    provider: LlmProvider,
    signal?: AbortSignal,
): Promise<ProviderTestResult> {
    const conversation = provider.startConversation({
        system: "You are a connection test.",
        effort: "low",
        maxOutputTokens: 1024,
        output: {
            name: "connection_test",
            schema: {
                type: "object",
                properties: { ok: { type: "string" } },
                required: ["ok"],
                additionalProperties: false,
            },
        },
        tools: [
            {
                name: "connection_test_tool",
                description: "Not used. It is only here to check that tools are accepted.",
                inputSchema: {
                    type: "object",
                    properties: { value: { type: "string" } },
                    required: ["value"],
                    additionalProperties: false,
                },
            },
        ],
    });
    const turn = await conversation.send(
        { user: 'Reply with the JSON object {"ok": "yes"}. Do not call the tool.' },
        signal,
    );
    const text = turn.toolCalls.length > 0 ? "" : turn.text;
    return {
        model: turn.model,
        text,
        structured: isStructured(text),
        capabilities: capabilitiesOf(provider),
    };
}

export { ANTHROPIC_MODELS, DEFAULT_ANTHROPIC_MODEL } from "./models";
export { listOpenAICompatibleModels } from "./openaiCompatible";
export type { OpenAICapabilities } from "./openaiCompatible";
