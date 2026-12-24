import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { FailedRoute } from "@t3tools/shared/fallbackRoutes";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import {
  OUTCOME_BACKLOG_MS,
  type OutcomeRun,
  type OutcomeThread,
  planThreadOutcome,
} from "./ThreadOutcome.ts";
import { makeRouteFacts } from "./RouteFacts.ts";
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
    readonly changedAtMs?: Readonly<Record<string, number>>;
    readonly serverChangedAtMs?: number;
    readonly reopened?: boolean;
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
    routeChangedAtMs: (instanceId) =>
      Math.max(input.changedAtMs?.[instanceId] ?? 0, input.serverChangedAtMs ?? 0),
    serverChangedAtMs: input.serverChangedAtMs ?? 0,
    reopenedEarly: () => input.reopened === true,
    sharesFailure: (failure, selection) => failure.instanceId === selection.instanceId,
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
    const refusedHere = { ...refusals[0]!, selection: home };
    expect(plan([refusedHere, ...refusals.slice(1)], now)).toMatchObject({ kind: "wait" });
    expect(plan([...refusals, { ...refusedHere, endedAtMs: sinceMs }], now)).toMatchObject({
      kind: "wait",
    });
    expect(plan([{ ...refusals[0]!, stop: "meant" }, ...refusals.slice(1)], now)).toEqual({
      kind: "none",
    });
  });

  it("holds a refusal until the account's facts change, and never for a set time", () => {
    const refused = failed(sinceMs, BAD_KEY, { reachedModel: false });
    const only = { accounts: [] };
    expect(plan([refused], sinceMs + 20 * HOUR, only)).toMatchObject({
      kind: "wait",
      line: "Waiting for a working key on omp",
    });
    expect(
      plan([refused], sinceMs + 180_000, { ...only, changedAtMs: { omp: sinceMs + 1 } }),
    ).toEqual({ kind: "continue", selection: home });
    // Another account's news is no reason to ask this one again.
    expect(
      plan([refused], sinceMs + 180_000, { ...only, changedAtMs: { opencode: sinceMs + 1 } }),
    ).toMatchObject({ kind: "wait" });
  });

  it("treats a provider's reset time as evidence a live reading can overrule", () => {
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(sinceMs + 5 * HOUR));
    const limited = failed(sinceMs, "", {
      reachedModel: false,
      failure: { class: "usage_limit", message: "", code: null, retryable: true, resetAt },
    });
    const only = { accounts: [] };
    const early = sinceMs + HOUR;
    expect(plan([limited], early, only)).toMatchObject({
      kind: "wait",
      untilMs: sinceMs + 5 * HOUR,
    });
    // A new version or key does not refill an account.
    expect(plan([limited], early, { ...only, serverChangedAtMs: early })).toMatchObject({
      kind: "wait",
    });
    const resumed = { kind: "continue", selection: home };
    expect(plan([limited], early, { ...only, reopened: true })).toEqual(resumed);
    expect(plan([limited], sinceMs + 5 * HOUR, only)).toEqual(resumed);
  });

  it("decides turns parked under an old server again when a new version starts", () => {
    const refusals = Array.from({ length: 11 }, (_, index) =>
      failed(sinceMs + (11 - index) * 180_000, BAD_KEY, { reachedModel: false }),
    );
    const now = refusals[0]!.endedAtMs + 180_000;
    expect(plan(refusals, now)).toMatchObject({ kind: "wait" });
    expect(plan(refusals, now, { serverChangedAtMs: now })).toEqual({
      kind: "continue",
      selection: home,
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

it("dates only real changes to an account, across restarts", () => {
  let probes = 0;
  const provider = (label: string) =>
    ({
      instanceId: home.instanceId,
      enabled: true,
      installed: true,
      status: "ready",
      version: "1",
      auth: { status: "authenticated", label },
      models: [],
      checkedAt: String((probes += 1)),
    }) as unknown as ServerProvider;
  const bucket = (status: string) => ({ id: "omp", seat: "omp", status });
  const facts = makeRouteFacts();
  facts.load(null, "v1", 0);
  const see = (nowMs: number, label: string, status?: string) =>
    facts.observe(
      {
        providers: [provider(label)],
        configs: {},
        ...(status === undefined ? {} : { buckets: [bucket(status)] }),
      },
      nowMs,
    );
  see(1, "a", "unavailable");
  // Another probe with the same answer, and a pool that said nothing, are not news.
  expect([see(2, "a", "unavailable"), see(3, "a")]).toEqual([false, false]);
  expect(facts.changedAtMs("omp")).toBe(1);
  see(4, "a", "available");
  expect(facts.changedAtMs("omp")).toBe(4);
  see(5, "b");
  expect(facts.changedAtMs("omp")).toBe(5);

  const restarted = makeRouteFacts();
  restarted.load(facts.file(), "v1", 100);
  expect(restarted.changedAtMs("omp")).toBe(5);
  restarted.incidentClosed("t3-provider-authentication", 50);
  expect(restarted.changedAtMs("omp", "t3-provider-authentication")).toBe(50);
  expect(restarted.changedAtMs("omp", "t3-pool-refused-turn")).toBe(5);
  const updated = makeRouteFacts();
  updated.load(facts.file(), "v2", 100);
  expect(updated.changedAtMs("omp")).toBe(100);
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
