import {
  ActionIcon,
  Autocomplete,
  Button,
  Group,
  Loader,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Text,
  TextInput,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconCheck, IconRefresh, IconX } from "@tabler/icons-react";
import type { TFunction } from "i18next";
import { type PrimitiveAtom, useAtom, useAtomValue } from "jotai";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ANTHROPIC_MODELS } from "@/review/coach/providers/models";
import {
  type AiCoachProvider,
  aiCoachAnthropicKeyAtom,
  aiCoachAnthropicModelAtom,
  aiCoachLanguageAtom,
  aiCoachMaxParallelAtom,
  aiCoachOpenAiBaseUrlAtom,
  aiCoachOpenAiKeyAtom,
  aiCoachOpenAiKeyOriginAtom,
  aiCoachOpenAiMaxTokensAtom,
  aiCoachOpenAiModelAtom,
  aiCoachProviderAtom,
} from "@/state/atoms";
import {
  COACH_LANGUAGES,
  COACH_MAX_TOKENS_RANGE,
  COACH_PARALLEL_RANGE,
  type CoachUnavailable,
  heldBackKeyServers,
  isValidBaseUrl,
  KeyHeldBackError,
  keyOrigin,
  listCoachModels,
  recordLegacyKeyOrigin,
  testCoachConnection,
  useCoachStatus,
} from "@/utils/review/coachSetup";

const INPUT_WIDTH = 260;

function errorMessage(error: unknown, t: TFunction): string {
  if (error instanceof KeyHeldBackError) {
    return t("Settings.AICoach.ApiKey.OtherServer", {
      interpolation: { escapeValue: false },
      saved: error.saved,
      current: error.current,
    });
  }
  return error instanceof Error ? error.message : String(error);
}

/** Why the coach cannot run, as shown to the user. */
export function coachUnavailableLabel(t: TFunction, reason: CoachUnavailable): string {
  switch (reason) {
    case "disabled":
      return t("Settings.AICoach.Unavailable.Disabled");
    case "missing-key":
      return t("Settings.AICoach.Unavailable.MissingKey");
    case "missing-model":
      return t("Settings.AICoach.Unavailable.MissingModel");
    case "invalid-base-url":
      return t("Settings.AICoach.Unavailable.InvalidBaseUrl");
  }
}

/** Label of a coach provider, as in the provider select. */
export function coachProviderLabel(t: TFunction, provider: AiCoachProvider): string {
  return provider === "anthropic"
    ? t("Settings.AICoach.Provider.Anthropic")
    : t("Settings.AICoach.Provider.OpenAI");
}

export function AICoachProviderSelect() {
  const { t } = useTranslation();
  const [provider, setProvider] = useAtom(aiCoachProviderAtom);
  return (
    <Select
      w={INPUT_WIDTH}
      allowDeselect={false}
      data={[
        { value: "anthropic", label: t("Settings.AICoach.Provider.Anthropic") },
        { value: "openai-compatible", label: t("Settings.AICoach.Provider.OpenAI") },
      ]}
      value={provider}
      onChange={(value) => {
        if (value === "anthropic" || value === "openai-compatible") setProvider(value);
      }}
    />
  );
}

export function AICoachApiKeyInput() {
  const provider = useAtomValue(aiCoachProviderAtom);
  const atom = provider === "openai-compatible" ? aiCoachOpenAiKeyAtom : aiCoachAnthropicKeyAtom;
  // Keyed by provider so the field never shows one provider's key while editing the other's.
  return <ApiKeyField key={provider} atom={atom} provider={provider} />;
}

function ApiKeyField({
  atom,
  provider,
}: {
  atom: PrimitiveAtom<string>;
  provider: AiCoachProvider;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useAtom(atom);
  const baseUrl = useAtomValue(aiCoachOpenAiBaseUrlAtom);
  const [savedOrigin, setSavedOrigin] = useAtom(aiCoachOpenAiKeyOriginAtom);
  const heldBack =
    provider === "openai-compatible" ? heldBackKeyServers(value, savedOrigin, baseUrl) : null;
  const field = (
    <PasswordInput
      w={INPUT_WIDTH}
      autoComplete="off"
      spellCheck={false}
      placeholder={provider === "anthropic" ? "sk-ant-…" : "sk-…"}
      value={value}
      onChange={(event) => {
        setValue(event.currentTarget.value);
        // A key typed now belongs to the server the base URL points to now.
        if (provider === "openai-compatible") setSavedOrigin(keyOrigin(baseUrl) ?? "");
      }}
    />
  );
  if (heldBack === null) return field;
  return (
    <Stack gap={4} w={INPUT_WIDTH}>
      {field}
      <Text size="xs" c="orange" style={{ overflowWrap: "anywhere" }}>
        {t("Settings.AICoach.ApiKey.OtherServer", {
          interpolation: { escapeValue: false },
          saved: heldBack.saved,
          current: heldBack.current,
        })}
      </Text>
    </Stack>
  );
}

export function AICoachBaseUrlInput() {
  const { t } = useTranslation();
  const provider = useAtomValue(aiCoachProviderAtom);
  const [baseUrl, setBaseUrl] = useAtom(aiCoachOpenAiBaseUrlAtom);
  return (
    <TextInput
      w={INPUT_WIDTH}
      disabled={provider !== "openai-compatible"}
      autoComplete="off"
      spellCheck={false}
      placeholder="https://api.openai.com/v1"
      value={baseUrl}
      onChange={(event) => {
        // A key stored before origins were recorded belongs to the address it was used with.
        recordLegacyKeyOrigin();
        setBaseUrl(event.currentTarget.value);
      }}
      error={isValidBaseUrl(baseUrl) ? undefined : t("Settings.AICoach.BaseUrl.Invalid")}
    />
  );
}

export function AICoachModelInput() {
  const provider = useAtomValue(aiCoachProviderAtom);
  return provider === "openai-compatible" ? <OpenAiModelInput /> : <AnthropicModelInput />;
}

function AnthropicModelInput() {
  const [model, setModel] = useAtom(aiCoachAnthropicModelAtom);
  return (
    <Autocomplete
      w={INPUT_WIDTH}
      spellCheck={false}
      data={[...ANTHROPIC_MODELS]}
      value={model}
      onChange={setModel}
    />
  );
}

function OpenAiModelInput() {
  const { t } = useTranslation();
  const [model, setModel] = useAtom(aiCoachOpenAiModelAtom);
  const baseUrlValid = isValidBaseUrl(useAtomValue(aiCoachOpenAiBaseUrlAtom));
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = async () => {
    setLoading(true);
    try {
      const ids = await listCoachModels();
      if (mounted.current) setModels(ids);
    } catch (error) {
      notifications.show({
        title: t("Settings.AICoach.Model.Refresh"),
        message: errorMessage(error, t),
        color: "red",
        icon: <IconX />,
      });
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  return (
    <Autocomplete
      w={INPUT_WIDTH}
      spellCheck={false}
      placeholder="llama3.1:8b"
      data={models}
      value={model}
      onChange={setModel}
      rightSection={
        <Tooltip label={t("Settings.AICoach.Model.Refresh")}>
          <ActionIcon
            variant="subtle"
            aria-label={t("Settings.AICoach.Model.Refresh")}
            loading={loading}
            disabled={!baseUrlValid}
            onClick={refresh}
          >
            <IconRefresh size="1rem" />
          </ActionIcon>
        </Tooltip>
      }
    />
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * A number setting that is only stored once it is a whole number in range; whatever was typed is
 * clamped and rounded on blur. Clamping on every keystroke would turn "3" into the minimum while
 * the user is typing "3000".
 */
function ClampedNumberInput({
  atom,
  min,
  max,
  step,
  disabled,
}: {
  atom: PrimitiveAtom<number>;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
}) {
  const [value, setValue] = useAtom(atom);
  // What is being typed; null shows the stored value.
  const [draft, setDraft] = useState<number | string | null>(null);

  return (
    <NumberInput
      w={120}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      allowNegative={false}
      allowDecimal={false}
      clampBehavior="none"
      value={draft ?? value}
      onChange={(next) => {
        setDraft(next);
        if (typeof next === "number" && Number.isInteger(next) && next >= min && next <= max) {
          setValue(next);
        }
      }}
      onBlur={() => {
        if (draft === null) return;
        const parsed = typeof draft === "number" ? draft : Number.parseFloat(draft);
        if (Number.isFinite(parsed)) setValue(clamp(parsed, min, max));
        setDraft(null);
      }}
    />
  );
}

export function AICoachMaxTokensInput() {
  const provider = useAtomValue(aiCoachProviderAtom);
  return (
    <ClampedNumberInput
      atom={aiCoachOpenAiMaxTokensAtom}
      min={COACH_MAX_TOKENS_RANGE.min}
      max={COACH_MAX_TOKENS_RANGE.max}
      step={256}
      disabled={provider !== "openai-compatible"}
    />
  );
}

export function AICoachMaxParallelInput() {
  return (
    <ClampedNumberInput
      atom={aiCoachMaxParallelAtom}
      min={COACH_PARALLEL_RANGE.min}
      max={COACH_PARALLEL_RANGE.max}
    />
  );
}

export function AICoachLanguageSelect() {
  const { t } = useTranslation();
  const [language, setLanguage] = useAtom(aiCoachLanguageAtom);
  return (
    <Select
      w={INPUT_WIDTH}
      allowDeselect={false}
      data={[
        { value: "auto", label: t("Settings.AICoach.Language.Auto") },
        ...COACH_LANGUAGES.map((l) => ({ value: l.code, label: l.label })),
      ]}
      value={language}
      onChange={(value) => setLanguage(value ?? "auto")}
    />
  );
}

export function AICoachTestButton() {
  const { t } = useTranslation();
  const status = useCoachStatus();
  const [running, setRunning] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const run = async () => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setRunning(true);
    try {
      const result = await testCoachConnection(current.signal);
      const yes = t("Settings.AICoach.Test.Yes");
      const no = t("Settings.AICoach.Test.No");
      const lines = [result.model ?? status.model];
      if (result.capabilities) {
        lines.push(
          t("Settings.AICoach.Test.Capabilities", {
            structured: result.capabilities.format !== "none" ? yes : no,
            tools: result.capabilities.tools ? yes : no,
          }),
        );
      }
      notifications.show({
        title: t("Settings.AICoach.Test.Success"),
        message: lines.join("\n"),
        color: "green",
        icon: <IconCheck />,
        style: { whiteSpace: "pre-line" },
      });
    } catch (error) {
      if (current.signal.aborted) return;
      notifications.show({
        title: t("Settings.AICoach.Test.Failed"),
        message: errorMessage(error, t),
        color: "red",
        icon: <IconX />,
      });
    } finally {
      if (controller.current === current) {
        controller.current = null;
        setRunning(false);
      }
    }
  };

  return (
    <Group wrap="nowrap" gap="sm">
      {status.unavailable !== null && (
        <Text size="xs" c="dimmed" maw={220} ta="right">
          {coachUnavailableLabel(t, status.unavailable)}
        </Text>
      )}
      <Button
        variant="default"
        disabled={status.unavailable !== null || running}
        leftSection={running ? <Loader size="xs" /> : undefined}
        onClick={run}
      >
        {t("Settings.AICoach.Test")}
      </Button>
    </Group>
  );
}
