import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { TurnObservation } from "./modelRanking.ts";

interface DirectTurnRow {
  readonly completed_at: string | null;
  readonly requested_at: string;
  readonly instance_id: string | null;
  readonly requested_model: string | null;
  readonly served_model: string | null;
}

/**
 * The finished turns a person typed since `sinceMs`, credited to the model that answered. Turns the
 * stack runs for itself (agents, schedules, notifications) and replays of a finished turn do not count.
 */
export const readDirectTurns = Effect.fn("favorites.readDirectTurns")(function* (sinceMs: number) {
  const sql = yield* SqlClient.SqlClient;
  const since = DateTime.formatIso(DateTime.makeUnsafe(sinceMs));
  const rows = yield* sql<DirectTurnRow>`
    SELECT
      r.completed_at AS completed_at,
      r.requested_at AS requested_at,
      COALESCE(r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.instanceId'))
        AS instance_id,
      json_extract(r.payload_json, '$.modelSelection.model') AS requested_model,
      (
        SELECT json_extract(pt.payload_json, '$.model')
        FROM orchestration_v2_projection_run_attempts a
        JOIN orchestration_v2_projection_provider_turns pt ON pt.run_attempt_id = a.attempt_id
        WHERE a.run_id = r.run_id AND json_extract(pt.payload_json, '$.model') IS NOT NULL
        ORDER BY a.attempt_ordinal DESC, pt.ordinal DESC
        LIMIT 1
      ) AS served_model
    FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_messages m
      ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
    WHERE r.status = 'completed'
      AND r.requested_at >= ${since}
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
      AND json_extract(m.payload_json, '$.senderThreadId') IS NULL
      AND json_extract(m.payload_json, '$.notification') IS NULL
      AND json_extract(m.payload_json, '$.delegatedCompletion') IS NULL
      AND json_extract(m.payload_json, '$.workflowScript') IS NULL
      AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json, '$.idleCompaction') IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_runs earlier
        WHERE earlier.run_id = COALESCE(
            json_extract(r.payload_json, '$.restartContinuationOfRunId'),
            json_extract(r.payload_json, '$.manualContinuationOfRunId')
          )
          AND earlier.status = 'completed'
      )
  `;
  const observations: TurnObservation[] = [];
  for (const row of rows) {
    const model = row.served_model ?? row.requested_model;
    const atMs = Date.parse(row.completed_at ?? row.requested_at);
    if (model === null || model.trim().length === 0 || !Number.isFinite(atMs)) continue;
    observations.push({
      atMs,
      servedModel: model,
      route:
        row.instance_id !== null && row.requested_model !== null
          ? { instanceId: row.instance_id, slug: row.requested_model }
          : null,
    });
  }
  return observations;
});
