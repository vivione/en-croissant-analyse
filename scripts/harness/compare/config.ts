import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { z } from "zod";

/** Fields the coach sets itself: an `extraBody` must not replace them. */
export const RESERVED_BODY_FIELDS = [
    "model",
    "messages",
    "response_format",
    "tools",
    "tool_choice",
    "max_tokens",
    "max_completion_tokens",
    // Not set by the coach, but they change what is billed or how the answer comes back: `stream`
    // turns the answer into events the coach cannot read (and hides its usage and cost), `n`
    // asks for several answers per request.
    "stream",
    "stream_options",
    "n",
] as const;

const LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** A language names a folder under `out`: letters, spaces, parentheses and hyphens only. */
const LANGUAGE_PATTERN = /^\p{L}[\p{L}\p{M} ()-]*$/u;

const modelSchema = z
    .object({
        label: z
            .string()
            .regex(LABEL_PATTERN, "must be lowercase letters, digits, '.', '_' or '-'"),
        model: z.string().min(1),
        extraBody: z
            .record(z.unknown())
            .superRefine((body, ctx) => {
                for (const field of RESERVED_BODY_FIELDS) {
                    if (field in body) {
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: [field],
                            message:
                                "cannot be set here (the coach sets it, or it changes what is billed)",
                        });
                    }
                }
            })
            .optional(),
        inputPrice: z.number().nonnegative().optional(),
        outputPrice: z.number().nonnegative().optional(),
    })
    .strict();

const configSchema = z
    .object({
        baseURL: z.string().url(),
        apiKeyEnv: z.string().min(1).optional(),
        games: z.array(z.string().min(1)).nonempty(),
        languages: z
            .array(
                z
                    .string()
                    .trim()
                    .regex(
                        LANGUAGE_PATTERN,
                        "must be a language name made of letters, spaces, parentheses or '-'",
                    ),
            )
            .nonempty(),
        depth: z.number().int().min(1).max(60).default(16),
        threads: z.number().int().min(1).default(1),
        hash: z.number().int().min(1).default(128),
        perspective: z.enum(["white", "black", "both"]).default("both"),
        out: z.string().min(1),
        requestsInFlight: z.number().int().min(1).default(4),
        maxOutputTokens: z.number().int().min(1).default(1500),
        temperature: z.number().min(0).nullable().default(null),
        budget: z.number().nonnegative().nullable().default(null),
        sheet: z
            .object({
                movesPerGame: z.number().int().min(1).default(12),
                blind: z.boolean().default(true),
            })
            .strict()
            .default({}),
        models: z.array(modelSchema).nonempty(),
    })
    .strict()
    .superRefine((config, ctx) => {
        const seen = new Set<string>();
        config.models.forEach((model, index) => {
            if (seen.has(model.label)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["models", index, "label"],
                    message: `"${model.label}" is used twice; labels must be unique`,
                });
            }
            seen.add(model.label);
        });
        const languages = new Set<string>();
        config.languages.forEach((language, index) => {
            if (languages.has(language)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["languages", index],
                    message: `"${language}" is listed twice`,
                });
            }
            languages.add(language);
        });
    });

type ParsedConfig = z.infer<typeof configSchema>;
export type ModelConfig = z.infer<typeof modelSchema>;

export interface GameFile {
    /** File name without extension; names the output files. */
    name: string;
    path: string;
}

export interface CompareConfig extends Omit<ParsedConfig, "games" | "out" | "models"> {
    models: ModelConfig[];
    games: GameFile[];
    /** Absolute. */
    out: string;
}

export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConfigError";
    }
}

function issueText(issue: z.ZodIssue): string {
    const field = issue.path.join(".");
    return field === "" ? issue.message : `${field}: ${issue.message}`;
}

/** Validates a parsed config object; paths are not touched. Throws ConfigError. */
export function parseConfig(raw: unknown, source = "the config"): ParsedConfig {
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
        throw new ConfigError(
            `Invalid comparison config (${source}): ${issueText(parsed.error.issues[0])}`,
        );
    }
    return parsed.data;
}

/** PGN files named by the config: files as given, folders expanded to their .pgn files, sorted. */
export function expandGames(entries: string[], base: string): GameFile[] {
    const files: string[] = [];
    for (const entry of entries) {
        const path = resolve(base, entry);
        if (!existsSync(path)) throw new ConfigError(`games: ${path} does not exist`);
        if (statSync(path).isDirectory()) {
            const found = readdirSync(path)
                .filter((file) => extname(file).toLowerCase() === ".pgn")
                .sort()
                .map((file) => join(path, file));
            if (found.length === 0) throw new ConfigError(`games: no .pgn file in ${path}`);
            files.push(...found);
        } else {
            files.push(path);
        }
    }
    const games: GameFile[] = [];
    const byName = new Map<string, string>();
    for (const path of files) {
        const name = basename(path, extname(path));
        const other = byName.get(name);
        if (other === path) continue;
        if (other !== undefined) {
            throw new ConfigError(`games: ${other} and ${path} have the same name "${name}"`);
        }
        byName.set(name, path);
        games.push({ name, path });
    }
    return games;
}

/** Reads, validates and resolves a config file. Relative paths are against its folder. */
export function loadConfig(path: string): CompareConfig {
    const file = resolve(path);
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new ConfigError(`Cannot read the comparison config ${file}: ${reason}`);
    }
    const parsed = parseConfig(raw, file);
    const base = dirname(file);
    return {
        ...parsed,
        models: parsed.models,
        games: expandGames(parsed.games, base),
        out: resolve(base, parsed.out),
    };
}
