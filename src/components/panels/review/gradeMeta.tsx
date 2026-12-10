import { Box, Text } from "@mantine/core";
import {
  IconArrowRight,
  IconBook,
  IconCheck,
  IconStarFilled,
  IconThumbUpFilled,
  IconX,
  type TablerIcon,
} from "@tabler/icons-react";
import type { TFunction } from "i18next";
import type { MoveClass } from "@/review/types";
import { GRADE_STYLE } from "@/utils/review/grades";

export interface GradeMeta {
  color: string;
  glyph: string | null;
  Icon: TablerIcon | null;
}

export const GRADE_META: Record<MoveClass, GradeMeta> = {
  brilliant: { ...GRADE_STYLE.brilliant, Icon: null },
  great: { ...GRADE_STYLE.great, Icon: null },
  best: { ...GRADE_STYLE.best, Icon: IconStarFilled },
  excellent: { ...GRADE_STYLE.excellent, Icon: IconThumbUpFilled },
  good: { ...GRADE_STYLE.good, Icon: IconCheck },
  book: { ...GRADE_STYLE.book, Icon: IconBook },
  forced: { ...GRADE_STYLE.forced, Icon: IconArrowRight },
  inaccuracy: { ...GRADE_STYLE.inaccuracy, Icon: null },
  mistake: { ...GRADE_STYLE.mistake, Icon: null },
  miss: { ...GRADE_STYLE.miss, Icon: IconX },
  blunder: { ...GRADE_STYLE.blunder, Icon: null },
};

export function gradeLabel(t: TFunction, grade: MoveClass): string {
  switch (grade) {
    case "brilliant":
      return t("Review.Class.Brilliant");
    case "great":
      return t("Review.Class.Great");
    case "best":
      return t("Review.Class.Best");
    case "excellent":
      return t("Review.Class.Excellent");
    case "good":
      return t("Review.Class.Good");
    case "book":
      return t("Review.Class.Book");
    case "forced":
      return t("Review.Class.Forced");
    case "inaccuracy":
      return t("Review.Class.Inaccuracy");
    case "mistake":
      return t("Review.Class.Mistake");
    case "miss":
      return t("Review.Class.Miss");
    case "blunder":
      return t("Review.Class.Blunder");
  }
}

/** Grades marked in the notation: the ones worth noticing while reading the moves. */
const NOTATION_GRADES: ReadonlySet<MoveClass> = new Set<MoveClass>([
  "brilliant",
  "great",
  "inaccuracy",
  "mistake",
  "miss",
  "blunder",
]);

/** The dot drawn after a move in the notation, or undefined for grades that get none. */
export function notationMark(
  t: TFunction,
  grade: MoveClass | null,
): { color: string; label: string } | undefined {
  if (grade === null || !NOTATION_GRADES.has(grade)) return undefined;
  return { color: GRADE_META[grade].color, label: gradeLabel(t, grade) };
}

/** A filled circle in the grade colour with the grade's mark or icon in white. */
export function GradeIcon({ grade, size = 18 }: { grade: MoveClass; size?: number }) {
  const { color, glyph, Icon } = GRADE_META[grade];
  return (
    <Box
      component="span"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: "50%",
        backgroundColor: color,
        color: "#fff",
      }}
    >
      {Icon !== null ? (
        <Icon size={Math.round(size * 0.65)} stroke={2.5} />
      ) : (
        <Text
          component="span"
          fw={700}
          c="#fff"
          lh={1}
          style={{ fontSize: Math.round(size * (glyph && glyph.length > 1 ? 0.5 : 0.62)) }}
        >
          {glyph}
        </Text>
      )}
    </Box>
  );
}
