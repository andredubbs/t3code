/**
 * The level check behind every other recovery: each sweep reads which threads are unfinished right
 * now and carries out their next action, so a lost event, a restart or a new kind of error cannot
 * drop one. See ThreadOutcome.ts for the decision.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectId, RunId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { sharesFailure } from "@t3tools/shared/fallbackRoutes";
import { routineSpan } from "@t3tools/shared/observability";
import {
  type BridgePoolBucketStatus,
  findMatchingBridgeBucket,
  resolveUsageLimitFallbackSelectionWithTrace,
} from "@t3tools/shared/usageLimits";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };

import { ServerConfig } from "../config.ts";
import { refreshModelFamilies } from "../modelFamilyProjection.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadTierCeiling } from "../tierAdmission.ts";
import { UsageLimitSources } from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import {
  byPlace,
  type ReleasePlace,
  releasePlace,
  spareAllowanceAt,
  supersededBy,
} from "./ReleaseOrder.ts";
import { ReleaseQueue } from "./ReleaseQueue.ts";
import { readRestartPlan } from "./RestartPlan.ts";
import { RouteFacts, RouteFactsFile } from "./RouteFacts.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { offerHost, TurnRouter } from "./TurnRouter.ts";
import {
  affectsLimitRecovery,
  hasOriginWindowRolledOverEarly,
  prefersOtherHost,
  ReportedFallbackMoves,
} from "./UsageLimitRecoveryWorker.ts";
import {
  failureKind,
  formatWhen,
  isRecoveryMessageId,
  isStallInterrupt,
  OUTCOME_BACKLOG_LISTED_MS,
  OUTCOME_BACKLOG_MS,
  OUTCOME_FILED_STALE_MS,
  type OutcomeRun,
  outcomeCommandPrefix,
  outcomeMessageId,
  type OutcomeThread,
  planThreadOutcome,
  type ThreadOutcomePlan,
} from "./ThreadOutcome.ts";
import { WaitReasonBoard } from "./WaitReasonBoard.ts";

export const OUTCOME_SWEEP_MS = 30_000;
/** The gap while turns stand in line, so an accepted one is followed soon. */
const OUTCOME_DRAIN_SWEEP_MS = 5_000;
/** Continuations started per sweep, so a bad hour cannot open every thread at once. */
export const OUTCOME_STARTS_PER_SWEEP = 2;
const HOST_MOVE_AFTER_MS = 5 * 60_000;
const HOST_LINE = "Waiting for this machine to catch up";
const STRETCH_LIMIT = 12;
/** An unchanged thread is read again this often, for facts that do not touch its row. */
const CANDIDATE_CACHE_MS = 5 * 60_000;
const COMMAND = "thread-outcome:";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const decodeRun = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      userMessageId: Text,
      startedAt: Text,
      rootNodeId: Text,
      modelSelection: Schema.optional(ModelSelection),
    }),
  ),
);
const decodeError = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.String,
      nodeId: Text,
      updatedAt: Schema.String,
      failure: OrchestrationV2ProviderFailure,
    }),
  ),
);
const decodeStop = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ message: Text })),
);
const decodeFacts = Schema.decodeUnknownEffect(Schema.fromJsonString(RouteFactsFile));
const encodeFacts = Schema.encodeEffect(Schema.fromJsonString(RouteFactsFile));
const decodeThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      settledOverride: Text,
      snoozedUntil: Text,
      pinnedAt: Text,
      modelSelection: ModelSelection,
      limitRecovery: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            runId: Schema.String,
            resetAt: Text,
            autoResume: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
    }),
  ),
);

interface RunRow {
  readonly run_id: string;
  readonly status: string;
  readonly requested_at: string;
  readonly completed_at: string | null;
  readonly payload_json: string;
}

interface ThreadRow {
  readonly project_id: string | null;
  readonly payload_json: string;
}

/** A settle written by a client is the user's; the server's and agents' are not a dismissal. */
const SOFTWARE_COMMAND = /^(server:|mcp:|command:mcp:|thread-settle:|settle-|thread-outcome:)/;

const AGENT_COMMAND = /^(command:)?mcp:/;

const UNFINISHED = new Set(["failed", "interrupted", "cancelled"]);
const LIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);

interface Candidate {
  readonly thread: OutcomeThread;
  readonly projectId: ProjectId | null;
  readonly settled: boolean;
  readonly pinnedAt: string | null;
}

/** A turn cleared to run again, in line for its account. */
interface Ready {
  readonly candidate: Candidate;
  readonly selection: ModelSelection;
  readonly unsettle: Effect.Effect<boolean>;
}

export const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const board = yield* WaitReasonBoard;
  const moves = yield* ReportedFallbackMoves;
  const facts = yield* RouteFacts;
  const queue = yield* ReleaseQueue;
  const hostResources = Option.getOrUndefined(yield* Effect.serviceOption(HostResources));
  const orchestrator = Option.getOrUndefined(
    yield* Effect.serviceOption(Orchestrator.OrchestratorV2),
  );
  const limitSources = Option.getOrUndefined(yield* Effect.serviceOption(UsageLimitSources));
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const pool = Option.getOrUndefined(yield* Effect.serviceOption(ProviderPoolLeaseService));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));

  // Kept on disk so a restart does not turn work this worker already owns into backlog.
  const startedMs = DateTime.toEpochMillis(yield* DateTime.now);
  let sinceMs = startedMs;
  if (fs !== undefined && path !== undefined && config !== undefined) {
    const file = path.join(config.baseDir, "thread-outcomes-since");
    const saved = yield* fs.readFileString(file).pipe(
      Effect.map((text) => Date.parse(text.trim())),
      Effect.orElseSucceed(() => Number.NaN),
    );
    if (Number.isFinite(saved)) {
      sinceMs = saved;
    } else {
      yield* writeFileStringAtomically({
        filePath: file,
        contents: `${DateTime.formatIso(DateTime.makeUnsafe(startedMs))}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.ignore,
      );
    }
  }

  const factsFile =
    path === undefined || config === undefined
      ? undefined
      : path.join(config.baseDir, "route-facts.json");
  // One empty file per closed incident, named for its key and dated by its last write.
  const incidentsDir =
    path === undefined || config === undefined
      ? undefined
      : path.join(config.baseDir, "closed-incidents");
  facts.load(
    fs === undefined || factsFile === undefined
      ? null
      : yield* fs.readFileString(factsFile).pipe(
          Effect.flatMap(decodeFacts),
          Effect.orElseSucceed(() => null),
        ),
    packageJson.version,
    startedMs,
  );
  const saveFacts =
    fs === undefined || path === undefined || factsFile === undefined
      ? Effect.void
      : Effect.suspend(() => encodeFacts(facts.file())).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: factsFile, contents: `${contents}\n` }),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.ignoreCause({ log: true }),
        );
  const readIncidents =
    fs === undefined || path === undefined || incidentsDir === undefined
      ? Effect.void
      : Effect.gen(function* () {
          for (const key of yield* fs.readDirectory(incidentsDir)) {
            const { mtime } = yield* fs.stat(path.join(incidentsDir, key));
            if (Option.isSome(mtime)) facts.incidentClosed(key, mtime.value.getTime());
          }
        }).pipe(Effect.ignoreCause({ log: true }));

  // Every fact a parked turn can be waiting on arrives as a change, so nothing here polls.
  const due = DueHint.make();
  const router = yield* TurnRouter;
  const scope = yield* Effect.scope;
  router.onAnswer.add(due.invalidate);
  yield* Effect.addFinalizer(() => Effect.sync(() => router.onAnswer.delete(due.invalidate)));
  const observe = Effect.fnUntraced(function* (
    providers: ReadonlyArray<ServerProvider>,
    buckets?: ReadonlyArray<BridgePoolBucketStatus>,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    queue.providers(providers);
    const configs = (yield* settings.getSettings).providerInstances;
    if (!facts.observe({ providers, configs, buckets }, nowMs)) return;
    yield* saveFacts;
    yield* due.invalidate;
    yield* facts.announce;
  });
  const onChange = <A, E>(changes: Stream.Stream<A, E>, act: (item: A) => Effect.Effect<void>) =>
    forkParked(Stream.runForEach(changes, act).pipe(Effect.ignoreCause({ log: true })));
  const logged = <E>(effect: Effect.Effect<void, E>) =>
    effect.pipe(Effect.ignoreCause({ log: true }));
  if (orchestrator !== undefined) {
    yield* onChange(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      Effect.gen(function* () {
        yield* queue.learn(event, DateTime.toEpochMillis(yield* DateTime.now));
        if (affectsLimitRecovery(event)) yield* due.invalidate;
      }),
    );
    yield* onChange(queue.changes, () => due.invalidate);
    queue.listen();
  }
  // Reading the machine's load costs a sample every few seconds, so only while a turn is stopped.
  let watchingHost: Fiber.Fiber<void> | undefined;
  const watchHost = Effect.fnUntraced(function* (stopped: boolean) {
    if (hostResources === undefined || stopped === (watchingHost !== undefined)) return;
    if (watchingHost !== undefined) {
      const watching = watchingHost;
      watchingHost = undefined;
      yield* Fiber.interrupt(watching);
      return;
    }
    watchingHost = yield* Stream.runForEach(hostResources.pressure, (pressure) =>
      Effect.flatMap(DateTime.now, (now) => queue.host(pressure, DateTime.toEpochMillis(now))),
    ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
  });
  if (providerRegistry !== undefined) {
    // What is true at startup is the baseline that later changes are measured against.
    yield* logged(
      providerRegistry.getProviders.pipe(Effect.flatMap((providers) => observe(providers))),
    );
    yield* onChange(providerRegistry.streamChanges, (providers) => logged(observe(providers)));
    yield* onChange(settings.streamChanges, () =>
      logged(
        providerRegistry.getProviders.pipe(
          Effect.flatMap((providers) => observe(providers)),
          Effect.andThen(due.invalidate),
        ),
      ),
    );
  }
  if (limitSources !== undefined) {
    yield* onChange(limitSources.streamChanges, () => due.invalidate);
  }
  if (fs !== undefined && incidentsDir !== undefined) {
    yield* fs.makeDirectory(incidentsDir, { recursive: true }).pipe(Effect.ignore);
    yield* readIncidents;
    yield* onChange(fs.watch(incidentsDir), () =>
      readIncidents.pipe(Effect.andThen(due.invalidate), Effect.andThen(facts.announce)),
    );
  }

  const candidateIds = () => {
    const floor = DateTime.formatIso(
      DateTime.makeUnsafe(sinceMs - OUTCOME_BACKLOG_MS - OUTCOME_BACKLOG_LISTED_MS),
    );
    return sql<{ readonly thread_id: string; readonly version: string }>`
      SELECT t.thread_id, r.run_id || ' ' || r.status || ' ' || t.updated_at AS version
      FROM orchestration_v2_projection_threads t
      JOIN orchestration_v2_projection_runs r
        ON r.thread_id = t.thread_id AND r.ordinal = (
          SELECT max(x.ordinal) FROM orchestration_v2_projection_runs x
          WHERE x.thread_id = t.thread_id
            AND NOT (x.status = 'cancelled' AND json_extract(x.payload_json, '$.startedAt') IS NULL)
        )
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND r.status IN ('failed', 'interrupted', 'cancelled')
        AND COALESCE(r.completed_at, r.requested_at) >= ${floor}
      ORDER BY COALESCE(r.completed_at, r.requested_at)
    `;
  };

  const loadRun = Effect.fnUntraced(function* (
    row: RunRow,
    payload: Effect.Success<ReturnType<typeof decodeRun>>,
  ) {
    const items = yield* sql<{ readonly type: string; readonly payload_json: string }>`
      SELECT type, payload_json FROM orchestration_v2_projection_turn_items
      WHERE run_id = ${row.run_id} AND type IN ('error', 'run_interrupt_request')
    `;
    const [work] = yield* sql<{ readonly worked: number }>`
      SELECT EXISTS(
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE run_id = ${row.run_id} AND type IN ('assistant_message', 'reasoning',
          'command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
      ) AS worked
    `;
    let failure: OrchestrationV2ProviderFailure | null = null;
    let failureAt = "";
    let stop: OutcomeRun["stop"] = null;
    for (const item of items) {
      if (item.type === "run_interrupt_request") {
        const { message } = yield* decodeStop(item.payload_json);
        if (stop !== "meant") stop = isStallInterrupt(message ?? "") ? "watchdog" : "meant";
        continue;
      }
      const error = yield* decodeError(item.payload_json);
      if (
        error.status === "failed" &&
        error.nodeId === payload.rootNodeId &&
        error.updatedAt >= failureAt
      ) {
        failure = error.failure;
        failureAt = error.updatedAt;
      }
    }
    return {
      id: row.run_id as RunId,
      status: row.status as OutcomeRun["status"],
      endedAtMs: Date.parse(row.completed_at ?? row.requested_at),
      selection: payload.modelSelection ?? null,
      recovery: isRecoveryMessageId(payload.userMessageId ?? ""),
      reachedModel: work?.worked === 1,
      failure,
      stop,
    } satisfies OutcomeRun;
  });

  const loadCandidate = Effect.fnUntraced(function* (threadId: string, nowMs: number) {
    const runRows = yield* sql<RunRow>`
      SELECT run_id, status, requested_at, completed_at, payload_json
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} ORDER BY ordinal DESC LIMIT ${STRETCH_LIMIT}
    `;
    const runs: Array<OutcomeRun> = [];
    for (const row of runRows) {
      const payload = yield* decodeRun(row.payload_json);
      if (row.status === "cancelled" && payload.startedAt == null) continue;
      if (LIVE.has(row.status)) return null;
      if (!UNFINISHED.has(row.status)) break;
      runs.push(yield* loadRun(row, payload));
    }
    const [row] = yield* sql<ThreadRow>`
      SELECT project_id, payload_json
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `;
    const latest = runs[0];
    if (row === undefined || latest === undefined) return null;
    const body = yield* decodeThread(row.payload_json);
    const settled = body.settledOverride === "settled";
    let dismissed = false;
    if (settled) {
      const [event] = yield* sql<{
        readonly command_id: string | null;
        readonly occurred_at: string;
      }>`
        SELECT command_id, occurred_at FROM orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id = ${threadId} AND event_type = 'thread.settled'
        ORDER BY sequence DESC LIMIT 1
      `;
      // A thread with no settle event was created hidden, which dismisses nothing.
      dismissed =
        event?.command_id != null &&
        (!SOFTWARE_COMMAND.test(event.command_id) ||
          // An agent that filed it after it stopped was done with it, unless it only just stopped.
          (AGENT_COMMAND.test(event.command_id) &&
            Date.parse(event.occurred_at) > latest.endedAtMs &&
            nowMs - latest.endedAtMs > OUTCOME_FILED_STALE_MS));
    }
    const superseded = yield* supersededBy(ThreadId.make(threadId), latest.endedAtMs).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    // A live question dies with the turn that asked it: no answer can reach it, so the turn asks again.
    const [request] = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = ${threadId} AND status = 'pending'
        AND COALESCE(json_extract(payload_json, '$.responseCapability.type'), '') != 'live' LIMIT 1
    `;
    const [parent] = yield* sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_v2_projection_subagents
      WHERE child_thread_id = ${threadId}
        AND completion_delivery_state IN ('delivered', 'acknowledged', 'disposed') LIMIT 1
    `;
    const recovery = body.limitRecovery?.runId === latest.id ? body.limitRecovery : null;
    const resetAtMs = recovery?.resetAt == null ? Number.NaN : Date.parse(recovery.resetAt);
    return {
      projectId: (row.project_id as ProjectId | null) ?? null,
      settled,
      pinnedAt: body.pinnedAt ?? null,
      thread: {
        id: ThreadId.make(threadId),
        selection: latest.selection?.pinned === true ? latest.selection : body.modelSelection,
        // A recovery the user switched off is theirs to resume.
        dismissed: dismissed || (recovery !== null && recovery.autoResume !== true),
        filedAway: settled,
        snoozedUntilMs: body.snoozedUntil == null ? null : Date.parse(body.snoozedUntil),
        waitingOnInput: request !== undefined,
        armedResumeAtMs: resetAtMs > nowMs ? resetAtMs : null,
        parentTold: parent !== undefined,
        superseded,
        runs,
      },
    } satisfies Candidate;
  });

  const ourPins = () =>
    sql<{ readonly thread_id: string; readonly pinned_at: string }>`
      SELECT t.thread_id, json_extract(t.payload_json, '$.pinnedAt') AS pinned_at
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND json_extract(t.payload_json, '$.pinnedAt') IS NOT NULL
        AND (
          SELECT e.command_id FROM orchestration_events e
          WHERE e.application_event_version = 2 AND e.aggregate_kind = 'thread'
            AND e.stream_id = t.thread_id AND e.event_type = 'thread.pinned'
          ORDER BY e.sequence DESC LIMIT 1
        ) LIKE 'thread-outcome:%'
    `;

  const dispatch = (command: Parameters<typeof threads.dispatch>[0]) =>
    threads.dispatch(command).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.thread-outcome.dispatch-refused", {
          commandId: command.commandId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );

  let lastSweepMs = Number.NEGATIVE_INFINITY;
  let gapMs = OUTCOME_SWEEP_MS;
  // Reading a few hundred threads takes seconds on a large database, and most never change.
  const cache = new Map<
    string,
    { readonly version: string; readonly readMs: number; readonly candidate: Candidate | null }
  >();
  let pinned: Map<ThreadId, string> | null = null;
  // Logged only when it changes, so the server log records each decision once.
  const announced = new Map<string, string>();

  return Effect.fn("ThreadOutcomeWorker.sweep", { attributes: routineSpan })(function* (
    at?: number,
  ) {
    const nowMs = at ?? DateTime.toEpochMillis(yield* DateTime.now);
    if (nowMs - lastSweepMs < gapMs) return;
    if (at === undefined && (yield* due.isIdle(nowMs))) return;
    lastSweepMs = nowMs;
    const readVersion = yield* due.version;
    let wakeAtMs = Number.POSITIVE_INFINITY;
    const preferences = yield* settings.getSettings;
    const providers: ReadonlyArray<ServerProvider> =
      providerRegistry === undefined ? [] : yield* providerRegistry.getProviders;
    if (providers.length === 0) return;
    let buckets: ReadonlyArray<BridgePoolBucketStatus> | undefined;
    let read = false;
    const restartPlan = readRestartPlan();
    const lines = new Map<ThreadId, string>();
    const pins = new Map<
      string,
      Array<{
        threadId: ThreadId;
        runId: RunId;
        pinned: boolean;
        line: string;
        unsettle: ReturnType<typeof dispatch> | Effect.Effect<boolean>;
      }>
    >();
    let starts = 0;
    const ready: Array<Ready> = [];
    let stopped = false;
    const announceDecision = Effect.fnUntraced(function* (
      threadId: ThreadId,
      runId: RunId,
      decision: string,
      incident?: string,
    ) {
      if (announced.get(threadId) === decision) return;
      announced.set(threadId, decision);
      if (decision === "none") return;
      yield* Effect.logInfo("orchestration-v2.thread-outcome.decision", {
        threadId,
        runId,
        decision,
        ...(incident === undefined ? {} : { incident }),
      });
    });
    const accountName = (instanceId: string) =>
      providers.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId;

    if (pinned === null) {
      pinned = new Map(
        (yield* ourPins()).map((pin) => [ThreadId.make(pin.thread_id), pin.pinned_at]),
      );
    }
    for (const { thread_id: threadId, version } of yield* candidateIds()) {
      // Database reads here are synchronous; let requests through between threads.
      yield* Effect.yieldNow;
      yield* Effect.gen(function* () {
        const planFor = ({ thread, projectId }: Candidate) =>
          planThreadOutcome({
            thread,
            nowMs,
            sinceMs,
            accountName,
            seatRefusals: queue.refusals(),
            ranSince: queue.ranSince,
            wasStrainedAt: queue.wasStrainedAt,
            routeMovedSince: facts.movedSince,
            serverChangedAtMs: facts.serverChangedAtMs(),
            reopenedEarly: (originSelection, originResetAtMs) =>
              hasOriginWindowRolledOverEarly({
                originSelection,
                originResetAtMs,
                providers,
                ...(buckets === undefined ? {} : { bridgeBuckets: buckets }),
              }),
            sharesFailure: (failed, { instanceId, model }) => {
              const find = (id: string) => providers.find((entry) => entry.instanceId === id);
              const own = find(instanceId);
              return own === undefined
                ? failed.instanceId === instanceId
                : sharesFailure(failed, find(failed.instanceId), own, model);
            },
            pickAccount: (excluded, failures) => {
              const current = thread.selection;
              if (current.pinned === true || preferences.autoFallbackLimitedThreads !== true) {
                return excluded.has(current.instanceId) ? null : current;
              }
              const tier = threadTierCeiling(thread.id);
              const found = resolveUsageLimitFallbackSelectionWithTrace({
                current,
                providers,
                settings: preferences,
                fallbackSelection: preferences.fallbackModelSelection,
                projectId,
                now: nowMs,
                excludedInstanceIds: excluded,
                failures,
                ...(buckets === undefined ? {} : { bridgeBuckets: buckets }),
                allowSiblingSeats: true,
                allowBridgeDiscovery: true,
                ...(tier === undefined ? {} : { tierIntent: tier }),
                lane: "batch",
              }).resolution;
              return found?.selection ?? (excluded.has(current.instanceId) ? null : current);
            },
          });

        const cached = cache.get(threadId);
        const fresh = cached?.version === version && nowMs - cached.readMs < CANDIDATE_CACHE_MS;
        let candidate = fresh ? cached.candidate : yield* loadCandidate(threadId, nowMs);
        if (!fresh) cache.set(threadId, { version, readMs: nowMs, candidate });
        if (candidate === null) return;
        const first = candidate.thread.runs[0]!;
        // The other Mac is still working on these.
        if (restartPlan?.held.includes(candidate.thread.id)) return;
        if (restartPlan?.holdAll && first.status !== "failed") return;
        // The quota wait queue owns limited turns when it is on.
        if (preferences.quotaWaitQueue === true && first.failure?.class === "usage_limit") return;
        if (!read) {
          read = true;
          if (pool !== undefined) buckets = (yield* pool.getPoolStatus()) ?? undefined;
          yield* observe(providers, buckets);
        }
        refreshModelFamilies();
        let plan: ThreadOutcomePlan = planFor(candidate);
        // Only start a continuation from what the database says now, never from the cache.
        if (plan.kind === "continue" && fresh) {
          candidate = yield* loadCandidate(threadId, nowMs);
          if (candidate === null) return;
          plan = planFor(candidate);
        }
        const { thread, settled } = candidate;
        const latest = thread.runs[0]!;

        if (plan.kind === "continue") {
          const { instanceId, model } = plan.selection;
          const provider = providers.find((entry) => entry.instanceId === instanceId);
          const bucket = provider && findMatchingBridgeBucket(buckets, provider, model);
          const cooldownUntil = Date.parse(bucket?.t3CooldownUntil ?? "");
          // The local refusal age can elapse while the pool still holds this exact model.
          if (cooldownUntil > nowMs) {
            plan = {
              kind: "wait",
              untilMs: cooldownUntil,
              line: `Retrying ${formatWhen(cooldownUntil, nowMs)} when the account frees up`,
            };
          }
        }

        // The account is what failed: another machine may hold the same model on a working one.
        if (
          thread.selection.pinned !== true &&
          latest.selection !== null &&
          latest.selection.instanceId === thread.selection.instanceId &&
          failureKind(latest.failure) !== "other" &&
          (plan.kind === "ask" ||
            (plan.kind === "wait" && plan.line !== null) ||
            plan.kind === "continue") &&
          prefersOtherHost(thread.selection, plan.kind === "continue" ? plan.selection : null) &&
          router.primaryOf?.(thread.id) === undefined &&
          (yield* offerHost(router, scope, {
            threadId: thread.id,
            runId: latest.id,
            selection: thread.selection,
          })) === "asking"
        ) {
          return;
        }

        if (plan.kind !== "continue") {
          yield* announceDecision(
            thread.id,
            latest.id,
            plan.kind !== "none"
              ? `${plan.kind} ${plan.line}`
              : thread.superseded === null
                ? "none"
                : `dropped, ${thread.superseded}`,
            plan.kind === "wait" ? plan.incident : undefined,
          );
        }
        if (plan.kind === "none") return;
        stopped = true;

        // Waiting is quiet: a filed thread comes back when it starts or truly needs the user.
        const unsettle = settled
          ? dispatch({
              type: "thread.unsettle",
              commandId: CommandId.make(`${COMMAND}unsettle:${latest.id}`),
              threadId: thread.id,
              reason: "user",
            })
          : Effect.succeed(true);

        if (plan.kind === "continue") {
          ready.push({ candidate, selection: plan.selection, unsettle });
          return;
        }
        if (plan.kind === "wait") {
          wakeAtMs = Math.min(wakeAtMs, plan.untilMs);
          if (plan.line !== null) lines.set(thread.id, plan.line);
        } else {
          const group = pins.get(plan.pin) ?? [];
          group.push({
            threadId: thread.id,
            runId: latest.id,
            pinned: candidate.pinnedAt !== null,
            line: plan.line,
            unsettle,
          });
          pins.set(plan.pin, group);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.thread-outcome.failed", { threadId, cause }),
        ),
      );
    }

    const start = Effect.fnUntraced(function* ({ candidate, selection, unsettle }: Ready) {
      const { thread, projectId } = candidate;
      const latest = thread.runs[0]!;
      const origin = thread.selection;
      yield* unsettle;
      queue.started(thread.id, selection, failureKind(latest.failure), nowMs);
      const started = yield* dispatch({
        type: "message.dispatch",
        // A rejected command id stays rejected, so each minute may ask again. The run can
        // only be continued while it is the latest, so this never starts it twice.
        commandId: CommandId.make(
          `${outcomeCommandPrefix(latest.id)}${Math.floor(nowMs / 60_000)}`,
        ),
        messageId: MessageId.make(outcomeMessageId(latest.id)),
        threadId: thread.id,
        manualContinuationOfRunId: latest.id,
        modelSelection: selection,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Retried because the last run did not finish",
        },
      });
      if (!started) queue.notStarted(thread.id);
      // The move is borrowed: the thread goes back to its own account once it is idle there.
      if (
        started &&
        (selection.instanceId !== origin.instanceId || selection.model !== origin.model)
      ) {
        moves.push({
          threadId: thread.id,
          projectId,
          origin,
          fallback: selection,
          usageLimitResetAt:
            latest.failure?.class === "usage_limit" ? (latest.failure.resetAt ?? null) : null,
          nowMs,
        });
      }
    });

    const line: Array<Ready & { readonly place: ReleasePlace; readonly failedAtMs: number }> = [];
    for (const entry of ready) {
      const { thread } = entry.candidate;
      const place = yield* releasePlace(thread.id, nowMs).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        // A place that cannot be read costs the thread its turn in line, never its restart.
        Effect.orElseSucceed((): ReleasePlace => ({ rank: 2, personAtMs: 0 })),
      );
      line.push({ ...entry, place, failedAtMs: thread.runs[0]!.endedAtMs });
    }
    line.sort(byPlace);
    const ahead = new Map<string, number>();
    const waitingFirst = new Set<string>();
    for (const entry of line) {
      const { thread } = entry.candidate;
      const latest = thread.runs[0]!;
      const { instanceId, model } = entry.selection;
      const account = accountName(instanceId);
      const before = ahead.get(instanceId) ?? 0;
      let reason: string | null = null;
      const strainedSinceMs = queue.strainedSinceMs();
      if (strainedSinceMs !== null) {
        // A build spikes the load for a minute or two. A move is for a machine that stays full.
        const moveAtMs = strainedSinceMs + HOST_MOVE_AFTER_MS;
        if (nowMs >= moveAtMs && thread.selection.pinned !== true) {
          const { selection } = thread;
          yield* offerHost(router, scope, { threadId: thread.id, runId: latest.id, selection });
        } else if (nowMs < moveAtMs) {
          wakeAtMs = Math.min(wakeAtMs, moveAtMs);
        }
        reason = HOST_LINE;
      } else {
        const answer = queue.ask({
          selection: entry.selection,
          kind: failureKind(latest.failure),
          movedSince: (atMs) => facts.movedSince(instanceId, atMs),
          nowMs,
        });
        const spareAtMs =
          entry.place.rank < 3
            ? nowMs
            : spareAllowanceAt(
                providers.find((provider) => provider.instanceId === instanceId),
                model,
                nowMs,
              );
        if (!answer.open) {
          if (answer.atMs !== undefined) wakeAtMs = Math.min(wakeAtMs, answer.atMs);
          reason =
            answer.why === "crash"
              ? `Waiting for ${account} to answer again`
              : before === 0
                ? `Next in line for ${account}`
                : `In line for ${account}, ${before} ahead`;
        } else if (starts >= OUTCOME_STARTS_PER_SWEEP || (entry.place.rank === 3 && before > 0)) {
          reason = `In line for ${account}${before === 0 ? "" : `, ${before} ahead`}`;
        } else if (spareAtMs > nowMs) {
          wakeAtMs = Math.min(wakeAtMs, spareAtMs);
          reason = `Waiting for ${account} to have room to spare`;
        }
      }
      if (reason !== null) {
        ahead.set(instanceId, before + 1);
        if (entry.place.rank < 2) waitingFirst.add(instanceId);
        lines.set(thread.id, reason);
        yield* announceDecision(thread.id, latest.id, `queued ${reason}`);
        continue;
      }
      starts += 1;
      yield* announceDecision(thread.id, latest.id, `continue on ${instanceId}`);
      yield* start(entry);
    }
    queue.setWaitingFirst(waitingFirst);
    gapMs = line.length > starts ? OUTCOME_DRAIN_SWEEP_MS : OUTCOME_SWEEP_MS;
    yield* watchHost(stopped);

    // One pinned thread stands for every thread that needs the same thing.
    const wanted = new Set<ThreadId>();
    for (const group of pins.values()) {
      const chosen = group.find((entry) => pinned?.has(entry.threadId)) ?? group[0]!;
      wanted.add(chosen.threadId);
      lines.set(chosen.threadId, chosen.line);
      yield* chosen.unsettle;
      // Already pinned, by us or by the user.
      if (chosen.pinned || pinned.has(chosen.threadId)) continue;
      const added = yield* dispatch({
        type: "thread.pin",
        commandId: CommandId.make(`${COMMAND}pin:${chosen.runId}`),
        threadId: chosen.threadId,
      });
      if (added) pinned.set(chosen.threadId, chosen.runId);
    }
    for (const [threadId, stamp] of pinned) {
      if (wanted.has(threadId)) continue;
      yield* dispatch({
        type: "thread.unpin",
        commandId: CommandId.make(`${COMMAND}unpin:${threadId}:${stamp}`),
        threadId,
      });
      pinned.delete(threadId);
    }
    yield* board.replaceOutcomes(lines);
    // Two starts per sweep, so one that started anything looks again at the next tick.
    if (starts > 0) return;
    // The pool names when each of its holds ends, and any of them can open a route.
    for (const { t3CooldownUntil } of buckets ?? []) {
      const endsMs = Date.parse(t3CooldownUntil ?? "");
      if (endsMs > nowMs) wakeAtMs = Math.min(wakeAtMs, endsMs);
    }
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.String("T3CODE_THREAD_OUTCOMES").pipe(Config.withDefault("on"));
    if (enabled === "off") return;
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("thread-outcomes", sweep().pipe(Effect.ignoreCause({ log: true })));
  }),
);
