import type { CoachAlternative, CoachComment, CoachTier, GameSummary } from "../types";
import type { JsonSchema } from "./llm";

// No length or count keywords in the schemas: structured-output back ends reject them. The limits
// are applied by the parsers below instead.

export const COMMENT_SCHEMA: JsonSchema = {
    type: "object",
    properties: {
        headline: { type: "string" },
        explanation: { type: "string" },
        alternatives: {
            type: "array",
            items: {
                type: "object",
                properties: { move: { type: "string" }, idea: { type: "string" } },
                required: ["move", "idea"],
                additionalProperties: false,
            },
        },
        concepts: { type: "array", items: { type: "string" } },
    },
    required: ["headline", "explanation", "alternatives", "concepts"],
    additionalProperties: false,
};

export const SUMMARY_SCHEMA: JsonSchema = {
    type: "object",
    properties: {
        summary: { type: "string" },
        takeaways: { type: "array", items: { type: "string" } },
    },
    required: ["summary", "takeaways"],
    additionalProperties: false,
};

const LIMITS = {
    headline: 200,
    fallbackHeadline: 160,
    explanation: 1500,
    idea: 300,
    concept: 40,
    concepts: 3,
    alternatives: { brief: 1, deep: 3 },
    summary: 2000,
    takeaway: 300,
    takeaways: 5,
} as const;

const ELLIPSIS = "…";
const FENCE = /```[\w-]*/g;

/** Whitespace collapsed, markdown code fences removed, "{" -> "(" and "}" -> ")", trimmed. */
export function cleanText(text: string): string {
    return text
        .replace(FENCE, " ")
        .replace(/\{/g, "(")
        .replace(/\}/g, ")")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Removes reasoning and code fences. Local reasoning models are the reason for the three cases:
 * complete blocks, a chat template that emits only the closing tag, and an answer cut off inside
 * the reasoning (nothing after the opening tag can be trusted).
 */
function stripReasoning(text: string): string {
    let out = text.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, " ");
    const closing = /<\/think(?:ing)?>/gi;
    let lastEnd = -1;
    for (const match of out.matchAll(closing)) lastEnd = match.index + match[0].length;
    if (lastEnd >= 0) out = out.slice(lastEnd);
    const opening = /<think(?:ing)?>/i.exec(out);
    if (opening) out = out.slice(0, opening.index);
    return out.replace(FENCE, " ");
}

/** Every balanced top-level `{...}` in `text`, in order. Braces inside JSON strings do not count. */
function topLevelObjects(text: string): string[] {
    const objects: string[] = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (depth === 0) {
            // Quotes in the prose around the object are not JSON strings.
            if (c === "{") {
                depth = 1;
                start = i;
                inString = false;
            }
            continue;
        }
        if (inString) {
            if (escaped) escaped = false;
            else if (c === "\\") escaped = true;
            else if (c === '"') inString = false;
            continue;
        }
        if (c === '"') inString = true;
        else if (c === "{") depth++;
        else if (c === "}") {
            depth--;
            if (depth === 0) objects.push(text.slice(start, i + 1));
        }
    }
    return objects;
}

function parseObject(text: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(text);
        return typeof value === "object" && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

const TERMINATORS = new Set(["。", "！", "？"]);

/**
 * Index just after the first sentence of `text`, or -1 when it is a single sentence. A period
 * after a digit is a move number ("14. e4", "14...Nxe5"), and punctuation followed by a lower-case
 * word ("e4! is strong") does not end the sentence.
 */
function firstSentenceEnd(text: string): number {
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (TERMINATORS.has(c)) return i + 1;
        if (c !== "." && c !== "!" && c !== "?") continue;
        let j = i;
        while (j + 1 < text.length && ".!?".includes(text[j + 1])) j++;
        const next = text[j + 1];
        const numbered = c === "." && i > 0 && /\d/.test(text[i - 1]);
        if (next === undefined) return j + 1;
        if (!/\s/.test(next) || numbered) {
            i = j;
            continue;
        }
        const following = text.slice(j + 1).trimStart()[0];
        if (following === undefined) return j + 1;
        if (following !== following.toUpperCase()) {
            i = j;
            continue;
        }
        return j + 1;
    }
    return -1;
}

function firstSentence(text: string): string {
    const end = firstSentenceEnd(text);
    return end < 0 ? text : text.slice(0, end).trim();
}

/** Cuts `text` to at most `max` characters at a sentence or word boundary and appends "…". */
function limit(text: string, max: number): string {
    if (text.length <= max) return text;
    const room = text.slice(0, max - ELLIPSIS.length);
    let cut = -1;
    for (let end = firstSentenceEnd(room); end > 0 && end <= room.length;) {
        cut = end;
        const rest = firstSentenceEnd(room.slice(end));
        end = rest < 0 ? -1 : end + rest;
    }
    if (cut < room.length / 2) {
        const space = room.lastIndexOf(" ");
        cut = space > 0 ? space : room.length;
    }
    return `${room.slice(0, cut).trimEnd()}${ELLIPSIS}`;
}

function cleanString(value: unknown): string {
    return typeof value === "string" ? cleanText(value) : "";
}

/** "14. e4!" -> "e4", "14...Nxe5+" -> "Nxe5+". */
function normaliseMove(move: string): string {
    return move
        .replace(/^\d+\s*(?:\.+|…)\s*/, "")
        .replace(/[.,;:]+$/, "")
        .replace(/[!?]+$/, "")
        .trim();
}

function coerceAlternatives(value: unknown, tier: CoachTier): CoachAlternative[] {
    if (!Array.isArray(value)) return [];
    const out: CoachAlternative[] = [];
    for (const entry of value) {
        let move: string;
        let idea: string;
        if (typeof entry === "string") {
            move = entry;
            idea = "";
        } else if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
            const record = entry as Record<string, unknown>;
            if (typeof record.move !== "string") continue;
            move = record.move;
            idea = typeof record.idea === "string" ? record.idea : "";
        } else {
            continue;
        }
        const cleanMove = normaliseMove(cleanText(move));
        if (cleanMove === "") continue;
        out.push({ move: cleanMove, idea: limit(cleanText(idea), LIMITS.idea) });
    }
    return out.slice(0, LIMITS.alternatives[tier]);
}

function coerceConcepts(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .map(cleanString)
        .filter((concept) => concept !== "")
        .map((concept) => limit(concept, LIMITS.concept))
        .slice(0, LIMITS.concepts);
}

function commentFromObject(object: Record<string, unknown>, tier: CoachTier): CoachComment | null {
    const headline = cleanString(object.headline);
    const explanation = cleanString(object.explanation);
    if (headline === "" && explanation === "") return null;
    const text = explanation !== "" ? explanation : headline;
    return {
        headline: limit(headline !== "" ? headline : firstSentence(text), LIMITS.headline),
        explanation: limit(text, LIMITS.explanation),
        alternatives: coerceAlternatives(object.alternatives, tier),
        concepts: coerceConcepts(object.concepts),
    };
}

/** The last object of `text` that `convert` accepts: a model that drafts while reasoning puts its final answer last. */
function lastObject<T>(text: string, convert: (object: Record<string, unknown>) => T | null) {
    const objects = topLevelObjects(text);
    for (let i = objects.length - 1; i >= 0; i--) {
        const object = parseObject(objects[i]);
        const value = object ? convert(object) : null;
        if (value !== null) return value;
    }
    return null;
}

/**
 * Prose is only taken as an answer when nothing in it looks like an attempt at the JSON object:
 * a cut-off or malformed object must never be shown to the player as text.
 */
function proseAllowed(stripped: string, keys: string[], plainText: boolean | undefined): boolean {
    if (plainText === false || stripped.includes("{")) return false;
    if (keys.some((key) => stripped.includes(`"${key}"`))) return false;
    // A bare JSON value (an array, a number) is a broken answer, not prose.
    try {
        JSON.parse(stripped);
        return false;
    } catch {
        return true;
    }
}

/**
 * Tolerant parse of a model answer; null when no comment can be recovered.
 * `plainText: false` disables the prose fallback (step 3) — used for answers that were cut off.
 */
export function parseComment(
    text: string,
    tier: CoachTier,
    options?: { plainText?: boolean },
): CoachComment | null {
    const stripped = stripReasoning(text);
    const fromJson = lastObject(stripped, (object) => commentFromObject(object, tier));
    if (fromJson !== null) return fromJson;
    if (!proseAllowed(stripped, ["headline", "explanation"], options?.plainText)) return null;
    const prose = cleanText(stripped);
    if (prose === "") return null;
    const end = firstSentenceEnd(prose);
    const headline = end < 0 ? prose : prose.slice(0, end).trim();
    const rest = end < 0 ? "" : prose.slice(end).trim();
    return {
        headline: limit(headline, LIMITS.fallbackHeadline),
        explanation: limit(rest !== "" ? rest : headline, LIMITS.explanation),
        alternatives: [],
        concepts: [],
    };
}

function summaryFromObject(object: Record<string, unknown>): GameSummary | null {
    const text = cleanString(object.summary);
    if (text === "") return null;
    const takeaways = Array.isArray(object.takeaways)
        ? object.takeaways
              .map(cleanString)
              .filter((takeaway) => takeaway !== "")
              .slice(0, LIMITS.takeaways)
              .map((takeaway) => limit(takeaway, LIMITS.takeaway))
        : [];
    return { text: limit(text, LIMITS.summary), takeaways };
}

/** Same tolerant parse for the game summary; `plainText: false` disables its prose fallback too. */
export function parseSummary(text: string, options?: { plainText?: boolean }): GameSummary | null {
    const stripped = stripReasoning(text);
    const fromJson = lastObject(stripped, summaryFromObject);
    if (fromJson !== null) return fromJson;
    if (!proseAllowed(stripped, ["summary"], options?.plainText)) return null;
    const prose = cleanText(stripped);
    return prose === "" ? null : { text: limit(prose, LIMITS.summary), takeaways: [] };
}
