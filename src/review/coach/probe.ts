import type { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import type { NormalMove } from "chessops/types";
import { makeUci } from "chessops/util";
import { z } from "zod";
import { isAbortError, ReviewAbortError } from "../errors";
import { describeMaterial, describeTerminal, sideName } from "../features";
import {
    convertLines,
    getPly,
    legalMoves,
    mainlineUci,
    parsePosition,
    positionFen,
    terminalOf,
} from "../game";
import { annotateLine, formatLine, numberedLine } from "../lines";
import { countMaterial, passTurn } from "../material";
import { formatEval, winChanceFor } from "../score";
import type {
    Color,
    EngineLimit,
    EngineQuery,
    PositionAnalysis,
    ProbeRecord,
    ReviewEngine,
    ReviewGame,
    ReviewLine,
} from "../types";
import type { LlmTool } from "./llm";
import { PROBE_TOOL_DESCRIPTION } from "./prompts";

export const MAX_PROBE_MOVES = 16;
/** Plies of the engine's continuation shown in a probe result. */
const CONTINUATION_PLIES = 8;
const MAX_LISTED_LEGAL = 40;

export const PROBE_TOOL: LlmTool = {
    name: "stockfish_probe",
    description: PROBE_TOOL_DESCRIPTION,
    inputSchema: {
        type: "object",
        properties: {
            from: { type: "string", enum: ["before", "after"] },
            moves: { type: "array", items: { type: "string" } },
        },
        required: ["from", "moves"],
        additionalProperties: false,
    },
};

export interface ProbeInput {
    from: "before" | "after";
    moves: string[];
}

/**
 * "14...Nxe5 15. dxe5" and the dossier's own "14... Nxe5 15. dxe5" -> ["Nxe5", "dxe5"]: small
 * models often send the moves as one string. A bare number token ("14...") strips to nothing.
 */
function splitMoveString(text: string): string[] {
    return text
        .split(/[\s,]+/)
        .map((token) => token.replace(/^\d+(?:\.+|…)/, ""))
        .filter((token) => token !== "");
}

const PROBE_INPUT = z.object({
    from: z.enum(["before", "after"]),
    moves: z.union([
        z.array(z.string()).max(MAX_PROBE_MOVES),
        z.string().transform(splitMoveString).pipe(z.array(z.string()).max(MAX_PROBE_MOVES)),
    ]),
});

export function parseProbeInput(input: unknown): ProbeInput | null {
    const parsed = PROBE_INPUT.safeParse(input);
    return parsed.success ? { from: parsed.data.from, moves: parsed.data.moves } : null;
}

export interface ProbeContext {
    game: ReviewGame;
    ply: number;
    positions: (PositionAnalysis | null)[];
    engine: ReviewEngine;
    limit: EngineLimit;
    signal?: AbortSignal;
}

export interface ProbeOutcome {
    record: ProbeRecord;
    /** SANs (suffixes stripped) that this probe makes "known": the moves played and the engine's continuation. Empty when `record.ok` is false. */
    knownMoves: string[];
}

function bareSan(san: string): string {
    return san.replace(/[+#!?]+$/, "");
}

/** A move as a model writes it: leading move number and "+ # ! ?" tolerated, "0-0" for castling. */
function parseModelMove(pos: Chess, text: string): NormalMove | null {
    const cleaned = bareSan(text.trim().replace(/^\d+\s*(?:\.+|…)\s*/, ""));
    const castling = /^0-0(-0)?$/.test(cleaned) ? cleaned.replace(/0/g, "O") : cleaned;
    const move = parseSan(pos, castling);
    return move !== undefined && "from" in move ? move : null;
}

function isPass(text: string): boolean {
    return text.trim().toLowerCase() === "pass";
}

interface Played {
    /** Position reached. */
    pos: Chess;
    /** SANs as shown, "(pass)" for a pass. */
    shown: string[];
    /** chessops UCI of the moves before any pass. */
    uci: string[];
    known: string[];
    passedBy: Color | null;
}

function playMoves(start: Chess, moves: string[]): Played | string {
    let pos = start.clone();
    const shown: string[] = [];
    const uci: string[] = [];
    const known: string[] = [];
    for (let k = 0; k < moves.length; k++) {
        const text = moves[k];
        if (isPass(text)) {
            if (k !== moves.length - 1) {
                return `"pass" is only allowed as the last item of the list (item ${k + 1} of ${moves.length}).`;
            }
            const passed = passTurn(pos);
            if (passed === null) {
                return `"pass" is not possible here: ${sideName(pos.turn)} is in check.`;
            }
            // passTurn leaves the move counter alone; a pass by Black still completes the move,
            // so that the continuation is numbered like the game.
            if (pos.turn === "black") passed.fullmoves = pos.fullmoves + 1;
            shown.push("(pass)");
            return { pos: passed, shown, uci, known, passedBy: pos.turn };
        }
        const move = parseModelMove(pos, text);
        if (move === null) {
            const legal = legalMoves(pos)
                .slice(0, MAX_LISTED_LEGAL)
                .map((m) => makeSan(pos, m));
            return `Illegal move "${text}" (item ${k + 1} of the list). The position there is ${makeFen(pos.toSetup())}; legal moves: ${legal.length > 0 ? legal.join(", ") : "none"}.`;
        }
        const san = makeSan(pos, move);
        shown.push(san);
        known.push(bareSan(san));
        uci.push(makeUci(move));
        pos = pos.clone();
        pos.play(move);
    }
    return { pos, shown, uci, known, passedBy: null };
}

function failed(input: ProbeInput, result: string): ProbeOutcome {
    return { record: { from: input.from, moves: input.moves, ok: false, result }, knownMoves: [] };
}

/** The engine's best line for the reached position: from the game's own analysis when nothing was played, else one probe search. */
async function bestLine(
    context: ProbeContext,
    index: number,
    played: Played,
    fen: string,
): Promise<ReviewLine | null> {
    const existing = context.positions[index];
    if (played.shown.length === 0 && existing && existing.lines.length > 0) {
        return existing.lines[0];
    }
    const query: EngineQuery =
        played.passedBy === null
            ? {
                  fen: context.game.rootFen,
                  // The game's history goes with the moves so that the engine sees repetitions.
                  moves: [...mainlineUci(context.game, index), ...played.uci],
                  multipv: 1,
              }
            : { fen, moves: [], multipv: 1 };
    if (context.signal?.aborted) throw new ReviewAbortError();
    const results = await context.engine.analyze([query], {
        limit: context.limit,
        purpose: "probe",
        signal: context.signal,
    });
    const lines = convertLines(fen, results[0] ?? []);
    return lines[0] ?? null;
}

/** Runs one `stockfish_probe` call. Rejects only with `ReviewAbortError`. */
export async function runProbe(context: ProbeContext, input: ProbeInput): Promise<ProbeOutcome> {
    const { game, ply } = context;
    const reviewed = getPly(game, ply);
    const mover = reviewed.color;
    const index = input.from === "before" ? ply - 1 : ply;
    const startFen = positionFen(game, index);
    const played = playMoves(parsePosition(startFen), input.moves);
    if (typeof played === "string") return failed(input, played);

    const fen = makeFen(played.pos.toSetup());
    const moveText = numberedLine(reviewed.fenBefore, [reviewed.san]);
    const head = [
        `Played from the position ${input.from} ${moveText}: ${played.shown.length > 0 ? numberedLine(startFen, played.shown) : "No extra moves."}`,
        `Position reached (${sideName(played.pos.turn)} to move): ${fen}`,
    ];
    const hypothetical =
        played.passedBy === null
            ? []
            : [
                  `This position is hypothetical (${sideName(played.passedBy)} skipped a move): it shows what ${sideName(played.pos.turn)} threatens, it is not an evaluation of the game.`,
              ];

    const terminal = terminalOf(played.pos);
    if (terminal !== null) {
        const verdict =
            terminal === "checkmate"
                ? `That is checkmate: ${sideName(played.pos.turn)} is mated.`
                : `That is a draw: ${describeTerminal(terminal)}.`;
        return {
            record: {
                from: input.from,
                moves: input.moves,
                ok: true,
                result: [...head, verdict, ...hypothetical].join("\n"),
            },
            knownMoves: played.known,
        };
    }

    let line: ReviewLine | null;
    try {
        line = await bestLine(context, index, played, fen);
    } catch (error) {
        if (error instanceof ReviewAbortError) throw error;
        if (isAbortError(error) || context.signal?.aborted) throw new ReviewAbortError();
        return failed(input, "The engine check failed.");
    }
    if (line === null) return failed(input, "The engine returned no result for this position.");

    const continuation = annotateLine(fen, line, mover, CONTINUATION_PLIES);
    const result = [
        ...head,
        `Engine evaluation (depth ${line.depth}, White's point of view): ${formatEval(line.score)}; winning chances for ${sideName(mover)}: ${Math.round(winChanceFor(line.score, mover))}%`,
        `Engine's best continuation: ${formatLine(continuation, null)}`,
        `Material in the position reached, before that continuation: ${describeMaterial(countMaterial(played.pos))}`,
        ...hypothetical,
    ].join("\n");
    return {
        record: { from: input.from, moves: input.moves, ok: true, result },
        knownMoves: [...new Set([...played.known, ...continuation.san.map(bareSan)])],
    };
}
