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
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CLASS_ORDER } from "@/review/constants";
import type { Color, EngineLimit, MoveClass } from "@/review/types";
import { useCoachStatus } from "@/utils/review/coachSetup";
import { retryReviewCoach } from "@/utils/review/controller";
import { nextPlyWithGrade } from "@/utils/review/reviewNav";
import { coachOverview } from "./coachOverview";
import { RAW } from "./fallbackText";
import { GRADE_META, GradeIcon, gradeLabel } from "./gradeMeta";
import {
  useCurrentReviewPly,
  useGoToPly,
  useReview,
  useReviewEngine,
  useReviewTabId,
} from "./hooks";
import { UnverifiedIcon } from "./ReviewMoveCard";

function limitText(t: TFunction, limit: EngineLimit): string {
  switch (limit.type) {
    case "depth":
      return `${t("GoMode.Depth")} ${limit.value}`;
    case "time":
      return `${t("GoMode.Time")} ${limit.value.toLocaleString()} ms`;
    case "nodes":
      return `${t("GoMode.Nodes")} ${limit.value.toLocaleString()}`;
  }
}

function SideCard({ color }: { color: Color }) {
  const { t } = useTranslation();
  const name = useReview((s) => (color === "white" ? s.game?.info.white : s.game?.info.black));
  const rating = useReview((s) =>
    color === "white" ? s.game?.info.whiteElo : s.game?.info.blackElo,
  );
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
        <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
          {summary.summary.text}
        </Text>
        {summary.summary.takeaways.length > 0 && (
          <>
            <Text fw={600} size="sm">
              {t("Review.Takeaways")}
            </Text>
            <List size="sm" spacing={2}>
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
        <Text size="sm" c="red">
          {summary.error?.message ?? ""}
        </Text>
        <Button
          size="compact-xs"
          variant="default"
          disabled={running || !coachAvailable}
          onClick={retry}
        >
          {t("Review.Coach.Retry")}
        </Button>
      </Stack>
    );
  }
  // A summary that was never written (the run stopped during or just before it) stays reachable.
  if (
    !running &&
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
          onClick={() => navigate({ to: "/settings" })}
        >
          {t("Review.Coach.OpenSettings")}
        </Button>
      </Group>
    );
  }
  return null;
}

function Footer() {
  const { t } = useTranslation();
  const meta = useReview((s) => s.meta);
  const usage = useReview((s) => s.usage);
  if (meta === null) return null;
  const engine = [meta.engineName, limitText(t, meta.limit)].filter((p) => p !== "").join(" · ");
  return (
    <Stack gap={0}>
      <Text size="xs" c="dimmed">
        {engine}
      </Text>
      {meta.provider !== null && meta.model !== null && (
        <Text size="xs" c="dimmed">
          {meta.model}
        </Text>
      )}
      {usage.requests > 0 && (
        <Text size="xs" c="dimmed">
          {t("Review.Usage", {
            ...RAW,
            input: usage.inputTokens.toLocaleString(),
            output: usage.outputTokens.toLocaleString(),
            cached: usage.cacheReadTokens.toLocaleString(),
            requests: usage.requests.toLocaleString(),
          })}
        </Text>
      )}
      {meta.savedAt !== null && (
        <Text size="xs" c="dimmed">
          {t("Review.SavedAt", { ...RAW, date: new Date(meta.savedAt).toLocaleString() })}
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
