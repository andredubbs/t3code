/** Which waiting turn an account should serve next, and which ones no longer need serving. */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { planUsageWindows, windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** 0: typed from the phone lately, or a picked model. 1: working on a goal. 2: a person's. 3: automation's. */
export type ReleaseRank = 0 | 1 | 2 | 3;

export interface ReleasePlace {
  readonly rank: ReleaseRank;
  /** When a person last wrote in the thread or the one that started it, or 0. */
  readonly personAtMs: number;
}

const PHONE_RECENT_MS = 24 * 60 * 60_000;
const WINDOW_MINS: Readonly<Record<string, number>> = {
  session: 300,
  weekly: 10_080,
  monthly: 43_200,
};

export const releasePlace = Effect.fnUntraced(function* (threadId: ThreadId, nowMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql<{
    readonly root: string | null;
    readonly created_by: string | null;
    readonly picked: number | null;
    readonly goal: string | null;
  }>`
    SELECT json_extract(t.payload_json, '$.lineage.rootThreadId') AS root,
      json_extract(t.payload_json, '$.createdBy') AS created_by,
      json_extract(t.payload_json, '$.modelSelection.pinned') AS picked,
      (SELECT json_extract(p.payload_json, '$.goal.status')
       FROM orchestration_v2_projection_provider_threads p
       WHERE p.provider_thread_id = t.active_provider_thread_id) AS goal
    FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${threadId}
  `;
  // A delegated thread matters as much as the one waiting for its answer.
  const asker = thread?.root ?? threadId;
  const [message] = yield* sql<{ readonly created_at: string; readonly source: string | null }>`
    SELECT created_at, json_extract(payload_json, '$.creationSource') AS source
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${asker} AND role = 'user'
      AND json_extract(payload_json, '$.createdBy') = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
    ORDER BY created_at DESC LIMIT 1
  `;
  const personAtMs = message === undefined ? 0 : Date.parse(message.created_at);
  // Agents pick models for the threads they start too, and those stay in the background.
  const rank: ReleaseRank =
    message === undefined
      ? 3
      : thread?.picked === 1 ||
          (message.source === "mobile" && nowMs - personAtMs < PHONE_RECENT_MS)
        ? 0
        : thread?.goal === "active"
          ? 1
          : 2;
  return { rank, personAtMs } satisfies ReleasePlace;
});

export const byPlace = (
  left: { readonly place: ReleasePlace; readonly failedAtMs: number },
  right: { readonly place: ReleasePlace; readonly failedAtMs: number },
) =>
  left.place.rank - right.place.rank ||
  (left.place.rank === 0 ? right.place.personAtMs - left.place.personAtMs : 0) ||
  left.failedAtMs - right.failedAtMs;

/**
 * When work nobody is waiting for may use this model again: once no window is being spent faster
 * than it refills. On Dec 17 to 24 such work ran 73% of its minutes on the main Claude account while
 * the week was already behind, and two fresh weeks lasted 22 and 29 hours.
 */
export function spareAllowanceAt(
  provider: ServerProvider | undefined,
  model: string,
  nowMs: number,
): number {
  let atMs = nowMs;
  for (const window of planUsageWindows(provider?.driver, provider?.usageLimits?.windows ?? [])) {
    const resetMs = Date.parse(window.resetsAt ?? "");
    const lengthMs = (window.windowDurationMins ?? WINDOW_MINS[window.kind] ?? 0) * 60_000;
    if (
      !(resetMs > nowMs) ||
      lengthMs === 0 ||
      (window.modelIds !== undefined && !window.modelIds.includes(model)) ||
      (window.providerIds !== undefined &&
        !window.providerIds.includes(model.split("/")[0] ?? "")) ||
      !windowLimitsModel(window, model)
    ) {
      continue;
    }
    atMs = Math.max(atMs, resetMs - lengthMs * (1 - window.usedPercent / 100));
  }
  return atMs;
}

/**
 * Why a stopped turn's work is no longer wanted here: it moved to another machine, someone carried it
 * on in a copy, or the agent that started it has started it again.
 */
export const supersededBy = Effect.fnUntraced(function* (threadId: ThreadId, stoppedAtMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const stoppedAt = DateTime.formatIso(DateTime.makeUnsafe(stoppedAtMs));
  const [row] = yield* sql<{
    readonly moved: number;
    readonly copied: number;
    readonly again: number;
  }>`
    SELECT
      COALESCE(json_extract(t.payload_json, '$.handoff.state'), 'failed') != 'failed' AS moved,
      EXISTS(
        SELECT 1 FROM orchestration_v2_projection_threads copy
        JOIN orchestration_v2_projection_runs r ON r.thread_id = copy.thread_id
        WHERE copy.deleted_at IS NULL
          AND (CASE WHEN json_valid(copy.payload_json)
            THEN json_extract(copy.payload_json, '$.forkedFrom.type') END) = 'run'
          AND (CASE WHEN json_valid(copy.payload_json)
            THEN json_extract(copy.payload_json, '$.forkedFrom.threadId') END) = t.thread_id
          AND copy.created_at > ${stoppedAt} AND r.status = 'completed'
      ) AS copied,
      (json_extract(t.payload_json, '$.createdBy') = 'agent' AND EXISTS(
        SELECT 1 FROM orchestration_v2_projection_threads again
        WHERE again.project_id = t.project_id AND again.title = t.title
          AND again.thread_id != t.thread_id AND again.deleted_at IS NULL
          AND again.created_at > ${stoppedAt}
          AND json_extract(again.payload_json, '$.createdBy') = 'agent'
      ) AND NOT EXISTS(
        SELECT 1 FROM orchestration_v2_projection_messages m
        WHERE m.thread_id = t.thread_id AND m.role = 'user'
          AND json_extract(m.payload_json, '$.createdBy') = 'user'
      )) AS again
    FROM orchestration_v2_projection_threads t WHERE t.thread_id = ${threadId}
  `;
  if (row === undefined) return null;
  if (row.moved === 1) return "moved to another machine";
  if (row.copied === 1) return "carried on in a copy";
  return row.again === 1 ? "started again in a newer thread" : null;
});
