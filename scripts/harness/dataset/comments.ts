import { isDeepStrictEqual } from "node:util";
import type { CoachComment } from "@/review/types";
import type { AnalysedGame } from "../compare/engineStage";
import { paths, readJsonLines, readRunFile } from "../compare/layout";
import { answerHash } from "./layout";
import type { Selection } from "./select";

// The chosen comments as the writer left them on disk: the run file holds the comment as the app
// keeps it, the dataset file the exact request it was made of.

export interface ChatMessage {
    role: string;
    content: string;
}

/** The fields of a writer dataset record that the training set keeps. */
export interface WriterRecord {
    id: string;
    tier: string;
    classification: string | null;
    model: string | null;
    dossierVersion: number;
    unverified: string[];
    messages: ChatMessage[];
}

export interface WrittenComment {
    state: "written";
    id: string;
    game: string;
    ply: number;
    language: string;
    heldOut: boolean;
    record: WriterRecord;
    comment: CoachComment;
    /** `comment` as the assistant text that is checked and trained on: see `canonicalAnswer`. */
    target: string;
    /** The writer's raw answer says something else than `target` (see `tidiedByApp`). */
    tidied: boolean;
    /** The moves the app's check found nothing to back. */
    unverified: string[];
    /** The hash of `target`: a verdict holds for the text that is trained on. */
    answerHash: string;
}

export type ChosenComment =
    | WrittenComment
    | {
          /** "failed": the writer's last try ended in an error; "missing": no try finished. */
          state: "failed" | "missing";
          id: string;
          game: string;
          ply: number;
          language: string;
          heldOut: boolean;
      };

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWriterRecord(value: unknown): value is WriterRecord {
    return (
        isRecord(value) &&
        typeof value.id === "string" &&
        Array.isArray(value.messages) &&
        value.messages.length === 3 &&
        value.messages.every((message) => isRecord(message) && typeof message.content === "string")
    );
}

/** The comment as one object, keys in the order of `COMMENT_SCHEMA`, nothing else. */
function answerObject(comment: CoachComment) {
    return {
        headline: comment.headline,
        explanation: comment.explanation,
        alternatives: comment.alternatives.map(({ move, idea }) => ({ move, idea })),
        concepts: comment.concepts,
    };
}

/**
 * The assistant text of a training line: the comment as the app keeps it (text cleaned and cut
 * to its limits, alternatives its check removed gone), so that the trained text is exactly what
 * the checkers read. `parseComment` reads it back to the same comment: "<" is written `\u003c`,
 * because the app cuts reasoning tags such as `<think>` from the raw text before it reads the
 * JSON, and a comment may hold one that came JSON-escaped in the writer's answer.
 */
export function canonicalAnswer(comment: CoachComment): string {
    return JSON.stringify(answerObject(comment)).replace(/</g, "\\u003c");
}

/**
 * Whether the app changed the substance of the writer's answer: the raw answer, read as JSON, is
 * not the comment it kept. An answer that is not plain JSON (prose, a code fence, a draft before
 * the object) counts as changed.
 */
export function tidiedByApp(answer: string, comment: CoachComment): boolean {
    try {
        return !isDeepStrictEqual(JSON.parse(answer), answerObject(comment));
    } catch {
        return true;
    }
}

/** Every chosen comment of the selection, in game order then ply order. */
export function chosenComments(
    out: string,
    writerLabel: string,
    games: readonly AnalysedGame[],
    selection: Selection,
): ChosenComment[] {
    const records = new Map<string, Map<string, WriterRecord>>();
    const recordsOf = (language: string) => {
        let byId = records.get(language);
        if (byId === undefined) {
            byId = new Map();
            for (const value of readJsonLines(paths.dataset(out, writerLabel, language))) {
                if (isWriterRecord(value)) byId.set(value.id, value);
            }
            records.set(language, byId);
        }
        return byId;
    };
    const comments: ChosenComment[] = [];
    // Code-unit order, not the locale's: the files come out the same on every machine.
    const sorted = [...games].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const game of sorted) {
        const choice = selection.games[game.name];
        if (choice === undefined) continue;
        const { language, heldOut } = choice;
        const file = readRunFile(paths.run(out, writerLabel, language, game.name), game.engine);
        const run = file.state === "ok" ? file.result : null;
        for (const ply of choice.plies) {
            const id = `${game.engine.game.key}:${ply}`;
            const base = { id, game: game.name, ply, language, heldOut };
            const entry = run?.coach[ply] ?? null;
            const record = recordsOf(language).get(id);
            if (entry?.status === "done" && entry.comment !== null && record !== undefined) {
                const target = canonicalAnswer(entry.comment);
                comments.push({
                    ...base,
                    state: "written",
                    record,
                    comment: entry.comment,
                    target,
                    tidied: tidiedByApp(record.messages[2].content, entry.comment),
                    unverified: entry.unverified,
                    answerHash: answerHash(target),
                });
            } else {
                comments.push({ ...base, state: entry?.status === "error" ? "failed" : "missing" });
            }
        }
    }
    return comments;
}
