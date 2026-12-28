import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import {
  DEFAULT_WAIT_OR_SWITCH_COSTS,
  EMPTY_QUOTA_QUEUE,
  allocateQuotaQueue,
  attemptIdentity,
  gateAccepted,
  gateRefused,
  gateWithResetHint,
  newGate,
  quotaSeatKey,
  reconcileIntent,
  sameModelSelection,
  type ObservedRun,
  type ObservedThread,
  type QuotaQueueIntent,
  type QuotaQueueState,
  type QuotaSeatGate,
} from "@t3tools/shared/quotaQueue";
import {
  type BridgePoolBucketStatus,
  compatibleQuotaRoutes,
  exhaustedUsageWindow,
  findMatchingBridgeBucket,
  isBridgeBucketUnavailable,
  quotaBucketIdFor,
} from "@t3tools/shared/usageLimits";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderPoolLeaseService } from "./ProviderPoolAdmission.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Failures older than this are left alone when the queue starts, so it never ambushes old work. */
export const QUOTA_QUEUE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FINISHED_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
/** Compresses backoff and wait thresholds together, for replaying an incident in minutes. */
const TIME_SCALE = (() => {
  const value = Number(process.env.T3CODE_QUOTA_QUEUE_TIME_SCALE ?? "1");
  return Number.isFinite(value) && value > 0 ? value : 1;
})();
const COSTS = {
  ...DEFAULT_WAIT_OR_SWITCH_COSTS,
  baseWaitMs: DEFAULT_WAIT_OR_SWITCH_COSTS.baseWaitMs * TIME_SCALE,
  waitMsPerReplayToken: DEFAULT_WAIT_OR_SWITCH_COSTS.waitMsPerReplayToken * TIME_SCALE,
};
const CAPACITY_MESSAGE =
  /no eligible capacity|cooldown|quota|rate.?limit|resource_exhausted|usage limit|failed to open .* provider session/i;

interface FailureRow {
  readonly class?: string;
  readonly message?: string;
  readonly resetAt?: string | null;
}

interface RunRow {
  readonly run_id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly payload_json: string;
  readonly failure_json: string | null;
}

/** Plain JSON for the queue's own file and journal; their shapes are ours. */
function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function isoAt(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function parseJson<T>(value: string | null | undefined): T | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

/** A turn its seat refused: a usage limit, or a capacity refusal before the turn started. */
export function isCapacityFailure(
  failure: FailureRow | undefined,
  startedAt: string | null | undefined,
): boolean {
  if (failure === undefined) return false;
  if (failure.class === "usage_limit") return true;
  return startedAt == null && CAPACITY_MESSAGE.test(failure.message ?? "");
}

function observedRun(row: RunRow): ObservedRun & {
  readonly selection: ModelSelection | undefined;
  readonly startedAtIso: string | null;
  readonly failure: FailureRow | undefined;
} {
  const run = parseJson<{
    userMessageId?: string;
    startedAt?: string | null;
    completedAt?: string | null;
    modelSelection?: ModelSelection;
    restartContinuationOfRunId?: string;
  }>(row.payload_json);
  const failure = parseJson<{ failure?: FailureRow; text?: string; title?: string }>(
    row.failure_json,
  );
  const failureInfo: FailureRow | undefined =
    failure === undefined
      ? undefined
      : {
          ...failure.failure,
          message: failure.failure?.message ?? failure.text ?? failure.title ?? "",
        };
  const startedAtIso = run?.startedAt ?? null;
  return {
    id: row.run_id,
    ordinal: row.ordinal,
    status: row.status,
    userMessageId: run?.userMessageId ?? null,
    startedAt: startedAtIso !== null,
    capacityFailure: row.status === "failed" && isCapacityFailure(failureInfo, startedAtIso),
    continuationOf: run?.restartContinuationOfRunId ?? null,
    endedAtMs: run?.completedAt ? Date.parse(run.completedAt) : null,
    selection: run?.modelSelection,
    startedAtIso,
    failure: failureInfo,
  };
}

const affectsQueue = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type.startsWith("thread.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const pool = Option.getOrUndefined(yield* Effect.serviceOption(ProviderPoolLeaseService));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;
  const stateFile = path.join(serverConfig.baseDir, "quota-wait-queue.json");
  const journalFile = path.join(serverConfig.baseDir, "logs", "quota-wait-queue.jsonl");

  let state: QuotaQueueState = yield* fs.readFileString(stateFile).pipe(
    Effect.map((text) => parseJson<QuotaQueueState>(text)),
    Effect.map((loaded) => (loaded?.version === 1 ? loaded : EMPTY_QUOTA_QUEUE)),
    Effect.orElseSucceed(() => EMPTY_QUOTA_QUEUE),
  );
  let lastIngestMs: number | undefined;

  const persist = Effect.fn("QuotaWaitQueue.persist")(function* () {
    yield* writeFileStringAtomically({
      filePath: stateFile,
      contents: `${toJson(state)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });
  const journal = (atMs: number, entry: Record<string, unknown>) =>
    fs.makeDirectory(path.dirname(journalFile), { recursive: true }).pipe(
      Effect.andThen(
        fs.writeFileString(journalFile, `${toJson({ at: isoAt(atMs), ...entry })}\n`, {
          flag: "a",
        }),
      ),
      Effect.ignoreCause({ log: false }),
    );

  const readThreadRuns = (threadId: string, fromOrdinal: number) =>
    sql<RunRow>`
      SELECT r.run_id, r.ordinal, r.status, r.payload_json, (
        SELECT item.payload_json FROM orchestration_v2_projection_turn_items item
        WHERE item.thread_id = r.thread_id AND item.run_id = r.run_id
          AND item.type = 'error' AND item.status = 'failed'
        ORDER BY item.updated_at DESC LIMIT 1
      ) AS failure_json
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = ${threadId} AND r.ordinal >= ${fromOrdinal}
      ORDER BY r.ordinal`;

  const readThread = Effect.fn("QuotaWaitQueue.readThread")(function* (threadId: string) {
    const rows = yield* sql<{
      readonly payload_json: string;
      readonly deleted_at: string | null;
      readonly archived_at: string | null;
    }>`SELECT payload_json, deleted_at, archived_at FROM orchestration_v2_projection_threads
       WHERE thread_id = ${threadId}`;
    const row = rows[0];
    if (row === undefined) return undefined;
    const thread = parseJson<{
      modelSelection?: ModelSelection;
      providerInstanceId?: string;
      projectId?: string | null;
      settledOverride?: string | null;
    }>(row.payload_json);
    return {
      selection: thread?.modelSelection ?? null,
      providerInstanceId: thread?.providerInstanceId ?? null,
      projectId: thread?.projectId ?? null,
      closed:
        row.deleted_at !== null ||
        row.archived_at !== null ||
        thread?.settledOverride === "settled",
    };
  });

  const readContextTokens = (threadId: string) =>
    sql<{ readonly tokens: number | null }>`
      SELECT MAX(json_extract(payload_json, '$.tokenUsage.usedTokens')) AS tokens FROM (
        SELECT payload_json FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ${threadId} ORDER BY rowid DESC LIMIT 40
      )`.pipe(Effect.map((rows) => rows[0]?.tokens ?? null));

  /** Threads whose latest run their seat refused, updated since `sinceIso`. */
  const readRefusedThreads = (sinceIso: string) =>
    sql<{ readonly thread_id: string } & RunRow>`
      SELECT t.thread_id, r.run_id, r.ordinal, r.status, r.payload_json, (
        SELECT item.payload_json FROM orchestration_v2_projection_turn_items item
        WHERE item.thread_id = r.thread_id AND item.run_id = r.run_id
          AND item.type = 'error' AND item.status = 'failed'
        ORDER BY item.updated_at DESC LIMIT 1
      ) AS failure_json
      FROM orchestration_v2_projection_threads t
      INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
        SELECT latest.run_id FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id = t.thread_id AND latest.status <> 'queued'
        ORDER BY latest.ordinal DESC LIMIT 1
      )
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
        AND t.updated_at >= ${sinceIso} AND r.status = 'failed'`;

  const adoptFile = path.join(serverConfig.baseDir, "quota-wait-queue.adopt.json");
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsQueue(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

  const setGate = (gate: QuotaSeatGate) => {
    state = { ...state, gates: { ...state.gates, [gate.key]: gate } };
  };
  const gateFor = (key: string) => state.gates[key] ?? newGate(key);
  const setIntent = (intent: QuotaQueueIntent) => {
    state = {
      ...state,
      intents: state.intents.map((candidate) => (candidate.id === intent.id ? intent : candidate)),
    };
  };

  return Effect.fn("QuotaWaitQueue.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    if (preferences.quotaWaitQueue !== true) {
      yield* due.record(readVersion, Number.POSITIVE_INFINITY, nowMs);
      return;
    }
    const providers: readonly ServerProvider[] =
      providerRegistry === undefined
        ? []
        : yield* providerRegistry.getProviders.pipe(
            Effect.orElseSucceed(() => [] as readonly ServerProvider[]),
          );
    const bridgeBuckets: readonly BridgePoolBucketStatus[] | undefined =
      pool === undefined
        ? undefined
        : ((yield* pool.getPoolStatus().pipe(Effect.orElseSucceed(() => null))) ?? undefined);
    const seatOf = (selection: ModelSelection) =>
      quotaSeatKey(selection, quotaBucketIdFor({ selection, providers, bridgeBuckets }));
    let dirty = false;

    // 1. Take custody of turns whose seat refused them. One closure per seat, however many hit it.
    const sinceMs =
      lastIngestMs === undefined ? nowMs - QUOTA_QUEUE_LOOKBACK_MS : lastIngestMs - 60_000;
    const refused = yield* readRefusedThreads(isoAt(sinceMs)).pipe(Effect.orElseSucceed(() => []));
    lastIngestMs = nowMs;
    // Turns an operator hands over, such as runs an automated rescue interrupted.
    const adopted = yield* fs.readFileString(adoptFile).pipe(
      Effect.map(
        (text) => parseJson<ReadonlyArray<{ threadId: string; runId: string }>>(text) ?? [],
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<{ threadId: string; runId: string }>),
    );
    const adoptedRows: Array<{ readonly thread_id: string } & RunRow> = [];
    for (const entry of adopted) {
      const ordinal = Number(/ordinal:(\d+)$/.exec(entry.runId)?.[1] ?? 0);
      const rows = yield* readThreadRuns(entry.threadId, ordinal).pipe(
        Effect.orElseSucceed(() => []),
      );
      const latest = rows.filter((candidate) => candidate.status !== "queued").at(-1);
      if (
        latest?.run_id === entry.runId &&
        (latest.status === "failed" || latest.status === "interrupted")
      ) {
        adoptedRows.push({ ...latest, thread_id: entry.threadId });
      }
      yield* journal(nowMs, {
        event: "adopt-request",
        ...entry,
        accepted: latest?.run_id === entry.runId,
      });
    }
    if (adopted.length > 0) yield* fs.remove(adoptFile).pipe(Effect.orElseSucceed(() => undefined));
    const adoptedIds = new Set(adoptedRows.map((row) => row.run_id));
    for (const row of [...refused, ...adoptedRows]) {
      const run = observedRun(row);
      if (run.selection === undefined) continue;
      if (!run.capacityFailure && !adoptedIds.has(run.id)) continue;
      const open = state.intents.find(
        (intent) =>
          intent.threadId === row.thread_id &&
          intent.state !== "done" &&
          intent.state !== "cancelled",
      );
      if (open !== undefined) continue;
      if (state.intents.some((intent) => intent.attempts.some((a) => a.runId === run.id))) continue;
      const id = `${row.thread_id}:${run.id}`;
      if (state.intents.some((intent) => intent.id === id)) continue;
      const earlier = [...state.intents]
        .reverse()
        .find((intent) => intent.threadId === row.thread_id);
      const thread = yield* readThread(row.thread_id).pipe(Effect.orElseSucceed(() => undefined));
      if (thread === undefined || thread.closed) continue;
      // The thread's selection is the choice; the failed run may have been on a route. A route
      // the queue itself applied never counts.
      const chosen =
        run.selection.pinned === true
          ? run.selection
          : earlier !== undefined &&
              earlier.attempts.some((attempt) =>
                sameModelSelection(attempt.route, thread.selection),
              )
            ? earlier.chosen
            : (thread.selection ?? run.selection);
      const seatKey = seatOf(run.selection);
      const resetMs = run.failure?.resetAt ? Date.parse(run.failure.resetAt) : Number.NaN;
      setGate(
        gateRefused(
          gateFor(seatKey),
          nowMs,
          Number.isFinite(resetMs) ? resetMs : undefined,
          run.failure?.message?.slice(0, 200),
          TIME_SCALE,
        ),
      );
      const contextTokens = yield* readContextTokens(row.thread_id).pipe(
        Effect.orElseSucceed(() => null),
      );
      state = {
        ...state,
        intents: [
          ...state.intents,
          {
            id,
            threadId: row.thread_id,
            sourceRunId: run.id,
            chosen,
            seatKey: seatOf(chosen),
            enqueuedAtMs: nowMs,
            contextTokens,
            state: "waiting",
            attempts: [],
          },
        ],
      };
      dirty = true;
      yield* journal(nowMs, { event: "enqueued", threadId: row.thread_id, run: run.id, seatKey });
    }

    // 2. Reconcile every open intent with what actually ran.
    for (const intent of state.intents) {
      if (intent.state === "done" || intent.state === "cancelled") continue;
      const thread = yield* readThread(intent.threadId).pipe(Effect.orElseSucceed(() => undefined));
      const sourceOrdinal = Number(/ordinal:(\d+)$/.exec(intent.sourceRunId)?.[1] ?? 0);
      const rows =
        thread === undefined
          ? []
          : yield* readThreadRuns(intent.threadId, Math.max(0, sourceOrdinal)).pipe(
              Effect.orElseSucceed(() => []),
            );
      const runs = rows.map(observedRun);
      const observed: ObservedThread = {
        exists: thread !== undefined,
        archivedOrSettled: thread?.closed === true,
        selection: thread?.selection ?? null,
        runs,
        sourceRunOrdinal: sourceOrdinal,
      };
      let next = intent;
      // A selection the queue did not apply is a new choice.
      const routes = intent.attempts.map((attempt) => attempt.route);
      if (
        thread?.selection &&
        intent.chosen.pinned !== true &&
        !sameModelSelection(thread.selection, intent.chosen) &&
        !routes.some((route) => sameModelSelection(route, thread.selection))
      ) {
        next = { ...next, chosen: thread.selection, seatKey: seatOf(thread.selection) };
        yield* journal(nowMs, { event: "chosen-changed", threadId: intent.threadId });
      }
      const result = reconcileIntent(next, observed, nowMs);
      for (const seatEvent of result.seatEvents) {
        const last = result.intent.attempts.at(-1);
        const run = runs.find((candidate) => candidate.id === last?.runId);
        const resetMs = run?.failure?.resetAt ? Date.parse(run.failure.resetAt) : Number.NaN;
        setGate(
          seatEvent.kind === "accepted"
            ? gateAccepted(gateFor(seatEvent.seatKey), nowMs)
            : gateRefused(
                gateFor(seatEvent.seatKey),
                nowMs,
                Number.isFinite(resetMs) ? resetMs : undefined,
                run?.failure?.message?.slice(0, 200),
                TIME_SCALE,
              ),
        );
        yield* journal(nowMs, {
          event: `seat-${seatEvent.kind}`,
          seatKey: seatEvent.seatKey,
          threadId: intent.threadId,
        });
      }
      if (toJson(result.intent) !== toJson(intent)) {
        setIntent(result.intent);
        dirty = true;
        if (result.intent.state !== intent.state) {
          yield* journal(nowMs, {
            event: `intent-${result.intent.state}`,
            threadId: intent.threadId,
            reason: result.intent.doneReason,
          });
        }
      }
    }

    // 3. After a routed turn, put the thread back on its chosen selection.
    for (const intent of state.intents) {
      if (intent.state !== "done" || intent.restoredChosen === true) continue;
      const last = intent.attempts.at(-1);
      if (last === undefined || sameModelSelection(last.route, intent.chosen)) continue;
      const thread = yield* readThread(intent.threadId).pipe(Effect.orElseSucceed(() => undefined));
      if (
        thread === undefined ||
        thread.closed ||
        !sameModelSelection(thread.selection, last.route)
      ) {
        setIntent({ ...intent, restoredChosen: true });
        dirty = true;
        continue;
      }
      const restore = {
        type: modelSelectionCommandType(thread.providerInstanceId as never, intent.chosen),
        commandId: CommandId.make(`quota-queue-restore:${intent.id}:${last.n}`),
        threadId: ThreadId.make(intent.threadId),
        modelSelection: intent.chosen,
      } as OrchestrationV2Command;
      const ok = yield* threads.dispatch(restore).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (ok) {
        setIntent({ ...intent, restoredChosen: true });
        dirty = true;
        yield* journal(nowMs, { event: "chosen-restored", threadId: intent.threadId });
      }
    }

    // A seat the pool or its own usage window already reports exhausted starts closed.
    for (const intent of state.intents) {
      if (intent.state !== "waiting" || state.gates[intent.seatKey] !== undefined) continue;
      const provider = providers.find((entry) => entry.instanceId === intent.chosen.instanceId);
      const window = exhaustedUsageWindow(provider, nowMs, intent.chosen.model);
      const bucket =
        provider === undefined
          ? undefined
          : findMatchingBridgeBucket(bridgeBuckets, provider, intent.chosen.model);
      const bucketDown = bucket !== undefined && isBridgeBucketUnavailable(bucket, nowMs, "batch");
      if (window === undefined && !bucketDown) continue;
      const hint = Date.parse(window?.resetsAt ?? bucket?.resetAt ?? "");
      setGate(
        gateRefused(
          newGate(intent.seatKey),
          nowMs,
          Number.isFinite(hint) ? hint : undefined,
          "reported exhausted",
          TIME_SCALE,
        ),
      );
      dirty = true;
    }

    // A closed seat's own usage report says when it expects to reset: plan around that.
    for (const [key, gate] of Object.entries(state.gates)) {
      if (gate.state !== "closed") continue;
      const owner = state.intents.find((intent) => intent.seatKey === key);
      if (owner === undefined) continue;
      const provider = providers.find((entry) => entry.instanceId === owner.chosen.instanceId);
      const window = exhaustedUsageWindow(provider, nowMs, owner.chosen.model);
      const hint = Date.parse(window?.resetsAt ?? "");
      if (!Number.isFinite(hint)) continue;
      const hinted = gateWithResetHint(gate, hint, nowMs);
      if (hinted !== gate) {
        setGate(hinted);
        dirty = true;
        yield* journal(nowMs, { event: "seat-reset-reported", seatKey: key, resetAt: isoAt(hint) });
      }
    }

    // 4. Decide who runs where, write it down, then send.
    const allocation = allocateQuotaQueue({
      state,
      nowMs,
      costs: COSTS,
      candidatesFor: (intent) =>
        compatibleQuotaRoutes({
          chosen: intent.chosen,
          providers,
          settings: preferences,
          now: nowMs,
          bridgeBuckets,
        })
          .filter(
            (route) =>
              intent.chosen.pinned !== true || sameModelSelection(route.selection, intent.chosen),
          )
          .map((route) => ({
            selection: route.selection,
            seatKey: quotaSeatKey(route.selection, route.bucketId),
            headroomPercent: route.headroomPercent,
          })),
    });
    if (toJson(allocation.gates) !== toJson(state.gates)) {
      state = { ...state, gates: allocation.gates };
      dirty = true;
    }
    const resend = state.intents.filter((intent) => intent.state === "dispatching");
    const fresh = allocation.dispatches.map((plan) => {
      const intent = state.intents.find((candidate) => candidate.id === plan.intentId)!;
      const n = intent.attempts.length + 1;
      const identity = attemptIdentity(intent, n);
      const updated: QuotaQueueIntent = {
        ...intent,
        state: "dispatching",
        attempts: [
          ...intent.attempts,
          { n, ...identity, route: plan.route, seatKey: plan.seatKey, dispatchedAtMs: nowMs },
        ],
      };
      setIntent(updated);
      return { intent: updated, plan };
    });
    if (fresh.length > 0) dirty = true;
    // Write-ahead: the attempt is on disk before the seat sees it.
    if (dirty) yield* persist();
    for (const plan of fresh) {
      yield* journal(nowMs, {
        event: "dispatch",
        threadId: plan.intent.threadId,
        kind: plan.plan.kind,
        seatKey: plan.plan.seatKey,
        reason: plan.plan.reason,
        attempt: plan.intent.attempts.length,
      });
    }
    for (const intent of [...resend, ...fresh.map((entry) => entry.intent)]) {
      const command = yield* attemptCommand(intent);
      if (command === null) {
        setIntent({ ...intent, state: "done", doneReason: "nothing left to send" });
        continue;
      }
      yield* threads.dispatch(command).pipe(
        Effect.catchCause((cause) =>
          journal(nowMs, {
            event: "dispatch-failed",
            threadId: intent.threadId,
            cause: String(cause).slice(0, 300),
          }),
        ),
      );
    }
    for (const wait of allocation.waits) {
      const intent = state.intents.find((candidate) => candidate.id === wait.intentId);
      if (intent !== undefined && intent.attempts.length === 0 && intent.enqueuedAtMs === nowMs) {
        yield* journal(nowMs, { event: "wait", threadId: intent.threadId, reason: wait.reason });
      }
    }

    // Finished work leaves the file after a few days; the journal keeps the history.
    const kept = state.intents.filter(
      (intent) =>
        !(intent.state === "done" || intent.state === "cancelled") ||
        nowMs - (intent.attempts.at(-1)?.dispatchedAtMs ?? intent.enqueuedAtMs) <
          FINISHED_RETENTION_MS,
    );
    if (kept.length !== state.intents.length) {
      state = { ...state, intents: kept };
      dirty = true;
    }
    if (dirty) yield* persist();

    const busy = state.intents.some(
      (intent) => intent.state === "running" || intent.state === "dispatching",
    );
    const wakeAt = busy || fresh.length > 0 ? nowMs + 15_000 : allocation.wakeAtMs;
    yield* due.record(readVersion, wakeAt, nowMs);

    function attemptCommand(intent: QuotaQueueIntent) {
      return Effect.gen(function* () {
        const last = intent.attempts.at(-1)!;
        const rows = yield* readThreadRuns(
          intent.threadId,
          Number(/ordinal:(\d+)$/.exec(intent.sourceRunId)?.[1] ?? 0),
        ).pipe(Effect.orElseSucceed(() => []));
        const source = rows.map(observedRun).find((run) => run.id === intent.sourceRunId);
        if (source === undefined) return null;
        if (
          source.selection?.pinned === true &&
          !sameModelSelection(source.selection, last.route)
        ) {
          return null;
        }
        const notification = {
          source: { kind: "system" as const },
          outcome: "updated" as const,
          summary:
            last.route.instanceId === intent.chosen.instanceId
              ? "Resumed from the quota queue on its own seat"
              : `Resumed from the quota queue on ${last.route.instanceId} (same model and settings)`,
        };
        const base = {
          type: "message.dispatch" as const,
          commandId: CommandId.make(last.commandId),
          messageId: MessageId.make(last.messageId),
          threadId: ThreadId.make(intent.threadId),
          modelSelection: last.route,
          attachments: [],
          dispatchMode: { type: "start_immediately" as const },
          createdBy: "agent" as const,
          creationSource: "server" as const,
          notification,
        };
        if (source.startedAt) {
          // The seat stopped it mid-turn: continue that run.
          return { ...base, text: "", manualContinuationOfRunId: RunId.make(source.id) };
        }
        // Refused before it started: send the original request again.
        if (source.userMessageId === null) return null;
        const messages = yield* projections
          .getMessagesById(ThreadId.make(intent.threadId), [MessageId.make(source.userMessageId)])
          .pipe(Effect.orElseSucceed(() => new Map()));
        const original = messages.get(MessageId.make(source.userMessageId)) as
          | { readonly text?: string; readonly attachments?: ReadonlyArray<unknown> }
          | undefined;
        if (original === undefined) {
          return { ...base, text: "", manualContinuationOfRunId: RunId.make(source.id) };
        }
        return {
          ...base,
          text: original.text ?? "",
          attachments: (original.attachments ?? []) as never,
        };
      }) as Effect.Effect<OrchestrationV2Command | null>;
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("quota-wait-queue", sweep());
  }),
);
