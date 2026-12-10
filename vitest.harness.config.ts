import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The headless review harness (scripts/harness). Kept out of `pnpm test`: it needs a Stockfish
// binary and, with a provider configured, makes real LLM calls. No router or React plugin: the
// harness only loads the pure review core.
export default defineConfig({
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: { "@": resolve(import.meta.dirname, "./src") } },
    test: {
        environment: "node",
        include: ["scripts/harness/**/*.harness.ts"],
        testTimeout: 0,
        hookTimeout: 0,
    },
});
