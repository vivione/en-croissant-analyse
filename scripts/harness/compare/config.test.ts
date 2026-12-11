// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "./config";

function valid(): Record<string, unknown> {
    return {
        baseURL: "https://example.test/v1",
        games: ["games/"],
        languages: ["English"],
        out: "out",
        models: [{ label: "model-a", model: "vendor/model-a" }],
    };
}

function errorOf(raw: unknown): string {
    let caught: unknown = null;
    try {
        parseConfig(raw);
    } catch (error) {
        caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    return (caught as Error).message;
}

test("defaults are filled in", () => {
    const config = parseConfig(valid());
    expect(config.depth).toBe(16);
    expect(config.threads).toBe(1);
    expect(config.hash).toBe(128);
    expect(config.perspective).toBe("both");
    expect(config.requestsInFlight).toBe(4);
    expect(config.maxOutputTokens).toBe(1500);
    expect(config.temperature).toBe(null);
    expect(config.budget).toBe(null);
    expect(config.sheet).toEqual({ movesPerGame: 12, blind: true });
});

test("a missing field is named", () => {
    const raw = valid();
    delete raw.baseURL;
    expect(errorOf(raw)).toMatch(/baseURL/);
});

test("a bad label is named with its index", () => {
    const raw = { ...valid(), models: [{ label: "Model A", model: "x" }] };
    expect(errorOf(raw)).toMatch(/models\.0\.label/);
});

test("labels must be unique", () => {
    const raw = {
        ...valid(),
        models: [
            { label: "a", model: "x" },
            { label: "a", model: "y" },
        ],
    };
    expect(errorOf(raw)).toMatch(/models\.1\.label: "a" is used twice/);
});

test("extraBody cannot replace a field the coach sets, nor stream or ask for several answers", () => {
    for (const field of [
        "model",
        "messages",
        "response_format",
        "tools",
        "tool_choice",
        "max_tokens",
        "max_completion_tokens",
        "stream",
        "stream_options",
        "n",
    ]) {
        const raw = { ...valid(), models: [{ label: "a", model: "x", extraBody: { [field]: 1 } }] };
        expect(errorOf(raw)).toContain(`models.0.extraBody.${field}`);
    }
});

test("extraBody may carry other fields", () => {
    const raw = {
        ...valid(),
        models: [
            {
                label: "a",
                model: "x",
                extraBody: { provider: { only: ["p"] }, reasoning: { enabled: false } },
            },
        ],
    };
    const model = parseConfig(raw).models[0];
    expect("extraBody" in model ? model.extraBody : null).toEqual({
        provider: { only: ["p"] },
        reasoning: { enabled: false },
    });
});

test("a language cannot be a path: it names a folder under out", () => {
    for (const language of [
        "../../engine",
        "English/../../x",
        "requests.jsonl",
        "..",
        "a\\b",
        "",
        " ",
        "-",
    ]) {
        expect(errorOf({ ...valid(), languages: [language] })).toMatch(/languages\.0/);
    }
    const ok = ["English", "Français", "Português (Brasil)", "Serbo-Croatian", "日本語"];
    expect(parseConfig({ ...valid(), languages: ok }).languages).toEqual(ok);
});

test("an unknown field is rejected, so that a typo does not pass silently", () => {
    expect(errorOf({ ...valid(), budgett: 3 })).toMatch(/budgett/);
});

test("wrong types and ranges are named", () => {
    expect(errorOf({ ...valid(), depth: 0 })).toMatch(/^.*depth/);
    expect(errorOf({ ...valid(), temperature: "warm" })).toMatch(/temperature/);
    expect(errorOf({ ...valid(), perspective: "left" })).toMatch(/perspective/);
    expect(errorOf({ ...valid(), languages: [] })).toMatch(/languages/);
    expect(errorOf({ ...valid(), languages: ["French", "French"] })).toMatch(/languages\.1/);
    expect(errorOf({ ...valid(), sheet: { movesPerGame: 0 } })).toMatch(/sheet\.movesPerGame/);
    expect(errorOf({ ...valid(), models: [{ label: "a", model: "x", inputPrice: -1 }] })).toMatch(
        /models\.0\.inputPrice/,
    );
});

let dir: string | null = null;
afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
});

test("paths are resolved against the config's folder; folders give their .pgn files", () => {
    dir = mkdtempSync(join(tmpdir(), "compare-config-"));
    mkdirSync(join(dir, "games"));
    writeFileSync(join(dir, "games", "b.pgn"), "1. e4 *");
    writeFileSync(join(dir, "games", "a.pgn"), "1. d4 *");
    writeFileSync(join(dir, "games", "notes.txt"), "");
    writeFileSync(join(dir, "single.pgn"), "1. c4 *");
    writeFileSync(
        join(dir, "c.json"),
        JSON.stringify({ ...valid(), games: ["games", "single.pgn"] }),
    );
    const config = loadConfig(join(dir, "c.json"));
    expect(config.out).toBe(join(dir, "out"));
    expect(config.games.map((game) => game.name)).toEqual(["a", "b", "single"]);
    expect(config.games[0].path).toBe(join(dir, "games", "a.pgn"));
});

test("two games with the same name are rejected", () => {
    dir = mkdtempSync(join(tmpdir(), "compare-config-"));
    mkdirSync(join(dir, "x"));
    mkdirSync(join(dir, "y"));
    writeFileSync(join(dir, "x", "g.pgn"), "1. e4 *");
    writeFileSync(join(dir, "y", "g.pgn"), "1. e4 *");
    writeFileSync(join(dir, "c.json"), JSON.stringify({ ...valid(), games: ["x", "y"] }));
    expect(() => loadConfig(join(dir as string, "c.json"))).toThrow(/same name "g"/);
});

test("a file that is not JSON gets one clear message", () => {
    dir = mkdtempSync(join(tmpdir(), "compare-config-"));
    writeFileSync(join(dir, "c.json"), "{ nope");
    expect(() => loadConfig(join(dir as string, "c.json"))).toThrow(
        /Cannot read the comparison config/,
    );
});

test("the bundled example config is valid", () => {
    const example = join(import.meta.dirname, "..", "compare.example.json");
    const config = loadConfig(example);
    expect(config.games.map((game) => game.name)).toEqual([
        "legal-mate",
        "opera-game",
        "reti-tartakower",
    ]);
    expect(config.models.map((model) => model.label)).toEqual(["model-a", "model-b"]);
});

test("plies: each list is non-empty, of unique whole numbers from 1", () => {
    expect(errorOf({ ...valid(), plies: [] })).toMatch(/plies: Expected object, received array/);
    expect(errorOf({ ...valid(), plies: "a" })).toMatch(/plies: Expected object/);
    expect(errorOf({ ...valid(), plies: { a: [] } })).toMatch(
        /plies\.a: Array must contain at least 1/,
    );
    expect(errorOf({ ...valid(), plies: { a: [3, 5, 3] } })).toMatch(
        /plies\.a\.2: 3 is listed twice/,
    );
    expect(errorOf({ ...valid(), plies: { a: [0] } })).toMatch(
        /plies\.a\.0: .*greater than or equal to 1/,
    );
    expect(errorOf({ ...valid(), plies: { a: [-2] } })).toMatch(/plies\.a\.0/);
    expect(errorOf({ ...valid(), plies: { a: [1.5] } })).toMatch(/plies\.a\.0: Expected integer/);
    expect(errorOf({ ...valid(), plies: { a: ["4"] } })).toMatch(/plies\.a\.0: Expected number/);
    expect(errorOf({ ...valid(), plies: JSON.parse('{"__proto__": [1], "a": [2]}') })).toMatch(
        /plies: "__proto__" cannot be used as a game name/,
    );
    expect(parseConfig({ ...valid(), plies: { a: [9, 2] } }).plies).toEqual({ a: [9, 2] });
    expect(parseConfig(valid()).plies).toBe(undefined);
});

test("plies: every key names a game of the config; the lists come out sorted", () => {
    dir = mkdtempSync(join(tmpdir(), "compare-config-"));
    mkdirSync(join(dir, "games"));
    writeFileSync(join(dir, "games", "a.pgn"), "1. d4 *");
    writeFileSync(join(dir, "games", "b.pgn"), "1. e4 *");
    const write = (plies: unknown) =>
        writeFileSync(join(dir as string, "c.json"), JSON.stringify({ ...valid(), plies }));
    write({ a: [9, 2, 5] });
    const config = loadConfig(join(dir, "c.json"));
    expect(config.plies).toEqual({ a: [2, 5, 9] });
    write({ a: [1], "b.pgn": [2], zz: [3] });
    expect(() => loadConfig(join(dir as string, "c.json"))).toThrow(
        /plies: "b\.pgn", "zz" are not names of games/,
    );
    write({ c: [1] });
    expect(() => loadConfig(join(dir as string, "c.json"))).toThrow(
        /plies: "c" is not the name of a game/,
    );
    // Without the field nothing is chosen.
    writeFileSync(join(dir, "c.json"), JSON.stringify(valid()));
    expect(loadConfig(join(dir, "c.json")).plies).toEqual({});
});

test("replay: a model given by stored answers parses; with only such models no baseURL is needed", () => {
    const replay = { label: "tuned", replay: { requests: "r.jsonl", answers: "a.jsonl" } };
    const raw = valid();
    delete raw.baseURL;
    raw.models = [replay];
    const config = parseConfig(raw);
    expect(config.baseURL).toBeUndefined();
    expect(config.models).toEqual([replay]);
    // Next to a live model, baseURL is required again.
    raw.models = [replay, { label: "live", model: "vendor/m" }];
    expect(errorOf(raw)).toMatch(/^Invalid comparison config \(the config\): baseURL: Required/);
});

test("replay: model, extraBody or prices cannot go with it, and both files are named", () => {
    const replay = { requests: "r.jsonl", answers: "a.jsonl" };
    expect(errorOf({ ...valid(), models: [{ label: "t", model: "m", replay }] })).toMatch(
        /models\.0\.model: cannot be set with "replay"/,
    );
    for (const [field, value] of [
        ["extraBody", { reasoning: { enabled: false } }],
        ["inputPrice", 1],
        ["outputPrice", 1],
    ] as const) {
        expect(errorOf({ ...valid(), models: [{ label: "t", replay, [field]: value }] })).toMatch(
            new RegExp(`models\\.0\\.${field}: cannot be set with "replay"`),
        );
    }
    expect(
        errorOf({ ...valid(), models: [{ label: "t", replay: { requests: "r.jsonl" } }] }),
    ).toMatch(/models\.0\.replay\.answers: Required/);
    expect(errorOf({ ...valid(), models: [{ label: "T", replay }] })).toMatch(/models\.0\.label/);
});

test("replay: the files are resolved against the config's folder and must exist", () => {
    dir = mkdtempSync(join(tmpdir(), "compare-config-"));
    mkdirSync(join(dir, "games"));
    writeFileSync(join(dir, "games", "a.pgn"), "1. e4 *");
    writeFileSync(join(dir, "r.jsonl"), "");
    writeFileSync(join(dir, "a.jsonl"), "");
    const raw = {
        games: ["games/"],
        languages: ["English"],
        out: "out",
        models: [{ label: "tuned", replay: { requests: "r.jsonl", answers: "a.jsonl" } }],
    };
    writeFileSync(join(dir, "c.json"), JSON.stringify(raw));
    const config = loadConfig(join(dir, "c.json"));
    expect(config.models[0]).toEqual({
        label: "tuned",
        replay: { requests: join(dir, "r.jsonl"), answers: join(dir, "a.jsonl") },
    });
    rmSync(join(dir, "a.jsonl"));
    expect(() => loadConfig(join(dir as string, "c.json"))).toThrow(
        new ConfigError(`models.0.replay.answers: ${join(dir, "a.jsonl")} is not a file`),
    );
});
