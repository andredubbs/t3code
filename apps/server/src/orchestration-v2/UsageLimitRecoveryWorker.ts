import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerProvider,
  type ServerSettings as ServerSettingsShape,
} from "@t3tools/contracts";
import {
  type BridgePoolBucketStatus,
  resolveUsageLimitFallbackSelection,
} from "@t3tools/shared/usageLimits";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const MAX_AUTO_FALLBACK_AGE_MS = 15 * 60 * 1000;
export const MAX_AUTO_FALLBACK_HOPS = 4;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

type FailoverChainRun = Pick<
  OrchestrationV2Run,
  "id" | "providerInstanceId" | "manualContinuationOfRunId"
> &
  Partial<Pick<OrchestrationV2Run, "modelSelection">>;

function failoverChainState(
  latestRunId: NonNullable<ProjectionStore.ProjectionLimitRecoveryCandidate["latestRunId"]>,
  runs: ReadonlyArray<FailoverChainRun>,
) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const excludedInstanceIds = new Set<string>();
  const triedModels = new Set<string>();
  const visited = new Set<string>();
  let hops = 0;
  let cursor = byId.get(latestRunId);
  while (cursor !== undefined && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    excludedInstanceIds.add(cursor.providerInstanceId);
    if (cursor.modelSelection !== undefined) triedModels.add(cursor.modelSelection.model);
    if (cursor.manualContinuationOfRunId === undefined) break;
    hops += 1;
    cursor = byId.get(cursor.manualContinuationOfRunId);
  }
  return { excludedInstanceIds, triedModels, hops };
}

function providerLabel(providers: readonly ServerProvider[], instanceId: string): string {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return provider?.displayName?.trim() || instanceId;
}

export function limitFallbackCommand(input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly nowMs: number;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsShape;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
  readonly runs?: ReadonlyArray<FailoverChainRun>;
}): OrchestrationV2Command | null {
  const { thread, nowMs, providers, settings } = input;
  if (
    !settings.autoFallbackLimitedThreads ||
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.modelSelection ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  ) {
    return null;
  }
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return null;
  }
  // Never override an already-armed or explicitly cancelled limit recovery for this run.
  if (thread.limitRecovery?.runId === thread.latestRunId) {
    return null;
  }
  // Only auto-fallback fresh failures so a server restart cannot ambush old failed threads.
  const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  if (nowMs - failedAtMs > MAX_AUTO_FALLBACK_AGE_MS) {
    return null;
  }
  if (thread.usageLimitResetAt != null) {
    const resetMs = Date.parse(thread.usageLimitResetAt);
    if (Number.isFinite(resetMs) && resetMs <= failedAtMs) {
      return null;
    }
  }

  const chain = failoverChainState(thread.latestRunId, input.runs ?? []);
  if (chain.hops >= MAX_AUTO_FALLBACK_HOPS) {
    return null;
  }
  chain.excludedInstanceIds.add(thread.modelSelection.instanceId);

  const fallback = resolveUsageLimitFallbackSelection({
    current: thread.modelSelection,
    providers,
    settings,
    fallbackSelection: settings.fallbackModelSelection,
    projectId: thread.projectId ?? null,
    now: nowMs,
    excludedInstanceIds: chain.excludedInstanceIds,
    excludedModels: chain.triedModels,
    ...(input.bridgeBuckets === undefined ? {} : { bridgeBuckets: input.bridgeBuckets }),
    allowSiblingSeats: true,
    allowBridgeDiscovery: true,
  });
  if (fallback === null) {
    return null;
  }

  const identity = `${thread.id}:${thread.latestRunId}:${fallback.selection.instanceId}`;
  const sourceLabel = providerLabel(providers, thread.modelSelection.instanceId);
  const targetLabel = providerLabel(providers, fallback.selection.instanceId);
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-fallback:${identity}`),
    messageId: MessageId.make(`limit-fallback:${identity}`),
    threadId: thread.id,
    manualContinuationOfRunId: thread.latestRunId,
    modelSelection: fallback.selection,
    text: "",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: `Auto-switched to ${targetLabel} (${fallback.selection.model}) after ${sourceLabel} hit usage limit`,
    },
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const pool = Option.getOrUndefined(yield* Effect.serviceOption(ProviderPoolLeaseService));
  const due = DueHint.make();
  // Prevents spinning on a usage_limit run with no resetAt when every fallback seat is exhausted.
  const noFallbackRunIds = new Set<string>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => noFallbackRunIds.clear()).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const autoFallback = preferences.autoFallbackLimitedThreads === true;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(autoFallback ? { autoFallback: true } : {}),
    });
    let providersCache: readonly ServerProvider[] | undefined;
    let bridgeBucketsCache: readonly BridgePoolBucketStatus[] | null | undefined;
    const loadProviders = () =>
      providersCache !== undefined
        ? Effect.succeed(providersCache)
        : providerRegistry === undefined
          ? Effect.succeed<readonly ServerProvider[]>([])
          : providerRegistry.getProviders.pipe(
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  providersCache = loaded;
                }),
              ),
              Effect.orElseSucceed(() => [] as readonly ServerProvider[]),
            );
    const loadBridgeBuckets = () =>
      bridgeBucketsCache !== undefined
        ? Effect.succeed(bridgeBucketsCache)
        : pool === undefined
          ? Effect.succeed<readonly BridgePoolBucketStatus[] | null>(null)
          : pool.getPoolStatus().pipe(
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  bridgeBucketsCache = loaded;
                }),
              ),
            );

    let acted = false;
    for (const thread of candidates) {
      let command: OrchestrationV2Command | null = null;
      let isFallbackDispatch = false;
      if (
        autoFallback &&
        thread.latestRunId &&
        thread.modelSelection &&
        thread.limitRecovery?.runId !== thread.latestRunId &&
        !noFallbackRunIds.has(thread.latestRunId)
      ) {
        const providers = yield* loadProviders();
        if (providers.length > 0) {
          // A provider limit reaches the pool when its lease is released. Reporting one here
          // would also count the pool's own refusals and keep a healthy seat cooling down.
          const bridgeBuckets = yield* loadBridgeBuckets();
          const recoveryProjection = yield* projections
            .getRuntimeRecoveryProjection(thread.id)
            .pipe(Effect.orElseSucceed(() => null));
          command = limitFallbackCommand({
            thread,
            nowMs,
            providers,
            settings: preferences,
            ...(bridgeBuckets === null ? {} : { bridgeBuckets }),
            ...(recoveryProjection === null ? {} : { runs: recoveryProjection.runs }),
          });
          if (command === null) {
            noFallbackRunIds.add(thread.latestRunId);
          } else {
            isFallbackDispatch = true;
          }
        }
      }
      if (command === null) {
        command = limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
        );
      }
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (isFallbackDispatch && thread.latestRunId) {
              noFallbackRunIds.add(thread.latestRunId);
            }
          }).pipe(
            Effect.andThen(
              Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
                threadId: thread.id,
                cause,
              }),
            ),
          ),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
