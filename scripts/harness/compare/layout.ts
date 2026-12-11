import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenAICapabilities } from "@/review/coach/providers";
import type { ReviewResult } from "@/review/types";
import { matchesEngine } from "./results";
import type { RequestRecord } from "./telemetry";

// Where a comparison keeps its files under `out`, and how they are read back.

export const paths = {
    engine: (out: string, game: string) => join(out, "engine", `${game}.json`),
    model: (out: string, label: string) => join(out, "runs", label),
    run: (out: string, label: string, language: string, game: string) =>
        join(out, "runs", label, language, `${game}.json`),
    dataset: (out: string, label: string, language: string) =>
        join(out, "runs", label, language, "dataset.jsonl"),
    requests: (out: string, label: string) => join(out, "runs", label, "requests.jsonl"),
    capabilities: (out: string, label: string) => join(out, "runs", label, "capabilities.json"),
    summaryJson: (out: string) => join(out, "summary.json"),
    summaryMd: (out: string) => join(out, "summary.md"),
    sheet: (out: string) => join(out, "sheet.html"),
    sheetKey: (out: string) => join(out, "sheet-key.json"),
};

/** What an engine file holds: the review without coach, and the depth it was made at. */
export interface EngineFile {
    gameKey: string;
    depth: number;
    result: ReviewResult;
}

function readJson(path: string): unknown {
    if (!existsSync(path)) return null;
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        console.warn(`ignoring ${path}: it is not valid JSON`);
        return null;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function looksLikeResult(value: unknown, gameKey: string): value is ReviewResult {
    if (!isRecord(value) || !isRecord(value.game)) return false;
    return (
        value.game.key === gameKey &&
        Array.isArray(value.moves) &&
        Array.isArray(value.coach) &&
        Array.isArray(value.positions)
    );
}

/** The stored engine result for this game and depth, or null. */
export function readEngineFile(path: string, gameKey: string, depth: number): ReviewResult | null {
    const value = readJson(path);
    if (!isRecord(value) || value.gameKey !== gameKey || value.depth !== depth) return null;
    return looksLikeResult(value.result, gameKey) && value.result.phase === "done"
        ? value.result
        : null;
}

export type RunFile =
    | { state: "none" }
    /** Coached on another engine analysis (another depth or perspective): not to be used. */
    | { state: "stale" }
    | { state: "ok"; result: ReviewResult };

/** A game run's result file, checked against the engine analysis the comparison uses now. */
export function readRunFile(path: string, engine: ReviewResult): RunFile {
    const value = readJson(path);
    if (!looksLikeResult(value, engine.game.key)) return { state: "none" };
    return matchesEngine(value, engine) ? { state: "ok", result: value } : { state: "stale" };
}

/**
 * The lines of a JSONL file that parse; a torn last line (a crash mid-write) is skipped. A byte
 * order mark at the start (some Windows editors write one) is not part of the first line.
 */
export function readJsonLines(path: string): unknown[] {
    if (!existsSync(path)) return [];
    const values: unknown[] = [];
    for (const line of readFileSync(path, "utf8")
        .replace(/^\uFEFF/, "")
        .split("\n")) {
        if (line.trim() === "") continue;
        try {
            values.push(JSON.parse(line));
        } catch {
            // Skipped on purpose.
        }
    }
    return values;
}

/** Labels with a folder under `<out>/runs`, also those of models no longer in the config. */
export function runLabels(out: string): string[] {
    const runs = join(out, "runs");
    if (!existsSync(runs)) return [];
    return readdirSync(runs, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
}

export function readRequests(out: string, label: string): RequestRecord[] {
    return readJsonLines(paths.requests(out, label)).filter(
        (value): value is RequestRecord =>
            isRecord(value) && typeof value.language === "string" && typeof value.ms === "number",
    );
}

export function readCapabilities(out: string, label: string): OpenAICapabilities | null {
    const value = readJson(paths.capabilities(out, label));
    return isRecord(value) && typeof value.format === "string"
        ? (value as unknown as OpenAICapabilities)
        : null;
}
