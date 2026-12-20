import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const NOW = Date.parse("2026-12-20T16:00:00.000Z");
export const DAY_MS = 86_400_000;
const iso = (daysAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - daysAgo * DAY_MS));

const json = (value: unknown) => JSON.stringify(value);

export interface TestRun {
  readonly id: string;
  readonly status?: string;
  readonly daysAgo?: number;
  readonly instance?: string;
  readonly model?: string;
  /** What the provider reported for the turn; null when it reported nothing. */
  readonly served?: string | null;
  readonly message?: Record<string, unknown>;
  readonly restartOf?: string;
  readonly manualOf?: string;
}

export const insertRun = Effect.fn("insertRun")(function* (run: TestRun) {
  const sql = yield* SqlClient.SqlClient;
  const messageId = `message:${run.id}`;
  const requestedAt = iso(run.daysAgo ?? 1);
  const payload = {
    modelSelection: {
      instanceId: run.instance ?? "claude",
      model: run.model ?? "claude-opus-5-5",
    },
    userMessageId: messageId,
    ...(run.restartOf ? { restartContinuationOfRunId: run.restartOf } : {}),
    ...(run.manualOf ? { manualContinuationOfRunId: run.manualOf } : {}),
  };
  yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
      VALUES
        (${run.id}, ${`thread:${run.id}`}, 1, ${run.instance ?? "claude"}, ${run.status ?? "completed"},
         ${requestedAt}, ${iso((run.daysAgo ?? 1) - 0.001)}, ${json(payload)}, ${run.instance ?? "claude"})
    `;
  yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES
        (${messageId}, ${`thread:${run.id}`}, ${run.id}, 'user', 0, ${requestedAt}, ${requestedAt},
         ${json(run.message ?? { createdBy: "user", creationSource: "web" })})
    `;
  if (run.served !== null && run.served !== undefined) {
    yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES
          (${`attempt:${run.id}`}, ${`thread:${run.id}`}, ${run.id}, 1, 'node', ${run.instance ?? "claude"},
           ${`provider-thread:${run.id}`}, 'completed', '{}')
      `;
    yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
        VALUES
          (${`turn:${run.id}`}, ${`thread:${run.id}`}, ${`provider-thread:${run.id}`}, 'node', ${`attempt:${run.id}`}, 1,
           'completed', ${json({ model: run.served })})
      `;
  }
});
