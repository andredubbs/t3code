#!/usr/bin/env bun
/**
 * Release corpus gate: replays real saved threads from T3's local SQLite state
 * through the live suggestion selection + quality gate and fails non-zero if
 * ANY turn leaks a Mad-Lib, lifted filler phrase, off-topic generic template,
 * waiting-on-human suggestion, cross-turn repeated label, or quality-gate failure.
 *
 * Usage:
 *   bun apps/desktop/prompt-upgrade/corpus-gate.mjs [--limit 80] [--db ~/.t3/userdata/statev2.sqlite]
 */
import { Database } from "bun:sqlite";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  assignmentsForTurn,
  opportunityContext,
  threadOpportunity,
} from "../../../packages/shared/src/assignmentSelection.ts";
import {
  evaluateSuggestionQuality,
  isWaitingOnHumanInput,
} from "../../../packages/shared/src/suggestionQualityGate.ts";

const args = process.argv.slice(2);
const limitIdx = args.indexOf("--limit");
const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) || 80 : 80;
const dbIdx = args.indexOf("--db");
const dbPath =
  dbIdx >= 0
    ? args[dbIdx + 1]
    : NodePath.join(NodeOS.homedir(), ".t3/userdata/statev2.sqlite");

const db = new Database(dbPath, { readonly: true });
const threads = db
  .query(
    `SELECT t.thread_id, t.title, t.updated_at,
       (SELECT count(*) FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = t.thread_id AND r.status = 'completed') AS cruns
     FROM orchestration_v2_projection_threads t
     WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
       AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NULL
       AND cruns >= 1
     ORDER BY t.updated_at DESC
     LIMIT ?`,
  )
  .all(limit);

const runStmt = db.query(
  `SELECT payload_json FROM orchestration_v2_projection_runs
   WHERE thread_id = ? ORDER BY ordinal ASC`,
);
const msgStmt = db.query(
  `SELECT payload_json FROM orchestration_v2_projection_messages
   WHERE thread_id = ? AND role IN ('user', 'assistant')
   ORDER BY created_at ASC, rowid ASC`,
);

let totalTurns = 0;
let emittedCount = 0;
let droppedEmptyCount = 0;
let waitingHumanTurns = 0;
const violations = [];
const samplePassed = [];

for (const t of threads) {
  const runs = runStmt.all(t.thread_id).map((r) => JSON.parse(r.payload_json));
  const messages = msgStmt.all(t.thread_id).map((m) => JSON.parse(m.payload_json));

  const completed = runs.filter((r) => r.status === "completed" && !r.delegatedTaskId).slice(-3);
  const seenPrimaryLabels = new Set();
  const priorEmitted = [];

  for (const run of completed) {
    const upToRuns = runs.filter((r) => r.ordinal <= run.ordinal);
    const runIds = new Set(upToRuns.map((r) => r.id));
    const msgsUpTo = messages.filter((m) => !m.runId || runIds.has(m.runId));
    const replyMsg = msgsUpTo.findLast((m) => m.runId === run.id && m.role === "assistant");
    const askMsg = msgsUpTo.findLast((m) => m.role === "user" && m.createdBy === "user");
    if (!replyMsg || !askMsg) continue;
    totalTurns++;

    const replyText = replyMsg.text || "";
    const askText = askMsg.text || "";
    if (isWaitingOnHumanInput(replyText)) waitingHumanTurns++;

    const opp = threadOpportunity(run, msgsUpTo, upToRuns);
    const opts = assignmentsForTurn(t.title, run, msgsUpTo, upToRuns);
    const ctx = opportunityContext(run, msgsUpTo, upToRuns);

    if (opts[0]) {
      if (seenPrimaryLabels.has(opts[0].label)) {
        violations.push({
          threadId: t.thread_id,
          title: t.title,
          ordinal: run.ordinal,
          kind: "repeated_primary_label",
          detail: opts[0].label,
        });
      }
      seenPrimaryLabels.add(opts[0].label);
    }

    if (!opp) {
      droppedEmptyCount++;
      continue;
    }

    emittedCount++;
    const verdict = evaluateSuggestionQuality(opp, {
      goal: ctx?.request ?? askText,
      originalGoal: ctx?.history.find((h) => h.length >= 24),
      reply: ctx?.reply ?? replyText,
      turnKind: ctx?.turnKind,
      unfinished: ctx?.unfinished,
      advisory: ctx?.advisory,
      priorSuggestions: priorEmitted,
      sentUserMessages: ctx?.history ?? [],
    });
    priorEmitted.push(opp);

    if (!verdict.ok) {
      violations.push({
        threadId: t.thread_id,
        title: t.title,
        ordinal: run.ordinal,
        kind: verdict.reasons.join(","),
        detail: opp.slice(0, 140),
      });
    } else if (samplePassed.length < 6) {
      samplePassed.push({
        title: t.title,
        ordinal: run.ordinal,
        preview: opp.slice(0, 150),
      });
    }
  }
}

console.log(
  JSON.stringify(
    {
      threadsScanned: threads.length,
      turnsScanned: totalTurns,
      emittedCount,
      droppedEmptyCount,
      waitingHumanTurns,
      violationCount: violations.length,
      violations,
      samplePassed,
    },
    null,
    2,
  ),
);

if (violations.length > 0) {
  process.exit(1);
}
