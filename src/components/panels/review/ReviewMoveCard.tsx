import {
  Alert,
  Badge,
  Button,
  Code,
  Collapse,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { IconAlertTriangle, IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatEval } from "@/review/score";
import type { CoachEntry, MoveReview, Terminal } from "@/review/types";
import { useCoachStatus } from "@/utils/review/coachSetup";
import { retryReviewCoach } from "@/utils/review/controller";
import { fallbackComment, numberedSan, RAW } from "./fallbackText";
import { GRADE_META, GradeIcon, gradeLabel } from "./gradeMeta";
import {
  useCurrentReviewPly,
  useGoToPly,
  useReview,
  useReviewEngine,
  useReviewTabId,
} from "./hooks";
import { ReviewLineList } from "./ReviewLines";

function terminalText(t: TFunction, terminal: Terminal): string {
  switch (terminal) {
    case "checkmate":
      return t("Common.Checkmate");
    case "stalemate":
      return t("Common.Stalemate");
    case "repetition":
      return t("Review.Terminal.Repetition");
    case "fifty_moves":
      return t("Review.Terminal.FiftyMoves");
    case "insufficient_material":
      return t("Review.Terminal.InsufficientMaterial");
  }
}

function percent(value: number): string {
  return `${Math.round(value)}%`;
}

/** "53% → 34% · +0.35 → -1.20", or one value each when the move played was the engine's choice. */
function moveNumbers(review: MoveReview): string {
  const wins = review.playedIsBest ? [review.winBefore] : [review.winBefore, review.winAfter];
  const evals = review.playedIsBest ? [review.evalBefore] : [review.evalBefore, review.evalAfter];
  const parts = [
    wins.flatMap((w) => (w === null ? [] : [percent(w)])).join(" → "),
    evals.flatMap((e) => (e === null ? [] : [formatEval(e)])).join(" → "),
  ];
  return parts.filter((p) => p !== "").join(" · ");
}

/** The selected move: grade, numbers, the coach's comment and the engine lines. */
export default function ReviewMoveCard() {
  const { t } = useTranslation();
  const currentPly = useCurrentReviewPly();
  const lastPly = useReview((s) => s.lastPly);
  const goToPly = useGoToPly();
  const displayPly = currentPly ?? lastPly;

  return (
    <Stack gap="xs">
      {currentPly === null && lastPly !== null && (
        <Group justify="space-between" gap="xs" wrap="wrap">
          <Text size="sm" c="dimmed">
            {t("Review.Exploring")}
          </Text>
          <Button size="compact-xs" variant="default" onClick={() => goToPly(lastPly)}>
            {t("Review.BackToGame")}
          </Button>
        </Group>
      )}
      {displayPly === null || displayPly === 0 ? (
        <Text size="sm" c="dimmed">
          {t("Review.SelectMove")}
        </Text>
      ) : (
        <MoveDetails ply={displayPly} />
      )}
    </Stack>
  );
}

function MoveDetails({ ply }: { ply: number }) {
  const { t } = useTranslation();
  const played = useReview((s) => s.game?.plies[ply - 1] ?? null);
  const review = useReview((s) => s.moves[ply] ?? null);
  const entry = useReview((s) => s.coach[ply] ?? null);
  const before = useReview((s) => s.positions[ply - 1] ?? null);
  const after = useReview((s) => s.positions[ply] ?? null);
  const running = useReview((s) => s.running);
  if (played === null) return null;

  const grade = review?.classification ?? null;
  const alternatives =
    entry?.status === "done" ? (entry.comment?.alternatives ?? undefined) : undefined;

  return (
    <Paper withBorder p="xs">
      <Stack gap="xs">
        <Stack gap={2}>
          <Group gap={6} wrap="wrap">
            {grade !== null && <GradeIcon grade={grade} size={20} />}
            {grade !== null && (
              <Text fw={700} c={GRADE_META[grade].color}>
                {gradeLabel(t, grade)}
              </Text>
            )}
            <Text fw={600}>{numberedSan(played, played.san)}</Text>
            {review === null && running && <Loader size="xs" />}
            {((review === null && !running) || (review !== null && grade === null)) && (
              <Text size="sm" c="dimmed">
                {t("Review.NotGraded")}
              </Text>
            )}
          </Group>
          {review !== null && grade !== null && moveNumbers(review) !== "" && (
            <Text size="xs" c="dimmed">
              {t("Review.WinChance")}: {moveNumbers(review)}
            </Text>
          )}
          {grade === "book" && review?.opening && (
            <Text size="xs" c="dimmed">
              {review.opening}
            </Text>
          )}
        </Stack>

        {review !== null && (
          <CoachBlock
            ply={ply}
            entry={entry}
            fallback={fallbackComment(t, played, review, after?.terminal ?? null)}
            askable={grade !== null && grade !== "forced"}
          />
        )}

        {before !== null && before.lines.length > 0 && (
          <Stack gap={4}>
            <Text size="sm" fw={600}>
              {t("Review.Lines.Alternatives")}
            </Text>
            <ReviewLineList
              index={ply - 1}
              lines={before.lines}
              playedSan={played.san}
              alternatives={alternatives}
            />
          </Stack>
        )}

        {after !== null && (after.terminal !== null || after.lines.length > 0) && (
          <Stack gap={4}>
            <Text size="sm" fw={600}>
              {t("Review.Lines.After")}
            </Text>
            {after.terminal !== null ? (
              <Text size="sm">{terminalText(t, after.terminal)}</Text>
            ) : (
              <ReviewLineList index={ply} lines={after.lines.slice(0, 1)} />
            )}
          </Stack>
        )}
      </Stack>
    </Paper>
  );
}

/** The coach's comment on a move, or what stands in for it. */
function CoachBlock({
  ply,
  entry,
  fallback,
  askable,
}: {
  ply: number;
  entry: CoachEntry | null;
  fallback: string;
  /** The move can get a comment (it is graded and not forced). */
  askable: boolean;
}) {
  const { t } = useTranslation();
  const tabId = useReviewTabId();
  const running = useReview((s) => s.running);
  const engine = useReviewEngine();
  const coachAvailable = useCoachStatus().unavailable === null;
  const [probesOpen, setProbesOpen] = useState(false);

  const retry = () => {
    if (tabId !== null) void retryReviewCoach({ tabId, plies: [ply], engine });
  };

  switch (entry?.status) {
    case "queued":
      return (
        <Text size="sm" c="dimmed">
          {t("Review.Coach.Queued")}
        </Text>
      );
    case "running":
      return (
        <Group gap="xs" wrap="nowrap">
          <Loader size="xs" />
          <Text size="sm" c="dimmed">
            {t("Review.Coach.Running")}
          </Text>
        </Group>
      );
    case "error":
      return (
        <Alert color="red" variant="light" p="xs">
          <Stack gap={6} align="flex-start">
            <Text size="sm">{entry.error?.message ?? ""}</Text>
            <Button
              size="compact-xs"
              variant="default"
              disabled={running || !coachAvailable}
              onClick={retry}
            >
              {t("Review.Coach.Retry")}
            </Button>
          </Stack>
        </Alert>
      );
    case "done": {
      const comment = entry.comment;
      if (comment === null) break;
      return (
        <Stack gap={6}>
          <Group gap={6} wrap="nowrap" align="flex-start">
            <Text size="sm" fw={700} style={{ flex: 1 }}>
              {comment.headline}
            </Text>
            {entry.unverified.length > 0 && <UnverifiedIcon moves={entry.unverified} />}
          </Group>
          <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
            {comment.explanation}
          </Text>
          {comment.concepts.length > 0 && (
            <Group gap={4}>
              {comment.concepts.map((concept) => (
                <Badge key={concept} size="xs" variant="light">
                  {concept}
                </Badge>
              ))}
            </Group>
          )}
          {entry.probes.length > 0 && (
            <div>
              <UnstyledButton onClick={() => setProbesOpen(!probesOpen)}>
                <Group gap={4} wrap="nowrap">
                  {probesOpen ? (
                    <IconChevronDown size="0.8rem" />
                  ) : (
                    <IconChevronRight size="0.8rem" />
                  )}
                  <Text size="xs" c="dimmed">
                    {t("Review.Coach.Probes", { number: entry.probes.length })}
                  </Text>
                </Group>
              </UnstyledButton>
              <Collapse expanded={probesOpen}>
                <Stack gap={4} mt={4}>
                  {entry.probes.map((probe, i) => (
                    <div key={i}>
                      <Text size="xs" fw={600}>
                        {probe.from === "before"
                          ? t("Review.Coach.Probe.Before")
                          : t("Review.Coach.Probe.After")}
                        {probe.moves.length > 0 && `: ${probe.moves.join(" ")}`}
                      </Text>
                      <Code block fz="xs">
                        {probe.result}
                      </Code>
                    </div>
                  ))}
                </Stack>
              </Collapse>
            </div>
          )}
        </Stack>
      );
    }
    default:
      break;
  }

  return (
    <Stack gap={6} align="flex-start">
      <Text size="sm">{fallback}</Text>
      {askable && !running && coachAvailable && (
        <Button size="compact-xs" variant="light" onClick={retry}>
          {t("Review.Coach.Ask")}
        </Button>
      )}
    </Stack>
  );
}

/** Warning shown when the coach named moves that nothing could check. */
export function UnverifiedIcon({ moves }: { moves: string[] }) {
  const { t } = useTranslation();
  return (
    <Tooltip
      multiline
      maw={260}
      label={t("Review.Coach.Unverified", { ...RAW, moves: moves.join(", ") })}
    >
      <IconAlertTriangle
        size="1rem"
        color="var(--mantine-color-yellow-6)"
        style={{ flexShrink: 0 }}
      />
    </Tooltip>
  );
}
