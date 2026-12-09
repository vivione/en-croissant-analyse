/**
 * Claude model ids offered in the settings. Kept free of SDK imports: the app's settings atoms
 * import this file at start-up, while the SDKs themselves are only loaded on first use.
 * Any other id the user types is passed through unchanged.
 */
export const ANTHROPIC_MODELS: readonly string[] = [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
];

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
