import { type Prices, requestCost } from "./cost";

/** The game run a request belongs to. */
export interface RequestContext {
    game: string;
    language: string;
}

/** One line of `requests.jsonl`. Never holds headers, keys or request bodies. */
export interface RequestRecord {
    time: string;
    game: string;
    language: string;
    /** HTTP status; null when no response came back (network error, cancelled). */
    status: number | null;
    ms: number;
    /** The server's "provider" field, when it sends one (gateways name the backend there). */
    provider: string | null;
    model: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    reasoningTokens: number | null;
    /** Server-reported, else computed from the config's prices, else null. */
    cost: number | null;
    finishReason: string | null;
    /** First 200 characters of the error message, for failures. */
    error?: string;
}

const ERROR_LENGTH = 200;

export function isChatRequest(url: string, method: string): boolean {
    if (method.toUpperCase() !== "POST") return false;
    try {
        return new URL(url).pathname.endsWith("/chat/completions");
    } catch {
        return url.endsWith("/chat/completions");
    }
}

/**
 * Adds the fields of `extra` that the body does not already have. A body that is not a JSON
 * object comes back unchanged.
 */
export function mergeChatBody(body: string, extra: Record<string, unknown> | undefined): string {
    if (extra === undefined || Object.keys(extra).length === 0) return body;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return body;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    const merged: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
    for (const [key, value] of Object.entries(extra)) {
        if (!(key in merged)) merged[key] = value;
    }
    return JSON.stringify(merged);
}

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
    return typeof value === "string" && value !== "" ? value : null;
}

export interface ResponseFacts {
    provider: string | null;
    model: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    reasoningTokens: number | null;
    serverCost: number | null;
    finishReason: string | null;
    error: string | null;
}

/** What the telemetry keeps from a response body (parsed JSON, or raw text when it is not JSON). */
export function responseFacts(body: unknown, rawText: string): ResponseFacts {
    const json = record(body);
    const usage = record(json?.usage);
    const details = record(usage?.completion_tokens_details);
    const choices = Array.isArray(json?.choices) ? json.choices : [];
    const error = json?.error;
    const errorText =
        typeof error === "string"
            ? error
            : (stringOrNull(record(error)?.message) ?? stringOrNull(json?.message));
    return {
        provider: stringOrNull(json?.provider),
        model: stringOrNull(json?.model),
        promptTokens: numberOrNull(usage?.prompt_tokens),
        completionTokens: numberOrNull(usage?.completion_tokens),
        reasoningTokens: numberOrNull(details?.reasoning_tokens),
        serverCost: numberOrNull(usage?.cost),
        finishReason: stringOrNull(record(choices[0])?.finish_reason),
        error: errorText ?? (json === null && rawText !== "" ? rawText : null),
    };
}

/** Cuts an error message for the telemetry and blanks out any secret it echoes. */
export function errorSnippet(message: string, secrets: readonly string[]): string {
    let text = message;
    for (const secret of secrets) {
        if (secret.length >= 4) text = text.split(secret).join("***");
    }
    return text.replace(/\s+/g, " ").trim().slice(0, ERROR_LENGTH);
}

export interface InstrumentOptions {
    base?: typeof fetch;
    extraBody?: Record<string, unknown>;
    prices: Prices;
    /** The game run the next request belongs to. */
    context: () => RequestContext;
    onRecord: (record: RequestRecord) => void;
    /** Values that must never appear in the telemetry (the API key). */
    secrets: readonly string[];
    now?: () => number;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
}

function requestMethod(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): string {
    if (init?.method) return init.method;
    return typeof input === "object" && !(input instanceof URL) ? input.method : "GET";
}

/**
 * The chat request with `extraBody` merged into its body, wherever the body is (in `init`, or in
 * a Request object). A body that cannot be read as text is refused rather than sent without the
 * extra fields: the comparison would otherwise run silently with reasoning on or an unpinned host.
 */
async function withExtraBody(
    input: Parameters<typeof fetch>[0],
    init: RequestInit | undefined,
    extra: Record<string, unknown> | undefined,
): Promise<[Parameters<typeof fetch>[0], RequestInit | undefined]> {
    if (extra === undefined || Object.keys(extra).length === 0) return [input, init];
    if (init?.body !== undefined && init.body !== null) {
        if (typeof init.body !== "string") {
            throw new TypeError(
                "extraBody cannot be merged into a chat request body that is not text",
            );
        }
        return [input, { ...init, body: mergeChatBody(init.body, extra) }];
    }
    if (input instanceof Request) {
        const body = await input.clone().text();
        return [new Request(input, { body: mergeChatBody(body, extra) }), init];
    }
    return [input, init];
}

/**
 * The fetch handed to the provider: merges `extraBody` into chat completion requests, times them
 * and reports one `RequestRecord` each. Other requests pass through untouched.
 */
export function instrumentedFetch(options: InstrumentOptions): typeof fetch {
    const base = options.base ?? globalThis.fetch;
    const now = options.now ?? (() => performance.now());
    return async (input, init) => {
        const url = requestUrl(input);
        if (!isChatRequest(url, requestMethod(input, init))) return base(input, init);
        const [sentInput, sentInit] = await withExtraBody(input, init, options.extraBody);
        const context = options.context();
        const started = now();
        const finish = (status: number | null, facts: ResponseFacts | null, failure?: string) => {
            const tokens = {
                promptTokens: facts?.promptTokens ?? null,
                completionTokens: facts?.completionTokens ?? null,
            };
            const entry: RequestRecord = {
                time: new Date().toISOString(),
                game: context.game,
                language: context.language,
                status,
                ms: Math.round(now() - started),
                provider: facts?.provider ?? null,
                model: facts?.model ?? null,
                ...tokens,
                reasoningTokens: facts?.reasoningTokens ?? null,
                cost: requestCost(facts?.serverCost ?? null, tokens, options.prices),
                finishReason: facts?.finishReason ?? null,
            };
            if (failure !== undefined) entry.error = errorSnippet(failure, options.secrets);
            options.onRecord(entry);
        };
        let response: Response;
        try {
            response = await base(sentInput, sentInit);
        } catch (error) {
            const message = error instanceof Error ? `${error.name}: ${error.message}` : "failed";
            finish(null, null, message);
            throw error;
        }
        let text = "";
        try {
            text = await response.clone().text();
        } catch {
            // The body could not be read (the request was cancelled half-way): no facts.
        }
        let body: unknown = null;
        try {
            body = JSON.parse(text);
        } catch {
            body = null;
        }
        const facts = responseFacts(body, text);
        if (response.ok) finish(response.status, facts);
        else finish(response.status, facts, facts.error ?? `HTTP ${response.status}`);
        return response;
    };
}
