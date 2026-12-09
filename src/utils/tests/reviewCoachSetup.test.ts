import { getDefaultStore } from "jotai";
import { afterEach, expect, test, vi } from "vitest";
import { LlmError } from "@/review/coach/llm";
import {
    aiCoachEnabledAtom,
    aiCoachOpenAiBaseUrlAtom,
    aiCoachOpenAiKeyAtom,
    aiCoachOpenAiModelAtom,
    aiCoachProviderAtom,
} from "@/state/atoms";
import {
    isValidBaseUrl,
    listCoachModels,
    readCoachSetup,
    readCoachStatus,
    testCoachConnection,
} from "../review/coachSetup";

const allowLlmOrigin = vi.fn<() => Promise<null>>(async () => null);
const tauriFetch = vi.fn<() => Promise<Response>>(async () => {
    throw new Error("no network in tests");
});

vi.mock("@/bindings", () => ({ commands: { allowLlmOrigin: () => allowLlmOrigin() } }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: () => tauriFetch() }));

function openAiCompatible(baseUrl: string) {
    const store = getDefaultStore();
    store.set(aiCoachEnabledAtom, true);
    store.set(aiCoachProviderAtom, "openai-compatible");
    store.set(aiCoachOpenAiModelAtom, "mock-coach");
    store.set(aiCoachOpenAiKeyAtom, "");
    store.set(aiCoachOpenAiBaseUrlAtom, baseUrl);
}

afterEach(() => {
    localStorage.clear();
    allowLlmOrigin.mockClear();
    tauriFetch.mockClear();
});

test("isValidBaseUrl: empty or an absolute http(s) address", () => {
    expect(isValidBaseUrl("")).toBe(true);
    expect(isValidBaseUrl(" http://127.0.0.1:8765/v1 ")).toBe(true);
    expect(isValidBaseUrl("https://api.example.com/v1")).toBe(true);
    expect(isValidBaseUrl("htp:/broken")).toBe(false);
    expect(isValidBaseUrl("http://[::1")).toBe(false);
    expect(isValidBaseUrl("ftp://example.com")).toBe(false);
    expect(isValidBaseUrl("localhost:11434/v1")).toBe(false);
});

test("an invalid base URL makes the coach unavailable instead of sending requests to it", async () => {
    // QA: "htp:/broken" was sent anyway and reported "Could not reach the server".
    openAiCompatible("htp:/broken");
    expect(readCoachStatus().unavailable).toBe("invalid-base-url");

    const setup = await readCoachSetup();
    expect(setup.provider).toBeNull();
    expect(setup.unavailable).toBe("invalid-base-url");

    await expect(testCoachConnection()).rejects.toBeInstanceOf(LlmError);
    await expect(listCoachModels()).rejects.toThrow(/http:\/\/ or https:\/\//);
    expect(allowLlmOrigin).not.toHaveBeenCalled();
    expect(tauriFetch).not.toHaveBeenCalled();
});

test("a valid base URL keeps the coach available", () => {
    openAiCompatible("http://192.0.2.2:8765/v1");
    expect(readCoachStatus().unavailable).toBeNull();
    // Empty means OpenAI itself, which needs a key: that is the missing piece, not the address.
    openAiCompatible("");
    expect(readCoachStatus().unavailable).toBe("missing-key");
});

test("the base URL of the OpenAI-compatible provider does not concern Anthropic", () => {
    openAiCompatible("htp:/broken");
    getDefaultStore().set(aiCoachProviderAtom, "anthropic");
    expect(readCoachStatus().unavailable).toBe("missing-key");
});
