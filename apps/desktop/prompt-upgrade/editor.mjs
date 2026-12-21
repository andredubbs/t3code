import { assignmentDepth, evaluateClientAcceptance } from "./client-guard.mjs";
import { createSharedBriefJob, qualifiesLocalOffer, refuseLocalOffer, resolveLocalEvidenceOffer, resolveLocalPreload } from "./local-offer.mjs";
import { directoryDigest } from "./directory.mjs";
import { refreshBanditState } from "./evaluator.mjs";
import { refreshOptimizerPolicy } from "./optimizer.mjs";
import { compileAndPersistAll, loadPolicyDigest, refreshCompilerAndSync } from "./compiler.mjs";
import { followFrontend } from "./frontend.mjs";
import { suggestionQualityFailure, userWords, validSuggestion, withinScopeReason } from "./scope.mjs";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { backendStatus, canGenerateDemandSuggestion, classifyRedirect, detectPivot, developBrief, enableWarmOpenCode, filterPivotedSuggestions, generateDetailed, openUpgrade, learnFromFollowups, prioritizeRecurringWork, recordClientFollowup, stopWarm } from "./generate.mjs";

// Privacy-safe structured event log (metadata and rejection rule names only—
// never draft text, history text, or rewrites) so silent failures are diagnosable.
const stateDir = NodePath.join(NodeOS.homedir(), ".local/state/t3-prompt-upgrade");
const eventsFile = NodePath.join(stateDir, "events.jsonl");
const statusFile = NodePath.join(stateDir, "status.json");
let once = false;
const startedAt = new Date().toISOString();
const counters = {
  total: 0,
  rewritten: 0,
  model_no_change: 0,
  scope_rejected: 0,
  quality_rejected: 0,
  http_4xx: 0,
  error: 0,
  scope_rejections_by_rule: {},
  quality_rejections_by_rule: {},
};

function recordEvent(event) {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const entry = { at: new Date().toISOString(), ...event };
    NodeFS.appendFileSync(eventsFile, JSON.stringify(entry) + "\n", { mode: 0o600 });
    counters.total += 1;
    if (entry.outcome === "rewritten") counters.rewritten += 1;
    else if (entry.outcome === "model_no_change") counters.model_no_change += 1;
    else if (entry.outcome === "scope_rejected") {
      counters.scope_rejected += 1;
      const rule = entry.rule || "unknown";
      counters.scope_rejections_by_rule[rule] = (counters.scope_rejections_by_rule[rule] || 0) + 1;
    } else if (entry.outcome === "quality_rejected") {
      counters.quality_rejected += 1;
      const rule = entry.rule || "unknown";
      counters.quality_rejections_by_rule[rule] = (counters.quality_rejections_by_rule[rule] || 0) + 1;
    } else if (entry.httpStatus >= 400 && entry.httpStatus < 500) counters.http_4xx += 1;
    else if (entry.outcome === "error" || entry.httpStatus >= 500) counters.error += 1;
    if (once) return;
    const tmp = NodePath.join(stateDir, ".status." + NodeCrypto.randomUUID() + ".tmp");
    NodeFS.writeFileSync(
      tmp,
      JSON.stringify(
        { pid: process.pid, port, startedAt, backends: backendStatus(), lastEvent: entry, counters },
        null,
        2,
      ) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    NodeFS.renameSync(tmp, statusFile);
  } catch {
    /* Telemetry is best-effort; never fail an upgrade click on logging. */
  }
}

// Desktop-only. The selected local frontend and this job share a per-install
// capability. Authenticate the helper before releasing any draft content.
const { key, port } = JSON.parse(
  NodeFS.readFileSync(new URL("./upgrade-local.json", import.meta.url), "utf8"),
);
const mac = (data) => NodeCrypto.createHmac("sha256", key).update(data).digest("hex");
const host = "127.0.0.1";
const cacheDir = new URL("./suggest-cache/", import.meta.url);
let upgradeInFlight = 0;
const suggestInFlight = new Map();
const suggestCooldowns = new Map();
const SUGGEST_RETRY_MS = 5 * 60_000;
const SERVER_SUGGESTION_HEAD_START_MS = 15_000;
let opportunityCache;
let briefJob;
let upgradeDone;
let liveObserver;

function sharedOpportunities() {
  return opportunityCache ??= import("./preload.mjs")
    .then(({ openOpportunityCache }) =>
      openOpportunityCache(NodePath.join(NodeOS.homedir(), ".t3/userdata")),
    ).catch(() => {
      opportunityCache = undefined;
      return null;
    });
}

function deferSuggestion(cacheId) {
  suggestCooldowns.delete(cacheId);
  if (suggestCooldowns.size >= 128) {
    suggestCooldowns.delete(suggestCooldowns.keys().next().value);
  }
  suggestCooldowns.set(cacheId, Date.now() + SUGGEST_RETRY_MS);
}

async function readSuggestCache(cacheId) {
  try {
    const file = new URL(cacheId + ".json", cacheDir);
    const parsed = JSON.parse(await NodeFSP.readFile(file, "utf8"));
    if (typeof parsed.text !== "string") return null;
    const options = Array.isArray(parsed.options)
      ? parsed.options.filter(
          (item) => item && typeof item.text === "string" && typeof item.label === "string",
        )
      : [];
    return { text: parsed.text, options };
  } catch {
    return null;
  }
}

async function writeSuggestCache(cacheId, entry) {
  try {
    await NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const file = new URL(cacheId + ".json", cacheDir);
    const tmp = new URL(cacheId + "." + NodeCrypto.randomUUID() + ".tmp", cacheDir);
    await NodeFSP.writeFile(
      tmp,
      JSON.stringify({ text: entry.text, options: entry.options ?? [], at: Date.now() }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
    await NodeFSP.rename(tmp, file);
    const names = (await NodeFSP.readdir(cacheDir)).filter((n) => n.endsWith(".json"));
    if (names.length > 256) {
      const stats = await Promise.all(
        names.map(async (name) => ({
          name,
          mtime: (await NodeFSP.stat(new URL(name, cacheDir)).catch(() => null))?.mtimeMs ?? 0,
        })),
      );
      stats.sort((a, b) => a.mtime - b.mtime);
      for (const old of stats.slice(0, names.length - 256))
        await NodeFSP.rm(new URL(old.name, cacheDir), { force: true }).catch(() => {});
    }
  } catch {
    /* Cache is best-effort; never fail a suggestion on cache write. */
  }
}

function editorConfigured() {
  try {
    const settings = JSON.parse(
      NodeFS.readFileSync(NodePath.join(NodeOS.homedir(), ".t3/userdata/settings.json"), "utf8"),
    );
    const selection = settings.textGenerationModelSelection;
    return Boolean(
      typeof selection?.instanceId === "string" &&
        selection.instanceId.trim() &&
        typeof selection?.model === "string" &&
        selection.model.trim(),
    );
  } catch {
    return false;
  }
}

// Electron returns a one-shot response only after its process exits. Let
// the resident editor finish the full draft while the one-shot exits with
// the local proposal. Authenticate first and send only exact turn IDs.
async function residentBrief(threadId, runKey, controller) {
  const url = "http://" + host + ":" + port + "/suggest";
  const post = (body, headers, signal) => fetch(url, {
    method: "POST", body, redirect: "error", signal,
    headers: { Origin: "t3code://app", "Content-Type": "application/json", ...headers },
  });
  const challenge = NodeCrypto.randomUUID();
  const probe = await post(challenge, {}, AbortSignal.any([controller.signal, AbortSignal.timeout(350)]));
  if (!probe.ok || await probe.text() !== mac("server:" + challenge)) return null;
  const body = JSON.stringify({ byRun: true, fullBrief: true, threadId, runKey, time: Date.now() });
  try {
    const response = await post(body, { "X-T3-Edit": mac("suggest:" + body) },
      AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)]));
    if (!response.ok) return false;
    const raw = await response.text();
    if (raw.length > 128000 || typeof JSON.parse(raw).text !== "string") return false;
    return raw;
  } catch { return false; }
}

const HARD_PRELOAD_REFUSALS = new Set([
  "stale",
  "restricted",
  "withdrawn",
  "pending_decision",
  "directory_unavailable",
  "operation_unavailable",
]);

function waitForSignalOrPromise(promise, signal) {
  if (!signal) return promise.catch(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    promise.then(done, done);
  });
}

function createBriefRunner(cache, identity, signal) {
  const { threadId, runKey } = identity;
  return async (input) => {
    const empty = { text: "", options: [] };
    if (signal?.aborted) return empty;
    if (briefJob?.key === runKey) return briefJob.attach(signal);
    if (upgradeDone) await waitForSignalOrPromise(upgradeDone.promise, signal);
    if (signal?.aborted) return empty;
    if (briefJob && briefJob.key !== runKey) {
      await waitForSignalOrPromise(briefJob.promise, signal);
    }
    if (signal?.aborted) return empty;
    if (briefJob?.key === runKey) return briefJob.attach(signal);
    if (upgradeDone) await waitForSignalOrPromise(upgradeDone.promise, signal);
    if (
      signal?.aborted ||
      briefJob ||
      upgradeInFlight ||
      !editorConfigured() ||
      !canGenerateDemandSuggestion() ||
      !cache.isCurrent({ threadId, runKey, byRun: true })
    ) {
      return empty;
    }
    const job = createSharedBriefJob(
      runKey,
      (jobSignal) => developBrief(input, jobSignal, false, { lowPriority: false }),
      { maxDurationMs: 45_000 },
    );
    briefJob = job;
    void job.promise.finally(() => {
      if (briefJob === job) briefJob = undefined;
    });
    return job.attach(signal);
  };
}

async function resolveLocalOffer(threadId, runKey, history, existingCache) {
  const preload = await import("./preload.mjs").catch(() => null);
  if (!preload) return refuseLocalOffer("operation_unavailable");
  const cache = threadId ? existingCache ?? await sharedOpportunities() : null;
  return resolveLocalEvidenceOffer(preload, cache, threadId, runKey, history);
}

let lastClick = 0;
async function edit(endpoint, body, proof, controller, reply) {
  const receivedAt = Date.now();
  let contentType = "text/plain; charset=utf-8";
  const end = (status, text = "") => reply({ status, text, contentType });
  const endError = (status, code, detail = null) => {
    contentType = "application/json; charset=utf-8";
    end(status, JSON.stringify({ code, ...(detail ? { detail } : {}) }));
  };
  let owns = false;
  try {
    const prefix =
      endpoint === "/suggest" ? "suggest:" : endpoint === "/client-event" ? "event:" : "draft:";
    if (
      !/^[a-f0-9]{64}$/.test(proof) ||
      !NodeCrypto.timingSafeEqual(Buffer.from(proof), Buffer.from(mac(prefix + body)))
    ) {
      recordEvent({ endpoint, method: "guard", httpStatus: 403, outcome: "http_403", rule: "badHmac", ms: 0 });
      return end(403);
    }
    if (endpoint === "/client-event") {
      const parsed = JSON.parse(body);
      if (parsed.outcome === "suggestion_visible") {
        if (typeof parsed.runKey !== "string" || parsed.runKey.length > 1024) return end(400);
        return end(204);
      }
      const outcome = typeof parsed.outcome === "string" && /^[a-z0-9_-]{1,40}$/.test(parsed.outcome) ? parsed.outcome : "client_unknown";
      const rule = typeof parsed.rule === "string" && /^[a-zA-Z0-9_.:-]{1,64}$/.test(parsed.rule) ? parsed.rule : null;
      const lensId = typeof parsed.lensId === "string" && /^[a-z0-9]+:[a-z0-9-]{2,80}$/.test(parsed.lensId) ? parsed.lensId : undefined;
      const editRatio =
        typeof parsed.editRatio === "number" && Number.isFinite(parsed.editRatio)
          ? Math.max(0, Math.min(1, Number(parsed.editRatio.toFixed(3))))
          : undefined;
      const heavilyEdited = typeof parsed.heavilyEdited === "boolean" ? parsed.heavilyEdited : undefined;
      const paired = typeof parsed.paired === "boolean" ? parsed.paired : undefined;
      const deJargoned = typeof parsed.deJargoned === "boolean" ? parsed.deJargoned : undefined;
      const draftChars = Number.isSafeInteger(parsed.draftChars) ? parsed.draftChars : undefined;
      const historyCount = Number.isSafeInteger(parsed.historyCount) ? parsed.historyCount : undefined;
      recordEvent({
        endpoint: "/client-event",
        method: "client",
        httpStatus: 204,
        outcome,
        rule,
        ...(lensId ? { lensId } : {}),
        ...(editRatio !== undefined ? { editRatio } : {}),
        ...(heavilyEdited !== undefined ? { heavilyEdited } : {}),
        ...(paired !== undefined ? { paired } : {}),
        ...(deJargoned !== undefined ? { deJargoned } : {}),
        ms: 0,
        draftChars,
        historyCount,
      });
      if (outcome === "suggestion_followup_clean" || outcome === "suggestion_followup_corrected") {
        const causes = Array.isArray(parsed.causes)
          ? parsed.causes.filter((c) => typeof c === "string" && /^[a-z_]{3,40}$/.test(c)).slice(0, 4)
          : classifyRedirect(typeof parsed.reason === "string" ? parsed.reason : "");
        recordClientFollowup({ outcome, lensId: lensId || null, rule, causes });
      }
      return end(204);
    }
    if (endpoint === "/suggest") {
      const byRunInput = JSON.parse(body);
      // Pinned Nightly versions send an older payload. Ignore all supplied
      // conversation fields and reconstruct them from the signed run identity.
      const bundled = byRunInput.byRun === undefined && byRunInput.fullBrief === true &&
        byRunInput.lookupComplete === true && byRunInput.format === "set" &&
        typeof byRunInput.threadId === "string" && !byRunInput.cacheOnly &&
        !byRunInput.background && !byRunInput.backfill;
      if (byRunInput.byRun === true || bundled) {
        const { threadId, runKey, time } = byRunInput;
        if (!Number.isSafeInteger(time) || Math.abs(time - Date.now()) > 15000 ||
            byRunInput.fullBrief !== true || byRunInput.background || byRunInput.backfill ||
            typeof threadId !== "string" || !threadId || threadId.length > 256 ||
            typeof runKey !== "string" || !runKey.startsWith(threadId + ":") || runKey.length > 1024)
          return endError(400, "invalid_payload");
        if (once) {
          const raw = await residentBrief(threadId, runKey, controller).catch(() => null);
          if (controller.signal.aborted) return;
          if (typeof raw === "string") {
            contentType = "application/json; charset=utf-8";
            return end(200, raw);
          }
        }
        const cache = await sharedOpportunities();
        if (!cache) return endError(503, "cache_unavailable");
        const identity = { threadId, runKey, byRun: true };
        const preload = await import("./preload.mjs");
        let resolved = await resolveLocalPreload(
          preload, cache, identity, () => cache.isCurrent(identity),
        );
        const currentPolicyDigest = loadPolicyDigest()?.policyDigest ?? null;
        // Fast path: stored offer or hard guard refusal returns immediately.
        if (resolved.outcome === "stored_offer" || (resolved.reason && HARD_PRELOAD_REFUSALS.has(resolved.reason))) {
          recordEvent({ endpoint, method: "brief", outcome: resolved.reason === "stale" ? "stale" : resolved.outcome,
            rule: resolved.reason, backend: resolved.backend, outputChars: resolved.text.length, ms: Date.now() - receivedAt });
          contentType = "application/json; charset=utf-8";
          return end(200, JSON.stringify({ text: resolved.text, options: [], report: resolved.report, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
        }
        const canModel = !once && editorConfigured() && canGenerateDemandSuggestion() && !controller.signal.aborted;
        // If a quick local preview is ready, serve it immediately while one background
        // warm OpenCode writer upgrades and persists it to composer-opportunities/.
        // On a refresh call while that same run's writer is already finishing, wait
        // briefly for it so the client receives the persisted full brief.
        if (resolved.text) {
          if (canModel && resolved.outcome === "local_preview") {
            if (briefJob?.key === runKey) {
              const refreshSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
              await briefJob.attach(refreshSignal).catch(() => {});
              if (controller.signal.aborted) return;
              const refreshed = await resolveLocalPreload(
                preload, cache, identity, () => cache.isCurrent(identity),
              );
              if (refreshed.outcome === "stored_offer" && refreshed.text) {
                recordEvent({ endpoint, method: "brief", outcome: "stored_offer", rule: null,
                  backend: "stored-offer", outputChars: refreshed.text.length, ms: Date.now() - receivedAt });
                contentType = "application/json; charset=utf-8";
                return end(200, JSON.stringify({ text: refreshed.text, options: [], report: false, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
              }
            } else {
              const bgSignal = AbortSignal.timeout(40_000);
              const bgRunner = createBriefRunner(cache, identity, bgSignal);
              void cache.brief(identity, bgRunner, qualifiesLocalOffer, true).catch(() => {});
              recordEvent({ endpoint, method: "brief", outcome: resolved.outcome, rule: null,
                backend: resolved.backend, outputChars: resolved.text.length, ms: Date.now() - receivedAt });
              contentType = "application/json; charset=utf-8";
              return end(200, JSON.stringify({ text: resolved.text, options: [], report: resolved.report, pending: true, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
            }
          }
          recordEvent({ endpoint, method: "brief", outcome: resolved.outcome, rule: null,
            backend: resolved.backend, outputChars: resolved.text.length, ms: Date.now() - receivedAt });
          contentType = "application/json; charset=utf-8";
          return end(200, JSON.stringify({ text: resolved.text, options: [], report: resolved.report, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
        }
        // Local regex synthesis missed (e.g., missing_evidence / no_method / quality_rejected):
        // generate and persist a grounded brief via warm OpenCode (~4-10s) instead of returning empty.
        if (canModel) {
          const modelSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
          const runner = createBriefRunner(cache, identity, modelSignal);
          let built = null;
          let timedOut = false;
          try {
            built = await cache.brief(identity, runner, qualifiesLocalOffer, false);
          } catch (err) {
            if (controller.signal.aborted) return;
            timedOut = err?.message === "Aborted" || err?.name === "TimeoutError";
          }
          if (controller.signal.aborted) return;
          const text = built?.text ?? "";
          const report = built?.report === true;
          const outcome = text ? (built.state === "ready" ? "stored_offer" : "model_brief") : "refused";
          recordEvent({ endpoint, method: "brief", outcome, rule: text ? null : (timedOut ? "timeout" : (built?.state || resolved.reason)),
            backend: text ? "warm-opencode" : "local-evidence", outputChars: text.length, ms: Date.now() - receivedAt });
          contentType = "application/json; charset=utf-8";
          return end(200, JSON.stringify({ text, options: built?.options ?? [], report, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
        }
        recordEvent({ endpoint, method: "brief", outcome: resolved.outcome, rule: resolved.reason,
          backend: resolved.backend, outputChars: 0, ms: Date.now() - receivedAt });
        contentType = "application/json; charset=utf-8";
        return end(200, JSON.stringify({ text: "", options: [], report: false, ...(currentPolicyDigest ? { policyDigest: currentPolicyDigest } : {}) }));
      }
      const {
        runKey,
        threadId,
        threadArc = [],
        goal,
        originalGoal,
        result,
        advisory = false,
        turnKind = "post_success",
        unfinished = false,
        produced = null,
        priorProduced = [],
        priorCapabilities = [],
        priorSuggestions = [],
        format = "text",
        fullBrief = false,
        reconnectToTurn = false,
        background = false,
        backfill = false,
        cacheOnly = false,
        lookupComplete = false,
        time,
      } = byRunInput;
      const validTurnKinds = new Set([
        "frustrated_correction",
        "failed_run",
        "continuation",
        "research_answer",
        "question_advice",
        "unfinished_implementation",
        "post_success",
      ]);
      const validProduced =
        produced === null ||
        (typeof produced === "object" &&
          ["shipped_feature", "failed_run", "research_answer", "other"].includes(
            produced.outcomeKind,
          ) &&
          Array.isArray(produced.artifacts) &&
          produced.artifacts.length <= 8 &&
          produced.artifacts.every((s) => typeof s === "string" && s.length <= 240) &&
          Array.isArray(produced.routes) &&
          produced.routes.length <= 8 &&
          produced.routes.every((s) => typeof s === "string" && s.length <= 240) &&
          Array.isArray(produced.workflows) &&
          produced.workflows.length <= 8 &&
          produced.workflows.every((s) => typeof s === "string" && s.length <= 280) &&
          Array.isArray(produced.verifiedClaims) &&
          produced.verifiedClaims.length <= 8 &&
          produced.verifiedClaims.every((s) => typeof s === "string" && s.length <= 320) &&
          (produced.failureReason === undefined ||
            (typeof produced.failureReason === "string" && produced.failureReason.length <= 360)));
      if (
        typeof reconnectToTurn !== "boolean" ||
        typeof runKey !== "string" ||
        !runKey.trim() ||
        runKey.length > 512 ||
        (threadId !== undefined && (typeof threadId !== "string" || threadId.length > 256 || !threadId)) ||
        typeof advisory !== "boolean" ||
        typeof unfinished !== "boolean" ||
        !validTurnKinds.has(turnKind) ||
        !validProduced ||
        !Array.isArray(priorProduced) ||
        priorProduced.length > 16 ||
        !priorProduced.every((item) => typeof item === "string" && item.length <= 320) ||
        (originalGoal !== undefined && (typeof originalGoal !== "string" || originalGoal.length > 1000)) ||
        (format !== "text" && format !== "set") ||
        !Number.isSafeInteger(time) ||
        Math.abs(time - Date.now()) > 15000 ||
        typeof goal !== "string" ||
        !goal.trim() ||
        goal.length > 3500 ||
        typeof result !== "string" ||
        !result.trim() ||
        result.length > 4500 ||
        !Array.isArray(threadArc) ||
        threadArc.length > 40 ||
        !threadArc.every(
          (m) => ["user", "assistant"].includes(m?.role) && typeof m.text === "string",
        ) ||
        threadArc.reduce((n, m) => n + m.text.length, 0) > 6000 ||
        !Array.isArray(priorCapabilities) ||
        priorCapabilities.length > 12 ||
        !priorCapabilities.every((item) => typeof item === "string" && item.length <= 500) ||
        !Array.isArray(priorSuggestions) ||
        priorSuggestions.length > 16 ||
        !priorSuggestions.every((item) => typeof item === "string" && item.length <= 600)
      ) {
        recordEvent({
          endpoint: "/suggest",
          method: "suggest",
          httpStatus: 400,
          outcome: "invalid_payload",
          rule: Math.abs(time - Date.now()) > 15000 ? "clockSkew" : "schema",
          ms: 0,
        });
        return end(400);
      }
      const payload = {
        // Capability belongs to this request. Legacy callers still get
        // their own limit, including when a newer client warmed the cache.
        ...(fullBrief === true ? {} : { legacyComposerChars: 1800 }),
        runKey,
        threadArc,
        goal,
        ...(originalGoal ? { originalGoal } : {}),
        result,
        advisory,
        turnKind,
        unfinished,
        ...(produced ? { produced } : {}),
        priorProduced,
        priorCapabilities,
        priorSuggestions,
        ...(reconnectToTurn ? { repairFeedback: {
          instruction: "The proposed options could not be tied to this turn. Write new options. Use the user's actual subject noun from goal naturally in each assignment and link it to specific work in result. For a terse continuation recover the subject from the prior user request. Do not echo complaints, assume permission, or invent a stop.",
        } } : {}),
      };
      const scopedPayload = threadId ? { ...payload, threadId } : payload;
      const sentUserMessages = threadArc.filter((m) => m.role === "user").map((m) => m.text);
      const pivotState = detectPivot(sentUserMessages);
      const qualityContext = {
        goal,
        originalGoal,
        reply: result,
        turnKind,
        unfinished,
        advisory,
        ...(produced ? { produced } : {}),
        priorProduced,
        priorSuggestions,
        sentUserMessages,
      };
      const cacheId = mac("cache:v9:" + assignmentDepth + ":" + directoryDigest() + ":" + runKey + ":" + JSON.stringify(payload));
      const { canned } = await import("./preload.mjs");
      const respondSuggest = (entry) => {
        const options = entry.options.filter(item => !canned(item.text));
        const text = canned(entry.text) ? options[0]?.text ?? "" : entry.text;
        if (format === "set") {
          contentType = "application/json; charset=utf-8";
          return end(200, JSON.stringify({ text, options }));
        }
        return end(200, text);
      };
      // Only an opened composer can generate. Older preload callers may
      // still use this endpoint, so reject their background work here too.
      if (background || backfill) return respondSuggest({ text: "", options: [] });
      const opportunities = await sharedOpportunities();
      if (once && !opportunities?.isCurrent(scopedPayload)) {
        return respondSuggest({ text: "", options: [] });
      }
      const cached = await readSuggestCache(cacheId);
      if (cached !== null) {
        const pivotSafeOptions = filterPivotedSuggestions(cached.options, pivotState);
        const pivotSafeCachedText = cached.text && filterPivotedSuggestions([{ text: cached.text }], pivotState).length > 0
          ? cached.text
          : "";
        if (pivotState.dropSurfaces.length && (pivotSafeOptions.length < cached.options.length || (cached.text && !pivotSafeCachedText))) {
          recordEvent({
            endpoint: "/suggest",
            method: "suggest",
            httpStatus: 200,
            outcome: "pivot_filtered",
            rule: pivotState.dropSurfaces.join(",").slice(0, 64),
            ms: 0,
            cached: true,
          });
        }
        const validOptions = prioritizeRecurringWork(pivotSafeOptions.filter((item) =>
          validSuggestion(item.text, advisory, qualityContext),
        ), qualityContext);
        const validText =
          pivotSafeCachedText && validSuggestion(pivotSafeCachedText, advisory, qualityContext)
            ? pivotSafeCachedText
            : validOptions[0]?.text ?? "";
        if (!validText && pivotSafeCachedText) {
          const rule = suggestionQualityFailure(pivotSafeCachedText, qualityContext) || "invalidSuggestion";
          recordEvent({
            endpoint: "/suggest",
            method: "suggest",
            httpStatus: 200,
            outcome: "quality_rejected",
            rule,
            ms: 0,
            cached: true,
          });
        }
        if (validText) {
          if (once && !(await opportunities?.localPayload(scopedPayload))) {
            return respondSuggest({ text: "", options: [] });
          }
          const [best] = prioritizeRecurringWork([{ text: validText }, ...validOptions], qualityContext);
          recordEvent({ endpoint: "/suggest", method: "suggest", httpStatus: 200,
            outcome: "cache_hit", ms: Date.now() - receivedAt });
          return respondSuggest({ text: best.text, options: validOptions });
        }
      }
      if (opportunities && !reconnectToTurn) {
        const text = await opportunities.lookup(scopedPayload).catch(() => undefined);
        const pivotOk = !text || filterPivotedSuggestions([{ text }], pivotState).length > 0;
        if (text && !pivotOk) {
          recordEvent({
            endpoint: "preload",
            method: "lookup",
            outcome: "pivot_filtered",
            rule: pivotState.dropSurfaces.join(",").slice(0, 64),
            ms: Date.now() - receivedAt,
          });
        }
        if (text && pivotOk && validSuggestion(text, advisory, qualityContext) &&
            (!once || opportunities.isCurrent(scopedPayload))) {
          recordEvent({
            endpoint: "preload",
            method: "lookup",
            outcome: "ready",
            ms: Date.now() - receivedAt,
          });
          return respondSuggest({ text, options: [] });
        }
      }
      if (
        cacheOnly ||
        controller.signal.aborted ||
        !editorConfigured() ||
        !canGenerateDemandSuggestion() ||
        !opportunities ||
        (suggestCooldowns.get(cacheId) ?? 0) > Date.now()
      ) {
        return respondSuggest({ text: "", options: [] });
      }
      const localPayload = await opportunities.localPayload(scopedPayload);
      if (!localPayload || controller.signal.aborted) {
        return respondSuggest({ text: "", options: [] });
      }
      let pending = suggestInFlight.get(cacheId);
      if (!pending) {
        if (upgradeInFlight || suggestInFlight.size) {
          return endError(429, "busy", "The editor is handling another composer request.");
        }
        pending = { waiters: 0, controller: new AbortController(), result: null };
        const signal = pending.controller.signal;
        let t0;
        pending.result = (async () => {
          // Legacy clients race the server. The on-demand desktop already
          // waited for a cache-only answer and owns this miss exclusively.
          let current = localPayload;
          if (!once || lookupComplete !== true) {
            await delay(SERVER_SUGGESTION_HEAD_START_MS, undefined, { signal });
            const saved = await opportunities.lookup(scopedPayload).catch(() => undefined);
            if (saved && validSuggestion(saved, advisory, qualityContext)) return { saved };
            current = await opportunities.localPayload(scopedPayload);
          }
          if (!current || signal.aborted || upgradeInFlight) return {};
          t0 = Date.now();
          return {
            generated: await generateDetailed(
              {
                ...current,
                ...(payload.legacyComposerChars
                  ? { legacyComposerChars: payload.legacyComposerChars }
                  : {}),
              },
              "suggest",
              AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
              null,
              true,
            ),
          };
        })()
          .then(async ({ saved, generated }) => {
            if (saved) return { text: saved, options: [] };
            if (!generated || !(await opportunities.localPayload(scopedPayload))) {
              return { text: "", options: [] };
            }
            const {
              text,
              options = [],
              warmUsed,
              fallbackCold,
              backend = "none",
              fallbackReason,
              usage,
              regenerated,
              firstAttemptRule,
              directoryLensIds = [],
              scopeRejection,
              qualityRejection,
              modelNoChange,
            } = generated;
            if (backend === "none") {
              // Leave the composer empty and avoid repeated allowance probes.
              recordEvent({
                endpoint: "/suggest",
                method: "suggest",
                httpStatus: 200,
                outcome: "error",
                rule: "quota_exhausted",
                backend,
                fallbackReason,
                ms: Date.now() - t0,
              });
              deferSuggestion(cacheId);
              return { text: "", options: [] };
            }
            const validOptions = options.filter((item) =>
              validSuggestion(item.text, advisory, qualityContext),
            );
            const validText =
              text && validSuggestion(text, advisory, qualityContext)
                ? text
                : (validOptions[0]?.text ?? "");
            const entry = { text: validText, options: validText ? validOptions : [] };
            if (validText) {
              await writeSuggestCache(cacheId, entry);
              await opportunities?.remember(scopedPayload, entry).catch(() => {});
            } else {
              deferSuggestion(cacheId);
            }
            const extraQualityRule =
              !validText && text ? suggestionQualityFailure(text, qualityContext) : null;
            const finalQualityRule = qualityRejection || extraQualityRule;
            recordEvent({
              endpoint: "/suggest",
              method: "suggest",
              httpStatus: 200,
              outcome: validText
                ? "rewritten"
                : finalQualityRule
                  ? "quality_rejected"
                  : scopeRejection
                    ? "scope_rejected"
                    : "model_no_change",
              rule:
                finalQualityRule ||
                scopeRejection ||
                (!validText && !modelNoChange ? "invalidSuggestion" : null),
              ms: Date.now() - t0,
              warmUsed,
              fallbackCold,
              backend,
              fallbackReason,
              ...(usage && Object.keys(usage).length ? { usage } : {}),
              ...(regenerated ? { regenerated: true, firstAttemptRule } : {}),
              ...(directoryLensIds.length ? { directoryLensIds } : {}),
              ...(entry.options.some((o) => o.lensId)
                ? {
                    attributedLensIds: [
                      ...new Set(entry.options.map((o) => o.lensId).filter(Boolean)),
                    ],
                  }
                : {}),
              outputChars: validText.length,
              optionCount: entry.options.length,
            });
            return entry;
          })
          .catch((error) => {
            if (signal.aborted) return { text: "", options: [] };
            deferSuggestion(cacheId);
            recordEvent({
              endpoint: "/suggest",
              method: "suggest",
              outcome: "error",
              rule: error?.message === "Private input" ? "private_input" : "backend_error",
              ms: t0 ? Date.now() - t0 : 0,
            });
            return { text: "", options: [] };
          })
          .finally(() => suggestInFlight.delete(cacheId));
        suggestInFlight.set(cacheId, pending);
      }
      pending.waiters += 1;
      let onAbort;
      try {
        const entry = await Promise.race([
          pending.result,
          new Promise((_, reject) => {
            onAbort = () => reject(new Error("Aborted"));
            controller.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        return respondSuggest(entry);
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
        pending.waiters -= 1;
        if (!pending.waiters) pending.controller.abort();
      }
    }
    const t0 = Date.now();
    const {
      draft,
      history,
      time,
      repair = false,
      acceptedSuggestion = false,
      threadId,
      runKey,
    } = JSON.parse(body);
    const method = repair ? "repair" : "rewrite";
    const draftChars = typeof draft === "string" ? draft.length : -1;
    const historyCount = Array.isArray(history) ? history.length : -1;
    const historyChars = Array.isArray(history)
      ? history.reduce((n, m) => n + (typeof m?.text === "string" ? m.text.length : 0), 0)
      : -1;
    if (
      typeof repair !== "boolean" ||
      !Number.isSafeInteger(time) ||
      Math.abs(time - Date.now()) > 15000 ||
      typeof draft !== "string" ||
      draft.length > 48000 ||
      (threadId !== undefined && (typeof threadId !== "string" || threadId.length > 256)) ||
      (runKey !== undefined && (typeof runKey !== "string" || runKey.length > 1024)) ||
      !Array.isArray(history) ||
      history.length > 60 ||
      !history.every((m) => ["user", "assistant"].includes(m?.role) && typeof m.text === "string") ||
      historyChars > 3500
    ) {
      const invalidRule = Math.abs(time - Date.now()) > 15000 ? "clockSkew" : historyChars > 3500 ? "historyBudgetExceeded" : "schema";
      recordEvent({
        endpoint: "/upgrade",
        method,
        httpStatus: 400,
        outcome: "invalid_payload",
        rule: invalidRule,
        ms: Date.now() - t0,
        draftChars,
        historyCount,
        historyChars,
      });
      return endError(400, "invalid_payload", invalidRule);
    }
    // The visible preview and an empty click resolve the same current-run offer.
    if (!draft.trim()) {
      const local = await resolveLocalOffer(threadId, runKey, history);
      recordEvent({ endpoint, method, outcome: local.outcome, rule: local.reason,
        backend: local.backend, httpStatus: local.reason ? 422 : 200, ms: Date.now() - t0,
        draftChars, historyCount, historyChars, outputChars: local.text.length });
      if (local.reason) return endError(422, "brief_refused", local.reason);
      return end(200, local.text);
    }
    if (upgradeInFlight) {
      recordEvent({ endpoint: "/upgrade", method, httpStatus: 429, outcome: "busy", rule: null, ms: Date.now() - t0, draftChars, historyCount, historyChars });
      return endError(429, "busy", "Another prompt upgrade is still running.");
    }
    if (!editorConfigured()) {
      recordEvent({ endpoint: "/upgrade", method, httpStatus: 409, outcome: "unconfigured", rule: "textGenerationModelSelection", ms: Date.now() - t0, draftChars, historyCount, historyChars });
      return endError(409, "unconfigured", "No text-generation model is selected in T3 Settings.");
    }
    if (controller.signal.aborted) return;
    if (upgradeInFlight) return endError(429, "busy", "Another prompt upgrade is still running.");
    upgradeDone = Promise.withResolvers();
    upgradeInFlight += 1;
    owns = true;
    recordEvent({ endpoint: "editor", method, outcome: "started", draftChars, historyCount });
    let effectiveHistory = history;
    if (threadId) {
      const cache = await sharedOpportunities();
      if (cache?.enrichUpgradeHistory) {
        effectiveHistory = cache.enrichUpgradeHistory(threadId, draft, history);
      }
    }
    const input = { draft, history: effectiveHistory, acceptedSuggestion: acceptedSuggestion === true };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(openUpgrade(draft, input.acceptedSuggestion) ? 56_000 : 45_000)]);
    const { text, warmUsed, fallbackCold, backend, fallbackReason, directoryLensIds = [], scopeRejection, modelNoChange, usage } =
      await generateDetailed(input, method, signal, null, true);
    if (backend === "none") {
      recordEvent({
        endpoint: "/upgrade",
        method,
        httpStatus: 503,
        outcome: "error",
        rule: "quota_exhausted",
        ms: Date.now() - t0,
        warmUsed,
        fallbackCold,
        backend,
        fallbackReason,
        draftChars,
        historyCount,
        historyChars,
        outputChars: 0,
      });
      return endError(
        503,
        "quota_exhausted",
        "No configured editor is available with current capacity.",
      );
    }
    const extraReason = scopeRejection || (text !== "NO_CHANGE" ? withinScopeReason(draft, text, userWords(history), { reviewed: true }) : null);
    if (extraReason) {
      recordEvent({
        endpoint: "/upgrade",
        method,
        httpStatus: 200,
        outcome: "scope_rejected",
        rule: extraReason,
        ms: Date.now() - t0,
        warmUsed,
        fallbackCold,
        backend,
        draftChars,
        historyCount,
        historyChars,
        outputChars: 0,
      });
      return end(200, "NO_CHANGE");
    }
    recordEvent({
      endpoint: "/upgrade",
      method,
      httpStatus: 200,
      outcome: text === "NO_CHANGE" || modelNoChange ? "model_no_change" : "rewritten",
      rule: null,
      ms: Date.now() - t0,
      warmUsed,
      fallbackCold,
      backend,
      fallbackReason,
      ...(usage && Object.keys(usage).length ? { usage } : {}),
      ...(directoryLensIds.length ? { directoryLensIds } : {}),
      draftChars,
      historyCount,
      historyChars,
      outputChars: text === "NO_CHANGE" ? 0 : text.length,
    });
    end(200, text);
  } catch (err) {
    const errDetail = err?.message ? String(err.message).slice(0, 120) : "Upgrade backend failed.";
    recordEvent({
      endpoint: endpoint,
      method: endpoint === "/suggest" ? "suggest" : "upgrade",
      httpStatus: 503,
      outcome: controller.signal.aborted ? "aborted" : "error",
      rule: err?.message ? String(err.message).slice(0, 80) : "exception",
      ms: Date.now() - receivedAt,
    });
    endError(503, controller.signal.aborted ? "aborted" : "backend_error", errDetail);
  } finally {
    if (owns) {
      lastClick = Date.now();
      upgradeDone?.resolve();
      upgradeDone = undefined;
      upgradeInFlight = Math.max(0, upgradeInFlight - 1);
    }
  }
}

async function readRequest(stream) {
  let body = "";
  stream.setEncoding("utf8");
  for await (const part of stream) {
    body += part;
    if (Buffer.byteLength(body) > 128000) throw new Error("Request too large");
  }
  return body;
}

export async function editOnce() {
  once = true;
  const [endpoint, proof] = process.argv.slice(3);
  if (!["/upgrade", "/suggest", "/client-event"].includes(endpoint)) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGTERM", abort);
  try {
    const body = await readRequest(process.stdin);
    await edit(endpoint, body, proof ?? "", controller, (result) => {
      if (!controller.signal.aborted) process.stdout.write(JSON.stringify(result));
    });
  } finally {
    process.removeListener("SIGTERM", abort);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serveLegacyEditor();

function serveLegacyEditor() {
  const server = NodeHttp.createServer(async (req, res) => {
    const receivedAt = Date.now();
    const end = (status, text = "") => {
      res.writeHead(status);
      res.end(text);
    };
    if (
      req.headers.host !== host + ":" + port ||
      (req.url !== "/upgrade" &&
        req.url !== "/suggest" &&
        req.url !== "/client-event" &&
        req.url !== "/policy-digest") ||
      (req.headers.origin && req.headers.origin !== "t3code://app")
    ) {
      recordEvent({ endpoint: String(req.url || "").slice(0, 32), method: "guard", httpStatus: 403, outcome: "http_403", rule: "hostOrOrigin", ms: 0 });
      return end(403);
    }
    res.setHeader("Access-Control-Allow-Origin", "t3code://app");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    if (req.url === "/policy-digest" && req.method === "GET") {
      const doc = loadPolicyDigest();
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (!doc) return end(404, JSON.stringify({ error: "policy_digest_missing" }));
      return end(
        200,
        JSON.stringify({
          policyDigest: doc.policyDigest,
          shortDigest: doc.shortDigest || doc.policyDigest.slice(0, 12),
          host: doc.host,
          updatedAt: doc.updatedAt,
          totalOutcomes: doc.totalOutcomes,
          peerCounts: doc.peerCounts,
          activeMode: doc.activeMode,
          promotionArchitecture: doc.promotionArchitecture,
          promotedDirectiveIds: (doc.compiler?.promotedDirectives || []).map((d) => d.id),
          attributedCount: doc.attribution?.attributedCount ?? 0,
        }),
      );
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-T3-Edit");
      return end(204);
    }
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json" ||
      !(Number(req.headers["content-length"]) <= 128000)
    ) {
      recordEvent({ endpoint: req.url, method: "guard", httpStatus: 400, outcome: "http_400", rule: "methodOrHeaders", ms: 0 });
      return end(400);
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
      const body = await readRequest(req);
      if (/^[0-9a-f-]{36}$/.test(body)) {
        if (req.url === "/upgrade") lastClick = Date.now();
        return end(200, mac("server:" + body));
      }
      await edit(req.url, body, String(req.headers["x-t3-edit"] ?? ""), controller,
        ({ status, text, contentType }) => {
          if (res.destroyed || res.headersSent) return;
          res.setHeader("Content-Type", contentType);
          end(status, text);
        });
    } catch {
      if (!res.destroyed && !res.headersSent) end(413);
    }
  });
  server.requestTimeout = 10000;
  server.listen(port, host, () => {
    // Warm public methods, verified capabilities, and persistent OpenCode server.
    enableWarmOpenCode();
    try {
      compileAndPersistAll();
      void refreshCompilerAndSync().catch(() => {});
    } catch {
      /* Compiler startup refresh and peer sync are best-effort. */
    }
    const banditTimer = setInterval(() => {
      void refreshCompilerAndSync().catch(() => {
        try {
          refreshBanditState();
          refreshOptimizerPolicy();
        } catch {}
      });
    }, 10 * 60_000);
    banditTimer.unref?.();
    void import("./preload.mjs")
      .then((m) => {
        m.primeDiscovery();
        if (typeof m.observeLiveCompletions === "function") {
          liveObserver = m.observeLiveCompletions(
            NodePath.join(NodeOS.homedir(), ".t3/userdata"),
            (input) => {
              if (upgradeInFlight || briefJob || !editorConfigured() || !canGenerateDemandSuggestion()) {
                return Promise.resolve({ text: "", options: [] });
              }
              return developBrief(input, AbortSignal.timeout(45_000), false, { lowPriority: false });
            },
            (outcome) => {
              recordEvent({ endpoint: "preload", method: "observe", outcome, backend: "warm-opencode", ms: 0 });
            },
            qualifiesLocalOffer,
            () => !upgradeInFlight && !briefJob && editorConfigured() && canGenerateDemandSuggestion(),
          );
        }
      })
      .catch(() => {});
    followFrontend(NodeOS.homedir(), JSON.stringify({ port, key }));
    recordEvent({ endpoint: "editor", method: "startup", outcome: "ready" });
  });
  // A managed update sends TERM once. Finish the handshake, rewrite and
  // immediate repair before relinquishing the listener to launchd.
  function drainEditor() {
    if (upgradeInFlight || Date.now() - lastClick < 1500) {
      setTimeout(drainEditor, 150);
      return;
    }
    liveObserver?.stop?.();
    stopWarm();
    process.exit(0);
  }
  process.once("SIGTERM", drainEditor);
  process.once("SIGINT", () => {
    liveObserver?.stop?.();
    stopWarm();
    process.exit(0);
  });
}
