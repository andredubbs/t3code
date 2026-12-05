import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitFallbackCommand, limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

function makeProvider(
  instanceId: string,
  driver: "antigravity" | "codex",
  displayName: string,
  usedPercent: number,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models:
      driver === "antigravity"
        ? [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }]
        : [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-10-19T11:55:00.000Z",
      windows: [
        {
          id: driver === "antigravity" ? "gemini-weekly" : "primary",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-10-22T06:05:00.000Z",
        },
      ],
    },
  };
}

describe("limitFallbackCommand automatic failover", () => {
  const agGmail = makeProvider("antigravity", "antigravity", "Gmail", 100);
  const agStunkcandy = makeProvider("antigravity-stunkcandy", "antigravity", "stunkcandy", 44);
  const agIcloud = makeProvider("antigravity-icloud", "antigravity", "iCloud", 71);
  const providers = [agGmail, agStunkcandy, agIcloud];
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [agGmail.instanceId]: { driver: agGmail.driver, enabled: true, config: {} },
      [agStunkcandy.instanceId]: { driver: agStunkcandy.driver, enabled: true, config: {} },
      [agIcloud.instanceId]: { driver: agIcloud.driver, enabled: true, config: {} },
    },
    autoResumeLimitedThreads: true,
    autoFallbackLimitedThreads: true,
  };

  it("immediately switches a fresh usage_limit failure to the healthiest sibling seat", () => {
    const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failedThread(30_000, -48 * HOUR_MS),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
    };
    const cmd = limitFallbackCommand({ thread, nowMs, providers, settings });
    assert.equal(cmd?.type, "message.dispatch");
    if (cmd?.type === "message.dispatch") {
      assert.equal(cmd.manualContinuationOfRunId, thread.latestRunId);
      assert.deepEqual(cmd.modelSelection, {
        instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });
      assert.include(cmd.notification?.summary ?? "", "stunkcandy");
    }
  });

  it("skips seats already failed in the continuation chain and stops at the hop cap", () => {
    const run1 = RunId.make("run:1");
    const run2 = RunId.make("run:2");
    const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failedThread(30_000, -48 * HOUR_MS),
      latestRunId: run2,
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
        model: "gemini-4-neon",
      },
    };
    const cmd = limitFallbackCommand({
      thread,
      nowMs,
      providers,
      settings,
      runs: [
        {
          id: run1,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        },
        {
          id: run2,
          providerInstanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
          manualContinuationOfRunId: run1,
        },
      ],
    });
    assert.equal(cmd?.type, "message.dispatch");
    if (cmd?.type === "message.dispatch") {
      assert.equal(cmd.modelSelection?.instanceId, ProviderInstanceId.make("antigravity-icloud"));
    }
  });

  it("does not ambush stale failures older than 15 minutes or already-armed runs", () => {
    const stale: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failedThread(20 * 60 * 1000, -48 * HOUR_MS),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
    };
    assert.isNull(limitFallbackCommand({ thread: stale, nowMs, providers, settings }));

    const cancelled: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failedThread(10_000, -48 * HOUR_MS),
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
      limitRecovery: {
        runId: RunId.make("run:limited"),
        resetAt: "2026-10-22T06:05:00.000Z",
        autoResume: false,
        snooze: false,
      },
    };
    assert.isNull(limitFallbackCommand({ thread: cancelled, nowMs, providers, settings }));
  });

  it.effect("worker sweep reports cooldown to bridge and dispatches automatic fallback", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<OrchestrationV2Command>();
      const reportedLimits: Array<{ seatId: string; resetAt?: string | null }> = [];
      const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
        ...failedThread(5_000, -48 * HOUR_MS),
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        },
      };
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([candidate]),
              getRuntimeRecoveryProjection: () => Effect.succeed({ runs: [] } as never),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(settings),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () =>
                Effect.succeed([
                  {
                    id: "antigravity:gemini",
                    seat: "antigravity",
                    providerInstanceId: "antigravity",
                    funding: "F2",
                    remainingPercent: 0,
                    blockers: [{ gate: "G7", summary: "cooldown" }],
                  },
                  {
                    id: "antigravity-stunkcandy:gemini",
                    seat: "antigravity-stunkcandy",
                    providerInstanceId: "antigravity-stunkcandy",
                    funding: "F2",
                    remainingPercent: 56,
                    blockers: [],
                  },
                ]),
              reportUsageLimit: (req) =>
                Effect.sync(() => {
                  reportedLimits.push({ seatId: req.seatId, resetAt: req.resetAt });
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const cmd = yield* Queue.take(dispatched);
        assert.equal(cmd.type, "message.dispatch");
        if (cmd.type === "message.dispatch") {
          assert.equal(
            cmd.modelSelection?.instanceId,
            ProviderInstanceId.make("antigravity-stunkcandy"),
          );
          assert.equal(cmd.manualContinuationOfRunId, candidate.latestRunId);
        }
        assert.equal(reportedLimits.length, 1);
        assert.equal(reportedLimits[0]?.seatId, "antigravity");
      }).pipe(Effect.provide(layer));
    }),
  );
});
