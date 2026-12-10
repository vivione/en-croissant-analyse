import { getDefaultStore } from "jotai";
import type { GoMode } from "@/bindings";
import { defaultReviewOptions } from "@/review/constants";
import { ReviewEngineError } from "@/review/errors";
import { ReviewSession } from "@/review/session";
import type {
    BookLookup,
    Color,
    EngineLimit,
    ReviewEngine,
    ReviewGame,
    ReviewOptions,
    ReviewResult,
    SessionListener,
} from "@/review/types";
import { enableAllAtom } from "@/state/atoms";
import {
    getReviewStore,
    peekReviewStore,
    disposeReviewStore,
    isGameRunningElsewhere,
    isReviewTabClosed,
    markReviewTabClosed,
    reopenReviewTab,
    setRunningGame,
    type ReviewMeta,
    type ReviewStore,
    type ReviewStoreState,
} from "@/state/store/review";
import type { LocalEngine } from "@/utils/engines";
import { type CoachSetup, readCoachSetup, readCoachStatus } from "./coachSetup";
import { deleteReview, isSavable, loadReview, sanitizeResult, saveReview } from "./persistence";
import { tauriBook } from "./tauriBook";
import { createTauriReviewEngine, goModeToLimit } from "./tauriEngine";

/**
 * Runs reviews outside React, one per analysis tab: the board and side-panel tabs unmount their
 * content on every switch, so anything owned by a component would die with it. Components only
 * subscribe to the tab's review store and call the functions below. No translations and no
 * notifications here: errors go into the store and the React side shows them.
 */

export interface ControllerDeps {
    createEngine: typeof createTauriReviewEngine;
    book: BookLookup;
    readCoachSetup: typeof readCoachSetup;
    readCoachStatus: typeof readCoachStatus;
    save: typeof saveReview;
    load: typeof loadReview;
    remove: typeof deleteReview;
    /** Stops the tab's live engines so that they do not compete with the review. */
    pauseLiveEngines(): void;
}

const DEFAULT_DEPS: ControllerDeps = {
    createEngine: createTauriReviewEngine,
    book: tauriBook,
    readCoachSetup,
    readCoachStatus,
    save: saveReview,
    load: loadReview,
    remove: deleteReview,
    pauseLiveEngines() {
        try {
            getDefaultStore().set(enableAllAtom, false);
        } catch {
            // Live engines that keep running only cost speed; the review must start anyway.
        }
    },
};

let deps: ControllerDeps = DEFAULT_DEPS;

/** Test seam: replaces the factories used to build the engine, book, provider setup and persistence. */
export function __setReviewControllerDeps(next: Partial<ControllerDeps> | null): void {
    deps = next === null ? DEFAULT_DEPS : { ...DEFAULT_DEPS, ...next };
}

/**
 * Throttle of the saves made while comments arrive. Short on purpose: nothing holds the window
 * open to save when the app closes, so what a closing app can lose is what arrived since the last
 * write.
 */
export const CHECKPOINT_INTERVAL_MS = 5_000;

/** One run (a first review or a coach retry) of a session; `session` is set right after construction. */
class Run {
    session!: ReviewSession;
    /** Time of the last throttled checkpoint write. */
    lastWrite: number | null = null;
    timer: ReturnType<typeof setTimeout> | null = null;
    ended = false;

    constructor(
        readonly kind: "start" | "retry",
        readonly generation: number,
        /** Overrides of the store's meta in this run's checkpoints (see `metaOf`). */
        readonly metaPatch: Partial<ReviewMeta>,
    ) {}
}

interface TabState {
    generation: number;
    /** The session whose run is in flight. */
    run: Run | null;
    /** `cancelReview` arrived while the run was still waiting for its coach setup. */
    cancelRequested: boolean;
    /** Ply the user looks at, handed to every session of the tab. */
    focus: number | null;
    loading: { key: string; promise: Promise<boolean> } | null;
}

const tabs = new Map<string, TabState>();
const autoStart = new Set<string>();

/**
 * One counter for all tabs: a disposed tab forgets its state, and a fresh state must never hand
 * out a number that an abandoned continuation of the old one still holds.
 */
let lastGeneration = 0;

function tabState(tabId: string): TabState {
    let tab = tabs.get(tabId);
    if (tab === undefined) {
        tab = {
            generation: ++lastGeneration,
            run: null,
            cancelRequested: false,
            focus: null,
            loading: null,
        };
        tabs.set(tabId, tab);
    }
    return tab;
}

function bumpGeneration(tab: TabState): number {
    tab.generation = ++lastGeneration;
    tab.cancelRequested = false;
    tab.loading = null;
    return tab.generation;
}

function isCurrent(tabId: string, generation: number): boolean {
    return tabs.get(tabId)?.generation === generation;
}

// ---------------------------------------------------------------------------------------------
// Save queue and checkpoints
// ---------------------------------------------------------------------------------------------

/**
 * Every save, delete and load goes through this chain: two writes never overlap, the file ends
 * up with the latest request (a delete requested after a write included), and a read never sees
 * a file whose delete is still pending.
 */
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

function metaOf(tabId: string, run: Run): ReviewMeta | null {
    const meta = peekReviewStore(tabId)?.getState().meta ?? null;
    return meta === null ? null : { ...meta, ...run.metaPatch };
}

/** Saves what the run has so far. Never awaited by the caller, never throws. */
function checkpoint(tabId: string, run: Run): void {
    let result: ReviewResult;
    try {
        result = sanitizeResult(run.session.snapshot());
    } catch {
        return;
    }
    const meta = metaOf(tabId, run);
    if (meta === null || !isSavable(result)) return;
    enqueue(() => deps.save(result, meta)).then(
        (savedAt) => {
            if (savedAt !== null && isCurrent(tabId, run.generation)) {
                peekReviewStore(tabId)?.getState().setSavedAt(savedAt);
            }
        },
        () => undefined,
    );
}

/** At most one write per CHECKPOINT_INTERVAL_MS; requests inside the interval arm one trailing write. */
function requestCheckpoint(tabId: string, run: Run): void {
    if (run.ended || run.timer !== null) return;
    const now = Date.now();
    if (run.lastWrite === null || now - run.lastWrite >= CHECKPOINT_INTERVAL_MS) {
        run.lastWrite = now;
        checkpoint(tabId, run);
        return;
    }
    run.timer = setTimeout(
        () => {
            run.timer = null;
            if (run.ended || !isCurrent(tabId, run.generation)) return;
            run.lastWrite = Date.now();
            checkpoint(tabId, run);
        },
        run.lastWrite + CHECKPOINT_INTERVAL_MS - now,
    );
}

/** Resolves once every save requested so far, and those they lead to, has been written. */
async function drainQueue(): Promise<void> {
    let current: Promise<unknown>;
    do {
        current = queue;
        await current;
    } while (current !== queue);
}

/**
 * Saves every run in flight now, without the throttle, and resolves when the save queue has
 * drained.
 */
export async function flushReviewCheckpoints(): Promise<void> {
    for (const [tabId, tab] of tabs) {
        const run = tab.run;
        if (run === null || run.ended) continue;
        if (run.timer !== null) {
            clearTimeout(run.timer);
            run.timer = null;
        }
        run.lastWrite = Date.now();
        checkpoint(tabId, run);
    }
    await drainQueue();
}

/**
 * Best-effort save when the page goes away (a reload, or a closing window where the webview still
 * raises the event). The write is asynchronous and may not finish, and closing the window is never
 * held back for it: what protects the comments is the short throttle above. Returns the
 * unregister function.
 */
export function saveReviewsOnUnload(): () => void {
    if (typeof window === "undefined") return () => undefined;
    const onUnload = () => {
        flushReviewCheckpoints().catch(() => undefined);
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
}

/** The run is over (finished, replaced or dropped): no more checkpoints from it. */
function endRun(tab: TabState, run: Run): void {
    run.ended = true;
    if (run.timer !== null) {
        clearTimeout(run.timer);
        run.timer = null;
    }
    if (tab.run === run) tab.run = null;
}

/** Stops the tab's run in flight, if any; its late callbacks are ignored (the generation moved on). */
function abandonRun(tabId: string, tab: TabState, keepProgress: boolean): number {
    const run = tab.run;
    // The snapshot is synchronous: it must be taken before the cancel turns the jobs "skipped".
    if (run !== null && keepProgress) checkpoint(tabId, run);
    const generation = bumpGeneration(tab);
    if (run !== null) {
        endRun(tab, run);
        run.session.cancel();
    }
    // The checkpoint above is queued: a tab that re-reads the file now reads it after the write.
    setRunningGame(tabId, null);
    return generation;
}

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

function listenerFor(tabId: string, store: ReviewStore, run: Run): SessionListener {
    const live = () => !run.ended && isCurrent(tabId, run.generation);
    const state = () => store.getState();
    return {
        onPhase(phase) {
            if (!live()) return;
            state().setPhase(phase);
            // The engine pass is complete: every ply is graded. A retry also announces "coach"
            // when it begins, but nothing new exists at that moment.
            if (phase === "coach" && run.kind === "start") checkpoint(tabId, run);
        },
        onEngineProgress(done, total) {
            if (live()) state().setEngineProgress(done, total);
        },
        onPosition(position) {
            if (live()) state().putPosition(position);
        },
        onMove(move) {
            if (live()) state().putMove(move);
        },
        onStats(stats) {
            if (live()) state().setStats(stats);
        },
        onCoach(entry) {
            if (!live()) return;
            state().putCoach(entry);
            if (entry.status === "done" || entry.status === "error") requestCheckpoint(tabId, run);
        },
        onSummary(entry) {
            if (!live()) return;
            state().setSummary(entry);
            if (entry.status !== "queued" && entry.status !== "running") {
                requestCheckpoint(tabId, run);
            }
        },
        onUsage(usage) {
            if (live()) state().setUsage(usage);
        },
        onCoachHalted(failure) {
            if (live()) state().setCoachHalted(failure);
        },
    };
}

function reviewOptions(
    limit: EngineLimit,
    perspective: Color | "both",
    setup: CoachSetup,
    tools: boolean,
): ReviewOptions {
    const options = defaultReviewOptions();
    return {
        ...options,
        limit,
        perspective,
        language: setup.language,
        coach: {
            ...options.coach,
            enabled: setup.provider !== null,
            concurrency: setup.concurrency,
            tools,
        },
    };
}

async function coachSetup(): Promise<CoachSetup> {
    try {
        return await deps.readCoachSetup();
    } catch {
        // `readCoachSetup` does not reject; should it ever, the review runs without the coach.
        return { ...deps.readCoachStatus(), provider: null };
    }
}

function resultOf(state: ReviewStoreState, game: ReviewGame): ReviewResult {
    return {
        game,
        phase: state.phase,
        positions: state.positions,
        moves: state.moves,
        coach: state.coach,
        stats: state.stats,
        summary: state.summary,
        usage: state.usage,
        coachHalted: state.coachHalted,
        engineError: state.engineError,
    };
}

/** Coach probes need an engine; a retry for a review whose engine is gone runs without them. */
const NO_ENGINE: ReviewEngine = {
    analyze: () => Promise.reject(new ReviewEngineError("no engine")),
};

/** The final save of a run, through the queue; `setSavedAt` only if nothing replaced the run. */
async function saveFinal(
    tabId: string,
    store: ReviewStore,
    generation: number,
    result: ReviewResult,
): Promise<void> {
    const meta = store.getState().meta;
    if (meta === null || !isSavable(result)) return;
    // The callers resolve whatever happens on disk: a failed write leaves the review unsaved.
    const savedAt = await enqueue(() => deps.save(result, meta)).catch(() => null);
    if (savedAt !== null && isCurrent(tabId, generation)) store.getState().setSavedAt(savedAt);
}

// ---------------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------------

export interface StartReviewArgs {
    tabId: string;
    game: ReviewGame;
    engine: LocalEngine;
    /** Depth / Time / Nodes only; any other mode rejects before anything is touched. */
    goMode: GoMode;
    perspective: Color | "both";
}

/**
 * Starts a review for the tab (cancelling one that is running there). Resolves when it has
 * finished, was cancelled or failed; rejects only for an invalid `goMode`.
 */
export async function startReview(args: StartReviewArgs): Promise<void> {
    const { tabId, game, engine, goMode, perspective } = args;
    const limit = goModeToLimit(goMode);
    if (limit === null) {
        throw new Error(`A review needs a depth, time or nodes limit, not "${goMode.t}"`);
    }
    reopenReviewTab(tabId);
    const tab = tabState(tabId);
    const generation = abandonRun(tabId, tab, true);

    setRunningGame(tabId, game.key);
    const store = getReviewStore(tabId);
    const status = deps.readCoachStatus();
    const available = status.unavailable === null;
    store.getState().begin(game, {
        engineId: engine.id,
        engineName: engine.name,
        limit,
        provider: available ? status.providerId : null,
        model: available ? status.model : null,
        perspective,
        language: status.language,
        savedAt: null,
    });
    deps.pauseLiveEngines();

    const setup = await coachSetup();
    if (!isCurrent(tabId, generation)) return;

    const options = reviewOptions(limit, perspective, setup, setup.tools);
    const run = new Run("start", generation, {});
    try {
        run.session = new ReviewSession(
            game,
            { engine: deps.createEngine({ tabId, engine }), book: deps.book, llm: setup.provider },
            options,
            listenerFor(tabId, store, run),
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        store.getState().finish({
            ...resultOf(store.getState(), game),
            phase: "error",
            engineError: message,
        });
        setRunningGame(tabId, null);
        return;
    }
    tab.run = run;
    run.session.focus(tab.focus);
    if (tab.cancelRequested) run.session.cancel();

    let result: ReviewResult;
    try {
        result = await run.session.start();
    } catch {
        // start() resolves in every documented case; should it reject, the run still ends.
        result = sanitizeResult(run.session.snapshot());
    }
    if (!isCurrent(tabId, generation)) return;
    endRun(tab, run);
    store.getState().finish(result);
    await saveFinal(tabId, store, generation, result);
    if (isCurrent(tabId, generation)) setRunningGame(tabId, null);
}

export function cancelReview(tabId: string): void {
    const tab = tabs.get(tabId);
    if (tab === undefined) return;
    if (tab.run !== null) {
        tab.run.session.cancel();
    } else if (isReviewRunning(tabId)) {
        // Still waiting for the coach setup: the session is cancelled as soon as it exists.
        tab.cancelRequested = true;
    }
}

export function isReviewRunning(tabId: string): boolean {
    return peekReviewStore(tabId)?.getState().running ?? false;
}

/** Tells the running session which ply the user is looking at. No-op without a session. */
export function focusReviewPly(tabId: string, ply: number | null): void {
    const tab = tabs.get(tabId);
    if (tab === undefined) return;
    tab.focus = ply;
    tab.run?.session.focus(ply);
}

/**
 * Another tab showing the same game may have written its file since this store last read or
 * wrote it. A retry built from this store would then overwrite that tab's comments, so the file,
 * the latest state on disk, replaces the store first. A store that never reached the disk keeps
 * its own data. Two retries running at the same time on one game still end with the last writer.
 * `stillWanted` is asked once the file has been read: the tab may have moved on meanwhile.
 */
async function adoptNewerSave(
    store: ReviewStore,
    stillWanted: () => boolean,
    running: boolean,
): Promise<void> {
    const { gameKey, meta } = store.getState();
    const known = meta?.savedAt ?? null;
    if (gameKey === null || known === null) return;
    const saved = await enqueue(() => deps.load(gameKey)).catch(() => null);
    const current = store.getState();
    // Compared with the store as it is after the read: a write of this tab's that was queued
    // before the read (the run's final save) has set its savedAt by then, and its file is not newer.
    if (saved === null || saved.savedAt === current.meta?.savedAt || current.gameKey !== gameKey) {
        return;
    }
    if (!stillWanted()) return;
    const { lastPly, treeMatch } = current;
    current.adopt(saved.result, saved.meta);
    // `adopt` is meant for a fresh load; this one happens on the game already shown.
    const adopted = store.getState();
    adopted.setLastPly(lastPly);
    adopted.setTreeMatch(treeMatch);
    if (running) adopted.setRunning(true);
}

/**
 * Takes over a newer saved file of the game the tab shows, when no run is in flight in the tab:
 * the tab may have loaded a checkpoint that another tab, still running, has written since. Called
 * when the tab's loader mounts and when another tab's run on the game ends.
 */
export async function refreshReviewFromDisk(tabId: string): Promise<void> {
    if (isReviewTabClosed(tabId) || isReviewRunning(tabId)) return;
    const store = peekReviewStore(tabId);
    if (store === undefined) return;
    const tab = tabState(tabId);
    if (tab.run !== null) return;
    const generation = tab.generation;
    await adoptNewerSave(
        store,
        () => isCurrent(tabId, generation) && !isReviewRunning(tabId),
        false,
    );
}

/**
 * Runs the coach for every eligible move that has no comment yet (never asked, failed or
 * skipped — all of them, or only the given plies) and a missing summary, with the coach settings
 * of now. Works on a review loaded from disk. `engine` is used for the coach's probes; null
 * disables probes for this run.
 */
export async function retryReviewCoach(args: {
    tabId: string;
    plies?: number[];
    engine: LocalEngine | null;
}): Promise<void> {
    const { tabId, plies, engine } = args;
    if (isReviewRunning(tabId)) return;
    const store = peekReviewStore(tabId);
    if (store === undefined || store.getState().game === null) return;
    const gameKey = store.getState().gameKey;
    // That tab pays for the same comments already; this one re-reads its file when it ends.
    if (isGameRunningElsewhere(tabId, gameKey)) return;
    const tab = tabState(tabId);
    const generation = bumpGeneration(tab);
    store.getState().setRunning(true);
    setRunningGame(tabId, gameKey);

    const setup = await coachSetup();
    if (!isCurrent(tabId, generation)) return;
    if (setup.provider === null || tab.cancelRequested) {
        store.getState().setRunning(false);
        setRunningGame(tabId, null);
        return;
    }
    await adoptNewerSave(store, () => isCurrent(tabId, generation), true);
    if (!isCurrent(tabId, generation)) return;
    const state = store.getState();
    const { game, meta } = state;
    if (tab.cancelRequested || game === null || meta === null) {
        store.getState().setRunning(false);
        setRunningGame(tabId, null);
        return;
    }

    const metaPatch: Partial<ReviewMeta> = {
        provider: setup.providerId,
        model: setup.model,
        language: setup.language,
    };
    const run = new Run("retry", generation, metaPatch);
    // Always a fresh session: a session keeps the provider it was built with, and a retry is
    // there to use the settings of now.
    try {
        run.session = ReviewSession.restore(
            resultOf(state, game),
            {
                engine: engine ? deps.createEngine({ tabId, engine }) : NO_ENGINE,
                book: null,
                llm: setup.provider,
            },
            reviewOptions(meta.limit, meta.perspective, setup, setup.tools && engine !== null),
            listenerFor(tabId, store, run),
        );
    } catch {
        store.getState().setRunning(false);
        setRunningGame(tabId, null);
        return;
    }
    tab.run = run;
    run.session.focus(tab.focus);

    let failed = false;
    try {
        await run.session.retryCoach(plies);
    } catch {
        // retryCoach() resolves in every documented case; should it reject, the run still ends.
        failed = true;
    }
    if (!isCurrent(tabId, generation)) return;
    endRun(tab, run);
    const current = store.getState().meta ?? meta;
    store.getState().setMeta({ ...current, ...metaPatch });
    const snapshot = run.session.snapshot();
    const result = failed ? sanitizeResult(snapshot) : snapshot;
    store.getState().finish(result);
    await saveFinal(tabId, store, generation, result);
    if (isCurrent(tabId, generation)) setRunningGame(tabId, null);
}

/**
 * Loads the saved review with this game key into the tab's store unless that store already shows
 * it or a review is running there. Resolves true when the store shows a review of this game
 * afterwards.
 */
export function ensureReviewLoaded(tabId: string, gameKey: string): Promise<boolean> {
    if (isReviewTabClosed(tabId)) return Promise.resolve(false);
    const store = getReviewStore(tabId);
    if (store.getState().gameKey === gameKey) return Promise.resolve(true);
    if (isReviewRunning(tabId)) return Promise.resolve(false);
    const tab = tabState(tabId);
    if (tab.loading !== null && tab.loading.key === gameKey) return tab.loading.promise;

    const generation = tab.generation;
    const load = async (): Promise<boolean> => {
        // Queued behind every pending write and delete: right after a discard the loader asks
        // again at once, and must not read the file before its delete has run.
        const saved = await enqueue(() => deps.load(gameKey));
        if (!isCurrent(tabId, generation) || isReviewRunning(tabId)) return false;
        if (store.getState().gameKey === gameKey) return true;
        if (saved === null) return false;
        store.getState().adopt(saved.result, saved.meta);
        return true;
    };
    const promise = load()
        .catch(() => false)
        .finally(() => {
            if (tab.loading?.promise === promise) tab.loading = null;
        });
    tab.loading = { key: gameKey, promise };
    return promise;
}

/** Forgets the review shown in the tab and deletes its saved file. */
export async function discardReview(tabId: string): Promise<void> {
    if (isReviewTabClosed(tabId)) return;
    const tab = tabState(tabId);
    abandonRun(tabId, tab, false);
    const store = peekReviewStore(tabId);
    const key = store?.getState().gameKey ?? null;
    store?.getState().reset();
    // Through the queue: a checkpoint write that is already queued must not bring the file back.
    if (key !== null) await enqueue(() => deps.remove(key)).catch(() => undefined);
}

/** Tab closed: one last checkpoint, then cancel, drop the session and the store. */
export function disposeReview(tabId: string): void {
    const tab = tabs.get(tabId);
    if (tab !== undefined) abandonRun(tabId, tab, true);
    tabs.delete(tabId);
    markReviewTabClosed(tabId);
    autoStart.delete(tabId);
    disposeReviewStore(tabId);
}

/** One-click start after a played game: remembered until the start form consumes it. */
export function requestReviewAutoStart(tabId: string): void {
    autoStart.add(tabId);
}

export function consumeReviewAutoStart(tabId: string): boolean {
    return autoStart.delete(tabId);
}
