// @vitest-environment node
import { expect, test } from "vitest";
import type { ReviewResult } from "@/review/types";
import { comment, doneEntry, doneSummary, engineResult, failedEntry, withCoach } from "./fixtures";
import { blindOrder, escapeHtml, hashSeed, letter, renderSheet, selectPlies } from "./sheet";

const engine = engineResult([
    "book",
    "best",
    "mistake",
    "forced",
    "blunder",
    "good",
    "best",
    "great",
]);

test("escapeHtml makes markup inert", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'q'`)).toBe(
        "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;",
    );
});

test("blind order is a deterministic shuffle of the labels", () => {
    const labels = ["a", "b", "c", "d"];
    const first = blindOrder(labels, "key", 7);
    expect(blindOrder(labels, "key", 7)).toEqual(first);
    expect([...first].sort()).toEqual(labels);
    // Over many plies every label leads at least once: the order really changes.
    const leaders = new Set<string>();
    for (let ply = 1; ply <= 60; ply++) leaders.add(blindOrder(labels, "key", ply)[0]);
    expect(leaders).toEqual(new Set(labels));
    expect(hashSeed("key:1")).not.toBe(hashSeed("key:2"));
});

test("letters go A to Z, then AA", () => {
    expect([0, 1, 25, 26, 27].map(letter)).toEqual(["A", "B", "Z", "AA", "AB"]);
});

test("key plies are always selected, then evenly spaced others up to the limit", () => {
    // Key grades: mistake (3), blunder (5), great (8). Others: 1, 2, 6, 7. Forced 4 never.
    expect(selectPlies(engine, 3)).toEqual([3, 5, 8]);
    expect(selectPlies(engine, 1)).toEqual([3, 5, 8]);
    expect(selectPlies(engine, 5)).toEqual([2, 3, 5, 7, 8]);
    expect(selectPlies(engine, 50)).toEqual([1, 2, 3, 5, 6, 7, 8]);
});

const evil = `<script>alert("x")</script> & "quoted"`;

function runFor(label: string): ReviewResult {
    const plies = [1, 2, 3, 5, 6, 7, 8];
    const entries = plies.map((p) => doneEntry(p, `${label}-${p}`));
    entries[2] = { ...entries[2], comment: { ...comment(evil), headline: evil } };
    // Servers often quote the model id in their error messages.
    entries[3] = {
        ...failedEntry(5, "rate_limit"),
        error: { kind: "rate_limit", message: `No endpoints found for vendor/${label}` },
    };
    entries[5] = { ...entries[5], unverified: ["Qh7"] };
    return withCoach(engine, entries, doneSummary(`${label} summary ${evil}`));
}

const runs = new Map([
    ["alpha", runFor("alpha")],
    ["beta", runFor("beta")],
]);

function sheet(blind: boolean, languages = ["English", "French"]) {
    return renderSheet({
        games: [{ name: "game-one", engine }],
        languages,
        labels: ["alpha", "beta", "gamma"],
        run: (label) => runs.get(label) ?? null,
        movesPerGame: 5,
        blind,
    });
}

test("model and PGN text come out escaped; the only script is the language toggle", () => {
    const { html } = sheet(true);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain('"quoted"');
    expect(html).toContain(
        "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &quot;quoted&quot;",
    );
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html).not.toMatch(/(src|href)=/);
    // No player names, only ratings.
    expect(html).not.toContain("Alice");
    expect(html).toContain("White 1500, Black unrated");
});

test("one card per model for every selected ply and the summary, in every language", () => {
    const { html } = sheet(true);
    const blocks = html.split('<div class="ply"').slice(1);
    // 5 selected plies + the summary, in two languages.
    expect(blocks).toHaveLength(12);
    for (const block of blocks) expect(block.match(/<div class="card">/g)).toHaveLength(3);
    expect(html).toContain("Failed: rate_limit");
    expect(html).toContain("Names moves nothing backs: Qh7");
    // gamma never ran.
    expect(html.match(/Not run/g)).toHaveLength(12);
});

test("blind cards carry letters, and the key maps each ply's letters to the labels", () => {
    const { html, key } = sheet(true);
    expect(html).not.toContain("<h4>alpha</h4>");
    // A failed card shows the kind of error only, not a message that could name the model.
    expect(html).toContain("Failed: rate_limit</p>");
    expect(html).not.toContain("vendor/alpha");
    expect(key).not.toBe(null);
    const plies = (key as NonNullable<typeof key>)["game-one"];
    expect(Object.keys(plies)).toEqual(["2", "3", "5", "7", "8", "summary"]);
    for (const [ply, letters] of Object.entries(plies)) {
        expect(Object.keys(letters)).toEqual(["A", "B", "C"]);
        expect(Object.values(letters).sort()).toEqual(["alpha", "beta", "gamma"]);
        const order = blindOrder(
            ["alpha", "beta", "gamma"],
            engine.game.key,
            ply === "summary" ? "summary" : Number(ply),
        );
        expect(Object.values(letters)).toEqual(order);
    }
    // The card under letter A at ply 2 is that model's comment.
    const block = html.split('data-ply="2"')[1];
    const a = plies["2"].A;
    const firstCard = block.split('<div class="card">')[1];
    expect(firstCard).toContain("<h4>Model A</h4>");
    expect(firstCard).toContain(a === "gamma" ? "Not run" : `${a}-2 headline`);
});

test("with blind off the labels are shown and there is no key", () => {
    const { html, key } = sheet(false, ["English"]);
    expect(key).toBe(null);
    expect(html).toContain("<h4>alpha</h4>");
    expect(html).toContain("Failed: rate_limit: No endpoints found for vendor/alpha");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('data-lang="1"');
});

test("a game with a ply list shows exactly those plies in game order and no summary", () => {
    const other = engineResult(["book", "best", "mistake", "forced", "blunder", "good", "best"]);
    const games = [
        { name: "game-one", engine },
        { name: "game-two", engine: other, chosen: [7, 2, 6] },
    ];
    const input = {
        games,
        languages: ["English"],
        labels: ["alpha", "beta", "gamma"],
        run: (label: string) => runs.get(label) ?? null,
        movesPerGame: 5,
    };
    const { html, key } = renderSheet({ ...input, blind: true });
    const [one, two] = html.split('<article class="game">').slice(1);
    // The unlisted game is as before: its 5 selected plies, then the summary.
    const plyIds = (part: string) => [...part.matchAll(/data-ply="([^"]+)"/g)].map((m) => m[1]);
    expect(plyIds(one)).toEqual(["2", "3", "5", "7", "8", "summary"]);
    expect(plyIds(two)).toEqual(["2", "6", "7"]);
    expect(two).not.toContain("Game summary");
    // Byte for byte what the same game gives in a sheet without any ply list.
    const articles = (text: string) => text.match(/<article class="game">[\s\S]*?<\/article>/g);
    expect(articles(html)?.[0]).toBe(articles(sheet(true, ["English"]).html)?.[0]);
    const k = key as NonNullable<typeof key>;
    expect(Object.keys(k["game-one"])).toEqual(["2", "3", "5", "7", "8", "summary"]);
    expect(Object.keys(k["game-two"])).toEqual(["2", "6", "7"]);
    expect(Object.values(k["game-two"]["6"])).toEqual(
        blindOrder(["alpha", "beta", "gamma"], other.game.key, 6),
    );
    // Blind off: the same plies, the labels shown, no key.
    const open = renderSheet({ ...input, blind: false });
    expect(open.key).toBe(null);
    expect(plyIds(open.html.split('<article class="game">')[2])).toEqual(["2", "6", "7"]);
});
