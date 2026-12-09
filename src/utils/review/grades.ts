import type { MoveClass } from "@/review/types";

export interface GradeStyle {
    /** Hex colour of the grade. */
    color: string;
    /** Text mark drawn for the grade, or null for the grades drawn with an icon. */
    glyph: string | null;
}

export const GRADE_STYLE: Record<MoveClass, GradeStyle> = {
    brilliant: { color: "#15aabf", glyph: "!!" },
    great: { color: "#228be6", glyph: "!" },
    best: { color: "#40c057", glyph: null },
    excellent: { color: "#82c91e", glyph: null },
    good: { color: "#12b886", glyph: null },
    book: { color: "#a88865", glyph: null },
    forced: { color: "#868e96", glyph: null },
    inaccuracy: { color: "#fab005", glyph: "?!" },
    mistake: { color: "#fd7e14", glyph: "?" },
    miss: { color: "#e64980", glyph: null },
    blunder: { color: "#fa5252", glyph: "??" },
};
