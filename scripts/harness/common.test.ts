// @vitest-environment node
import { expect, test } from "vitest";
import { DOSSIER_VERSION } from "@/review/dossier";
import type { CoachTranscript } from "@/review/types";
import { datasetRecord } from "./common";
import { doneEntry, engineResult, withCoach } from "./compare/fixtures";

test("a dataset record carries the version of the request format", () => {
    const result = withCoach(engineResult(["book", "mistake"]), [doneEntry(2, "one")], null);
    const transcript: CoachTranscript = {
        ply: 2,
        tier: "deep",
        system: "system",
        user: "user",
        userWithChecks: null,
        answer: "{}",
        probes: [],
        model: "m",
        usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            requests: 1,
        },
    };
    const record = datasetRecord(result, transcript);
    expect(record.dossierVersion).toBe(DOSSIER_VERSION);
    expect(DOSSIER_VERSION).toBe(2);
});
