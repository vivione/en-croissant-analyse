// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DOSSIER_VERSION } from "@/review/dossier";
import type { AnalysedGame } from "../compare/engineStage";
import { comment, doneEntry, engineResult, failedEntry, withCoach } from "../compare/fixtures";
import { paths } from "../compare/layout";
import {
    type AssembleInput,
    assemble,
    olderVersions,
    readCosts,
    summaryMarkdown,
    writeAssembly,
} from "./assemble";
import {
    type ChosenComment,
    canonicalAnswer,
    chosenComments,
    type WrittenComment,
} from "./comments";
import { answerHash, datasetPaths, type Verdict } from "./layout";
import type { Selection } from "./select";

function written(
    game: string,
    ply: number,
    options: {
        heldOut?: boolean;
        unverified?: string[];
        language?: string;
        tier?: string;
        tidied?: boolean;
    } = {},
): WrittenComment {
    const comment = {
        headline: `h ${game} ${ply}`,
        explanation: "e",
        alternatives: [],
        concepts: [],
    };
    const target = canonicalAnswer(comment);
    return {
        state: "written",
        id: `${game}-key:${ply}`,
        game,
        ply,
        language: options.language ?? "English",
        heldOut: options.heldOut ?? false,
        record: {
            id: `${game}-key:${ply}`,
            tier: options.tier ?? "brief",
            classification: ply % 2 === 0 ? "mistake" : "best",
            model: ply === 3 ? null : "server/writer-1",
            dossierVersion: 2,
            unverified: options.unverified ?? [],
            messages: [
                { role: "system", content: "SYSTEM" },
                { role: "user", content: `REQUEST ${game} ${ply}` },
                { role: "assistant", content: `raw answer ${game} ${ply}` },
            ],
        },
        comment,
        target,
        tidied: options.tidied ?? false,
        unverified: options.unverified ?? [],
        answerHash: answerHash(target),
    };
}

/** The messages of a training line: the record's first two, and the canonical comment. */
function trained(comment: WrittenComment) {
    return [
        comment.record.messages[0],
        comment.record.messages[1],
        { role: "assistant", content: comment.target },
    ];
}

function verdict(comment: WrittenComment, claims: number, hash = comment.answerHash): Verdict {
    return {
        id: comment.id,
        game: comment.game,
        ply: comment.ply,
        language: comment.language,
        answerHash: hash,
        wrongClaims: Array.from({ length: claims }, (_, i) => ({ quote: `q${i}`, why: `w${i}` })),
        time: "2026-01-01T00:00:00Z",
    };
}

const CONFIG: AssembleInput["config"] = {
    baseURL: "https://example.test/v1",
    depth: 16,
    perspective: "both",
    seed: "1",
    movesPerGame: 8,
    languages: { English: 1, French: 1 },
    heldOutShare: 0.5,
    budget: 5,
    writer: {
        label: "writer",
        model: "vendor/writer",
        extraBody: { reasoning: { enabled: false } },
    },
    checkers: [
        { label: "cheap", model: "vendor/cheap", maxOutputTokens: 4000 },
        { label: "strong", model: "vendor/strong", maxOutputTokens: 4000 },
    ],
};

const SELECTION: Selection = {
    seed: "1",
    movesPerGame: 8,
    games: {
        a: { language: "English", plies: [1, 2, 3, 4, 5, 6, 7], heldOut: false },
        b: { language: "French", plies: [1, 2], heldOut: true },
    },
    duplicates: {},
};

/**
 * Game "a": 1 kept, 2 flagged by cheap, 3 kept (no server model), 4 unverified, 5 flagged by
 * strong, 6 not checked by strong, 7 failed; the app tidied the answers of 1 and 2. Game "b": 2
 * kept (held out), 1 missing; given out of order to see the sort.
 */
function scenario(): AssembleInput {
    const a = [1, 2, 3, 4, 5, 6].map((ply) =>
        written("a", ply, { unverified: ply === 4 ? ["Qh7"] : [], tidied: ply <= 2 }),
    );
    const b2 = written("b", 2, { heldOut: true, language: "French", tier: "deep" });
    const comments: ChosenComment[] = [
        b2,
        { state: "missing", id: "b-key:1", game: "b", ply: 1, language: "French", heldOut: true },
        ...[...a].reverse(),
        { state: "failed", id: "a-key:7", game: "a", ply: 7, language: "English", heldOut: false },
    ];
    const byPly = (ply: number) => a[ply - 1];
    const cheap = new Map<string, Verdict>();
    const strong = new Map<string, Verdict>();
    for (const ply of [1, 3, 5, 6]) cheap.set(byPly(ply).id, verdict(byPly(ply), 0));
    cheap.set(byPly(2).id, verdict(byPly(2), 2));
    cheap.set(b2.id, verdict(b2, 0));
    for (const ply of [1, 3]) strong.set(byPly(ply).id, verdict(byPly(ply), 0));
    strong.set(byPly(5).id, verdict(byPly(5), 1));
    // A verdict on an earlier answer of ply 6 does not count.
    strong.set(byPly(6).id, verdict(byPly(6), 0, "ffffffffffffffff"));
    strong.set(b2.id, verdict(b2, 0));
    return {
        config: CONFIG,
        selection: SELECTION,
        comments,
        verdicts: new Map([
            ["cheap", cheap],
            ["strong", strong],
        ]),
        costs: { writer: 1.5, checkers: { cheap: 0.25, strong: 0.75 }, total: 2.75 },
        stops: { budget: true, writer: null, checkers: { strong: "HTTP 402: no credit" } },
        now: new Date("2026-02-03T04:05:06Z"),
    };
}

test("kept comments go to train or held-out, sorted, with the training fields", () => {
    const { train, heldOut } = assemble(scenario());
    expect(train.map((line) => line.id)).toEqual(["a-key:1", "a-key:3"]);
    expect(heldOut.map((line) => line.id)).toEqual(["b-key:2"]);
    expect(train[0]).toEqual({
        id: "a-key:1",
        game: "a",
        ply: 1,
        language: "English",
        tier: "brief",
        classification: "best",
        dossierVersion: 2,
        writer: "server/writer-1",
        messages: trained(written("a", 1)),
    });
    // No model reported by the server: the config's writer model.
    expect(train[1].writer).toBe("vendor/writer");
});

test("rejected comments carry their reason, and the checker and its claims when flagged", () => {
    const { rejected } = assemble(scenario());
    expect(rejected.map((line) => [line.id, line.reason, line.checker ?? null])).toEqual([
        ["a-key:2", "flagged", "cheap"],
        ["a-key:4", "unverified", null],
        ["a-key:5", "flagged", "strong"],
    ]);
    expect(rejected[0].wrongClaims).toHaveLength(2);
    expect(rejected[0].messages).toEqual(trained(written("a", 2)));
    expect(rejected[1].wrongClaims).toBe(undefined);
});

test("the manifest counts every comment once", () => {
    const { manifest } = assemble(scenario());
    expect(manifest.date).toBe("2026-02-03T04:05:06.000Z");
    expect(manifest.dossierVersion).toBe(DOSSIER_VERSION);
    expect(manifest.games).toEqual({
        total: 2,
        byLanguage: { English: 1, French: 1 },
        duplicates: {},
    });
    expect(manifest.chosenMoves).toBe(9);
    expect(manifest.comments).toEqual({ written: 7, failed: 1, missing: 1 });
    expect(manifest.tidiedByApp).toEqual({ written: 2, kept: 1 });
    expect(manifest.rejectedUnverified).toBe(1);
    expect(manifest.checkers).toEqual([
        {
            label: "cheap",
            model: "vendor/cheap",
            checked: 6,
            passed: 5,
            flagged: 1,
            notChecked: 0,
            cost: 0.25,
            stopped: null,
        },
        {
            label: "strong",
            model: "vendor/strong",
            checked: 4,
            passed: 3,
            flagged: 1,
            notChecked: 1,
            cost: 0.75,
            stopped: "HTTP 402: no credit",
        },
    ]);
    expect(manifest.notChecked).toBe(1);
    expect(manifest.kept).toEqual({ train: 2, heldOut: 1 });
    expect(manifest.breakdown.kept).toEqual({
        byLanguage: { English: 2, French: 1 },
        byTier: { brief: 2, deep: 1 },
        byGrade: { best: 2, mistake: 1 },
        byDossierVersion: { "2": 3 },
    });
    expect(manifest.breakdown.written.byLanguage).toEqual({ English: 6, French: 1 });
    expect(manifest.breakdown.written.byGrade).toEqual({ best: 3, mistake: 4 });
    expect(manifest.cost).toEqual({
        writer: 1.5,
        checkers: { cheap: 0.25, strong: 0.75 },
        total: 2.75,
        budget: 5,
        stoppedByBudget: true,
    });
    expect(manifest.stopped).toEqual({ writer: null, checkers: { strong: "HTTP 402: no credit" } });
    expect(manifest.config.writer).toEqual({
        label: "writer",
        model: "vendor/writer",
        extraBody: { reasoning: { enabled: false } },
    });
    const markdown = summaryMarkdown(manifest);
    expect(markdown).toContain("Kept: 2 in train.jsonl, 1 in heldout.jsonl");
    expect(markdown).toContain("The budget stopped the run.");
    expect(markdown).toContain("Tidied by the app");
    expect(markdown).toContain("2 written, 1 kept");
    expect(markdown).toContain("Checker strong: HTTP 402: no credit");
});

test("the manifest gives the dossier versions the records carry, not only the code's", () => {
    const input = scenario();
    for (const comment of input.comments) {
        if (comment.state === "written") comment.record.dossierVersion = DOSSIER_VERSION;
    }
    const older = input.comments.find((comment) => comment.id === "a-key:1");
    if (older?.state === "written") older.record.dossierVersion = DOSSIER_VERSION - 1;
    const { manifest } = assemble(input);
    expect(manifest.breakdown.kept.byDossierVersion).toEqual({
        [String(DOSSIER_VERSION)]: 2,
        [String(DOSSIER_VERSION - 1)]: 1,
    });
    expect(olderVersions(manifest)).toEqual([String(DOSSIER_VERSION - 1)]);
    expect(summaryMarkdown(manifest)).toContain(
        `Some comments were written from dossier version ${DOSSIER_VERSION - 1}, not ${DOSSIER_VERSION}`,
    );
    if (older?.state === "written") older.record.dossierVersion = DOSSIER_VERSION;
    expect(olderVersions(assemble(input).manifest)).toEqual([]);
});

test("games left out as copies of another are listed", () => {
    const input = scenario();
    input.selection = { ...SELECTION, duplicates: { "a-copy": "a" } };
    const { manifest } = assemble(input);
    expect(manifest.games.duplicates).toEqual({ "a-copy": "a" });
    expect(manifest.games.total).toBe(2);
    expect(summaryMarkdown(manifest)).toContain("Left out: a-copy, the same moves as a");
});

test("a writer stopped by an error is reported", () => {
    const input = scenario();
    input.stops.writer = { kind: "auth", message: "Incorrect API key provided." };
    expect(assemble(input).manifest.stopped.writer).toBe("auth: Incorrect API key provided.");
});

test("without checkers every written comment that names only real moves is kept", () => {
    const input = { ...scenario(), config: { ...CONFIG, checkers: [] } };
    const { train, heldOut, rejected, manifest } = assemble(input);
    expect(train).toHaveLength(5);
    expect(heldOut).toHaveLength(1);
    expect(rejected.map((line) => line.reason)).toEqual(["unverified"]);
    expect(manifest.notChecked).toBe(0);
});

let out = "";

beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "dataset-assemble-"));
});

afterEach(() => {
    rmSync(out, { recursive: true, force: true });
});

function writeFile(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
}

function writerFiles(engine: AnalysedGame["engine"], answers: Record<number, string>) {
    const record = (ply: number) => ({
        id: `${engine.game.key}:${ply}`,
        tier: "brief",
        classification: "best",
        model: "m",
        dossierVersion: 2,
        unverified: [],
        messages: [
            { role: "system", content: "S" },
            { role: "user", content: `U${ply}` },
            { role: "assistant", content: answers[ply] },
        ],
    });
    writeFile(
        paths.dataset(out, "writer", "English"),
        `${Object.keys(answers)
            .map((ply) => JSON.stringify(record(Number(ply))))
            .join("\n")}\n`,
    );
}

const OPERA: Selection = {
    seed: "1",
    movesPerGame: 4,
    games: { opera: { language: "English", plies: [2, 3, 5, 6], heldOut: false } },
    duplicates: {},
};

test("comments are read from the writer's files: written, failed and missing", () => {
    const engine = engineResult(["book", "best", "mistake", "good", "blunder", "best"]);
    const games: AnalysedGame[] = [{ name: "opera", game: engine.game, engine }];
    const run = withCoach(
        engine,
        [
            doneEntry(2, "two"),
            doneEntry(3, "three", { unverified: ["Qh7"] }),
            failedEntry(5, "rate_limit"),
            doneEntry(6, "six"),
        ],
        null,
    );
    writeFile(paths.run(out, "writer", "English", "opera"), JSON.stringify(run));
    // Ply 6 is done in the run file but its record is missing: it counts as missing.
    writerFiles(engine, { 2: canonicalAnswer(comment("two")), 3: "A3" });
    const comments = chosenComments(out, "writer", games, OPERA);
    expect(comments.map((c) => [c.ply, c.state])).toEqual([
        [2, "written"],
        [3, "written"],
        [5, "failed"],
        [6, "missing"],
    ]);
    const two = comments[0] as WrittenComment;
    expect(two.comment.headline).toBe("two headline");
    expect(two.target).toBe(canonicalAnswer(comment("two")));
    expect(two.answerHash).toBe(answerHash(two.target));
    expect(two.tidied).toBe(false);
    expect(two.unverified).toEqual([]);
    const three = comments[1] as WrittenComment;
    expect(three.unverified).toEqual(["Qh7"]);
    // "A3" is not the JSON of the comment kept.
    expect(three.tidied).toBe(true);
    // Another language for the game (a new seed): nothing of the English files counts.
    const french: Selection = {
        ...OPERA,
        games: { opera: { ...OPERA.games.opera, language: "French" } },
    };
    expect(chosenComments(out, "writer", games, french).map((c) => c.state)).toEqual([
        "missing",
        "missing",
        "missing",
        "missing",
    ]);
});

test("an alternative the app removed is not trained on, and the comment is kept", () => {
    const engine = engineResult(["book", "best", "mistake"]);
    const games: AnalysedGame[] = [{ name: "opera", game: engine.game, engine }];
    const selection: Selection = {
        ...OPERA,
        games: { opera: { language: "English", plies: [2], heldOut: false } },
    };
    writeFile(
        paths.run(out, "writer", "English", "opera"),
        JSON.stringify(withCoach(engine, [doneEntry(2, "two")], null)),
    );
    // The brief answer also offered Qxd1, which the app's check removed.
    const kept = comment("two");
    writerFiles(engine, {
        2: JSON.stringify({
            ...kept,
            alternatives: [...kept.alternatives, { move: "Qxd1", idea: "wins the queen" }],
        }),
    });
    const comments = chosenComments(out, "writer", games, selection);
    const two = comments[0] as WrittenComment;
    expect(two.unverified).toEqual([]);
    expect(two.tidied).toBe(true);
    const input = { ...scenario(), config: { ...CONFIG, checkers: [] }, selection, comments };
    const { train, rejected, manifest } = assemble(input);
    expect(rejected).toEqual([]);
    expect(train).toHaveLength(1);
    const assistant = train[0].messages[2];
    expect(assistant).toEqual({ role: "assistant", content: canonicalAnswer(kept) });
    expect(assistant.content).not.toContain("Qxd1");
    expect(train[0].messages.slice(0, 2)).toEqual([
        { role: "system", content: "S" },
        { role: "user", content: "U2" },
    ]);
    expect(manifest.tidiedByApp).toEqual({ written: 1, kept: 1 });
});

test("the hash follows the trained text, not the raw answer", () => {
    const engine = engineResult(["book", "best", "mistake"]);
    const games: AnalysedGame[] = [{ name: "opera", game: engine.game, engine }];
    const selection: Selection = {
        ...OPERA,
        games: { opera: { language: "English", plies: [2], heldOut: false } },
    };
    const runPath = paths.run(out, "writer", "English", "opera");
    writeFile(runPath, JSON.stringify(withCoach(engine, [doneEntry(2, "two")], null)));
    const hashOf = (raw: string) => {
        writerFiles(engine, { 2: raw });
        return (chosenComments(out, "writer", games, selection)[0] as WrittenComment).answerHash;
    };
    // Two raw answers that clean to the same comment: the verdict on one holds for the other.
    const first = hashOf(canonicalAnswer(comment("two")));
    const fenced = hashOf(
        `Here it is:\n\`\`\`json\n${JSON.stringify(comment("two"), null, 2)}\n\`\`\``,
    );
    expect(fenced).toBe(first);
    const comments = chosenComments(out, "writer", games, selection);
    const passed = new Map([
        ["cheap", new Map([[comments[0].id, verdict(comments[0] as WrittenComment, 0, first)]])],
    ]);
    const input: AssembleInput = {
        ...scenario(),
        config: { ...CONFIG, checkers: [CONFIG.checkers[0]] },
        selection,
        comments,
        verdicts: passed,
    };
    expect(assemble(input).train).toHaveLength(1);
    // The comment kept changed (written again): its hash changes, the old verdict no longer counts.
    writeFile(runPath, JSON.stringify(withCoach(engine, [doneEntry(2, "other")], null)));
    const again = chosenComments(out, "writer", games, selection);
    expect((again[0] as WrittenComment).answerHash).not.toBe(first);
    const reassembled = assemble({ ...input, comments: again });
    expect(reassembled.train).toEqual([]);
    expect(reassembled.manifest.notChecked).toBe(1);
});

test("the files are written; the manifest holds no key and no player name", () => {
    const engine = engineResult(["book", "best", "mistake"]);
    expect(engine.game.info.white).toBe("Alice Player");
    const written = writeAssembly(out, assemble(scenario()));
    const train = readFileSync(written.train, "utf8").trim().split("\n");
    expect(train.map((line) => JSON.parse(line).id)).toEqual(["a-key:1", "a-key:3"]);
    expect(readFileSync(written.heldOut, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readFileSync(written.rejected, "utf8").trim().split("\n")).toHaveLength(3);
    const manifest = readFileSync(written.manifest, "utf8");
    expect(JSON.parse(manifest).kept).toEqual({ train: 2, heldOut: 1 });
    for (const text of [manifest, readFileSync(written.summary, "utf8")]) {
        expect(text).not.toContain("Alice");
        expect(text).not.toContain("Bob");
        expect(text).not.toMatch(/apiKey|authorization|Bearer/i);
    }
    expect(written.manifest).toBe(datasetPaths.manifest(out));
});

test("costs are read per stage from the telemetry, removed labels in the total", () => {
    const line = (cost: number | null) =>
        `${JSON.stringify({ ms: 1, language: "English", game: "g", cost })}\n`;
    writeFile(join(out, "runs", "writer", "requests.jsonl"), line(1) + line(0.5) + line(null));
    writeFile(datasetPaths.checkRequests(out, "cheap"), line(0.25));
    writeFile(datasetPaths.checkRequests(out, "old-checker"), line(2));
    writeFile(join(out, "runs", "old-writer", "requests.jsonl"), line(3));
    expect(readCosts(out, CONFIG)).toEqual({
        writer: 1.5,
        checkers: { cheap: 0.25, strong: 0 },
        total: 6.75,
    });
});
