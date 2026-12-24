import { ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { OUTCOME_BACKLOG_MS, type OutcomeThread, planThreadOutcome } from "./ThreadOutcome.ts";

const sinceMs = Date.parse("2026-12-24T04:00:00.000Z");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };

const plan = (input: { readonly endedAtMs: number; readonly filedAway: boolean }) => {
  const thread: OutcomeThread = {
    id: ThreadId.make("thread"),
    selection,
    createdByUser: true,
    dismissed: false,
    filedAway: input.filedAway,
    snoozedUntilMs: null,
    waitingOnInput: false,
    armedResumeAtMs: null,
    parentTold: false,
    runs: [
      {
        id: RunId.make("run"),
        status: "failed",
        endedAtMs: input.endedAtMs,
        selection,
        recovery: false,
        reachedModel: false,
        failure: null,
        stop: null,
      },
    ],
  };
  return planThreadOutcome({
    thread,
    nowMs: sinceMs + OUTCOME_BACKLOG_MS,
    sinceMs,
    accountName: (instanceId) => instanceId,
    pickAccount: () => selection,
  });
};

describe("planThreadOutcome backlog", () => {
  const old = sinceMs - OUTCOME_BACKLOG_MS - 1;

  it("leaves old work that was filed away where it is", () => {
    expect(plan({ endedAtMs: old, filedAway: true })).toEqual({ kind: "none" });
  });

  it("still lists old work that is in the list", () => {
    expect(plan({ endedAtMs: old, filedAway: false })).toMatchObject({ kind: "ask" });
  });

  it("still continues a fresh failure that software filed away", () => {
    expect(plan({ endedAtMs: sinceMs, filedAway: true })).toMatchObject({ kind: "continue" });
  });
});
