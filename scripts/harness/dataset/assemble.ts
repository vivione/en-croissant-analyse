import { mkdirSync } from "node:fs";
import { DOSSIER_VERSION } from "@/review/dossier";
import type { CoachFailure } from "@/review/types";
import { writeFileAtomic } from "../common";
import type { ChatMessage, ChosenComment, WrittenComment } from "./comments";
import type { DatasetConfig } from "./config";
import {
    checkerCost,
    datasetPaths,
    spentSoFar,
    type Verdict,
    type WrongClaim,
    writerCost,
} from "./layout";
import type { Selection } from "./select";

// The training set, the rejects and the manifest, built from what is on disk. Running it twice
// on the same files gives the same files (apart from the manifest's date).

/** One line of train.jsonl or heldout.jsonl. */
export interface TrainingLine {
    id: string;
    game: string;
    ply: number;
    language: string;
    tier: string;
    classification: string | null;
    dossierVersion: number;
    /** The model id the server reported for the comment, else the config's writer model. */
    writer: string;
    /** The record's system and user messages, and the comment as the app keeps it. */
    messages: ChatMessage[];
}

/** One line of rejected.jsonl. */
export interface RejectedLine extends TrainingLine {
    reason: "unverified" | "flagged";
    /** The label of the checker that flagged it. */
    checker?: string;
    wrongClaims?: WrongClaim[];
}

type Counts = Record<string, number>;

export interface Breakdown {
    byLanguage: Counts;
    byTier: Counts;
    byGrade: Counts;
    /** Records written by older code keep their version: a resumed set can mix them. */
    byDossierVersion: Counts;
}

export interface CheckerFigures {
    label: string;
    model: string;
    /** Comments that reached this checker (every earlier checker passed them) and got a verdict. */
    checked: number;
    passed: number;
    flagged: number;
    /** Comments that reached this checker without a verdict from it. */
    notChecked: number;
    cost: number;
    /** Why it was stopped in this run, or null. */
    stopped: string | null;
}

export interface Manifest {
    date: string;
    config: {
        baseURL: string;
        depth: number;
        perspective: string;
        seed: string;
        movesPerGame: number;
        languages: Record<string, number>;
        heldOutShare: number;
        writer: { label: string; model: string; extraBody: Record<string, unknown> | null };
        checkers: { label: string; model: string; extraBody: Record<string, unknown> | null }[];
    };
    /** The version the code writes now; `breakdown` gives the versions the records carry. */
    dossierVersion: number;
    games: {
        total: number;
        byLanguage: Counts;
        /** Left out because an earlier game (by name) has the same moves: name -> name kept. */
        duplicates: Record<string, string>;
    };
    chosenMoves: number;
    comments: { written: number; failed: number; missing: number };
    /** Comments whose trained text says something else than the writer's raw answer. */
    tidiedByApp: { written: number; kept: number };
    rejectedUnverified: number;
    checkers: CheckerFigures[];
    /** Written comments that are in neither file: a checker has no verdict for them yet. */
    notChecked: number;
    kept: { train: number; heldOut: number };
    breakdown: { kept: Breakdown; written: Breakdown };
    cost: {
        writer: number;
        checkers: Counts;
        /** Every request of this `out` folder, labels no longer in the config included. */
        total: number;
        budget: number | null;
        stoppedByBudget: boolean;
    };
    stopped: { writer: string | null; checkers: Record<string, string> };
}

export interface Assembly {
    train: TrainingLine[];
    heldOut: TrainingLine[];
    rejected: RejectedLine[];
    manifest: Manifest;
}

export interface AssemblyStops {
    budget: boolean;
    writer: CoachFailure | null;
    checkers: Record<string, string>;
}

export interface AssembleInput {
    config: Pick<
        DatasetConfig,
        | "baseURL"
        | "depth"
        | "perspective"
        | "seed"
        | "movesPerGame"
        | "languages"
        | "heldOutShare"
        | "budget"
        | "writer"
        | "checkers"
    >;
    selection: Selection;
    comments: readonly ChosenComment[];
    /** Checker label -> record id -> its verdict. */
    verdicts: Map<string, Map<string, Verdict>>;
    costs: { writer: number; checkers: Counts; total: number };
    stops: AssemblyStops;
    now: Date;
}

function trainingLine(comment: WrittenComment, writerModel: string): TrainingLine {
    const { record } = comment;
    return {
        id: comment.id,
        game: comment.game,
        ply: comment.ply,
        language: comment.language,
        tier: record.tier,
        classification: record.classification,
        dossierVersion: record.dossierVersion,
        writer: record.model ?? writerModel,
        // The text the checkers read, not the raw answer: nothing is trained on that no check saw.
        messages: [
            record.messages[0],
            record.messages[1],
            { role: "assistant", content: comment.target },
        ],
    };
}

function emptyBreakdown(): Breakdown {
    return { byLanguage: {}, byTier: {}, byGrade: {}, byDossierVersion: {} };
}

function count(breakdown: Breakdown, line: TrainingLine): void {
    const add = (counts: Counts, key: string) => {
        counts[key] = (counts[key] ?? 0) + 1;
    };
    add(breakdown.byLanguage, line.language);
    add(breakdown.byTier, line.tier);
    add(breakdown.byGrade, line.classification ?? "none");
    add(breakdown.byDossierVersion, String(line.dossierVersion));
}

function byGameAndPly(a: TrainingLine, b: TrainingLine): number {
    if (a.game !== b.game) return a.game < b.game ? -1 : 1;
    return a.ply - b.ply;
}

/** Sorts every written comment into kept, rejected or not checked, and counts. */
export function assemble(input: AssembleInput): Assembly {
    const { config } = input;
    const train: TrainingLine[] = [];
    const heldOut: TrainingLine[] = [];
    const rejected: RejectedLine[] = [];
    const figures: CheckerFigures[] = config.checkers.map((checker) => ({
        label: checker.label,
        model: checker.model,
        checked: 0,
        passed: 0,
        flagged: 0,
        notChecked: 0,
        cost: input.costs.checkers[checker.label] ?? 0,
        stopped: input.stops.checkers[checker.label] ?? null,
    }));
    const written = { written: 0, failed: 0, missing: 0 };
    const breakdown = { kept: emptyBreakdown(), written: emptyBreakdown() };
    const tidied = { written: 0, kept: 0 };
    let rejectedUnverified = 0;
    let notChecked = 0;

    for (const comment of input.comments) {
        if (comment.state !== "written") {
            written[comment.state]++;
            continue;
        }
        written.written++;
        const line = trainingLine(comment, config.writer.model);
        count(breakdown.written, line);
        if (comment.tidied) tidied.written++;
        if (comment.unverified.length > 0) {
            rejectedUnverified++;
            rejected.push({ ...line, reason: "unverified" });
            continue;
        }
        let outcome: "kept" | "flagged" | "not checked" = "kept";
        for (const [index, checker] of config.checkers.entries()) {
            const verdict = input.verdicts.get(checker.label)?.get(comment.id);
            const figure = figures[index];
            if (verdict === undefined || verdict.answerHash !== comment.answerHash) {
                figure.notChecked++;
                outcome = "not checked";
                break;
            }
            figure.checked++;
            if (verdict.wrongClaims.length > 0) {
                figure.flagged++;
                rejected.push({
                    ...line,
                    reason: "flagged",
                    checker: checker.label,
                    wrongClaims: verdict.wrongClaims,
                });
                outcome = "flagged";
                break;
            }
            figure.passed++;
        }
        if (outcome === "not checked") notChecked++;
        if (outcome !== "kept") continue;
        count(breakdown.kept, line);
        if (comment.tidied) tidied.kept++;
        (comment.heldOut ? heldOut : train).push(line);
    }

    const byLanguage: Counts = {};
    let chosenMoves = 0;
    const choices = Object.values(input.selection.games);
    for (const choice of choices) {
        byLanguage[choice.language] = (byLanguage[choice.language] ?? 0) + 1;
        chosenMoves += choice.plies.length;
    }
    const extraBody = (body: Record<string, unknown> | undefined) => body ?? null;
    const writerStop = input.stops.writer;
    const manifest: Manifest = {
        date: input.now.toISOString(),
        config: {
            baseURL: config.baseURL,
            depth: config.depth,
            perspective: config.perspective,
            seed: config.seed,
            movesPerGame: config.movesPerGame,
            languages: config.languages,
            heldOutShare: config.heldOutShare,
            writer: {
                label: config.writer.label,
                model: config.writer.model,
                extraBody: extraBody(config.writer.extraBody),
            },
            checkers: config.checkers.map((checker) => ({
                label: checker.label,
                model: checker.model,
                extraBody: extraBody(checker.extraBody),
            })),
        },
        dossierVersion: DOSSIER_VERSION,
        games: { total: choices.length, byLanguage, duplicates: input.selection.duplicates },
        chosenMoves,
        comments: written,
        tidiedByApp: tidied,
        rejectedUnverified,
        checkers: figures,
        notChecked,
        kept: { train: train.length, heldOut: heldOut.length },
        breakdown,
        cost: {
            writer: input.costs.writer,
            checkers: input.costs.checkers,
            total: input.costs.total,
            budget: config.budget,
            stoppedByBudget: input.stops.budget,
        },
        stopped: {
            writer: writerStop === null ? null : `${writerStop.kind}: ${writerStop.message}`,
            checkers: input.stops.checkers,
        },
    };
    return {
        train: train.sort(byGameAndPly),
        heldOut: heldOut.sort(byGameAndPly),
        rejected: rejected.sort(byGameAndPly),
        manifest,
    };
}

function money(value: number): string {
    return `$${value.toFixed(4)}`;
}

function countsText(counts: Counts): string {
    const entries = Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries.length === 0 ? "none" : entries.map(([key, n]) => `${key} ${n}`).join(", ");
}

/** The dossier versions of written comments that are not the one the code writes now. */
export function olderVersions(manifest: Manifest): string[] {
    return Object.keys(manifest.breakdown.written.byDossierVersion)
        .filter((version) => version !== String(manifest.dossierVersion))
        .sort();
}

/** The manifest, readable. */
export function summaryMarkdown(manifest: Manifest): string {
    const m = manifest;
    const lines = [
        "# Training set",
        "",
        `Built ${m.date}. Writer: ${m.config.writer.label} (${m.config.writer.model}). Seed "${m.config.seed}", ${m.config.movesPerGame} moves per game, depth ${m.config.depth}, perspective ${m.config.perspective}; the code writes dossier version ${m.dossierVersion}.`,
        "",
        "## Counts",
        "",
        `- Games: ${m.games.total} (${countsText(m.games.byLanguage)})`,
        ...Object.entries(m.games.duplicates).map(
            ([name, kept]) => `- Left out: ${name}, the same moves as ${kept}`,
        ),
        `- Chosen moves: ${m.chosenMoves}`,
        `- Comments written: ${m.comments.written}; failed: ${m.comments.failed}; missing: ${m.comments.missing}`,
        `- Tidied by the app (the trained text says something else than the writer's raw answer): ${m.tidiedByApp.written} written, ${m.tidiedByApp.kept} kept`,
        `- Rejected by the app's check (a move nothing backs): ${m.rejectedUnverified}`,
    ];
    for (const checker of m.checkers) {
        lines.push(
            `- Checker ${checker.label} (${checker.model}): ${checker.checked} checked, ${checker.passed} passed, ${checker.flagged} flagged, ${checker.notChecked} not checked`,
        );
    }
    lines.push(
        `- Not checked yet (in neither file): ${m.notChecked}`,
        `- Kept: ${m.kept.train} in train.jsonl, ${m.kept.heldOut} in heldout.jsonl`,
        "",
        "## Breakdown",
        "",
        `- Kept by language: ${countsText(m.breakdown.kept.byLanguage)}`,
        `- Kept by tier: ${countsText(m.breakdown.kept.byTier)}`,
        `- Kept by grade: ${countsText(m.breakdown.kept.byGrade)}`,
        `- Written by language: ${countsText(m.breakdown.written.byLanguage)}`,
        `- Written by tier: ${countsText(m.breakdown.written.byTier)}`,
        `- Written by grade: ${countsText(m.breakdown.written.byGrade)}`,
        `- Kept by dossier version: ${countsText(m.breakdown.kept.byDossierVersion)}`,
        `- Written by dossier version: ${countsText(m.breakdown.written.byDossierVersion)}`,
        ...olderVersions(m).map(
            (version) =>
                `- Some comments were written from dossier version ${version}, not ${m.dossierVersion}: delete their run files to write them again.`,
        ),
        "",
        "## Cost",
        "",
        `- Writer: ${money(m.cost.writer)}`,
    );
    for (const checker of m.checkers)
        lines.push(`- Checker ${checker.label}: ${money(checker.cost)}`);
    lines.push(
        `- In all (this folder, earlier runs included): ${money(m.cost.total)}${m.cost.budget === null ? "" : ` of a $${m.cost.budget} budget`}`,
    );
    if (m.cost.stoppedByBudget) lines.push("- The budget stopped the run.");
    const stops: string[] = [];
    if (m.stopped.writer !== null) stops.push(`- Writer: ${m.stopped.writer}`);
    for (const [label, reason] of Object.entries(m.stopped.checkers)) {
        stops.push(`- Checker ${label}: ${reason}`);
    }
    if (stops.length > 0) lines.push("", "## Stopped by an error", "", ...stops);
    return `${lines.join("\n")}\n`;
}

function jsonLines(values: readonly unknown[]): string {
    return values.map((value) => `${JSON.stringify(value)}\n`).join("");
}

export interface AssemblyPaths {
    train: string;
    heldOut: string;
    rejected: string;
    manifest: string;
    summary: string;
}

export function writeAssembly(out: string, assembly: Assembly): AssemblyPaths {
    mkdirSync(out, { recursive: true });
    const written: AssemblyPaths = {
        train: datasetPaths.train(out),
        heldOut: datasetPaths.heldOut(out),
        rejected: datasetPaths.rejected(out),
        manifest: datasetPaths.manifest(out),
        summary: datasetPaths.summary(out),
    };
    writeFileAtomic(written.train, jsonLines(assembly.train));
    writeFileAtomic(written.heldOut, jsonLines(assembly.heldOut));
    writeFileAtomic(written.rejected, jsonLines(assembly.rejected));
    writeFileAtomic(written.manifest, `${JSON.stringify(assembly.manifest, null, 2)}\n`);
    writeFileAtomic(written.summary, summaryMarkdown(assembly.manifest));
    return written;
}

/** The costs as the manifest gives them, read from the telemetry files. */
export function readCosts(
    out: string,
    config: Pick<DatasetConfig, "writer" | "checkers">,
): AssembleInput["costs"] {
    const checkers: Counts = {};
    for (const checker of config.checkers)
        checkers[checker.label] = checkerCost(out, checker.label);
    return { writer: writerCost(out, config.writer.label), checkers, total: spentSoFar(out) };
}
