import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { INITIAL_FEN } from "chessops/fen";
import { parsePgn } from "chessops/pgn";
import { DOSSIER_VERSION } from "@/review/dossier";
import { buildReviewGame } from "@/review/game";
import type { CoachTranscript, GameInfo, ReviewGame, ReviewResult } from "@/review/types";

// Helpers shared by the harnesses (review.harness.ts, compare.harness.ts).

export function findStockfish(env: NodeJS.ProcessEnv = process.env): string | null {
    const configured = env.STOCKFISH_PATH;
    if (configured) return existsSync(configured) ? configured : null;
    if (existsSync("/usr/games/stockfish")) return "/usr/games/stockfish";
    for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (dir !== "" && existsSync(join(dir, "stockfish"))) return join(dir, "stockfish");
    }
    return null;
}

function headerNumber(value: string | undefined): number | null {
    const number = Number(value);
    return value !== undefined && Number.isFinite(number) && number > 0 ? number : null;
}

/** First game of a PGN file. */
export function readGame(path: string, maxPlies: number | null = null): ReviewGame {
    const games = parsePgn(readFileSync(path, "utf8"));
    if (games.length === 0) throw new Error(`No game in ${path}`);
    const { headers, moves } = games[0];
    const sans = [...moves.mainline()].map((node) => node.san);
    const header = (name: string) => {
        const value = headers.get(name);
        return value !== undefined && value !== "" && value !== "?" ? value : null;
    };
    const info: GameInfo = {
        white: header("White"),
        black: header("Black"),
        whiteElo: headerNumber(headers.get("WhiteElo")),
        blackElo: headerNumber(headers.get("BlackElo")),
        result: header("Result"),
        event: header("Event"),
        site: header("Site"),
        date: header("Date"),
        timeControl: header("TimeControl"),
    };
    return buildReviewGame(
        header("FEN") ?? INITIAL_FEN,
        maxPlies === null ? sans : sans.slice(0, maxPlies),
        info,
    );
}

/** One fine-tuning record per finished coach request (see "The dataset" in docs/game-review.md). */
export function datasetRecord(
    result: ReviewResult,
    transcript: CoachTranscript,
): Record<string, unknown> {
    const ply = transcript.ply;
    const probesUsed = transcript.probes.filter((probe) => probe.ok).length;
    const unverified =
        ply === null ? (result.summary?.unverified ?? []) : (result.coach[ply]?.unverified ?? []);
    return {
        id: `${result.game.key}:${ply ?? "summary"}`,
        tier: transcript.tier,
        classification: ply === null ? null : (result.moves[ply]?.classification ?? null),
        model: transcript.model,
        dossierVersion: DOSSIER_VERSION,
        probesUsed,
        unverified,
        messages: [
            { role: "system", content: transcript.system },
            { role: "user", content: transcript.user },
            { role: "assistant", content: transcript.answer },
        ],
        ...(probesUsed > 0 ? { userWithChecks: transcript.userWithChecks } : {}),
        probes: transcript.probes.map(({ from, moves, ok, result: text }) => ({
            from,
            moves,
            ok,
            result: text,
        })),
        usage: transcript.usage,
    };
}

/** Writes through a temporary file and a rename, so that an interrupted run never leaves half a file. */
export function writeFileAtomic(path: string, content: string): void {
    const temporary = `${path}.tmp-${process.pid}`;
    writeFileSync(temporary, content);
    renameSync(temporary, path);
}

const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Ends the run when it is interrupted. vitest runs a harness file in a forked worker: a SIGINT
 * that reaches only the vitest main process makes it exit, but the worker would be re-parented
 * and go on with every game (and every paid LLM request) while its Stockfish keeps running. The
 * worker sees that as the IPC channel closing ("disconnect"), or gets the signal itself on a
 * Ctrl-C to the whole process group. `stop` cancels what runs and closes the engine; the process
 * then exits with code 130. Returns the function that removes the handlers.
 */
export function onInterrupt(stop: () => Promise<void>): () => void {
    let stopping = false;
    const handler = () => {
        if (stopping) return;
        stopping = true;
        void stop()
            .catch(() => undefined)
            .finally(() => process.exit(130));
    };
    process.once("disconnect", handler);
    for (const signal of INTERRUPT_SIGNALS) process.once(signal, handler);
    return () => {
        process.off("disconnect", handler);
        for (const signal of INTERRUPT_SIGNALS) process.off(signal, handler);
    };
}
