/**
 * The model a thread belongs on, read from its own history: the last one a person chose for it, or
 * the one it was started with. A thread is displaced when software moved it off that model right
 * after an account turned it away. A deliberate move by an agent has no refusal before it and stands.
 */
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { failureKind } from "./ThreadOutcome.ts";

const RECENT_DAYS = 30;
/** Apps name their commands with a bare id. Everything the server or an agent sends has a prefix. */
const PERSON_COMMAND = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderFailure),
);

export interface ModelChange {
  readonly atMs: number;
  readonly selection: ModelSelection;
  /** `harness`: the agent changed model by itself while running. */
  readonly by: "person" | "software" | "harness";
}

const sameRoute = (a: ModelSelection, b: ModelSelection) =>
  a.instanceId === b.instanceId && a.model === b.model;

/** Where the thread belongs and when it was moved away, or null when it is where it belongs. */
export function threadHome(
  changes: ReadonlyArray<ModelChange>,
): { readonly home: ModelSelection; readonly left: ModelChange } | null {
  let home: ModelSelection | null = null;
  let left: ModelChange | null = null;
  let current: ModelSelection | null = null;
  for (const change of changes) {
    const moved = current === null || !sameRoute(current, change.selection);
    // An app sends the model already shown with each message, which chooses nothing.
    if (home === null || (moved && change.by === "person")) {
      home = change.selection;
      left = null;
    } else if (
      left === null &&
      change.by !== "person" &&
      (moved || (change.selection.pinned === true && home.pinned !== true))
    ) {
      left = change;
    }
    current = change.selection;
  }
  return home === null || left === null ? null : { home, left };
}

export const displacedThreads = Effect.fn("ThreadHome.displacedThreads")(function* (
  known: ReadonlySet<ThreadId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: RECENT_DAYS }));
  const threads = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string | null;
    readonly selection: string;
  }>`
    SELECT thread_id, project_id, json_extract(payload_json, '$.modelSelection') AS selection
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL AND updated_at >= ${since}
      AND COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
  `;
  const found: Array<{
    readonly threadId: ThreadId;
    readonly projectId: ProjectId | null;
    readonly originSelection: ModelSelection;
    readonly fallbackSelection: ModelSelection;
    readonly switchedAtMs: number;
  }> = [];
  for (const thread of threads) {
    // Database reads here are synchronous; let requests through between threads.
    yield* Effect.yieldNow;
    const threadId = ThreadId.make(thread.thread_id);
    const now = Option.getOrNull(decodeSelection(thread.selection));
    if (now === null || known.has(threadId)) continue;
    const rows = yield* sql<{
      readonly occurred_at: string;
      readonly event_type: string;
      readonly command_id: string | null;
      readonly selection: string | null;
    }>`
      SELECT occurred_at, event_type, command_id,
        json_extract(payload_json, '$.modelSelection') AS selection
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND event_type IN ('thread.created', 'thread.model-selection-updated',
          'thread.provider-switched', 'run.created')
      ORDER BY sequence
    `;
    const history = threadHome(
      rows.flatMap((row): ReadonlyArray<ModelChange> => {
        const selection = decodeSelection(row.selection ?? "null");
        if (Option.isNone(selection)) return [];
        const by =
          row.event_type === "thread.created" || PERSON_COMMAND.test(row.command_id ?? "")
            ? "person"
            : row.command_id === null
              ? "harness"
              : "software";
        return [{ atMs: Date.parse(row.occurred_at), selection: selection.value, by }];
      }),
    );
    if (
      history === null ||
      (sameRoute(history.home, now) && (history.home.pinned === true || now.pinned !== true))
    ) {
      continue;
    }
    if (history.left.by === "software") {
      const [last] = yield* sql<{ readonly status: string; readonly failure: string | null }>`
        SELECT r.status, (
          SELECT json_extract(i.payload_json, '$.failure')
          FROM orchestration_v2_projection_turn_items i
          WHERE i.run_id = r.run_id AND i.type = 'error'
          ORDER BY i.updated_at DESC LIMIT 1
        ) AS failure
        FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = ${threadId} AND r.completed_at IS NOT NULL
          AND r.completed_at <= ${DateTime.formatIso(DateTime.makeUnsafe(history.left.atMs))}
        ORDER BY r.completed_at DESC LIMIT 1
      `;
      const failure = Option.getOrNull(decodeFailure(last?.failure ?? "null"));
      if (last?.status !== "failed" || failure === null || failureKind(failure) === "other") {
        continue;
      }
    }
    found.push({
      threadId,
      projectId: thread.project_id === null ? null : ProjectId.make(thread.project_id),
      originSelection: history.home,
      fallbackSelection: now,
      switchedAtMs: history.left.atMs,
    });
  }
  return found;
});
