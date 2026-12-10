import type { LlmErrorKind } from "../../types";
import { LlmError } from "../llm";

/**
 * Per-request timeout for a non-streaming call that may produce `maxOutputTokens` tokens
 * (thinking included). The Anthropic SDK estimates one hour per 128 000 output tokens; a minute
 * of margin is added and two minutes is the floor.
 */
export function requestTimeout(maxOutputTokens: number): number {
    return Math.max(120_000, Math.ceil((maxOutputTokens / 128_000) * 3_600_000) + 60_000);
}

/** What a provider-specific classifier knows about an error thrown by its SDK. */
export type ClassifiedError =
    /** The SDK's own request timer fired. */
    | { type: "timeout" }
    /** The SDK reports that the caller aborted. */
    | { type: "user_abort" }
    /** The request never got an HTTP response. */
    | { type: "connection" }
    /** The SDK found no credential to send, so no request was made. */
    | { type: "missing_credentials" }
    | {
          type: "status";
          status: number;
          /** The API's own error message, when the response carried one. */
          apiMessage: string | null;
          /** The SDK identified an overload independently of the status. */
          overloaded?: boolean;
          /** A quota or spend limit, reported with a status that would otherwise mean something else. */
          billing?: boolean;
      };

export type ErrorClassifier = (error: Error) => ClassifiedError | null;

const BILLING = "The account has a billing or credit problem.";
const SCOPE_REFUSED = "not allowed on the configured scope";
const TRANSPORT_CANCELLED = "Request cancelled";

/** The error and every error reachable through its `cause` chain (cycle-safe). */
function causeChain(error: Error): Error[] {
    const chain: Error[] = [];
    let current: unknown = error;
    while (current instanceof Error && !chain.includes(current)) {
        chain.push(current);
        current = current.cause;
    }
    if (typeof current === "string") chain.push(new Error(current));
    return chain;
}

/** Removes every non-empty secret from `text`. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
    let result = text;
    for (const secret of secrets) {
        if (secret.length > 0) result = result.split(secret).join("[redacted]");
    }
    return result;
}

function withDetail(sentence: string, detail: string | null): string {
    const trimmed = detail?.trim();
    return trimmed ? `${sentence} (${trimmed})` : sentence;
}

function kindForStatus(status: number, classified: { overloaded?: boolean; billing?: boolean }) {
    if (classified.billing) return { kind: "permission" as const, text: BILLING };
    if (classified.overloaded || status === 529) {
        return { kind: "overloaded" as const, text: "The model is overloaded. Try again later." };
    }
    switch (status) {
        case 401:
            return { kind: "auth" as const, text: "The API key was rejected." };
        case 402:
            return { kind: "permission" as const, text: BILLING };
        case 403:
            return {
                kind: "permission" as const,
                text: "This API key is not allowed to make this request.",
            };
        case 404:
            return {
                kind: "not_found" as const,
                text: "The model or endpoint was not found. Check the model name.",
            };
        case 408:
            return { kind: "timeout" as const, text: "The server timed out." };
        case 429:
            return { kind: "rate_limit" as const, text: "Rate limit reached. Try again later." };
    }
    if (status >= 400 && status < 500) {
        return { kind: "bad_request" as const, text: "The server rejected the request." };
    }
    return { kind: "unknown" as const, text: `The server returned an error (HTTP ${status}).` };
}

/**
 * Maps anything thrown while calling an LLM SDK to an `LlmError`. The order matters: a caller
 * abort wins over every other reading, because an abort while the response body is read surfaces
 * from some transports as a bare string rather than as an SDK error.
 *
 * `secrets` (the API key) are removed from every message that is produced.
 */
export function toLlmError(
    error: unknown,
    signal: AbortSignal | undefined,
    classify: ErrorClassifier,
    secrets: readonly string[] = [],
): LlmError {
    if (error instanceof LlmError) return error;
    const make = (kind: LlmErrorKind, message: string, status: number | null = null) =>
        new LlmError(kind, scrubSecrets(message, secrets), status);

    if (signal?.aborted) return make("aborted", "The request was cancelled.");

    const err = error instanceof Error ? error : new Error(String(error));
    const chain = causeChain(err);

    if (chain.some((e) => e.message.includes(SCOPE_REFUSED))) {
        return make(
            "permission",
            "The app is not allowed to contact this address. Check the base URL in the AI coach settings.",
        );
    }

    const classified = classify(err);
    if (classified?.type === "timeout") {
        return make("timeout", "The request timed out.");
    }
    if (
        classified?.type === "connection" &&
        chain.slice(1).some((e) => e.message === TRANSPORT_CANCELLED)
    ) {
        // The SDK's own timer aborted the transport; Tauri's fetch reports that as a plain
        // "Request cancelled" error, which the SDK cannot tell apart from a dropped connection.
        return make("timeout", "The request timed out.");
    }
    if (classified?.type === "user_abort") return make("aborted", "The request was cancelled.");
    if (classified?.type === "missing_credentials") {
        return make("auth", "No API key is set. Enter one in the AI coach settings.");
    }
    if (classified?.type === "connection") {
        return make("network", withDetail("Could not reach the server.", err.message));
    }
    if (classified?.type === "status") {
        const { kind, text } = kindForStatus(classified.status, classified);
        return make(kind, withDetail(text, classified.apiMessage), classified.status);
    }
    return make("unknown", withDetail("Unexpected error from the model provider.", err.message));
}
