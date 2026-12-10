import { createStore, type StoreApi } from "zustand/vanilla";
import { emptyUsage } from "@/review/coach/llm";
import type {
    CoachEntry,
    CoachFailure,
    Color,
    EngineLimit,
    GameStats,
    LlmUsage,
    MoveReview,
    PositionAnalysis,
    ReviewGame,
    ReviewResult,
    SessionPhase,
    SummaryEntry,
} from "@/review/types";
import type { AiCoachProvider } from "@/state/atoms";

export interface ReviewMeta {
    /** `LocalEngine.id` of the engine that ran the review (used to find it again for coach probes). */
    engineId: string | null;
    engineName: string;
    limit: EngineLimit;
    /** null: the review ran without the AI coach. */
    provider: AiCoachProvider | null;
    model: string | null;
    perspective: Color | "both";
    language: string;
    /** ISO date of the saved file this state came from or was written to; null while unsaved. */
    savedAt: string | null;
}

interface ReviewData {
    game: ReviewGame | null;
    /** game.key, or null when there is no review. */
    gameKey: string | null;
    phase: SessionPhase;
    /** A session (first run or a coach retry) is in flight for this tab. */
    running: boolean;
    positions: (PositionAnalysis | null)[];
    moves: (MoveReview | null)[];
    coach: (CoachEntry | null)[];
    stats: GameStats | null;
    summary: SummaryEntry | null;
    usage: LlmUsage;
    coachHalted: CoachFailure | null;
    engineError: string | null;
    engineProgress: { done: number; total: number };
    meta: ReviewMeta | null;
    /** Last main-line ply the user looked at while this review was shown (see the panel). */
    lastPly: number | null;
    /**
     * How far the tab's tree still is the reviewed game: main-line nodes 0..treeMatch are the
     * reviewed positions 0..treeMatch (`treeMatch(root, game)`); -1 = nothing matches.
     * Written by `ReviewLoader` only; every "which ply is this node" question reads it.
     */
    treeMatch: number;
    /** The engine error of this run has already been shown as a notification. */
    engineErrorSeen: boolean;
}

interface ReviewActions {
    /** Resets everything for a new run: arrays of length N + 1 filled with null, phase "engine", running. */
    begin(game: ReviewGame, meta: ReviewMeta): void;
    /** A finished or loaded review; not running. */
    adopt(result: ReviewResult, meta: ReviewMeta): void;
    /** Final snapshot of a run; not running; keeps meta. */
    finish(result: ReviewResult): void;
    setRunning(running: boolean): void;
    setPhase(phase: SessionPhase): void;
    setEngineProgress(done: number, total: number): void;
    /** By `position.index`. */
    putPosition(position: PositionAnalysis): void;
    /** By `move.ply`. */
    putMove(move: MoveReview): void;
    /** By `entry.ply`. */
    putCoach(entry: CoachEntry): void;
    setStats(stats: GameStats): void;
    setSummary(summary: SummaryEntry | null): void;
    setUsage(usage: LlmUsage): void;
    setCoachHalted(failure: CoachFailure | null): void;
    setSavedAt(savedAt: string | null): void;
    setMeta(meta: ReviewMeta): void;
    setLastPly(ply: number | null): void;
    setTreeMatch(match: number): void;
    markEngineErrorSeen(): void;
    /** Back to "no review". */
    reset(): void;
}

export interface ReviewStoreState extends ReviewData, ReviewActions {}
export type ReviewStore = StoreApi<ReviewStoreState>;

function emptyData(): ReviewData {
    return {
        game: null,
        gameKey: null,
        phase: "idle",
        running: false,
        positions: [],
        moves: [],
        coach: [],
        stats: null,
        summary: null,
        usage: emptyUsage(),
        coachHalted: null,
        engineError: null,
        engineProgress: { done: 0, total: 0 },
        meta: null,
        lastPly: null,
        treeMatch: -1,
        engineErrorSeen: false,
    };
}

function nulls<T>(length: number): (T | null)[] {
    return new Array<T | null>(length).fill(null);
}

function analysedCount(positions: (PositionAnalysis | null)[]): number {
    return positions.reduce((count, p) => (p === null ? count : count + 1), 0);
}

/** The arrays and results of a snapshot, as store fields (arrays copied: the store owns them). */
function resultData(result: ReviewResult) {
    return {
        game: result.game,
        gameKey: result.game.key,
        phase: result.phase,
        positions: [...result.positions],
        moves: [...result.moves],
        coach: [...result.coach],
        stats: result.stats,
        summary: result.summary,
        usage: { ...result.usage },
        coachHalted: result.coachHalted,
        engineError: result.engineError,
        engineProgress: {
            done: analysedCount(result.positions),
            total: result.positions.length,
        },
    };
}

/** Copy of `array` with `value` at `index`; null when the index is out of range. */
function replaced<T>(array: (T | null)[], index: number, value: T): (T | null)[] | null {
    if (!Number.isInteger(index) || index < 0 || index >= array.length) return null;
    const copy = array.slice();
    copy[index] = value;
    return copy;
}

function createReviewStore(): ReviewStore {
    return createStore<ReviewStoreState>()((set, get) => ({
        ...emptyData(),
        begin(game, meta) {
            const length = game.plies.length + 1;
            set({
                ...emptyData(),
                game,
                gameKey: game.key,
                phase: "engine",
                running: true,
                positions: nulls(length),
                moves: nulls(length),
                coach: nulls(length),
                engineProgress: { done: 0, total: length },
                meta,
            });
        },
        adopt(result, meta) {
            set({
                ...emptyData(),
                ...resultData(result),
                meta,
                engineErrorSeen: result.engineError !== null,
            });
        },
        finish(result) {
            set({ ...resultData(result), running: false });
        },
        setRunning(running) {
            set({ running });
        },
        setPhase(phase) {
            set({ phase });
        },
        setEngineProgress(done, total) {
            set({ engineProgress: { done, total } });
        },
        putPosition(position) {
            const positions = replaced(get().positions, position.index, position);
            if (positions !== null) set({ positions });
        },
        putMove(move) {
            const moves = replaced(get().moves, move.ply, move);
            if (moves !== null) set({ moves });
        },
        putCoach(entry) {
            const coach = replaced(get().coach, entry.ply, entry);
            if (coach !== null) set({ coach });
        },
        setStats(stats) {
            set({ stats });
        },
        setSummary(summary) {
            set({ summary });
        },
        setUsage(usage) {
            set({ usage });
        },
        setCoachHalted(coachHalted) {
            set({ coachHalted });
        },
        setSavedAt(savedAt) {
            const meta = get().meta;
            if (meta !== null) set({ meta: { ...meta, savedAt } });
        },
        setMeta(meta) {
            set({ meta });
        },
        setLastPly(lastPly) {
            set({ lastPly });
        },
        setTreeMatch(treeMatch) {
            set({ treeMatch });
        },
        markEngineErrorSeen() {
            set({ engineErrorSeen: true });
        },
        reset() {
            set(emptyData());
        },
    }));
}

const stores = new Map<string, ReviewStore>();

/** The review store of an analysis tab, created on first use. */
export function getReviewStore(tabId: string): ReviewStore {
    let store = stores.get(tabId);
    if (store === undefined) {
        store = createReviewStore();
        stores.set(tabId, store);
    }
    return store;
}

export function peekReviewStore(tabId: string): ReviewStore | undefined {
    return stores.get(tabId);
}

export function disposeReviewStore(tabId: string): void {
    stores.delete(tabId);
}

/**
 * Tabs closed with the controller's `disposeReview`. A render or loader call of the closing tab can
 * still arrive afterwards; without this it would rebuild a store that nothing frees again.
 */
const closedTabs = new Set<string>();

export function markReviewTabClosed(tabId: string): void {
    closedTabs.add(tabId);
}

/** A review is started in the tab again (an id is only reused by tests). */
export function reopenReviewTab(tabId: string): void {
    closedTabs.delete(tabId);
}

export function isReviewTabClosed(tabId: string): boolean {
    return closedTabs.has(tabId);
}

/**
 * Game key of the run in flight per tab, from its start until its final save has been written
 * (kept by the controller): another tab showing the same game must not start the same paid work,
 * and re-reads the file once the entry goes.
 */
const runningGames = new Map<string, string>();
const runningGamesListeners = new Set<() => void>();

export function setRunningGame(tabId: string, key: string | null): void {
    if ((runningGames.get(tabId) ?? null) === key) return;
    if (key === null) runningGames.delete(tabId);
    else runningGames.set(tabId, key);
    for (const listener of runningGamesListeners) listener();
}

/** For `useSyncExternalStore`: called whenever a run starts or ends in any tab. */
export function subscribeRunningGames(listener: () => void): () => void {
    runningGamesListeners.add(listener);
    return () => {
        runningGamesListeners.delete(listener);
    };
}

/** A tab other than `tabId` has a run in flight for the game `key`. */
export function isGameRunningElsewhere(tabId: string | null, key: string | null): boolean {
    if (key === null || key === "") return false;
    for (const [other, running] of runningGames) {
        if (other !== tabId && running === key) return true;
    }
    return false;
}

function noop() {}

/** A store that never changes, for components rendered outside an analysis tab. */
export const EMPTY_REVIEW_STORE: ReviewStore = createStore<ReviewStoreState>()(() => ({
    ...emptyData(),
    begin: noop,
    adopt: noop,
    finish: noop,
    setRunning: noop,
    setPhase: noop,
    setEngineProgress: noop,
    putPosition: noop,
    putMove: noop,
    putCoach: noop,
    setStats: noop,
    setSummary: noop,
    setUsage: noop,
    setCoachHalted: noop,
    setSavedAt: noop,
    setMeta: noop,
    setLastPly: noop,
    setTreeMatch: noop,
    markEngineErrorSeen: noop,
    reset: noop,
}));
