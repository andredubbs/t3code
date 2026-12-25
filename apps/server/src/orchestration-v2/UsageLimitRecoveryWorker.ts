import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsShape } from "@t3tools/contracts/settings";
import { refreshModelFamilies } from "../modelFamilyProjection.ts";
import { threadTierCeiling } from "../tierAdmission.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { modelFamilyOf, modelFamilyRank } from "@t3tools/shared/modelFamilies";
import { upstreamFamily } from "@t3tools/shared/fallbackRoutes";
import { sameModelSelection } from "@t3tools/shared/quotaQueue";
import {
  type BridgePoolBucketStatus,
  exhaustedUsageWindow,
  findMatchingBridgeBucket,
  isBridgeBucketUnavailable,
  isSeatDown,
  isPaidBridgeBucket,
  isPrimaryModelSelectionRecovered,
  type UsageLimitFallbackTrace,
  resolveUsageLimitFallbackSelectionWithTrace,
  spendFirstSelection,
} from "@t3tools/shared/usageLimits";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { recoveryPacing } from "./RecoveryPacing.ts";
import { byPlace, releasePlace, spareAllowanceAt } from "./ReleaseOrder.ts";
import { ReleaseQueue } from "./ReleaseQueue.ts";
import { displacedThreads } from "./ThreadHome.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageLimitSources } from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { isRetryablePoolRefusal } from "./PoolDenialFailure.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import { RouteFacts } from "./RouteFacts.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { offerHost, TurnRouter, type TurnStart, type TurnRouterParts } from "./TurnRouter.ts";
import { WaitReasonBoard } from "./WaitReasonBoard.ts";

import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
export const MAX_AUTO_FALLBACK_AGE_MS = 15 * 60 * 1000;
export const MAX_AUTO_FALLBACK_HOPS = 4;
export const autoFallbackMessageId = (threadId: ThreadId, sourceRunId: OrchestrationV2Run["id"]) =>
  MessageId.make(`limit-fallback:${threadId}:${sourceRunId}`);
const HOME_FIRST_READ_MS = 30 * 24 * 60 * 60 * 1000;
const HOME_READ_OVERLAP_MS = 60 * 60 * 1000;
export const MIN_AUTO_FALLBACK_RETURN_MS = 60 * 1000;
export const AUTO_FALLBACK_RETURN_MIN_HEADROOM_PCT = 5;
export const AUTO_FALLBACK_EARLY_RESET_MAX_USED_PCT = 5;

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export const AutoFallbackOriginRecord = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  originSelection: ModelSelection,
  fallbackSelection: ModelSelection,
  switchedAtMs: Schema.Number,
  /** When the origin's failed window reopens; the thread stays on the fallback until then. */
  originResetAtMs: Schema.optional(Schema.Number),
});
export type AutoFallbackOriginRecord = typeof AutoFallbackOriginRecord.Type;

const AutoFallbackOriginList = Schema.Array(AutoFallbackOriginRecord);
const decodeOriginRecords = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AutoFallbackOriginList),
);
const encodeOriginRecords = Schema.encodeEffect(Schema.fromJsonString(AutoFallbackOriginList));

/** Moves another recovery made, for this worker to return once the original account recovers. */
export const ReportedFallbackMoves = Context.Reference<
  Array<Omit<Parameters<typeof autoFallbackReturnRecord>[0], "existing">>
>("t3/orchestration-v2/ReportedFallbackMoves", { defaultValue: () => [] });

export type FallbackReturnDecision =
  | { readonly action: "drop" }
  | { readonly action: "keep" }
  | {
      readonly action: "restore";
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: ReturnType<typeof modelSelectionCommandType> }
      >;
    };

function isSameSeatSelection(
  a: { readonly instanceId: string; readonly model: string },
  b: { readonly instanceId: string; readonly model: string },
): boolean {
  return a.instanceId === b.instanceId && a.model === b.model;
}

export function hasOriginWindowRolledOverEarly(input: {
  readonly originSelection: ModelSelection;
  readonly originResetAtMs: number;
  readonly providers: readonly ServerProvider[];
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
}): boolean {
  const provider = input.providers.find(
    (entry) => entry.instanceId === input.originSelection.instanceId,
  );
  if (provider === undefined) return false;
  const model = input.originSelection.model;
  const antigravityFamily =
    provider.driver === "antigravity" ? model.match(/^(gemini|claude|gpt)-/)?.[1] : undefined;
  const providerRolledOver = (provider.usageLimits?.windows ?? []).some((window) => {
    if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
    if (
      window.providerIds !== undefined &&
      !window.providerIds.includes(model.split("/")[0] ?? "")
    ) {
      return false;
    }
    if (antigravityFamily !== undefined) {
      const pool = window.id.match(/^(gemini|3p)-/)?.[1];
      if (pool !== undefined && (pool === "gemini") !== (antigravityFamily === "gemini")) {
        return false;
      }
    }
    if (window.usedPercent == null || window.usedPercent > AUTO_FALLBACK_EARLY_RESET_MAX_USED_PCT) {
      return false;
    }
    if (!window.resetsAt) return false;
    const resetsAtMs = Date.parse(window.resetsAt);
    return Number.isFinite(resetsAtMs) && resetsAtMs > input.originResetAtMs;
  });
  if (providerRolledOver) return true;
  return (input.bridgeBuckets ?? []).some((bucket) => {
    if (bucket.providerInstanceId !== input.originSelection.instanceId) return false;
    if (bucket.models !== undefined && bucket.models.length > 0 && !bucket.models.includes(model)) {
      return false;
    }
    const bucketResetMs = bucket.resetAt ? Date.parse(bucket.resetAt) : Number.NaN;
    if (
      Number.isFinite(bucketResetMs) &&
      bucketResetMs > input.originResetAtMs &&
      bucket.remainingPercent != null &&
      bucket.remainingPercent >= 100 - AUTO_FALLBACK_EARLY_RESET_MAX_USED_PCT
    ) {
      return true;
    }
    return (bucket.windows ?? []).some((window) => {
      if (!window.resetAt) return false;
      const resetsAtMs = Date.parse(window.resetAt);
      if (!Number.isFinite(resetsAtMs) || resetsAtMs <= input.originResetAtMs) return false;
      const usedPct =
        window.usedPercent ??
        (window.remainingPercent != null ? 100 - window.remainingPercent : null);
      return usedPct !== null && usedPct <= AUTO_FALLBACK_EARLY_RESET_MAX_USED_PCT;
    });
  });
}

/** Claude and picked models change machine before they change model. */
export function prefersOtherHost(
  own: ModelSelection | undefined,
  replacement: ModelSelection | null,
): own is ModelSelection {
  if (own === undefined) return false;
  if (replacement === null) return true;
  const family = upstreamFamily(own.model);
  return family === "claude" && upstreamFamily(replacement.model) !== family;
}

function seatReopensAt(input: {
  readonly selection: ModelSelection;
  readonly provider: ServerProvider | undefined;
  readonly nowMs: number;
  readonly bridgeBuckets: readonly BridgePoolBucketStatus[] | undefined;
}): string | null {
  const { selection, provider, nowMs } = input;
  const window = exhaustedUsageWindow(provider, nowMs, selection.model);
  if (window?.resetsAt) return window.resetsAt;
  const bucket =
    provider && findMatchingBridgeBucket(input.bridgeBuckets, provider, selection.model);
  return bucket?.t3CooldownUntil ?? bucket?.resetAt ?? null;
}

const SWITCH_SETTLES_MS = 10_000;

/** Going home to another account must stay on a subscription, even while the pool is silent. */
function isPaidSeat(
  provider: ServerProvider,
  model: string,
  buckets: readonly BridgePoolBucketStatus[] | undefined,
) {
  const bucket = findMatchingBridgeBucket(buckets, provider, model);
  return bucket === undefined
    ? /api|credit/i.test(`${provider.instanceId} ${provider.auth.type ?? ""}`)
    : isPaidBridgeBucket(bucket);
}

export function limitFallbackReturnDecision(input: {
  readonly record: AutoFallbackOriginRecord;
  readonly projection: Pick<
    ProjectionStore.ProjectionRuntimeRecoveryState,
    "thread" | "runs"
  > | null;
  readonly nowMs: number;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsShape;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
  /** The original account's key, sign-in, setup or pool state changed since the thread left it. */
  readonly originRepaired?: boolean;
  /** True while a stand-in as good as the thread's own model should leave this account to others. */
  readonly yieldsTo?: (selection: ModelSelection) => boolean;
}): FallbackReturnDecision {
  const { record, projection, nowMs, providers, settings } = input;
  // The switch is written down just before the turn that makes it.
  if (nowMs - record.switchedAtMs < SWITCH_SETTLES_MS) {
    return { action: "keep" };
  }
  if (projection === null || projection.thread === undefined) {
    return { action: "drop" };
  }
  const { thread, runs } = projection;
  if (thread.archivedAt !== null) {
    return { action: "drop" };
  }
  // A same-seat fallback (e.g. a limit resume on the origin model) has nothing to return to.
  if (
    isSameSeatSelection(record.originSelection, record.fallbackSelection) &&
    (record.originSelection.pinned === true) === (record.fallbackSelection.pinned === true)
  ) {
    return { action: "drop" };
  }
  // Any change since the switch, effort included, is the user's choice and is kept. A composer
  // fills in the options of a stand-in that named none, which chooses nothing.
  const standingIn =
    (record.fallbackSelection.options?.length ?? 0) === 0
      ? isSameSeatSelection(thread.modelSelection, record.fallbackSelection)
      : sameModelSelection(thread.modelSelection, record.fallbackSelection);
  if (!standingIn) {
    return { action: "drop" };
  }
  // A filed thread keeps its home for when it is opened again.
  if (!settings.autoFallbackLimitedThreads || thread.settledOverride === "settled") {
    return { action: "keep" };
  }
  // Never switch models out from under an active or queued run.
  if (runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
    return { action: "keep" };
  }
  if (nowMs - record.switchedAtMs < MIN_AUTO_FALLBACK_RETURN_MS) {
    return { action: "keep" };
  }
  // The provider named when the exhausted window reopens. Returning earlier bets on a seat that
  // said no (Muse Code, 2026-12-08: a 5-hour window read 0% used while the weekly one ran to Dec 13),
  // unless a live quota window has genuinely rolled over to a later reset period with fresh headroom
  // (e.g. an account/seat reset early before the originally reported reset timestamp).
  const { originSelection, fallbackSelection } = record;
  const originShut =
    record.originResetAtMs !== undefined &&
    nowMs < record.originResetAtMs &&
    !hasOriginWindowRolledOverEarly({
      originSelection,
      originResetAtMs: record.originResetAtMs,
      providers,
      ...(input.bridgeBuckets === undefined ? {} : { bridgeBuckets: input.bridgeBuckets }),
    });
  const own = providers.find((entry) => entry.instanceId === originSelection.instanceId);
  const elsewhere =
    own === undefined || fallbackSelection.model === originSelection.model
      ? []
      : providers.filter(
          (entry) =>
            entry.driver === own.driver &&
            entry.instanceId !== own.instanceId &&
            entry.models.some(({ slug }) => slug === originSelection.model) &&
            !isPaidSeat(entry, originSelection.model, input.bridgeBuckets),
        );
  // Its own account first, then another subscription that runs the same model.
  const home = [
    ...(originShut ? [] : [originSelection]),
    ...elsewhere.map(({ instanceId }) => ({ ...originSelection, instanceId })),
  ].find((selection) =>
    isPrimaryModelSelectionRecovered({
      selection,
      providers,
      now: nowMs,
      settings,
      projectId: record.projectId ?? thread.projectId,
      ...(input.bridgeBuckets === undefined ? {} : { bridgeBuckets: input.bridgeBuckets }),
      minHeadroomPercent: AUTO_FALLBACK_RETURN_MIN_HEADROOM_PCT,
      repaired: input.originRepaired === true && selection === originSelection,
    }),
  );
  if (home === undefined) {
    return { action: "keep" };
  }
  // Work done on a lesser model was often redone, and work on an equal one was built on. So a thread
  // on a lesser one goes home at once, and one on an equal one after the turns that need the account.
  const content =
    modelFamilyRank(modelFamilyOf(fallbackSelection.model)) >=
    modelFamilyRank(modelFamilyOf(originSelection.model));
  if (content && input.yieldsTo?.(home) === true) {
    return { action: "keep" };
  }
  const type = modelSelectionCommandType(thread.providerInstanceId, home);
  return {
    action: "restore",
    command: {
      type,
      threadId: thread.id,
      commandId: CommandId.make(
        `limit-fallback-return:${thread.id}:${record.switchedAtMs}:${home.instanceId}`,
      ),
      modelSelection: home,
    },
  };
}

export function autoFallbackReturnRecord(input: {
  readonly existing: AutoFallbackOriginRecord | undefined;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly origin: ModelSelection;
  readonly fallback: ModelSelection;
  readonly usageLimitResetAt: string | null;
  readonly nowMs: number;
}): AutoFallbackOriginRecord {
  // A later hop's reset belongs to that hop, so only the thread's first failure names the origin's.
  const resetMs =
    input.usageLimitResetAt === null ? Number.NaN : Date.parse(input.usageLimitResetAt);
  const originResetAtMs =
    input.existing !== undefined
      ? input.existing.originResetAtMs
      : Number.isFinite(resetMs) && resetMs > input.nowMs
        ? resetMs
        : undefined;
  return {
    threadId: input.threadId,
    projectId: input.projectId,
    originSelection: input.origin,
    fallbackSelection: input.fallback,
    switchedAtMs: input.nowMs,
    ...(originResetAtMs === undefined ? {} : { originResetAtMs }),
  };
}

export type FailoverChainRun = Pick<
  OrchestrationV2Run,
  "id" | "providerInstanceId" | "manualContinuationOfRunId"
> &
  Partial<Pick<OrchestrationV2Run, "modelSelection">>;

export function failoverChainState(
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

function modelLabel(providers: readonly ServerProvider[], selection: ModelSelection): string {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const model = provider?.models.find((entry) => entry.slug === selection.model)?.name;
  return `${model ?? selection.model} (${providerLabel(providers, selection.instanceId)})`;
}

export function limitFallbackDecision(input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly nowMs: number;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsShape;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
  readonly runs?: ReadonlyArray<FailoverChainRun>;
}): {
  readonly command: OrchestrationV2Command | null;
  readonly trace: UsageLimitFallbackTrace | null;
} {
  const { thread, nowMs, providers, settings } = input;
  if (
    !settings.autoFallbackLimitedThreads ||
    thread.status !== "failed" ||
    (thread.lastErrorClass !== "usage_limit" &&
      thread.seatUnavailable !== true &&
      thread.poolRefused !== true) ||
    !thread.latestRunId ||
    !thread.modelSelection ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  ) {
    return { command: null, trace: null };
  }
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return { command: null, trace: null };
  }
  // Never override an already-armed or explicitly cancelled limit recovery for this run.
  if (thread.limitRecovery?.runId === thread.latestRunId) {
    return { command: null, trace: null };
  }
  // Only auto-fallback fresh failures so a server restart cannot ambush old failed threads.
  const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  if (nowMs - failedAtMs > MAX_AUTO_FALLBACK_AGE_MS) {
    return { command: null, trace: null };
  }
  if (thread.usageLimitResetAt != null) {
    const resetMs = Date.parse(thread.usageLimitResetAt);
    if (Number.isFinite(resetMs) && resetMs <= failedAtMs) {
      return { command: null, trace: null };
    }
  }

  const chain = failoverChainState(thread.latestRunId, input.runs ?? []);
  if (chain.hops >= MAX_AUTO_FALLBACK_HOPS) {
    return { command: null, trace: null };
  }
  // A seat that refused the model continues the chain only when the router put the thread there:
  // the same refusal on a seat the person chose stays theirs to see and change.
  if (thread.seatUnavailable === true && chain.hops < 1) {
    return { command: null, trace: null };
  }
  chain.excludedInstanceIds.add(thread.modelSelection.instanceId);

  // Families from model-families.json bound the fallback to the failing thread's tier.
  refreshModelFamilies();
  const { resolution: fallback, trace } = resolveUsageLimitFallbackSelectionWithTrace({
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
    ...(threadTierCeiling(thread.id) === undefined
      ? {}
      : { tierIntent: threadTierCeiling(thread.id) }),
    // This dispatch is createdBy "agent", which ProviderTurnStartService admits on the batch lane.
    lane: "batch",
  });
  if (fallback === null) {
    return { command: null, trace };
  }

  // One failed run is continued once. The id carries no target, so a second sweep that resolves a
  // different seat for the same run replays this command instead of starting a second copy.
  const identity = `${thread.id}:${thread.latestRunId}`;
  const sourceLabel = providerLabel(providers, thread.modelSelection.instanceId);
  const targetLabel = providerLabel(providers, fallback.selection.instanceId);
  return {
    command: {
      type: "message.dispatch",
      commandId: CommandId.make(`limit-fallback:${identity}`),
      messageId: autoFallbackMessageId(thread.id, thread.latestRunId),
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
        summary:
          thread.seatUnavailable === true || thread.poolRefused === true
            ? `Auto-switched to ${targetLabel} (${fallback.selection.model}) after ${sourceLabel} could not serve ${thread.modelSelection.model}`
            : `Auto-switched to ${targetLabel} (${fallback.selection.model}) after ${sourceLabel} hit usage limit`,
      },
    },
    trace,
  };
}

export function limitFallbackCommand(input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly nowMs: number;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsShape;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[];
  readonly runs?: ReadonlyArray<FailoverChainRun>;
}): OrchestrationV2Command | null {
  return limitFallbackDecision(input).command;
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
export const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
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
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const serverConfig = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const originStateFile =
    fs !== undefined && path !== undefined && serverConfig !== undefined
      ? path.join(serverConfig.baseDir, "auto-fallback-origins.json")
      : undefined;
  const routingTraceFile =
    fs !== undefined && path !== undefined && serverConfig !== undefined
      ? path.join(serverConfig.baseDir, "logs", "fallback-routing.jsonl")
      : undefined;
  const appendRoutingTrace = (
    threadId: ThreadId,
    runId: RunId,
    trace: UsageLimitFallbackTrace,
    atMs: number,
  ) =>
    Effect.logInfo("orchestration-v2.limit-recovery.fallback-decision", {
      threadId,
      runId,
      origin: trace.origin,
      lane: trace.lane,
      selectedTier: trace.selectedTier,
      selected: trace.selected,
      skipped: trace.skipped,
    }).pipe(
      Effect.andThen(
        fs === undefined || path === undefined || routingTraceFile === undefined
          ? Effect.void
          : fs.makeDirectory(path.dirname(routingTraceFile), { recursive: true }).pipe(
              Effect.andThen(
                fs.writeFileString(
                  routingTraceFile,
                  `${JSON.stringify({
                    at: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
                    threadId,
                    runId,
                    origin: trace.origin,
                    lane: trace.lane,
                    selectedTier: trace.selectedTier,
                    selected: trace.selected,
                    skipped: trace.skipped,
                  })}\n`,
                  { flag: "a" },
                ),
              ),
              Effect.catchCause(() => Effect.void),
            ),
      ),
    );
  const reportedMoves = yield* ReportedFallbackMoves;
  const facts = yield* RouteFacts;
  const queue = yield* ReleaseQueue;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const router = yield* TurnRouter;
  const scope = yield* Effect.scope;
  const board = yield* WaitReasonBoard;
  const limitSources = Option.getOrUndefined(yield* Effect.serviceOption(UsageLimitSources));
  const pendingFallbackReturns = new Map<ThreadId, AutoFallbackOriginRecord>();
  if (fs !== undefined && originStateFile !== undefined) {
    const loaded = yield* fs.readFileString(originStateFile).pipe(
      Effect.flatMap(decodeOriginRecords),
      Effect.orElseSucceed(() => [] as ReadonlyArray<AutoFallbackOriginRecord>),
    );
    for (const record of loaded) {
      pendingFallbackReturns.set(record.threadId, record);
    }
  }
  const persistFallbackReturns = () =>
    fs === undefined || path === undefined || originStateFile === undefined
      ? Effect.void
      : encodeOriginRecords([...pendingFallbackReturns.values()]).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({
              filePath: originStateFile,
              contents: `${contents}\n`,
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.origin-persist-failed", { cause }),
          ),
        );
  // The runtime recovery projection holds only live runs and the latest one, so it never shows
  // the earlier hops. Without them the hop cap never trips and a seat that already failed is
  // picked again, which cycled one thread through three refused seats every five seconds.
  const loadFailoverChain = Effect.fn("UsageLimitRecoveryWorker.loadFailoverChain")(function* (
    threadId: ThreadId,
    latestRunId: RunId,
  ) {
    const chain: Array<FailoverChainRun> = [];
    let runId: RunId | undefined = latestRunId;
    while (runId !== undefined && chain.length <= MAX_AUTO_FALLBACK_HOPS) {
      const run: OrchestrationV2Run | undefined = yield* projections
        .getRun(threadId, runId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (run === undefined || chain.some((entry) => entry.id === run.id)) break;
      chain.push(run);
      runId = run.manualContinuationOfRunId;
    }
    return chain;
  });
  const due = DueHint.make();
  // Refusals seen on the event stream, by thread, until they are too old to act on.
  const poolRefusalsSeenAt = new Map<ThreadId, number>();
  let poolRefusalsSeeded = false;
  const beginPass = recoveryPacing();
  // Prevents spinning on a usage_limit run with no resetAt when every fallback seat is exhausted.
  const noFallbackRunIds = new Set<string>();
  // Threads back on their own model, until their next turn starts there.
  const returned = new Map<ThreadId, string>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      Effect.gen(function* () {
        if (
          event.type === "turn-item.updated" &&
          event.payload.type === "error" &&
          isRetryablePoolRefusal(event.payload.failure)
        ) {
          const seenAt = DateTime.toEpochMillis(yield* DateTime.now);
          poolRefusalsSeenAt.set(event.payload.threadId, seenAt);
        }
        if (event.type === "run.created") returned.delete(event.payload.threadId);
        if (affectsLimitRecovery(event)) yield* due.invalidate;
      }),
    ),
  );
  // A changed route can serve a run it refused, or take back a thread that is standing in elsewhere.
  yield* forkParked(
    Stream.runForEach(facts.changes, () =>
      Effect.sync(() => noFallbackRunIds.clear()).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  yield* forkParked(Stream.runForEach(queue.changes, () => due.invalidate));
  // Threads moved off their own model before moves were remembered, or by an agent rescuing them.
  if (sql !== undefined) {
    // Reading a month of history takes seconds, so later starts read only what was active since.
    const readFile =
      path === undefined || serverConfig === undefined
        ? undefined
        : path.join(serverConfig.baseDir, "thread-homes-read");
    const readAt = yield* DateTime.now;
    const lastReadMs =
      fs === undefined || readFile === undefined
        ? Number.NaN
        : yield* fs.readFileString(readFile).pipe(
            Effect.map((text) => Date.parse(text.trim())),
            Effect.orElseSucceed(() => Number.NaN),
          );
    const markRead =
      fs === undefined || path === undefined || readFile === undefined
        ? Effect.void
        : writeFileStringAtomically({
            filePath: readFile,
            contents: `${DateTime.formatIso(readAt)}\n`,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
    yield* forkParked(
      displacedThreads(
        Number.isFinite(lastReadMs)
          ? lastReadMs - HOME_READ_OVERLAP_MS
          : DateTime.toEpochMillis(readAt) - HOME_FIRST_READ_MS,
      ).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.flatMap((records) =>
          Effect.gen(function* () {
            let added = 0;
            for (const record of records) {
              const saved = pendingFallbackReturns.get(record.threadId);
              // 2026-12-24: a move onto a stand-in was saved as if the stand-in were home.
              if (
                saved !== undefined &&
                isSameSeatSelection(saved.originSelection, record.originSelection)
              ) {
                continue;
              }
              pendingFallbackReturns.set(record.threadId, record);
              added += 1;
            }
            yield* markRead;
            if (added === 0) return;
            yield* Effect.logInfo("orchestration-v2.limit-recovery.homes-found", {
              threadIds: records.map(({ threadId }) => threadId),
            });
            yield* persistFallbackReturns();
            yield* due.invalidate;
          }),
        ),
        Effect.ignoreCause({ log: true }),
      ),
    );
  }
  const whileAway = Effect.suspend(() =>
    pendingFallbackReturns.size > 0 ? due.invalidate : Effect.void,
  );
  if (limitSources !== undefined) {
    yield* forkParked(Stream.runForEach(limitSources.streamChanges, () => whileAway));
  }
  if (providerRegistry !== undefined) {
    yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => whileAway));
  }
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () =>
      Effect.sync(() => noFallbackRunIds.clear()).pipe(Effect.andThen(due.invalidate)),
    ),
  );
  router.onAnswer.add(due.invalidate);
  router.primaryOf = (threadId) => pendingFallbackReturns.get(threadId)?.originSelection;
  /**
   * A thread starts on the account whose leftover disappears first. Only its first turn is placed this way: from Dec 10
   * to 24 2026, turns moved to another account of the same model failed far more often than turns that stayed.
   */
  const startOn = Effect.fn("UsageLimitRecoveryWorker.startOn")(function* (
    input: Parameters<NonNullable<TurnRouterParts["startOn"]>>[0],
  ) {
    const { selection, projectId, createdBy } = input;
    const preferences = yield* settings.getSettings;
    if (
      preferences.autoFallbackLimitedThreads !== true ||
      pool === undefined ||
      providerRegistry === undefined ||
      // An agent that names an account means that account: seat checks and sign-in proofs depend on it.
      (createdBy !== "user" && selection.pinned === true)
    ) {
      return selection;
    }
    const placed = spendFirstSelection({
      selection,
      projectId,
      settings: preferences,
      providers: yield* providerRegistry.getProviders,
      bridgeBuckets: (yield* pool.getPoolStatus()) ?? undefined,
      now: DateTime.toEpochMillis(yield* DateTime.now),
      lane: createdBy === "agent" ? "batch" : "interactive",
    });
    if (placed.instanceId !== selection.instanceId) {
      yield* Effect.logInfo("Started a thread on the account whose leftover disappears first.", {
        model: selection.model,
        from: selection.instanceId,
        to: placed.instanceId,
      });
    }
    return placed;
  });
  /** A new turn never has to fail first to learn that its account is out. */
  const beforeStart = Effect.fn("UsageLimitRecoveryWorker.beforeStart")(function* <
    C extends TurnStart,
  >(command: C) {
    const preferences = yield* settings.getSettings;
    const thread = yield* threads.getThreadShell(command.threadId);
    if (
      preferences.autoFallbackLimitedThreads !== true ||
      preferences.quotaWaitQueue === true ||
      (command.type === "message.dispatch" &&
        (thread === null ||
          thread.activeRunId !== null ||
          (command.dispatchMode.type !== "start_immediately" &&
            command.dispatchMode.type !== "defer_start") ||
          command.manualContinuationOfRunId !== undefined ||
          command.restartContinuationOfRunId !== undefined ||
          command.usageLimitContinuationOfRunId !== undefined))
    ) {
      return command;
    }
    const projectId = command.type === "thread.create" ? command.projectId : thread?.projectId;
    const selected = command.modelSelection ?? thread?.modelSelection;
    if (projectId === undefined || selected === undefined) return command;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const providers = providerRegistry === undefined ? [] : yield* providerRegistry.getProviders;
    const bridgeBuckets = (pool === undefined ? null : yield* pool.getPoolStatus()) ?? undefined;
    const reading = { providers, ...(bridgeBuckets === undefined ? {} : { bridgeBuckets }) };
    const record = pendingFallbackReturns.get(command.threadId);
    const standingIn =
      record !== undefined &&
      isSameSeatSelection(selected, record.fallbackSelection) &&
      (selected.pinned === true) === (record.fallbackSelection.pinned === true);
    if (standingIn) {
      const back = limitFallbackReturnDecision({
        record,
        projection: yield* projections.getRuntimeRecoveryProjection(command.threadId),
        nowMs,
        settings: preferences,
        originRepaired: facts.movedSince(record.originSelection.instanceId, record.switchedAtMs),
        ...reading,
      });
      if (back.action === "restore") {
        pendingFallbackReturns.delete(command.threadId);
        yield* persistFallbackReturns();
        return { ...command, modelSelection: back.command.modelSelection };
      }
    }
    const provider = providers.find((entry) => entry.instanceId === selected.instanceId);
    if (!isSeatDown({ selection: selected, provider, now: nowMs, ...reading })) {
      if (thread?.latestRunId != null) return command;
      const modelSelection = yield* startOn({
        selection: selected,
        projectId,
        createdBy: command.createdBy,
      });
      return modelSelection === selected ? command : { ...command, modelSelection };
    }
    refreshModelFamilies();
    const tier = threadTierCeiling(command.threadId);
    const { resolution, trace } = resolveUsageLimitFallbackSelectionWithTrace({
      current: selected,
      settings: preferences,
      projectId,
      now: nowMs,
      lane: command.createdBy === "agent" ? "batch" : "interactive",
      ...(tier === undefined ? {} : { tierIntent: tier }),
      ...reading,
    });
    // Nothing here keeps the model: let the refusal ask the other machines.
    if (
      resolution === null ||
      (router.moveHost !== undefined &&
        !standingIn &&
        prefersOtherHost(selected, resolution.selection))
    ) {
      return command;
    }
    yield* appendRoutingTrace(command.threadId, RunId.make(command.commandId), trace, nowMs);
    pendingFallbackReturns.set(
      command.threadId,
      autoFallbackReturnRecord({
        existing: standingIn ? record : undefined,
        threadId: command.threadId,
        projectId,
        origin: standingIn ? record.originSelection : selected,
        fallback: resolution.selection,
        usageLimitResetAt: seatReopensAt({ selection: selected, provider, nowMs, bridgeBuckets }),
        nowMs,
      }),
    );
    yield* persistFallbackReturns();
    return { ...command, modelSelection: resolution.selection };
  });
  router.beforeStart = (command) =>
    beforeStart(command).pipe(
      Effect.timeout("2 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check a turn's account before it started.", {
          threadId: command.threadId,
          cause,
        }).pipe(Effect.as(command)),
      ),
    );
  router.startOn = (input) =>
    startOn(input).pipe(
      Effect.timeout("2 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not choose which account a new thread starts on.", {
          cause,
        }).pipe(Effect.as(input.selection)),
      ),
    );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      router.onAnswer.delete(due.invalidate);
      router.startOn = undefined;
      router.beforeStart = undefined;
      router.primaryOf = undefined;
    }),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (reportedMoves.length > 0) {
      for (const move of reportedMoves.splice(0)) {
        const existing = pendingFallbackReturns.get(move.threadId);
        // Moving on from a stand-in is still the same detour from the thread's own model.
        const onward =
          existing !== undefined && isSameSeatSelection(existing.fallbackSelection, move.origin);
        pendingFallbackReturns.set(
          move.threadId,
          autoFallbackReturnRecord({
            ...move,
            ...(onward ? { origin: existing.originSelection } : {}),
            existing: onward ? existing : undefined,
          }),
        );
      }
      yield* persistFallbackReturns();
      yield* due.invalidate;
    }
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const autoFallback = preferences.autoFallbackLimitedThreads === true;
    for (const [threadId, seenAt] of poolRefusalsSeenAt) {
      if (nowMs - seenAt > MAX_AUTO_FALLBACK_AGE_MS) poolRefusalsSeenAt.delete(threadId);
    }
    // The quota wait queue owns limited turns when it is on; deciding here too would race it.
    const candidates =
      preferences.quotaWaitQueue === true
        ? []
        : yield* projections.getLimitRecoveryCandidates({
            now,
            autoResume: preferences.autoResumeLimitedThreads,
            snooze: preferences.snoozeLimitedThreads,
            ...(autoFallback
              ? {
                  autoFallback: true,
                  // Threads the router moved: a seat that then refuses the model continues the chain.
                  seatUnavailableThreadIds: [...pendingFallbackReturns.keys()],
                  poolRefusals: {
                    threadIds: [...poolRefusalsSeenAt.keys()],
                    ...(poolRefusalsSeeded
                      ? {}
                      : {
                          since: DateTime.makeUnsafe(nowMs - MAX_AUTO_FALLBACK_AGE_MS),
                        }),
                  },
                }
              : {}),
          });
    if (autoFallback && preferences.quotaWaitQueue !== true) {
      poolRefusalsSeeded = true;
      // A paced or provider-less sweep must still find these on the next one.
      for (const thread of candidates) {
        if (thread.poolRefused === true && !poolRefusalsSeenAt.has(thread.id)) {
          poolRefusalsSeenAt.set(
            thread.id,
            DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt),
          );
        }
      }
    }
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
    const pass = beginPass(nowMs);
    const age = (t: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      DateTime.toEpochMillis(t.latestRunCompletedAt ?? t.updatedAt);
    const places = new Map<ThreadId, Effect.Success<ReturnType<typeof releasePlace>>>();
    if (sql !== undefined && candidates.length > 1) {
      for (const { id } of candidates) {
        const place = yield* releasePlace(id, nowMs).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.option,
        );
        if (Option.isSome(place)) places.set(id, place.value);
      }
    }
    const inLine = candidates
      .map((thread) => ({
        thread,
        failedAtMs: age(thread),
        place: places.get(thread.id) ?? { rank: 2 as const, personAtMs: 0 },
      }))
      .sort(byPlace);
    let queueWakeAtMs = Number.POSITIVE_INFINITY;
    for (const { thread } of inLine) {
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
          const runs = yield* loadFailoverChain(thread.id, thread.latestRunId);
          const decision = limitFallbackDecision({
            thread,
            nowMs,
            providers,
            settings: preferences,
            ...(bridgeBuckets === null ? {} : { bridgeBuckets }),
            runs,
          });
          if (decision.trace !== null) {
            yield* appendRoutingTrace(thread.id, thread.latestRunId, decision.trace, nowMs);
          }
          command = decision.command;
          // A Claude or picked model is worth another machine before it is worth another model.
          if (
            decision.trace !== null &&
            !pendingFallbackReturns.has(thread.id) &&
            prefersOtherHost(thread.modelSelection, decision.trace.selected) &&
            (yield* offerHost(router, scope, {
              threadId: thread.id,
              runId: thread.latestRunId,
              selection: thread.modelSelection,
            })) === "asking"
          ) {
            continue;
          }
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
      if (command.type === "message.dispatch") {
        const target = command.modelSelection ?? thread.modelSelection;
        if (target !== undefined) {
          // Share one read per sweep. Never reroute a pinned resume here. The real
          // attempt must still obtain its lease, including when no meter is configured.
          const providers = yield* loadProviders();
          const buckets = yield* loadBridgeBuckets();
          const decision = pass.check(target.instanceId, target.model, () => {
            const provider = providers.find((p) => p.instanceId === target.instanceId);
            const bucket = provider
              ? findMatchingBridgeBucket(buckets ?? undefined, provider, target.model)
              : undefined;
            return (
              exhaustedUsageWindow(provider, nowMs, target.model) !== undefined ||
              (bucket !== undefined && isBridgeBucketUnavailable(bucket, nowMs, "batch"))
            );
          });
          if (decision !== "cooldown") {
            yield* Effect.logInfo("orchestration-v2.limit-recovery.admission", {
              sourceRun: thread.latestRunId,
              target: target.instanceId,
              model: target.model,
              reset: thread.usageLimitResetAt,
              decision,
              fallback: isFallbackDispatch,
              waitMs: Math.max(0, nowMs - age(thread)),
            });
          }
          if (decision !== "admit") continue;
          const kind = thread.lastErrorClass === "usage_limit" ? "limit" : "seat";
          const answer = queue.ask({
            selection: target,
            kind,
            movedSince: (atMs) => facts.movedSince(target.instanceId, atMs),
            nowMs,
          });
          // The outcome worker shows its place in line, and starts it if this one never can.
          if (!answer.open || queue.strainedSinceMs() !== null) {
            if (!answer.open) queueWakeAtMs = Math.min(queueWakeAtMs, answer.atMs ?? Infinity);
            continue;
          }
          queue.started(thread.id, target, kind, nowMs);
        }
      }
      acted = true;
      const dispatchedFallback =
        isFallbackDispatch &&
        command.type === "message.dispatch" &&
        command.modelSelection !== undefined &&
        thread.modelSelection !== undefined
          ? {
              origin:
                pendingFallbackReturns.get(thread.id)?.originSelection ?? thread.modelSelection,
              fallback: command.modelSelection,
              projectId: thread.projectId ?? null,
            }
          : null;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
          if (
            dispatchedFallback !== null &&
            !isSameSeatSelection(dispatchedFallback.origin, dispatchedFallback.fallback)
          ) {
            pendingFallbackReturns.set(
              thread.id,
              autoFallbackReturnRecord({
                existing: pendingFallbackReturns.get(thread.id),
                threadId: thread.id,
                projectId: dispatchedFallback.projectId,
                origin: dispatchedFallback.origin,
                fallback: dispatchedFallback.fallback,
                usageLimitResetAt: thread.usageLimitResetAt ?? null,
                nowMs,
              }),
            );
            yield* persistFallbackReturns();
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            queue.notStarted(thread.id);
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

    if (autoFallback && pendingFallbackReturns.size > 0) {
      const providers = yield* loadProviders();
      if (providers.length > 0) {
        const bridgeBuckets = yield* loadBridgeBuckets();
        let originsDirty = false;
        for (const [threadId, record] of [...pendingFallbackReturns.entries()]) {
          const projection = yield* projections
            .getRuntimeRecoveryProjection(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const decision = limitFallbackReturnDecision({
            record,
            projection,
            nowMs,
            providers,
            settings: preferences,
            ...(bridgeBuckets === null ? {} : { bridgeBuckets }),
            originRepaired: facts.movedSince(
              record.originSelection.instanceId,
              record.switchedAtMs,
            ),
            yieldsTo: ({ instanceId, model }) =>
              queue.hasWaitingFirst(instanceId) ||
              spareAllowanceAt(
                providers.find((entry) => entry.instanceId === instanceId),
                model,
                nowMs,
              ) > nowMs,
          });
          if (decision.action === "drop") {
            pendingFallbackReturns.delete(threadId);
            originsDirty = true;
            continue;
          }
          if (decision.action === "restore") {
            const restored = yield* threads.dispatch(decision.command).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.return-failed", {
                  threadId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            if (restored) {
              returned.set(
                threadId,
                `Back on ${modelLabel(providers, decision.command.modelSelection)}`,
              );
              pendingFallbackReturns.delete(threadId);
              originsDirty = true;
              acted = true;
            }
          }
        }
        if (originsDirty) {
          yield* persistFallbackReturns();
        }
      }
    }

    const named = pendingFallbackReturns.size > 0 ? yield* loadProviders() : [];
    yield* board.replaceDetours(
      new Map([
        ...returned,
        ...[...pendingFallbackReturns].map(
          ([threadId, { originSelection }]) =>
            [threadId, `Standing in until ${modelLabel(named, originSelection)} is back`] as const,
        ),
      ]),
    );

    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const recoveryWakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    // Only the times a provider named, and the short settling time after a move.
    const returnWakeAt = autoFallback
      ? Math.min(
          Infinity,
          ...[...pendingFallbackReturns.values()].flatMap((record) =>
            [record.originResetAtMs ?? 0, record.switchedAtMs + MIN_AUTO_FALLBACK_RETURN_MS].filter(
              (at) => at > nowMs,
            ),
          ),
        )
      : Infinity;
    const wakeAt = Math.min(recoveryWakeAt ?? Infinity, returnWakeAt, pass.wakeAt, queueWakeAtMs);
    yield* due.record(readVersion, wakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
