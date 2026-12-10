import { INITIAL_FEN } from "chessops/fen";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { Token } from "@/bindings";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { ReviewTabContext } from "@/components/panels/review/ReviewContext";
import ReviewLoader from "@/components/panels/review/ReviewLoader";
import { buildReviewGame } from "@/review/game";
import {
  disposeReviewStore,
  getReviewStore,
  peekReviewStore,
  type ReviewMeta,
} from "@/state/store/review";
import { createTreeStore } from "@/state/store/tree";
import { innerParsePGN } from "../chess";
import { disposeReview } from "../review/controller";
import { pathOfPly, treeGameKey } from "../review/fromTree";
import { defaultTree } from "../treeReducer";

vi.mock("@/bindings", () => ({ commands: {} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const meta: ReviewMeta = {
  engineId: "sf",
  engineName: "Stockfish",
  limit: { type: "depth", value: 12 },
  provider: null,
  model: null,
  perspective: "both",
  language: "English",
  savedAt: null,
};

const SANS = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6"];

let unmount: (() => void) | null = null;

function setup(tabId: string) {
  disposeReviewStore(tabId);
  const tokens: Token[] = SANS.map((value) => ({ type: "San", value }));
  const tree = createTreeStore(undefined, {
    ...defaultTree(),
    root: innerParsePGN(tokens, INITIAL_FEN).root,
  });
  const game = buildReviewGame(INITIAL_FEN, SANS);
  expect(treeGameKey(tree.getState().root)).toBe(game.key);
  const review = getReviewStore(tabId);
  // Running: the loader then never tries to read a saved review.
  review.getState().begin(game, meta);

  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        ReviewTabContext.Provider,
        { value: tabId },
        createElement(TreeStateContext.Provider, { value: tree }, createElement(ReviewLoader)),
      ),
    );
  });
  unmount = () => {
    act(() => root.unmount());
    disposeReviewStore(tabId);
  };
  expect(review.getState().treeMatch).toBe(6);
  return { tree, review };
}

afterEach(() => {
  unmount?.();
  unmount = null;
});

test("a main-line change that moves the position keeps lastPly inside the reviewed game", () => {
  const { tree, review } = setup("loader-promote");

  // A line played from ply 2, as a line chip does.
  act(() => tree.getState().goToMove(pathOfPly(2)));
  act(() => tree.getState().makeMoves({ payload: ["Bc4", "Nf6", "d3"], changeHeaders: false }));
  expect(review.getState().lastPly).toBe(2);

  // Promoting it changes the main line and the position in one tree update: the position is
  // then main-line ply 5, which the review no longer covers.
  act(() => tree.getState().promoteVariation(tree.getState().position));
  const s = review.getState();
  expect(s.treeMatch).toBe(2);
  expect(s.lastPly).toBe(2);
});

test("lastPly is dropped when the main line no longer reaches it", () => {
  const { tree, review } = setup("loader-cut");
  act(() => tree.getState().goToMove(pathOfPly(5)));
  expect(review.getState().lastPly).toBe(5);

  // Into a side line from ply 1, then the main line is cut after ply 2 while it is shown.
  act(() => tree.getState().goToMove(pathOfPly(1)));
  act(() => tree.getState().makeMoves({ payload: ["c5"], changeHeaders: false }));
  act(() => tree.getState().goToMove(pathOfPly(5)));
  act(() => tree.getState().goToMove([0, 1]));
  expect(review.getState().lastPly).toBe(5);
  act(() => tree.getState().deleteMove(pathOfPly(3)));
  const s = review.getState();
  expect(s.treeMatch).toBe(2);
  expect(s.lastPly).toBeNull();
});

test("a render that arrives after the tab was closed does not create its store again", () => {
  const tabId = "loader-closed";
  getReviewStore(tabId);
  disposeReview(tabId);
  expect(peekReviewStore(tabId)).toBeUndefined();

  const tokens: Token[] = SANS.map((value) => ({ type: "San", value }));
  const tree = createTreeStore(undefined, {
    ...defaultTree(),
    root: innerParsePGN(tokens, INITIAL_FEN).root,
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        ReviewTabContext.Provider,
        { value: tabId },
        createElement(TreeStateContext.Provider, { value: tree }, createElement(ReviewLoader)),
      ),
    );
  });
  act(() => tree.getState().goToMove(pathOfPly(3)));
  expect(peekReviewStore(tabId)).toBeUndefined();
  act(() => root.unmount());
});
