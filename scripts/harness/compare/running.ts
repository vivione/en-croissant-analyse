import type { ReviewSession } from "@/review/session";
import type { UciEngine } from "../uciEngine";

/** What an interrupt has to stop: the sessions in flight and the engine process, if open. */
export interface Running {
    sessions: Set<ReviewSession>;
    engine: UciEngine | null;
    /** Set by the interrupt handler, so that no new game run starts. */
    stopping: boolean;
}

export function newRunning(): Running {
    return { sessions: new Set(), engine: null, stopping: false };
}

/** Cancels every session and closes the engine. */
export async function stopRunning(running: Running): Promise<void> {
    running.stopping = true;
    for (const session of running.sessions) session.cancel();
    const engine = running.engine;
    running.engine = null;
    await engine?.close();
}
