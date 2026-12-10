import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
    ConfigError,
    expandGames,
    type GameFile,
    issueText,
    LANGUAGE_PATTERN,
    modelSchema,
} from "../compare/config";

const checkerSchema = modelSchema
    .extend({ maxOutputTokens: z.number().int().min(1).default(4000) })
    .strict();

/** Language name -> weight. Each name is a folder under `out`, as in the comparison. */
const languagesSchema = z
    .record(
        z
            .string()
            .regex(
                LANGUAGE_PATTERN,
                "must be a language name made of letters, spaces, parentheses or '-'",
            ),
        z.number().positive("must be a weight above 0"),
    )
    .refine((languages) => Object.keys(languages).length > 0, "must name at least one language");

const configSchema = z
    .object({
        baseURL: z.string().url(),
        apiKeyEnv: z.string().min(1).optional(),
        games: z.array(z.string().min(1)).nonempty(),
        out: z.string().min(1),
        depth: z.number().int().min(1).max(60).default(16),
        threads: z.number().int().min(1).default(1),
        hash: z.number().int().min(1).default(128),
        perspective: z.enum(["white", "black", "both"]).default("both"),
        engineProcesses: z.number().int().min(1).default(1),
        languages: languagesSchema,
        movesPerGame: z.number().int().min(1).default(8),
        seed: z.string().default("1"),
        heldOutShare: z.number().min(0).lt(1).default(0.05),
        gameRunsInFlight: z.number().int().min(1).default(2),
        requestsInFlight: z.number().int().min(1).default(4),
        maxOutputTokens: z.number().int().min(1).default(1500),
        temperature: z.number().min(0).nullable().default(null),
        budget: z.number().nonnegative().nullable().default(null),
        writer: modelSchema,
        checkers: z.array(checkerSchema).default([]),
        checksInFlight: z.number().int().min(1).default(4),
    })
    .strict()
    .superRefine((config, ctx) => {
        // Labels name folders under runs/ and checks/, and the budget meter reads both.
        const seen = new Set([config.writer.label]);
        config.checkers.forEach((checker, index) => {
            if (seen.has(checker.label)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["checkers", index, "label"],
                    message: `"${checker.label}" is used twice; labels must be unique among the writer and the checkers`,
                });
            }
            seen.add(checker.label);
        });
    });

type ParsedConfig = z.infer<typeof configSchema>;
export type CheckerConfig = z.infer<typeof checkerSchema>;

export interface DatasetConfig extends Omit<ParsedConfig, "games" | "out"> {
    games: GameFile[];
    /** Absolute. */
    out: string;
}

/** Validates a parsed config object; paths are not touched. Throws ConfigError. */
export function parseDatasetConfig(raw: unknown, source = "the config"): ParsedConfig {
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
        throw new ConfigError(
            `Invalid dataset config (${source}): ${issueText(parsed.error.issues[0])}`,
        );
    }
    return parsed.data;
}

/** Reads, validates and resolves a config file. Relative paths are against its folder. */
export function loadDatasetConfig(path: string): DatasetConfig {
    const file = resolve(path);
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ConfigError(`Cannot read the dataset config ${file}: ${reason}`);
    }
    const parsed = parseDatasetConfig(raw, file);
    const base = dirname(file);
    return { ...parsed, games: expandGames(parsed.games, base), out: resolve(base, parsed.out) };
}
