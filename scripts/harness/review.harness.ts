import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { INITIAL_FEN } from "chessops/fen";
import { parsePgn } from "chessops/pgn";
import { expect, test } from "vitest";
import type { LlmProvider } from "@/review/coach/llm";
import { createLlmProvider, DEFAULT_ANTHROPIC_MODEL } from "@/review/coach/providers";
import { CLASS_ORDER, defaultReviewOptions, MAIN_PASS } from "@/review/constants";
import { buildReviewGame } from "@/review/game";
import { ReviewSession } from "@/review/session";
import type {
    CoachTranscript,
    Color,
    GameInfo,
    ReviewGame,
    ReviewOptions,
    ReviewResult,
    SideStats,
} from "@/review/types";
import { createTsvBook } from "./book";
import { createUciEngine, type UciEngine } from "./uciEngine";

// Headless run of the real review pipeline: real Stockfish over UCI, the real coach when a
// provider is configured. Configured through environment variables (see docs/game-review.md).

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");
const env = process.env;

function intEnv(name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number`);
    return value;
}

function findStockfish(): string | null {
    const configured = env.STOCKFISH_PATH;
    if (configured) return existsSync(configured) ? configured : null;
    if (existsSync("/usr/games/stockfish")) return "/usr/games/stockfish";
    for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (dir !== "" && existsSync(join(dir, "stockfish"))) return join(dir, "stockfish");
    }
    return null;
}

type ProviderName = "anthropic" | "openai-compatible" | "none";

function providerName(): ProviderName {
    const raw = env.REVIEW_PROVIDER ?? (env.ANTHROPIC_API_KEY ? "anthropic" : "none");
    if (raw === "anthropic" || raw === "openai-compatible" || raw === "none") return raw;
    throw new Error(`REVIEW_PROVIDER must be anthropic, openai-compatible or none (got "${raw}")`);
}

function createProvider(name: ProviderName): LlmProvider | null {
    if (name === "none") return null;
    if (name === "anthropic") {
        return createLlmProvider({
            provider: "anthropic",
            apiKey: env.ANTHROPIC_API_KEY ?? "",
            model: env.REVIEW_MODEL || DEFAULT_ANTHROPIC_MODEL,
        });
    }
    const model = env.REVIEW_MODEL;
    if (!model) throw new Error("REVIEW_MODEL is required with REVIEW_PROVIDER=openai-compatible");
    return createLlmProvider({
        provider: "openai-compatible",
        apiKey: env.OPENAI_API_KEY ?? "",
        baseURL: env.OPENAI_BASE_URL ?? "",
        model,
    });
}

function pgnFiles(): string[] {
    if (env.REVIEW_PGN) {
        return env.REVIEW_PGN.split(",")
            .map((path) => path.trim())
            .filter((path) => path !== "")
            .map((path) => resolve(path));
    }
    const dir = join(HERE, "games");
    return readdirSync(dir)
        .filter((file) => file.endsWith(".pgn"))
        .sort()
        .map((file) => join(dir, file));
}

function headerNumber(value: string | undefined): number | null {
    const number = Number(value);
    return value !== undefined && Number.isFinite(number) && number > 0 ? number : null;
}

/** First game of a PGN file. */
function readGame(path: string, maxPlies: number | null): ReviewGame {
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

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

function percent(value: number | null): string {
    return value === null ? "?" : `${Math.round(value)}%`;
}

function numbered(moveNumber: number, color: Color, san: string): string {
    return `${moveNumber}${color === "white" ? "." : "..."} ${san}`;
}

function sideLine(label: string, side: SideStats): string {
    const accuracy = side.accuracy === null ? "n/a" : side.accuracy.toFixed(1);
    const counts = CLASS_ORDER.filter((grade) => side.counts[grade] > 0)
        .map((grade) => `${grade} ${side.counts[grade]}`)
        .join(", ");
    return `${label.padEnd(6)} accuracy ${accuracy.padStart(5)} | ${counts || "no graded move"}`;
}

function wrap(text: string, indent: string, width = 100): string {
    const words = text.split(/\s+/).filter((word) => word !== "");
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
        if (line !== "" && indent.length + line.length + 1 + word.length > width) {
            lines.push(indent + line);
            line = word;
        } else {
            line = line === "" ? word : `${line} ${word}`;
        }
    }
    if (line !== "") lines.push(indent + line);
    return lines.join("\n");
}

function report(name: string, result: ReviewResult, setup: string, seconds: number): string {
    const { game } = result;
    const info = game.info;
    const out: string[] = [];
    out.push(
        `=== ${name}: ${info.white ?? "White"} - ${info.black ?? "Black"} (${info.result ?? "*"}), ${game.plies.length} plies ===`,
    );
    out.push(setup);
    out.push(`Phase: ${result.phase}${result.engineError ? ` (${result.engineError})` : ""}`);
    if (result.stats) {
        out.push(sideLine("White", result.stats.white));
        out.push(sideLine("Black", result.stats.black));
    }
    if (result.coachHalted) {
        out.push(`Coach stopped: ${result.coachHalted.kind}: ${result.coachHalted.message}`);
    }
    out.push("");
    for (const ply of game.plies) {
        const review = result.moves[ply.ply];
        const move = numbered(ply.moveNumber, ply.color, ply.san).padEnd(14);
        if (!review) {
            out.push(`${move} not graded`);
            continue;
        }
        let line = `${move} ${(review.classification ?? "ungraded").padEnd(11)} ${percent(review.winBefore).padStart(4)} → ${percent(review.winAfter).padStart(4)}`;
        if (review.best && !review.playedIsBest) {
            line += `   best ${numbered(ply.moveNumber, ply.color, review.best.san)}`;
        }
        if (review.opening) line += `   (${review.opening})`;
        out.push(line);
        const entry = result.coach[ply.ply];
        if (!entry) continue;
        const pad = " ".repeat(15);
        if (entry.status !== "done" || entry.comment === null) {
            const reason = entry.error ? `: ${entry.error.kind}: ${entry.error.message}` : "";
            out.push(`${pad}coach (${entry.tier}): ${entry.status}${reason}`);
            continue;
        }
        out.push(`${pad}coach (${entry.tier}): ${entry.comment.headline}`);
        out.push(wrap(entry.comment.explanation, pad));
        for (const alternative of entry.comment.alternatives) {
            out.push(wrap(`instead: ${alternative.move} - ${alternative.idea}`, pad));
        }
        if (entry.comment.concepts.length > 0) {
            out.push(`${pad}concepts: ${entry.comment.concepts.join(", ")}`);
        }
        for (const probe of entry.probes) {
            out.push(
                `${pad}probe (${probe.from}) [${probe.moves.join(" ") || "no moves"}]: ${probe.ok ? "ok" : "failed"}`,
            );
        }
        if (entry.unverified.length > 0) {
            out.push(`${pad}UNVERIFIED: ${entry.unverified.join(", ")}`);
        }
    }
    out.push("");
    const summary = result.summary;
    if (summary === null) {
        out.push("Summary: none");
    } else if (summary.status === "done" && summary.summary !== null) {
        out.push(wrap(`Summary: ${summary.summary.text}`, ""));
        for (const takeaway of summary.summary.takeaways) out.push(wrap(`- ${takeaway}`, "  "));
        if (summary.unverified.length > 0) {
            out.push(`UNVERIFIED in the summary: ${summary.unverified.join(", ")}`);
        }
    } else {
        const reason = summary.error ? `: ${summary.error.kind}: ${summary.error.message}` : "";
        out.push(`Summary: ${summary.status}${reason}`);
    }
    const u = result.usage;
    out.push(
        `Tokens: ${u.requests} requests, input ${u.inputTokens}, output ${u.outputTokens}, cache read ${u.cacheReadTokens}, cache write ${u.cacheWriteTokens}`,
    );
    out.push(`Wall time: ${seconds.toFixed(1)} s`);
    return out.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------------------------

function datasetRecord(result: ReviewResult, transcript: CoachTranscript): Record<string, unknown> {
    const ply = transcript.ply;
    const probesUsed = transcript.probes.filter((probe) => probe.ok).length;
    const unverified =
        ply === null ? (result.summary?.unverified ?? []) : (result.coach[ply]?.unverified ?? []);
    return {
        id: `${result.game.key}:${ply ?? "summary"}`,
        tier: transcript.tier,
        classification: ply === null ? null : (result.moves[ply]?.classification ?? null),
        model: transcript.model,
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

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Ends the run when it is interrupted. vitest runs this file in a forked worker: a SIGINT that
 * reaches only the vitest main process makes it exit, but the worker would be re-parented and go
 * on with every game (and every paid LLM request) while its Stockfish keeps running. The worker
 * sees that as the IPC channel closing ("disconnect"), or gets the signal itself on a Ctrl-C to
 * the whole process group. Returns the function that removes the handlers.
 */
function interruptHandler(current: () => ReviewSession | null, engine: UciEngine): () => void {
    let stopping = false;
    const stop = () => {
        if (stopping) return;
        stopping = true;
        current()?.cancel();
        void engine.close().finally(() => process.exit(130));
    };
    process.once("disconnect", stop);
    for (const signal of INTERRUPT_SIGNALS) process.once(signal, stop);
    return () => {
        process.off("disconnect", stop);
        for (const signal of INTERRUPT_SIGNALS) process.off(signal, stop);
    };
}

const stockfish = findStockfish();
if (stockfish === null) {
    console.warn(
        "review harness skipped: no Stockfish binary (set STOCKFISH_PATH, or install stockfish so that /usr/games/stockfish or `stockfish` on the PATH exists)",
    );
}

test.skipIf(stockfish === null)("review harness", async () => {
    const enginePath = stockfish as string;
    const depth = intEnv("REVIEW_DEPTH", 12);
    const threads = Math.max(1, intEnv("REVIEW_THREADS", 1));
    const hash = Math.max(MAIN_PASS.minHashMb, intEnv("REVIEW_HASH", MAIN_PASS.minHashMb));
    const maxPlies = env.REVIEW_MAX_PLIES ? intEnv("REVIEW_MAX_PLIES", 0) : null;
    const name = providerName();
    const provider = createProvider(name);
    const perspective = env.REVIEW_PERSPECTIVE ?? "both";
    if (perspective !== "white" && perspective !== "black" && perspective !== "both") {
        throw new Error("REVIEW_PERSPECTIVE must be white, black or both");
    }
    const base = defaultReviewOptions();
    const options: ReviewOptions = {
        ...base,
        limit: { type: "depth", value: depth },
        perspective,
        language: env.REVIEW_LANGUAGE || "English",
        coach: {
            ...base.coach,
            enabled: provider !== null,
            concurrency: Math.max(1, intEnv("REVIEW_CONCURRENCY", base.coach.concurrency)),
            tools: env.REVIEW_TOOLS !== "0",
        },
    };
    const outDir = env.REVIEW_OUT ? resolve(env.REVIEW_OUT) : null;
    const datasetLines: string[] = [];
    if (outDir !== null) mkdirSync(outDir, { recursive: true });

    const setup = [
        `Engine: ${enginePath}, depth ${depth}, MultiPV ${options.multipv}, hash ${hash} MB, ${threads} thread(s)`,
        `Coach: ${provider === null ? "none" : `${name}, model ${provider.model}, tools ${options.coach.tools ? "on" : "off"}, concurrency ${options.coach.concurrency}`}`,
    ].join("\n");

    const book = createTsvBook(join(REPO, "src-tauri", "data"));
    const engine = createUciEngine({
        path: enginePath,
        options: { Threads: String(threads), Hash: String(hash) },
    });
    let session: ReviewSession | null = null;
    const stopInterrupted = interruptHandler(() => session, engine);
    try {
        for (const file of pgnFiles()) {
            const game = readGame(file, maxPlies);
            const transcripts: CoachTranscript[] = [];
            const started = Date.now();
            session = new ReviewSession(game, { engine, book, llm: provider }, options, {
                onTranscript: (transcript) => transcripts.push(transcript),
            });
            const result = await session.start();
            const seconds = (Date.now() - started) / 1000;
            const label = basename(file, extname(file));
            const text = report(basename(file), result, setup, seconds);
            console.log(`${text}\n`);

            if (outDir !== null) {
                writeFileSync(
                    join(outDir, `${label}.json`),
                    `${JSON.stringify(result, null, 2)}\n`,
                );
                writeFileSync(
                    join(outDir, `${label}.md`),
                    `# ${label}\n\n\`\`\`text\n${text}\n\`\`\`\n`,
                );
                for (const transcript of transcripts) {
                    datasetLines.push(JSON.stringify(datasetRecord(result, transcript)));
                }
            }

            expect(result.phase).toBe("done");
            expect(result.moves.slice(1).every((move) => move !== null)).toBe(true);
            const unsettled = result.coach.filter(
                (entry) => entry?.status === "queued" || entry?.status === "running",
            );
            expect(unsettled).toEqual([]);
        }
    } finally {
        stopInterrupted();
        await engine.close();
        if (outDir !== null) {
            const body = datasetLines.length > 0 ? `${datasetLines.join("\n")}\n` : "";
            writeFileSync(join(outDir, "dataset.jsonl"), body);
        }
    }
});
