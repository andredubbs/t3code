import * as NodeSqlite from "node:sqlite";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Yield to Electron's event loop between SQLite batches.
import * as NodeTimersPromises from "node:timers/promises";

import { DesktopWorkflowResult, DesktopWorkflowView } from "@t3tools/contracts/ipc";
import type { DesktopWorkflowDecision, DesktopWorkflowRecovery } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { WORKFLOW_THREADS_CHANNEL } from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function parse(value: string | null): Json {
  return value === null ? {} : object(JSON.parse(value));
}

const paused = /^\s*(?:stop|pause|hold off|cancel|wait|never mind|do not (?:proceed|continue))\b/i;
const proceed =
  /\b(?:should I|shall I|would you like me to|do you want me to) (?:proceed|continue|go ahead|finish|run|verify|start)\b/i;
const protectedAction =
  /\b(?:spend|pay|purchase|post|send|submit|client repo|secret|password|sign[- ]?in|log[- ]?in|approval|confirm)\b/i;
const unfinished =
  /\b(?:still needs? (?:a |an |to be )?(?:verif|deploy|install|rollout)|(?:hasn't|haven't|has not|have not|still not|not yet) (?:been )?(?:verified|installed|deployed|rolled out)|(?:verification|rollout|delivery|installation) (?:is |remains )?(?:pending|unverified|unfinished))\b/i;
const advisory =
  /\b(?:keep (?:this|it) advisory|advice only|read[- ]only|don['’]t (?:build|implement)|do not (?:build|implement))\b/i;
const reservation =
  /\b(?:I(?:'ll| will) (?:decide|choose|approve)|(?:let me|I want to) (?:decide|choose)|(?:ask|check with) me before|wait for my (?:decision|approval|choice)|only (?:I|me) can|I need to (?:decide|choose|approve))\b/i;
// Andrew's standing rule for when an agent must stop and ask. A recorded question that falls
// under it is his to answer, and the rule's own words are the evidence he wrote.
const standingRule =
  "Ask only before spending money, messaging/posting/submitting as Andrew, touching client repos, exposing secrets, or a proven human-only sign-in.";
const standingCategories: readonly RegExp[] = [
  /\b(?:spend|pay|paying|purchase|buy|renew|renewal|subscription|credits?|billing|\$\d)/i,
  /\b(?:email|emailing|send|sending|post|posting|submit|submitting|publish|invite|message)\b/i,
  /\bclient\b/i,
  /\b(?:secrets?|passwords?|credentials?|api keys?|tokens?)\b/i,
  /\b(?:sign[- ]?in|log[- ]?in|2fa|duo|captcha)\b/i,
];
const quotaSignal = /\b(?:quota|cooldown|rate.limit|usage limit|no eligible capacity)\b/i;
const timeoutSignal = /\b(?:timed?\s?out|deadline exceeded)\b/i;

type ThreadRun = {
  thread_id: string;
  title: string;
  run_id: string;
  status: string;
  updated_at: string;
};

type Message = { message_id: string; text: string };

const humanPredicate = `role = 'user'
  AND json_extract(payload_json, '$.createdBy') = 'user'
  AND json_extract(payload_json, '$.senderThreadId') IS NULL
  AND json_extract(payload_json, '$.linkedSender') IS NULL
  AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
  AND coalesce(json_extract(payload_json, '$.notification'), 0) = 0
  AND coalesce(json_extract(payload_json, '$.workflowScript'), 0) = 0
  AND coalesce(json_extract(payload_json, '$.idleCompaction'), 0) = 0
  AND json_extract(payload_json, '$.delegatedCompletion') IS NULL`;

export async function readRecoveries(
  db: NodeSqlite.DatabaseSync,
  subject: string | null,
): Promise<DesktopWorkflowRecovery[]> {
  const candidates = db.prepare(`
    SELECT t.thread_id, t.title, r.run_id, r.status, t.updated_at
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_runs r ON r.run_id = (
      SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id
      ORDER BY ordinal DESC LIMIT 1
    )
    WHERE ${subject === null ? "t.deleted_at IS NULL" : "t.thread_id = ? AND t.deleted_at IS NULL"}
      AND t.archived_at IS NULL
      AND json_extract(t.payload_json, '$.settledAt') IS NULL
      AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
      AND coalesce(julianday(json_extract(t.payload_json, '$.snoozedUntil')), 0) <= julianday('now')
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(t.payload_json, '$.creationSource') IS NOT 'server'
      AND json_extract(r.payload_json, '$.queueHeld') IS NOT 1
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = t.thread_id AND run_id = r.run_id
          AND type = 'run_interrupt_request' AND status <> 'cancelled'
      )
      AND (r.status IN ('failed', 'interrupted', 'completed')
        OR (r.status = 'queued' AND json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL))
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs active
        WHERE active.thread_id = t.thread_id AND active.run_id <> r.run_id
          AND active.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = t.thread_id AND status = 'pending'
      )
    ORDER BY t.updated_at DESC
  `);
  const human = db.prepare(`
    SELECT message_id, substr(json_extract(payload_json, '$.text'), 1, 4000) AS text
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND ${humanPredicate}
    ORDER BY created_at DESC, message_id DESC LIMIT 1
  `);
  const assistant = db.prepare(`
    SELECT substr(json_extract(payload_json, '$.text'), -1600) AS text
    FROM orchestration_v2_projection_messages
    WHERE run_id = ? AND role = 'assistant' AND streaming = 0
      AND json_extract(payload_json, '$.text') <> ''
      AND instr(message_id, '%3Athinking%3A') = 0
    ORDER BY created_at DESC, message_id DESC LIMIT 1
  `);
  const failure = db.prepare(`
    SELECT substr(payload_json, 1, 1600) AS text FROM orchestration_v2_projection_turn_items
    WHERE run_id = ? AND status = 'failed'
    ORDER BY ordinal DESC LIMIT 1
  `);
  const list = (
    subject === null ? candidates.iterate() : candidates.iterate(subject)
  ) as Iterable<ThreadRun>;
  const result: DesktopWorkflowRecovery[] = [];
  let examined = 0;
  for (const row of list) {
    if (++examined % 48 === 0) await NodeTimersPromises.setImmediate();
    const request = human.get(row.thread_id) as Message | undefined;
    if (!request?.text || paused.test(request.text) || advisory.test(request.text)) continue;
    let reason: DesktopWorkflowRecovery["reason"];
    if (row.status === "completed") {
      const final = (assistant.get(row.run_id)?.text as string | undefined) ?? "";
      if (proceed.test(final) && !protectedAction.test(final)) reason = "asked_to_proceed";
      else if (unfinished.test(final)) reason = "delivery_pending";
      else continue;
    } else {
      const error = (failure.get(row.run_id)?.text as string | undefined) ?? "";
      reason =
        row.status === "queued" || quotaSignal.test(error)
          ? "quota"
          : timeoutSignal.test(error)
            ? "timeout"
            : row.status === "interrupted"
              ? "interrupted"
              : "failed";
    }
    result.push({ threadId: row.thread_id, runId: row.run_id, title: row.title, reason });
  }
  return result;
}

export function readDecisions(
  db: NodeSqlite.DatabaseSync,
  registry: Json,
): DesktopWorkflowDecision[] {
  const ownerMessages = db.prepare(`
    SELECT message_id, substr(json_extract(payload_json, '$.text'), 1, 16000) AS text
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND ${humanPredicate}
    ORDER BY created_at DESC, message_id DESC LIMIT 30
  `);
  const available = db.prepare(`
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = ? AND deleted_at IS NULL AND archived_at IS NULL
  `);
  const result: DesktopWorkflowDecision[] = [];
  for (const value of Object.values(object(registry.entries))) {
    const entry = object(value);
    if (
      entry.owner !== "andrew" ||
      entry.status !== "open" ||
      typeof entry.id !== "string" ||
      typeof entry.title !== "string" ||
      typeof entry.question !== "string" ||
      !entry.question.trim() ||
      typeof entry.needs_from_andrew !== "string" ||
      !entry.needs_from_andrew.trim() ||
      !Array.isArray(entry.anchors) ||
      !Array.isArray(entry.evidence)
    )
      continue;
    const threadId = entry.anchors.map(object).find((anchor) => anchor.kind === "t3_thread")?.ref;
    if (typeof threadId !== "string" || !available.get(threadId)) continue;
    const messages = ownerMessages.all(threadId) as Message[];
    const quotes = [...entry.evidence, object(entry.closed_at_origin).wording].filter(
      (value): value is string =>
        typeof value === "string" &&
        value.trim().split(/\s+/).length >= 6 &&
        reservation.test(value),
    );
    const spoken = quotes.find((value) =>
      messages.some((message) => message.text?.includes(value)),
    );
    const asked = `${entry.question} ${entry.needs_from_andrew}`;
    const quote =
      spoken ??
      (standingCategories.some((category) => category.test(asked)) ? standingRule : undefined);
    if (!quote) continue;
    result.push({ id: entry.id, threadId, title: entry.title, question: entry.question, quote });
  }
  return result;
}

class WorkflowThreadsUnavailable extends Schema.TaggedError<WorkflowThreadsUnavailable>()(
  "WorkflowThreadsUnavailable",
  { cause: Schema.Defect() },
) {}

export const getWorkflowThreads = makeIpcMethod({
  channel: WORKFLOW_THREADS_CHANNEL,
  payload: DesktopWorkflowView,
  result: DesktopWorkflowResult,
  handler: Effect.fn("desktop.ipc.getWorkflowThreads")(function* (view) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fs = yield* FileSystem.FileSystem;
    const environmentId = (yield* fs.readFileString(
      environment.path.join(environment.stateDir, "environment-id"),
    )).trim();
    if (!environmentId) {
      return yield* new WorkflowThreadsUnavailable({ cause: "Local environment ID is empty" });
    }
    const registry =
      view.type === "decisions"
        ? yield* fs
            .readFileString(
              environment.path.join(
                environment.homeDirectory,
                ".local",
                "state",
                "estate-work",
                "owner-open",
                "registry.json",
              ),
            )
            .pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(null),
              ),
            )
        : null;
    return yield* Effect.tryPromise({
      try: async () => {
        const db = new NodeSqlite.DatabaseSync(
          environment.path.join(environment.stateDir, "statev2.sqlite"),
          { readOnly: true },
        );
        try {
          return {
            environmentId,
            recoveries: view.type === "recover" ? await readRecoveries(db, view.threadId) : [],
            decisions: view.type === "decisions" ? readDecisions(db, parse(registry)) : [],
          };
        } finally {
          db.close();
        }
      },
      catch: (cause) => new WorkflowThreadsUnavailable({ cause }),
    });
  }),
});
