import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonLines } from "../compare/layout";
import type { RequestRecord } from "../compare/telemetry";

// Where the dataset harness keeps its files under `out`. The engine files and the writer's runs
// use the comparison's layout (`compare/layout.ts`), so that the same code reads and writes them.

export const datasetPaths = {
    selection: (out: string) => join(out, "selection.json"),
    checker: (out: string, label: string) => join(out, "checks", label),
    verdicts: (out: string, label: string) => join(out, "checks", label, "verdicts.jsonl"),
    checkRequests: (out: string, label: string) => join(out, "checks", label, "requests.jsonl"),
    train: (out: string) => join(out, "train.jsonl"),
    heldOut: (out: string) => join(out, "heldout.jsonl"),
    rejected: (out: string) => join(out, "rejected.jsonl"),
    manifest: (out: string) => join(out, "manifest.json"),
    summary: (out: string) => join(out, "summary.md"),
};

export interface WrongClaim {
    quote: string;
    why: string;
}

/** One line of a checker's `verdicts.jsonl`. */
export interface Verdict {
    /** The dataset record id, `<gameKey>:<ply>`. */
    id: string;
    game: string;
    ply: number;
    language: string;
    answerHash: string;
    wrongClaims: WrongClaim[];
    time: string;
}

/** First 16 hex characters of the SHA-256 of the trained answer: a changed comment is checked again. */
export function answerHash(answer: string): string {
    return createHash("sha256").update(answer).digest("hex").slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isVerdict(value: unknown): value is Verdict {
    return (
        isRecord(value) &&
        typeof value.id === "string" &&
        typeof value.answerHash === "string" &&
        Array.isArray(value.wrongClaims)
    );
}

/** A checker's verdicts by record id; the last line for an id wins. */
export function readVerdicts(out: string, label: string): Map<string, Verdict> {
    const verdicts = new Map<string, Verdict>();
    for (const value of readJsonLines(datasetPaths.verdicts(out, label))) {
        if (isVerdict(value)) verdicts.set(value.id, value);
    }
    return verdicts;
}

export function readRequestFile(path: string): RequestRecord[] {
    return readJsonLines(path).filter(
        (value): value is RequestRecord => isRecord(value) && typeof value.ms === "number",
    );
}

function folders(path: string): string[] {
    if (!existsSync(path)) return [];
    return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
}

function sumCost(requests: RequestRecord[]): number {
    return requests.reduce((sum, request) => sum + (request.cost ?? 0), 0);
}

/** Metered cost of one writer label (its `runs/<label>/requests.jsonl`). */
export function writerCost(out: string, label: string): number {
    return sumCost(readRequestFile(join(out, "runs", label, "requests.jsonl")));
}

/** Metered cost of one checker label. */
export function checkerCost(out: string, label: string): number {
    return sumCost(readRequestFile(datasetPaths.checkRequests(out, label)));
}

/**
 * What this `out` folder has cost: every `requests.jsonl` under `runs/*` and `checks/*`, labels
 * no longer in the config included, so that the budget caps the folder and not the current run.
 */
export function spentSoFar(out: string): number {
    let spent = 0;
    for (const label of folders(join(out, "runs"))) spent += writerCost(out, label);
    for (const label of folders(join(out, "checks"))) spent += checkerCost(out, label);
    return spent;
}
