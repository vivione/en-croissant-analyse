export interface SchedulerJob {
    key: string;
    /** Lower runs first; ties run in insertion order. */
    priority: number;
    run: (signal: AbortSignal) => Promise<void>;
}

interface Queued {
    job: SchedulerJob;
    priority: number;
    order: number;
}

/**
 * Priority queue with bounded concurrency for the coach jobs. Jobs report their own errors: a job
 * that rejects is swallowed here so that it cannot stall the queue.
 */
export class Scheduler {
    private readonly concurrency: number;
    private queue: Queued[] = [];
    private readonly active = new Map<string, AbortController>();
    private nextOrder = 0;
    private pumpPending = false;
    private waiters: (() => void)[] = [];

    constructor(concurrency: number) {
        this.concurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
    }

    get queued(): number {
        return this.queue.length;
    }

    get running(): number {
        return this.active.size;
    }

    /** A queued job with the same key is replaced; ignored if that key is running. */
    add(job: SchedulerJob): void {
        if (this.active.has(job.key)) return;
        this.queue = this.queue.filter((entry) => entry.job.key !== job.key);
        this.queue.push({ job, priority: job.priority, order: this.nextOrder++ });
        this.schedulePump();
    }

    /** Only affects queued jobs. */
    setPriority(key: string, priority: number): void {
        const entry = this.queue.find((queued) => queued.job.key === key);
        if (entry) entry.priority = priority;
    }

    /** Removes all queued jobs and returns their keys. Running jobs continue. */
    clear(): string[] {
        const keys = this.queue.map((entry) => entry.job.key);
        this.queue = [];
        this.settleIdle();
        return keys;
    }

    /** clear() and abort the signal of every running job. The scheduler stays usable afterwards. */
    abort(): string[] {
        const keys = this.clear();
        for (const controller of this.active.values()) controller.abort();
        return keys;
    }

    /** Resolves when nothing is queued or running (immediately if already idle). */
    idle(): Promise<void> {
        if (this.isIdle()) return Promise.resolve();
        return new Promise((resolve) => this.waiters.push(resolve));
    }

    private isIdle(): boolean {
        return this.queue.length === 0 && this.active.size === 0;
    }

    private settleIdle() {
        if (!this.isIdle()) return;
        const waiters = this.waiters;
        this.waiters = [];
        for (const resolve of waiters) resolve();
    }

    // Jobs never start inside `add`: a caller that adds a whole batch in one synchronous loop gets
    // the batch ordered by priority, not by arrival.
    private schedulePump() {
        if (this.pumpPending) return;
        this.pumpPending = true;
        queueMicrotask(() => {
            this.pumpPending = false;
            this.pump();
        });
    }

    private pump() {
        while (this.active.size < this.concurrency && this.queue.length > 0) {
            let best = 0;
            for (let i = 1; i < this.queue.length; i++) {
                const a = this.queue[i];
                const b = this.queue[best];
                if (a.priority < b.priority || (a.priority === b.priority && a.order < b.order)) {
                    best = i;
                }
            }
            const [entry] = this.queue.splice(best, 1);
            this.launch(entry.job);
        }
        this.settleIdle();
    }

    private launch(job: SchedulerJob) {
        const controller = new AbortController();
        this.active.set(job.key, controller);
        Promise.resolve()
            .then(() => job.run(controller.signal))
            .catch(() => undefined)
            .finally(() => {
                if (this.active.get(job.key) === controller) this.active.delete(job.key);
                this.pump();
            });
    }
}
