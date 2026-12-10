import { BOOK } from "./constants";

export interface BookInfo {
    /** Last book ply (0 = no book move). */
    lastBookPly: number;
    /**
     * Indexed by ply (length N + 1). For 1 <= ply <= lastBookPly: the name of the latest known
     * opening position at or before that ply, or null when no known position has been reached
     * yet (the game only becomes a named opening later). Null elsewhere.
     */
    openingAt: (string | null)[];
    /** Name at lastBookPly, null when there is no book move. */
    opening: string | null;
}

/** `names[ply - 1]` = opening name of the position after `ply` (null = unknown). `plyCount` = N. */
export function computeBook(names: (string | null)[], plyCount: number): BookInfo {
    const limit = Math.min(plyCount, BOOK.maxPly, names.length);
    let lastBookPly = 0;
    for (let ply = 1; ply <= limit; ply++) {
        if (names[ply - 1] != null) {
            lastBookPly = ply;
        } else if (ply - lastBookPly > BOOK.maxGap) {
            break;
        }
    }

    const openingAt: (string | null)[] = new Array(Math.max(0, plyCount) + 1).fill(null);
    let latest: string | null = null;
    for (let ply = 1; ply <= lastBookPly; ply++) {
        latest = names[ply - 1] ?? latest;
        openingAt[ply] = latest;
    }

    return {
        lastBookPly,
        openingAt,
        opening: lastBookPly > 0 ? (names[lastBookPly - 1] ?? null) : null,
    };
}
