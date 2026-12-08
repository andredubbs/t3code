import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StallKind,
  type OrchestrationV2StallState,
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
import { MAX_AUTO_FALLBACK_HOPS } from "./UsageLimitRecoveryWorker.ts";

export const DEFAULT_DELEGATED_FIRST_PROGRESS_STALL_MS = 10 * 60 * 1000;
export const DEFAULT_DELEGATED_NO_PROGRESS_STALL_MS = 15 * 60 * 1000;
export const DEFAULT_RUN_IDLE_NUDGE_MS = 20 * 60 * 1000;
export const MAX_CONSECUTIVE_RUN_IDLE_NUDGES = 2;
const INTERRUPT_SETTLE_RETRY_MS = 5 * 1000;

export interface StallWatchdogThresholds {
  readonly delegatedFirstProgressMs: number;
  readonly delegatedNoProgressMs: number;
  readonly runIdleNudgeMs: number;
}

function parsePositiveMs(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveStallWatchdogThresholds(
  env: Readonly<Record<string, string | undefined>> = process.env,
): StallWatchdogThresholds {
  return {
    delegatedFirstProgressMs: parsePositiveMs(
      env.T3_STALL_DELEGATED_FIRST_PROGRESS_MS,
      DEFAULT_DELEGATED_FIRST_PROGRESS_STALL_MS,
    ),
    delegatedNoProgressMs: parsePositiveMs(
      env.T3_STALL_DELEGATED_NO_PROGRESS_MS,
      DEFAULT_DELEGATED_NO_PROGRESS_STALL_MS,
    ),
    runIdleNudgeMs: parsePositiveMs(env.T3_STALL_RUN_IDLE_NUDGE_MS, DEFAULT_RUN_IDLE_NUDGE_MS),
  };
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const NON_PROGRESS_TURN_ITEM_TYPES = new Set([
  "user_message",
  "notification",
  "thread_created",
  "system_notice",
  "run_interrupt_request",
  "run_interrupt_result",
  "error",
]);

export type StallWatchdogDecision =
  | { readonly type: "clear_stall" }
  | {
      readonly type: "complete_delegated_reroute";
      readonly stallState: OrchestrationV2StallState;
    }
  | {
      readonly type: "trigger_delegated_stall";
      readonly kind: Extract<
        OrchestrationV2StallKind,
        "delegated_no_first_progress" | "delegated_no_progress"
      >;
      readonly elapsedMs: number;
    }
  | {
      readonly type: "trigger_run_idle_nudge";
      readonly elapsedMs: number;
    }
  | {
      readonly type: "wait";
      readonly wakeAtMs: number;
    };

export function evaluateStallWatchdogCandidate(
  candidate: ProjectionStore.ProjectionStallWatchdogCandidate,
  nowMs: number,
  thresholds: StallWatchdogThresholds,
): StallWatchdogDecision | null {
  const stall = candidate.stallState ?? null;
  const isActive = ACTIVE_RUN_STATUSES.has(candidate.runStatus);

  // 1. Finish any in-flight cancel -> reroute handoff once the stalled run settles.
  if (stall?.reroutePending === true) {
    if (candidate.runId === stall.runId) {
      if (candidate.runStatus === "interrupted") {
        return { type: "complete_delegated_reroute", stallState: stall };
      }
      if (candidate.runStatus === "completed" || candidate.runStatus === "failed") {
        return { type: "clear_stall" };
      }
      if (isActive) {
        return { type: "wait", wakeAtMs: nowMs + INTERRUPT_SETTLE_RETRY_MS };
      }
      return { type: "clear_stall" };
    }
    return { type: "clear_stall" };
  }

  // 2. Clear existing stall marker once real progress arrives after detection or the run completes/fails.
  if (stall !== null) {
    const detectedMs = Date.parse(stall.detectedAt);
    const lastProgressMs =
      candidate.lastProgressAt !== null ? DateTime.toEpochMillis(candidate.lastProgressAt) : null;
    if (
      lastProgressMs !== null &&
      Number.isFinite(detectedMs) &&
      lastProgressMs > detectedMs
    ) {
      return { type: "clear_stall" };
    }
    if (candidate.runStatus === "completed" || candidate.runStatus === "failed") {
      return { type: "clear_stall" };
    }
    if (!isActive) {
      // Keep "Stalled" visible if the stalled run itself ended interrupted with no fallback;
      // clear if an unrelated older stall marker lingered on a different terminal run.
      return candidate.runId === stall.runId ? null : { type: "clear_stall" };
    }
  }

  // 3. Never stall-interrupt threads legitimately waiting on human approval or input, or non-active runs.
  if (!isActive || candidate.hasPendingRuntimeRequest) {
    return null;
  }

  const anchorMs = DateTime.toEpochMillis(candidate.runStartedAt ?? candidate.runRequestedAt);

  // 4. Delegated task stall watchdog (10m no first progress, 15m no progress).
  if (candidate.isDelegatedTask) {
    if (stall?.runId === candidate.runId) {
      return null;
    }
    if (candidate.progressItemCount === 0) {
      const deadlineMs = anchorMs + thresholds.delegatedFirstProgressMs;
      if (nowMs >= deadlineMs) {
        return {
          type: "trigger_delegated_stall",
          kind: "delegated_no_first_progress",
          elapsedMs: Math.max(0, nowMs - anchorMs),
        };
      }
      return { type: "wait", wakeAtMs: deadlineMs };
    }
    const lastActivityMs =
      candidate.lastProgressAt !== null ? DateTime.toEpochMillis(candidate.lastProgressAt) : anchorMs;
    const deadlineMs = lastActivityMs + thresholds.delegatedNoProgressMs;
    if (nowMs >= deadlineMs) {
      return {
        type: "trigger_delegated_stall",
        kind: "delegated_no_progress",
        elapsedMs: Math.max(0, nowMs - lastActivityMs),
      };
    }
    return { type: "wait", wakeAtMs: deadlineMs };
  }

  // 5. General run idle nudge (20m with no output).
  if (stall?.runId === candidate.runId) {
    return null;
  }
  if ((stall?.nudgeCount ?? 0) >= MAX_CONSECUTIVE_RUN_IDLE_NUDGES) {
    return null;
  }
  const lastActivityMs =
    candidate.lastProgressAt !== null ? DateTime.toEpochMillis(candidate.lastProgressAt) : anchorMs;
  const deadlineMs = lastActivityMs + thresholds.runIdleNudgeMs;
  if (nowMs >= deadlineMs) {
    return {
      type: "trigger_run_idle_nudge",
      elapsedMs: Math.max(0, nowMs - lastActivityMs),
    };
  }
  return { type: "wait", wakeAtMs: deadlineMs };
}

function failoverChainState(
  latestRunId: OrchestrationV2Run["id"],
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "manualContinuationOfRunId">
  >,
) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const excludedInstanceIds = new Set<string>();
  const visited = new Set<string>();
  let hops = 0;
  let cursor = byId.get(latestRunId);
  while (cursor !== undefined && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    excludedInstanceIds.add(cursor.providerInstanceId);
    if (cursor.manualContinuationOfRunId === undefined) break;
    hops += 1;
    cursor = byId.get(cursor.manualContinuationOfRunId);
  }
  return { excludedInstanceIds, hops };
}

function providerLabel(providers: readonly ServerProvider[], instanceId: string): string {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return provider?.displayName?.trim() || instanceId;
}

export function formatStallDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.round(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

export function buildDelegatedStallFallbackCommand(input: {
  readonly candidate: ProjectionStore.ProjectionStallWatchdogCandidate;
  readonly stallState: OrchestrationV2StallState;
  readonly nowMs: number;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsShape;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
  readonly runs?: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "manualContinuationOfRunId">
  >;
}): {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
  readonly targetInstanceId: string;
  readonly targetLabel: string;
  readonly targetModel: string;
  readonly sourceLabel: string;
} | null {
  const { candidate, stallState, nowMs, providers, settings } = input;
  const chain = failoverChainState(stallState.runId, input.runs ?? []);
  if (chain.hops >= MAX_AUTO_FALLBACK_HOPS) {
    return null;
  }
  chain.excludedInstanceIds.add(candidate.modelSelection.instanceId);

  const fallback = resolveUsageLimitFallbackSelection({
    current: candidate.modelSelection,
    providers,
    settings,
    fallbackSelection: settings.fallbackModelSelection,
    projectId: candidate.projectId ?? null,
    now: nowMs,
    excludedInstanceIds: chain.excludedInstanceIds,
    ...(input.bridgeBuckets === undefined ? {} : { bridgeBuckets: input.bridgeBuckets }),
    allowSiblingSeats: true,
    allowBridgeDiscovery: true,
    preferFreeOpenCode: true,
  });
  if (fallback === null) {
    return null;
  }

  const identity = `${candidate.id}:${stallState.runId}:${fallback.selection.instanceId}`;
  const sourceLabel = providerLabel(providers, candidate.modelSelection.instanceId);
  const targetLabel = providerLabel(providers, fallback.selection.instanceId);
  const reasonLabel =
    stallState.kind === "delegated_no_first_progress" ? "no first progress" : "no progress";

  return {
    targetInstanceId: fallback.selection.instanceId,
    targetLabel,
    targetModel: fallback.selection.model,
    sourceLabel,
    command: {
      type: "message.dispatch",
      commandId: CommandId.make(`stall-fallback:${identity}`),
      messageId: MessageId.make(`stall-fallback:${identity}`),
      threadId: candidate.id,
      manualContinuationOfRunId: stallState.runId,
      modelSelection: fallback.selection,
      text: "",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Re-routed to ${targetLabel} (${fallback.selection.model}) after ${sourceLabel} stalled (${reasonLabel})`,
      },
    },
  };
}

export function buildDelegatedStallParentNotice(input: {
  readonly taskTitle: string;
  readonly sourceLabel: string;
  readonly stallKind: OrchestrationV2StallKind;
  readonly elapsedMs: number;
  readonly reroutedTo?: { readonly label: string; readonly model: string } | null;
}): string {
  const reason =
    input.stallKind === "delegated_no_first_progress" ? "no first progress" : "no progress";
  const duration = formatStallDuration(input.elapsedMs);
  if (input.reroutedTo != null) {
    return `Stalled helper "${input.taskTitle}" on ${input.sourceLabel} (${reason} for ${duration}) — cancelled and re-routed to ${input.reroutedTo.label} (${input.reroutedTo.model}).`;
  }
  return `Stalled helper "${input.taskTitle}" on ${input.sourceLabel} (${reason} for ${duration}) — cancelled; no fallback lane with capacity available.`;
}

export function buildRunIdleNudgeCommand(input: {
  readonly candidate: ProjectionStore.ProjectionStallWatchdogCandidate;
  readonly elapsedMs: number;
  readonly commandPrefix?: string;
  readonly dispatchMode?: Extract<
    OrchestrationV2Command,
    { readonly type: "message.dispatch" }
  >["dispatchMode"];
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  const { candidate, elapsedMs } = input;
  const duration = formatStallDuration(elapsedMs);
  const identity = `${candidate.id}:${candidate.runId}`;
  const prefix = input.commandPrefix ?? "stall-nudge";
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${prefix}:${identity}`),
    messageId: MessageId.make(`${prefix}:${identity}`),
    threadId: candidate.id,
    text: `No output has been produced for ${duration}. Check what you are waiting on (a background batch, tool call, or child task) and either continue working or report failure.`,
    attachments: [],
    dispatchMode: input.dispatchMode ?? { type: "restart_active", targetRunId: candidate.runId },
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: `Stall watchdog nudged idle run (${duration} without output)`,
    },
  };
}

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
  const thresholds = resolveStallWatchdogThresholds();
  const stalledThreadIds = new Set<string>();
  const interruptedRunIds = new Set<string>();

  const affectsStallWatchdog = (event: OrchestrationV2DomainEvent) =>
    event.type.startsWith("thread.") ||
    event.type === "run.created" ||
    event.type === "run.updated" ||
    event.type === "runtime-request.updated" ||
    (event.type === "turn-item.updated" &&
      stalledThreadIds.has(event.threadId) &&
      !NON_PROGRESS_TURN_ITEM_TYPES.has(event.payload.type));

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsStallWatchdog(event) ? due.invalidate : Effect.void,
    ),
  );

  return Effect.fn("StallWatchdogWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const candidates = yield* projections.getStallWatchdogCandidates();

    stalledThreadIds.clear();
    for (const candidate of candidates) {
      if (candidate.stallState != null) {
        stalledThreadIds.add(candidate.id);
      }
    }

    let providersCache: readonly ServerProvider[] | undefined;
    let bridgeBucketsCache: readonly BridgePoolBucketStatus[] | null | undefined;
    let preferencesCache: ServerSettingsShape | undefined;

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

    const loadPreferences = () =>
      preferencesCache !== undefined
        ? Effect.succeed(preferencesCache)
        : settings.getSettings.pipe(
            Effect.tap((loaded) =>
              Effect.sync(() => {
                preferencesCache = loaded;
              }),
            ),
          );

    const completeDelegatedReroute = Effect.fn("StallWatchdogWorker.completeDelegatedReroute")(
      function* (
        candidate: ProjectionStore.ProjectionStallWatchdogCandidate,
        stallState: OrchestrationV2StallState,
      ) {
        const providers = yield* loadProviders();
        const preferences = yield* loadPreferences();
        const bridgeBuckets = yield* loadBridgeBuckets();
        const recoveryProjection = yield* projections
          .getRuntimeRecoveryProjection(candidate.id)
          .pipe(Effect.orElseSucceed(() => null));

        const reroute = buildDelegatedStallFallbackCommand({
          candidate,
          stallState,
          nowMs,
          providers,
          settings: preferences,
          ...(bridgeBuckets === null ? {} : { bridgeBuckets }),
          ...(recoveryProjection === null ? {} : { runs: recoveryProjection.runs }),
        });

        const sourceLabel = providerLabel(providers, candidate.modelSelection.instanceId);
        const taskTitle = candidate.delegatedTaskTitle?.trim() || candidate.title || "delegated task";
        const anchorMs = DateTime.toEpochMillis(
          candidate.lastProgressAt ?? candidate.runStartedAt ?? candidate.runRequestedAt,
        );
        const elapsedMs = Math.max(0, Date.parse(stallState.detectedAt) - anchorMs);

        if (reroute !== null) {
          yield* threads.dispatch(reroute.command);
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(
              `stall-rerouted:${candidate.id}:${stallState.runId}:${reroute.targetInstanceId}`,
            ),
            threadId: candidate.id,
            stallState: {
              ...stallState,
              reroutePending: false,
              reroutedToInstanceId: reroute.command.modelSelection!.instanceId,
              reroutedToModel: reroute.command.modelSelection!.model,
            },
          });
          const noticeTargetThreadId = candidate.delegatedParentThreadId ?? candidate.id;
          yield* orchestrator
            .appendSystemNotice({
              threadId: noticeTargetThreadId,
              signal: `stall-reroute:${candidate.id}:${stallState.runId}`,
              title: "Stalled helper re-routed",
              message: buildDelegatedStallParentNotice({
                taskTitle,
                sourceLabel,
                stallKind: stallState.kind,
                elapsedMs,
                reroutedTo: { label: reroute.targetLabel, model: reroute.targetModel },
              }),
              level: "warning",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.stall-watchdog.parent-notice-failed", {
                  parentThreadId: candidate.delegatedParentThreadId,
                  childThreadId: candidate.id,
                  cause,
                }),
              ),
            );
          return;
        }

        // No fallback lane had capacity: clear reroutePending, keep "Stalled", finalize subagent, and tell parent.
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`stall-no-fallback:${candidate.id}:${stallState.runId}`),
          threadId: candidate.id,
          stallState: {
            ...stallState,
            reroutePending: false,
          },
        });
        yield* orchestrator
          .finalizeDelegatedChild(candidate.id)
          .pipe(Effect.ignoreCause);
        const noticeTargetThreadId = candidate.delegatedParentThreadId ?? candidate.id;
        yield* orchestrator
          .appendSystemNotice({
            threadId: noticeTargetThreadId,
            signal: `stall-cancel:${candidate.id}:${stallState.runId}`,
            title: "Stalled helper cancelled",
            message: buildDelegatedStallParentNotice({
              taskTitle,
              sourceLabel,
              stallKind: stallState.kind,
              elapsedMs,
              reroutedTo: null,
            }),
            level: "warning",
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.stall-watchdog.parent-notice-failed", {
                parentThreadId: candidate.delegatedParentThreadId,
                childThreadId: candidate.id,
                cause,
              }),
            ),
          );
      },
    );

    let acted = false;
    let nextWakeAtMs = Infinity;

    for (const candidate of candidates) {
      const decision = evaluateStallWatchdogCandidate(candidate, nowMs, thresholds);
      if (decision === null) continue;
      if (decision.type === "wait") {
        if (decision.wakeAtMs < nextWakeAtMs) {
          nextWakeAtMs = decision.wakeAtMs;
        }
        continue;
      }

      acted = true;
      yield* Effect.gen(function* () {
        switch (decision.type) {
          case "clear_stall": {
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(
                `stall-clear:${candidate.id}:${candidate.runId}:${nowMs}`,
              ),
              threadId: candidate.id,
              stallState: null,
            });
            break;
          }
          case "complete_delegated_reroute": {
            yield* completeDelegatedReroute(candidate, decision.stallState);
            break;
          }
          case "trigger_delegated_stall": {
            const stallState: OrchestrationV2StallState = {
              runId: candidate.runId,
              kind: decision.kind,
              detectedAt: DateTime.formatIso(now),
              reroutePending: true,
            };
            stalledThreadIds.add(candidate.id);
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`stall-mark:${candidate.id}:${candidate.runId}`),
              threadId: candidate.id,
              stallState,
            });
            if (!interruptedRunIds.has(candidate.runId)) {
              interruptedRunIds.add(candidate.runId);
              yield* threads
                .dispatch({
                  type: "run.interrupt",
                  commandId: CommandId.make(`stall-cancel:${candidate.id}:${candidate.runId}`),
                  threadId: candidate.id,
                  runId: candidate.runId,
                  reason: `Cancelled by stall watchdog (${formatStallDuration(decision.elapsedMs)} without progress).`,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.stall-watchdog.interrupt-failed", {
                      threadId: candidate.id,
                      runId: candidate.runId,
                      cause,
                    }),
                  ),
                );
            }
            // If interrupt settled synchronously (e.g. starting/preparing/no provider turn), reroute right away.
            const refreshed = yield* projections
              .getRuntimeRecoveryProjection(candidate.id)
              .pipe(Effect.orElseSucceed(() => null));
            const settledRun = refreshed?.runs.find((run) => run.id === candidate.runId);
            if (settledRun?.status === "interrupted") {
              yield* completeDelegatedReroute(candidate, stallState);
            }
            break;
          }
          case "trigger_run_idle_nudge": {
            const nextNudgeCount = (candidate.stallState?.nudgeCount ?? 0) + 1;
            const stallState: OrchestrationV2StallState = {
              runId: candidate.runId,
              kind: "run_idle",
              detectedAt: DateTime.formatIso(now),
              nudgeCount: nextNudgeCount,
            };
            stalledThreadIds.add(candidate.id);
            yield* threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`stall-nudge-mark:${candidate.id}:${candidate.runId}`),
              threadId: candidate.id,
              stallState,
            });
            const nudge = buildRunIdleNudgeCommand({
              candidate,
              elapsedMs: decision.elapsedMs,
            });
            yield* threads.dispatch(nudge).pipe(
              Effect.catchCause(() =>
                // Fallback when the stuck run has no provider turn yet (e.g. stuck in starting/preparing).
                Effect.gen(function* () {
                  yield* threads
                    .dispatch({
                      type: "run.interrupt",
                      commandId: CommandId.make(
                        `stall-nudge-interrupt:${candidate.id}:${candidate.runId}`,
                      ),
                      threadId: candidate.id,
                      runId: candidate.runId,
                      reason: `Interrupted idle run (${formatStallDuration(decision.elapsedMs)} without output) for stall nudge.`,
                    })
                    .pipe(Effect.ignoreCause);
                  yield* threads.dispatch(
                    buildRunIdleNudgeCommand({
                      candidate,
                      elapsedMs: decision.elapsedMs,
                      commandPrefix: "stall-nudge-start",
                      dispatchMode: { type: "start_immediately" },
                    }),
                  );
                }),
              ),
            );
            break;
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.stall-watchdog.action-failed", {
            threadId: candidate.id,
            runId: candidate.runId,
            action: decision.type,
            cause,
          }),
        ),
      );
    }

    if (acted) return;
    yield* due.record(readVersion, nextWakeAtMs, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("stall-watchdog", sweep());
  }),
);
