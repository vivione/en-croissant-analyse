import {
  Alert,
  Button,
  Center,
  Group,
  Loader,
  NumberInput,
  SegmentedControl,
  Select,
  Stack,
  Text,
} from "@mantine/core";
import { IconSettings } from "@tabler/icons-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtom, useAtomValue } from "jotai";
import { useContext, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { GoMode } from "@/bindings";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { coachProviderLabel, coachUnavailableLabel } from "@/components/settings/AICoachSettings";
import { enginesAtom, type ReviewSettings, reviewSettingsAtom, sessionsAtom } from "@/state/atoms";
import type { LocalEngine } from "@/utils/engines";
import { useCoachStatus } from "@/utils/review/coachSetup";
import { consumeReviewAutoStart, startReview } from "@/utils/review/controller";
import { detectPerspectiveDetail, gameFromTree } from "@/utils/review/fromTree";
import { RAW } from "./fallbackText";
import { useReview, useReviewTabId, useTreeGameKey } from "./hooks";

type LimitType = "Depth" | "Time" | "Nodes";
type ReviewGoMode = { t: LimitType; c: number };

const PERSPECTIVES: readonly ReviewSettings["perspective"][] = ["auto", "white", "black", "both"];

const DEFAULT_LIMITS: Record<LimitType, number> = { Depth: 16, Time: 1000, Nodes: 1000000 };

/** The saved search limit when it is one a review can use, else the default depth. */
function savedGoMode(goMode: GoMode | undefined): ReviewGoMode {
  if (
    (goMode?.t === "Depth" || goMode?.t === "Time" || goMode?.t === "Nodes") &&
    Number.isFinite(goMode.c) &&
    goMode.c >= 1
  ) {
    return { t: goMode.t, c: goMode.c };
  }
  return { t: "Depth", c: DEFAULT_LIMITS.Depth };
}

/** The saved engine if it is still installed, else the first Stockfish, else the first engine. */
function defaultEngine(engines: LocalEngine[], saved: string): LocalEngine | null {
  return (
    engines.find((e) => e.id === saved) ??
    engines.find((e) => /stockfish/i.test(e.name)) ??
    engines[0] ??
    null
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function ReviewStartForm() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const tabId = useReviewTabId();
  const treeStore = useContext(TreeStateContext)!;
  const headers = useStore(treeStore, (s) => s.headers);
  const treeKey = useTreeGameKey();
  const running = useReview((s) => s.running);
  const gameKey = useReview((s) => s.gameKey);
  const engines = useAtomValue(enginesAtom);
  const sessions = useAtomValue(sessionsAtom);
  const [settings, setSettings] = useAtom(reviewSettingsAtom);
  const coach = useCoachStatus();

  const localEngines = (engines ?? []).filter((e): e is LocalEngine => e.type === "local");
  const [engineId, setEngineId] = useState<string | null>(null);
  const [goMode, setGoMode] = useState<ReviewGoMode>(() => savedGoMode(settings.goMode));
  // The field's own text, which may be empty or 0 while typing; `goMode.c` keeps the last valid
  // limit, the one a review would use.
  const [limitInput, setLimitInput] = useState<number | string>(() => goMode.c);
  const [perspective, setPerspective] = useState<ReviewSettings["perspective"]>(() =>
    PERSPECTIVES.includes(settings.perspective) ? settings.perspective : "auto",
  );
  const [error, setError] = useState<string | null>(null);

  const engine =
    localEngines.find((e) => e.id === engineId) ?? defaultEngine(localEngines, settings.engine);
  const { perspective: detected, recognised } = detectPerspectiveDetail(headers, sessions);

  function sideLabel(side: "white" | "black" | "both"): string {
    switch (side) {
      case "white":
        return t("Fen.White");
      case "black":
        return t("Fen.Black");
      case "both":
        return t("Review.Perspective.Both");
    }
  }

  /** Starts the review; returns why it could not, or null. */
  function launch(): string | null {
    if (tabId === null || engine === null) return null;
    const { root, headers } = treeStore.getState();
    let game;
    try {
      game = gameFromTree(root, headers);
    } catch (e) {
      return errorMessage(e);
    }
    setSettings({ engine: engine.id, goMode, perspective });
    startReview({
      tabId,
      game,
      engine,
      goMode,
      perspective: perspective === "auto" ? detected : perspective,
    }).catch((e: unknown) => setError(errorMessage(e)));
    return null;
  }

  // One click after a played game: the request is consumed once, then Start is pressed as soon
  // as the engine list is known. The ref survives re-renders while the engines load. A game that
  // cannot be reviewed leaves the form as it is; pressing Start then says why.
  const autoStart = useRef<boolean | null>(null);
  useEffect(() => {
    if (tabId === null) return;
    if (autoStart.current === null) autoStart.current = consumeReviewAutoStart(tabId);
    if (!autoStart.current || engines === undefined) return;
    autoStart.current = false;
    if (!running && gameKey !== treeKey) launch();
  });

  if (engines === undefined) {
    return (
      <Center p="md">
        <Loader size="sm" />
      </Center>
    );
  }

  const providerLabel = coachProviderLabel(t, coach.providerId);

  return (
    <Stack gap="sm">
      <div>
        <Text fw={600}>{t("Review.Start")}</Text>
        <Text size="sm" c="dimmed">
          {t("Review.Start.Desc")}
        </Text>
      </div>

      {localEngines.length === 0 ? (
        <Text size="sm">
          <Trans
            i18nKey="Engines.Selection.None"
            components={{
              addEngineLink: <Link to="/engines" />,
            }}
          />
        </Text>
      ) : (
        <Select
          label={t("Review.Engine")}
          allowDeselect={false}
          data={localEngines.map((e) => ({ value: e.id, label: e.name }))}
          value={engine?.id ?? null}
          onChange={(v) => setEngineId(v)}
        />
      )}

      <div>
        <Text size="sm" fw={500} mb={4}>
          {t("Review.Limit")}
        </Text>
        <Group gap="xs" wrap="nowrap">
          <Select
            flex={1}
            miw={0}
            allowDeselect={false}
            data={[
              { label: t("GoMode.Depth"), value: "Depth" },
              { label: t("Board.Analysis.Time"), value: "Time" },
              { label: t("GoMode.Nodes"), value: "Nodes" },
            ]}
            value={goMode.t}
            onChange={(v) => {
              if (v === "Depth" || v === "Time" || v === "Nodes") {
                if (v !== goMode.t) {
                  setGoMode({ t: v, c: DEFAULT_LIMITS[v] });
                  setLimitInput(DEFAULT_LIMITS[v]);
                }
              }
            }}
          />
          <NumberInput
            flex={1}
            miw={0}
            min={1}
            allowDecimal={false}
            allowNegative={false}
            value={limitInput}
            onChange={(v) => {
              setLimitInput(v);
              const value = typeof v === "number" ? v : Number.parseInt(v, 10);
              if (Number.isFinite(value) && value >= 1) setGoMode({ ...goMode, c: value });
            }}
            onBlur={() => setLimitInput(goMode.c)}
          />
        </Group>
      </div>

      <div>
        <Text size="sm" fw={500} mb={4}>
          {t("Review.Perspective")}
        </Text>
        <SegmentedControl
          fullWidth
          size="xs"
          value={perspective}
          onChange={(v) => setPerspective(v as ReviewSettings["perspective"])}
          data={[
            { value: "auto", label: t("Review.Perspective.Auto") },
            { value: "white", label: t("Fen.White") },
            { value: "black", label: t("Fen.Black") },
            { value: "both", label: t("Review.Perspective.Both") },
          ]}
        />
        {perspective === "auto" && (
          <Text size="xs" c="dimmed" mt={4}>
            {recognised
              ? t("Review.Perspective.Detected", { ...RAW, side: sideLabel(detected) })
              : t("Review.Perspective.Undetected")}
          </Text>
        )}
      </div>

      {coach.unavailable === null ? (
        <Text size="sm" c="dimmed">
          {t("Review.Coach.Ready", { ...RAW, provider: providerLabel, model: coach.model })}
        </Text>
      ) : (
        <Group gap="xs" justify="space-between" wrap="wrap">
          <Text size="sm" c="dimmed" flex={1} miw={160}>
            {coachUnavailableLabel(t, coach.unavailable)}
          </Text>
          <Button
            size="compact-sm"
            variant="default"
            leftSection={<IconSettings size="0.9rem" />}
            onClick={() => navigate({ to: "/settings", search: { tab: "aiCoach" } })}
          >
            {t("Review.Coach.OpenSettings")}
          </Button>
        </Group>
      )}

      {error !== null && (
        <Alert color="red" variant="light">
          {error}
        </Alert>
      )}

      <Button onClick={() => setError(launch())} disabled={engine === null || tabId === null}>
        {t("Review.Start")}
      </Button>
    </Stack>
  );
}
