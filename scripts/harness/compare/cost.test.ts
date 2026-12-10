// @vitest-environment node
import { expect, test } from "vitest";
import { CostMeter, requestCost } from "./cost";

const tokens = { promptTokens: 2_000_000, completionTokens: 1_000_000 };

test("the server-reported cost is preferred over the prices", () => {
    expect(requestCost(0.05, tokens, { inputPrice: 1, outputPrice: 1 })).toBe(0.05);
    expect(requestCost(0, tokens, { inputPrice: 1, outputPrice: 1 })).toBe(0);
});

test("without a reported cost, the prices per million tokens are used", () => {
    expect(requestCost(null, tokens, { inputPrice: 0.2, outputPrice: 0.4 })).toBeCloseTo(0.8);
});

test("the cost is unknown without a reported cost or both prices", () => {
    expect(requestCost(null, tokens, {})).toBe(null);
    expect(requestCost(null, tokens, { inputPrice: 0.2 })).toBe(null);
    expect(
        requestCost(
            null,
            { promptTokens: null, completionTokens: null },
            { inputPrice: 1, outputPrice: 1 },
        ),
    ).toBe(null);
});

test("the meter adds known costs and says when the budget is reached", () => {
    const meter = new CostMeter(1, 0.25);
    meter.add(0.5);
    meter.add(null);
    meter.add(Number.NaN);
    expect(meter.total).toBeCloseTo(0.75);
    expect(meter.reached).toBe(false);
    meter.add(0.25);
    expect(meter.reached).toBe(true);
});

test("without a budget the meter never stops anything", () => {
    const meter = new CostMeter(null);
    meter.add(1000);
    expect(meter.reached).toBe(false);
});

test("a budget of 0 stops before the first run", () => {
    expect(new CostMeter(0).reached).toBe(true);
});
