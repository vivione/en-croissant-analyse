import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { MAIN_PASS } from "@/review/constants";
import { ReviewAbortError, ReviewEngineError } from "@/review/errors";
import { parsePosition, toEngineUci } from "@/review/game";
import type {
    EngineLimit,
    EngineLine,
    EngineQuery,
    EngineRunOptions,
    EngineScore,
    ReviewEngine,
} from "@/review/types";

/**
 * A `ReviewEngine` over a UCI engine binary, for the Node harness. Standard chess only: castling
 * is sent as the king's two-square move and the engine is not put in Chess960 mode.
 *
 * The main pass runs on one process that is kept for the whole run (with the caller's options);
 * probes run on a second process, started on first use with one thread and a small hash, so that
 * a probe never waits for the main pass. Each process searches one query at a time.
 */
export interface UciEngineConfig {
    path: string;
    /** UCI options of the main process, e.g. { Threads: "1", Hash: "128" }. */
    options?: Record<string, string>;
}

export type UciEngine = ReviewEngine & { close(): Promise<void> };

const PROBE_OPTIONS: Record<string, string> = { Threads: "1", Hash: "16" };
const QUIT_GRACE_MS = 2000;

interface Waiter {
    match: (line: string) => boolean;
    resolve: (line: string) => void;
    reject: (error: Error) => void;
}

class UciProcess {
    private readonly child: ChildProcessWithoutNullStreams;
    private waiter: Waiter | null = null;
    private onLine: ((line: string) => void) | null = null;
    private failure: ReviewEngineError | null = null;
    private exited: Promise<void>;
    /** The tail of the per-process queue: each search starts when the previous one is over. */
    private tail: Promise<unknown>;

    constructor(path: string, options: Record<string, string>) {
        this.child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] });
        this.exited = new Promise((resolve) => {
            this.child.once("exit", (code, signal) => {
                this.fail(`The engine exited (${signal ?? `code ${code}`}).`);
                resolve();
            });
            this.child.once("error", (error) => {
                this.fail(`The engine could not be started: ${error.message}`);
                resolve();
            });
        });
        // A failed write (the process is gone) is reported through "exit"/"error".
        this.child.stdin.on("error", () => undefined);
        this.child.stderr.resume();
        const lines = createInterface({ input: this.child.stdout });
        lines.on("line", (line) => this.dispatch(line.trim()));
        this.tail = this.handshake(options);
    }

    private fail(message: string) {
        if (this.failure !== null) return;
        this.failure = new ReviewEngineError(message);
        const waiter = this.waiter;
        this.waiter = null;
        waiter?.reject(this.failure);
    }

    private dispatch(line: string) {
        this.onLine?.(line);
        const waiter = this.waiter;
        if (waiter !== null && waiter.match(line)) {
            this.waiter = null;
            waiter.resolve(line);
        }
    }

    send(command: string) {
        if (this.failure !== null) throw this.failure;
        this.child.stdin.write(`${command}\n`);
    }

    /** The next line that satisfies `match` (the waiter is registered before `command` is sent). */
    request(command: string | null, match: (line: string) => boolean): Promise<string> {
        if (this.failure !== null) return Promise.reject(this.failure);
        const promise = new Promise<string>((resolve, reject) => {
            this.waiter = { match, resolve, reject };
        });
        if (command !== null) this.send(command);
        return promise;
    }

    private async handshake(options: Record<string, string>) {
        await this.request("uci", (line) => line === "uciok");
        for (const [name, value] of Object.entries(options)) {
            this.send(`setoption name ${name} value ${value}`);
        }
        await this.request("isready", (line) => line === "readyok");
    }

    /** Runs `task` once every earlier task of this process is over, whatever their outcome. */
    exclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.tail.then(task, task);
        this.tail = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    /** A fresh game: the searches that follow share the hash table until the next call. */
    async newGame() {
        this.send("ucinewgame");
        await this.request("isready", (line) => line === "readyok");
    }

    /**
     * One search. On abort, `stop` is sent and the promise rejects only after the engine's
     * `bestmove` has been read: that line belongs to the stopped search and would otherwise be
     * taken for the next one's.
     */
    async search(query: EngineQuery, limit: EngineLimit, signal?: AbortSignal) {
        if (signal?.aborted) throw new ReviewAbortError();
        const root = parsePosition(query.fen);
        const moves = toEngineUci(query.fen, query.moves);
        // Scores come for the side to move; the review wants White's point of view.
        const whiteToMove = (root.turn === "white") === (moves.length % 2 === 0);
        const lines = new Map<number, EngineLine>();
        this.onLine = (line) => {
            const parsed = parseInfo(line, whiteToMove);
            if (parsed !== null) lines.set(parsed.multipv, parsed);
        };
        const onAbort = () => {
            if (this.failure === null) this.send("stop");
        };
        try {
            this.send(`setoption name MultiPV value ${Math.max(1, query.multipv)}`);
            this.send(
                `position fen ${query.fen}${moves.length > 0 ? ` moves ${moves.join(" ")}` : ""}`,
            );
            const done = this.request(goCommand(limit), (line) => line.startsWith("bestmove"));
            signal?.addEventListener("abort", onAbort, { once: true });
            await done;
        } finally {
            signal?.removeEventListener("abort", onAbort);
            this.onLine = null;
        }
        if (signal?.aborted) throw new ReviewAbortError();
        return [...lines.values()].sort((a, b) => a.multipv - b.multipv);
    }

    async close() {
        if (this.failure === null) {
            try {
                this.send("quit");
            } catch {
                // Already gone.
            }
        }
        // Stockfish answers `quit` during a search with a `bestmove` for the truncated search:
        // the pending search must fail now instead of taking that line as its result.
        this.fail("The engine was closed.");
        const timer = setTimeout(() => this.child.kill("SIGKILL"), QUIT_GRACE_MS);
        await this.exited;
        clearTimeout(timer);
    }
}

function goCommand(limit: EngineLimit): string {
    const value = Math.max(1, Math.round(limit.value));
    switch (limit.type) {
        case "depth":
            return `go depth ${value}`;
        case "time":
            return `go movetime ${value}`;
        case "nodes":
            return `go nodes ${value}`;
    }
}

/** An `info` line with a score and a principal variation; null for anything else. */
export function parseInfo(line: string, whiteToMove: boolean): EngineLine | null {
    const tokens = line.split(/\s+/);
    if (tokens[0] !== "info") return null;
    let multipv = 1;
    let depth: number | null = null;
    let nodes: number | undefined;
    let score: EngineScore | null = null;
    let pv: string[] = [];
    for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === "multipv") multipv = Number(tokens[++i]);
        else if (token === "depth") depth = Number(tokens[++i]);
        else if (token === "nodes") nodes = Number(tokens[++i]);
        else if (token === "score") {
            const type = tokens[++i];
            const value = Number(tokens[++i]);
            if ((type !== "cp" && type !== "mate") || !Number.isFinite(value)) return null;
            score = { type, value };
        } else if (token === "lowerbound" || token === "upperbound") {
            // A bound from an aspiration window, not the line's value.
            return null;
        } else if (token === "string") {
            return null;
        } else if (token === "pv") {
            pv = tokens.slice(i + 1);
            break;
        }
    }
    if (score === null || depth === null || pv.length === 0 || !Number.isFinite(multipv)) {
        return null;
    }
    if (score.type === "mate" && score.value === 0) return null;
    const sign = whiteToMove ? 1 : -1;
    return {
        multipv,
        depth,
        score: { type: score.type, value: sign * score.value },
        uci: pv,
        ...(nodes !== undefined && Number.isFinite(nodes) ? { nodes } : {}),
    };
}

/** Rejects as soon as `signal` aborts, without waiting for `work` (whose outcome is then ignored). */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return work;
    work.catch(() => undefined);
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new ReviewAbortError());
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

export function createUciEngine(config: UciEngineConfig): UciEngine {
    const mainOptions = { ...config.options };
    // The backward pass relies on the previous search still being in the hash table.
    const hash = Number(mainOptions.Hash);
    if (!Number.isFinite(hash) || hash < MAIN_PASS.minHashMb) {
        mainOptions.Hash = String(MAIN_PASS.minHashMb);
    }
    let main: UciProcess | null = null;
    let probe: UciProcess | null = null;
    let closed = false;

    const processFor = (purpose: EngineRunOptions["purpose"]): UciProcess => {
        if (closed) throw new ReviewEngineError("The engine was closed.");
        if (purpose === "probe") {
            probe ??= new UciProcess(config.path, PROBE_OPTIONS);
            return probe;
        }
        main ??= new UciProcess(config.path, mainOptions);
        return main;
    };

    return {
        analyze(queries: EngineQuery[], options: EngineRunOptions): Promise<EngineLine[][]> {
            let engineProcess: UciProcess;
            try {
                engineProcess = processFor(options.purpose);
            } catch (error) {
                return Promise.reject(error);
            }
            const work = engineProcess.exclusive(async () => {
                if (options.signal?.aborted) throw new ReviewAbortError();
                await engineProcess.newGame();
                const results: EngineLine[][] = [];
                for (let q = 0; q < queries.length; q++) {
                    const lines = await engineProcess.search(
                        queries[q],
                        options.limit,
                        options.signal,
                    );
                    results.push(lines);
                    options.onResult?.(q, lines);
                }
                return results;
            });
            return abortable(work, options.signal);
        },
        async close() {
            closed = true;
            await Promise.all([main?.close(), probe?.close()]);
            main = null;
            probe = null;
        },
    };
}
