import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import i18n from "i18next";
import { getDefaultStore, useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { commands } from "@/bindings";
import { LlmError, type LlmProvider } from "@/review/coach/llm";
import type { LlmProviderConfig, ProviderTestResult } from "@/review/coach/providers";
import { DEFAULT_ANTHROPIC_MODEL } from "@/review/coach/providers/models";
import {
    type AiCoachProvider,
    aiCoachAnthropicKeyAtom,
    aiCoachAnthropicModelAtom,
    aiCoachEnabledAtom,
    aiCoachEngineToolsAtom,
    aiCoachLanguageAtom,
    aiCoachMaxParallelAtom,
    aiCoachOpenAiBaseUrlAtom,
    aiCoachOpenAiKeyAtom,
    aiCoachOpenAiKeyOriginAtom,
    aiCoachOpenAiMaxTokensAtom,
    aiCoachOpenAiModelAtom,
    aiCoachProviderAtom,
} from "@/state/atoms";

// The LLM SDKs are only reached through `import("@/review/coach/providers")` inside the async
// functions below: Vite then keeps them out of the start-up bundle.

export interface CoachLanguage {
    code: string;
    label: string;
    english: string;
}

/** The 16 UI locales (codes as in i18next.config.ts), native label + English name. */
export const COACH_LANGUAGES: readonly CoachLanguage[] = [
    { code: "en-US", label: "English (US)", english: "English" },
    { code: "en-GB", label: "English (UK)", english: "British English" },
    { code: "pt-PT", label: "Português", english: "Portuguese" },
    { code: "zh-CN", label: "简体中文", english: "Simplified Chinese" },
    { code: "ru-RU", label: "Русский", english: "Russian" },
    { code: "uk-UA", label: "Українська", english: "Ukrainian" },
    { code: "be-BY", label: "Беларуская", english: "Belarusian" },
    { code: "nb-NO", label: "Norsk bokmål", english: "Norwegian Bokmål" },
    { code: "pl-PL", label: "Polski", english: "Polish" },
    { code: "es-ES", label: "Español", english: "Spanish" },
    { code: "it-IT", label: "Italiano", english: "Italian" },
    { code: "fr-FR", label: "Français", english: "French" },
    { code: "tr-TR", label: "Türkçe", english: "Turkish" },
    { code: "ko-KR", label: "한국어", english: "Korean" },
    { code: "zh-TW", label: "繁體中文", english: "Traditional Chinese" },
    { code: "de-DE", label: "Deutsch", english: "German" },
];

function uiLanguage(): string {
    return i18n.resolvedLanguage ?? i18n.language ?? "en-US";
}

/**
 * "auto" -> current UI language. Returns the English name ("French"); unknown -> "English".
 * A bare or underscored tag ("fr", "fr_FR") is accepted: the stored UI language can be either.
 */
export function resolveCoachLanguage(setting: string): string {
    const code = (setting === "auto" ? uiLanguage() : setting).replace("_", "-").toLowerCase();
    const exact = COACH_LANGUAGES.find((l) => l.code.toLowerCase() === code);
    if (exact) return exact.english;
    const primary = code.split("-")[0];
    const sameLanguage = COACH_LANGUAGES.find(
        (l) => l.code.toLowerCase().split("-")[0] === primary,
    );
    return sameLanguage?.english ?? "English";
}

export type CoachUnavailable = "disabled" | "missing-key" | "missing-model" | "invalid-base-url";

/** Empty (OpenAI itself), or an absolute http(s) URL. */
export function isValidBaseUrl(value: string): boolean {
    const trimmed = value.trim();
    if (trimmed === "") return true;
    try {
        const url = new URL(trimmed);
        return url.protocol === "http:" || url.protocol === "https:";
    } catch {
        return false;
    }
}

/** OpenAI itself, which an empty base URL stands for. */
const OPENAI_ORIGIN = "https://api.openai.com";

/**
 * Origin (scheme, host, port) a base URL sends requests to: what an OpenAI-compatible key is tied
 * to. Null for an address that is not a valid base URL.
 */
export function keyOrigin(baseUrl: string): string | null {
    const trimmed = baseUrl.trim();
    if (trimmed === "") return OPENAI_ORIGIN;
    if (!isValidBaseUrl(trimmed)) return null;
    return new URL(trimmed).origin;
}

/**
 * The OpenAI-compatible key, or "" when it was entered for another server than the base URL
 * points to now: a key must not follow the address to a server it was not meant for (and maybe
 * over plain http). A key with no recorded origin was stored before origins were recorded; it
 * counts as entered for the current address (see `recordLegacyKeyOrigin`).
 */
export function openAiKeyToSend(key: string, savedOrigin: string, baseUrl: string): string {
    const trimmedKey = text(key);
    if (trimmedKey === "") return "";
    const saved = text(savedOrigin);
    if (saved === "") return trimmedKey;
    return keyOrigin(text(baseUrl)) === saved ? trimmedKey : "";
}

/**
 * Hosts to name when the stored key is held back (saved, current); null when it is sent. The
 * whole origin when only the scheme or port differ, so that the two never read the same.
 */
export function heldBackKeyServers(
    key: string,
    savedOrigin: string,
    baseUrl: string,
): { saved: string; current: string } | null {
    if (text(key) === "" || openAiKeyToSend(key, savedOrigin, baseUrl) !== "") return null;
    const saved = text(savedOrigin);
    const current = keyOrigin(text(baseUrl));
    // An invalid address sends nothing at all; the base URL field says why.
    if (current === null) return null;
    const host = (origin: string) => {
        try {
            return new URL(origin).host;
        } catch {
            return origin;
        }
    };
    return host(saved) === host(current)
        ? { saved, current }
        : { saved: host(saved), current: host(current) };
}

/**
 * A key stored by a version that did not record origins: it is tied to the address it is used
 * with now, the first time, so that an update changes nothing until the address does.
 */
export function recordLegacyKeyOrigin(): void {
    const store = getDefaultStore();
    if (text(store.get(aiCoachOpenAiKeyAtom)) === "") return;
    if (text(store.get(aiCoachOpenAiKeyOriginAtom)) !== "") return;
    const origin = keyOrigin(store.get(aiCoachOpenAiBaseUrlAtom));
    if (origin !== null) store.set(aiCoachOpenAiKeyOriginAtom, origin);
}

/**
 * What the settings say. Cheap and synchronous: nothing is built. (Named `CoachAvailability`, not
 * `CoachStatus`: the core already exports a `CoachStatus` type — the status of one coach entry.)
 */
export interface CoachAvailability {
    unavailable: CoachUnavailable | null;
    providerId: AiCoachProvider;
    /** e.g. "claude-opus-5-5" — for display. */
    model: string;
    /** Clamped 1..8. */
    concurrency: number;
    tools: boolean;
    /** English name. */
    language: string;
}

export interface CoachSetup extends CoachAvailability {
    provider: LlmProvider | null;
}

interface CoachSettings {
    enabled: boolean;
    provider: AiCoachProvider;
    anthropicKey: string;
    anthropicModel: string;
    openAiKey: string;
    openAiKeyOrigin: string;
    openAiBaseUrl: string;
    openAiModel: string;
    openAiMaxTokens: number;
    language: string;
    maxParallel: number;
    tools: boolean;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.round(value)));
}

/** Concurrency bounds of the coach; the settings page clamps with the same numbers. */
export const COACH_PARALLEL_RANGE = { min: 1, max: 8 } as const;
/** Answer-length bounds for the OpenAI-compatible provider; shared with the settings page. */
export const COACH_MAX_TOKENS_RANGE = { min: 256, max: 32000 } as const;

function text(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function availabilityOf(s: CoachSettings): CoachAvailability {
    const providerId: AiCoachProvider =
        s.provider === "openai-compatible" ? "openai-compatible" : "anthropic";
    const model =
        providerId === "anthropic"
            ? text(s.anthropicModel) || DEFAULT_ANTHROPIC_MODEL
            : text(s.openAiModel);
    let unavailable: CoachUnavailable | null = null;
    if (!s.enabled) {
        unavailable = "disabled";
    } else if (providerId === "anthropic") {
        if (text(s.anthropicKey) === "") unavailable = "missing-key";
    } else if (!isValidBaseUrl(text(s.openAiBaseUrl))) {
        // Sending requests to a typo would only come back as "could not reach the server".
        unavailable = "invalid-base-url";
    } else if (model === "") {
        unavailable = "missing-model";
    } else if (
        text(s.openAiBaseUrl) === "" &&
        openAiKeyToSend(s.openAiKey, s.openAiKeyOrigin, s.openAiBaseUrl) === ""
    ) {
        // An empty base URL means api.openai.com, which needs a key.
        unavailable = "missing-key";
    }
    return {
        unavailable,
        providerId,
        model,
        concurrency: clampInt(s.maxParallel, COACH_PARALLEL_RANGE.min, COACH_PARALLEL_RANGE.max, 3),
        tools: s.tools !== false,
        language: resolveCoachLanguage(text(s.language) || "auto"),
    };
}

function readSettings(): CoachSettings {
    const store = getDefaultStore();
    return {
        enabled: store.get(aiCoachEnabledAtom),
        provider: store.get(aiCoachProviderAtom),
        anthropicKey: store.get(aiCoachAnthropicKeyAtom),
        anthropicModel: store.get(aiCoachAnthropicModelAtom),
        openAiKey: store.get(aiCoachOpenAiKeyAtom),
        openAiKeyOrigin: store.get(aiCoachOpenAiKeyOriginAtom),
        openAiBaseUrl: store.get(aiCoachOpenAiBaseUrlAtom),
        openAiModel: store.get(aiCoachOpenAiModelAtom),
        openAiMaxTokens: store.get(aiCoachOpenAiMaxTokensAtom),
        language: store.get(aiCoachLanguageAtom),
        maxParallel: store.get(aiCoachMaxParallelAtom),
        tools: store.get(aiCoachEngineToolsAtom),
    };
}

/** Reads the atoms from the default jotai store (for code outside React). */
export function readCoachStatus(): CoachAvailability {
    return availabilityOf(readSettings());
}

/** The same through `useAtomValue`, so that a component re-renders when a setting changes. */
export function useCoachStatus(): CoachAvailability {
    // Subscribing to the translation makes "auto" follow a change of the UI language.
    useTranslation();
    return availabilityOf({
        enabled: useAtomValue(aiCoachEnabledAtom),
        provider: useAtomValue(aiCoachProviderAtom),
        anthropicKey: useAtomValue(aiCoachAnthropicKeyAtom),
        anthropicModel: useAtomValue(aiCoachAnthropicModelAtom),
        openAiKey: useAtomValue(aiCoachOpenAiKeyAtom),
        openAiKeyOrigin: useAtomValue(aiCoachOpenAiKeyOriginAtom),
        openAiBaseUrl: useAtomValue(aiCoachOpenAiBaseUrlAtom),
        openAiModel: useAtomValue(aiCoachOpenAiModelAtom),
        openAiMaxTokens: useAtomValue(aiCoachOpenAiMaxTokensAtom),
        language: useAtomValue(aiCoachLanguageAtom),
        maxParallel: useAtomValue(aiCoachMaxParallelAtom),
        tools: useAtomValue(aiCoachEngineToolsAtom),
    });
}

function isCancelled(error: unknown): boolean {
    if (error === "Request cancelled") return true;
    return error instanceof Error && error.message === "Request cancelled";
}

/**
 * fetch from @tauri-apps/plugin-http, typed as the global fetch. The plugin rejects an aborted
 * request with `Error("Request cancelled")`; the SDKs only recognise an aborted fetch by a
 * DOMException named "AbortError" (that is how they tell a user abort from their own timeout).
 */
export const coachFetch: typeof fetch = async (input, init) => {
    try {
        // The plugin deletes its own fields from `init`; an SDK retry must get the original.
        return await tauriFetch(input, init === undefined ? undefined : { ...init });
    } catch (error) {
        if (isCancelled(error) || init?.signal?.aborted) {
            throw new DOMException("The request was aborted.", "AbortError");
        }
        throw error;
    }
};

/** Lets the HTTP plugin reach the configured server (the static allow-list cannot name it). */
async function allowOrigin(baseUrl: string): Promise<void> {
    if (baseUrl === "") return;
    try {
        await commands.allowLlmOrigin(baseUrl);
    } catch {
        // Ignored: an invalid address then fails the request itself, with an LlmError saying why.
    }
}

function providerConfig(s: CoachSettings, status: CoachAvailability): LlmProviderConfig {
    if (status.providerId === "anthropic") {
        return { provider: "anthropic", apiKey: text(s.anthropicKey), model: status.model };
    }
    return {
        provider: "openai-compatible",
        apiKey: openAiKeyToSend(s.openAiKey, s.openAiKeyOrigin, s.openAiBaseUrl),
        baseURL: text(s.openAiBaseUrl),
        model: status.model,
        maxOutputTokens: clampInt(
            s.openAiMaxTokens,
            COACH_MAX_TOKENS_RANGE.min,
            COACH_MAX_TOKENS_RANGE.max,
            4096,
        ),
    };
}

/**
 * Built providers by configuration. The OpenAI-compatible provider learns which features its
 * server accepts; rebuilding it for every review would rediscover that with failing requests.
 */
const providerCache = new Map<string, LlmProvider>();
const PROVIDER_CACHE_SIZE = 4;

async function providerFor(config: LlmProviderConfig): Promise<LlmProvider> {
    const key = JSON.stringify(config);
    const cached = providerCache.get(key);
    if (cached) {
        // Re-inserting moves the entry to the end: the cache drops the least recently used.
        providerCache.delete(key);
        providerCache.set(key, cached);
        return cached;
    }
    const { createLlmProvider } = await import("@/review/coach/providers");
    const provider = createLlmProvider(config, {
        fetch: coachFetch,
        dangerouslyAllowBrowser: true,
    });
    providerCache.set(key, provider);
    while (providerCache.size > PROVIDER_CACHE_SIZE) {
        const oldest = providerCache.keys().next().value;
        if (oldest === undefined) break;
        providerCache.delete(oldest);
    }
    return provider;
}

/** Builds (or reuses) the provider for the current settings. `provider` is null exactly when `unavailable` is set. */
export async function readCoachSetup(): Promise<CoachSetup> {
    recordLegacyKeyOrigin();
    const settings = readSettings();
    const status = availabilityOf(settings);
    if (status.unavailable !== null) {
        return { ...status, provider: null };
    }
    const config = providerConfig(settings, status);
    if (config.provider === "openai-compatible") {
        await allowOrigin(config.baseURL);
    }
    return { ...status, provider: await providerFor(config) };
}

/** Model ids of the configured OpenAI-compatible server; rejects with LlmError. */
export async function listCoachModels(): Promise<string[]> {
    recordLegacyKeyOrigin();
    const settings = readSettings();
    const baseURL = text(settings.openAiBaseUrl);
    if (!isValidBaseUrl(baseURL)) throw unavailableError("invalid-base-url");
    await allowOrigin(baseURL);
    const { listOpenAICompatibleModels } = await import("@/review/coach/providers");
    try {
        return await listOpenAICompatibleModels({
            apiKey: openAiKeyToSend(settings.openAiKey, settings.openAiKeyOrigin, baseURL),
            baseURL,
            fetch: coachFetch,
            dangerouslyAllowBrowser: true,
            maxRetries: 0,
            timeoutMs: 15_000,
        });
    } catch (error) {
        throw explainHeldBackKey(error, settings);
    }
}

function unavailableError(reason: CoachUnavailable): LlmError {
    switch (reason) {
        case "disabled":
            return new LlmError("bad_request", "The AI coach is turned off in the settings.");
        case "missing-key":
            return new LlmError("auth", "No API key is set for the selected provider.");
        case "missing-model":
            return new LlmError("bad_request", "No model is set for the OpenAI-compatible server.");
        case "invalid-base-url":
            return new LlmError(
                "bad_request",
                "The base URL is not a full http:// or https:// address.",
            );
    }
}

/**
 * A server refused the request for want of a key while the stored key was deliberately not sent
 * (it was entered for another server): "the key was rejected" would blame a key nobody tried.
 */
export class KeyHeldBackError extends LlmError {
    readonly saved: string;
    readonly current: string;

    constructor(servers: { saved: string; current: string }, cause: LlmError) {
        super("auth", cause.message, cause.status);
        this.name = "KeyHeldBackError";
        this.saved = servers.saved;
        this.current = servers.current;
    }
}

/** An authentication failure becomes a KeyHeldBackError when the stored key was held back. */
function explainHeldBackKey(error: unknown, settings: CoachSettings): unknown {
    if (!(error instanceof LlmError) || error.kind !== "auth") return error;
    if (settings.provider !== "openai-compatible") return error;
    const servers = heldBackKeyServers(
        settings.openAiKey,
        settings.openAiKeyOrigin,
        settings.openAiBaseUrl,
    );
    return servers === null ? error : new KeyHeldBackError(servers, error);
}

/** `testProvider` on the configured provider; rejects with LlmError (also when the setup is unavailable). */
export async function testCoachConnection(signal?: AbortSignal): Promise<ProviderTestResult> {
    const setup = await readCoachSetup();
    if (setup.provider === null) {
        throw unavailableError(setup.unavailable ?? "disabled");
    }
    const { testProvider } = await import("@/review/coach/providers");
    try {
        return await testProvider(setup.provider, signal);
    } catch (error) {
        throw explainHeldBackKey(error, readSettings());
    }
}
