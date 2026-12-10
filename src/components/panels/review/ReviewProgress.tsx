import { Button, Group, Progress, Stack, Text } from "@mantine/core";
import { IconPlayerStopFilled } from "@tabler/icons-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { SessionPhase } from "@/review/types";
import { cancelReview } from "@/utils/review/controller";
import { useReview, useReviewTabId } from "./hooks";

function percent(done: number, total: number): number {
  return total > 0 ? Math.min(100, (done / total) * 100) : 0;
}

/** Shown while a run (a first review or a coach retry) is in flight. */
export default function ReviewProgress() {
  const { t } = useTranslation();
  const tabId = useReviewTabId();
  const phase = useReview((s) => s.phase);
  const engineDone = useReview((s) => s.engineProgress.done);
  const engineTotal = useReview((s) => s.engineProgress.total);
  // A retry of a review that ran without the coach only gets its provider in `meta` at the end.
  const coachOn = useReview((s) => (s.meta?.provider ?? null) !== null);
  // Two primitives instead of an object: no new reference on every store change.
  const coachTotal = useReview((s) => s.coach.reduce((n, e) => (e === null ? n : n + 1), 0));
  const coachDone = useReview((s) =>
    s.coach.reduce(
      (n, e) =>
        e !== null && (e.status === "done" || e.status === "error" || e.status === "skipped")
          ? n + 1
          : n,
      0,
    ),
  );

  return (
    <Stack gap={6}>
      <Group justify="space-between" wrap="nowrap" gap="xs">
        <Text size="sm" fw={600} truncate>
          {phaseLabel(t, phase)}
        </Text>
        <Button
          size="compact-sm"
          variant="default"
          color="red"
          leftSection={<IconPlayerStopFilled size="0.8rem" />}
          onClick={() => tabId !== null && cancelReview(tabId)}
        >
          {t("Review.Stop")}
        </Button>
      </Group>
      <div>
        <Text size="xs" c="dimmed">
          {t("Review.Progress.Engine", { done: engineDone, total: engineTotal })}
        </Text>
        <Progress size="sm" value={percent(engineDone, engineTotal)} />
      </div>
      {(coachOn || coachTotal > 0) && (
        <div>
          {coachTotal > 0 && (
            <Text size="xs" c="dimmed">
              {t("Review.Progress.Coach", { done: coachDone, total: coachTotal })}
            </Text>
          )}
          <Progress size="sm" color="teal" value={percent(coachDone, coachTotal)} />
        </div>
      )}
    </Stack>
  );
}

function phaseLabel(t: TFunction, phase: SessionPhase): string | null {
  switch (phase) {
    case "engine":
      return t("Review.Phase.Engine");
    case "coach":
      return t("Review.Phase.Coach");
    default:
      return null;
  }
}
