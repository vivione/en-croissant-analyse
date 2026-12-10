import { getDefaultStore } from "jotai";
import { afterEach, expect, test, vi } from "vitest";
import { LlmError } from "@/review/coach/llm";
import {
    aiCoachEnabledAtom,
    aiCoachOpenAiBaseUrlAtom,
    aiCoachOpenAiKeyAtom,
    aiCoachOpenAiKeyOriginAtom,
    aiCoachOpenAiModelAtom,
    aiCoachProviderAtom,
} from "@/state/atoms";
import {
    heldBackKeyServers,
    isValidBaseUrl,
    KeyHeldBackError,
    keyOrigin,
    listCoachModels,
    openAiKeyToSend,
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

type Providers = typeof import("@/review/coach/providers");
const createLlmProvider = vi.fn<(config: { apiKey: string; baseURL?: string }) => object>(
    (config) => ({ config }),
);
const listModels = vi.fn<(options: { apiKey: string; baseURL: string }) => Promise<string[]>>(
    async () => ["mock-coach"],
);
const testProvider = vi.fn<() => Promise<{ model: string }>>(async () => ({ model: "mock-coach" }));
vi.mock("@/review/coach/providers", async (importOriginal) => ({
    ...(await importOriginal<Providers>()),
    testProvider: () => testProvider(),
    createLlmProvider: (config: { apiKey: string }) => createLlmProvider(config),
    listOpenAICompatibleModels: (options: { apiKey: string; baseURL: string }) =>
        listModels(options),
}));

function openAiCompatible(baseUrl: string) {
    const store = getDefaultStore();
    store.set(aiCoachEnabledAtom, true);
    store.set(aiCoachProviderAtom, "openai-compatible");
    store.set(aiCoachOpenAiModelAtom, "mock-coach");
    store.set(aiCoachOpenAiKeyAtom, "");
    store.set(aiCoachOpenAiKeyOriginAtom, "");
    store.set(aiCoachOpenAiBaseUrlAtom, baseUrl);
}

afterEach(() => {
    localStorage.clear();
    allowLlmOrigin.mockClear();
    tauriFetch.mockClear();
    createLlmProvider.mockClear();
    listModels.mockClear();
    testProvider.mockClear();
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

test("keyOrigin: scheme, host and port; the empty base URL is OpenAI itself", () => {
    expect(keyOrigin("")).toBe("https://api.openai.com");
    expect(keyOrigin(" http://192.0.2.2:8765/v1 ")).toBe("http://192.0.2.2:8765");
    expect(keyOrigin("https://Example.com:443/v1")).toBe("https://example.com");
    expect(keyOrigin("htp:/broken")).toBeNull();
});

test("openAiKeyToSend: the key only goes to the origin it was entered for", () => {
    const origin = "https://llm.example.com";
    expect(openAiKeyToSend("", origin, "https://llm.example.com/v1")).toBe("");
    expect(openAiKeyToSend(" sk-1 ", origin, "https://llm.example.com/v1")).toBe("sk-1");
    // Another path on the same server is the same server.
    expect(openAiKeyToSend("sk-1", origin, "https://llm.example.com/other/v1")).toBe("sk-1");
    expect(openAiKeyToSend("sk-1", origin, "https://other.example.com/v1")).toBe("");
    expect(openAiKeyToSend("sk-1", origin, "http://llm.example.com/v1")).toBe("");
    expect(openAiKeyToSend("sk-1", origin, "https://llm.example.com:8443/v1")).toBe("");
    expect(openAiKeyToSend("sk-1", origin, "")).toBe("");
    expect(openAiKeyToSend("sk-1", "https://api.openai.com", "")).toBe("sk-1");
    expect(openAiKeyToSend("sk-1", origin, "htp:/broken")).toBe("");
    // No origin recorded (stored before origins were): the key counts as entered for this address.
    expect(openAiKeyToSend("sk-1", "", "http://192.0.2.2:8765/v1")).toBe("sk-1");
});

test("heldBackKeyServers names the two servers only while the key is held back", () => {
    const origin = "https://llm.example.com";
    expect(heldBackKeyServers("sk-1", origin, "https://llm.example.com/v1")).toBeNull();
    expect(heldBackKeyServers("", origin, "https://other.example.com/v1")).toBeNull();
    expect(heldBackKeyServers("sk-1", "", "https://other.example.com/v1")).toBeNull();
    expect(heldBackKeyServers("sk-1", origin, "htp:/broken")).toBeNull();
    expect(heldBackKeyServers("sk-1", origin, "https://other.example.com/v1")).toEqual({
        saved: "llm.example.com",
        current: "other.example.com",
    });
    expect(heldBackKeyServers("sk-1", origin, "")).toEqual({
        saved: "llm.example.com",
        current: "api.openai.com",
    });
    // Same host, other scheme: the hosts alone would read the same.
    expect(heldBackKeyServers("sk-1", origin, "http://llm.example.com/v1")).toEqual({
        saved: "https://llm.example.com",
        current: "http://llm.example.com",
    });
});

test("OpenAI itself needs a key that would really be sent", () => {
    openAiCompatible("");
    const store = getDefaultStore();
    store.set(aiCoachOpenAiKeyAtom, "sk-1");
    store.set(aiCoachOpenAiKeyOriginAtom, "http://192.0.2.2:8765");
    expect(readCoachStatus().unavailable).toBe("missing-key");
    store.set(aiCoachOpenAiKeyOriginAtom, "https://api.openai.com");
    expect(readCoachStatus().unavailable).toBeNull();
});

test("the key is not handed to the provider once the base URL points to another origin", async () => {
    openAiCompatible("http://192.0.2.10:8765/v1");
    const store = getDefaultStore();
    store.set(aiCoachOpenAiKeyAtom, "sk-origin-test");
    store.set(aiCoachOpenAiKeyOriginAtom, "http://192.0.2.10:8765");

    expect((await readCoachSetup()).provider).not.toBeNull();
    expect(createLlmProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "sk-origin-test", baseURL: "http://192.0.2.10:8765/v1" }),
    );

    store.set(aiCoachOpenAiBaseUrlAtom, "http://192.0.2.11:8765/v1");
    expect((await readCoachSetup()).provider).not.toBeNull();
    expect(createLlmProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "", baseURL: "http://192.0.2.11:8765/v1" }),
    );
    for (const [config] of createLlmProvider.mock.calls.slice(1)) {
        expect(config.apiKey).toBe("");
    }
    // The origin stays the one the key was entered for.
    expect(store.get(aiCoachOpenAiKeyOriginAtom)).toBe("http://192.0.2.10:8765");

    await listCoachModels();
    expect(listModels).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "", baseURL: "http://192.0.2.11:8765/v1" }),
    );
    store.set(aiCoachOpenAiBaseUrlAtom, "http://192.0.2.10:8765/v1");
    await listCoachModels();
    expect(listModels).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "sk-origin-test" }),
    );
});

test("a key stored without an origin is tied to the base URL of its first use", async () => {
    openAiCompatible("http://192.0.2.20:8765/v1");
    const store = getDefaultStore();
    store.set(aiCoachOpenAiKeyAtom, "sk-legacy");

    expect(readCoachStatus().unavailable).toBeNull();
    await readCoachSetup();
    expect(createLlmProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "sk-legacy" }),
    );
    expect(store.get(aiCoachOpenAiKeyOriginAtom)).toBe("http://192.0.2.20:8765");

    store.set(aiCoachOpenAiBaseUrlAtom, "https://other.example.com/v1");
    await readCoachSetup();
    expect(createLlmProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "", baseURL: "https://other.example.com/v1" }),
    );
});

test("a key stored without an origin is tied at the first model list too", async () => {
    openAiCompatible("http://192.0.2.30:8765/v1");
    const store = getDefaultStore();
    store.set(aiCoachOpenAiKeyAtom, "sk-legacy-list");
    await listCoachModels();
    expect(listModels).toHaveBeenLastCalledWith(
        expect.objectContaining({ apiKey: "sk-legacy-list" }),
    );
    expect(store.get(aiCoachOpenAiKeyOriginAtom)).toBe("http://192.0.2.30:8765");
});

test("a refusal while the key is held back says the key was not sent, not that it was wrong", async () => {
    openAiCompatible("http://192.0.2.40:8765/v1");
    const store = getDefaultStore();
    store.set(aiCoachOpenAiKeyAtom, "sk-held-back");
    store.set(aiCoachOpenAiKeyOriginAtom, "http://192.0.2.41:8765");
    const refused = () => new LlmError("auth", "The API key was rejected.", 401);

    testProvider.mockRejectedValueOnce(refused());
    const tested = await testCoachConnection().catch((error: unknown) => error);
    expect(tested).toBeInstanceOf(KeyHeldBackError);
    expect(tested).toMatchObject({
        kind: "auth",
        saved: "192.0.2.41:8765",
        current: "192.0.2.40:8765",
    });

    listModels.mockRejectedValueOnce(refused());
    await expect(listCoachModels()).rejects.toBeInstanceOf(KeyHeldBackError);

    // Other failures, and a refusal of a key that was sent, stay as they are.
    testProvider.mockRejectedValueOnce(new LlmError("network", "Could not reach the server."));
    const network = await testCoachConnection().catch((error: unknown) => error);
    expect(network).not.toBeInstanceOf(KeyHeldBackError);
    store.set(aiCoachOpenAiKeyOriginAtom, "http://192.0.2.40:8765");
    testProvider.mockRejectedValueOnce(refused());
    const sent = await testCoachConnection().catch((error: unknown) => error);
    expect(sent).toBeInstanceOf(LlmError);
    expect(sent).not.toBeInstanceOf(KeyHeldBackError);
});
