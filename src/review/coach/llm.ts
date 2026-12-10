import type { LlmEffort, LlmErrorKind, LlmUsage } from "../types";

/**
 * Provider-neutral view of a chat model, small on purpose: the coach only needs "send a user
 * message or tool results, get text and/or tool calls back". Each provider keeps its own native
 * message history behind `LlmConversation`, so provider-specific rules (thinking blocks, tool-call
 * ids, ...) never leak into the coach.
 *
 * Implementations live in `./providers`. Anthropic code and OpenAI-compatible code stay in
 * separate files.
 */

export type JsonSchema = Record<string, unknown>;

export interface LlmTool {
    name: string;
    description: string;
    /** JSON Schema of the arguments; an object schema with `additionalProperties: false`. */
    inputSchema: JsonSchema;
}

export interface LlmToolCall {
    id: string;
    name: string;
    /** Parsed JSON arguments. Not validated: the caller validates before running the tool. */
    input: unknown;
}

export interface LlmToolResult {
    /** Id of the tool call being answered. */
    id: string;
    content: string;
    isError?: boolean;
}

export type LlmStop = "end" | "tool_use" | "max_tokens" | "refusal" | "other";

export interface LlmTurn {
    /** Visible text of the reply ("" when the model only called tools). */
    text: string;
    toolCalls: LlmToolCall[];
    stop: LlmStop;
    /** Usage of this turn only. */
    usage: LlmUsage;
    /** Model that served the turn, when the provider reports it. */
    model: string | null;
}

export interface LlmConversationOptions {
    system: string;
    tools?: LlmTool[];
    /**
     * When set, the final answer must be a JSON object matching this schema. Providers enforce it
     * natively when they can; callers still parse defensively.
     */
    output?: { name: string; schema: JsonSchema };
    effort: LlmEffort;
    maxOutputTokens: number;
}

export type LlmInput = { user: string } | { toolResults: LlmToolResult[] };

export interface LlmConversation {
    /**
     * Sends the next turn and resolves with the model's reply. Rejects with `LlmError`.
     * Calls on one conversation must not overlap.
     */
    send(input: LlmInput, signal?: AbortSignal): Promise<LlmTurn>;
}

export interface LlmProvider {
    readonly id: string;
    readonly model: string;
    startConversation(options: LlmConversationOptions): LlmConversation;
}

/** Errors that make every further request pointless until the configuration changes. */
const FATAL_KINDS: readonly LlmErrorKind[] = ["auth", "permission", "not_found", "bad_request"];

export class LlmError extends Error {
    readonly kind: LlmErrorKind;
    readonly status: number | null;

    constructor(kind: LlmErrorKind, message: string, status: number | null = null) {
        super(message);
        this.name = "LlmError";
        this.kind = kind;
        this.status = status;
    }

    /** True when retrying with the same configuration cannot work. */
    get fatal(): boolean {
        return FATAL_KINDS.includes(this.kind);
    }
}

export function emptyUsage(): LlmUsage {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        requests: 0,
    };
}

export function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
        requests: a.requests + b.requests,
    };
}
