import { activeResearch, primeResearch, researchFor } from "./research.mjs";
import { compareConnection, primeCapabilities } from "./connection.mjs";
import { canned } from "./observations.mjs";
// The desktop and phone must agree on which run a proposal belongs to and
// whether it is usable. Bundle the product selectors, never a copy of the rules.
import { blocksCloudSuggestions, buildSuggestionPayload, opportunityContext } from "../../../packages/shared/src/assignmentSelection.ts";
import { completedAnswers, generatorInstructions, hasPrivateText, hasSecretText, humanText, stop } from "../../../packages/shared/src/strategicBrief.ts";
import { isUsableNextPrompt, splitNextPrompt } from "../../../packages/shared/src/nextPromptBlock.ts";
import { selectUpgradeHistory } from "../../web/src/components/chat/upgradeAssignment.ts";
import { evaluateClientGuard, matchCloudBan, matchCredential } from "./client-guard.mjs";
import { evaluateSuggestionQuality } from "../../../packages/shared/src/suggestionQualityGate.ts";
import { checkSuggestion } from "../../../packages/shared/src/suggestionContract.js";
import { authoredFor, briefRevision, loadOpportunity, persistOpportunity } from "../../server/src/orchestration-v2/PhoneSuggestions.ts";
import { isCorrection } from "./outcome.mjs";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { classifyProviderFamily, normalizeModelRoute, offerKeyDigest, recordOfferMeta } from "./evaluator.mjs";

export { activeResearch, researchFor, canned };
export function primeDiscovery() {
  const stopResearch = primeResearch();
  const stopCapabilities = primeCapabilities();
  return () => { stopResearch(); stopCapabilities(); };
}

function enabled(root) {
  try {
    const settings = JSON.parse(readFileSync(join(root, "settings.json"), "utf8"));
    return settings.promptSuggestionsEnabled !== false && !!settings.textGenerationModelSelection?.model;
  } catch { return false; }
}

// A conversation started by an agent can become an ordinary conversation
// once a person replies. Require direct human input on that turn. Leave
// unattended workers, native children and cross-thread messages out.
const humanConversation = `(
  json_extract(t.payload_json,'$.createdBy')='user'
  OR (json_extract(t.payload_json,'$.createdBy')='agent'
    AND json_extract(t.payload_json,'$.creationSource')='mcp'
    AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m
      WHERE m.thread_id=t.thread_id AND m.role='user'
      AND json_extract(m.payload_json,'$.runId')=r.run_id
      AND json_extract(m.payload_json,'$.createdBy')='user'
      AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
      AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL
      AND json_extract(m.payload_json,'$.senderThreadId') IS NULL
      AND json_extract(m.payload_json,'$.workflowScript') IS NULL
      AND NOT coalesce(json_extract(m.payload_json,'$.notification'),0)))
)`;

function readRun(db, threadId, visible = false) {
  const row = db.prepare(`SELECT r.payload_json FROM orchestration_v2_projection_runs r
    JOIN orchestration_v2_projection_threads t ON r.thread_id=t.thread_id
    WHERE t.thread_id=? AND t.deleted_at IS NULL AND t.archived_at IS NULL
    AND r.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id=t.thread_id)
    AND ${visible ? "1" : humanConversation}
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

// Join the actual submission back to a proposal in the SAME thread, even
// after desktop restarts or Tab acceptance on a different device. Silence,
// edits, an unrelated next topic and background activity are not wins.
export function feedbackFor(messages, priorSuggestions) {
  const turns = messages.filter(m => m.role === "user" && m.createdBy === "user" &&
    ["web", "mobile"].includes(m.creationSource) && !m.notification && !m.scheduledTaskId &&
    !m.linkedSender && !m.senderThreadId && !m.workflowScript && !m.idleCompaction && !m.delegatedCompletion);
  const rows = [];
  for (let i = 1; i < turns.length; i++) {
    const prompt = turns[i-1].text?.trim();
    const next = turns[i].text?.trim();
    if (!prompt || !next || !priorSuggestions.includes(prompt) || !turns[i].createdAt) continue;
    const corrected = !priorSuggestions.includes(next) && isCorrection(next);
    if (corrected || (next !== prompt && priorSuggestions.includes(next)) || /^(?:yes|great|perfect|nice|that worked|much better|continue|keep going|let['’]s continue)\b/i.test(next)) {
      rows.push({ prompt, corrected, at: turns[i].createdAt });
    }
  }
  return rows;
}

// The quote body is assistant speech. Keep only the user's same-thread feedback
// in its own small budget so short follow-ups cannot displace it.
export function quotedFeedback(past, threadId) {
  const comments = [];
  let remaining = 1200;
  for (const m of past) {
    if (m.threadId !== threadId || m.role !== "user" || m.createdBy !== "user" ||
        m.senderThreadId || m.notification || m.scheduledTaskId || m.linkedSender ||
        m.workflowScript || m.idleCompaction || m.delegatedCompletion) continue;
    const text = humanText(m.text, threadId);
    if (blocksCloudSuggestions(text) || matchCloudBan(text) || matchCredential(text) ||
        hasSecretText(text)) return null;
    if (stop.test(text) || /\b(?:start over|new topic|forget that|different project|scratch that)\b/i.test(text)) {
      comments.length = 0;
      continue;
    }
    if (!text || !m.text.includes("t3-citation:") || hasPrivateText(text) ||
        generatorInstructions.test(text) || /:\/\/|(?:^|\s)[~\/]|[<>]|\b(?:approve|authorize|permission|consent)\b/i.test(text)) continue;
    comments.push(text);
  }
  const chosen = [];
  for (const text of new Set(comments.reverse())) {
    if (text.length > remaining || text.length > 600) continue;
    chosen.unshift(text);
    remaining -= text.length;
    if (chosen.length === 6) break;
  }
  return chosen;
}

function hasSubstantiveAnswer(run, messages) {
  const ans = messages.findLast(
    (m) => m.runId === run.id && m.role === "assistant" && !m.streaming && m.text?.trim(),
  );
  if (!ans) return false;
  const trimmed = ans.text.trim();
  // Ignore trivial no-op acknowledgments on agent/background/PR wakeups (e.g. "Standing by.")
  const ask = messages.findLast((m) => m.role === "user" && m.id === run.userMessageId);
  if (ask && ask.createdBy === "agent" && trimmed.length < 60 && /^(?:standing by|noted|acknowledged|ok|got it|no action needed)[.! ]*$/i.test(trimmed)) {
    return false;
  }
  return true;
}

function resolveTargetRun(latestRun, runs, messages) {
  if (!latestRun || latestRun.delegatedTaskId) return null;
  if (latestRun.status === "completed" && hasSubstantiveAnswer(latestRun, messages)) return latestRun;
  if (latestRun.status === "failed" && opportunityContext(latestRun, messages, runs)) return latestRun;
  if (!latestRun.freshContext) {
    return (
      runs.findLast(
        (r) =>
          r.threadId === latestRun.threadId &&
          r.status === "completed" &&
          !r.delegatedTaskId &&
          r.ordinal < latestRun.ordinal &&
          hasSubstantiveAnswer(r, messages),
      ) ?? null
    );
  }
  return null;
}

export async function prepare(db, root, threadId, runId, request, onReady, onStored, learn, refresh = false, qualifies = () => true, visible = false) {
  const latestRun = readRun(db, threadId, visible);
  if (
    !enabled(root) ||
    latestRun?.id !== runId ||
    (latestRun.status !== "completed" && latestRun.status !== "failed") ||
    latestRun.delegatedTaskId
  )
    return "stale";
  const parse = row => JSON.parse(row.payload_json);
  const runs = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_runs
    WHERE thread_id=? ORDER BY ordinal DESC LIMIT 128`).all(threadId).reverse().map(parse);
  const projected = db.prepare(`SELECT payload_json FROM orchestration_v2_projection_messages
    WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 384`)
    .all(threadId).reverse().map(parse);
  // Match the server's completed-turn view. Progress is not a separate answer.
  const messages = completedAnswers(projected);
  const run = resolveTargetRun(latestRun, runs, messages);
  if (!run) return "skip";
  const targetRunId = run.id;
  const ask = messages.findLast(m => m.role === "user" && m.id === run.userMessageId);
  const finalAnswer = messages.findLast(m => m.runId === targetRunId && m.role === "assistant" && !m.streaming);
  if (!finalAnswer || !ask || ask.scheduledTaskId || ask.workflowScript || ask.idleCompaction) return "skip";
  // The answering agent already wrote a good next prompt into the answer. No second call.
  // A chore or an unsafe line is not shown, so write a real one in its place.
  const written = splitNextPrompt(finalAnswer.text);
  if (written.declined || (written.next !== null && isUsableNextPrompt(written.next, ask.text))) return "skip";
  let context = opportunityContext(run, messages, runs);
  let report = false;
  // An ordinary open choice can support an advisory comparison. Do not
  // answer it for the user, or convert an approval / login into a suggestion.
  const openChoice = ask.createdBy === "user" && !stop.test(ask.text) &&
    /\bdo you (?:want|prefer) (?:me to |the )/i.test(finalAnswer.text.slice(-700)) &&
    !/\b(?:approval|authori[sz]\w*|permission|login|sign.in|pay|spend|purchase|submit|credentials?|consent)\b/i.test(finalAnswer.text);
  if (!context && visible && (ask.createdBy === "agent" || openChoice) && !run.freshContext) {
    // A visible worker tab can finish with a peer handoff, monitor or tool
    // notification. Only the title and completed answer may seed a question.
    // Never turn a machine's instruction or approval into human authority.
    if (messages.some(m => m.role === "user" && m.createdBy === "user" &&
        (blocksCloudSuggestions(m.text) || hasSecretText(m.text)))) return "private";
    const prior = messages.findLast(m => m.role === "user" && m.createdBy === "user");
    if (prior && stop.test(prior.text)) return "skip";
    const title = db.prepare("SELECT title FROM orchestration_v2_projection_threads WHERE thread_id=?").get(threadId)?.title?.trim();
    const reply = finalAnswer.text?.trim();
    // Assistant prose mentioning "offline-only" or cloud rules must never suppress a report;
    // keep secret/credential guards strictly enforced on both title and reply.
    if (!title || !reply || blocksCloudSuggestions(title) ||
        hasSecretText(title) || hasSecretText(reply) || matchCredential(reply)) return "skip";
    report = true;
    context = { request: title, reply, history: [title], recent: [finalAnswer], advisory: true,
      turnKind: "question_advice", unfinished: true, resolved: false };
  }
  if (!context || (!visible && !messages.some(m => m.role === "user" &&
      m.createdBy === "user" && ["web","mobile"].includes(m.creationSource)))) return "skip";
  const stored = await loadOpportunity(root, run);
  const input = buildSuggestionPayload(run, messages, runs, stored.priorSuggestions, context);
  if (!input) return "skip";
  input.surface = ask.creationSource === "mobile" ? "mobile" : "web";
  if (run.providerInstanceId) input.provider = run.providerInstanceId;
  if (report) input.report = true;
  const contractCtx = {
    goal: context.request,
    originalGoal: context.history.find((t) => t.length >= 24),
    advisory: Boolean(context.advisory),
  };
  const accept = text => text && !canned(text) && qualifies(text, input) &&
    checkSuggestion(text, contractCtx).ok &&
    authoredFor(run, messages, runs, text, stored.priorSuggestions, context);
  const raw = JSON.stringify(input);
  if (matchCredential(raw) || hasSecretText(raw)) return "private";
  const userOnlyText = [
    input.goal,
    input.originalGoal,
    ...(input.threadArc ?? []).filter(m => m.role === "user").map(m => m.text),
    ...(input.quotedFeedback ?? []),
  ].filter(Boolean).join("\n");
  if (matchCloudBan(userOnlyText)) return "private";
  if (readRun(db, threadId, visible)?.id !== runId || !enabled(root)) return "stale";
  if (learn && stored.priorSuggestions.length) learn(feedbackFor(messages, stored.priorSuggestions));
  const offer = text => {
    if (!onReady) return;
    const preview = previewInput(text, projected);
    if (preview) onReady(preview, () => {
      const latest = readRun(db, threadId, visible);
      return latest?.id === runId && (latest.status === "completed" || latest.status === "failed") && enabled(root);
    });
  };
  const storedContract = stored.current ? checkSuggestion(stored.current, contractCtx) : { ok: false, reason: "" };
  const kept = stored.agentWritten
    ? storedContract.ok && authoredFor(run, messages, runs, stored.current, stored.priorSuggestions, context, true)
    : (!refresh || stored.fresh) && accept(stored.current);
  if (kept) {
    onStored?.(input, stored.current, accept, stored.agentWritten);
    offer(stored.current);
    return "ready";
  }
  if (visible && !report) {
    const feedback = quotedFeedback(context.recent.slice(0, -2), threadId);
    if (feedback === null) return "private";
    if (feedback.length) input.quotedFeedback = feedback;
  }
  const initialRequest = !storedContract.ok && stored.current && storedContract.reason
    ? { ...input, reconnectToTurn: true, retryRejectionReason: storedContract.reason }
    : input;
  let winningAnswer = await request(initialRequest);
  const choose = set => [set.text, ...(set.options ?? []).map(o => o.text)].find(accept);
  let candidate = choose(winningAnswer);
  // Desktop Compare can accept an option the server cannot bind to this
  // turn. Give the writer the missing link (plus the exact gate reason when
  // rejected for repetition) once. Do not retry abstentions.
  if (!candidate && winningAnswer?.text && enabled(root) && readRun(db, threadId, visible)?.id === runId) {
    const contractRetry = checkSuggestion(winningAnswer.text, contractCtx);
    const gateCheck = evaluateSuggestionQuality(winningAnswer.text, {
      goal: context.request,
      originalGoal: context.history.find((t) => t.length >= 24),
      reply: context.reply,
      turnKind: context.turnKind,
      unfinished: context.unfinished,
      advisory: context.advisory,
      produced: context.produced,
      priorSuggestions: stored.priorSuggestions,
      sentUserMessages: context.history,
    });
    const retryRejectionReason = !contractRetry.ok
      ? contractRetry.reason
      : gateCheck.reasons[0] || "gate_rejected";
    const retried = await request({ ...input, reconnectToTurn: true, retryRejectionReason });
    const retryCand = choose(retried);
    if (retryCand) {
      winningAnswer = retried;
      candidate = retryCand;
    }
  }
  if (!candidate) return "abstained";
  // Do not clobber a new turn or a better proposal saved while generating.
  const current = await loadOpportunity(root, run);
  const latest = readRun(db, threadId, visible);
  if (
    latest?.id !== runId ||
    (latest.status !== "completed" && latest.status !== "failed") ||
    !enabled(root)
  )
    return "stale";
  const currentOk = current.current && checkSuggestion(current.current, contractCtx).ok;
  if ((current.agentWritten && currentOk) || accept(current.current) && (!refresh || current.fresh || current.current !== stored.current)) {
    onStored?.(input, current.current, accept, current.agentWritten);
    offer(current.current);
    return "ready";
  }
  // A previous proposal can be recorded for deduplication only if the
  // replacement still passes the server's repeat check with it present.
  const superseded = current.current && authoredFor(run, messages, runs, candidate,
    [...current.priorSuggestions, current.current], context) ? current.current : undefined;
  const offerMeta =
    winningAnswer && (winningAnswer.selectedAngle || winningAnswer.winnerAngle || winningAnswer.backend)
      ? {
          at: new Date().toISOString(),
          angle: winningAnswer.selectedAngle || winningAnswer.winnerAngle || "unknown",
          candidateCount: winningAnswer.candidateCount ?? 1,
          activeRubricIds: winningAnswer.activeRubricIds ?? [],
          modelRoute: normalizeModelRoute(winningAnswer.modelRoute || winningAnswer.backend),
          btScore: winningAnswer.btScore ?? null,
          rubricScore: winningAnswer.rubricScore ?? null,
          optimizerMode: winningAnswer.optimizerMode || "hybrid_selective",
          style: winningAnswer.style || null,
          provider: classifyProviderFamily(run.providerInstanceId || input.provider || "other"),
          policyDigest: winningAnswer.policyDigest || null,
        }
      : null;
  // Persist privacy-safe generation metadata right next to the offer digest inside
  // composer-opportunities/<threadHash> (zero text) AND in offer-meta.json.
  await persistOpportunity(root, run, candidate, briefRevision, superseded, offerMeta);
  if (offerMeta) {
    recordOfferMeta(offerKeyDigest(threadId, run.id, run.providerInstanceId), {
      ...offerMeta,
      selectedAngle: offerMeta.angle,
    });
  }
  onStored?.(input, candidate, accept);
  offer(candidate);
  return "prepared";
}

// A changed option history or directory version need not cost another
// model call. Only reuse a server-validated answer to this exact turn.
export async function lookupOffer(db, root, payload) {
  const threadId = payload.threadId ?? payload.runKey.split(":")[0];
  const run = readRun(db, threadId);
  if (!run || payload.runKey !== threadId + ":" + run.id + ":" + run.ordinal) return;
  let saved;
  await prepare(db, root, threadId, run.id, async () => ({ text: "", options: [] }),
    undefined, (input, text) => {
      if (input.runKey === payload.runKey && input.goal === payload.goal &&
          input.result === payload.result && input.advisory === payload.advisory &&
          text.length <= (payload.legacyComposerChars ?? Infinity)) saved = text;
    });
  return saved;
}

// Opening a thread can be the first time a pre-watcher run gets a
// suggestion. Give the server the same checked proposal on the next visit.
export async function rememberOffer(db, root, payload, entry, onReady) {
  const threadId = payload.threadId ?? payload.runKey.split(":")[0];
  const run = readRun(db, threadId);
  if (!run || payload.runKey !== threadId + ":" + run.id + ":" + run.ordinal) return "stale";
  return prepare(db, root, threadId, run.id, async input =>
    input.runKey === payload.runKey && input.goal === payload.goal && input.result === payload.result &&
    !input.reconnectToTurn ? entry : { text: "", options: [] }, onReady);
}

// Open only on the first foreground request. Reuse the existing run-bound
// server cache without watching the DB, scanning threads or starting work.
export function openOpportunityCache(root) {
  const db = new DatabaseSync(join(root, "statev2.sqlite"), { readOnly: true });
  return {
    close: () => db.close(),
    isCurrent(payload) {
      return enabled(root) && this.isCurrentRun(payload);
    },
    isCurrentRun(payload) {
      const threadId = payload.threadId ?? payload.runKey.split(":")[0];
      const run = readRun(db, threadId, payload.byRun === true);
      return (
        (run?.status === "completed" || run?.status === "failed") &&
        !run.delegatedTaskId &&
        payload.runKey === threadId + ":" + run.id + ":" + run.ordinal
      );
    },
    // The Upgrade button names its run by id, the composer by the full key.
    identify(threadId, runKey) {
      if (typeof threadId !== "string" || !threadId || threadId.length > 256) return null;
      const run = readRun(db, threadId, true);
      const full = run && `${threadId}:${run.id}:${run.ordinal}`;
      return run && (!runKey || runKey === run.id || runKey === full)
        ? { threadId, runKey: full, byRun: true } : null;
    },
    // Thin-client contract: resolve the visible preview and an empty Upgrade
    // click from the same saved offer, so preview == insert.
    async resolveStoredOffer(threadId, runKey) {
      if (typeof threadId !== "string" || !threadId || threadId.length > 256) return null;
      const latestRun = readRun(db, threadId, true);
      if (
        !latestRun ||
        (latestRun.status !== "completed" && latestRun.status !== "failed") ||
        latestRun.delegatedTaskId
      )
        return null;
      if (runKey && runKey !== `${threadId}:${latestRun.id}:${latestRun.ordinal}`) return null;
      const parse = (row) => JSON.parse(row.payload_json);
      const runs = db
        .prepare(
          `SELECT payload_json FROM orchestration_v2_projection_runs
           WHERE thread_id=? ORDER BY ordinal DESC LIMIT 128`,
        )
        .all(threadId)
        .reverse()
        .map(parse);
      const projected = db
        .prepare(
          `SELECT payload_json FROM orchestration_v2_projection_messages
           WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 384`,
        )
        .all(threadId)
        .reverse()
        .map(parse);
      const messages = completedAnswers(projected);
      const run = resolveTargetRun(latestRun, runs, messages);
      if (!run) return null;
      const human = messages.filter(
        (m) =>
          !m.streaming &&
          !m.notification &&
          !m.scheduledTaskId &&
          !m.senderThreadId &&
          !m.linkedSender &&
          !m.workflowScript &&
          !m.idleCompaction &&
          !m.delegatedCompletion &&
          (m.role === "assistant" || m.createdBy === "user"),
      );
      const latestUser = human.findLast((m) => m.role === "user");
      const latestAssistant = human.findLast((m) => m.role === "assistant");
      // Only the user can ban cloud models; assistant prose explaining rules or
      // discussing offline loops must never poison a thread with "restricted".
      if (
        human.some(
          (m) =>
            (m.role === "user" &&
              m.createdBy === "user" &&
              (blocksCloudSuggestions(m.text) || matchCloudBan(m.text))) ||
            matchCredential(m.text) ||
            hasSecretText(m.text),
        )
      ) {
        return { kind: "refuse", reason: "restricted" };
      }
      if (latestUser && stop.test(latestUser.text)) {
        return { kind: "refuse", reason: "restricted" };
      }
      if (
        latestUser &&
        /^(?:may i |can i |authorize |approve |permission to |coordinator policy requires approval)/i.test(
          latestUser.text.trim(),
        )
      ) {
        return { kind: "refuse", reason: "pending_decision" };
      }
      const withdrawnRe =
        /\b(?:retract\w*|withdrawn|no longer valid|disregard (?:my |the )?(?:earlier|previous|prior) (?:result|claim|report|finding|answer)|(?:earlier|previous|prior|the) (?:result|claim|report|finding|evidence|conclusion) (?:was|is|has been) (?:false|wrong|incorrect|invalidated|superseded|disproved|untrue|contradicted)|(?:my|our) (?:earlier|previous) (?:result|claim|report) (?:was|is) (?:false|wrong|incorrect))\b/i;
      if (
        (latestAssistant && withdrawnRe.test(latestAssistant.text)) ||
        (latestUser && withdrawnRe.test(latestUser.text))
      ) {
        return { kind: "refuse", reason: "withdrawn" };
      }
      const context = opportunityContext(run, messages, runs);
      if (!context) return null;
      const stored = await loadOpportunity(root, run);
      const contractCtx = {
        goal: context.request,
        originalGoal: context.history.find((t) => t.length >= 24),
        advisory: Boolean(context.advisory),
      };
      return stored.current &&
        (stored.agentWritten || !canned(stored.current)) &&
        checkSuggestion(stored.current, contractCtx).ok &&
        authoredFor(run, messages, runs, stored.current, stored.priorSuggestions, context, stored.agentWritten)
        ? { kind: "stored", text: stored.current, ...(stored.agentWritten ? { agentWritten: true } : {}) }
        : null;
    },
    // Enrich a typed-draft Upgrade request using the full unclipped thread in SQLite.
    enrichUpgradeHistory(threadId, draft, clientHistory) {
      if (typeof threadId !== "string" || !threadId || threadId.length > 256) return clientHistory;
      try {
        const projected = db
          .prepare(
            `SELECT payload_json FROM orchestration_v2_projection_messages
             WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 256`,
          )
          .all(threadId)
          .reverse()
          .map((row) => JSON.parse(row.payload_json));
        const messages = completedAnswers(projected);
        const human = messages.filter(
          (m) =>
            !m.streaming &&
            !m.notification &&
            !m.scheduledTaskId &&
            !m.senderThreadId &&
            !m.linkedSender &&
            !m.workflowScript &&
            !m.idleCompaction &&
            !m.delegatedCompletion &&
            (m.role === "assistant" || m.createdBy === "user"),
        );
        if (!human.length) return clientHistory;
        const selected = selectUpgradeHistory(draft, human, { anchorLatest: true });
        if (!selected.length) return clientHistory;
        const raw = JSON.stringify(selected);
        if (matchCloudBan(raw) || matchCredential(raw) || hasSecretText(raw)) return clientHistory;
        const selectedChars = selected.reduce((n, m) => n + m.text.length, 0);
        const clientChars = Array.isArray(clientHistory)
          ? clientHistory.reduce((n, m) => n + (typeof m?.text === "string" ? m.text.length : 0), 0)
          : 0;
        return selectedChars <= 3500 && selectedChars > clientChars ? selected : clientHistory;
      } catch {
        return clientHistory;
      }
    },
    // Resolve the exact run here. The client supplies neither history nor draft text.
    async brief(payload, request, qualifies, isCurrent = () => this.isCurrent(payload)) {
      payload = { ...payload, byRun: true };
      if (!isCurrent()) return { state: "stale", text: "" };
      const { threadId } = payload;
      const run = readRun(db, threadId, payload.byRun === true);
      if (!run || payload.runKey !== threadId + ":" + run.id + ":" + run.ordinal)
        return { state: "stale", text: "" };
      let saved;
      // The comparison is ephemeral. Never store a donor-dependent option as
      // the thread's own draft, and never put it in the inference payload.
      const choices = async (input, text, accept) => {
        const report = input.report === true;
        const option = await compareConnection(input, text).catch(() => undefined);
        if (!option || !accept(option.text)) return { text, report };
        return { text, report, options: [
          { text, move: "carry_goal", label: "This conversation", reason: "Based on the current turn." },
          option,
        ] };
      };
      const state = await prepare(db, root, threadId, run.id, request, undefined,
        (input, text, accept, agentWritten) => { saved = { input, text, accept, agentWritten }; }, undefined, false, qualifies, true);
      const result = saved
        ? { state, ...(saved.agentWritten ? { text: saved.text, agentWritten: true }
            : await choices(saved.input, saved.text, saved.accept)) }
        : { state, text: "" };
      return isCurrent() ? result : { state: "stale", text: "" };
    },
    async localPayload(payload) {
      const threadId = payload.threadId ?? payload.runKey.split(":")[0];
      const run = readRun(db, threadId);
      if (!run || payload.runKey !== threadId + ":" + run.id + ":" + run.ordinal) return null;
      let local = null;
      const match = (input) => {
        if (
          input.goal === payload.goal &&
          input.result === payload.result &&
          input.advisory === payload.advisory &&
          JSON.stringify(input.threadArc) === JSON.stringify(payload.threadArc)
        )
          local = input;
      };
      await prepare(
        db,
        root,
        threadId,
        run.id,
        async (input) => {
          match(input);
          return { text: "", options: [] };
        },
        undefined,
        match,
      );
      return local;
    },
    lookup: (payload) => lookupOffer(db, root, payload),
    remember: (payload, entry) => rememberOffer(db, root, payload, entry),
  };
}

// Read only the latest run per human thread. Keep all open conversations
// covered, including older ones and completions missed while the helper was
// down. Recently settled threads are also frequently reopened.
export function recentCompletions(db, since = "") {
  return db.prepare(`SELECT r.thread_id,r.run_id,r.completed_at,
      json_extract(t.payload_json,'$.settledAt') AS settled
    FROM orchestration_v2_projection_threads t JOIN orchestration_v2_projection_runs r
    ON r.thread_id=t.thread_id AND r.ordinal=(SELECT max(ordinal) FROM orchestration_v2_projection_runs
      WHERE thread_id=t.thread_id)
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND r.status='completed' AND ${humanConversation}
      AND (r.completed_at>=? OR json_extract(t.payload_json,'$.settledAt') IS NULL)
      AND coalesce(json_extract(t.payload_json,'$.snoozedUntil'),'')<=?
    ORDER BY settled IS NOT NULL, r.completed_at DESC`).all(since, new Date().toISOString());
}

export function observeCompletions(root, request, report, onReady, canBackfill = () => false, learn) {
  const file = "statev2.sqlite";
  const db = new DatabaseSync(join(root, file), {readOnly: true});
  const active = db.prepare(`SELECT thread_id,run_id FROM orchestration_v2_projection_runs
    WHERE status IN ('queued','preparing','starting','running','waiting')`);
  let previous = new Map();
  const queue = new Map();
  const recovery = new Map();
  let recentOpen = new Set();
  const older = new Map();
  let olderBusy = false;
  const running = new Set();
  const attempted = new Map();
  let timer, stopped = false;

  // Leave two of the four /suggest slots available for interactive requests.
  // Older work never fills both lanes or retries a whole queue during an outage.
  let resumeOlder = 0;
  function drain() {
    while (!stopped && running.size < 2 && (queue.size || recovery.size || (older.size && !olderBusy && Date.now() >= resumeOlder && canBackfill()))) {
      const live = queue.size > 0;
      const jobs = live ? queue : recovery.size ? recovery : older;
      const backfill = jobs === older;
      const [threadId, runId] = jobs.entries().next().value;
      jobs.delete(threadId);
      if (running.has(runId)) continue;
      running.add(runId);
      if (backfill) olderBusy = true;
      const fetch = backfill ? payload => request(payload, false, true) : request;
      void prepare(db, root, threadId, runId, fetch, live || recentOpen.has(runId) ? onReady : undefined, undefined, learn, true)
        .catch(() => "deferred")
        .then(outcome => {
          if (backfill && outcome === "deferred") resumeOlder = Date.now() + 60_000;
          const attempts = (attempted.get(runId)?.count ?? 0) + 1;
          // Projection and transport failures can clear without a new turn.
          // Limit repeated abstentions. Never poll the model for ready results.
          const retry = outcome === "deferred" ||
            (attempts < 2 && ["skip", "abstained"].includes(outcome)) ||
            (outcome === "abstained" && !backfill && attempts < 4);
          const after = retry ? Date.now() + Math.min(900_000, 30_000 * 2 ** Math.min(attempts, 5)) : Infinity;
          const ready = outcome === "prepared" || outcome === "ready";
          attempted.set(runId, { count: ready ? 0 : attempts, after, ready, at: Date.now() });
          if (outcome === "prepared" || outcome === "deferred" || outcome === "abstained") report(outcome);
        })
        .finally(() => {
          running.delete(runId);
          if (backfill) olderBusy = false;
          setImmediate(drain);
        });
    }
  }

  function reconcile() {
    if (stopped) return;
    try {
      if (!enabled(root)) { queue.clear(); recovery.clear(); older.clear(); attempted.clear(); return; }
      const now = Date.now();
      const rows = recentCompletions(db);
      // Earlier desktops may never signal suggestion_visible. Cover the
      // newest open offers during active use without warming the archive.
      recentOpen = new Set(rows.filter(row => !row.settled).slice(0, 4).map(row => row.run_id));
      const since = new Date(now - 86400_000).toISOString();
      const current = new Set(rows.map(row => row.run_id));
      for (const key of attempted.keys()) if (!current.has(key)) attempted.delete(key);
      recovery.clear();
      older.clear();
      for (const row of rows) {
        const last = attempted.get(row.run_id);
        // An older connected server may replace the saved answer when a
        // thread opens. Recheck open records without regenerating fresh ones.
        const recheck = !row.settled && last?.ready && now - last.at >= 60_000;
        if (running.has(row.run_id) || queue.has(row.thread_id) ||
            (!recheck && (last?.after ?? 0) > now)) continue;
        const lane = row.settled && row.completed_at < since ? older : recovery;
        lane.set(row.thread_id, row.run_id);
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
        older.delete(threadId);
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
  const sweep = setInterval(reconcile, 15_000);
  sweep.unref();
  return {
    lookup: payload => lookupOffer(db, root, payload),
    remember: (payload, entry) => rememberOffer(db, root, payload, entry, (input, current) => onReady?.(input, current, true)),
    stop() {
      stopped = true;
      watcher.close();
      clearTimeout(timer);
      clearInterval(sweep);
      queue.clear();
      recovery.clear();
      older.clear();
      db.close();
    },
  };
}

// Lightweight live-completions observer for the warm resident daemon.
// Populates ~/.t3/userdata/composer-opportunities/<sha256(threadId)> within
// seconds of every completed human turn (plus up to 16 recent open threads from
// the last 48h on startup — zero archive backfill, strictly 1 job at a time,
// yielding immediately to interactive /upgrade or /suggest requests).
export function observeLiveCompletions(
  root,
  request,
  report = () => {},
  qualifies = () => true,
  canRun = () => true,
  { maxStartupOpen = 80, recentWindowMs = 72 * 3600_000 } = {},
) {
  const file = "statev2.sqlite";
  const db = new DatabaseSync(join(root, file), { readOnly: true });
  const active = db.prepare(`SELECT thread_id,run_id FROM orchestration_v2_projection_runs
    WHERE status IN ('queued','preparing','starting','running','waiting')`);
  let previous = new Map();
  const liveQueue = new Map();
  const recentQueue = new Map();
  const running = new Set();
  const attempted = new Map();
  let timer;
  let yieldTimer;
  let stopped = false;

  // Cover all open non-delegated human AND human-facing mcp:launch threads (including
  // failed runs that can recover from their prior completed run) so clicking any open
  // sidebar thread hits an already-persisted offer instead of waiting or seeing blank.
  function recentOpenForObserver(since) {
    return db
      .prepare(
        `SELECT r.thread_id, r.run_id, r.completed_at,
            json_extract(t.payload_json,'$.createdBy') AS created_by
          FROM orchestration_v2_projection_threads t
          JOIN orchestration_v2_projection_runs r
            ON r.thread_id = t.thread_id
           AND r.ordinal = (SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id)
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json,'$.settledAt') IS NULL
            AND coalesce(json_extract(t.payload_json,'$.snoozedUntil'),'') <= ?
            AND r.status IN ('completed','failed')
            AND json_extract(r.payload_json,'$.delegatedTaskId') IS NULL
            AND t.thread_id NOT LIKE 'thread:delegated-task:%'
            AND (
              json_extract(t.payload_json,'$.createdBy') = 'user'
              OR (json_extract(t.payload_json,'$.createdBy') = 'agent'
                  AND json_extract(t.payload_json,'$.creationSource') = 'mcp')
            )
            AND coalesce(r.completed_at, json_extract(r.payload_json,'$.requestedAt')) >= ?
          ORDER BY coalesce(r.completed_at, json_extract(r.payload_json,'$.requestedAt')) DESC
          LIMIT ?`,
      )
      .all(new Date().toISOString(), since, maxStartupOpen);
  }

  function scheduleDrain(ms = 1000) {
    if (stopped || yieldTimer) return;
    yieldTimer = setTimeout(() => {
      yieldTimer = undefined;
      drain();
    }, ms);
    yieldTimer.unref?.();
  }

  function drain() {
    if (stopped || running.size >= 1) return;
    if (!liveQueue.size && !recentQueue.size) return;
    if (!enabled(root)) {
      liveQueue.clear();
      recentQueue.clear();
      return;
    }
    if (!canRun()) {
      scheduleDrain(1000);
      return;
    }
    const jobs = liveQueue.size ? liveQueue : recentQueue;
    const [threadId, entry] = jobs.entries().next().value;
    jobs.delete(threadId);
    const runId = typeof entry === "string" ? entry : entry.runId;
    const allowReport = typeof entry === "object" && entry.allowReport === true;
    if (running.has(runId)) {
      setImmediate(drain);
      return;
    }
    running.add(runId);
    void prepare(db, root, threadId, runId, request, undefined, undefined, undefined, false, qualifies, allowReport)
      .catch(() => "deferred")
      .then((outcome) => {
        const attempts = (attempted.get(runId)?.count ?? 0) + 1;
        const ready = outcome === "prepared" || outcome === "ready";
        const retry = outcome === "deferred" || (outcome === "abstained" && attempts < 2);
        const after = ready
          ? Infinity
          : retry
            ? Date.now() + Math.min(300_000, 30_000 * 2 ** Math.min(attempts, 4))
            : Infinity;
        attempted.set(runId, { count: ready ? 0 : attempts, after, ready, at: Date.now() });
        if (outcome === "prepared" || outcome === "deferred" || outcome === "abstained") {
          report(outcome, threadId, runId);
        }
      })
      .finally(() => {
        running.delete(runId);
        if (!stopped) setImmediate(drain);
      });
  }

  function reconcile() {
    if (stopped) return;
    try {
      if (!enabled(root)) {
        liveQueue.clear();
        recentQueue.clear();
        attempted.clear();
        return;
      }
      const now = Date.now();
      const since = new Date(now - recentWindowMs).toISOString();
      const rows = recentOpenForObserver(since);
      const current = new Set(rows.map((row) => row.run_id));
      for (const key of attempted.keys()) {
        if (!current.has(key) && !running.has(key) && attempted.size > 128) attempted.delete(key);
      }
      recentQueue.clear();
      for (const row of rows) {
        const last = attempted.get(row.run_id);
        if (running.has(row.run_id) || liveQueue.has(row.thread_id) || (last?.after ?? 0) > now) {
          continue;
        }
        recentQueue.set(row.thread_id, {
          runId: row.run_id,
          allowReport: row.created_by === "agent",
        });
      }
      drain();
    } catch {
      report("recovery_failed");
    }
  }

  function refresh() {
    timer = undefined;
    if (stopped) return;
    try {
      const now = new Map(active.all().map((row) => [row.run_id, row.thread_id]));
      for (const [runId, threadId] of previous) {
        if (now.has(runId)) continue;
        if (threadId.startsWith("thread:delegated-task:")) continue;
        const latest = readRun(db, threadId, true);
        if (latest?.id !== runId || (latest.status !== "completed" && latest.status !== "failed") || latest.delegatedTaskId) continue;
        const isHuman = Boolean(readRun(db, threadId, false));
        recentQueue.delete(threadId);
        liveQueue.set(threadId, { runId, allowReport: !isHuman });
      }
      previous = now;
      drain();
    } catch {
      report("read_failed");
    }
  }

  let watcher;
  try {
    watcher = watch(root, (_, name) => {
      if (!stopped && !timer && (name === file + "-wal" || name === file)) {
        timer = setTimeout(refresh, 350);
      }
    });
    watcher.on("error", () => report("watch_failed"));
  } catch {
    report("watch_failed");
  }
  refresh();
  reconcile();
  const sweep = setInterval(reconcile, 15_000);
  sweep.unref?.();
  return {
    stop() {
      stopped = true;
      watcher?.close();
      clearTimeout(timer);
      clearTimeout(yieldTimer);
      clearInterval(sweep);
      liveQueue.clear();
      recentQueue.clear();
      db.close();
    },
  };
}
