import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { FailedRoute } from "@t3tools/shared/fallbackRoutes";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import {
  OUTCOME_BACKLOG_MS,
  type OutcomeRun,
  type OutcomeThread,
  planThreadOutcome,
} from "./ThreadOutcome.ts";
import { makeWaitReasonBoard } from "./WaitReasonBoard.ts";
import { withWaitReason } from "./WaitReasonStream.ts";

const HOUR = 3_600_000;
const sinceMs = Date.parse("2026-12-24T04:00:00.000Z");
const on = (instanceId: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: "cheap",
});
const home = on("omp");
const other = on("opencode");

const failed = (endedAtMs: number, message: string, input: Partial<OutcomeRun> = {}) => ({
  id: RunId.make(`run-${endedAtMs}`),
  status: "failed" as const,
  endedAtMs,
  selection: home,
  recovery: true,
  reachedModel: true,
  failure: { class: "provider_error" as const, message, code: null, retryable: null },
  stop: null,
  ...input,
});

/** Newest run first, as the worker loads them. The oldest is the user's own request. */
const plan = (
  runs: ReadonlyArray<OutcomeRun>,
  nowMs: number,
  input: {
    readonly filedAway?: boolean;
    readonly accounts?: ReadonlyArray<typeof home>;
    readonly onPick?: (failures: ReadonlyArray<FailedRoute>) => void;
  } = {},
) => {
  const thread: OutcomeThread = {
    id: ThreadId.make("thread"),
    selection: home,
    dismissed: false,
    filedAway: input.filedAway ?? false,
    snoozedUntilMs: null,
    waitingOnInput: false,
    armedResumeAtMs: null,
    parentTold: false,
    runs: runs.map((run, index) => (index === runs.length - 1 ? { ...run, recovery: false } : run)),
  };
  return planThreadOutcome({
    thread,
    nowMs,
    sinceMs,
    accountName: (instanceId) => instanceId,
    pickAccount: (excluded, failures) => {
      input.onPick?.(failures);
      return (
        (input.accounts ?? [home, other]).find((entry) => !excluded.has(entry.instanceId)) ?? null
      );
    },
  });
};

const BAD_KEY =
  "Internal error: Provider request failed: 401 Unauthorized (type=authentication_error param=invalid_api_key)";

describe("planThreadOutcome", () => {
  it("tells the picker what each failure ruled out", () => {
    let seen: ReadonlyArray<FailedRoute> = [];
    const at = sinceMs + HOUR;
    const picked = plan([failed(at, BAD_KEY), failed(at - 60_000, "asked")], at + 3 * 60_000, {
      onPick: (failures) => (seen = failures),
    });
    expect(picked).toMatchObject({ kind: "continue", selection: other });
    expect(seen).toEqual([{ instanceId: "omp", model: "cheap", scope: "credential" }]);
  });

  it("never brings up work that stopped before it first ran", () => {
    const old = sinceMs - OUTCOME_BACKLOG_MS - 1;
    for (const filedAway of [true, false]) {
      expect(plan([failed(old, "boom")], sinceMs + HOUR, { filedAway })).toEqual({ kind: "none" });
    }
  });

  it("still continues a fresh failure that software filed away", () => {
    expect(plan([failed(sinceMs, "boom")], sinceMs + HOUR, { filedAway: true })).toMatchObject({
      kind: "continue",
    });
  });

  it("moves to another account when a retry fails on a bad key, instead of asking", () => {
    const runs = [failed(sinceMs + 2 * HOUR, BAD_KEY), failed(sinceMs + HOUR, BAD_KEY)];
    expect(plan(runs, sinceMs + 2 * HOUR + 180_000)).toEqual({
      kind: "continue",
      selection: other,
    });
    // With nowhere else to go it waits. A key is not something a sign-in fixes.
    expect(plan(runs, sinceMs + 2 * HOUR + 180_000, { accounts: [home] })).toMatchObject({
      kind: "wait",
    });
  });

  it("does not make a newly selected account wait out another account's refusals", () => {
    const refusals = Array.from({ length: 5 }, (_, index) =>
      failed(sinceMs + (5 - index) * HOUR, "", {
        selection: other,
        reachedModel: false,
        failure: {
          class: "provider_error",
          code: "seat_cooldown",
          message: "No eligible capacity for this turn",
          retryable: true,
        },
      }),
    );
    const now = refusals[0]!.endedAtMs + 180_000;
    expect(plan(refusals, now)).toEqual({ kind: "continue", selection: home });
    expect(
      plan([{ ...refusals[0]!, reachedModel: true }, ...refusals.slice(1)], now),
    ).toMatchObject({
      kind: "wait",
    });
    const refusedHere = { ...refusals[0]!, selection: home };
    expect(plan([refusedHere, ...refusals.slice(1)], now)).toMatchObject({ kind: "wait" });
    expect(plan([...refusals, { ...refusedHere, endedAtMs: sinceMs }], now)).toMatchObject({
      kind: "wait",
    });
    expect(plan([{ ...refusals[0]!, stop: "meant" }, ...refusals.slice(1)], now)).toEqual({
      kind: "none",
    });
  });

  it("slows down after a few paid tries, then stops, and never asks", () => {
    const failures = (count: number) =>
      Array.from({ length: count }, (_, index) => failed(sinceMs + (count - index) * HOUR, "boom"));
    const three = failures(4);
    const last = three[0]!.endedAtMs;
    expect(plan(three, last + 7 * HOUR)).toMatchObject({
      kind: "wait",
      untilMs: last + 24 * HOUR,
    });
    expect(plan(three, last + 24 * HOUR)).toMatchObject({ kind: "continue" });
    expect(plan(failures(7), last + 48 * HOUR)).toEqual({ kind: "none" });
    expect(plan([failed(sinceMs, "boom")], sinceMs + 8 * 24 * HOUR)).toEqual({ kind: "none" });
  });

  it("asks only for a sign-in that no other account can stand in for", () => {
    const runs = [failed(sinceMs + HOUR, "Signed out. Run /login to continue.")];
    const now = sinceMs + HOUR + 180_000;
    expect(plan(runs, now)).toEqual({ kind: "continue", selection: other });
    expect(plan(runs, now, { accounts: [home] })).toEqual({
      kind: "ask",
      line: "Needs you: sign in to omp",
      pin: "signin:omp",
    });
  });
});

it.effect("puts only an ask in front of a title, never a retry", () =>
  Effect.gen(function* () {
    const id = ThreadId.make("thread");
    const shell = {
      id,
      title: "Earshot",
      activeRunId: null,
      settledAt: null,
    } as OrchestrationV2ThreadShell;
    const board = makeWaitReasonBoard();
    yield* board.replaceOutcomes(new Map([[id, "Retrying 3:05 PM"]]));
    for (const phone of [true, false]) {
      expect(withWaitReason(shell, board, phone)).toMatchObject({
        title: "Earshot",
        waitReason: "Retrying 3:05 PM",
      });
    }
    yield* board.replaceOutcomes(new Map([[id, "Needs you: sign in to Codex"]]));
    expect(withWaitReason(shell, board, true).title).toBe("Needs you: sign in to Codex - Earshot");
  }),
);
