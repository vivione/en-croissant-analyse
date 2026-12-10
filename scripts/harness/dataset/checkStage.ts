import { appendFileSync } from "node:fs";
import type { CostMeter } from "../compare/cost";
import { Checker } from "./checker";
import type { ChosenComment, WrittenComment } from "./comments";
import type { CheckerConfig } from "./config";
import { datasetPaths, readVerdicts, type Verdict } from "./layout";

/** Why checks were not made, as the manifest reports it. */
export interface CheckStops {
    /** The budget was reached: some checks were not started. */
    budget: boolean;
    /** Checkers stopped for this run by an error a retry cannot fix, by label: the reason. */
    checkers: Record<string, string>;
}

export interface CheckStageOptions {
    out: string;
    baseURL: string;
    apiKey: string;
    checkers: CheckerConfig[];
    checksInFlight: number;
    comments: readonly ChosenComment[];
    meter: CostMeter;
    stops: CheckStops;
    /** Set by an interrupt: no new check starts. */
    running?: { stopping: boolean };
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => Date;
    /** Where the console lines go; `console.log` by default. */
    log?: (line: string) => void;
}

export interface CheckStageCounts {
    /** Checks sent to a checker in this run. */
    asked: number;
    /** Of those, the ones that ended with a verdict. */
    answered: number;
}

/**
 * A progress line each time this many more comments are through their checks: each checker it
 * reached gave a verdict (new or stored), or one of them flagged it.
 */
export const PROGRESS_EVERY = 100;

function money(value: number): string {
    return `$${value.toFixed(4)}`;
}

/**
 * Runs every written comment through the checkers in order, `checksInFlight` comments at a time.
 * A comment stops at the first checker that flags it, that has no verdict for it, or that cannot
 * be asked (stopped, budget, interrupt): a later checker sees only what the earlier ones passed.
 * A verdict stored for the same answer is reused.
 */
export async function runCheckStage(options: CheckStageOptions): Promise<CheckStageCounts> {
    const { out, meter, stops } = options;
    const now = options.now ?? (() => new Date());
    const log = options.log ?? console.log;
    const checkers = options.checkers.map(
        (config) =>
            new Checker({
                config,
                baseURL: options.baseURL,
                apiKey: options.apiKey,
                out,
                meter,
                fetch: options.fetch,
                sleep: options.sleep,
            }),
    );
    const verdicts = new Map(
        options.checkers.map((config) => [config.label, readVerdicts(out, config.label)]),
    );
    const counts: CheckStageCounts = { asked: 0, answered: 0 };
    // Flagged in this run, by checker, for the progress lines.
    const flagged = new Map(options.checkers.map((config) => [config.label, 0]));
    // The app's own check already rejects a comment that names a move nothing backs.
    const queue = options.comments.filter(
        (comment): comment is WrittenComment =>
            comment.state === "written" && comment.unverified.length === 0,
    );

    /** Whether the comment is through its checks; false when a checker could not give a verdict. */
    const checkOne = async (comment: WrittenComment): Promise<boolean> => {
        for (const checker of checkers) {
            const stored = verdicts.get(checker.label)?.get(comment.id);
            if (stored !== undefined && stored.answerHash === comment.answerHash) {
                if (stored.wrongClaims.length > 0) return true;
                continue;
            }
            if (checker.stopped !== null || options.running?.stopping) return false;
            if (meter.reached) {
                stops.budget = true;
                return false;
            }
            counts.asked++;
            const outcome = await checker.check({
                game: comment.game,
                language: comment.language,
                request: comment.record.messages[1].content,
                comment: comment.comment,
            });
            if (outcome.kind === "budget") {
                stops.budget = true;
                return false;
            }
            if (outcome.kind === "fatal") {
                if (stops.checkers[checker.label] === undefined) {
                    stops.checkers[checker.label] = outcome.reason;
                    log(
                        `check: ${checker.label}: stopped (${outcome.reason}); no further request goes to it in this run`,
                    );
                }
                return false;
            }
            if (outcome.kind === "failed") {
                log(`check: ${checker.label}: ${comment.id} not checked: ${outcome.reason}`);
                return false;
            }
            counts.answered++;
            const verdict: Verdict = {
                id: comment.id,
                game: comment.game,
                ply: comment.ply,
                language: comment.language,
                answerHash: comment.answerHash,
                wrongClaims: outcome.wrongClaims,
                time: now().toISOString(),
            };
            appendFileSync(
                datasetPaths.verdicts(out, checker.label),
                `${JSON.stringify(verdict)}\n`,
            );
            verdicts.get(checker.label)?.set(comment.id, verdict);
            if (verdict.wrongClaims.length > 0) {
                flagged.set(checker.label, (flagged.get(checker.label) ?? 0) + 1);
                return true;
            }
        }
        return true;
    };

    // The stage can run for hours: a line every PROGRESS_EVERY comments done, and one at the end
    // for the rest. A comment left without a verdict (budget, stopped checker, interrupt, failed
    // check) is not done: after a stop the rest of the queue drains at once, with no line.
    let done = 0;
    let notChecked = 0;
    const progress = (last: boolean) => {
        const byChecker = [...flagged].map(([label, n]) => `${label} ${n}`).join(", ");
        const left = last && notChecked > 0 ? `; ${notChecked} not checked in this run` : "";
        log(
            `check: ${done} of ${queue.length} comments done${left}; flagged in this run: ${byChecker === "" ? "none" : byChecker}; ${money(meter.total)} spent so far`,
        );
    };

    let next = 0;
    const worker = async () => {
        while (next < queue.length) {
            const comment = queue[next++];
            if (!(await checkOne(comment))) {
                notChecked++;
                continue;
            }
            done++;
            if (done % PROGRESS_EVERY === 0) progress(false);
        }
    };
    const workers = Math.min(options.checksInFlight, queue.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (queue.length > 0 && (done % PROGRESS_EVERY !== 0 || notChecked > 0)) progress(true);
    return counts;
}
