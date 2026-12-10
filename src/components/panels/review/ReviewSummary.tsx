import {
  Button,
  Group,
  List,
  Loader,
  Paper,
  SimpleGrid,
  Stack,
  Table,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { IconSettings } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { coachProviderLabel } from "@/components/settings/AICoachSettings";
import { CLASS_ORDER } from "@/review/constants";
import type { Color, EngineLimit, MoveClass } from "@/review/types";
import { useCoachStatus } from "@/utils/review/coachSetup";
import { retryReviewCoach } from "@/utils/review/controller";
import { infoFromHeaders } from "@/utils/review/fromTree";
import { nextPlyWithGrade } from "@/utils/review/reviewNav";
import { coachOverview } from "./coachOverview";
import { displayLocale, formatCount, formatDateTime, WRAP_ANYWHERE } from "./display";
import { RAW } from "./fallbackText";
import { GRADE_META, GradeIcon, gradeLabel } from "./gradeMeta";
import {
  useCurrentReviewPly,
  useGoToPly,
  useReview,
  useReviewEngine,
  useReviewTabId,
  useRunningElsewhere,
  useTreeGameKey,
} from "./hooks";
import { UnverifiedIcon } from "./ReviewMoveCard";

function limitText(t: TFunction, limit: EngineLimit, locale: string | undefined): string {
  switch (limit.type) {
    case "depth":
      return `${t("GoMode.Depth")} ${limit.value}`;
    case "time":
      return `${t("GoMode.Time")} ${formatCount(limit.value, locale)} ms`;
    case "nodes":
      return `${t("GoMode.Nodes")} ${formatCount(limit.value, locale)}`;
  }
}

function SideCard({ color }: { color: Color }) {
  const { t } = useTranslation();
  const treeStore = useContext(TreeStateContext)!;
  const headers = useStore(treeStore, (s) => s.headers);
  const treeKey = useTreeGameKey();
  const reviewedInfo = useReview((s) => s.game?.info ?? null);
  const ofThisGame = useReview((s) => s.gameKey === treeKey);
  // The review of this game's moves may have been made for another game with the same moves (the
  // key follows the moves only): the players are the ones on the board. A stale review shown
  // below the start form keeps its own.
  const info = ofThisGame ? infoFromHeaders(headers) : reviewedInfo;
  const name = color === "white" ? info?.white : info?.black;
  const rating = color === "white" ? info?.whiteElo : info?.blackElo;
  const accuracy = useReview((s) => s.stats?.[color].accuracy ?? null);
  return (
    <Paper withBorder p="xs" miw={0}>
      <Text size="sm" fw={600} truncate>
        {name || (color === "white" ? t("Fen.White") : t("Fen.Black"))}
      </Text>
      <Text size="xs" c="dimmed" h="1.2em">
        {rating ? rating : ""}
      </Text>
      <Text fz="xl" fw={700} lh={1.2}>
        {accuracy === null ? "–" : `${accuracy.toFixed(1)}%`}
      </Text>
      <Text size="xs" c="dimmed">
        {t("Review.Accuracy")}
      </Text>
    </Paper>
  );
}

function GradeTable() {
  const { t } = useTranslation();
  const game = useReview((s) => s.game);
  const moves = useReview((s) => s.moves);
  const stats = useReview((s) => s.stats);
  const lastPly = useReview((s) => s.lastPly);
  const currentPly = useCurrentReviewPly();
  const goToPly = useGoToPly();
  if (game === null || stats === null) return null;

  function jump(grade: MoveClass, color: Color) {
    if (game === null) return;
    const ply = nextPlyWithGrade(moves, game, currentPly ?? lastPly ?? 0, grade, color);
    if (ply !== null) goToPly(ply);
  }

  function count(grade: MoveClass, color: Color) {
    const n = stats?.[color].counts[grade] ?? 0;
    if (n === 0) {
      return (
        <Text size="sm" c="dimmed" ta="center">
          0
        </Text>
      );
    }
    return (
      <UnstyledButton onClick={() => jump(grade, color)} w="100%">
        <Text size="sm" fw={700} ta="center" c={GRADE_META[grade].color}>
          {n}
        </Text>
      </UnstyledButton>
    );
  }

  return (
    <Table withRowBorders={false} verticalSpacing={2} horizontalSpacing={4}>
      <Table.Tbody>
        {CLASS_ORDER.map((grade) => (
          <Table.Tr key={grade}>
            <Table.Td w="20%">{count(grade, "white")}</Table.Td>
            <Table.Td>
              <Group gap={6} wrap="nowrap">
                <GradeIcon grade={grade} size={16} />
                <Text size="sm" truncate>
                  {gradeLabel(t, grade)}
                </Text>
              </Group>
            </Table.Td>
            <Table.Td w="20%">{count(grade, "black")}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** The coach's game summary, or what stands in for it. */
function CoachSummary() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tabId = useReviewTabId();
  const summary = useReview((s) => s.summary);
  const running = useReview((s) => s.running);
  const coachHalted = useReview((s) => s.coachHalted);
  const plyCount = useReview((s) => s.game?.plies.length ?? 0);
  const moves = useReview((s) => s.moves);
  const coach = useReview((s) => s.coach);
  const engine = useReviewEngine();
  const coachAvailable = useCoachStatus().unavailable === null;
  const elsewhere = useRunningElsewhere();
  const overview = useMemo(() => coachOverview(moves, coach), [moves, coach]);

  const retry = () => {
    if (tabId !== null) void retryReviewCoach({ tabId, engine });
  };

  if (summary?.status === "done" && summary.summary !== null) {
    return (
      <Stack gap={4}>
        <Group gap={6} wrap="nowrap" justify="space-between">
          <Text fw={600} size="sm">
            {t("Review.Summary")}
          </Text>
          {summary.unverified.length > 0 && <UnverifiedIcon moves={summary.unverified} />}
        </Group>
        <Text size="sm" style={{ ...WRAP_ANYWHERE, whiteSpace: "pre-wrap" }}>
          {summary.summary.text}
        </Text>
        {summary.summary.takeaways.length > 0 && (
          <>
            <Text fw={600} size="sm">
              {t("Review.Takeaways")}
            </Text>
            <List size="sm" spacing={2} style={WRAP_ANYWHERE}>
              {summary.summary.takeaways.map((takeaway, i) => (
                <List.Item key={i}>{takeaway}</List.Item>
              ))}
            </List>
          </>
        )}
      </Stack>
    );
  }
  if (summary?.status === "running") {
    return (
      <Group gap="xs" wrap="nowrap">
        <Loader size="xs" />
        <Text size="sm" c="dimmed">
          {t("Review.Summary.Running")}
        </Text>
      </Group>
    );
  }
  if (summary?.status === "error") {
    return (
      <Stack gap={6} align="flex-start">
        <Text size="sm" c="red" style={WRAP_ANYWHERE}>
          {summary.error?.message ?? ""}
        </Text>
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
      </Stack>
    );
  }
  // A summary that was never written (the run stopped during or just before it) stays reachable.
  if (
    !running &&
    !elsewhere &&
    coachAvailable &&
    coachHalted === null &&
    plyCount >= 2 &&
    overview.allDone &&
    overview.anyEntry
  ) {
    return (
      <Group gap="xs" justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed" flex={1} miw={160}>
          {t("Review.Summary.Missing")}
        </Text>
        <Button size="compact-xs" variant="light" onClick={retry}>
          {t("Review.Summary.Write")}
        </Button>
      </Group>
    );
  }
  if (!overview.anyEntry && !coachAvailable) {
    return (
      <Group gap="xs" justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed" flex={1} miw={160}>
          {t("Review.Coach.Off")}
        </Text>
        <Button
          size="compact-xs"
          variant="default"
          leftSection={<IconSettings size="0.8rem" />}
          onClick={() => navigate({ to: "/settings", search: { tab: "aiCoach" } })}
        >
          {t("Review.Coach.OpenSettings")}
        </Button>
      </Group>
    );
  }
  return null;
}

function Footer() {
  const { t, i18n } = useTranslation();
  const meta = useReview((s) => s.meta);
  const usage = useReview((s) => s.usage);
  // The coach line only when the coach took part: a review stopped during the engine pass names
  // a model that never ran.
  const coachRan = useReview(
    (s) => s.usage.requests > 0 || s.summary !== null || s.coach.some((entry) => entry !== null),
  );
  if (meta === null) return null;
  const locale = displayLocale(i18n.language);
  const engine = [meta.engineName, limitText(t, meta.limit, locale)]
    .filter((p) => p !== "")
    .join(" · ");
  return (
    <Stack gap={0}>
      <Text size="xs" c="dimmed">
        {engine}
      </Text>
      {meta.provider !== null && meta.model !== null && coachRan && (
        <Text size="xs" c="dimmed">
          {t("Review.Coach.Ready", {
            ...RAW,
            provider: coachProviderLabel(t, meta.provider),
            model: meta.model,
          })}
        </Text>
      )}
      {usage.requests > 0 && (
        <Text size="xs" c="dimmed">
          {t("Review.Usage", {
            ...RAW,
            input: formatCount(usage.inputTokens, locale),
            output: formatCount(usage.outputTokens, locale),
            cached: formatCount(usage.cacheReadTokens, locale),
            requests: formatCount(usage.requests, locale),
          })}
        </Text>
      )}
      {meta.savedAt !== null && (
        <Text size="xs" c="dimmed">
          {t("Review.SavedAt", { ...RAW, date: formatDateTime(meta.savedAt, locale) })}
        </Text>
      )}
    </Stack>
  );
}

/** Accuracy per side, the grade counts, the coach's summary and where the review came from. */
export default function ReviewSummary() {
  return (
    <Stack gap="xs">
      <SimpleGrid cols={2} spacing="xs">
        <SideCard color="white" />
        <SideCard color="black" />
      </SimpleGrid>
      <GradeTable />
      <CoachSummary />
      <Footer />
    </Stack>
  );
}
