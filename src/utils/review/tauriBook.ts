import { commands } from "@/bindings";
import type { BookLookup } from "@/review/types";

/** Opening names from the app's opening book (positions compared without move counters). */
export const tauriBook: BookLookup = async (fens) => {
    const result = await commands.getBookNames(fens);
    if (result.status === "error") {
        throw new Error(`Opening book lookup failed: ${result.error}`);
    }
    return result.data;
};
