import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { CommandId, MessageId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { makeScriptedProviderAdapter } from "../../../testkit/McpToolkitSupport.ts";
import { AntigravityProviderCapabilities } from "./AntigravityConfig.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderPoolLeaseService } from "../../orchestration-v2/ProviderPoolAdmission.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as ProviderRegistry from "../ProviderRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { runEvent, turnItemUpdatedEvent } from "../../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "../../orchestration-v2/usageLimitRecovery.ts";

import {
  ERROR_MESSAGE,
  makePartialQuotaReplay,
  PARTIAL_QUOTA_ERROR,
} from "./AntigravityTurnOutcome.testkit.ts";

const originSeat = ProviderInstanceId.make("antigravity");
const siblingSeat = ProviderInstanceId.make("antigravity-stunkcandy");
const secondProviderSeat = ProviderInstanceId.make("codex-gmail");
const originSelection = {
  instanceId: originSeat,
  model: "gemini-4-hydrogen",
  options: [{ id: "thought_level", value: "high" }],
};
const secondProviderSelection = {
  instanceId: secondProviderSeat,
  model: "gpt-6.2-sol",
  options: [{ id: "effort", value: "high" }],
};

function fixtureProvider(
  instanceId: ProviderInstanceId,
  driver: "antigravity" | "codex",
  model: string,
  usedPercent: number,
  resetAt: string,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: resetAt,
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: resetAt,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent, resetsAt: resetAt }],
    },
  };
}

describe("partial Antigravity turn recovery", () => {
  for (const scenario of [
    "sibling",
    "all closed",
    "second provider",
    "pinned",
    "stopped",
    "successor",
    "other work during cooldown",
  ] as const) {
    it.live(`replays the partial turn before reset with ${scenario}`, () =>
      Effect.gen(function* () {
        const { finish } = yield* makePartialQuotaReplay;
        const decoded = yield* finish([[ERROR_MESSAGE, PARTIAL_QUOTA_ERROR]]);
        if (
          decoded === "completed" ||
          decoded?.failure.class !== "usage_limit" ||
          decoded.failure.resetAt == null
        )
          return assert.fail("expected a real native quota failure and reset");
        const { failure } = decoded;
        const resetAt = decoded.failure.resetAt;
        const origin = fixtureProvider(
          originSeat,
          "antigravity",
          originSelection.model,
          100,
          resetAt,
        );
        const sibling = fixtureProvider(
          siblingSeat,
          "antigravity",
          originSelection.model,
          scenario === "all closed" || scenario === "second provider" ? 100 : 20,
          resetAt,
        );
        const secondProvider = fixtureProvider(
          secondProviderSeat,
          "codex",
          secondProviderSelection.model,
          20,
          resetAt,
        );
        const providers =
          scenario === "second provider" ? [origin, sibling, secondProvider] : [origin, sibling];
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          autoFallbackLimitedThreads: true,
          autoResumeLimitedThreads: false,
          quotaWaitQueue: false,
          fallbackModelSelections: scenario === "second provider" ? [secondProviderSelection] : [],
          providerInstances: Object.fromEntries(
            providers.map((provider) => [
              provider.instanceId,
              { driver: provider.driver, enabled: true, config: {} },
            ]),
          ),
        };
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const runtime = ProviderReplayHarness.layerWithRegistry(
          { name: "partial-antigravity-recovery" },
          ProviderAdapterRegistry.layerFromAdapters(
            providers.map((provider) =>
              makeScriptedProviderAdapter({
                instanceId: provider.instanceId,
                driver: provider.driver,
                model: provider.models[0]!.slug,
                cwd,
                capabilities:
                  provider.driver === "antigravity"
                    ? AntigravityProviderCapabilities
                    : CodexProviderCapabilities,
                turns: [],
              }),
            ),
          ),
          { runEffectWorker: false, settings },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sink = yield* EventSink.EventSinkV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("thread:partial-replay");
          const now = yield* DateTime.now;
          const initialSend = (thread: ThreadId, label: string) =>
            ({
              type: "message.dispatch",
              commandId: CommandId.make(label),
              messageId: MessageId.make(label),
              threadId: thread,
              text: "Finish the corrected fixture after checking for partial work.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            }) as const;
          const seedFailed = (thread: ThreadId, blockedResume: boolean) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`create:${thread}`),
                threadId: thread,
                projectId: ProjectId.make("project:partial-replay"),
                title: "Partial quota replay",
                modelSelection: originSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: cwd,
                createdBy: "user",
                creationSource: "web",
              });
              yield* orchestrator.dispatch(initialSend(thread, `initial:${thread}`));
              const run = (yield* orchestrator.getThreadProjection(thread)).runs[0]!;
              const failedAt = DateTime.subtract(now, { seconds: blockedResume ? 120 : 10 });
              const actualFailure = blockedResume
                ? {
                    ...failure,
                    resetAt: DateTime.formatIso(DateTime.subtract(now, { seconds: 60 })),
                  }
                : failure;
              yield* sink.write({
                events: [
                  runEvent(
                    `fail:${thread}`,
                    "run.updated",
                    {
                      ...run,
                      status: "failed",
                      startedAt: failedAt,
                      completedAt: failedAt,
                    },
                    failedAt,
                  ),
                  turnItemUpdatedEvent(
                    `partial:${thread}`,
                    {
                      id: TurnItemId.make(`partial:${thread}`),
                      type: "assistant_message",
                      threadId: thread,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 1,
                      status: "completed",
                      title: null,
                      startedAt: failedAt,
                      completedAt: failedAt,
                      updatedAt: failedAt,
                      messageId: MessageId.make(`partial:${thread}`),
                      text: "Fixture inspection completed. The correction is still pending.",
                      streaming: false,
                    },
                    failedAt,
                  ),
                  turnItemUpdatedEvent(
                    `error:${thread}`,
                    {
                      id: TurnItemId.make(`error:${thread}`),
                      type: "error",
                      threadId: thread,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerThreadId: run.providerThreadId,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 2,
                      status: "failed",
                      title: "Usage limit reached",
                      startedAt: failedAt,
                      completedAt: failedAt,
                      updatedAt: failedAt,
                      failure: actualFailure,
                    },
                    failedAt,
                  ),
                ],
              });
              if (blockedResume) {
                yield* orchestrator.autoArmLimitRecovery({
                  commandId: CommandId.make(`arm:${thread}`),
                  threadId: thread,
                  limitRecovery: {
                    runId: run.id,
                    resetAt: actualFailure.resetAt!,
                    autoResume: true,
                    snooze: false,
                  },
                });
              }
              return run;
            });

          const source = yield* seedFailed(threadId, false);
          const blockedId = ThreadId.make("thread:cooled-origin");
          if (scenario === "other work during cooldown") {
            yield* seedFailed(blockedId, true);
            const candidates = yield* store.getLimitRecoveryCandidates({
              now,
              autoFallback: true,
              autoResume: false,
              snooze: false,
            });
            const cooled = candidates.find((row) => row.id === blockedId);
            if (cooled === undefined) return assert.fail("expected a due pinned resume");
            assert.equal(
              limitRecoveryCommand(cooled, false, DateTime.toEpochMillis(now))?.type,
              "message.dispatch",
            );
          }
          const sweeps = new Map<string, Effect.Effect<void>>();
          const attempted: OrchestrationV2ServerCommand[] = [];
          const pinnedSelection = { ...originSelection, model: "gemini-4-neon" };
          const runBeforeDelivery =
            scenario === "stopped"
              ? orchestrator.dispatch({
                  type: "thread.stop",
                  commandId: CommandId.make("fixture-stop"),
                  threadId,
                })
              : scenario === "pinned"
                ? orchestrator.dispatch({
                    type: "thread.model-selection.set",
                    commandId: CommandId.make("fixture-pin"),
                    threadId,
                    modelSelection: pinnedSelection,
                  })
                : scenario === "successor"
                  ? orchestrator.dispatch(initialSend(threadId, "fixture-successor"))
                  : Effect.void;
          const worker = UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Scheduler.Scheduler, {
                  register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                    Effect.gen(function* () {
                      const context = yield* Effect.context<R>();
                      sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                    }),
                }),
                Layer.succeed(ThreadManagement.ThreadManagementService, {
                  ...threads,
                  dispatch: (command) =>
                    Effect.sync(() => attempted.push(command)).pipe(
                      Effect.andThen(runBeforeDelivery),
                      Effect.andThen(threads.dispatch(command)),
                    ),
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
                    Effect.succeed(
                      providers.map((provider) => {
                        const closed =
                          provider.instanceId === originSeat ||
                          (provider.instanceId === siblingSeat &&
                            (scenario === "all closed" || scenario === "second provider"));
                        return {
                          id: provider.instanceId,
                          seat: provider.instanceId,
                          providerInstanceId: provider.instanceId,
                          models: provider.models.map((model) => model.slug),
                          funding: "F2",
                          chargeType: "fixed_subscription",
                          remainingPercent: closed ? 0 : 80,
                          ...(closed
                            ? { blockers: [{ gate: "G7", summary: "cooldown" }], resetAt }
                            : {}),
                        };
                      }),
                    ),
                }),
              ),
            ),
          );
          yield* Layer.build(worker);
          const sweep = sweeps.get("usage-limit-recovery")!;
          yield* sweep;
          yield* sweep;
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const continuations = projection.runs.filter(
            (run) => run.manualContinuationOfRunId === source.id,
          );
          const target = scenario === "second provider" ? secondProviderSeat : siblingSeat;
          assert.isBelow(DateTime.toEpochMillis(yield* DateTime.now), Date.parse(resetAt));
          if (
            scenario === "sibling" ||
            scenario === "second provider" ||
            scenario === "other work during cooldown"
          ) {
            assert.lengthOf(attempted, 1);
            assert.lengthOf(continuations, 1);
            assert.deepEqual(
              continuations[0]?.modelSelection,
              target === secondProviderSeat
                ? secondProviderSelection
                : { ...originSelection, instanceId: target },
            );
            assert.equal(
              projection.turnItems.find((item) => item.type === "assistant_message")?.runId,
              source.id,
            );
            const retry = yield* threads.dispatch(attempted[0]!);
            assert.isTrue(retry.replayed);
            const afterRetry = yield* orchestrator.getThreadProjection(threadId);
            assert.lengthOf(afterRetry.runs, 2);
            assert.lengthOf(
              afterRetry.messages.filter((message) => message.runId === continuations[0]?.id),
              1,
            );
          } else {
            assert.lengthOf(continuations, 0);
            assert.lengthOf(attempted, scenario === "all closed" ? 0 : 1);
          }
          if (scenario === "stopped")
            assert.isFalse(projection.thread.limitRecovery?.autoResume ?? true);
          if (scenario === "pinned")
            assert.deepEqual(projection.thread.modelSelection, pinnedSelection);
          if (scenario === "successor") assert.lengthOf(projection.runs, 2);
          if (scenario === "other work during cooldown") {
            const blocked = yield* orchestrator.getThreadProjection(blockedId);
            assert.lengthOf(blocked.runs, 1);
            assert.isTrue(blocked.thread.limitRecovery?.autoResume ?? false);
          }
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
});
