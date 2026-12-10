import { makeSquare } from "chessops";
import { useAtomValue } from "jotai";
import { useContext, useMemo, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import type { MoveClass } from "@/review/types";
import { enginesAtom, reviewBoardHintsAtom } from "@/state/atoms";
import {
    EMPTY_REVIEW_STORE,
    getReviewStore,
    isGameRunningElsewhere,
    isReviewTabClosed,
    type ReviewStore,
    type ReviewStoreState,
    subscribeRunningGames,
} from "@/state/store/review";
import { getMoveDestination } from "@/utils/chess";
import type { LocalEngine } from "@/utils/engines";
import { type BoardHints, computeBoardHints } from "@/utils/review/boardHints";
import { pathOfPly, plyOfPath, treeGameKey } from "@/utils/review/fromTree";
import type { TreeNode } from "@/utils/treeReducer";
import { ReviewTabContext } from "./ReviewContext";

/** Tab id of the analysis tab the component belongs to; null outside an analysis tab. */
export function useReviewTabId(): string | null {
    return useContext(ReviewTabContext);
}

/**
 * The tab's review store, or a store that never changes outside an analysis tab and in a tab that
 * was just closed (a render can still arrive after `disposeReview`).
 */
export function useReviewStoreApi(): ReviewStore {
    const tabId = useReviewTabId();
    return tabId === null || isReviewTabClosed(tabId) ? EMPTY_REVIEW_STORE : getReviewStore(tabId);
}

export function useReview<T>(selector: (s: ReviewStoreState) => T): T {
    return useStore(useReviewStoreApi(), selector);
}

/**
 * Ply of the tree's current node when it is one of the reviewed positions (ply 0 = root), else
 * null. The store's `treeMatch` is the only source for "is this node part of the reviewed game".
 */
export function useCurrentReviewPly(): number | null {
    const store = useContext(TreeStateContext)!;
    const ply = useStore(store, (s) => plyOfPath(s.position));
    const match = useReview((s) => s.treeMatch);
    return ply !== null && ply <= match ? ply : null;
}

/** Grade of a main-line move cell; null for variations, moves changed since the review, or no review. */
export function useMoveGrade(movePath: number[]): MoveClass | null {
    const ply = plyOfPath(movePath);
    return useReview((s) =>
        ply !== null && ply >= 1 && ply <= s.treeMatch
            ? (s.moves[ply]?.classification ?? null)
            : null,
    );
}

/** Key of the tab tree's main line (see `treeGameKey`). */
export function useTreeGameKey(): string {
    const store = useContext(TreeStateContext)!;
    return useStore(store, (s) => treeGameKey(s.root));
}

/**
 * Another tab has a run in flight for the game this tab shows or the review it holds: this tab
 * must not start the same paid work. Updates by itself when that run starts or ends.
 */
export function useRunningElsewhere(): boolean {
    const tabId = useReviewTabId();
    const treeKey = useTreeGameKey();
    const gameKey = useReview((s) => s.gameKey);
    return useSyncExternalStore(
        subscribeRunningGames,
        () => isGameRunningElsewhere(tabId, treeKey) || isGameRunningElsewhere(tabId, gameKey),
    );
}

/** What the board draws for the current node. */
export function useReviewBoardHints(node: TreeNode, annotationShown: boolean): BoardHints {
    const ply = useCurrentReviewPly();
    const reviewPly = useReview((s) =>
        ply !== null && ply >= 1 ? (s.game?.plies[ply - 1] ?? null) : null,
    );
    const review = useReview((s) => (ply !== null ? (s.moves[ply] ?? null) : null));
    const position = useReview((s) => (ply !== null ? (s.positions[ply] ?? null) : null));
    const enabled = useAtomValue(reviewBoardHintsAtom);
    const square = getMoveDestination(node);
    const destination = square === undefined ? null : makeSquare(square);
    return useMemo(
        () =>
            computeBoardHints({
                ply: reviewPly,
                review,
                position,
                destination,
                annotationShown,
                enabled,
            }),
        [reviewPly, review, position, destination, annotationShown, enabled],
    );
}

/**
 * The installed local engine that ran the review, for the coach's engine checks; null when it
 * has been removed since (the coach then works without them).
 */
export function useReviewEngine(): LocalEngine | null {
    const engineId = useReview((s) => s.meta?.engineId ?? null);
    const engines = useAtomValue(enginesAtom);
    if (engineId === null) return null;
    return (
        (engines ?? []).find((e): e is LocalEngine => e.type === "local" && e.id === engineId) ??
        null
    );
}

/**
 * Navigates the tree to a reviewed ply. Does nothing for a ply the tree no longer holds as the
 * reviewed game (a stale review): `goToMove` would accept a path that does not exist.
 */
export function useGoToPly(): (ply: number) => void {
    const treeStore = useContext(TreeStateContext)!;
    const goToMove = useStore(treeStore, (s) => s.goToMove);
    const api = useReviewStoreApi();
    return (ply: number) => {
        if (ply >= 0 && ply <= api.getState().treeMatch) goToMove(pathOfPly(ply));
    };
}
