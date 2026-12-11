import { appendFileSync, mkdirSync } from "node:fs";
import { requestTimeout } from "@/review/coach/providers/errors";
import type { CoachComment } from "@/review/types";
import type { CostMeter } from "../compare/cost";
import { errorSnippet, instrumentedFetch, responseFacts } from "../compare/telemetry";
import type { CheckerConfig } from "./config";
import { datasetPaths, type WrongClaim } from "./layout";

// One checker: a model that reads the writer's request and comment and lists the wrong claims.

/** The checker's instructions; the one place to change them. */
export function checkerRubric(language: string): string {
    return `You are a strong chess coach and a meticulous fact-checker. Below is a request that a writer received about one move of a chess game: a dossier of facts computed by the Stockfish engine and from the board. The writer had to explain the move in ${language} using only those facts. After the request comes the writer's comment.

List the statements of the comment that are WRONG: statements that contradict the request or the position. Typical cases: it says a move wins or loses material when the request's Material line or the engine line shows otherwise; it names a threat, attack, defence, pin, fork or capture that does not exist on the board (check with the FEN and the piece lists; check twice before you call something wrong); it says a piece is undefended when the request shows a defender; it gives a lost defence as the cause when the request shows the capture was already possible before the move; it gets the side, the piece or the square wrong, or the colour of a bishop's squares, or calls a square central or on the edge of the board when it is not; it misreads who is better: in particular it calls the position equal, balanced or level although the words after the evaluation in the request say that one side is clearly better or winning, and note that "material afterwards: level" at the end of an engine line and "Material is level" are about material only; it praises the move played although the engine grades it an inaccuracy, a mistake, a miss or a blunder, or blames a move the engine grades best; it describes an alternative move in a way its engine line or its "What ... does" line contradicts (it says the move attacks, defends, controls or prevents something that neither line shows), or presents as an improvement an alternative that the request marks as about the same as or worse than the move played. General advice that is true of the position is not wrong. Be strict and fair.

Answer with one JSON object: {"wrong_claims": [{"quote": "...", "why": "..."}]} with an empty "wrong_claims" list when nothing in the comment is wrong.`;
}

export const VERDICT_SCHEMA = {
    type: "object",
    properties: {
        wrong_claims: {
            type: "array",
            items: {
                type: "object",
                properties: { quote: { type: "string" }, why: { type: "string" } },
                required: ["quote", "why"],
                additionalProperties: false,
            },
        },
    },
    required: ["wrong_claims"],
    additionalProperties: false,
} as const;

/** The parsed comment as the checker reads it: one field per line. */
export function renderComment(comment: CoachComment): string {
    const lines = [`Headline: ${comment.headline}`, `Explanation: ${comment.explanation}`];
    for (const alt of comment.alternatives) lines.push(`Instead: ${alt.move} - ${alt.idea}`);
    if (comment.concepts.length > 0) lines.push(`Concepts: ${comment.concepts.join(", ")}`);
    return lines.join("\n");
}

export function checkerUser(request: string, comment: CoachComment): string {
    return `THE REQUEST THE WRITER RECEIVED\n\n${request}\n\nTHE WRITER'S COMMENT\n\n${renderComment(comment)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The wrong claims of a checker's answer, or null when the answer is not the JSON asked for. Text
 * around the object (a code fence, a sentence before it) is ignored.
 */
export function parseVerdict(text: string): WrongClaim[] | null {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < start) return null;
    let value: unknown;
    try {
        value = JSON.parse(text.slice(start, end + 1));
    } catch {
        return null;
    }
    if (!isRecord(value) || !Array.isArray(value.wrong_claims)) return null;
    const claims: WrongClaim[] = [];
    for (const claim of value.wrong_claims) {
        if (!isRecord(claim) || typeof claim.quote !== "string" || typeof claim.why !== "string") {
            return null;
        }
        claims.push({ quote: claim.quote, why: claim.why });
    }
    return claims;
}

/** A 400 that refuses the answer format: the checker goes on without `response_format`. */
export function rejectsStructuredOutput(status: number, message: string): boolean {
    return status === 400 && /response_format|json_schema|structured output/i.test(message);
}

const RETRY_STATUSES = new Set([408, 409, 425, 429]);
const FATAL_STATUSES = new Set([400, 401, 402, 403, 404]);
/** Pauses before the second and the third attempt. */
export const RETRY_PAUSES_MS = [2000, 8000];

export interface CheckRequest {
    game: string;
    language: string;
    /** The user message of the writer's dataset record. */
    request: string;
    comment: CoachComment;
}

export type CheckOutcome =
    | { kind: "verdict"; wrongClaims: WrongClaim[] }
    /** No verdict: the check is tried again on the next run. */
    | { kind: "failed"; reason: string }
    /** The checker is stopped for this run. */
    | { kind: "fatal"; reason: string }
    /** The budget was reached before a retry could start: no verdict, tried again next run. */
    | { kind: "budget" };

export interface CheckerOptions {
    config: CheckerConfig;
    baseURL: string;
    apiKey: string;
    out: string;
    meter: CostMeter;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    /** How long one request may take; by default scaled to the output cap like the writer's. */
    timeoutMs?: number;
}

type Attempt =
    | { kind: "verdict"; wrongClaims: WrongClaim[] }
    | { kind: "retry"; reason: string }
    | { kind: "schema" }
    | { kind: "failed"; reason: string }
    | { kind: "fatal"; reason: string };

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One checker model; shared by every concurrent check, so that a stop or a fallback holds for all. */
export class Checker {
    /** Off once the server has refused `response_format` for this checker. */
    structured = true;
    /** Why the checker was stopped for this run, or null. */
    stopped: string | null = null;
    private readonly requestsPath: string;

    constructor(private readonly options: CheckerOptions) {
        this.requestsPath = datasetPaths.checkRequests(options.out, options.config.label);
        mkdirSync(datasetPaths.checker(options.out, options.config.label), { recursive: true });
    }

    get label(): string {
        return this.options.config.label;
    }

    body(request: CheckRequest): Record<string, unknown> {
        return {
            model: this.options.config.model,
            messages: [
                { role: "system", content: checkerRubric(request.language) },
                { role: "user", content: checkerUser(request.request, request.comment) },
            ],
            max_tokens: this.options.config.maxOutputTokens,
            ...(this.structured
                ? {
                      response_format: {
                          type: "json_schema",
                          json_schema: { name: "verdict", strict: true, schema: VERDICT_SCHEMA },
                      },
                  }
                : {}),
        };
    }

    async check(request: CheckRequest): Promise<CheckOutcome> {
        const pause = this.options.sleep ?? sleep;
        let attempts = 0;
        let last = "no attempt";
        while (attempts < RETRY_PAUSES_MS.length + 1) {
            if (this.stopped !== null) return { kind: "fatal", reason: this.stopped };
            // A retry or the re-send without the format is a new paid request.
            if (this.options.meter.reached) return { kind: "budget" };
            const outcome = await this.attempt(request);
            if (outcome.kind === "schema") {
                // Not counted as an attempt: the same request goes again without the format.
                this.structured = false;
                continue;
            }
            if (outcome.kind === "fatal") {
                this.stopped ??= outcome.reason;
                return outcome;
            }
            if (outcome.kind !== "retry") return outcome;
            last = outcome.reason;
            attempts++;
            if (attempts <= RETRY_PAUSES_MS.length) await pause(RETRY_PAUSES_MS[attempts - 1]);
        }
        return { kind: "failed", reason: `${attempts} attempts failed, the last: ${last}` };
    }

    private async attempt(request: CheckRequest): Promise<Attempt> {
        const { config, apiKey } = this.options;
        // One fetch per request: checks run at the same time, each with its own context.
        const send = instrumentedFetch({
            base: this.options.fetch,
            extraBody: config.extraBody,
            prices: { inputPrice: config.inputPrice, outputPrice: config.outputPrice },
            context: () => ({ game: request.game, language: request.language }),
            secrets: [apiKey],
            onRecord: (record) => {
                appendFileSync(this.requestsPath, `${JSON.stringify(record)}\n`);
                this.options.meter.add(record.cost);
            },
        });
        const structured = this.structured;
        const timeoutMs =
            this.options.timeoutMs ?? requestTimeout(this.options.config.maxOutputTokens);
        let response: Response;
        try {
            response = await send(`${this.options.baseURL.replace(/\/+$/, "")}/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify(this.body(request)),
                // A server that never answers must not hold a check slot for ever.
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            if (error instanceof Error && error.name === "TimeoutError") {
                return { kind: "retry", reason: `no answer within ${timeoutMs / 1000} s` };
            }
            const message = error instanceof Error ? error.message : String(error);
            return { kind: "retry", reason: `network: ${errorSnippet(message, [apiKey])}` };
        }
        const text = await response.text().catch(() => "");
        let body: unknown = null;
        try {
            body = JSON.parse(text);
        } catch {
            body = null;
        }
        const facts = responseFacts(body, text);
        if (!response.ok) {
            const message = errorSnippet(facts.error ?? "", [apiKey]);
            const reason = `HTTP ${response.status}${message === "" ? "" : `: ${message}`}`;
            // The whole message: the snippet is cut and may end before the field it names.
            if (structured && rejectsStructuredOutput(response.status, facts.error ?? "")) {
                return { kind: "schema" };
            }
            if (FATAL_STATUSES.has(response.status)) return { kind: "fatal", reason };
            if (RETRY_STATUSES.has(response.status) || response.status >= 500) {
                return { kind: "retry", reason };
            }
            return { kind: "failed", reason };
        }
        if (facts.finishReason === "length") {
            return { kind: "retry", reason: "the answer was cut at the length cap" };
        }
        const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
        const message = isRecord(choices[0]) ? choices[0].message : null;
        const content = isRecord(message) ? message.content : null;
        const claims = typeof content === "string" ? parseVerdict(content) : null;
        if (claims === null)
            return { kind: "retry", reason: "the answer is not the JSON asked for" };
        return { kind: "verdict", wrongClaims: claims };
    }
}
