import { AreaChart } from "@mantine/charts";
import { Paper, Text, useMantineTheme } from "@mantine/core";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { CategoricalChartFunc } from "recharts/types/chart/types";
import { KEY_CLASSES } from "@/review/constants";
import { formatEval } from "@/review/score";
import { numberedSan } from "./fallbackText";
import { GRADE_META } from "./gradeMeta";
import { useCurrentReviewPly, useGoToPly, useReview } from "./hooks";

interface ChartPoint {
  name: string;
  ply: number;
  /** White's winning chances mapped to -1..1; null leaves a gap. */
  value: number | null;
  evalText: string | null;
  winWhite: number | null;
  /** Grade colour of a key moment, null for the other moves. */
  dot: string | null;
}

function splitOffset(points: ChartPoint[]): number {
  const values = points.map((p) => p.value ?? 0);
  const max = Math.max(...values);
  const min = Math.min(...values);
  if (max <= 0) return 0;
  if (min >= 0) return 1;
  return max / (max - min);
}

/** White's winning chances over the game, one point per position. */
export default function ReviewChart() {
  const { t } = useTranslation();
  const theme = useMantineTheme();
  const game = useReview((s) => s.game);
  const positions = useReview((s) => s.positions);
  const moves = useReview((s) => s.moves);
  const currentPly = useCurrentReviewPly();
  const goToPly = useGoToPly();
  const startLabel = t("Review.Chart.Start");

  const data = useMemo(() => {
    if (game === null) return [];
    const points: ChartPoint[] = [];
    for (let i = 0; i <= game.plies.length; i++) {
      const position = positions[i] ?? null;
      const winWhite = position?.winWhite ?? null;
      const best = position?.lines[0];
      const grade = moves[i]?.classification ?? null;
      points.push({
        name: i === 0 ? startLabel : numberedSan(game.plies[i - 1], game.plies[i - 1].san),
        ply: i,
        value: winWhite === null ? null : (winWhite - 50) / 50,
        evalText: best ? formatEval(best.score) : null,
        winWhite,
        dot: grade !== null && KEY_CLASSES.includes(grade) ? GRADE_META[grade].color : null,
      });
    }
    return points;
  }, [game, positions, moves, startLabel]);

  if (data.length === 0) return null;

  const onClick: CategoricalChartFunc = (e) => {
    const point = data.find((d) => d.name === e.activeLabel);
    if (point) goToPly(point.ply);
  };

  const current = currentPly === null ? undefined : data[currentPly]?.name;

  return (
    <AreaChart
      h={120}
      curveType="monotone"
      data={data}
      dataKey="name"
      series={[{ name: "value", color: "gray.5" }]}
      connectNulls={false}
      withXAxis={false}
      withYAxis={false}
      yAxisProps={{ domain: [-1, 1] }}
      type="split"
      fillOpacity={0.8}
      splitColors={["gray.1", "black"]}
      splitOffset={splitOffset(data)}
      activeDotProps={{ r: 3, strokeWidth: 1 }}
      dotProps={{ r: 0 }}
      referenceLines={
        current === undefined ? [] : [{ x: current, color: theme.colors[theme.primaryColor][7] }]
      }
      areaChartProps={{ onClick, style: { cursor: "pointer" } }}
      areaProps={{ isAnimationActive: false, dot: <KeyMomentDot /> }}
      gridAxis="none"
      tooltipProps={{
        content: ({ payload, active }) => <ChartTooltip active={active} payload={payload} />,
      }}
    />
  );
}

function ChartTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload: readonly { payload?: ChartPoint }[];
}) {
  const point = active ? payload?.[0]?.payload : undefined;
  if (!point) return null;
  return (
    <Paper px="sm" py={6} withBorder shadow="md" radius="md">
      <Text size="sm" fw={700}>
        {point.name}
      </Text>
      {point.evalText !== null && (
        <Text size="sm">
          {point.evalText}
          {point.winWhite !== null && ` (${Math.round(point.winWhite)}%)`}
        </Text>
      )}
    </Paper>
  );
}

function KeyMomentDot(props: { cx?: number; cy?: number; payload?: ChartPoint }) {
  const { cx, cy, payload } = props;
  if (!payload || payload.dot === null || cx === undefined || cy === undefined) return null;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={4}
      fill={payload.dot}
      stroke="var(--mantine-color-body)"
      strokeWidth={1}
      style={{ pointerEvents: "none" }}
    />
  );
}
