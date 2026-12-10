import { expect, test } from "vitest";
import { Scheduler } from "../coach/scheduler";

interface Gate {
    promise: Promise<void>;
    open: () => void;
    fail: (error: unknown) => void;
}

function gate(): Gate {
    let open = () => {};
    let fail: (error: unknown) => void = () => {};
    const promise = new Promise<void>((resolve, reject) => {
        open = resolve;
        fail = reject;
    });
    return { promise, open, fail };
}

/** Lets every pending microtask and promise callback run. */
async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

test("jobs never start synchronously inside add", async () => {
    const scheduler = new Scheduler(2);
    const started: string[] = [];
    scheduler.add({ key: "a", priority: 0, run: async () => void started.push("a") });
    expect(started).toEqual([]);
    expect(scheduler.queued).toBe(1);
    await scheduler.idle();
    expect(started).toEqual(["a"]);
});

test("concurrency is respected", async () => {
    const scheduler = new Scheduler(2);
    const gates = new Map<string, Gate>();
    let running = 0;
    let peak = 0;
    for (const key of ["a", "b", "c", "d", "e"]) {
        const g = gate();
        gates.set(key, g);
        scheduler.add({
            key,
            priority: 0,
            run: async () => {
                running++;
                peak = Math.max(peak, running);
                await g.promise;
                running--;
            },
        });
    }
    await flush();
    expect(scheduler.running).toBe(2);
    expect(scheduler.queued).toBe(3);
    for (const g of gates.values()) {
        g.open();
        await flush();
    }
    await scheduler.idle();
    expect(peak).toBe(2);
    expect(scheduler.running).toBe(0);
});

test("priority order, ties in insertion order; a batch added in one loop is ordered", async () => {
    const scheduler = new Scheduler(1);
    const order: string[] = [];
    const add = (key: string, priority: number) =>
        scheduler.add({ key, priority, run: async () => void order.push(key) });
    add("late-100", 100);
    add("key-0", 0);
    add("tie-a", 5);
    add("tie-b", 5);
    add("focus", -1);
    await scheduler.idle();
    expect(order).toEqual(["focus", "key-0", "tie-a", "tie-b", "late-100"]);
});

test("setPriority reorders queued jobs", async () => {
    const scheduler = new Scheduler(1);
    const order: string[] = [];
    const first = gate();
    scheduler.add({
        key: "first",
        priority: 0,
        run: async () => {
            order.push("first");
            await first.promise;
        },
    });
    for (const key of ["x", "y", "z"]) {
        scheduler.add({ key, priority: 10, run: async () => void order.push(key) });
    }
    await flush();
    scheduler.setPriority("z", -5);
    scheduler.setPriority("first", 99);
    first.open();
    await scheduler.idle();
    expect(order).toEqual(["first", "z", "x", "y"]);
});

test("add replaces a queued job with the same key and is ignored for a running key", async () => {
    const scheduler = new Scheduler(1);
    const order: string[] = [];
    const g = gate();
    scheduler.add({
        key: "busy",
        priority: 0,
        run: async () => {
            order.push("busy-1");
            await g.promise;
        },
    });
    scheduler.add({ key: "q", priority: 1, run: async () => void order.push("q-old") });
    await flush();
    scheduler.add({ key: "busy", priority: 0, run: async () => void order.push("busy-2") });
    scheduler.add({ key: "q", priority: 1, run: async () => void order.push("q-new") });
    expect(scheduler.queued).toBe(1);
    g.open();
    await scheduler.idle();
    expect(order).toEqual(["busy-1", "q-new"]);
});

test("clear keeps running jobs and returns the queued keys", async () => {
    const scheduler = new Scheduler(1);
    const g = gate();
    let signal: AbortSignal | null = null;
    const order: string[] = [];
    scheduler.add({
        key: "run",
        priority: 0,
        run: async (s) => {
            signal = s;
            await g.promise;
            order.push("run");
        },
    });
    scheduler.add({ key: "q1", priority: 1, run: async () => void order.push("q1") });
    scheduler.add({ key: "q2", priority: 2, run: async () => void order.push("q2") });
    await flush();
    expect(scheduler.clear()).toEqual(["q1", "q2"]);
    expect(scheduler.queued).toBe(0);
    expect(scheduler.running).toBe(1);
    expect((signal as AbortSignal | null)?.aborted).toBe(false);
    g.open();
    await scheduler.idle();
    expect(order).toEqual(["run"]);
});

test("abort aborts the running signals, drops the queue and leaves the scheduler usable", async () => {
    const scheduler = new Scheduler(2);
    const signals: AbortSignal[] = [];
    const waitForAbort = (signal: AbortSignal) =>
        new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
    for (const key of ["a", "b", "c"]) {
        scheduler.add({
            key,
            priority: 0,
            run: async (signal) => {
                signals.push(signal);
                await waitForAbort(signal);
            },
        });
    }
    await flush();
    expect(signals).toHaveLength(2);
    expect(scheduler.abort()).toEqual(["c"]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await scheduler.idle();
    expect(scheduler.running).toBe(0);

    const after: string[] = [];
    scheduler.add({ key: "a", priority: 0, run: async () => void after.push("a") });
    await scheduler.idle();
    expect(after).toEqual(["a"]);
});

test("idle resolves at once when idle, and only when everything has finished", async () => {
    const scheduler = new Scheduler(1);
    await scheduler.idle();
    const g = gate();
    scheduler.add({ key: "a", priority: 0, run: () => g.promise });
    scheduler.add({ key: "b", priority: 0, run: async () => {} });
    let resolved = false;
    const idle = scheduler.idle().then(() => {
        resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    g.open();
    await idle;
    expect(resolved).toBe(true);
    expect(scheduler.queued + scheduler.running).toBe(0);
});

test("a throwing or rejecting job does not stall the queue", async () => {
    const scheduler = new Scheduler(1);
    const order: string[] = [];
    scheduler.add({
        key: "sync-throw",
        priority: 0,
        run: () => {
            throw new Error("boom");
        },
    });
    scheduler.add({
        key: "reject",
        priority: 1,
        run: async () => {
            throw new Error("bang");
        },
    });
    scheduler.add({ key: "ok", priority: 2, run: async () => void order.push("ok") });
    await scheduler.idle();
    expect(order).toEqual(["ok"]);
});

test("concurrency is clamped to at least 1", async () => {
    for (const concurrency of [0, -3, Number.NaN]) {
        const scheduler = new Scheduler(concurrency);
        const order: string[] = [];
        scheduler.add({ key: "a", priority: 0, run: async () => void order.push("a") });
        await scheduler.idle();
        expect(order).toEqual(["a"]);
    }
});
