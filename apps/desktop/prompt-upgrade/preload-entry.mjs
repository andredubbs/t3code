// The desktop and phone must agree on which run a proposal belongs to and
// whether it is usable. Bundle the product selectors, never a copy of the rules.
import { buildSuggestionPayload } from "../../../packages/shared/src/assignmentSelection.ts";
import { hasSecretText } from "../../../packages/shared/src/strategicBrief.ts";
import { selectUpgradeHistory } from "../../web/src/components/chat/upgradeAssignment.ts";
import { evaluateClientGuard, matchCloudBan, matchCredential } from "./client-guard.mjs";
import { authoredFor, loadOpportunity, persistOpportunity } from "../../server/src/orchestration-v2/PhoneSuggestions.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";

function enabled(root) {
  try {
    const settings = JSON.parse(readFileSync(join(root, "settings.json"), "utf8"));
    return settings.promptSuggestionsEnabled !== false && !!settings.textGenerationModelSelection?.model;
  } catch { return false; }
}

function readRun(db, threadId) {
  const row = db.prepare(`SELECT r.payload_json FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_threads t ON r.thread_id=t.thread_id
    WHERE t.thread_id=? AND t.deleted_at IS NULL AND t.archived_at IS NULL
    AND json_extract(t.payload_json,'$.createdBy')='user'
    AND coalesce(json_extract(t.payload_json,'$.snoozedUntil'),'')<=?
    ORDER BY r.ordinal DESC LIMIT 1`).get(threadId, new Date().toISOString());
  if (row) return JSON.parse(row.payload_json);
}

export function previewInput(draft, messages) {
  // Match PromptUpgradeButton's history and privacy check. Only already
  // submitted messages and a validated, generated suggestion are eligible.
  const human = messages.filter(m => !m.streaming && !m.notification && !m.scheduledTaskId &&
    !m.senderThreadId && !m.linkedSender && !m.workflowScript && !m.idleCompaction &&
    !m.delegatedCompletion && (m.role === "assistant" || m.createdBy === "user"));
  const history = selectUpgradeHistory(draft, human, { anchorLatest: true });
  const latestUserText = human.findLast(m => m.role === "user")?.text ?? "";
  if (evaluateClientGuard({ draft, history, latestUserText }) || hasSecretText(JSON.stringify(history))) return;
  return { draft, history };
}

export async function prepare(db, root, threadId, runId, request, onReady) {
  const run = readRun(db, threadId);
  if (!enabled(root) || run?.id !== runId || run.status !== "completed" || run.delegatedTaskId) return "stale";
  const parse = row => JSON.parse(row.payload_json);
  const runs = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_runs
    WHERE thread_id=? ORDER BY ordinal DESC LIMIT 128`).all(threadId).reverse().map(parse);
  const messages = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_messages
    WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 384`)
    .all(threadId).reverse().map(parse);
  const human = messages.findLast(m => m.role === "user" && m.createdBy === "user");
  if (!human || !["web", "mobile"].includes(human.creationSource) ||
      !messages.some(m => m.runId === runId && m.role === "assistant" && !m.streaming)) return "skip";
  const stored = await loadOpportunity(root, run);
  const accept = text => text && authoredFor(run, messages, runs, text, stored.priorSuggestions);
  const input = buildSuggestionPayload(run, messages, runs);
  if (!input) return "skip";
  const raw = JSON.stringify(input);
  if (matchCloudBan(raw) || matchCredential(raw) || hasSecretText(raw)) return "private";
  if (readRun(db, threadId)?.id !== runId || !enabled(root)) return "stale";
  const offer = text => {
    if (!onReady) return;
    const preview = previewInput(text, messages);
    if (preview) onReady(preview);
  };
  if (accept(stored.current)) {
    offer(stored.current);
    return "ready";
  }
  const answer = await request(input);
  const choose = set => [set.text, ...set.options.map(o => o.text)].find(accept);
  let candidate = choose(answer);
  // Desktop Compare can accept an option the server cannot bind to this
  // turn. Give the writer the missing link once. Do not retry abstentions.
  if (!candidate && answer.text && enabled(root) && readRun(db, threadId)?.id === runId) {
    candidate = choose(await request({ ...input, reconnectToTurn: true }));
  }
  if (!candidate) return "abstained";
  // Do not clobber a new turn or a better proposal saved while generating.
  const current = await loadOpportunity(root, run);
  const latest = readRun(db, threadId);
  if (latest?.id !== runId || latest.status !== "completed" || !enabled(root)) return "stale";
  if (accept(current.current)) {
    offer(current.current);
    return "ready";
  }
  await persistOpportunity(root, run, candidate);
  offer(candidate);
  return "prepared";
}

// Opening a thread can be the first time a pre-watcher run gets a
// suggestion. Give the server the same checked proposal on the next visit.
export async function rememberOffer(db, root, payload, entry, onReady) {
  const threadId = payload.runKey.split(":")[0];
  const run = readRun(db, threadId);
  if (!run || payload.runKey !== threadId + ":" + run.id + ":" + run.ordinal) return "stale";
  return prepare(db, root, threadId, run.id, async input =>
    input.runKey === payload.runKey && input.goal === payload.goal && input.result === payload.result &&
    !input.reconnectToTurn ? entry : { text: "", options: [] }, onReady);
}

// Read only the latest run per human thread. Keep all open conversations
// covered, including older ones and completions missed while the helper was
// down. Recently settled threads are also frequently reopened.
export function recentCompletions(db, since) {
  return db.prepare(`SELECT r.thread_id,r.run_id,r.completed_at,
      json_extract(t.payload_json,'$.settledAt') AS settled
    FROM orchestration_v2_projection_threads t JOIN orchestration_v2_projection_runs r
    ON r.thread_id=t.thread_id AND r.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs
      WHERE thread_id=t.thread_id)
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND r.status='completed' AND json_extract(t.payload_json,'$.createdBy')='user'
      AND (r.completed_at>=? OR json_extract(t.payload_json,'$.settledAt') IS NULL)
      AND coalesce(json_extract(t.payload_json,'$.snoozedUntil'),'')<=?
    ORDER BY settled IS NOT NULL, r.completed_at DESC`).all(since, new Date().toISOString());
}

export function observeCompletions(root, request, report, onReady) {
  const file = "statev2.sqlite";
  const db = new DatabaseSync(join(root, file), {readOnly: true});
  const active = db.prepare(`SELECT thread_id,run_id FROM orchestration_v2_projection_runs
    WHERE status IN ('queued','preparing','starting','running','waiting')`);
  let previous = new Map();
  const queue = new Map();
  const recovery = new Map();
  const running = new Set();
  const attempted = new Map();
  let timer, stopped = false;

  // Leave two of the four /suggest slots available for interactive requests.
  // Opening a thread in progress joins the same authenticated generation.
  function drain() {
    while (!stopped && running.size < 2 && (queue.size || recovery.size)) {
      const live = queue.size > 0;
      const jobs = live ? queue : recovery;
      const [threadId, runId] = jobs.entries().next().value;
      jobs.delete(threadId);
      if (running.has(runId)) continue;
      running.add(runId);
      void prepare(db, root, threadId, runId, request, live ? onReady : undefined)
        .catch(() => "deferred")
        .then(outcome => {
          const attempts = (attempted.get(runId)?.count ?? 0) + 1;
          // Projection and transport failures can clear without a new turn.
          // Retry an abstention once. Never poll the model for ready results.
          const retry = outcome === "deferred" ||
            (attempts < 2 && ["skip", "abstained"].includes(outcome));
          const after = retry ? Date.now() + Math.min(900_000, 30_000 * 2 ** Math.min(attempts, 5)) : Infinity;
          attempted.set(runId, { count: attempts, after });
          if (outcome === "prepared" || outcome === "deferred" || outcome === "abstained") report(outcome);
        })
        .finally(() => { running.delete(runId); setImmediate(drain); });
    }
  }

  function reconcile() {
    if (stopped) return;
    try {
      if (!enabled(root)) { recovery.clear(); attempted.clear(); return; }
      const now = Date.now();
      const rows = recentCompletions(db, new Date(now - 86400_000).toISOString());
      const current = new Set(rows.map(row => row.run_id));
      for (const key of attempted.keys()) if (!current.has(key)) attempted.delete(key);
      recovery.clear();
      for (const row of rows) {
        if (running.has(row.run_id) || queue.has(row.thread_id) ||
            (attempted.get(row.run_id)?.after ?? 0) > now) continue;
        recovery.set(row.thread_id, row.run_id);
      }
      drain();
    } catch { report("recovery_failed"); }
  }
  function refresh() {
    timer = undefined;
    try {
      const now = new Map(active.all().map(row => [row.run_id, row.thread_id]));
      for (const [runId, threadId] of previous) {
        if (now.has(runId)) continue;
        const latest = readRun(db, threadId);
        if (latest?.id !== runId || latest.status !== "completed") continue;
        recovery.delete(threadId);
        queue.set(threadId, runId);
      }
      previous = now;
      drain();
    } catch { report("read_failed"); }
  }
  const watcher = watch(root, (_, name) => {
    if (!timer && (name === file + "-wal" || name === file)) timer = setTimeout(refresh, 350);
  });
  watcher.on("error", () => report("watch_failed"));
  refresh();
  reconcile();
  const sweep = setInterval(reconcile, 60_000);
  sweep.unref();
  return {
    remember: (payload, entry) => rememberOffer(db, root, payload, entry, onReady),
    stop() {
      stopped = true;
      watcher.close();
      clearTimeout(timer);
      clearInterval(sweep);
      queue.clear();
      recovery.clear();
      db.close();
    },
  };
}
