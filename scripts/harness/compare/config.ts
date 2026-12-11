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

export const LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** A language names a folder under `out`: letters, spaces, parentheses and hyphens only. */
export const LANGUAGE_PATTERN = /^\p{L}[\p{L}\p{M} ()-]*$/u;

const labelSchema = z
    .string()
    .regex(LABEL_PATTERN, "must be lowercase letters, digits, '.', '_' or '-'");

export const modelSchema = z
    .object({
        label: labelSchema,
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

/** A model given by its stored answers instead of an endpoint (see `./replay`). */
const replayModelSchema = z
    .object({
        label: labelSchema,
        replay: z
            .object({
                /** JSONL: `id` and `messages`, whose user message is the request text. */
                requests: z.string().min(1),
                /** JSONL: `id` and `answer`, the model's raw text (as training/generate.py writes it). */
                answers: z.string().min(1),
            })
            .strict(),
    })
    .strict();

/** Fields of a live model that mean nothing for stored answers: no request is sent. */
const LIVE_ONLY_FIELDS = ["model", "extraBody", "inputPrice", "outputPrice"] as const;

/**
 * A model of the comparison: asked through `baseURL` (`model`), or read from files (`replay`).
 * The entry is checked against the one schema it means, so that an error names its own field.
 */
const compareModelSchema = z.unknown().transform((raw, ctx): CompareModel => {
    const isReplay = typeof raw === "object" && raw !== null && Object.hasOwn(raw, "replay");
    if (isReplay) {
        const field = LIVE_ONLY_FIELDS.find((name) => Object.hasOwn(raw, name));
        if (field !== undefined) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [field],
                message:
                    field === "model"
                        ? 'cannot be set with "replay": a model is asked through baseURL ("model") or read from files ("replay"), not both'
                        : 'cannot be set with "replay": its answers are read from files, so no request is sent or billed',
            });
            return z.NEVER;
        }
    }
    const parsed = (isReplay ? replayModelSchema : modelSchema).safeParse(raw);
    if (!parsed.success) {
        for (const issue of parsed.error.issues) ctx.addIssue(issue);
        return z.NEVER;
    }
    return parsed.data;
});

/** Ply numbers chosen in one game: 1 is White's first move, 2 Black's reply, and so on. */
const pliesSchema = z
    .array(z.number().int().min(1))
    .nonempty()
    .superRefine((plies, ctx) => {
        const seen = new Set<number>();
        plies.forEach((ply, index) => {
            if (seen.has(ply)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [index],
                    message: `${ply} is listed twice`,
                });
            }
            seen.add(ply);
        });
    });

const configSchema = z
    .object({
        /** Required when at least one model is asked through it (not only replays). */
        baseURL: z.string().url().optional(),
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
        models: z.array(compareModelSchema).nonempty(),
        /** Game name -> the only plies commented in that game. Unlisted games are commented in full. */
        plies: z
            .unknown()
            .superRefine((raw, ctx) => {
                // z.record builds a plain object, where a "__proto__" key sets the prototype
                // instead of becoming a key, so it would vanish before the game names are checked.
                if (typeof raw === "object" && raw !== null && Object.hasOwn(raw, "__proto__")) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: '"__proto__" cannot be used as a game name here',
                    });
                }
            })
            .pipe(z.record(pliesSchema))
            .optional(),
    })
    .strict()
    .superRefine((config, ctx) => {
        if (config.baseURL === undefined && config.models.some((model) => !isReplay(model))) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["baseURL"],
                message:
                    'Required: a model with "model" is asked through it (only a config whose models are all "replay" needs none)',
            });
        }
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
/** A model asked through the endpoint. */
export type ModelConfig = z.infer<typeof modelSchema>;
/** A model whose answers are read from files; the paths are absolute once loaded. */
export type ReplayModelConfig = z.infer<typeof replayModelSchema>;
export type CompareModel = ModelConfig | ReplayModelConfig;

export function isReplay(model: CompareModel): model is ReplayModelConfig {
    return "replay" in model;
}

export interface GameFile {
    /** File name without extension; names the output files. */
    name: string;
    path: string;
}

export interface CompareConfig extends Omit<ParsedConfig, "games" | "out" | "models" | "plies"> {
    models: CompareModel[];
    games: GameFile[];
    /** Absolute. */
    out: string;
    /**
     * Game name -> the only plies to comment in that game, sorted. A game that is not a key is
     * commented in full; with no `plies` field in the file this is empty.
     */
    plies: Record<string, number[]>;
}

export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConfigError";
    }
}

export function issueText(issue: z.ZodIssue): string {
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

/** The game's ply list from the config, or null when the game is commented in full. */
export function chosenPlies(config: CompareConfig, game: string): number[] | null {
    // Own keys only: a game named like an Object method ("constructor") has no list by accident.
    return Object.hasOwn(config.plies, game) ? config.plies[game] : null;
}

/** Checks that every key of `plies` names one of the games, and sorts each list by ply. */
export function resolvePlies(
    plies: Record<string, number[]> | undefined,
    games: GameFile[],
    source = "the config",
): Record<string, number[]> {
    if (plies === undefined) return {};
    const names = new Set(games.map((game) => game.name));
    const unknown = Object.keys(plies).filter((name) => !names.has(name));
    if (unknown.length > 0) {
        const list = unknown.map((name) => `"${name}"`).join(", ");
        throw new ConfigError(
            `Invalid comparison config (${source}): plies: ${list} ${unknown.length === 1 ? "is not the name of a game" : "are not names of games"} in games (a game's name is its PGN file name without the extension)`,
        );
    }
    const sorted: Record<string, number[]> = {};
    for (const [name, list] of Object.entries(plies))
        sorted[name] = [...list].sort((a, b) => a - b);
    return sorted;
}

/** Resolves the files of replay models against `base`; each must exist. */
export function resolveReplays(models: CompareModel[], base: string): CompareModel[] {
    return models.map((model, index) => {
        if (!isReplay(model)) return model;
        const replay = { ...model.replay };
        for (const key of ["requests", "answers"] as const) {
            const path = resolve(base, replay[key]);
            if (!existsSync(path) || statSync(path).isDirectory()) {
                throw new ConfigError(`models.${index}.replay.${key}: ${path} is not a file`);
            }
            replay[key] = path;
        }
        return { ...model, replay };
    });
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
    const games = expandGames(parsed.games, base);
    return {
        ...parsed,
        models: resolveReplays(parsed.models, base),
        games,
        out: resolve(base, parsed.out),
        plies: resolvePlies(parsed.plies, games, file),
    };
}
