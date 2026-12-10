// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { ConfigError } from "../compare/config";
import { loadDatasetConfig, parseDatasetConfig } from "./config";

function valid(): Record<string, unknown> {
    return {
        baseURL: "https://example.test/v1",
        games: ["games/"],
        out: "out",
        languages: { English: 1 },
        writer: { label: "writer", model: "vendor/big" },
    };
}

function errorOf(raw: unknown): string {
    let caught: unknown = null;
    try {
        parseDatasetConfig(raw);
    } catch (error) {
        caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    return (caught as Error).message;
}

test("defaults are filled in", () => {
    const config = parseDatasetConfig({
        ...valid(),
        checkers: [{ label: "checker", model: "vendor/judge" }],
    });
    expect(config.depth).toBe(16);
    expect(config.threads).toBe(1);
    expect(config.hash).toBe(128);
    expect(config.perspective).toBe("both");
    expect(config.engineProcesses).toBe(1);
    expect(config.movesPerGame).toBe(8);
    expect(config.seed).toBe("1");
    expect(config.heldOutShare).toBe(0.05);
    expect(config.gameRunsInFlight).toBe(2);
    expect(config.requestsInFlight).toBe(4);
    expect(config.maxOutputTokens).toBe(1500);
    expect(config.temperature).toBe(null);
    expect(config.budget).toBe(null);
    expect(config.checksInFlight).toBe(4);
    expect(config.checkers[0].maxOutputTokens).toBe(4000);
    expect(parseDatasetConfig(valid()).checkers).toEqual([]);
});

test("an unknown field is rejected, at the top and inside a model", () => {
    expect(errorOf({ ...valid(), models: [] })).toMatch(/models/);
    expect(errorOf({ ...valid(), writer: { label: "w", model: "m", price: 1 } })).toMatch(
        /writer.*price/,
    );
    expect(errorOf({ ...valid(), checkers: [{ label: "c", model: "m", temperature: 0 }] })).toMatch(
        /checkers\.0.*temperature/,
    );
});

test("a bad label is named", () => {
    expect(errorOf({ ...valid(), writer: { label: "Big Model", model: "m" } })).toMatch(
        /writer\.label/,
    );
    expect(errorOf({ ...valid(), checkers: [{ label: "../x", model: "m" }] })).toMatch(
        /checkers\.0\.label/,
    );
});

test("labels are unique across the writer and the checkers", () => {
    expect(errorOf({ ...valid(), checkers: [{ label: "writer", model: "m" }] })).toMatch(
        /checkers\.0\.label.*used twice/,
    );
    expect(
        errorOf({
            ...valid(),
            checkers: [
                { label: "a", model: "m" },
                { label: "a", model: "n" },
            ],
        }),
    ).toMatch(/checkers\.1\.label/);
});

test("a reserved extraBody field is rejected for the writer and the checkers", () => {
    expect(
        errorOf({ ...valid(), writer: { label: "w", model: "m", extraBody: { stream: true } } }),
    ).toMatch(/writer\.extraBody\.stream/);
    expect(
        errorOf({
            ...valid(),
            checkers: [{ label: "c", model: "m", extraBody: { response_format: {} } }],
        }),
    ).toMatch(/checkers\.0\.extraBody\.response_format/);
});

test("language weights must be above 0, with at least one language of a valid name", () => {
    expect(errorOf({ ...valid(), languages: { English: 0 } })).toMatch(/languages\.English/);
    expect(errorOf({ ...valid(), languages: { English: -1 } })).toMatch(/languages/);
    expect(errorOf({ ...valid(), languages: { English: "1" } })).toMatch(/languages/);
    expect(errorOf({ ...valid(), languages: {} })).toMatch(/languages.*at least one/);
    expect(errorOf({ ...valid(), languages: { "../en": 1 } })).toMatch(/languages/);
    expect(errorOf({ ...valid(), languages: ["English"] })).toMatch(/languages/);
});

test("the held-out share is at least 0 and below 1", () => {
    expect(parseDatasetConfig({ ...valid(), heldOutShare: 0 }).heldOutShare).toBe(0);
    expect(errorOf({ ...valid(), heldOutShare: 1 })).toMatch(/heldOutShare/);
    expect(errorOf({ ...valid(), heldOutShare: -0.1 })).toMatch(/heldOutShare/);
});

test("counts below 1 are rejected", () => {
    for (const field of [
        "engineProcesses",
        "movesPerGame",
        "gameRunsInFlight",
        "requestsInFlight",
        "checksInFlight",
    ]) {
        expect(errorOf({ ...valid(), [field]: 0 })).toMatch(new RegExp(field));
    }
});

test("the message says it is the dataset config", () => {
    expect(errorOf({})).toMatch(/^Invalid dataset config/);
});

let folder: string | null = null;

afterEach(() => {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
    folder = null;
});

test("paths are read from the config file's folder", () => {
    folder = mkdtempSync(join(tmpdir(), "dataset-config-"));
    mkdirSync(join(folder, "games"));
    writeFileSync(join(folder, "games", "b.pgn"), "1. e4 *\n");
    writeFileSync(join(folder, "games", "a.pgn"), "1. d4 *\n");
    const file = join(folder, "dataset.json");
    writeFileSync(file, JSON.stringify(valid()));
    const config = loadDatasetConfig(file);
    expect(config.out).toBe(join(folder, "out"));
    expect(config.games).toEqual([
        { name: "a", path: join(folder, "games", "a.pgn") },
        { name: "b", path: join(folder, "games", "b.pgn") },
    ]);
});

test("a file that is not JSON is named", () => {
    folder = mkdtempSync(join(tmpdir(), "dataset-config-"));
    const file = join(folder, "dataset.json");
    writeFileSync(file, "{ not json");
    expect(() => loadDatasetConfig(file)).toThrow(/Cannot read the dataset config/);
});

test("the bundled example config is valid", () => {
    const config = loadDatasetConfig(join(import.meta.dirname, "..", "dataset.example.json"));
    expect(config.games.map((game) => game.name)).toEqual([
        "legal-mate",
        "opera-game",
        "reti-tartakower",
    ]);
    expect(config.checkers.map((checker) => checker.maxOutputTokens)).toEqual([4000, 4000]);
});
