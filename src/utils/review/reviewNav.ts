import type { Color, MoveClass, MoveReview, ReviewGame, ReviewLine } from "@/review/types";

/**
 * The next ply after `fromPly` whose move was played by `color` and graded `grade`, wrapping
 * around to the start of the game (`fromPly` itself comes last). Null when there is none.
 */
export function nextPlyWithGrade(
    moves: (MoveReview | null)[],
    game: ReviewGame,
    fromPly: number,
    grade: MoveClass,
    color: Color,
): number | null {
    const n = game.plies.length;
    if (n === 0) return null;
    const start = Number.isInteger(fromPly) ? Math.min(Math.max(fromPly, 0), n) : 0;
    for (let step = 1; step <= n; step++) {
        const ply = ((start + step - 1) % n) + 1;
        if (game.plies[ply - 1].color === color && moves[ply]?.classification === grade) {
            return ply;
        }
    }
    return null;
}

function bareSan(san: string): string {
    return san.replace(/[+#]/g, "");
}

/**
 * Whether clicking move `k` of `line`, which starts at position `i` of the reviewed game, may add
 * it to the tree. `mainline` is the SANs of the tree's main line (root excluded). Blocked when the
 * tree no longer is the reviewed game up to position `i`, and when the moves the click would play
 * follow the tree's main line to its last node and go on: `makeMoves` appends after the last
 * main-line node as main line, which would lengthen the game itself (and autosave would write the
 * extra moves into the user's file). The tree's end, not the reviewed game's, decides: the user
 * may have cut the game after the review.
 */
export function lineClick(
    mainline: readonly string[],
    treeMatch: number,
    i: number,
    line: ReviewLine,
    k: number,
): "play" | "blocked" {
    const n = mainline.length;
    if (!Number.isInteger(i) || i < 0 || i > n || i > treeMatch) return "blocked";
    if (!Number.isInteger(k) || k < 0 || k >= line.san.length) return "blocked";
    let m = 0;
    while (m < line.san.length && i + m < n && bareSan(line.san[m]) === bareSan(mainline[i + m])) {
        m++;
    }
    return i + m === n && k >= m ? "blocked" : "play";
}
