import type { CoachEntry, Color, MoveClass, ReviewResult, SummaryEntry } from "@/review/types";
import { commentPlies } from "./results";

/** Grades whose plies are always on the sheet. */
const KEY_GRADES: readonly MoveClass[] = [
    "inaccuracy",
    "mistake",
    "blunder",
    "miss",
    "great",
    "brilliant",
];

export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// ---------------------------------------------------------------------------------------------
// Blind labels
// ---------------------------------------------------------------------------------------------

/** FNV-1a, 32 bits. */
export function hashSeed(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

/** mulberry32: a small deterministic generator, so that the same sheet is built every time. */
export function generator(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function letter(index: number): string {
    let text = "";
    let n = index;
    do {
        text = String.fromCharCode(65 + (n % 26)) + text;
        n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return text;
}

/**
 * The model labels in the order their cards are shown for one ply, shuffled with a seed made from
 * the game key and the ply ("summary" for the game summary). The first gets letter A, and so on.
 */
export function blindOrder(
    labels: readonly string[],
    gameKey: string,
    ply: number | "summary",
): string[] {
    const order = [...labels];
    const random = generator(hashSeed(`${gameKey}:${ply}`));
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
}

// ---------------------------------------------------------------------------------------------
// Ply selection
// ---------------------------------------------------------------------------------------------

/**
 * Every commented ply with a key grade, then evenly spaced other commented plies until the sheet
 * holds `movesPerGame` plies of this game. Sorted by ply.
 */
export function selectPlies(engine: ReviewResult, movesPerGame: number): number[] {
    const plies = commentPlies(engine);
    const isKey = (p: number) => {
        const grade = engine.moves[p]?.classification;
        return grade !== null && grade !== undefined && KEY_GRADES.includes(grade);
    };
    const keys = plies.filter(isKey);
    const others = plies.filter((p) => !isKey(p));
    const room = Math.min(others.length, Math.max(0, movesPerGame - keys.length));
    const picked: number[] = [];
    for (let i = 0; i < room; i++) {
        picked.push(others[Math.floor(((i + 0.5) * others.length) / room)]);
    }
    return [...keys, ...picked].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

export interface SheetGame {
    /** File name of the game; only in the key file, since file names often hold player names. */
    name: string;
    engine: ReviewResult;
    /** The game's ply list from the config: exactly these plies are shown, and no summary. */
    chosen?: readonly number[] | null;
}

export interface SheetInput {
    games: SheetGame[];
    languages: string[];
    /** Model labels in config order. */
    labels: string[];
    run: (label: string, language: string, game: string) => ReviewResult | null;
    movesPerGame: number;
    blind: boolean;
}

/** game file name -> ply (or "summary") -> letter -> model label. */
export type SheetKey = Record<string, Record<string, Record<string, string>>>;

export interface Sheet {
    html: string;
    key: SheetKey | null;
}

function numbered(moveNumber: number, color: Color, san: string): string {
    return `${moveNumber}${color === "white" ? "." : "..."} ${san}`;
}

function percent(value: number | null): string {
    return value === null ? "?" : `${Math.round(value)}%`;
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function gameHeader(index: number, engine: ReviewResult): string {
    const info = engine.game.info;
    const rating = (elo: number | null | undefined) => (elo ? String(elo) : "unrated");
    const moves = Math.ceil(engine.game.plies.length / 2);
    const parts = [
        `White ${rating(info.whiteElo)}, Black ${rating(info.blackElo)}`,
        `result ${info.result ?? "unknown"}`,
        plural(moves, "move"),
    ];
    return `<h2>Game ${index + 1}</h2>\n<p class="meta">${escapeHtml(parts.join(" · "))}</p>`;
}

function cardTitle(label: string, slot: string, blind: boolean): string {
    return escapeHtml(blind ? `Model ${slot}` : label);
}

function marks(unverified: string[], failed: string | null): string {
    const out: string[] = [];
    if (unverified.length > 0) {
        out.push(
            `<p class="mark warn">Names moves nothing backs: ${escapeHtml(unverified.join(", "))}</p>`,
        );
    }
    if (failed !== null) out.push(`<p class="mark fail">${escapeHtml(failed)}</p>`);
    return out.join("\n");
}

/**
 * With `blind`, only the kind of error: servers often quote the model id in their messages, which
 * would tell the reader whose card it is. The full message stays in the result files.
 */
function failureText(
    status: string,
    error: { kind: string; message: string } | null,
    blind: boolean,
): string {
    if (status !== "error") return "No comment (not written yet)";
    const kind = error?.kind ?? "unknown";
    return blind || error === null ? `Failed: ${kind}` : `Failed: ${kind}: ${error.message}`;
}

function moveCard(title: string, entry: CoachEntry | null, ran: boolean, blind: boolean): string {
    if (!ran) return `<div class="card"><h4>${title}</h4>\n${marks([], "Not run")}</div>`;
    if (entry === null || entry.status !== "done" || entry.comment === null) {
        const failed = failureText(entry?.status ?? "missing", entry?.error ?? null, blind);
        return `<div class="card"><h4>${title}</h4>\n${marks([], failed)}</div>`;
    }
    const { comment } = entry;
    const body = [
        `<p class="headline">${escapeHtml(comment.headline)}</p>`,
        `<p>${escapeHtml(comment.explanation)}</p>`,
    ];
    if (comment.alternatives.length > 0) {
        const items = comment.alternatives
            .map(
                (alt) =>
                    `<li><b>${escapeHtml(alt.move)}</b>${alt.idea ? `: ${escapeHtml(alt.idea)}` : ""}</li>`,
            )
            .join("");
        body.push(`<ul class="alts">${items}</ul>`);
    }
    if (comment.concepts.length > 0) {
        body.push(`<p class="concepts">${escapeHtml(comment.concepts.join(", "))}</p>`);
    }
    return `<div class="card"><h4>${title}</h4>\n${body.join("\n")}\n${marks(entry.unverified, null)}</div>`;
}

function summaryCard(
    title: string,
    entry: SummaryEntry | null,
    ran: boolean,
    blind: boolean,
): string {
    if (!ran) return `<div class="card"><h4>${title}</h4>\n${marks([], "Not run")}</div>`;
    if (entry === null || entry.status !== "done" || entry.summary === null) {
        const failed = failureText(entry?.status ?? "missing", entry?.error ?? null, blind);
        return `<div class="card"><h4>${title}</h4>\n${marks([], failed)}</div>`;
    }
    const items = entry.summary.takeaways.map((t) => `<li>${escapeHtml(t)}</li>`).join("");
    return `<div class="card"><h4>${title}</h4>\n<p>${escapeHtml(entry.summary.text)}</p>\n${items ? `<ul>${items}</ul>` : ""}\n${marks(entry.unverified, null)}</div>`;
}

/**
 * What one game shows, in order: its plies, then "summary" for the game summary. A game with a
 * ply list shows exactly those plies in game order and no summary, since none was asked for.
 */
function sheetSlots(game: SheetGame, movesPerGame: number): (number | "summary")[] {
    if (game.chosen !== undefined && game.chosen !== null) {
        return [...game.chosen].sort((a, b) => a - b);
    }
    return [...selectPlies(game.engine, movesPerGame), "summary"];
}

function slotOrder(input: SheetInput, gameKey: string, ply: number | "summary"): string[] {
    return input.blind ? blindOrder(input.labels, gameKey, ply) : [...input.labels];
}

function plyBlock(
    input: SheetInput,
    language: string,
    game: SheetGame,
    ply: number,
): string | null {
    const { engine } = game;
    const move = engine.game.plies[ply - 1];
    const review = engine.moves[ply];
    if (move === undefined || review === null || review === undefined) return null;
    const head = [
        `<b>${escapeHtml(numbered(move.moveNumber, move.color, move.san))}</b>`,
        escapeHtml(review.classification ?? "not graded"),
        escapeHtml(`win chance ${percent(review.winBefore)} → ${percent(review.winAfter)}`),
    ];
    if (review.best && !review.playedIsBest) {
        head.push(
            escapeHtml(`engine's best ${numbered(move.moveNumber, move.color, review.best.san)}`),
        );
    }
    const cards = slotOrder(input, engine.game.key, ply).map((label, slot) => {
        const run = input.run(label, language, game.name);
        const title = cardTitle(label, letter(slot), input.blind);
        return moveCard(title, run?.coach[ply] ?? null, run !== null, input.blind);
    });
    return `<div class="ply" data-ply="${ply}">\n<p class="move">${head.join(" · ")}</p>\n<div class="cards">\n${cards.join("\n")}\n</div>\n</div>`;
}

function summaryBlock(input: SheetInput, language: string, game: SheetGame): string {
    const cards = slotOrder(input, game.engine.game.key, "summary").map((label, slot) => {
        const run = input.run(label, language, game.name);
        return summaryCard(
            cardTitle(label, letter(slot), input.blind),
            run?.summary ?? null,
            run !== null,
            input.blind,
        );
    });
    return `<div class="ply" data-ply="summary">\n<p class="move"><b>Game summary</b></p>\n<div class="cards">\n${cards.join("\n")}\n</div>\n</div>`;
}

function gameSection(input: SheetInput, language: string, index: number, game: SheetGame): string {
    const out = [gameHeader(index, game.engine)];
    for (const slot of sheetSlots(game, input.movesPerGame)) {
        const block =
            slot === "summary"
                ? summaryBlock(input, language, game)
                : plyBlock(input, language, game, slot);
        if (block !== null) out.push(block);
    }
    return `<article class="game">\n${out.join("\n")}\n</article>`;
}

function sheetKey(input: SheetInput): SheetKey {
    const key: SheetKey = {};
    for (const game of input.games) {
        const { name, engine } = game;
        const plies: Record<string, Record<string, string>> = {};
        for (const ply of sheetSlots(game, input.movesPerGame)) {
            const letters: Record<string, string> = {};
            blindOrder(input.labels, engine.game.key, ply).forEach((label, slot) => {
                letters[letter(slot)] = label;
            });
            plies[String(ply)] = letters;
        }
        key[name] = plies;
    }
    return key;
}

const STYLE = `body{font-family:system-ui,sans-serif;max-width:1200px;margin:0 auto;padding:1rem;color:#222;background:#fafafa}
h1{font-size:1.4rem}h2{margin-top:2rem;border-bottom:1px solid #ccc}.meta{color:#555}
.ply{margin:1rem 0;padding:.5rem;background:#fff;border:1px solid #ddd;border-radius:6px}
.move{margin:.2rem 0 .5rem}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:.6rem}
.card{border:1px solid #ccc;border-radius:4px;padding:.5rem;background:#fdfdfd}.card h4{margin:0 0 .3rem;font-size:.9rem;color:#555}
.headline{font-weight:600}.concepts{color:#666;font-size:.85rem}.alts{padding-left:1.2rem}
.mark{font-size:.85rem;padding:.2rem .4rem;border-radius:3px}.warn{background:#fff3cd}.fail{background:#f8d7da}
.toggle button{margin-right:.4rem}.toggle button[aria-pressed=true]{font-weight:700}`;

const TOGGLE_SCRIPT = `document.querySelectorAll("button[data-lang]").forEach(function(b){b.addEventListener("click",function(){document.querySelectorAll("section[data-lang]").forEach(function(s){s.hidden=s.dataset.lang!==b.dataset.lang});document.querySelectorAll("button[data-lang]").forEach(function(x){x.setAttribute("aria-pressed",String(x===b))})})});`;

export function renderSheet(input: SheetInput): Sheet {
    const sections = input.languages.map((language, index) => {
        const games = input.games.map((game, g) => gameSection(input, language, g, game));
        const hidden = index === 0 ? "" : " hidden";
        return `<section data-lang="${index}"${hidden}>\n<h2 class="lang">${escapeHtml(language)}</h2>\n${games.join("\n")}\n</section>`;
    });
    const toggle =
        input.languages.length > 1
            ? `<p class="toggle">${input.languages
                  .map(
                      (language, index) =>
                          `<button type="button" data-lang="${index}" aria-pressed="${index === 0}">${escapeHtml(language)}</button>`,
                  )
                  .join("")}</p>`
            : "";
    const intro = input.blind
        ? "The models are labelled A, B, C... in an order that changes from move to move. sheet-key.json says which letter is which model."
        : "Each card names the model that wrote it.";
    const html = [
        "<!DOCTYPE html>",
        '<html lang="en">',
        "<head>",
        '<meta charset="utf-8">',
        "<title>Model comparison: comments side by side</title>",
        `<style>${STYLE}</style>`,
        "</head>",
        "<body>",
        "<h1>Comments side by side</h1>",
        `<p>${escapeHtml(intro)}</p>`,
        toggle,
        ...sections,
        input.languages.length > 1 ? `<script>${TOGGLE_SCRIPT}</script>` : "",
        "</body>",
        "</html>",
        "",
    ].join("\n");
    return { html, key: input.blind ? sheetKey(input) : null };
}
