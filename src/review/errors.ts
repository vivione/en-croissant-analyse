/** Thrown when a review (or one of its parts) is cancelled through an AbortSignal. */
export class ReviewAbortError extends Error {
    constructor(message = "Review cancelled") {
        super(message);
        this.name = "ReviewAbortError";
    }
}

/** Thrown by engine adapters when the engine could not be started or died. */
export class ReviewEngineError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ReviewEngineError";
    }
}

/** Thrown when the game handed to the review cannot be replayed (illegal move, bad FEN). */
export class ReviewGameError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ReviewGameError";
    }
}

export function isAbortError(error: unknown): boolean {
    return (
        error instanceof ReviewAbortError ||
        (error instanceof Error &&
            (error.name === "AbortError" || error.name === "APIUserAbortError"))
    );
}
