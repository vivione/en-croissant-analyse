import { createContext } from "react";

/** Tab id of the analysis tab this subtree belongs to; null elsewhere (play, puzzles, previews). */
export const ReviewTabContext = createContext<string | null>(null);
