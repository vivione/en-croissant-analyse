import {
  ActionIcon,
  Alert,
  Button,
  Divider,
  Group,
  Popover,
  ScrollArea,
  Stack,
  Text,
  Tooltip,
  useMantineTheme,
} from "@mantine/core";
import {
  IconCpu,
  IconEye,
  IconEyeOff,
  IconPlus,
  IconSettings,
  IconTrash,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useAtom, useAtomValue } from "jotai";
import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import type { ReviewGame } from "@/review/types";
import { aiCoachOpenAiBaseUrlAtom, aiCoachProviderAtom, reviewBoardHintsAtom } from "@/state/atoms";
import { useCoachStatus } from "@/utils/review/coachSetup";
import {
  cancelReview,
  consumeReviewAutoStart,
  discardReview,
  retryReviewCoach,
} from "@/utils/review/controller";
import { infoFromHeaders, isReviewableVariant } from "@/utils/review/fromTree";
import { coachOverview } from "./coachOverview";
import { reviewedOtherPlayers, WRAP_ANYWHERE } from "./display";
import { RAW } from "./fallbackText";
import {
  useReview,
  useReviewEngine,
  useReviewTabId,
  useRunningElsewhere,
  useTreeGameKey,
} from "./hooks";
import ReviewChart from "./ReviewChart";
import ReviewKeyMoments from "./ReviewKeyMoments";
import ReviewMoveCard from "./ReviewMoveCard";
import ReviewProgress from "./ReviewProgress";
import ReviewStartForm from "./ReviewStartForm";
import ReviewSummary from "./ReviewSummary";

/** The eye toggle for the board and notation marks, and "Discard this review". */
function ReviewActions() {
  const { t } = useTranslation();
  const tabId = useReviewTabId();
  const theme = useMantineTheme();
  const [hints, setHints] = useAtom(reviewBoardHintsAtom);
  const [confirmOpen, setConfirmOpen] = useState(false);
  return (
    <Group gap={4} wrap="nowrap">
      <Tooltip label={t("Review.Hints.Toggle")} multiline maw={240}>
        {/* The app's ActionIcons default to gray, whose "light" variant reads as disabled. */}
        <ActionIcon
          variant={hints ? "light" : "default"}
          color={hints ? theme.primaryColor : "gray"}
          aria-label={t("Review.Hints.Toggle")}
          aria-pressed={hints}
          onClick={() => setHints(!hints)}
        >
          {hints ? <IconEye size="1rem" /> : <IconEyeOff size="1rem" />}
        </ActionIcon>
      </Tooltip>
      <Popover opened={confirmOpen} onChange={setConfirmOpen} position="bottom-end" withArrow>
        <Popover.Target>
          <ActionIcon
            variant="default"
            aria-label={t("Review.Discard")}
            title={t("Review.Discard")}
            onClick={() => setConfirmOpen(!confirmOpen)}
          >
            <IconTrash size="1rem" />
          </ActionIcon>
        </Popover.Target>
        <Popover.Dropdown maw={260}>
          <Stack gap="xs">
            <Text size="sm">{t("Review.Discard.Confirm")}</Text>
            <Group gap="xs" justify="flex-end">
              <Button size="compact-sm" variant="default" onClick={() => setConfirmOpen(false)}>
                {t("Common.Cancel")}
              </Button>
              <Button
                size="compact-sm"
                color="red"
                onClick={() => {
                  setConfirmOpen(false);
                  if (tabId !== null) void discardReview(tabId);
                }}
              >
                {t("Common.Delete")}
              </Button>
            </Group>
          </Stack>
        </Popover.Dropdown>
      </Popover>
    </Group>
  );
}

/** Host of the OpenAI-compatible server the coach talks to ("" = OpenAI itself). */
function serverHost(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return "api.openai.com";
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed;
  }
}

/** Engine failure, coach failures and comments that can still be written. */
function ReviewAlerts({ onReviewAgain }: { onReviewAgain?: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tabId = useReviewTabId();
  const engineError = useReview((s) => s.engineError);
  const engineName = useReview((s) => s.meta?.engineName ?? "");
  const metaProvider = useReview((s) => s.meta?.provider ?? null);
  const providerSetting = useAtomValue(aiCoachProviderAtom);
  const baseUrl = useAtomValue(aiCoachOpenAiBaseUrlAtom);
  const coachHalted = useReview((s) => s.coachHalted);
  const running = useReview((s) => s.running);
  const moves = useReview((s) => s.moves);
  const coach = useReview((s) => s.coach);
  const engine = useReviewEngine();
  const coachAvailable = useCoachStatus().unavailable === null;
  const elsewhere = useRunningElsewhere();
  const overview = useMemo(() => coachOverview(moves, coach), [moves, coach]);

  const retry = () => {
    if (tabId !== null) void retryReviewCoach({ tabId, engine });
  };
  const settingsButton = (
    <Button
      size="compact-xs"
      variant="default"
      leftSection={<IconSettings size="0.8rem" />}
      onClick={() => navigate({ to: "/settings", search: { tab: "aiCoach" } })}
    >
      {t("Review.Coach.OpenSettings")}
    </Button>
  );

  let haltedText: string | null = null;
  if (coachHalted !== null) {
    switch (coachHalted.kind) {
      case "auth":
        haltedText = t("Review.Coach.Halted.Auth");
        break;
      case "not_found":
        haltedText = t("Review.Coach.Halted.Model");
        break;
      default:
        haltedText = coachHalted.message;
    }
  }

  // Which engine failed, and where it is installed: a missing or broken binary is fixed there.
  const engineLabel = engine !== null ? `${engine.name} (${engine.path})` : engineName;
  // The server is named after the settings of now (a retry uses them); only while they still
  // select the provider the review ran with.
  const server =
    metaProvider === "openai-compatible" && providerSetting === "openai-compatible"
      ? serverHost(baseUrl)
      : null;

  return (
    <>
      {engineError !== null && (
        <Alert color="red" variant="light" title={t("Review.Error.Engine")}>
          <Stack gap="xs" align="flex-start">
            {engineLabel !== "" && (
              <Text size="sm" style={WRAP_ANYWHERE}>
                {t("Review.Error.EngineName", { ...RAW, engine: engineLabel })}
              </Text>
            )}
            <Text size="sm" style={WRAP_ANYWHERE}>
              {engineError}
            </Text>
            <Group gap="xs">
              <Button
                size="compact-xs"
                variant="default"
                leftSection={<IconCpu size="0.8rem" />}
                onClick={() => navigate({ to: "/engines" })}
              >
                {t("Review.Error.ManageEngines")}
              </Button>
              {onReviewAgain && (
                <Button size="compact-xs" variant="default" onClick={onReviewAgain}>
                  {t("Review.Again")}
                </Button>
              )}
            </Group>
          </Stack>
        </Alert>
      )}
      {haltedText !== null && (
        <Alert color="red" variant="light" title={t("Review.Coach.Halted")}>
          <Stack gap="xs" align="flex-start">
            <Text size="sm" style={WRAP_ANYWHERE}>
              {haltedText}
            </Text>
            {server !== null && (
              <Text size="sm" style={WRAP_ANYWHERE}>
                {t("Review.Coach.Server", { ...RAW, host: server })}
              </Text>
            )}
            <Group gap="xs">
              {settingsButton}
              {!elsewhere && (
                <Button
                  size="compact-xs"
                  variant="default"
                  disabled={running || !coachAvailable}
                  onClick={retry}
                >
                  {t("Review.Coach.Retry")}
                </Button>
              )}
            </Group>
          </Stack>
        </Alert>
      )}
      {!running && !elsewhere && coachHalted === null && overview.anyError && (
        <Alert color="yellow" variant="light" p="xs">
          <Group gap="xs" justify="space-between" wrap="wrap">
            <Text size="sm" flex={1} miw={140}>
              {t("Review.Coach.SomeFailed")}
            </Text>
            {coachAvailable ? (
              <Button size="compact-xs" variant="default" onClick={retry}>
                {t("Review.Coach.Retry")}
              </Button>
            ) : (
              settingsButton
            )}
          </Group>
        </Alert>
      )}
      {!running &&
        !elsewhere &&
        coachAvailable &&
        coachHalted === null &&
        !overview.anyError &&
        overview.anyMissing && (
          <Alert color="blue" variant="light" p="xs">
            <Group gap="xs" justify="space-between" wrap="wrap">
              <Text size="sm" flex={1} miw={140}>
                {t("Review.Coach.AddComments")}
              </Text>
              <Button size="compact-xs" variant="light" onClick={retry}>
                {t("Review.Coach.AddComments.Action")}
              </Button>
            </Group>
          </Alert>
        )}
    </>
  );
}

/** Everything a review shows; also used, under the start form, for a review that is stale. */
function ReviewBody({ onReviewAgain }: { onReviewAgain?: () => void }) {
  return (
    <Stack gap="sm">
      <ReviewAlerts onReviewAgain={onReviewAgain} />
      <ReviewSummary />
      <ReviewChart />
      <ReviewKeyMoments />
      <ReviewMoveCard />
    </Stack>
  );
}

/**
 * The Review tab. Everything it shows comes from the tab's review store; the run itself lives in
 * the controller, so switching panels or tabs never stops it.
 */
export default function ReviewPanel() {
  const { t } = useTranslation();
  const tabId = useReviewTabId();
  const treeStore = useContext(TreeStateContext)!;
  const reviewable = useStore(treeStore, (s) => isReviewableVariant(s.headers));
  const headers = useStore(treeStore, (s) => s.headers);
  const treeKey = useTreeGameKey();
  const gameKey = useReview((s) => s.gameKey);
  const running = useReview((s) => s.running);
  // Some ply never got its MoveReview: the run was stopped or the engine failed before the end.
  const incomplete = useReview((s) => s.moves.slice(1).some((m) => m === null));
  const game = useReview((s) => s.game);
  const engineFailed = useReview((s) => s.engineError !== null);
  // Another tab is reviewing this game: one line here, and nothing that would start the same work.
  const elsewhere = useRunningElsewhere();
  const elsewhereLine = (
    <Alert color="blue" variant="light" p="xs">
      <Text size="sm">{t("Review.RunningElsewhere")}</Text>
    </Alert>
  );
  // Local on purpose: "New review" only swaps the view, nothing is discarded until Start. Tied to
  // the review it was opened on, so that the form closes by itself once a new run begins.
  const [newReviewOf, setNewReviewOf] = useState<ReviewGame | null>(null);
  const newReview = newReviewOf !== null && newReviewOf === game;
  const setNewReview = (open: boolean) => setNewReviewOf(open ? game : null);

  // The one-click request after a played game is for this first look only. A start form shown now
  // has consumed it already (child effects run first); otherwise (no moves, a saved review shown)
  // it is dropped here, so that a form opened later never starts a review without a click.
  useEffect(() => {
    if (tabId !== null) consumeReviewAutoStart(tabId);
  }, [tabId]);

  let content;
  if (!reviewable) {
    content = (
      <Text size="sm" c="dimmed">
        {t("Review.Unsupported")}
      </Text>
    );
  } else if (gameKey === null || gameKey !== treeKey) {
    const other = gameKey !== null;
    content = (
      <Stack gap="sm">
        {other && running && (
          <Alert color="blue" variant="light" p="xs">
            <Group gap="xs" justify="space-between" wrap="wrap">
              <Text size="sm" flex={1} miw={140}>
                {t("Review.RunningOther")}
              </Text>
              <Button
                size="compact-xs"
                variant="default"
                color="red"
                onClick={() => tabId !== null && cancelReview(tabId)}
              >
                {t("Review.Stop")}
              </Button>
            </Group>
          </Alert>
        )}
        {other && !running && (
          <Alert color="blue" variant="light" p="xs">
            <Text size="sm">{t("Review.Stale")}</Text>
          </Alert>
        )}
        {treeKey === "" ? (
          <Text size="sm" c="dimmed">
            {t("Review.Empty")}
          </Text>
        ) : elsewhere ? (
          elsewhereLine
        ) : (
          <ReviewStartForm />
        )}
        {other && !running && (
          <>
            <Divider />
            <Group justify="flex-end">
              <ReviewActions />
            </Group>
            <ReviewBody />
          </>
        )}
      </Stack>
    );
  } else {
    const otherPlayers =
      !running && game !== null && reviewedOtherPlayers(game.info, infoFromHeaders(headers));
    content = (
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap" gap="xs">
          {running || elsewhere ? (
            <span />
          ) : newReview ? (
            <Button size="compact-sm" variant="default" onClick={() => setNewReview(false)}>
              {t("Common.Cancel")}
            </Button>
          ) : (
            <Button
              size="compact-sm"
              variant="default"
              leftSection={<IconPlus size="0.9rem" />}
              onClick={() => setNewReview(true)}
            >
              {t("Review.New")}
            </Button>
          )}
          <ReviewActions />
        </Group>
        {running && <ReviewProgress />}
        {!running && elsewhere && elsewhereLine}
        {otherPlayers && !newReview && (
          <Alert color="blue" variant="light" p="xs">
            <Group gap="xs" justify="space-between" wrap="wrap">
              <Text size="sm" flex={1} miw={140} style={WRAP_ANYWHERE}>
                {t("Review.OtherPlayers", {
                  ...RAW,
                  white: game?.info.white || t("Fen.White"),
                  black: game?.info.black || t("Fen.Black"),
                })}
              </Text>
              {!elsewhere && (
                <Button size="compact-xs" variant="default" onClick={() => setNewReview(true)}>
                  {t("Review.Again")}
                </Button>
              )}
            </Group>
          </Alert>
        )}
        {/* An engine failure has its own alert, with the same button: not "stopped". */}
        {!running && incomplete && !engineFailed && !newReview && (
          <Alert color="yellow" variant="light" p="xs">
            <Group gap="xs" justify="space-between" wrap="wrap">
              <Text size="sm" flex={1} miw={140}>
                {t("Review.Incomplete")}
              </Text>
              {!elsewhere && (
                <Button size="compact-xs" variant="default" onClick={() => setNewReview(true)}>
                  {t("Review.Again")}
                </Button>
              )}
            </Group>
          </Alert>
        )}
        {!running && !elsewhere && newReview ? (
          <ReviewStartForm />
        ) : (
          <ReviewBody onReviewAgain={elsewhere ? undefined : () => setNewReview(true)} />
        )}
      </Stack>
    );
  }

  return (
    <ScrollArea h="100%" offsetScrollbars type="auto">
      <Stack p="sm" gap="sm">
        {content}
      </Stack>
    </ScrollArea>
  );
}
