import { notifications } from "@mantine/notifications";
import { IconX } from "@tabler/icons-react";
import { useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import {
  ensureReviewLoaded,
  focusReviewPly,
  refreshReviewFromDisk,
} from "@/utils/review/controller";
import { treeMatch } from "@/utils/review/fromTree";
import {
  useCurrentReviewPly,
  useReview,
  useReviewStoreApi,
  useReviewTabId,
  useRunningElsewhere,
  useTreeGameKey,
} from "./hooks";

function isReviewableKey(key: string): boolean {
  return key !== "" && !key.startsWith("invalid-");
}

/**
 * Keeps the tab's review store in step with the tab's tree. Mounted next to the board, not in the
 * Review panel: the side panels unmount on every switch, and the board and notation need the
 * review whichever panel is open.
 */
export default function ReviewLoader() {
  const { t } = useTranslation();
  const tabId = useReviewTabId();
  const api = useReviewStoreApi();
  const treeStore = useContext(TreeStateContext)!;
  const treeKey = useTreeGameKey();
  const running = useReview((s) => s.running);
  const gameKey = useReview((s) => s.gameKey);
  const game = useReview((s) => s.game);
  const engineError = useReview((s) => s.engineError);
  const engineErrorSeen = useReview((s) => s.engineErrorSeen);
  const engineName = useReview((s) => s.meta?.engineName ?? "");
  const ply = useCurrentReviewPly();
  const elsewhere = useRunningElsewhere();

  // `running` and `gameKey` are dependencies on purpose: a load refused while another review was
  // running is retried when it ends, and a discarded review is looked up again (its file is gone
  // by then, the controller queues the read behind the delete). `elsewhere` too: the file another
  // tab writes for this game appears, or changes, when its run ends.
  useEffect(() => {
    if (tabId === null || running || gameKey === treeKey || !isReviewableKey(treeKey)) return;
    void ensureReviewLoaded(tabId, treeKey);
  }, [tabId, treeKey, running, gameKey, elsewhere]);

  // On every mount (each tab switch) and whenever a run on this game ends in another tab: a review
  // loaded from a checkpoint of that run is replaced by what the file holds now.
  useEffect(() => {
    if (tabId === null || running) return;
    void refreshReviewFromDisk(tabId);
  }, [tabId, running, elsewhere]);

  // The key changes exactly when the main line does; the root is read here, not subscribed to.
  useEffect(() => {
    const match = game === null ? -1 : treeMatch(treeStore.getState().root, game);
    const state = api.getState();
    state.setTreeMatch(match);
    // A last ply past the match is a move the game no longer has: "Back to the game" could not
    // reach it and the move card would describe it as if it were still played.
    if (state.lastPly !== null && state.lastPly > match) state.setLastPly(null);
  }, [api, treeStore, treeKey, game]);

  // `gameKey` too: a review that was just started or loaded has forgotten the last ply.
  // `ply` was filtered against the treeMatch of this render, which is out of date when one tree
  // update changed both the main line and the position (promoting a variation): the effect above
  // has just written the new match, so the ply is checked again against it.
  useEffect(() => {
    if (tabId === null) return;
    const reviewed = ply !== null && ply <= api.getState().treeMatch ? ply : null;
    focusReviewPly(tabId, reviewed);
    if (reviewed !== null) api.getState().setLastPly(reviewed);
  }, [tabId, api, ply, gameKey]);

  useEffect(() => {
    if (engineError === null || engineErrorSeen) return;
    notifications.show({
      title: t("Review.Error.Engine"),
      // Named: the notification can show up while another panel is open.
      message: engineName !== "" ? `${engineName}: ${engineError}` : engineError,
      color: "red",
      icon: <IconX />,
    });
    // In the store, not in this component: it remounts on every tab switch.
    api.getState().markEngineErrorSeen();
  }, [api, engineError, engineErrorSeen, engineName, t]);

  return null;
}
