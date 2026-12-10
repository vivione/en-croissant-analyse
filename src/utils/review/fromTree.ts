import { makeUci } from "chessops/util";
import { buildReviewGame, gameKey, positionFen } from "@/review/game";
import type { Color, GameInfo, ReviewGame } from "@/review/types";
import type { Session } from "@/utils/session";
import type { GameHeaders, TreeNode } from "@/utils/treeReducer";

/** SANs of the main line (children[0] chain), root excluded. */
export function mainlineSans(root: TreeNode): string[] {
    const sans: string[] = [];
    let node = root.children[0];
    while (node !== undefined) {
        sans.push(node.san ?? (node.move ? makeUci(node.move) : ""));
        node = node.children[0];
    }
    return sans;
}

const KEY_CACHE_SIZE = 16;
const keyCache = new Map<string, string>();

function computeKey(rootFen: string, sans: string[]): string {
    if (sans.length === 0) return "";
    try {
        return buildReviewGame(rootFen, sans).key;
    } catch {
        // Real keys are hex: this prefix can never collide with one.
        return `invalid-${gameKey(rootFen, sans)}`;
    }
}

/**
 * Key of the tree's main line; always equal to `gameFromTree(root, headers).key` for a legal,
 * non-empty main line. Cheap to call on every tree change: replaying the game happens once per
 * distinct main line. An empty main line gives "" and an illegal one a string starting with
 * "invalid-".
 */
export function treeGameKey(root: TreeNode): string {
    const sans = mainlineSans(root);
    const signature = `${root.fen}|${sans.join(" ")}`;
    const cached = keyCache.get(signature);
    if (cached !== undefined) return cached;
    const key = computeKey(root.fen, sans);
    keyCache.set(signature, key);
    while (keyCache.size > KEY_CACHE_SIZE) {
        const oldest = keyCache.keys().next().value;
        if (oldest === undefined) break;
        keyCache.delete(oldest);
    }
    return key;
}

function headerText(value: string | null | undefined): string | null {
    const trimmed = value?.trim() ?? "";
    return trimmed === "" || trimmed === "?" ? null : trimmed;
}

function headerElo(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** The game information a review records, from the tree's headers ("?" and blanks are unknown). */
export function infoFromHeaders(headers: GameHeaders): GameInfo {
    return {
        white: headerText(headers.white),
        black: headerText(headers.black),
        whiteElo: headerElo(headers.white_elo),
        blackElo: headerElo(headers.black_elo),
        result: headerText(headers.result),
        event: headerText(headers.event),
        site: headerText(headers.site),
        date: headerText(headers.date),
        timeControl: headerText(headers.time_control),
    };
}

/** The tree's main line as a review game. Throws ReviewGameError when a move is illegal. */
export function gameFromTree(root: TreeNode, headers: GameHeaders): ReviewGame {
    return buildReviewGame(root.fen, mainlineSans(root), infoFromHeaders(headers));
}

/** Main-line path for a ply: `ply` zeros. */
export function pathOfPly(ply: number): number[] {
    return new Array<number>(Math.max(0, ply)).fill(0);
}

/** Ply of a tree path when it lies on the main line (all zeros), else null. */
export function plyOfPath(path: number[]): number | null {
    return path.every((step) => step === 0) ? path.length : null;
}

const REVIEWABLE_VARIANTS = new Set([
    "",
    "standard",
    "from position",
    "chess960",
    "chess 960",
    "fischerandom",
]);

/** Standard chess and Chess960 only. */
export function isReviewableVariant(headers: GameHeaders): boolean {
    return REVIEWABLE_VARIANTS.has((headers.variant ?? "").trim().toLowerCase());
}

function sessionNames(sessions: Session[]): Set<string> {
    const names = new Set<string>();
    for (const session of sessions) {
        for (const name of [
            session.lichess?.username,
            session.lichess?.account?.username,
            session.chessCom?.username,
            session.player,
        ]) {
            const normalised = name?.trim().toLowerCase();
            if (normalised) names.add(normalised);
        }
    }
    return names;
}

/**
 * Which side the user played. (1) A session username equal to the White or Black name
 * (case-insensitive; both match -> "both"). (2) Games played in the app: an engine match is
 * "both"; when exactly one side has a rating (the app sets one only for engine players) the user
 * is the other side. (3) Otherwise "both". `headers.orientation` is not used: auto-flip
 * overwrites it on every move.
 */
export function detectPerspective(headers: GameHeaders, sessions: Session[]): Color | "both" {
    return detectPerspectiveDetail(headers, sessions).perspective;
}

/**
 * `detectPerspective`, and whether it recognised anything: false for its last fallback, when no
 * account and no game played in the app matched (then "both" is a default, not a finding).
 */
export function detectPerspectiveDetail(
    headers: GameHeaders,
    sessions: Session[],
): { perspective: Color | "both"; recognised: boolean } {
    const names = sessionNames(sessions);
    const white = headers.white?.trim().toLowerCase() ?? "";
    const black = headers.black?.trim().toLowerCase() ?? "";
    const isWhite = white !== "" && names.has(white);
    const isBlack = black !== "" && names.has(black);
    if (isWhite && isBlack) return { perspective: "both", recognised: true };
    if (isWhite) return { perspective: "white", recognised: true };
    if (isBlack) return { perspective: "black", recognised: true };

    if (headers.site?.trim().toLowerCase() === "en croissant") {
        if (headers.event?.trim().toLowerCase() === "engine match") {
            return { perspective: "both", recognised: true };
        }
        const whiteRated = headerElo(headers.white_elo) !== null;
        const blackRated = headerElo(headers.black_elo) !== null;
        if (whiteRated && !blackRated) return { perspective: "black", recognised: true };
        if (blackRated && !whiteRated) return { perspective: "white", recognised: true };
    }
    return { perspective: "both", recognised: false };
}

/**
 * How far the tree's main line is the reviewed game: the largest m (0..N) such that the main-line
 * nodes 0..m exist and node i has `fen === positionFen(game, i)` for every i <= m; -1 when even
 * the root differs.
 */
export function treeMatch(root: TreeNode, game: ReviewGame): number {
    if (root.fen !== positionFen(game, 0)) return -1;
    let matched = 0;
    let node = root.children[0];
    while (
        node !== undefined &&
        matched < game.plies.length &&
        node.fen === positionFen(game, matched + 1)
    ) {
        matched += 1;
        node = node.children[0];
    }
    return matched;
}
