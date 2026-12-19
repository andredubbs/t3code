import { assignmentDepth } from "./client-guard.mjs";
import { directoryDigest, scheduleTelemetrySync } from "./directory.mjs";
import { followFrontend } from "./frontend.mjs";
import { suggestionQualityFailure, userWords, validSuggestion, withinScopeReason } from "./scope.mjs";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { learnFromFollowups, backendStatus, generateDetailed, keepWarm, prioritizeRecurringWork, previewRewrites, previewSeats, stopWarm } from "./generate.mjs";

// Privacy-safe structured event log (metadata and rejection rule names only—
// never draft text, history text, or rewrites) so silent failures are diagnosable.
const stateDir = NodePath.join(NodeOS.homedir(), ".local/state/t3-prompt-upgrade");
const eventsFile = NodePath.join(stateDir, "events.jsonl");
const statusFile = NodePath.join(stateDir, "status.json");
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
const MAX_UPGRADE_IN_FLIGHT = 3;
const suggestInFlight = new Map();
const previews = previewRewrites();
let completions;
let activeUntil = 0;
// Before the long-form UI, the renderer discarded an entire proposal over
// 1800 characters. Learn its capability from authenticated foreground calls.
let fullBriefClient = false;
function prepareUpgrade(input, current, visible) {
  previews.enqueue(input, current, visible);
  setImmediate(drainPreviews);
}

function drainPreviews() {
  try {
    if (upgradeInFlight || Date.now() >= activeUntil || !editorConfigured()) return;
    const seat = previewSeats({ forRewrite: true }).find(s => s.remainingPercent >= 20);
    const task = previews.next(seat);
    if (!task) return;
    const started = Date.now();
    void task.work.then(edit => {
      recordEvent({ endpoint: "preview", method: "rewrite", draftChars: task.draftChars,
        outcome: edit ? "prepared" : "skipped", ms: Date.now() - started });
      setImmediate(drainPreviews);
    });
  } catch {
    recordEvent({ endpoint: "preview", method: "rewrite", outcome: "deferred" });
  }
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

let lastClick = 0;
const server = NodeHttp.createServer(async (req, res) => {
  const receivedAt = Date.now();
  const end = (status, text = "") => {
    res.writeHead(status);
    res.end(text);
  };
  const endError = (status, code, detail = null) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    end(status, JSON.stringify({ code, ...(detail ? { detail } : {}) }));
  };
  if (
    req.headers.host !== host + ":" + port ||
    (req.url !== "/upgrade" && req.url !== "/suggest" && req.url !== "/client-event") ||
    (req.headers.origin && req.headers.origin !== "t3code://app")
  ) {
    recordEvent({ endpoint: String(req.url || "").slice(0, 32), method: "guard", httpStatus: 403, outcome: "http_403", rule: "hostOrOrigin", ms: 0 });
    return end(403);
  }
  res.setHeader("Access-Control-Allow-Origin", "t3code://app");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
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
  let owns = false;
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 128000) {
        recordEvent({ endpoint: req.url, method: "guard", httpStatus: 413, outcome: "http_413", rule: "bodyTooLarge", ms: 0 });
        return end(413);
      }
    }
    if (/^[0-9a-f-]{36}$/.test(body)) {
      if (req.url === "/upgrade") lastClick = Date.now();
      return end(200, mac("server:" + body));
    }
    const proof = String(req.headers["x-t3-edit"] ?? "");
    const prefix =
      req.url === "/suggest" ? "suggest:" : req.url === "/client-event" ? "event:" : "draft:";
    if (
      !/^[a-f0-9]{64}$/.test(proof) ||
      !NodeCrypto.timingSafeEqual(Buffer.from(proof), Buffer.from(mac(prefix + body)))
    ) {
      recordEvent({ endpoint: req.url, method: "guard", httpStatus: 403, outcome: "http_403", rule: "badHmac", ms: 0 });
      return end(403);
    }
    if (req.url === "/client-event") {
      const parsed = JSON.parse(body);
      if (parsed.outcome === "suggestion_visible") {
        if (typeof parsed.runKey !== "string" || parsed.runKey.length > 1024) return end(400);
        activeUntil = Date.now() + 15 * 60_000;
        // The run id stays local and out of event logs. Only previously
        // validated server content can supply a draft on this path.
        void completions?.remember({ runKey: parsed.runKey }, { text: "", options: [] })
          .catch(() => recordEvent({ endpoint: "preload", method: "visible", outcome: "deferred" }));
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
      if (outcome.startsWith("suggestion_")) {
        scheduleTelemetrySync(600);
      }
      return end(204);
    }
    if (req.url === "/suggest") {
      const {
        runKey,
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
        time,
      } = JSON.parse(body);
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
        runKey.length > 256 ||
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
      if (!editorConfigured()) {
        recordEvent({
          endpoint: "/suggest",
          method: "suggest",
          httpStatus: 409,
          outcome: "unconfigured",
          rule: "textGenerationModelSelection",
          ms: 0,
        });
        return endError(409, "unconfigured", "No text-generation model is selected in T3 Settings.");
      }
      if (!background) fullBriefClient = fullBrief === true;
      const payload = {
        ...((background ? fullBriefClient : fullBrief === true) ? {} : { legacyComposerChars: 1800 }),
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
        sentUserMessages: threadArc.filter((m) => m.role === "user").map((m) => m.text),
      };
      const cacheId = mac("cache:v8:" + assignmentDepth + ":" + directoryDigest() + ":" + runKey + ":" + JSON.stringify(payload));
      const respondSuggest = (entry) => {
        if (!background && !cacheOnly && entry.text && completions) {
          activeUntil = Date.now() + 15 * 60_000;
          setImmediate(() => void completions.remember(payload, entry).catch(() =>
            recordEvent({ endpoint: "preload", method: "remember", outcome: "deferred" })));
        }
        if (format === "set") {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          return end(200, JSON.stringify({ text: entry.text, options: entry.options }));
        }
        return end(200, entry.text);
      };
      const cached = await readSuggestCache(cacheId);
      if (cached !== null) {
        const validOptions = prioritizeRecurringWork(cached.options.filter((item) =>
          validSuggestion(item.text, advisory, qualityContext),
        ), qualityContext);
        const validText =
          cached.text && validSuggestion(cached.text, advisory, qualityContext)
            ? cached.text
            : validOptions[0]?.text ?? "";
        if (!validText && cached.text) {
          const rule = suggestionQualityFailure(cached.text, qualityContext) || "invalidSuggestion";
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
          const [best] = prioritizeRecurringWork([{ text: validText }, ...validOptions], qualityContext);
          return respondSuggest({ text: best.text, options: validOptions });
        }
      }
      if (!background && completions && !reconnectToTurn) {
        const text = await completions.lookup(payload).catch(() => undefined);
        if (text && validSuggestion(text, advisory, qualityContext)) {
          recordEvent({ endpoint: "preload", method: "lookup", outcome: "ready", ms: Date.now() - receivedAt });
          return respondSuggest({ text, options: [] });
        }
      }
      if (cacheOnly) return respondSuggest({ text: "", options: [] });
      let pending = suggestInFlight.get(cacheId);
      if (!pending) {
        if (suggestInFlight.size >= 4) {
          recordEvent({ endpoint: "/suggest", method: "suggest", httpStatus: 429, outcome: "busy", rule: null, ms: 0 });
          return endError(429, "busy", "Suggestion queue is busy.");
        }
        const t0 = Date.now();
        // Older settled work only uses spare subscription capacity. Keep
        // interactive generation and the latest completions ahead of it.
        const spare = backfill && background;
        const seat = spare ? previewSeats().find(s => s.remainingPercent >= 20) : null;
        if (spare && (!seat || upgradeInFlight || suggestInFlight.size > 1)) {
          return endError(429, "busy", "Background preparation deferred.");
        }
        pending = generateDetailed(payload, "suggest", undefined, seat)
          .then(
            async ({
              text,
              options = [],
              warmUsed,
              fallbackCold,
              backend = "claude",
              fallbackReason,
              regenerated = false,
              firstAttemptRule = null,
              directoryLensIds = [],
              scopeRejection,
              qualityRejection,
              modelNoChange,
            }) => {
              if (backend === "none") {
                // A temporary outage is not a model abstention. A successful empty response
                // would suppress future preloads for this run in older desktop clients.
                recordEvent({ endpoint: "/suggest", method: "suggest", httpStatus: 503,
                  outcome: "error", rule: "quota_exhausted", backend, fallbackReason, ms: Date.now() - t0 });
                return null;
              }
              const validOptions = options.filter((item) =>
                validSuggestion(item.text, advisory, qualityContext),
              );
              const validText =
                text && validSuggestion(text, advisory, qualityContext)
                  ? text
                  : validOptions[0]?.text ?? "";
              const entry = { text: validText, options: validText ? validOptions : [] };
              if (validText) await writeSuggestCache(cacheId, entry);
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
                ...(regenerated ? { regenerated: true, firstAttemptRule } : {}),
                ...(directoryLensIds.length ? { directoryLensIds } : {}),
                ...(entry.options.some((o) => o.lensId)
                  ? { attributedLensIds: [...new Set(entry.options.map((o) => o.lensId).filter(Boolean))] }
                  : {}),
                outputChars: validText.length,
                optionCount: entry.options.length,
              });
              if (directoryLensIds.length) {
                scheduleTelemetrySync(800);
              }
              return entry;
            },
          )
          .finally(() => suggestInFlight.delete(cacheId));
        suggestInFlight.set(cacheId, pending);
      }
      const entry = await Promise.race([
        pending,
        new Promise((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(new Error("Aborted")), {
            once: true,
          });
        }),
      ]);
      if (!entry) return endError(503, "quota_exhausted");
      return respondSuggest(entry);
    }
    const t0 = Date.now();
    const { draft, history, time, repair = false } = JSON.parse(body);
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
      !Array.isArray(history) ||
      history.length > 60 ||
      !history.every((m) => ["user", "assistant"].includes(m.role) && typeof m.text === "string") ||
      historyChars > 3500 ||
      (!draft.trim() && !history.length)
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
    if (upgradeInFlight >= MAX_UPGRADE_IN_FLIGHT) {
      recordEvent({ endpoint: "/upgrade", method, httpStatus: 429, outcome: "busy", rule: null, ms: Date.now() - t0, draftChars, historyCount, historyChars });
      return endError(429, "busy", `All ${MAX_UPGRADE_IN_FLIGHT} local upgrade slots are busy.`);
    }
    if (!editorConfigured()) {
      recordEvent({ endpoint: "/upgrade", method, httpStatus: 409, outcome: "unconfigured", rule: "textGenerationModelSelection", ms: Date.now() - t0, draftChars, historyCount, historyChars });
      return endError(409, "unconfigured", "No text-generation model is selected in T3 Settings.");
    }
    upgradeInFlight += 1;
    owns = true;
    recordEvent({ endpoint: "editor", method, outcome: "started", draftChars, historyCount });
    activeUntil = Date.now() + 15 * 60_000;
    const input = { draft, history };
    const prepared = repair ? null : await previews.take(input, controller.signal, previewSeats({ forRewrite: true }));
    const { text, warmUsed, fallbackCold, backend, fallbackReason, directoryLensIds = [], scopeRejection, modelNoChange } =
      prepared ?? await generateDetailed(input, method, controller.signal);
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
    const extraReason = scopeRejection || (text !== "NO_CHANGE" ? withinScopeReason(draft, text, userWords(history)) : null);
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
      ...(directoryLensIds.length ? { directoryLensIds } : {}),
      draftChars,
      historyCount,
      historyChars,
      prepared: !!prepared,
      outputChars: text === "NO_CHANGE" ? 0 : text.length,
    });
    end(200, text);
  } catch (err) {
    const errDetail = err?.message ? String(err.message).slice(0, 120) : "Upgrade backend failed.";
    recordEvent({
      endpoint: req.url,
      method: req.url === "/suggest" ? "suggest" : "upgrade",
      httpStatus: res.headersSent ? 0 : 503,
      outcome: controller.signal.aborted ? "aborted" : "error",
      rule: err?.message ? String(err.message).slice(0, 80) : "exception",
      ms: Date.now() - receivedAt,
    });
    if (!res.headersSent) {
      endError(503, controller.signal.aborted ? "aborted" : "backend_error", errDetail);
    }
  } finally {
    if (owns) {
      lastClick = Date.now();
      upgradeInFlight = Math.max(0, upgradeInFlight - 1);
      setImmediate(drainPreviews);
    }
  }
});
server.requestTimeout = 10000;
server.listen(port, host, () => {
  followFrontend(NodeOS.homedir(), JSON.stringify({ port, key }));
  // Completion uses the same authenticated, coalesced request as opening a
  // thread. A background miss must never disable the interactive editor.
  import("./preload.mjs").then(({ observeCompletions }) => {
    const note = outcome => recordEvent({ endpoint: "preload", method: "prepare", outcome });
    completions = observeCompletions(NodePath.join(NodeOS.homedir(), ".t3/userdata"), async (payload, cacheOnly = false, backfill = false) => {
      const body = JSON.stringify({ ...payload, background: true, backfill, cacheOnly, format: "set", time: Date.now() });
      const response = await fetch("http://" + host + ":" + port + "/suggest", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(245_000), body,
        headers: { "Content-Type": "application/json", Origin: "t3code://app", "X-T3-Edit": mac("suggest:" + body) },
      });
      if (!response.ok) throw new Error("Preload deferred");
      return response.json();
    }, note, prepareUpgrade, () => !upgradeInFlight && suggestInFlight.size < 2 &&
      previewSeats().some(s => s.remainingPercent >= 20), learnFromFollowups);
  }).catch(() => recordEvent({ endpoint: "preload", method: "prepare", outcome: "unavailable" }));
  // Keep the editor's model process started ahead of the next click.
  keepWarm();
  setInterval(keepWarm, 60_000).unref();
});
// A managed update sends TERM once. Finish the handshake, rewrite and
// immediate repair before relinquishing the listener to launchd.
function drainEditor() {
  if (upgradeInFlight || Date.now() - lastClick < 1500) {
    setTimeout(drainEditor, 150);
    return;
  }
  stopWarm();
  process.exit(0);
}
process.once("SIGTERM", drainEditor);
process.once("SIGINT", () => process.exit(0));
process.on("exit", stopWarm);
