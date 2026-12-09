import {
    renderMoveDossier,
    renderSummaryDossier,
    type MoveDossier,
    type SummaryDossier,
} from "../dossier";
import { isAbortError } from "../errors";
import type {
    CoachComment,
    CoachOptions,
    CoachTranscript,
    GameSummary,
    LlmUsage,
    ProbeRecord,
} from "../types";
import {
    addUsage,
    emptyUsage,
    LlmError,
    type LlmConversation,
    type LlmInput,
    type LlmProvider,
    type LlmToolCall,
    type LlmToolResult,
    type LlmTurn,
} from "./llm";
import { PROBE_TOOL, parseProbeInput, type ProbeInput, type ProbeOutcome } from "./probe";
import {
    COACH_SYSTEM_PROMPT,
    correctionMessage,
    JSON_RETRY_MESSAGE,
    NO_PROBES_LEFT_MESSAGE,
    probeInputError,
    SUMMARY_SYSTEM_PROMPT,
    summaryCorrectionMessage,
    TRUNCATED_RETRY_MESSAGE,
} from "./prompts";
import { COMMENT_SCHEMA, parseComment, parseSummary, SUMMARY_SCHEMA } from "./schema";
import { checkComment, checkSummary, type CommentCheck, knownMoveTokens } from "./validate";

export interface ExplainArgs {
    provider: LlmProvider;
    dossier: MoveDossier;
    options: CoachOptions;
    /** Runs one engine probe; omit to disable the tool. */
    probe?: (input: ProbeInput) => Promise<ProbeOutcome>;
    signal?: AbortSignal;
}

export interface ExplainResult {
    comment: CoachComment;
    unverified: string[];
    probes: ProbeRecord[];
    /** Sum over all turns. */
    usage: LlmUsage;
    model: string | null;
    transcript: CoachTranscript;
}

/** Turns beyond the probes: the first answer, one retry, and slack for a model that answers a tool result with another call. */
const EXTRA_TURNS = 4;

function abortedError(): LlmError {
    return new LlmError("aborted", "The request was cancelled.");
}

/** Every failure as an `LlmError`; foreign errors never carry their message (it could hold a secret). */
function asLlmError(error: unknown, signal: AbortSignal | undefined): LlmError {
    if (error instanceof LlmError) return error;
    if (signal?.aborted || isAbortError(error)) return abortedError();
    const name = error instanceof Error ? error.name : typeof error;
    return new LlmError("unknown", `Unexpected error while asking the coach (${name}).`);
}

function throwIfAborted(signal: AbortSignal | undefined) {
    if (signal?.aborted) throw abortedError();
}

async function send(
    conversation: LlmConversation,
    input: LlmInput,
    signal: AbortSignal | undefined,
): Promise<LlmTurn> {
    throwIfAborted(signal);
    let turn: LlmTurn;
    try {
        turn = await conversation.send(input, signal);
    } catch (error) {
        throw asLlmError(error, signal);
    }
    throwIfAborted(signal);
    return turn;
}

function start(provider: LlmProvider, options: Parameters<LlmProvider["startConversation"]>[0]) {
    try {
        return provider.startConversation(options);
    } catch (error) {
        throw asLlmError(error, undefined);
    }
}

interface Answer {
    parsed: CoachComment;
    check: CommentCheck;
    text: string;
}

const REFUSAL_MESSAGE = "The model declined to answer.";

/** Rejects with LlmError (kind "aborted" when the signal fired). */
export async function explainMove(args: ExplainArgs): Promise<ExplainResult> {
    const { provider, dossier, options, probe, signal } = args;
    const tier = dossier.tier;
    const toolsOffered = tier === "deep" && probe !== undefined && options.tools;
    throwIfAborted(signal);

    const user = renderMoveDossier(dossier);
    let usage = emptyUsage();
    let model: string | null = null;
    const probes: ProbeRecord[] = [];
    const probeKnown: string[] = [];
    let probesDone = 0;
    let kept: Answer | null = null;
    let retryUsed = false;

    const finish = (answer: Answer): ExplainResult => {
        throwIfAborted(signal);
        const succeeded = probes.filter((record) => record.ok);
        const finalModel = model ?? provider.model;
        return {
            comment: answer.check.comment,
            unverified: answer.check.unverified,
            probes,
            usage,
            model: finalModel,
            transcript: {
                ply: dossier.ply.ply,
                tier,
                system: COACH_SYSTEM_PROMPT,
                user,
                userWithChecks: succeeded.length > 0 ? renderMoveDossier(dossier, succeeded) : null,
                answer: answer.text,
                probes,
                model: finalModel,
                usage,
            },
        };
    };
    // A probe made after the answer was kept can back a move it flagged: check it again against
    // everything the probes have played so far, or the UI warns about a backed move.
    const recheck = (answer: Answer): Answer => ({
        ...answer,
        check: checkComment(answer.parsed, dossier, probeKnown),
    });
    // Once an answer is kept, a later failure only means the correction did not work out: the
    // kept answer is still worth showing. Only an abort always wins.
    const fail = (error: LlmError): ExplainResult => {
        if (error.kind === "aborted" || kept === null) throw error;
        return finish(recheck(kept));
    };

    const answerCall = async (call: LlmToolCall): Promise<LlmToolResult> => {
        if (call.name !== PROBE_TOOL.name || !toolsOffered || probe === undefined) {
            return { id: call.id, content: `Unknown tool "${call.name}".`, isError: true };
        }
        const input = parseProbeInput(call.input);
        if (input === null) {
            return { id: call.id, content: probeInputError(call.input), isError: true };
        }
        if (probesDone >= options.maxProbes) {
            return { id: call.id, content: NO_PROBES_LEFT_MESSAGE, isError: true };
        }
        let outcome: ProbeOutcome;
        try {
            outcome = await probe(input);
        } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw abortedError();
            return { id: call.id, content: "The engine check failed.", isError: true };
        }
        throwIfAborted(signal);
        probes.push(outcome.record);
        // A mistyped move must not burn the budget; the turn limit bounds the loop anyway.
        if (outcome.record.ok) {
            probesDone++;
            probeKnown.push(...outcome.knownMoves);
        }
        return { id: call.id, content: outcome.record.result, isError: !outcome.record.ok };
    };

    const conversation = start(provider, {
        system: COACH_SYSTEM_PROMPT,
        tools: toolsOffered ? [PROBE_TOOL] : undefined,
        output: { name: "move_comment", schema: COMMENT_SCHEMA },
        effort: options.effort[tier],
        maxOutputTokens: options.maxOutputTokens[tier],
    });

    let input: LlmInput = { user };
    const maxTurns = Math.max(0, options.maxProbes) + EXTRA_TURNS;
    for (let turns = 0; turns < maxTurns; turns++) {
        let turn: LlmTurn;
        try {
            turn = await send(conversation, input, signal);
        } catch (error) {
            return fail(asLlmError(error, signal));
        }
        usage = addUsage(usage, turn.usage);
        if (turn.model) model = turn.model;

        if (turn.stop === "refusal") return fail(new LlmError("refusal", REFUSAL_MESSAGE));

        if (turn.toolCalls.length > 0) {
            // The calls of a cut-off turn may be incomplete: never run them.
            if (turn.stop === "max_tokens") {
                return fail(
                    new LlmError("invalid_response", "The model ran out of output tokens."),
                );
            }
            const toolResults: LlmToolResult[] = [];
            for (const call of turn.toolCalls) toolResults.push(await answerCall(call));
            input = { toolResults };
            continue;
        }

        const cutOff = turn.stop === "max_tokens";
        // Prose in reply to the correction is usually chatter about the request ("Understood,
        // here is..."); it must not replace the structured answer that is kept.
        const parsed = parseComment(turn.text, tier, { plainText: !cutOff && kept === null });
        if (parsed === null) {
            if (!retryUsed) {
                retryUsed = true;
                input = { user: cutOff ? TRUNCATED_RETRY_MESSAGE : JSON_RETRY_MESSAGE };
                continue;
            }
            return fail(new LlmError("invalid_response", "The model's answer could not be read."));
        }

        const answer: Answer = {
            parsed,
            check: checkComment(parsed, dossier, probeKnown),
            text: turn.text,
        };
        if (answer.check.unverified.length === 0) return finish(answer);
        if (!retryUsed) {
            kept = answer;
            retryUsed = true;
            input = {
                user: correctionMessage(answer.check.unverified, answer.check.droppedAlternatives),
            };
            continue;
        }
        const previous: Answer | null = kept === null ? null : recheck(kept);
        return finish(
            previous !== null && previous.check.unverified.length < answer.check.unverified.length
                ? previous
                : answer,
        );
    }
    return fail(new LlmError("invalid_response", "The model did not give a final answer."));
}

export interface SummaryResult {
    summary: GameSummary;
    /** Moves named in the summary that are neither moves of the game nor in the request. */
    unverified: string[];
    usage: LlmUsage;
    model: string | null;
    transcript: CoachTranscript;
}

interface SummaryAnswer {
    summary: GameSummary;
    unverified: string[];
    text: string;
}

/** Rejects with LlmError (kind "aborted" when the signal fired). */
export async function summarizeGame(args: {
    provider: LlmProvider;
    dossier: SummaryDossier;
    options: CoachOptions;
    signal?: AbortSignal;
}): Promise<SummaryResult> {
    const { provider, dossier, options, signal } = args;
    throwIfAborted(signal);
    const user = renderSummaryDossier(dossier);
    // The moves of the game, and what the key moments' notes name (the engine's preference or a
    // quoted headline, read loosely). Not the whole request: a player's name is no source of moves.
    const known = [
        ...dossier.knownMoves,
        ...dossier.keyMoments.flatMap((moment) => knownMoveTokens(moment.note ?? "")),
    ];
    const conversation = start(provider, {
        system: SUMMARY_SYSTEM_PROMPT,
        output: { name: "game_summary", schema: SUMMARY_SCHEMA },
        effort: options.effort.summary,
        maxOutputTokens: options.maxOutputTokens.summary,
    });

    let usage = emptyUsage();
    let model: string | null = null;
    let kept: SummaryAnswer | null = null;
    let retryUsed = false;

    const finish = (answer: SummaryAnswer): SummaryResult => {
        throwIfAborted(signal);
        const finalModel = model ?? provider.model;
        return {
            summary: answer.summary,
            unverified: answer.unverified,
            usage,
            model: finalModel,
            transcript: {
                ply: null,
                tier: "summary",
                system: SUMMARY_SYSTEM_PROMPT,
                user,
                userWithChecks: null,
                answer: answer.text,
                probes: [],
                model: finalModel,
                usage,
            },
        };
    };
    // As for a move: once a summary is kept, a failed correction still leaves it worth showing.
    const fail = (error: LlmError): SummaryResult => {
        if (error.kind === "aborted" || kept === null) throw error;
        return finish(kept);
    };

    let input: LlmInput = { user };
    // One retry message at most: for an unreadable answer or for unbacked moves, whichever comes first.
    for (let attempt = 0; attempt < 2; attempt++) {
        let turn: LlmTurn;
        try {
            turn = await send(conversation, input, signal);
        } catch (error) {
            return fail(asLlmError(error, signal));
        }
        usage = addUsage(usage, turn.usage);
        if (turn.model) model = turn.model;
        if (turn.stop === "refusal") return fail(new LlmError("refusal", REFUSAL_MESSAGE));

        const cutOff = turn.stop === "max_tokens";
        if (turn.toolCalls.length > 0) {
            // No tool is offered, but a server that ignores the tool list can still emit a call.
            // Such a turn is not an answer, and the conversation expects the results of its calls
            // before any other message: they are the one retry. A cut-off call cannot be answered.
            if (cutOff) {
                return fail(
                    new LlmError("invalid_response", "The model ran out of output tokens."),
                );
            }
            if (retryUsed) break;
            retryUsed = true;
            input = {
                toolResults: turn.toolCalls.map((call) => ({
                    id: call.id,
                    content: `Unknown tool "${call.name}".`,
                    isError: true,
                })),
            };
            continue;
        }
        const summary = parseSummary(turn.text, { plainText: !cutOff && kept === null });
        if (summary === null) {
            if (retryUsed) break;
            retryUsed = true;
            input = { user: cutOff ? TRUNCATED_RETRY_MESSAGE : JSON_RETRY_MESSAGE };
            continue;
        }

        const answer: SummaryAnswer = {
            summary,
            unverified: checkSummary(summary, known),
            text: turn.text,
        };
        if (answer.unverified.length === 0) return finish(answer);
        if (!retryUsed) {
            kept = answer;
            retryUsed = true;
            input = { user: summaryCorrectionMessage(answer.unverified) };
            continue;
        }
        return finish(
            kept !== null && kept.unverified.length < answer.unverified.length ? kept : answer,
        );
    }
    return fail(new LlmError("invalid_response", "The model's summary could not be read."));
}
