// @vitest-environment node
import { expect, test } from "vitest";
import { splitLanes } from "./engineLanes";

test("games are dealt round-robin into the lanes", () => {
    expect(splitLanes([1, 2, 3, 4, 5], 2)).toEqual([
        [1, 3, 5],
        [2, 4],
    ]);
    expect(splitLanes([1, 2, 3], 1)).toEqual([[1, 2, 3]]);
});

test("there are never more lanes than games", () => {
    expect(splitLanes([1, 2], 4)).toEqual([[1], [2]]);
    expect(splitLanes([], 3)).toEqual([]);
});
