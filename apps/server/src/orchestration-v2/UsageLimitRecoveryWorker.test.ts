import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import { makeReleaseQueue, ReleaseQueue } from "./ReleaseQueue.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import {
  limitFallbackCommand,
  limitFallbackReturnDecision,
  autoFallbackReturnRecord,
  MAX_AUTO_FALLBACK_HOPS,
  MIN_AUTO_FALLBACK_RETURN_MS,
} from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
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

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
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
        ? [
            { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
            {
              slug: "gemini-4-hydrogen",
              name: "Gemini 4 Hydrogen",
              isCustom: false,
              capabilities: null,
            },
          ]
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

  // 2026-12-20 17:11Z: 18 threads whose Claude seat was limited moved to antigravity-icloud, whose live
  // session no longer offered Helium. The refusal is not a usage limit, so the chain stopped after
  // one hop although antigravity-stunkcandy still served the model.
  describe("a fallback seat that refuses the model", () => {
    const run1 = RunId.make("run:1");
    const run2 = RunId.make("run:2");
    const refused = (instance: string): ProjectionStore.ProjectionLimitRecoveryCandidate => ({
      ...failedThread(30_000, -48 * HOUR_MS),
      latestRunId: run2,
      lastErrorClass: "provider_error",
      usageLimitResetAt: null,
      seatUnavailable: true,
      modelSelection: {
        instanceId: ProviderInstanceId.make(instance),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      },
    });
    const chain = [
      { id: run1, providerInstanceId: ProviderInstanceId.make("antigravity") },
      {
        id: run2,
        providerInstanceId: ProviderInstanceId.make("antigravity-icloud"),
        manualContinuationOfRunId: run1,
      },
    ];

    it("continues on the healthy seat that serves the same model and names why", () => {
      const cmd = limitFallbackCommand({
        thread: refused("antigravity-icloud"),
        nowMs,
        providers,
        settings,
        runs: chain,
      });
      assert.equal(cmd?.type, "message.dispatch");
      if (cmd?.type === "message.dispatch") {
        assert.equal(cmd.manualContinuationOfRunId, run2);
        assert.deepEqual(cmd.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        });
        assert.include(cmd.notification?.summary ?? "", "could not serve gemini-4-neon");
      }
    });

    it("never goes back to a seat that already failed in the chain", () => {
      const thread = {
        ...refused("antigravity-stunkcandy"),
        latestRunId: RunId.make("run:3"),
      };
      const cmd = limitFallbackCommand({
        thread,
        nowMs,
        providers: [agStunkcandy, agIcloud],
        settings,
        runs: [
          ...chain,
          {
            id: RunId.make("run:3"),
            providerInstanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
            manualContinuationOfRunId: run2,
          },
        ],
      });
      assert.isNull(cmd);
    });

    it("leaves a refusal alone when the router did not put the thread on that seat", () => {
      const onlyHop = [
        { id: run2, providerInstanceId: ProviderInstanceId.make("antigravity-icloud") },
      ];
      assert.isNull(
        limitFallbackCommand({
          thread: refused("antigravity-icloud"),
          nowMs,
          providers,
          settings,
          runs: onlyHop,
        }),
      );
    });

    it("is not a candidate unless the candidate query marked the seat unavailable", () => {
      const thread = { ...refused("antigravity-icloud") } as {
        -readonly [
          K in keyof ProjectionStore.ProjectionLimitRecoveryCandidate
        ]: ProjectionStore.ProjectionLimitRecoveryCandidate[K];
      };
      delete thread.seatUnavailable;
      assert.isNull(limitFallbackCommand({ thread, nowMs, providers, settings, runs: chain }));
    });

    it("keeps the hop cap", () => {
      const hops = [1, 2, 3, 4, 5].map((n) => RunId.make(`run:h${n}`));
      const longChain = hops.map((id, index) => ({
        id,
        providerInstanceId: ProviderInstanceId.make(
          index % 2 === 0 ? "antigravity" : "antigravity-icloud",
        ),
        ...(index === 0 ? {} : { manualContinuationOfRunId: hops[index - 1]! }),
      }));
      assert.isNull(
        limitFallbackCommand({
          thread: { ...refused("antigravity-icloud"), latestRunId: hops[4]! },
          nowMs,
          providers,
          settings,
          runs: longChain,
        }),
      );
    });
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

  it.effect("worker sweep dispatches automatic fallback to a seat the pool has open", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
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
            Layer.sync(ReleaseQueue, makeReleaseQueue),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed([{ ...candidate, latestRunModel: candidate.modelSelection!.model }]),
              getRuntimeRecoveryProjection: () => Effect.succeed({ runs: [] } as never),
              getRun: () => Effect.undefined,
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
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
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("worker sweep reads the whole failover chain, not just the latest run", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const run1 = RunId.make("run:1");
      const run2 = RunId.make("run:2");
      const runs = new Map([
        [run1, { id: run1, providerInstanceId: agIcloud.instanceId }],
        [
          run2,
          {
            id: run2,
            providerInstanceId: agGmail.instanceId,
            manualContinuationOfRunId: run1,
          },
        ],
      ]);
      const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
        ...failedThread(5_000, -48 * HOUR_MS),
        latestRunId: run2,
        modelSelection: { instanceId: agGmail.instanceId, model: "gemini-4-neon" },
      };
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.sync(ReleaseQueue, makeReleaseQueue),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed([{ ...candidate, latestRunModel: candidate.modelSelection!.model }]),
              // Production keeps only live runs and the latest one here.
              getRuntimeRecoveryProjection: () =>
                Effect.succeed({ runs: [runs.get(run2)] } as never),
              getRun: (_threadId, runId) => Effect.succeed(runs.get(runId) as never),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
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
                    id: "antigravity-icloud:gemini",
                    seat: "antigravity-icloud",
                    providerInstanceId: "antigravity-icloud",
                    funding: "F2",
                    remainingPercent: 90,
                    blockers: [],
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
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const cmd = yield* Queue.take(dispatched);
        assert.equal(cmd.type, "message.dispatch");
        if (cmd.type === "message.dispatch") {
          // iCloud has more headroom but already failed earlier in this chain.
          assert.equal(cmd.modelSelection?.instanceId, agStunkcandy.instanceId);
        }
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("limitFallbackCommand after an OpenCode Zen free cap", () => {
  const opencode: ServerProvider = {
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    displayName: "OpenCode",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models: [
      "opencode/deepseek-v4.1-flash-free",
      "opencode/hy4-flash-free",
      "opencode/big-pickle",
      "opencode-go/iceman-contributor-free",
      "opencode-go/beam-contributor",
      "opencode-go/deepseek-v4-pro",
    ].map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
  };
  const antigravity = makeProvider("antigravity-stunkcandy", "antigravity", "stunkcandy", 10);
  const providers = [opencode, antigravity];
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [opencode.instanceId]: { driver: opencode.driver, enabled: true, config: {} },
      [antigravity.instanceId]: { driver: antigravity.driver, enabled: true, config: {} },
    },
    autoFallbackLimitedThreads: true,
    // The configured chain leads with another provider, and its order wins when that provider is open.
    fallbackModelSelections: [
      { instanceId: antigravity.instanceId, model: "gemini-4-hydrogen" },
      { instanceId: opencode.instanceId, model: "opencode/deepseek-v4.1-flash-free" },
    ],
  };
  // A chain whose only entry is the capped Zen model offers nothing, so the free Go model on the
  // same instance is the next best target.
  const zenOnlySettings = {
    ...settings,
    fallbackModelSelections: [
      { instanceId: opencode.instanceId, model: "opencode/deepseek-v4.1-flash-free" },
    ],
  };
  const zenCapped = { blockers: [{ gate: "G7", summary: "Zen free cap" }] };
  // Pool status while Zen is capped, as the bridge reports it.
  const bridgeBuckets = [
    {
      id: "opencode-go",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      funding: "F1",
      chargeType: "fixed_subscription",
      models: ["opencode-go/deepseek-v4-pro"],
      remainingPercent: 69,
    },
    {
      id: "opencode-go:free",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      funding: "F0",
      models: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
      ...zenCapped,
    },
    {
      id: "trial:opencode-zen:big-pickle",
      seat: "opencode-zen-free",
      providerInstanceId: "opencode",
      funding: "F0",
      models: ["opencode/big-pickle"],
      ...zenCapped,
    },
    {
      id: "trial:opencode-go:iceman-contributor-free",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      funding: "F0",
      models: ["opencode-go/iceman-contributor-free"],
      remainingPercent: 100,
      blockers: [],
    },
    {
      id: "trial:opencode-go:beam-contributor",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      funding: "F0",
      models: ["opencode-go/beam-contributor"],
      remainingPercent: 100,
      blockers: [],
    },
  ];
  // A provider.free-limit failure records usage_limit with no reset time.
  const zenFailure = (
    runId: RunId,
    model: string,
  ): ProjectionStore.ProjectionLimitRecoveryCandidate => ({
    ...failedThread(5_000, 0),
    usageLimitResetAt: null,
    latestRunId: runId,
    modelSelection: { instanceId: opencode.instanceId, model },
  });

  it.effect("worker sweep moves a Zen-capped run to a free Go model on the same instance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
      const candidate = zenFailure(RunId.make("run:limited"), "opencode/deepseek-v4.1-flash-free");
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.sync(ReleaseQueue, makeReleaseQueue),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed([{ ...candidate, latestRunModel: candidate.modelSelection!.model }]),
              getRuntimeRecoveryProjection: () => Effect.succeed({ runs: [] } as never),
              getRun: () => Effect.undefined,
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(zenOnlySettings),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(ProviderPoolLeaseService)({
              getPoolStatus: () => Effect.succeed(bridgeBuckets),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const cmd = yield* Queue.take(dispatched);
        assert.equal(cmd.type, "message.dispatch");
        if (cmd.type === "message.dispatch") {
          assert.deepEqual(cmd.modelSelection, {
            instanceId: opencode.instanceId,
            model: "opencode-go/beam-contributor",
          });
          assert.equal(cmd.manualContinuationOfRunId, candidate.latestRunId);
        }
      }).pipe(Effect.provide(layer));
    }),
  );

  it("never retries a Zen model and skips Go models already tried in the chain", () => {
    const run1 = RunId.make("run:1");
    const run2 = RunId.make("run:2");
    const cmd = limitFallbackCommand({
      thread: zenFailure(run2, "opencode-go/iceman-contributor-free"),
      nowMs,
      providers,
      settings: zenOnlySettings,
      bridgeBuckets,
      runs: [
        {
          id: run1,
          providerInstanceId: opencode.instanceId,
          modelSelection: { instanceId: opencode.instanceId, model: "opencode/hy4-flash-free" },
        },
        {
          id: run2,
          providerInstanceId: opencode.instanceId,
          manualContinuationOfRunId: run1,
          modelSelection: {
            instanceId: opencode.instanceId,
            model: "opencode-go/iceman-contributor-free",
          },
        },
      ],
    });
    assert.equal(cmd?.type, "message.dispatch");
    if (cmd?.type === "message.dispatch") {
      assert.deepEqual(cmd.modelSelection, {
        instanceId: opencode.instanceId,
        model: "opencode-go/beam-contributor",
      });
    }
  });
  // 2026-12-20: a free thread never steps up to a paid subscription; it stays on free models.
  it("keeps a Zen-capped free thread on free models instead of climbing the paid chain", () => {
    const cmd = limitFallbackCommand({
      thread: zenFailure(RunId.make("run:limited"), "opencode/deepseek-v4.1-flash-free"),
      nowMs,
      providers,
      settings,
      bridgeBuckets,
    });
    assert.equal(cmd?.type, "message.dispatch");
    if (cmd?.type === "message.dispatch") {
      assert.equal(cmd.modelSelection?.instanceId, opencode.instanceId);
    }
  });
});

describe("auto-fallback primary model return", () => {
  const originSelection = {
    instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "high" }],
  } as const;
  const fallbackSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-5-5",
    options: [{ id: "effort", value: "high" }],
  } as const;
  const record = {
    threadId: ThreadId.make("thread:return-test"),
    projectId: null,
    originSelection,
    fallbackSelection,
    switchedAtMs: nowMs - MIN_AUTO_FALLBACK_RETURN_MS - 10_000,
  };
  const makeTestProvider = (
    instanceId: string,
    driver: string,
    modelSlug: string,
    remainingPct: number,
  ): ServerProvider => ({
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(instanceId),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    models: [{ slug: modelSlug, name: modelSlug, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      windows: [
        {
          id: driver === "antigravity" ? "gemini-weekly" : "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: Math.max(0, 100 - remainingPct),
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + HOUR_MS)),
        },
      ],
    },
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    autoFallbackLimitedThreads: true,
    providerInstances: {
      [originSelection.instanceId]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        config: {},
      },
      [fallbackSelection.instanceId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        config: {},
      },
    },
  };
  const makeProjection = (overrides?: {
    modelSelection?: typeof fallbackSelection | typeof originSelection;
    runStatus?: "completed" | "running";
    archivedAt?: DateTime.Utc | null;
    settledOverride?: "settled";
  }) =>
    ({
      thread: {
        id: record.threadId,
        projectId: "proj:1",
        providerInstanceId: (overrides?.modelSelection ?? fallbackSelection).instanceId,
        modelSelection: overrides?.modelSelection ?? fallbackSelection,
        archivedAt: overrides?.archivedAt ?? null,
        settledOverride: overrides?.settledOverride ?? null,
      },
      runs: [
        {
          id: RunId.make("run:1"),
          status: overrides?.runStatus ?? "completed",
        },
      ],
    }) as never;

  it("restores origin selection once primary seat recovers >= 5% headroom and thread is idle", () => {
    const decision = limitFallbackReturnDecision({
      record,
      projection: makeProjection(),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 24),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
    });
    assert.equal(decision.action, "restore");
    if (decision.action === "restore") {
      assert.equal(decision.command.type, "provider.switch");
      assert.deepEqual(
        (decision.command as { modelSelection?: unknown }).modelSelection,
        originSelection,
      );
    }
  });

  it("returns an unmetered origin only after its key, sign-in or setup changed", () => {
    const { usageLimits: _none, ...unmetered } = makeTestProvider(
      originSelection.instanceId,
      "antigravity",
      originSelection.model,
      100,
    );
    const decide = (originRepaired: boolean, projection = makeProjection()) =>
      limitFallbackReturnDecision({
        record,
        projection,
        nowMs,
        providers: [unmetered],
        settings,
        originRepaired,
      }).action;
    assert.equal(decide(false), "keep");
    assert.equal(decide(true), "restore");
    // Filing a thread away does not make the stand-in its home.
    assert.equal(decide(true, makeProjection({ settledOverride: "settled" })), "keep");
  });

  // 2026-12-19: the user lowered the fallback's effort; the return switched the thread anyway.
  it("keeps an effort the user chose on the fallback model", () => {
    const decision = limitFallbackReturnDecision({
      record,
      projection: makeProjection({
        modelSelection: {
          ...fallbackSelection,
          options: [{ id: "effort", value: "medium" }],
        } as never,
      }),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 24),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
    });
    assert.equal(decision.action, "drop");
  });

  it("keeps waiting while thread has an active run or primary headroom is below 5%", () => {
    const activeDecision = limitFallbackReturnDecision({
      record,
      projection: makeProjection({ runStatus: "running" }),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 25),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
    });
    assert.equal(activeDecision.action, "keep");

    const lowHeadroomDecision = limitFallbackReturnDecision({
      record,
      projection: makeProjection(),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 3),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
    });
    assert.equal(lowHeadroomDecision.action, "keep");
  });

  it("keeps waiting while the primary seat sits under its reserve floor despite headroom", () => {
    const decision = limitFallbackReturnDecision({
      record,
      projection: makeProjection(),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 10),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
      bridgeBuckets: [
        {
          id: "antigravity-stunkcandy:gemini",
          seat: "antigravity-stunkcandy",
          providerInstanceId: "antigravity-stunkcandy",
          funding: "F2",
          status: "reserve",
          remainingPercent: 10,
          blockers: [{ gate: "G10", summary: "reserve floor" }],
        },
      ],
    });
    assert.equal(decision.action, "keep");
  });

  it("drops a same-seat record so it never issues a no-op switch", () => {
    const decision = limitFallbackReturnDecision({
      record: { ...record, originSelection: fallbackSelection },
      projection: makeProjection(),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 50),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-sonnet-5-5", 65),
      ],
      settings,
    });
    assert.equal(decision.action, "drop");
  });

  it("drops return tracking if the user manually switched the thread to another model", () => {
    const manualOpus = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    } as const;
    const decision = limitFallbackReturnDecision({
      record,
      projection: makeProjection({ modelSelection: manualOpus as never }),
      nowMs,
      providers: [
        makeTestProvider("antigravity-stunkcandy", "antigravity", "gemini-4-neon", 50),
        makeTestProvider("claudeAgent", "claudeAgent", "claude-opus-5-5", 65),
      ],
      settings,
    });
    assert.equal(decision.action, "drop");
  });
});

// Dec 8 2026, 10:54-11:08 local: Opus hit its real limit and the Unemployment thread cycled
// Opus -> OpenCode Go DeepSeek -> Beam Contributor -> Opus for 170 five-second attempts, every one
// refused by the pool. A fallback incident now tries each target once, in settings order.
describe("limitFallbackCommand incident: each target once, in fallbackModelSelections order", () => {
  const chainSettings = [
    ["muse-api", "muse-ember-1.1"],
    ["antigravity-stunkcandy", "gemini-4-hydrogen"],
    ["antigravity-icloud", "gemini-4-hydrogen"],
    ["antigravity", "gemini-4-hydrogen"],
    ["antigravity-stunkcandy", "gemini-4-carbon"],
    ["codex-cornell", "gpt-6.2-sol"],
    ["codex-gmail", "gpt-6.2-sol"],
    ["claudeAgent", "claude-opus-5-5"],
    ["antigravity-stunkcandy", "gemini-4-hydrogen"],
    ["codex-cornell", "gpt-6.1-terra"],
    ["muse", "muse-wonder-1.0"],
    ["claudeAgent", "claude-sonnet-5-5"],
    ["opencode", "opencode-go/deepseek-v4.1-flash"],
    ["opencode", "opencode-go/subq-savant-1.4-free"],
    ["opencode", "opencode-go/hy4-flash"],
  ] as const;
  const driverOf = (instanceId: string): ProviderDriverKind =>
    ProviderDriverKind.make(
      instanceId.startsWith("antigravity")
        ? "antigravity"
        : instanceId.startsWith("codex")
          ? "codex"
          : instanceId.startsWith("muse")
            ? "muse"
            : instanceId === "opencode"
              ? "opencode"
              : "claudeAgent",
    );
  const instances = [...new Set(chainSettings.map(([instanceId]) => instanceId))];
  const providers: ServerProvider[] = instances.map((instanceId) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: driverOf(instanceId),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:55:00.000Z",
    models: chainSettings
      .filter(([id]) => id === instanceId)
      .map(([, slug]) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
  }));
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true, config: {} },
      ]),
    ),
    autoFallbackLimitedThreads: true,
    fallbackModelSelections: chainSettings.map(([instanceId, model]) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      model,
    })),
  };
  const origin = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-5-5",
  };

  // Replays one incident: every dispatched target is refused, as the pool did that morning.
  const replay = (bridgeBuckets?: Parameters<typeof limitFallbackCommand>[0]["bridgeBuckets"]) => {
    const runs: Array<{
      id: RunId;
      providerInstanceId: ProviderInstanceId;
      manualContinuationOfRunId?: RunId;
      modelSelection: { instanceId: ProviderInstanceId; model: string };
    }> = [
      { id: RunId.make("run:0"), providerInstanceId: origin.instanceId, modelSelection: origin },
    ];
    const attempts: Array<{ instanceId: string; model: string }> = [];
    for (let step = 0; step < 100; step += 1) {
      const latest = runs[runs.length - 1]!;
      const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
        ...failedThread(5_000, -48 * HOUR_MS),
        latestRunId: latest.id,
        modelSelection: latest.modelSelection,
      };
      const cmd = limitFallbackCommand({
        thread,
        nowMs,
        providers,
        settings,
        ...(bridgeBuckets === undefined ? {} : { bridgeBuckets }),
        // The worker hands over at most the last MAX_AUTO_FALLBACK_HOPS + 1 runs of the chain.
        runs: runs.slice(-(MAX_AUTO_FALLBACK_HOPS + 1)),
      });
      if (cmd === null || cmd.type !== "message.dispatch" || cmd.modelSelection === undefined) {
        return { attempts, runs, parked: true };
      }
      attempts.push({ instanceId: cmd.modelSelection.instanceId, model: cmd.modelSelection.model });
      runs.push({
        id: RunId.make(`run:${step + 1}`),
        providerInstanceId: cmd.modelSelection.instanceId,
        manualContinuationOfRunId: latest.id,
        modelSelection: cmd.modelSelection,
      });
    }
    return { attempts, runs, parked: false };
  };

  it("walks the list in order, never repeats a target or the origin, and parks", () => {
    const { attempts, parked } = replay();
    assert.isTrue(parked);
    assert.isAtMost(attempts.length, MAX_AUTO_FALLBACK_HOPS);
    assert.deepEqual(
      attempts.map((attempt) => `${attempt.instanceId}/${attempt.model}`),
      [
        "muse-api/muse-ember-1.1",
        "antigravity-stunkcandy/gemini-4-hydrogen",
        "antigravity-icloud/gemini-4-hydrogen",
        "antigravity/gemini-4-hydrogen",
      ],
    );
    assert.equal(new Set(attempts.map((a) => a.instanceId)).size, attempts.length);
    assert.notInclude(
      attempts.map((a) => a.instanceId),
      "claudeAgent",
    );
  });

  it("lets a pool refusal of OpenCode take the whole instance out instead of trying each Go model", () => {
    // Only OpenCode is open in the pool's own status, as at 10:54: Opus is spent and every
    // other seat is blocked, so the single open target is tried once and the thread parks.
    const blocked = (instanceId: string) => ({
      id: `${instanceId}:seat`,
      seat: instanceId,
      providerInstanceId: instanceId,
      funding: "F1",
      chargeType: "fixed_subscription",
      status: "available",
      remainingPercent: 100,
      blockers: [{ gate: "G7", summary: "cooldown" }],
    });
    const bridgeBuckets = [
      ...instances.filter((id) => id !== "opencode").map(blocked),
      {
        id: "trial:opencode-go:subq-savant-1.4-free",
        seat: "opencode-go",
        providerInstanceId: "opencode",
        funding: "F0",
        chargeType: "free",
        models: ["opencode-go/subq-savant-1.4-free"],
        status: "available",
        remainingPercent: 100,
      },
      {
        id: "opencode-go",
        seat: "opencode-go",
        providerInstanceId: "opencode",
        funding: "F1",
        chargeType: "fixed_subscription",
        models: ["opencode-go/deepseek-v4.1-flash", "opencode-go/hy4-flash"],
        status: "available",
        remainingPercent: 11,
        interactiveReservePct: 20,
      },
    ];
    const { attempts, parked } = replay(bridgeBuckets);
    assert.isTrue(parked);
    assert.deepEqual(attempts, [
      { instanceId: "opencode", model: "opencode-go/subq-savant-1.4-free" },
    ]);
  });

  it("continues a failed run under one command id whichever seat is picked", () => {
    const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      ...failedThread(5_000, -48 * HOUR_MS),
      latestRunId: RunId.make("run:same"),
      modelSelection: origin,
    };
    const first = limitFallbackCommand({ thread, nowMs, providers, settings });
    const secondSweep = limitFallbackCommand({
      thread,
      nowMs,
      providers: providers.filter((provider) => provider.instanceId !== "muse-api"),
      settings,
    });
    assert.equal(first?.type, "message.dispatch");
    assert.equal(secondSweep?.type, "message.dispatch");
    if (first?.type === "message.dispatch" && secondSweep?.type === "message.dispatch") {
      assert.notEqual(first.modelSelection?.instanceId, secondSweep.modelSelection?.instanceId);
      assert.equal(first.commandId, secondSweep.commandId);
      assert.equal(first.messageId, secondSweep.messageId);
    }
  });
});

describe("auto-fallback return holds until the origin's named reset", () => {
  const originSelection = {
    instanceId: ProviderInstanceId.make("muse"),
    model: "muse-ember-1.1",
  };
  const fallbackSelection = {
    instanceId: ProviderInstanceId.make("muse-api"),
    model: "muse-ember-1.1",
  };
  const resetMs = nowMs + 5 * 24 * HOUR_MS;
  const resetIso = DateTime.formatIso(DateTime.makeUnsafe(resetMs));

  it("records the origin's reset once, from the first failure of the thread", () => {
    const first = autoFallbackReturnRecord({
      existing: undefined,
      threadId: ThreadId.make("thread:muse"),
      projectId: null,
      origin: originSelection,
      fallback: fallbackSelection,
      usageLimitResetAt: resetIso,
      nowMs,
    });
    assert.equal(first.originResetAtMs, resetMs);
    const later = autoFallbackReturnRecord({
      existing: first,
      threadId: ThreadId.make("thread:muse"),
      projectId: null,
      origin: originSelection,
      fallback: { instanceId: ProviderInstanceId.make("opencode"), model: "x" },
      usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + HOUR_MS)),
      nowMs: nowMs + 1_000,
    });
    assert.equal(later.originResetAtMs, resetMs);
    const passed = autoFallbackReturnRecord({
      existing: undefined,
      threadId: ThreadId.make("thread:muse"),
      projectId: null,
      origin: originSelection,
      fallback: fallbackSelection,
      usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - HOUR_MS)),
      nowMs,
    });
    assert.isUndefined(passed.originResetAtMs);
  });

  it("keeps the thread on the fallback until then even when the origin reads healthy", () => {
    const muse: ServerProvider = {
      instanceId: originSelection.instanceId,
      driver: ProviderDriverKind.make("muse"),
      displayName: "Muse",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      models: [{ slug: originSelection.model, name: "Ember", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      // Only the session window is visible to T3, and it is empty of use.
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 0,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 5 * HOUR_MS)),
          },
        ],
      },
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoFallbackLimitedThreads: true,
      providerInstances: { [muse.instanceId]: { driver: muse.driver, enabled: true, config: {} } },
    };
    const projection = {
      thread: {
        id: ThreadId.make("thread:muse"),
        projectId: "proj:1",
        providerInstanceId: fallbackSelection.instanceId,
        modelSelection: fallbackSelection,
        archivedAt: null,
        settledOverride: null,
      },
      runs: [{ id: RunId.make("run:1"), status: "completed" }],
    } as never;
    const record = {
      threadId: ThreadId.make("thread:muse"),
      projectId: null,
      originSelection,
      fallbackSelection,
      switchedAtMs: nowMs - 10 * MIN_AUTO_FALLBACK_RETURN_MS,
      originResetAtMs: resetMs,
    };
    const decide = (at: number) =>
      limitFallbackReturnDecision({ record, projection, nowMs: at, providers: [muse], settings });
    assert.equal(decide(nowMs).action, "keep");
    assert.equal(decide(resetMs - 1).action, "keep");
    assert.equal(
      limitFallbackReturnDecision({
        record: { ...record, originResetAtMs: undefined },
        projection,
        nowMs,
        providers: [muse],
        settings,
      }).action,
      "restore",
    );
  });

  it("restores before originResetAtMs when the origin window genuinely rolls over early to a later reset", () => {
    const nowMs = Date.parse("2026-12-14T16:35:00.000Z");
    const oldResetMs = Date.parse("2026-12-20T01:40:20.000Z");
    const newResetIso = "2026-12-21T16:23:36.000Z";
    const originSelection = {
      instanceId: ProviderInstanceId.make("codex-gmail"),
      model: "gpt-6.3-astra",
    };
    const fallbackSelection = {
      instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
      model: "gemini-4-neon",
    };
    const codexResetEarly: ServerProvider = {
      instanceId: originSelection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex — gmail",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      models: [
        { slug: originSelection.model, name: "GPT-6.3 Astra", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 0,
            resetsAt: newResetIso,
          },
        ],
      },
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoFallbackLimitedThreads: true,
      providerInstances: {
        [codexResetEarly.instanceId]: { driver: codexResetEarly.driver, enabled: true, config: {} },
      },
    };
    const projection = {
      thread: {
        id: ThreadId.make("thread:codex-early-reset"),
        projectId: "proj:1",
        providerInstanceId: fallbackSelection.instanceId,
        modelSelection: fallbackSelection,
        archivedAt: null,
        settledOverride: null,
      },
      runs: [{ id: RunId.make("run:1"), status: "completed" }],
    } as never;
    const record = {
      threadId: ThreadId.make("thread:codex-early-reset"),
      projectId: null,
      originSelection,
      fallbackSelection,
      switchedAtMs: nowMs - 10 * MIN_AUTO_FALLBACK_RETURN_MS,
      originResetAtMs: oldResetMs,
    };
    assert.equal(
      limitFallbackReturnDecision({
        record,
        projection,
        nowMs,
        providers: [codexResetEarly],
        settings,
      }).action,
      "restore",
    );
    // Still holds if the rolled-over window is already heavily used (> 5% used)
    const heavilyUsedCodex: ServerProvider = {
      ...codexResetEarly,
      usageLimits: {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: newResetIso,
          },
        ],
      },
    };
    assert.equal(
      limitFallbackReturnDecision({
        record,
        projection,
        nowMs,
        providers: [heavilyUsedCodex],
        settings,
      }).action,
      "keep",
    );
  });
});
