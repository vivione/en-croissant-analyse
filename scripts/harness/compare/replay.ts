import { basename } from "node:path";
import {
    emptyUsage,
    LlmError,
    type LlmConversation,
    type LlmInput,
    type LlmProvider,
    type LlmTurn,
} from "@/review/coach/llm";
import { readJsonLines } from "./layout";

// A model given by its stored answers instead of an endpoint: the answers that
// training/generate.py writes for a model that is not served yet. The coach stage asks it like any
// model, so that the app's own reading and checking of the answer apply, but no request leaves the
// machine.

/** The two files of a replay model (absolute paths). */
export interface ReplayFiles {
    /** JSONL: `id` and `messages`, whose user message is the request text. */
    requests: string;
    /** JSONL: `id` and `answer`, the model's raw text. */
    answers: string;
}

/** A stored answer: the model's raw text, and whether it ended before the length limit. */
export interface StoredAnswer {
    answer: string;
    /** False when the answer hit the length limit (`"finished": false` in the answers file). */
    finished: boolean;
    /** Line of the answers file it comes from, to let the last line win. */
    line: number;
}

/** What the files hold, ready to be looked up by request text. */
export interface ReplayAnswers {
    /** Request text (the user message) -> its ids, in the order of the requests file. */
    idsByRequest: Map<string, string[]>;
    /**
     * Game summary request with its key-moment notes left out -> its ids. A summary request lists
     * the headlines of the comments written in the same run, so a request made by another model
     * (or after another comment failed) differs from this run's only in those notes.
     */
    idsBySummaryShape: Map<string, string[]>;
    /** Id -> stored answer; the last line wins when an id repeats. */
    answerById: Map<string, StoredAnswer>;
    /** The answers file, named in error messages. */
    answersFile: string;
}

/** First line of every game summary request (`renderSummaryDossier`). */
const SUMMARY_HEAD = "GAME SUMMARY REQUEST";
/** First line of the key moments of a summary request. */
const KEY_MOMENTS = "KEY MOMENTS";

/**
 * A game summary request without the notes of its key moments (`- <move> (<side>, ...): <note>`),
 * or null when the text is not a summary request. Everything else (the game, the engine's
 * figures, the language and the reader) must still match.
 */
export function summaryShape(text: string): string | null {
    if (!text.startsWith(`${SUMMARY_HEAD}\n`)) return null;
    const lines = text.split("\n");
    const start = lines.indexOf(KEY_MOMENTS);
    if (start < 0) return null;
    return lines
        .map((line, i) => (i > start ? line.replace(/^(- [^()]*\([^()]*\)): .*$/, "$1") : line))
        .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The content of the first user message, or null. */
function userText(messages: unknown): string | null {
    if (!Array.isArray(messages)) return null;
    const user = messages.find((message) => isRecord(message) && message.role === "user");
    return isRecord(user) && typeof user.content === "string" ? user.content : null;
}

function addId(map: Map<string, string[]>, key: string, id: string): void {
    const ids = map.get(key);
    if (ids === undefined) map.set(key, [id]);
    else if (!ids.includes(id)) ids.push(id);
}

/** Reads both files. Lines that do not parse, or lack the fields used, are skipped. */
export function readReplayAnswers(files: ReplayFiles): ReplayAnswers {
    const idsByRequest = new Map<string, string[]>();
    const idsBySummaryShape = new Map<string, string[]>();
    for (const value of readJsonLines(files.requests)) {
        if (!isRecord(value) || typeof value.id !== "string") continue;
        const text = userText(value.messages);
        if (text === null) continue;
        addId(idsByRequest, text, value.id);
        const shape = summaryShape(text);
        if (shape !== null) addId(idsBySummaryShape, shape, value.id);
    }
    const answerById = new Map<string, StoredAnswer>();
    readJsonLines(files.answers).forEach((value, line) => {
        if (!isRecord(value) || typeof value.id !== "string" || typeof value.answer !== "string") {
            return;
        }
        answerById.set(value.id, {
            answer: value.answer,
            finished: value.finished !== false,
            line,
        });
    });
    return { idsByRequest, idsBySummaryShape, answerById, answersFile: basename(files.answers) };
}

/** The stored answer of these ids; when several have one, the last line of the answers file. */
function answerOf(answers: ReplayAnswers, ids: readonly string[] | undefined): StoredAnswer | null {
    let found: StoredAnswer | null = null;
    for (const id of ids ?? []) {
        const stored = answers.answerById.get(id);
        if (stored !== undefined && (found === null || stored.line > found.line)) found = stored;
    }
    return found;
}

/** The stored answer for a request text, or null. */
export function lookUp(answers: ReplayAnswers, text: string): StoredAnswer | null {
    const exact = answerOf(answers, answers.idsByRequest.get(text));
    if (exact !== null) return exact;
    const shape = summaryShape(text);
    return shape === null ? null : answerOf(answers, answers.idsBySummaryShape.get(shape));
}

/** Number of request texts of the requests file that have a stored answer. */
export function answeredRequests(answers: ReplayAnswers): number {
    let count = 0;
    for (const ids of answers.idsByRequest.values()) if (answerOf(answers, ids) !== null) count++;
    return count;
}

/** Why the request texts of a comparison can differ from those of the requests file. */
const CAUSES =
    "It was probably made from other games or other engine settings (depth, threads, hash; threads 1 for results that repeat), or with another dossier version, language or reader (perspective) than this comparison builds";

/**
 * Why a request has no stored answer. Kind "unknown": not fatal (the model goes on with its other
 * comments) and not transient (the session does not ask again after a pause).
 */
function missingAnswer(answers: ReplayAnswers, text: string): LlmError {
    const ids = answers.idsByRequest.get(text);
    const shape = summaryShape(text);
    const summaryIds = shape === null ? undefined : answers.idsBySummaryShape.get(shape);
    let message: string;
    if (ids !== undefined || summaryIds !== undefined) {
        const list = (ids ?? summaryIds ?? []).map((id) => `"${id}"`).join(", ");
        message = `No stored answer: the requests file has this request (id ${list}), but ${answers.answersFile} has no answer for that id.`;
    } else if (shape !== null) {
        message = `No stored answer for this game summary request: the requests file has no summary request for the same game, engine figures, language and reader (the notes of the key moments are not compared). ${CAUSES}.`;
    } else {
        message = `No stored answer for this request: the requests file has no request with exactly this text. ${CAUSES}, or it is for a move the requests file does not hold.`;
    }
    return new LlmError("unknown", message);
}

class ReplayConversation implements LlmConversation {
    private answer: StoredAnswer | null = null;

    constructor(
        private readonly answers: ReplayAnswers,
        private readonly label: string,
    ) {}

    async send(input: LlmInput, signal?: AbortSignal): Promise<LlmTurn> {
        if (signal?.aborted) throw new LlmError("aborted", "The request was cancelled.");
        // A later turn (the coach's correction, or a retry after an answer it could not read) gets
        // the same answer again: offline there is no second try, so the answer is scored as written.
        if (this.answer === null) {
            if (!("user" in input)) {
                throw new LlmError("unknown", "A stored answer can only answer a request.");
            }
            const answer = lookUp(this.answers, input.user);
            if (answer === null) throw missingAnswer(this.answers, input.user);
            this.answer = answer;
        }
        return {
            text: this.answer.answer,
            toolCalls: [],
            // An answer that hit the length limit is read as a live one would be: cut off.
            stop: this.answer.finished ? "end" : "max_tokens",
            usage: emptyUsage(),
            model: this.label,
        };
    }
}

/** A provider that answers from the stored answers and never makes a network request. */
export function createReplayProvider(label: string, answers: ReplayAnswers): LlmProvider {
    return {
        id: "replay",
        model: label,
        startConversation: () => new ReplayConversation(answers, label),
    };
}
