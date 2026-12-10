/** Prices per million tokens, from the config. */
export interface Prices {
    inputPrice?: number;
    outputPrice?: number;
}

export interface TokenCounts {
    promptTokens: number | null;
    completionTokens: number | null;
}

/**
 * Cost of one request: what the server reported, else the config's prices applied to the token
 * counts, else null (unknown).
 */
export function requestCost(
    serverCost: number | null,
    tokens: TokenCounts,
    prices: Prices,
): number | null {
    if (serverCost !== null) return serverCost;
    if (prices.inputPrice === undefined || prices.outputPrice === undefined) return null;
    if (tokens.promptTokens === null && tokens.completionTokens === null) return null;
    return (
        ((tokens.promptTokens ?? 0) * prices.inputPrice +
            (tokens.completionTokens ?? 0) * prices.outputPrice) /
        1_000_000
    );
}

/** One meter shared by every model of a comparison. */
export class CostMeter {
    private spent: number;

    constructor(
        readonly budget: number | null,
        alreadySpent = 0,
    ) {
        this.spent = alreadySpent;
    }

    add(cost: number | null): void {
        if (cost !== null && Number.isFinite(cost) && cost > 0) this.spent += cost;
    }

    get total(): number {
        return this.spent;
    }

    /** True once the metered cost has reached the budget (never without a budget). */
    get reached(): boolean {
        return this.budget !== null && this.spent >= this.budget;
    }
}
