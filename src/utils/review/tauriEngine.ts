import { commands, type EngineOption, events, type GoMode } from "@/bindings";
import { MAIN_PASS } from "@/review/constants";
import { ReviewAbortError, ReviewEngineError } from "@/review/errors";
import type {
    EngineLimit,
    EngineLine,
    EngineQuery,
    EngineRunOptions,
    ReviewEngine,
} from "@/review/types";
import type { LocalEngine } from "@/utils/engines";

/** Depth/Time/Nodes; null for Infinite and PlayersTime, which have no fixed limit per position. */
export function goModeToLimit(goMode: GoMode): EngineLimit | null {
    switch (goMode.t) {
        case "Depth":
            return { type: "depth", value: goMode.c };
        case "Time":
            return { type: "time", value: goMode.c };
        case "Nodes":
            return { type: "nodes", value: goMode.c };
        default:
            return null;
    }
}

export function limitToGoMode(limit: EngineLimit): GoMode {
    switch (limit.type) {
        case "depth":
            return { t: "Depth", c: limit.value };
        case "time":
            return { t: "Time", c: limit.value };
        case "nodes":
            return { t: "Nodes", c: limit.value };
    }
}

/** What the Rust side sends per line (the generated `BestMoves`, kept structural on purpose). */
interface RawLine {
    multipv: number;
    depth: number;
    nodes: number;
    score: { value: { type: string; value: number } };
    uciMoves: string[];
}

function toEngineLines(lines: readonly RawLine[]): EngineLine[] {
    const result: EngineLine[] = [];
    for (const line of lines) {
        const { type, value } = line.score.value;
        if (line.uciMoves.length === 0 || (type !== "cp" && type !== "mate")) continue;
        result.push({
            multipv: line.multipv,
            depth: line.depth,
            score: { type, value },
            uci: [...line.uciMoves],
            nodes: line.nodes,
        });
    }
    return result;
}

const PROBE_OVERRIDES: Record<string, string> = { threads: "1", hash: "16" };

function mainOverride(name: string, value: unknown): string | undefined {
    if (name !== "hash") return undefined;
    const mb = Number(value);
    return Number.isFinite(mb) && mb < MAIN_PASS.minHashMb
        ? String(MAIN_PASS.minHashMb)
        : undefined;
}

/**
 * The engine's saved options as UCI options. MultiPV is left out: the command sets it per
 * position. Probes are short side searches running next to other work, so they get one thread
 * and a small hash. The main pass walks the game backwards and relies on the engine still holding
 * its previous search, which a small hash (Stockfish's default is 16 MB) loses, so a saved Hash
 * below MAIN_PASS.minHashMb is raised; an engine without a Hash entry keeps its own default.
 */
export function reviewUciOptions(
    engine: Pick<LocalEngine, "settings">,
    purpose: EngineRunOptions["purpose"],
): EngineOption[] {
    const options: EngineOption[] = [];
    for (const setting of engine.settings ?? []) {
        if (setting.value === null || setting.value === undefined) continue;
        const name = setting.name.toLowerCase();
        if (name === "multipv") continue;
        const override =
            purpose === "probe" ? PROBE_OVERRIDES[name] : mainOverride(name, setting.value);
        options.push({ name: setting.name, value: override ?? String(setting.value) });
    }
    return options;
}

let runCounter = 0;

/**
 * Never reused. The time component keeps ids unique across webview reloads, when the counter
 * restarts while an abandoned Rust run may still hold an old id.
 */
function nextRunId(tabId: string): string {
    runCounter += 1;
    return `review_${tabId}_${Date.now().toString(36)}_${runCounter}`;
}

const CANCEL_REPEAT_MS = 300;

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function runAnalysis(
    tabId: string,
    engine: LocalEngine,
    queries: EngineQuery[],
    options: EngineRunOptions,
): Promise<EngineLine[][]> {
    if (queries.length === 0) return [];
    const { signal, onResult } = options;
    if (signal?.aborted) throw new ReviewAbortError();

    const id = nextRunId(tabId);
    const delivered = new Set<number>();
    const deliver = (index: number, lines: EngineLine[]) => {
        if (index < 0 || index >= queries.length || delivered.has(index)) return;
        delivered.add(index);
        onResult?.(index, lines);
    };

    let unlisten: (() => void) | null = null;
    let cancelTimer: ReturnType<typeof setInterval> | null = null;
    const cancel = () => {
        commands.cancelAnalysis(id).catch(() => undefined);
    };
    // Rust registers the cancel flag only once the run has started, so the first request can
    // be lost: it is repeated until the command settles.
    const onAbort = () => {
        cancel();
        cancelTimer ??= setInterval(cancel, CANCEL_REPEAT_MS);
    };

    try {
        unlisten = await events.positionAnalysisEvent
            .listen(({ payload }) => {
                if (payload.id !== id) return;
                deliver(payload.index, toEngineLines(payload.lines));
            })
            .catch((error: unknown) => {
                throw new ReviewEngineError(errorText(error));
            });
        if (signal?.aborted) throw new ReviewAbortError();
        signal?.addEventListener("abort", onAbort);

        let result: Awaited<ReturnType<typeof commands.analyzePositions>>;
        try {
            // One call, queries in the given order: Rust searches them one after the other on one
            // engine process without clearing its hash, which the backward pass relies on.
            result = await commands.analyzePositions(
                id,
                engine.path,
                limitToGoMode(options.limit),
                queries.map((q) => ({ fen: q.fen, moves: q.moves, multipv: q.multipv })),
                reviewUciOptions(engine, options.purpose),
            );
        } catch (error) {
            if (signal?.aborted) throw new ReviewAbortError();
            throw new ReviewEngineError(errorText(error));
        }
        if (result.status === "error") {
            if (result.error === "Analysis cancelled" || signal?.aborted) {
                throw new ReviewAbortError();
            }
            throw new ReviewEngineError(result.error);
        }
        if (signal?.aborted) throw new ReviewAbortError();

        const lines = queries.map((_, i) => toEngineLines(result.data[i] ?? []));
        lines.forEach((entry, i) => deliver(i, entry));
        return lines;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        if (cancelTimer !== null) clearInterval(cancelTimer);
        unlisten?.();
        commands.clearProgress(id).catch(() => undefined);
    }
}

export function createTauriReviewEngine(args: {
    tabId: string;
    engine: LocalEngine;
}): ReviewEngine {
    const { tabId, engine } = args;
    // Probes from parallel coach jobs run one at a time; the main pass does not wait for them.
    let probeTail: Promise<unknown> = Promise.resolve();
    return {
        analyze(queries, options) {
            if (options.purpose !== "probe") {
                return runAnalysis(tabId, engine, queries, options);
            }
            const run = probeTail.then(() => runAnalysis(tabId, engine, queries, options));
            probeTail = run.catch(() => undefined);
            return run;
        },
    };
}
