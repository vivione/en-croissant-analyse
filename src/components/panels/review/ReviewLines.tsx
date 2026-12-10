import { Badge, Box, Group, Stack, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { useAtomValue } from "jotai";
import { useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import MoveCell from "@/components/common/MoveCell";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { formatEval } from "@/review/score";
import { moveNotationTypeAtom } from "@/state/atoms";
import type { CoachAlternative, EngineScore, ReviewLine } from "@/review/types";
import { mainlineSans, pathOfPly } from "@/utils/review/fromTree";
import { addPieceSymbol } from "@/utils/annotation";
import { lineClick } from "@/utils/review/reviewNav";
import { WRAP_ANYWHERE } from "./display";
import { useReview, useReviewStoreApi } from "./hooks";

/** Plies of a line shown before the "…" toggle. */
const SHOWN_PLIES = 10;

function bareSan(san: string): string {
  return san.replace(/[+#]/g, "");
}

/** Side to move and move number of a FEN, for numbering the moves of a line. */
function fenTurn(fen: string): { white: boolean; moveNumber: number } {
  const fields = fen.split(" ");
  const moveNumber = Number.parseInt(fields[5] ?? "1", 10);
  return { white: fields[1] !== "b", moveNumber: Number.isFinite(moveNumber) ? moveNumber : 1 };
}

/** White-POV evaluation, coloured like the engine lines of the Analysis tab. */
export function EvalBadge({ score }: { score: EngineScore }) {
  const whiteBetter = score.value >= 0;
  return (
    <Box
      px={6}
      py={1}
      style={(theme) => ({
        flexShrink: 0,
        borderRadius: theme.radius.sm,
        backgroundColor: whiteBetter ? theme.colors.gray[0] : theme.colors.dark[9],
        color: whiteBetter ? "black" : "white",
        fontFamily: theme.fontFamilyMonospace,
        fontWeight: 700,
        fontSize: "var(--mantine-font-size-xs)",
        boxShadow: theme.shadows.xs,
      })}
    >
      {formatEval(score)}
    </Box>
  );
}

/**
 * Engine lines from position `index` of the reviewed game. Clicking a move adds the line up to
 * that move to the game as a variation (never past the last move of the game, see `lineClick`).
 */
export function ReviewLineList({
  index,
  lines,
  playedSan,
  alternatives,
}: {
  index: number;
  lines: ReviewLine[];
  /** SAN of the move the game went on with: its line gets a "played" tag. */
  playedSan?: string;
  alternatives?: CoachAlternative[];
}) {
  return (
    <Stack gap={6}>
      {lines.map((line) => {
        const first = line.san[0] ?? "";
        const idea = alternatives?.find((a) => bareSan(a.move) === bareSan(first))?.idea ?? "";
        const played = playedSan !== undefined && bareSan(playedSan) === bareSan(first);
        return <LineRow key={line.multipv} index={index} line={line} played={played} idea={idea} />;
      })}
    </Stack>
  );
}

function LineRow({
  index,
  line,
  played,
  idea,
}: {
  index: number;
  line: ReviewLine;
  played: boolean;
  idea: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const treeStore = useContext(TreeStateContext)!;
  const goToMove = useStore(treeStore, (s) => s.goToMove);
  const makeMoves = useStore(treeStore, (s) => s.makeMoves);
  // Joined: a string is a stable snapshot, the array would be new on every tree update.
  const mainline = useStore(treeStore, (s) => mainlineSans(s.root).join(" "));
  const api = useReviewStoreApi();
  const game = useReview((s) => s.game);
  const treeMatch = useReview((s) => s.treeMatch);
  const fen = useReview((s) => s.positions[index]?.fen ?? null);
  // Blocked moves are plain text: written the way MoveCell writes the clickable ones.
  const symbols = useAtomValue(moveNotationTypeAtom) === "symbols";
  if (game === null || fen === null) return null;

  const { white, moveNumber } = fenTurn(fen);
  const mainlineMoves = mainline === "" ? [] : mainline.split(" ");
  const shown = open ? line.san : line.san.slice(0, SHOWN_PLIES);

  function play(k: number) {
    // Checked again at click time: the tree may have changed since this row rendered.
    const state = api.getState();
    const sans = mainlineSans(treeStore.getState().root);
    if (state.game === null || lineClick(sans, state.treeMatch, index, line, k) !== "play") {
      return;
    }
    goToMove(pathOfPly(index));
    makeMoves({ payload: line.san.slice(0, k + 1), changeHeaders: false });
  }

  return (
    <Stack gap={2}>
      <Group gap={6} wrap="nowrap" align="flex-start">
        <EvalBadge score={line.score} />
        <Group gap={0} wrap="wrap" style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
          {played && (
            <Badge size="xs" variant="light" color="gray" mr={4}>
              {t("Review.Lines.Played")}
            </Badge>
          )}
          {shown.map((san, k) => {
            const whiteMove = white ? k % 2 === 0 : k % 2 === 1;
            const number = moveNumber + Math.floor((k + (white ? 0 : 1)) / 2);
            const prefix = k === 0 || whiteMove ? `${number}${whiteMove ? "." : "..."}` : "";
            const stale = index > treeMatch;
            const blocked = lineClick(mainlineMoves, treeMatch, index, line, k) === "blocked";
            return (
              <Group key={k} gap={0} wrap="nowrap" fz="sm">
                {prefix && (
                  <Text span size="sm" c="dimmed" ml={k === 0 ? 0 : 4}>
                    {prefix}
                  </Text>
                )}
                {!blocked ? (
                  <MoveCell
                    move={san}
                    annotations={[]}
                    isStart={false}
                    isCurrentVariation={false}
                    onClick={() => play(k)}
                    onContextMenu={(e) => e.preventDefault()}
                  />
                ) : stale ? (
                  <Text span size="sm" px={4} c="dimmed">
                    {symbols ? addPieceSymbol(san) : san}
                  </Text>
                ) : (
                  <Tooltip label={t("Review.Lines.EndOfGame")} multiline maw={240}>
                    <Text span size="sm" px={4} c="dimmed">
                      {symbols ? addPieceSymbol(san) : san}
                    </Text>
                  </Tooltip>
                )}
              </Group>
            );
          })}
          {line.san.length > SHOWN_PLIES && (
            <UnstyledButton onClick={() => setOpen(!open)} px={4}>
              <Text span size="sm" c="dimmed">
                {open ? "‹" : "…"}
              </Text>
            </UnstyledButton>
          )}
        </Group>
      </Group>
      {idea !== "" && (
        <Text size="xs" c="dimmed" pl={4} style={WRAP_ANYWHERE}>
          {idea}
        </Text>
      )}
    </Stack>
  );
}
