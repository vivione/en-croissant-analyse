import { ActionIcon, Group, Stack, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { keyMoments } from "@/review/stats";
import { WRAP_ANYWHERE } from "./display";
import { numberedSan } from "./fallbackText";
import { GradeIcon } from "./gradeMeta";
import { useCurrentReviewPly, useGoToPly, useReview } from "./hooks";

/** Brilliant, great, miss, mistake and blunder moves, with previous / next buttons. */
export default function ReviewKeyMoments() {
  const { t } = useTranslation();
  const game = useReview((s) => s.game);
  const moves = useReview((s) => s.moves);
  const coach = useReview((s) => s.coach);
  const lastPly = useReview((s) => s.lastPly);
  const currentPly = useCurrentReviewPly();
  const goToPly = useGoToPly();
  const plies = useMemo(() => keyMoments(moves), [moves]);

  if (game === null || plies.length === 0) return null;

  const from = currentPly ?? lastPly ?? 0;
  const previous = plies.filter((p) => p < from).at(-1) ?? null;
  const next = plies.find((p) => p > from) ?? null;

  return (
    <Stack gap={4}>
      <Group justify="space-between" wrap="nowrap" gap="xs">
        <Text fw={600} size="sm">
          {t("Review.KeyMoments")}
        </Text>
        <Group gap={4} wrap="nowrap">
          <Tooltip label={t("Review.KeyMoments.Previous")}>
            <ActionIcon
              variant="default"
              size="sm"
              disabled={previous === null}
              aria-label={t("Review.KeyMoments.Previous")}
              onClick={() => previous !== null && goToPly(previous)}
            >
              <IconChevronLeft size="0.9rem" />
            </ActionIcon>
          </Tooltip>
          <Tooltip label={t("Review.KeyMoments.Next")}>
            <ActionIcon
              variant="default"
              size="sm"
              disabled={next === null}
              aria-label={t("Review.KeyMoments.Next")}
              onClick={() => next !== null && goToPly(next)}
            >
              <IconChevronRight size="0.9rem" />
            </ActionIcon>
          </Tooltip>
        </Group>
      </Group>
      {plies.map((ply) => {
        const grade = moves[ply]?.classification;
        const headline = coach[ply]?.status === "done" ? coach[ply]?.comment?.headline : null;
        const played = game.plies[ply - 1];
        return (
          <UnstyledButton
            key={ply}
            onClick={() => goToPly(ply)}
            px={4}
            py={2}
            style={(theme) => ({
              borderRadius: theme.radius.sm,
              backgroundColor:
                ply === currentPly ? "var(--mantine-color-default-hover)" : undefined,
            })}
          >
            <Group gap={6} wrap="nowrap" align="flex-start">
              {grade && <GradeIcon grade={grade} size={16} />}
              <Text size="sm" fw={600} style={{ whiteSpace: "nowrap" }}>
                {numberedSan(played, played.san)}
              </Text>
              {headline && (
                <Text size="sm" c="dimmed" lineClamp={2} style={WRAP_ANYWHERE}>
                  {headline}
                </Text>
              )}
            </Group>
          </UnstyledButton>
        );
      })}
    </Stack>
  );
}
