import { recordCodexProgress } from "./CodexProgress.ts";
import { assert, describe, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command, OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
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
import * as StallWatchdogWorker from "./StallWatchdogWorker.ts";
import {
  buildDelegatedStallFallbackCommand,
  buildDelegatedStallParentNotice,
  buildRunIdleNudgeCommand,
  buildRunIdleNudgeFallbackCommand,
  DEFAULT_DELEGATED_FIRST_PROGRESS_STALL_MS,
  DEFAULT_DELEGATED_NO_PROGRESS_STALL_MS,
  DEFAULT_RUN_IDLE_NUDGE_MS,
  DEFAULT_WAITING_RUN_IDLE_NUDGE_MS,
  evaluateStallWatchdogCandidate,
  isCurrentSeatUnavailableForNudge,
  isRunWaitingOnBackgroundWork,
  type StallWatchdogThresholds,
} from "./StallWatchdogWorker.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const MINUTE_MS = 60 * 1000;
const thresholds: StallWatchdogThresholds = {
  delegatedFirstProgressMs: DEFAULT_DELEGATED_FIRST_PROGRESS_STALL_MS,
  delegatedNoProgressMs: DEFAULT_DELEGATED_NO_PROGRESS_STALL_MS,
  runIdleNudgeMs: DEFAULT_RUN_IDLE_NUDGE_MS,
  waitingRunIdleNudgeMs: DEFAULT_WAITING_RUN_IDLE_NUDGE_MS,
};

const testSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [ProviderInstanceId.make("codex-gmail")]: {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
    },
    [ProviderInstanceId.make("opencode")]: {
      driver: ProviderDriverKind.make("opencode"),
      enabled: true,
    },
    [ProviderInstanceId.make("claudeAgent")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
    },
  },
};

const nowMs = Date.parse("2026-12-06T20:00:00.000Z");

const makeCandidate = (
  overrides: Partial<ProjectionStore.ProjectionStallWatchdogCandidate> = {},
): ProjectionStore.ProjectionStallWatchdogCandidate => ({
  id: ThreadId.make("thread:child"),
  projectId: null,
  title: "Chrome Password Autofill helper",
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex-gmail"),
    model: "gpt-6.2-sol",
  },
  stallState: null,
  runId: RunId.make("run:1"),
  runStatus: "running",
  runRequestedAt: DateTime.makeUnsafe(nowMs - 11 * MINUTE_MS),
  runStartedAt: DateTime.makeUnsafe(nowMs - 11 * MINUTE_MS),
  runCompletedAt: null,
  progressItemCount: 0,
  lastProgressAt: null,
  isDelegatedTask: true,
  delegatedParentThreadId: ThreadId.make("thread:parent"),
  delegatedTaskId: NodeId.make("node:task-1"),
  delegatedTaskTitle: "Check Chrome autofill",
  hasPendingRuntimeRequest: false,
  ...overrides,
});

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly models: ReadonlyArray<string>;
  readonly usedPercent?: number;
}): ServerProvider => {
  const driver = ProviderDriverKind.make(input.driver);
  return {
    driver,
    instanceId: ProviderInstanceId.make(input.instanceId),
    displayName: input.displayName,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-06T20:00:00.000Z",
    models: input.models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(input.usedPercent === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: "2026-12-06T20:00:00.000Z",
            windows: [
              {
                id: "primary",
                kind: "session" as const,
                label: "Primary",
                usedPercent: input.usedPercent,
                resetsAt: "2026-12-07T00:00:00.000Z",
              },
            ],
          },
        }),
  };
};

describe("evaluateStallWatchdogCandidate", () => {
  it("uses exact native work during projection lag and still expires after inactivity", () => {
    const runId = RunId.make("run:delayed-projection");
    const candidate = makeCandidate({ runId });
    const check = (at = nowMs) => evaluateStallWatchdogCandidate(candidate, at, thresholds);
    recordCodexProgress(runId, "userMessage", nowMs - MINUTE_MS);
    recordCodexProgress(runId, "commandExecution", nowMs - 12 * MINUTE_MS);
    recordCodexProgress(RunId.make("run:different"), "agentMessage", nowMs);
    assert.equal(check()?.type, "trigger_delegated_stall");
    recordCodexProgress(runId, "commandExecution", nowMs - 4 * MINUTE_MS);
    recordCodexProgress(runId, "reasoning", nowMs - 6 * MINUTE_MS);
    assert.deepEqual(check(), { type: "wait", wakeAtMs: nowMs + 11 * MINUTE_MS });
    assert.deepEqual(check(nowMs + 11 * MINUTE_MS), {
      type: "trigger_delegated_stall",
      kind: "delegated_no_progress",
      elapsedMs: 15 * MINUTE_MS,
    });
  });

  it("triggers delegated_no_first_progress after 10 minutes with zero progress items", () => {
    const before = evaluateStallWatchdogCandidate(
      makeCandidate({
        runStartedAt: DateTime.makeUnsafe(nowMs - 9 * MINUTE_MS),
        runRequestedAt: DateTime.makeUnsafe(nowMs - 9 * MINUTE_MS),
      }),
      nowMs,
      thresholds,
    );
    assert.equal(before?.type, "wait");

    const after = evaluateStallWatchdogCandidate(
      makeCandidate({
        runStartedAt: DateTime.makeUnsafe(nowMs - 10 * MINUTE_MS),
        runRequestedAt: DateTime.makeUnsafe(nowMs - 10 * MINUTE_MS),
      }),
      nowMs,
      thresholds,
    );
    assert.deepEqual(after, {
      type: "trigger_delegated_stall",
      kind: "delegated_no_first_progress",
      elapsedMs: 10 * MINUTE_MS,
    });
  });

  it("triggers delegated_no_progress after 15 minutes since the latest progress item", () => {
    const before = evaluateStallWatchdogCandidate(
      makeCandidate({
        progressItemCount: 3,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 14 * MINUTE_MS),
      }),
      nowMs,
      thresholds,
    );
    assert.equal(before?.type, "wait");

    const after = evaluateStallWatchdogCandidate(
      makeCandidate({
        progressItemCount: 3,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 15 * MINUTE_MS),
      }),
      nowMs,
      thresholds,
    );
    assert.deepEqual(after, {
      type: "trigger_delegated_stall",
      kind: "delegated_no_progress",
      elapsedMs: 15 * MINUTE_MS,
    });
  });

  it("triggers run_idle_nudge after 20 minutes of silence on a non-delegated run", () => {
    const candidate = makeCandidate({
      isDelegatedTask: false,
      delegatedParentThreadId: null,
      delegatedTaskId: null,
      delegatedTaskTitle: null,
      progressItemCount: 2,
      lastProgressAt: DateTime.makeUnsafe(nowMs - 20 * MINUTE_MS),
    });
    const decision = evaluateStallWatchdogCandidate(candidate, nowMs, thresholds);
    assert.deepEqual(decision, {
      type: "trigger_run_idle_nudge",
      elapsedMs: 20 * MINUTE_MS,
    });
  });

  it("does not fire on runs waiting on pending user approval or input", () => {
    const decision = evaluateStallWatchdogCandidate(
      makeCandidate({
        isDelegatedTask: false,
        delegatedParentThreadId: null,
        runStartedAt: DateTime.makeUnsafe(nowMs - 45 * MINUTE_MS),
        hasPendingRuntimeRequest: true,
      }),
      nowMs,
      thresholds,
    );
    assert.isNull(decision);
  });

  it("triggers delegated_no_first_progress on cross-environment delegated tasks (delegatedFrom set, local parent null)", () => {
    const decision = evaluateStallWatchdogCandidate(
      makeCandidate({
        isDelegatedTask: true,
        delegatedParentThreadId: null,
        runStatus: "preparing",
        runStartedAt: null,
        runRequestedAt: DateTime.makeUnsafe(nowMs - 10 * MINUTE_MS),
      }),
      nowMs,
      thresholds,
    );
    assert.deepEqual(decision, {
      type: "trigger_delegated_stall",
      kind: "delegated_no_first_progress",
      elapsedMs: 10 * MINUTE_MS,
    });
  });

  it("clears stallState once fresh progress arrives after detection", () => {
    const decision = evaluateStallWatchdogCandidate(
      makeCandidate({
        stallState: {
          runId: RunId.make("run:1"),
          kind: "run_idle",
          detectedAt: "2026-12-06T19:55:00.000Z",
          nudgeCount: 1,
        },
        progressItemCount: 4,
        lastProgressAt: DateTime.makeUnsafe(Date.parse("2026-12-06T19:56:00.000Z")),
      }),
      nowMs,
      thresholds,
    );
    assert.deepEqual(decision, { type: "clear_stall" });
  });

  it("extends the idle threshold to 90m for runs legitimately waiting on background work (AND-2487)", () => {
    const waitingCases: ReadonlyArray<Partial<ProjectionStore.ProjectionStallWatchdogCandidate>> = [
      { runStatus: "waiting" },
      { hasPendingBackgroundTasks: true },
      { blockedOnThreadWait: true },
      {
        progressItemCount: 3,
        latestAssistantText:
          "Waiting on the Colab ModernBERT training run to finish before scoring.",
      },
    ];
    for (const overrides of waitingCases) {
      const at25m = makeCandidate({
        isDelegatedTask: false,
        delegatedParentThreadId: null,
        delegatedTaskId: null,
        delegatedTaskTitle: null,
        progressItemCount: 2,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 25 * MINUTE_MS),
        ...overrides,
      });
      assert.isTrue(isRunWaitingOnBackgroundWork(at25m));
      const decision25 = evaluateStallWatchdogCandidate(at25m, nowMs, thresholds);
      assert.equal(decision25?.type, "wait");

      const at90m = {
        ...at25m,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 90 * MINUTE_MS),
      };
      const decision90 = evaluateStallWatchdogCandidate(at90m, nowMs, thresholds);
      assert.deepEqual(decision90, {
        type: "trigger_run_idle_nudge",
        elapsedMs: 90 * MINUTE_MS,
      });
    }
  });
});

describe("buildDelegatedStallFallbackCommand & notices", () => {
  it("re-routes stalled delegated tasks via the configured subscription ladder before free OpenCode, and formats a one-line parent notice", () => {
    const codexGmail = makeProvider({
      instanceId: "codex-gmail",
      driver: "codex",
      displayName: "Codex — gmail",
      models: ["gpt-6.2-sol"],
      usedPercent: 100,
    });
    const opencode = makeProvider({
      instanceId: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      models: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
    });
    const claude = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      models: ["claude-sonnet-5-5"],
      usedPercent: 20,
    });
    const candidate = makeCandidate();
    const stallState = {
      runId: candidate.runId,
      kind: "delegated_no_first_progress" as const,
      detectedAt: "2026-12-06T20:00:00.000Z",
      reroutePending: true,
    };
    const reroute = buildDelegatedStallFallbackCommand({
      candidate,
      stallState,
      nowMs,
      providers: [codexGmail, opencode, claude],
      settings: {
        ...testSettings,
        fallbackModelSelections: [
          { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-5-5" },
        ],
      },
      bridgeBuckets: [
        {
          id: "opencode-go:free",
          seat: "opencode-go",
          providerInstanceId: "opencode",
          funding: "F0",
          status: "available",
          remainingPercent: 100,
          models: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
          blockers: [],
        },
        {
          id: "claude-main",
          seat: "claude-main",
          providerInstanceId: "claudeAgent",
          funding: "F2",
          status: "available",
          remainingPercent: 80,
          models: ["claude-sonnet-5-5"],
          blockers: [],
        },
      ],
    });
    assert.isNotNull(reroute);
    // 2026-12-20: a Codex child never climbs onto the Claude subscription; the free bridge takes it.
    assert.equal(reroute!.command.modelSelection?.instanceId, ProviderInstanceId.make("opencode"));
    assert.match(reroute!.command.modelSelection?.model ?? "", /^opencode\//);
    assert.equal(reroute!.command.manualContinuationOfRunId, candidate.runId);
    assert.deepEqual(reroute!.command.dispatchMode, { type: "start_immediately" });

    const notice = buildDelegatedStallParentNotice({
      taskTitle: candidate.delegatedTaskTitle!,
      sourceLabel: reroute!.sourceLabel,
      stallKind: stallState.kind,
      elapsedMs: 11 * MINUTE_MS,
      reroutedTo: { label: reroute!.targetLabel, model: reroute!.targetModel },
    });
    assert.isFalse(notice.includes("\n"));
    assert.include(notice, "Check Chrome autofill");
    assert.include(notice, reroute!.targetModel);
    assert.notInclude(notice, "claude-sonnet-5-5");
  });

  it("builds a restart_active nudge turn for an idle run", () => {
    const candidate = makeCandidate({
      delegatedParentThreadId: null,
      runId: RunId.make("run:idle"),
    });
    const cmd = buildRunIdleNudgeCommand({ candidate, elapsedMs: 20 * MINUTE_MS });
    assert.equal(cmd.type, "message.dispatch");
    assert.deepEqual(cmd.dispatchMode, { type: "restart_active", targetRunId: candidate.runId });
    assert.include(cmd.text, "20m");
    assert.include(cmd.text, "report failure");
  });
});

it.effect(
  "worker cancels a stalled delegated task, re-routes to free OpenCode, and notifies parent in one line",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched: Array<OrchestrationV2Command> = [];
      const notices: Array<{ readonly threadId: ThreadId; readonly message: string }> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

      let currentCandidate = makeCandidate({
        runStartedAt: DateTime.makeUnsafe(nowMs - 11 * MINUTE_MS),
        runRequestedAt: DateTime.makeUnsafe(nowMs - 11 * MINUTE_MS),
      });
      let currentRunStatus: "running" | "interrupted" = "running";

      const codexGmail = makeProvider({
        instanceId: "codex-gmail",
        driver: "codex",
        displayName: "Codex — gmail",
        models: ["gpt-6.2-sol"],
        usedPercent: 100,
      });
      const opencode = makeProvider({
        instanceId: "opencode",
        driver: "opencode",
        displayName: "OpenCode",
        models: ["opencode/deepseek-v4.1-flash-free"],
      });

      const layer = StallWatchdogWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getStallWatchdogCandidates: () => Effect.succeed([currentCandidate]),
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: currentCandidate.runId,
                      providerInstanceId: currentCandidate.modelSelection.instanceId,
                      status: currentRunStatus,
                    },
                  ],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  if (
                    command.type === "thread.metadata.update" &&
                    command.stallState !== undefined
                  ) {
                    currentCandidate = { ...currentCandidate, stallState: command.stallState };
                  }
                  if (command.type === "run.interrupt") {
                    currentRunStatus = "interrupted";
                    currentCandidate = { ...currentCandidate, runStatus: "interrupted" };
                  }
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              appendSystemNotice: (input) =>
                Effect.sync(() => {
                  notices.push({ threadId: input.threadId, message: input.message });
                }),
              finalizeDelegatedChild: () => Effect.void,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(testSettings),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexGmail, opencode]),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () =>
                Effect.succeed([
                  {
                    id: "opencode-go:free",
                    seat: "opencode-go",
                    providerInstanceId: "opencode",
                    funding: "F0",
                    status: "available",
                    remainingPercent: 100,
                    models: ["opencode/deepseek-v4.1-flash-free"],
                    blockers: [],
                  },
                ]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(dispatched.some((cmd) => cmd.type === "run.interrupt"));
        const fallback = dispatched.find(
          (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
            cmd.type === "message.dispatch",
        );
        assert.isDefined(fallback);
        assert.equal(fallback!.modelSelection?.instanceId, ProviderInstanceId.make("opencode"));
        assert.equal(fallback!.modelSelection?.model, "opencode/deepseek-v4.1-flash-free");
        assert.equal(notices.length, 1);
        assert.equal(notices[0]!.threadId, ThreadId.make("thread:parent"));
        assert.include(notices[0]!.message, "re-routed to OpenCode");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "worker routes idle nudge onto a fallback seat when the current seat is exhausted (AND-2487)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched: Array<OrchestrationV2Command> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

      let currentCandidate = makeCandidate({
        id: ThreadId.make("thread:idle-empty-seat"),
        isDelegatedTask: false,
        delegatedParentThreadId: null,
        delegatedTaskId: null,
        delegatedTaskTitle: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        runId: RunId.make("run:idle-20"),
        progressItemCount: 2,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 25 * MINUTE_MS),
      });

      const emptyNeon = makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity — personal",
        models: ["gemini-4-neon"],
        usedPercent: 100,
      });
      const healthyOpus = makeProvider({
        instanceId: "antigravity-icloud",
        driver: "antigravity",
        displayName: "Antigravity iCloud (Opus on the Google pool)",
        models: ["claude-opus-5-5"],
        usedPercent: 25,
      });

      const settingsWithFallback = {
        ...testSettings,
        providerInstances: {
          ...testSettings.providerInstances,
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
          },
          [ProviderInstanceId.make("antigravity-icloud")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
          },
        },
        fallbackModelSelections: [
          {
            instanceId: ProviderInstanceId.make("antigravity-icloud"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "xhigh" }],
          },
        ],
      };

      assert.isTrue(
        isCurrentSeatUnavailableForNudge({
          candidate: currentCandidate,
          nowMs,
          providers: [emptyNeon, healthyOpus],
        }),
      );
      const planned = buildRunIdleNudgeFallbackCommand({
        candidate: currentCandidate,
        elapsedMs: 25 * MINUTE_MS,
        nowMs,
        providers: [emptyNeon, healthyOpus],
        settings: settingsWithFallback,
      });
      assert.isNotNull(planned);
      assert.equal(
        planned!.command.modelSelection?.instanceId,
        ProviderInstanceId.make("antigravity-icloud"),
      );
      assert.equal(planned!.command.modelSelection?.model, "claude-opus-5-5");

      const layer = StallWatchdogWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getStallWatchdogCandidates: () => Effect.succeed([currentCandidate]),
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: currentCandidate.runId,
                      providerInstanceId: currentCandidate.modelSelection.instanceId,
                      status: "running",
                    },
                  ],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                  if (
                    command.type === "thread.metadata.update" &&
                    command.stallState !== undefined
                  ) {
                    currentCandidate = { ...currentCandidate, stallState: command.stallState };
                  }
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              appendSystemNotice: () => Effect.void,
              finalizeDelegatedChild: () => Effect.void,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(settingsWithFallback),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([emptyNeon, healthyOpus]),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () => Effect.succeed([]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(dispatched.some((cmd) => cmd.type === "run.interrupt"));
        const fallback = dispatched.find(
          (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
            cmd.type === "message.dispatch",
        );
        assert.isDefined(fallback);
        assert.equal(fallback!.modelSelection?.instanceId, ProviderInstanceId.make("antigravity-icloud"));
        assert.equal(fallback!.modelSelection?.model, "claude-opus-5-5");
        assert.equal(fallback!.manualContinuationOfRunId, currentCandidate.runId);
        assert.deepEqual(fallback!.dispatchMode, { type: "start_immediately" });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "worker skips interrupting an idle run when current seat is exhausted and no fallback has capacity (AND-2487)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched: Array<OrchestrationV2Command> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

      const currentCandidate = makeCandidate({
        id: ThreadId.make("thread:idle-no-fallback"),
        isDelegatedTask: false,
        delegatedParentThreadId: null,
        delegatedTaskId: null,
        delegatedTaskTitle: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        runId: RunId.make("run:idle-21"),
        progressItemCount: 2,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 25 * MINUTE_MS),
      });

      const emptyNeon = makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity — personal",
        models: ["gemini-4-neon"],
        usedPercent: 100,
      });

      const layer = StallWatchdogWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getStallWatchdogCandidates: () => Effect.succeed([currentCandidate]),
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: currentCandidate.runId,
                      providerInstanceId: currentCandidate.modelSelection.instanceId,
                      status: "running",
                    },
                  ],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as OrchestrationV2Command);
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              appendSystemNotice: () => Effect.void,
              finalizeDelegatedChild: () => Effect.void,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...testSettings,
                providerInstances: {
                  [ProviderInstanceId.make("antigravity")]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                },
                fallbackModelSelection: null,
                fallbackModelSelections: [],
              }),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([emptyNeon]),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () => Effect.succeed([]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        assert.isFalse(dispatched.some((cmd) => cmd.type === "run.interrupt"));
        assert.isFalse(dispatched.some((cmd) => cmd.type === "message.dispatch"));
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "worker falls back when restart_active and same-seat start_immediately are both refused (AND-2487)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched: Array<OrchestrationV2Command> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

      let currentCandidate = makeCandidate({
        id: ThreadId.make("thread:idle-runtime-refused"),
        isDelegatedTask: false,
        delegatedParentThreadId: null,
        delegatedTaskId: null,
        delegatedTaskTitle: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        runId: RunId.make("run:idle-22"),
        progressItemCount: 2,
        lastProgressAt: DateTime.makeUnsafe(nowMs - 25 * MINUTE_MS),
      });

      const staleOkNeon = makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity — personal",
        models: ["gemini-4-neon"],
        usedPercent: 85,
      });
      const healthyOpus = makeProvider({
        instanceId: "antigravity-icloud",
        driver: "antigravity",
        displayName: "Antigravity iCloud (Opus on the Google pool)",
        models: ["claude-opus-5-5"],
        usedPercent: 25,
      });

      const settingsWithFallback = {
        ...testSettings,
        providerInstances: {
          ...testSettings.providerInstances,
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
          },
          [ProviderInstanceId.make("antigravity-icloud")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
          },
        },
        fallbackModelSelections: [
          {
            instanceId: ProviderInstanceId.make("antigravity-icloud"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "xhigh" }],
          },
        ],
      };

      const layer = StallWatchdogWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getStallWatchdogCandidates: () => Effect.succeed([currentCandidate]),
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: currentCandidate.runId,
                      providerInstanceId: currentCandidate.modelSelection.instanceId,
                      status: "running",
                    },
                  ],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) => {
                dispatched.push(command as OrchestrationV2Command);
                if (
                  command.type === "message.dispatch" &&
                  (command.modelSelection === undefined ||
                    command.modelSelection.instanceId === ProviderInstanceId.make("antigravity"))
                ) {
                  return Effect.fail(new Error("seat rejected by admission") as never);
                }
                if (command.type === "thread.metadata.update" && command.stallState !== undefined) {
                  currentCandidate = { ...currentCandidate, stallState: command.stallState };
                }
                return Effect.void as never;
              },
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              appendSystemNotice: () => Effect.void,
              finalizeDelegatedChild: () => Effect.void,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(settingsWithFallback),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([staleOkNeon, healthyOpus]),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () => Effect.succeed([]),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 seconds");
        const fallback = dispatched.find(
          (cmd): cmd is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> =>
            cmd.type === "message.dispatch" &&
            cmd.modelSelection?.instanceId === ProviderInstanceId.make("antigravity-icloud"),
        );
        assert.isDefined(fallback);
        assert.equal(fallback!.modelSelection?.model, "claude-opus-5-5");
        assert.equal(fallback!.manualContinuationOfRunId, currentCandidate.runId);
      }).pipe(Effect.provide(layer));
    }),
);
