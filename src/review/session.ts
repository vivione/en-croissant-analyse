import { type BookInfo, computeBook } from "./book";
import { classifyMove } from "./classify";
import { explainMove, type ExplainResult, summarizeGame } from "./coach/coach";
import { addUsage, emptyUsage, LlmError, type LlmProvider } from "./coach/llm";
import { type ProbeInput, type ProbeOutcome, runProbe } from "./coach/probe";
import { Scheduler } from "./coach/scheduler";
import { BOOK, DEEP_CLASSES, KEY_CLASSES } from "./constants";
import { buildMoveDossier, buildSummaryDossier } from "./dossier";
import { isAbortError, ReviewAbortError } from "./errors";
import { analysedPosition, mainlineUci, positionFen, terminalAt, terminalPosition } from "./game";
import { reconcileGame } from "./reconcile";
import { computeStats } from "./stats";
import type {
    BookLookup,
    CoachEntry,
    CoachFailure,
    CoachTier,
    EngineLine,
    EngineQuery,
    GameStats,
    LlmErrorKind,
    LlmUsage,
    MoveReview,
    PositionAnalysis,
    ReviewEngine,
    ReviewGame,
    ReviewOptions,
    ReviewResult,
    SessionListener,
    SessionPhase,
    SummaryEntry,
} from "./types";

export interface SessionDeps {
    engine: ReviewEngine;
    book?: BookLookup | null;
    /** null/undefined: no coach. */
    llm?: LlmProvider | null;
}

/** Failures worth one more attempt after a pause: the same request may well succeed later. */
const TRANSIENT_KINDS: readonly LlmErrorKind[] = ["rate_limit", "overloaded", "timeout", "network"];

/** Consecutive counted failures that stop the coach. */
const MAX_FAILURES_IN_A_ROW = 3;

/** Routine moves queue behind every key moment, whatever their ply. */
const ROUTINE_OFFSET = 100_000;

const FINAL_PHASES: readonly SessionPhase[] = ["done", "cancelled", "error"];

function jobKey(ply: number): string {
    return `ply-${ply}`;
}

function failureOf(error: LlmError): CoachFailure {
    return { kind: error.kind, message: error.message };
}

function asLlmError(error: unknown): LlmError {
    if (error instanceof LlmError) return error;
    if (isAbortError(error)) return new LlmError("aborted", "The request was cancelled.");
    const name = error instanceof Error ? error.name : typeof error;
    return new LlmError("unknown", `Unexpected error while asking the coach (${name}).`);
}

/** Waits `ms`; rejects with an "aborted" LlmError as soon as `signal` fires. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const aborted = () => new LlmError("aborted", "The request was cancelled.");
        if (signal.aborted) {
            reject(aborted());
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(aborted());
        };
        const timer = setTimeout(
            () => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            },
            Math.max(0, ms),
        );
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function noBook(plyCount: number): BookInfo {
    return computeBook([], plyCount);
}

/**
 * Settles with the lookup, or with "no book" as soon as `signal` fires: a lookup that never
 * answers (a lost IPC call) must not keep a cancelled run alive. Dropping it is safe because a
 * lookup has no side effects.
 */
function bookUnlessAborted(book: Promise<BookInfo>, signal: AbortSignal, plyCount: number) {
    if (signal.aborted) return Promise.resolve(noBook(plyCount));
    return new Promise<BookInfo>((resolve) => {
        const onAbort = () => resolve(noBook(plyCount));
        signal.addEventListener("abort", onAbort, { once: true });
        void book.then((info) => {
            signal.removeEventListener("abort", onAbort);
            resolve(info);
        });
    });
}

function emptyArray<T>(length: number): (T | null)[] {
    return new Array<T | null>(length).fill(null);
}

/**
 * One review of one game: the engine pass (last position first), the reconciliation of
 * neighbouring searches, the grading of every move, the coach comments and the summary.
 *
 * Invariants the app relies on:
 * - `start()` and `retryCoach()` resolve only when nothing is running any more, and the session
 *   emits nothing after that until the next `retryCoach()`;
 * - a resolved snapshot has no "queued" or "running" coach entry and no "running" summary;
 * - moves are graded only once the engine pass is complete, all together, and no request reaches
 *   the LLM provider before that; a cancelled or failed pass grades nothing;
 * - a coach failure never fails the review.
 */
export class ReviewSession {
    private readonly game: ReviewGame;
    private readonly deps: SessionDeps;
    private readonly options: ReviewOptions;
    private readonly listener: SessionListener;
    private readonly plyCount: number;

    private phase: SessionPhase = "idle";
    private positions: (PositionAnalysis | null)[];
    private moves: (MoveReview | null)[];
    private coach: (CoachEntry | null)[];
    private stats: GameStats | null = null;
    private summary: SummaryEntry | null = null;
    private usage: LlmUsage = emptyUsage();
    private coachHalted: CoachFailure | null = null;
    private engineError: string | null = null;
    /** Opening name handed to the coach: the name at the last book move. */
    private opening: string | null = null;

    private readonly scheduler: Scheduler;
    private focused: number | null = null;
    /** Serialises the engine probes of all coach jobs: one probe at a time per session. */
    private probeChain: Promise<unknown> = Promise.resolve();
    private failures = 0;
    private wave = 0;

    private restored = false;
    private started = false;
    private cancelledBeforeStart = false;
    /** True while `start()` or `retryCoach()` is in flight. */
    private running = false;
    /** Listener calls are allowed only while a run is in flight. */
    private open = false;
    private controller: AbortController | null = null;
    private runCancelled = false;
    private retryPromise: Promise<void> | null = null;

    constructor(
        game: ReviewGame,
        deps: SessionDeps,
        options: ReviewOptions,
        listener: SessionListener = {},
    ) {
        this.game = game;
        this.deps = deps;
        this.options = options;
        this.listener = listener;
        this.plyCount = game.plies.length;
        this.positions = emptyArray(this.plyCount + 1);
        this.moves = emptyArray(this.plyCount + 1);
        this.coach = emptyArray(this.plyCount + 1);
        this.scheduler = new Scheduler(options.coach.concurrency);
    }

    /** Wraps a finished (e.g. loaded from disk) review so that focus()/retryCoach() work on it. */
    static restore(
        result: ReviewResult,
        deps: SessionDeps,
        options: ReviewOptions,
        listener?: SessionListener,
    ): ReviewSession {
        const session = new ReviewSession(result.game, deps, options, listener);
        const length = session.plyCount + 1;
        if (
            result.positions.length !== length ||
            result.moves.length !== length ||
            result.coach.length !== length
        ) {
            throw new RangeError(
                `A stored review of a game of ${session.plyCount} plies needs arrays of length ${length}`,
            );
        }
        session.restored = true;
        session.phase = FINAL_PHASES.includes(result.phase) ? result.phase : "cancelled";
        session.positions = [...result.positions];
        session.moves = [...result.moves];
        // An interrupted job left behind by a crash or a save made mid-run is not coming back.
        session.coach = result.coach.map((entry) =>
            entry !== null && (entry.status === "queued" || entry.status === "running")
                ? { ...entry, status: "skipped" }
                : entry,
        );
        session.stats = result.stats;
        session.summary =
            result.summary !== null && result.summary.status === "running"
                ? { ...result.summary, status: "skipped" }
                : result.summary;
        session.usage = { ...result.usage };
        session.coachHalted = result.coachHalted;
        session.engineError = result.engineError;
        for (let p = session.plyCount; p >= 1; p--) {
            const review = session.moves[p];
            if (review?.classification === "book") {
                session.opening = review.opening;
                break;
            }
        }
        return session;
    }

    get busy(): boolean {
        return this.running;
    }

    /**
     * Runs the whole review. Resolves with the final snapshot in every case: phase "done",
     * "cancelled" (after cancel()) or "error" (engine failure; `engineError` set). Calling it twice,
     * or on a restored session, throws.
     */
    start(): Promise<ReviewResult> {
        if (this.restored) throw new Error("start() cannot be called on a restored review");
        if (this.started) throw new Error("start() was already called on this review");
        this.started = true;
        return this.run();
    }

    /** Stops whatever is running (engine pass, coach jobs, summary, a retry). Idempotent; legal at any time. */
    cancel(): void {
        if (!this.started && !this.restored) {
            this.cancelledBeforeStart = true;
            return;
        }
        if (!this.running || this.runCancelled) return;
        this.runCancelled = true;
        this.controller?.abort();
        this.skipQueued();
    }

    /** The ply the user is looking at (null = none): its coach job jumps the queue. */
    focus(ply: number | null): void {
        const previous = this.focused;
        this.focused = ply;
        if (previous !== null && previous !== ply) {
            const base = this.basePriority(previous);
            if (base !== null) this.scheduler.setPriority(jobKey(previous), base);
        }
        if (ply !== null) this.scheduler.setPriority(jobKey(ply), -1);
    }

    /**
     * (Re-)runs the coach for every eligible ply (graded, not forced) whose entry is missing,
     * "error" or "skipped" — all of them, or only the given plies — then the summary if it is
     * missing or did not succeed. Clears `coachHalted`. Resolves when everything has finished.
     * No-op without an LLM. Throws while `start()` is in flight or before the review has run;
     * while a retry is in flight it returns that retry's promise.
     */
    retryCoach(plies?: number[]): Promise<void> {
        if (this.retryPromise !== null) return this.retryPromise;
        if (this.running) throw new Error("retryCoach() cannot run while the review is running");
        if (!this.started && !this.restored) {
            throw new Error("retryCoach() needs a review that has run or was restored");
        }
        const provider = this.deps.llm;
        if (!provider) return Promise.resolve();
        const promise = this.runRetry(provider, plies).finally(() => {
            this.retryPromise = null;
        });
        this.retryPromise = promise;
        return promise;
    }

    /** Deep-enough copy of the current state (arrays are new; entries are the same immutable objects that were emitted). */
    snapshot(): ReviewResult {
        return {
            game: this.game,
            phase: this.phase,
            positions: [...this.positions],
            moves: [...this.moves],
            coach: [...this.coach],
            stats: this.stats,
            summary: this.summary,
            usage: { ...this.usage },
            coachHalted: this.coachHalted,
            engineError: this.engineError,
        };
    }

    // -----------------------------------------------------------------------------------------
    // Runs
    // -----------------------------------------------------------------------------------------

    private beginRun() {
        this.running = true;
        this.open = true;
        this.runCancelled = false;
        this.controller = new AbortController();
    }

    private endRun(phase: SessionPhase): void {
        this.setPhase(phase);
        this.open = false;
        this.running = false;
        this.controller = null;
    }

    private async run(): Promise<ReviewResult> {
        this.beginRun();
        if (this.cancelledBeforeStart) {
            this.runCancelled = true;
            this.endRun("cancelled");
            return this.snapshot();
        }
        try {
            let graded = false;
            try {
                graded = await this.engineStage();
            } catch (error) {
                // A defect in the pass itself (a game object that does not hold together, a
                // grading rule that throws) ends the review like an engine failure: the caller
                // gets a result with an error, never a rejection it was told not to expect.
                const detail = error instanceof Error ? error.message : String(error);
                this.failEngine(`The analysis stopped on an unexpected error: ${detail}`);
            }
            if (graded && !this.runCancelled && this.options.coach.enabled && this.deps.llm) {
                await this.coachStage(this.deps.llm, this.gradedPlies(), true);
            }
        } finally {
            const phase =
                this.engineError !== null ? "error" : this.runCancelled ? "cancelled" : "done";
            this.endRun(phase);
        }
        return this.snapshot();
    }

    private async runRetry(provider: LlmProvider, plies: number[] | undefined): Promise<void> {
        const before = this.phase;
        this.beginRun();
        try {
            this.failures = 0;
            this.wave++;
            this.coachHalted = null;
            this.emit((l) => l.onCoachHalted?.(null));
            const wanted = plies === undefined ? null : new Set(plies);
            const eligible = this.gradedPlies().filter((p) => {
                const status = this.coach[p]?.status;
                const missing = status === undefined || status === "error" || status === "skipped";
                return missing && (wanted === null || wanted.has(p));
            });
            const summaryStatus = this.summary?.status;
            const redoSummary =
                summaryStatus === undefined ||
                summaryStatus === "error" ||
                summaryStatus === "skipped";
            await this.coachStage(provider, eligible, redoSummary);
        } finally {
            let phase: SessionPhase;
            if (this.runCancelled) phase = "cancelled";
            else if (before === "error") phase = "error";
            else if (before === "cancelled" && this.moves.slice(1).some((m) => m === null)) {
                phase = "cancelled";
            } else phase = "done";
            this.endRun(phase);
        }
    }

    /**
     * Engine pass, reconciliation and grading. Returns true when every ply has been graded; false
     * when the pass was cancelled or failed (then nothing is graded).
     */
    private async engineStage(): Promise<boolean> {
        const game = this.game;
        const n = this.plyCount;
        const total = n + 1;
        const signal = (this.controller as AbortController).signal;
        this.setPhase("engine");

        let done = 0;
        const queryToPosition: number[] = [];
        const queries: EngineQuery[] = [];
        for (let i = n; i >= 0; i--) {
            const terminal = terminalAt(game, i);
            if (terminal !== null) {
                this.setPosition(terminalPosition(i, positionFen(game, i), terminal));
                done++;
            } else {
                queryToPosition.push(i);
                queries.push({
                    fen: game.rootFen,
                    moves: mainlineUci(game, i),
                    multipv: this.options.multipv,
                });
            }
        }
        if (done > 0) this.emit((l) => l.onEngineProgress?.(done, total));

        const bookPromise = this.lookUpBook();

        let passOpen = true;
        const fill = (query: number, lines: EngineLine[]) => {
            const index = queryToPosition[query];
            if (index === undefined || this.positions[index] !== null) return;
            this.setPosition(analysedPosition(index, positionFen(game, index), lines));
            done++;
            this.emit((l) => l.onEngineProgress?.(done, total));
        };

        let results: EngineLine[][] = [];
        if (queries.length > 0) {
            try {
                results = await this.deps.engine.analyze(queries, {
                    limit: this.options.limit,
                    purpose: "main",
                    signal,
                    onResult: (query, lines) => {
                        if (passOpen && !this.runCancelled) fill(query, lines);
                    },
                });
            } catch (error) {
                passOpen = false;
                if (!this.runCancelled && !isAbortError(error)) {
                    this.failEngine(error instanceof Error ? error.message : String(error));
                } else {
                    this.runCancelled = true;
                }
                return false;
            }
        }
        passOpen = false;
        if (this.runCancelled) return false;

        for (let q = 0; q < queryToPosition.length; q++) fill(q, results[q] ?? []);

        const reconciled = reconcileGame(game, this.positions);
        for (let i = 0; i <= n; i++) {
            const position = reconciled[i];
            if (position !== this.positions[i] && position !== null) this.setPosition(position);
        }

        const book = await bookUnlessAborted(bookPromise, signal, n);
        if (this.runCancelled) return false;
        this.opening = book.opening;

        // Every move is graded before any grade is stored: the game is graded as a whole or not
        // at all, also when a rule throws half-way.
        const graded: (MoveReview | null)[] = [null];
        for (let p = 1; p <= n; p++) {
            graded.push(
                classifyMove({
                    ply: game.plies[p - 1],
                    before: this.positions[p - 1] as PositionAnalysis,
                    after: this.positions[p] as PositionAnalysis,
                    previousPly: p >= 2 ? game.plies[p - 2] : null,
                    previous: graded[p - 1],
                    isBook: p <= book.lastBookPly,
                    opening: book.openingAt[p] ?? null,
                }),
            );
        }
        const stats = computeStats(game, this.positions, graded);
        for (let p = 1; p <= n; p++) {
            const review = graded[p] as MoveReview;
            this.moves[p] = review;
            this.emit((l) => l.onMove?.(review));
        }
        this.stats = stats;
        this.emit((l) => l.onStats?.(stats));
        return true;
    }

    private failEngine(message: string) {
        this.engineError = message;
        this.controller?.abort();
        this.skipQueued();
    }

    /** Never rejects: a failed lookup means "no book". */
    private lookUpBook(): Promise<BookInfo> {
        const n = this.plyCount;
        const lookup = this.deps.book;
        if (!lookup || n === 0) return Promise.resolve(noBook(n));
        const fens = this.game.plies.slice(0, Math.min(n, BOOK.maxPly)).map((p) => p.fenAfter);
        return Promise.resolve()
            .then(() => lookup(fens))
            .then((names) => (Array.isArray(names) ? computeBook(names, n) : noBook(n)))
            .catch(() => noBook(n));
    }

    private async coachStage(
        provider: LlmProvider,
        plies: number[],
        withSummary: boolean,
    ): Promise<void> {
        this.setPhase("coach");
        const created: { ply: number; tier: CoachTier }[] = [];
        for (const p of plies) {
            const grade = this.moves[p]?.classification as NonNullable<
                MoveReview["classification"]
            >;
            const tier: CoachTier = DEEP_CLASSES.includes(grade) ? "deep" : "brief";
            this.setCoach(this.newEntry(p, tier));
            created.push({ ply: p, tier });
        }
        for (const { ply, tier } of created) {
            this.scheduler.add({
                key: jobKey(ply),
                priority: this.focused === ply ? -1 : (this.basePriority(ply) as number),
                run: (signal) => this.coachJob(provider, ply, tier, signal),
            });
        }
        await this.scheduler.idle();

        if (
            withSummary &&
            this.options.coach.summary &&
            this.coachHalted === null &&
            !this.runCancelled &&
            this.plyCount >= 2 &&
            this.stats !== null
        ) {
            await this.summaryJob(provider, this.stats);
        }
    }

    /** Plies a coach comment is written for: graded and not forced. */
    private gradedPlies(): number[] {
        const plies: number[] = [];
        for (let p = 1; p <= this.plyCount; p++) {
            const grade = this.moves[p]?.classification;
            if (grade !== null && grade !== undefined && grade !== "forced") plies.push(p);
        }
        return plies;
    }

    private basePriority(ply: number): number | null {
        const grade = this.moves[ply]?.classification;
        if (grade === null || grade === undefined) return null;
        return (KEY_CLASSES.includes(grade) ? 0 : ROUTINE_OFFSET) + ply;
    }

    private newEntry(ply: number, tier: CoachTier): CoachEntry {
        return {
            ply,
            tier,
            status: "queued",
            comment: null,
            unverified: [],
            probes: [],
            error: null,
            usage: null,
            model: null,
        };
    }

    // -----------------------------------------------------------------------------------------
    // Coach jobs
    // -----------------------------------------------------------------------------------------

    private async coachJob(
        provider: LlmProvider,
        ply: number,
        tier: CoachTier,
        signal: AbortSignal,
    ): Promise<void> {
        const startWave = this.wave;
        const base = this.newEntry(ply, tier);
        try {
            this.setCoach({ ...base, status: "running" });
            let dossier;
            try {
                dossier = buildMoveDossier({
                    game: this.game,
                    positions: this.positions,
                    moves: this.moves,
                    ply,
                    tier,
                    language: this.options.language,
                    perspective: this.options.perspective,
                    opening: this.opening,
                });
            } catch {
                this.setCoach({ ...base, status: "skipped" });
                return;
            }
            const probe =
                tier === "deep" && this.options.coach.tools
                    ? (input: ProbeInput) => this.probe(ply, input, signal)
                    : undefined;
            const explain = () =>
                explainMove({ provider, dossier, options: this.options.coach, probe, signal });

            let result: ExplainResult;
            try {
                result = await this.withRetry(explain, signal);
            } catch (error) {
                this.jobFailed(base, asLlmError(error), startWave);
                return;
            }
            this.setCoach({
                ...base,
                status: "done",
                comment: result.comment,
                unverified: result.unverified,
                probes: result.probes,
                usage: result.usage,
                model: result.model,
            });
            this.addUsage(result.usage);
            this.emit((l) => l.onTranscript?.(result.transcript));
            this.failures = 0;
            this.wave++;
        } catch (error) {
            // Defensive: a job must always end in a final status, or the snapshot would keep a
            // "running" entry forever.
            this.jobFailed(base, asLlmError(error), startWave);
        }
    }

    /** One more attempt after a pause when the first one failed for a transient reason. */
    private async withRetry<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
        try {
            return await attempt();
        } catch (error) {
            const failure = asLlmError(error);
            if (!TRANSIENT_KINDS.includes(failure.kind) || signal.aborted) throw failure;
            await pause(this.options.coach.retryDelayMs, signal);
            return await attempt();
        }
    }

    private jobFailed(base: CoachEntry, error: LlmError, startWave: number) {
        if (error.kind === "aborted") {
            this.setCoach({ ...base, status: "skipped" });
            return;
        }
        const failure = failureOf(error);
        this.setCoach({ ...base, status: "error", error: failure });
        if (error.fatal) {
            this.halt(failure);
            return;
        }
        // With several jobs in flight one outage fails them all at once; only the first failure
        // of a wave counts, so that it takes three separate failures in a row to stop the coach.
        if (startWave !== this.wave) return;
        this.failures++;
        this.wave++;
        if (this.failures >= MAX_FAILURES_IN_A_ROW) this.halt(failure);
    }

    private halt(failure: CoachFailure) {
        if (this.coachHalted !== null) return;
        this.coachHalted = failure;
        this.emit((l) => l.onCoachHalted?.(failure));
        this.skipQueued();
    }

    /** Aborts every running job and marks every queued one "skipped". */
    private skipQueued() {
        for (const key of this.scheduler.abort()) {
            const ply = Number(key.slice("ply-".length));
            const entry = this.coach[ply];
            if (entry && (entry.status === "queued" || entry.status === "running")) {
                this.setCoach({ ...entry, status: "skipped" });
            }
        }
    }

    private probe(ply: number, input: ProbeInput, signal: AbortSignal): Promise<ProbeOutcome> {
        const task = () => {
            if (signal.aborted) throw new ReviewAbortError();
            return runProbe(
                {
                    game: this.game,
                    ply,
                    positions: this.positions,
                    engine: this.deps.engine,
                    limit: this.options.probeLimit,
                    signal,
                },
                input,
            );
        };
        const result = this.probeChain.then(task, task);
        this.probeChain = result;
        return result;
    }

    private async summaryJob(provider: LlmProvider, stats: GameStats): Promise<void> {
        const signal = (this.controller as AbortController).signal;
        const base: SummaryEntry = {
            status: "running",
            summary: null,
            unverified: [],
            error: null,
            usage: null,
            model: null,
        };
        this.setSummary(base);
        try {
            const dossier = buildSummaryDossier({
                game: this.game,
                positions: this.positions,
                moves: this.moves,
                coach: this.coach,
                stats,
                language: this.options.language,
                perspective: this.options.perspective,
                opening: this.opening,
            });
            const result = await this.withRetry(
                () => summarizeGame({ provider, dossier, options: this.options.coach, signal }),
                signal,
            );
            this.setSummary({
                ...base,
                status: "done",
                summary: result.summary,
                unverified: result.unverified,
                usage: result.usage,
                model: result.model,
            });
            this.addUsage(result.usage);
            this.emit((l) => l.onTranscript?.(result.transcript));
        } catch (error) {
            const failure = asLlmError(error);
            this.setSummary(
                failure.kind === "aborted" || signal.aborted
                    ? { ...base, status: "skipped" }
                    : { ...base, status: "error", error: failureOf(failure) },
            );
        }
    }

    // -----------------------------------------------------------------------------------------
    // State changes (each one emits a fresh object)
    // -----------------------------------------------------------------------------------------

    private emit(call: (listener: SessionListener) => void) {
        if (!this.open) return;
        try {
            call(this.listener);
        } catch {
            // A broken listener must not break the review.
        }
    }

    private setPhase(phase: SessionPhase) {
        this.phase = phase;
        this.emit((l) => l.onPhase?.(phase));
    }

    private setPosition(position: PositionAnalysis) {
        this.positions[position.index] = position;
        this.emit((l) => l.onPosition?.(position));
    }

    private setCoach(entry: CoachEntry) {
        this.coach[entry.ply] = entry;
        this.emit((l) => l.onCoach?.(entry));
    }

    private setSummary(entry: SummaryEntry) {
        this.summary = entry;
        this.emit((l) => l.onSummary?.(entry));
    }

    private addUsage(usage: LlmUsage) {
        const total = addUsage(this.usage, usage);
        this.usage = total;
        this.emit((l) => l.onUsage?.({ ...total }));
    }
}
