// Closed-loop preloaded prompt evaluator and contextual Beta-Bernoulli bandit.
// Joins persisted composer-opportunities offers against actual next human sends
// (Desktop Tab and iPhone tap) in statev2.sqlite + latency telemetry in events.jsonl.
// Stores ONLY aggregate counts, rewards, and posteriors on disk — never draft text.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { needsDevelopedBrief } from "./client-guard.mjs";
import { isConvergenceContext, limitedBrief } from "./offer-quality.mjs";
import { openOutcomes, SCORE_VERSION, scoreSend } from "./outcome.mjs";

export const ADVISORY_RE = /\b(?:advice only|read[- ]only|recommend|should i|which option)\b/i;

export const BANDIT_STATE_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local/state/t3-prompt-upgrade/style-bandit.json",
);

export const OFFER_META_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local/state/t3-prompt-upgrade/offer-meta.json",
);

export function offerKeyDigest(threadId, runId, providerInstanceId) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([String(threadId || ""), String(runId || ""), providerInstanceId ?? null]))
    .digest("hex");
}

export function normalizeModelRoute(backend) {
  const s = String(backend || "").toLowerCase();
  if (s.includes("deepseek")) return "deepseek-v4.1-flash-fast";
  if (s.includes("hy4")) return "hy4-flash";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (!s) return "unknown";
  return s.replace(/^opencode:(?:opencode-go\/)?/, "");
}

// Persist privacy-safe generation metadata keyed ONLY by offerKeyDigest (zero text).
export function recordOfferMeta(digest, meta, metaPath = OFFER_META_FILE, maxEntries = 2500) {
  if (!digest || typeof digest !== "string" || !meta || typeof meta !== "object") return false;
  try {
    let store = { version: 1, entries: {} };
    if (NodeFS.existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(NodeFS.readFileSync(metaPath, "utf8"));
        if (parsed && typeof parsed.entries === "object") store = parsed;
      } catch {
        /* Start fresh if corrupted. */
      }
    }
    const cleanRubricIds = Array.isArray(meta.activeRubricIds)
      ? meta.activeRubricIds.filter((id) => typeof id === "string" && /^[a-z0-9_:-]{2,64}$/i.test(id)).slice(0, 8)
      : [];
    const cleanPolicyDigest =
      typeof meta.policyDigest === "string" && /^[a-f0-9]{12,64}$/i.test(meta.policyDigest)
        ? meta.policyDigest
        : null;
    store.entries[digest] = {
      at: new Date().toISOString(),
      angle: typeof meta.selectedAngle === "string" ? meta.selectedAngle : typeof meta.winnerAngle === "string" ? meta.winnerAngle : "unknown",
      candidateCount: Number.isFinite(meta.candidateCount) ? meta.candidateCount : 1,
      activeRubricIds: cleanRubricIds,
      modelRoute: normalizeModelRoute(meta.modelRoute || meta.backend),
      btScore: Number.isFinite(meta.btScore) ? Number(meta.btScore.toFixed(4)) : null,
      rubricScore: Number.isFinite(meta.rubricScore) ? Number(meta.rubricScore.toFixed(4)) : null,
      optimizerMode: typeof meta.optimizerMode === "string" ? meta.optimizerMode : "hybrid_selective",
      style: typeof meta.style === "string" ? meta.style : null,
      provider: classifyProviderFamily(meta.provider),
      policyDigest: cleanPolicyDigest,
    };
    const keys = Object.keys(store.entries);
    if (keys.length > maxEntries) {
      keys.sort((a, b) => String(store.entries[a]?.at || "").localeCompare(String(store.entries[b]?.at || "")));
      for (const k of keys.slice(0, keys.length - maxEntries)) delete store.entries[k];
    }
    NodeFS.mkdirSync(NodePath.dirname(metaPath), { recursive: true, mode: 0o700 });
    const tmp = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    NodeFS.renameSync(tmp, metaPath);
    return true;
  } catch {
    return false;
  }
}

export function loadOfferMetaMap(metaPath = OFFER_META_FILE) {
  try {
    if (!NodeFS.existsSync(metaPath)) return new Map();
    const parsed = JSON.parse(NodeFS.readFileSync(metaPath, "utf8"));
    return new Map(Object.entries(parsed?.entries || {}));
  } catch {
    return new Map();
  }
}

export function summarizeAttribution(records, { priorStrength = 6 } = {}) {
  const tally = () => ({ n: 0, won: 0, exact: 0, erSum: 0, rewardSum: 0 });
  const bump = (map, key, r) => {
    if (!key) return;
    const slot = map.get(key) || tally();
    slot.n += 1;
    if (r.won) slot.won += 1;
    if (r.exact) slot.exact += 1;
    slot.erSum += r.editRatio;
    slot.rewardSum += r.reward;
    map.set(key, slot);
  };
  const byAngle = new Map();
  const byModel = new Map();
  const byRubricId = new Map();
  const byProviderAngle = new Map();
  const byProviderModel = new Map();
  let attributedCount = 0;
  let globalWins = 0;
  let globalRewardSum = 0;
  for (const r of records) {
    const m = r.meta;
    if (!m) continue;
    attributedCount += 1;
    if (r.won) globalWins += 1;
    globalRewardSum += r.reward;
    const prov = r.provider || "other";
    if (m.angle && m.angle !== "unknown") {
      bump(byAngle, m.angle, r);
      bump(byProviderAngle, `${prov}|${m.angle}`, r);
    }
    const route = normalizeModelRoute(m.modelRoute);
    if (route && route !== "unknown") {
      bump(byModel, route, r);
      bump(byProviderModel, `${prov}|${route}`, r);
    }
    for (const rid of m.activeRubricIds || []) {
      bump(byRubricId, rid, r);
    }
  }
  const globalPriorWinRate = attributedCount ? globalWins / attributedCount : 0.65;
  const globalPriorReward = attributedCount ? globalRewardSum / attributedCount : 0.65;

  // Hierarchical empirical-Bayes partial pooling: shrinks low-traffic provider slices
  // (e.g., Claude, OpenCode) toward their parent global arm rate with strength m=6.
  const finish = (map, parentLookup = null) => {
    const out = {};
    for (const [k, s] of map) {
      const alpha = Number((1 + s.rewardSum).toFixed(4));
      const beta = Number((1 + (s.n - s.rewardSum)).toFixed(4));
      const parent = parentLookup ? parentLookup(k) : null;
      const pPriorAcc = parent?.shrunkWinRate ?? globalPriorWinRate;
      const pPriorRew = parent?.shrunkMeanReward ?? globalPriorReward;
      const shrunkWinRate = Number(
        ((s.won + priorStrength * pPriorAcc) / (s.n + priorStrength)).toFixed(4),
      );
      const shrunkMeanReward = Number(
        ((s.rewardSum + priorStrength * pPriorRew) / (s.n + priorStrength)).toFixed(4),
      );
      out[k] = {
        n: s.n,
        won: s.won,
        exact: s.exact,
        winRate: s.n ? Number((s.won / s.n).toFixed(4)) : null,
        exactRate: s.n ? Number((s.exact / s.n).toFixed(4)) : null,
        avgEditRatio: s.n ? Number((s.erSum / s.n).toFixed(4)) : null,
        alpha,
        beta,
        meanReward: Number((alpha / (alpha + beta)).toFixed(4)),
        shrunkWinRate,
        shrunkMeanReward,
      };
    }
    return out;
  };
  const finishedAngles = finish(byAngle);
  const finishedModels = finish(byModel);
  return {
    attributedCount,
    totalCount: records.length,
    partialPoolingPriorStrength: priorStrength,
    byAngle: finishedAngles,
    byModel: finishedModels,
    byRubricId: finish(byRubricId),
    byProviderAngle: finish(byProviderAngle, (k) => finishedAngles[k.split("|")[1]]),
    byProviderModel: finish(byProviderModel, (k) => finishedModels[k.split("|")[1]]),
  };
}

const EXPLICIT_RESEARCH_RE =
  /\b(?:research loop|superloop|external research|literature|papers?|studies|investigate .{1,40}\b(?:work|library|method|paper)|compare competing|borrow a mechanism)\b/i;

const SLASH_HOUSEKEEPING_RE =
  /^\/(?:compact|clear|reset|model|status|cost|help|context|resume|rewind|exit|quit|logout|login|mcp|memory|permissions|config|doctor|theme|vim|diff|bug)\b/i;

export function isSlashHousekeepingCommand(text) {
  const clean = String(text || "")
    .replace(/\s*\$prompt-upgrade\b/gi, "")
    .trim();
  return SLASH_HOUSEKEEPING_RE.test(clean);
}

export function classifyProviderFamily(providerInstanceId) {
  const p = String(providerInstanceId || "").toLowerCase();
  if (p.includes("antigravity") || p.includes("gemini")) return "gemini";
  if (p.includes("claude")) return "claude";
  if (p.includes("codex")) return "codex";
  if (p.includes("opencode")) return "opencode";
  if (p.includes("muse")) return "muse";
  return p || "other";
}

export function classifyBriefStyle(text) {
  const s = String(text || "").trim();
  if (!s) return "concise_convergence";
  const paras = s.split(/\n\s*\n/).filter((p) => p.trim()).length;
  const hasResearch = /\b(?:research loop|superloop|primary sources|literature|papers|published)\b/i.test(s);
  return paras >= 4 || (paras >= 3 && hasResearch) || s.length >= 1100
    ? "developed_brief"
    : "concise_convergence";
}

export function classifyTurnClass(input) {
  if (!input) return "open_strategic";
  if (input.advisory || input.turnKind === "question_advice") return "advisory";
  if (isConvergenceContext(input)) return "repair_convergence";
  return "open_strategic";
}

function lexicalTokens(text) {
  return new Set(String(text || "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
}

export function computeEditRatio(offered, sent) {
  const offerClean = String(offered || "").trim();
  const sentClean = String(sent || "")
    .replace(/\s*\$prompt-upgrade\b/gi, "")
    .trim();
  if (!offerClean || !sentClean) return 1;
  if (sentClean === offerClean || (offerClean.length >= 80 && sentClean.startsWith(offerClean.slice(0, 120)))) {
    return 0;
  }
  const ta = lexicalTokens(offerClean);
  const tb = lexicalTokens(sentClean);
  if (!ta.size || !tb.size) return 1;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared += 1;
  const union = ta.size + tb.size - shared;
  const jaccardEr = 1 - shared / union;
  // If the user pressed Tab and then expanded the brief (e.g., Tab + $prompt-upgrade),
  // nearly all offered tokens survive inside the longer sent prompt (high containment).
  const minSize = Math.min(ta.size, tb.size);
  const overlap = minSize ? shared / minSize : 0;
  if (tb.size > ta.size * 1.15 && ta.size >= 15 && overlap >= 0.72) {
    return Number(Math.min(jaccardEr, 1 - overlap).toFixed(3));
  }
  return Number(jaccardEr.toFixed(3));
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeLatencyEvents(eventsFile, windowLines = 500) {
  const empty = {
    totalEvents: 0,
    suggestMs: { count: 0, p50: 0, p90: 0, max: 0 },
    suggestCachedMs: { count: 0, p50: 0, p90: 0 },
    suggestModelMs: { count: 0, p50: 0, p90: 0 },
    upgradeTypedMs: { count: 0, p50: 0, p90: 0 },
    upgradeEmptyMs: { count: 0, p50: 0, p90: 0 },
    http503Count: 0,
    timeouts: 0,
    refusalsByRule: {},
    clientAccepted: 0,
    clientFollowupClean: 0,
    clientFollowupCorrected: 0,
  };
  if (!eventsFile || !NodeFS.existsSync(eventsFile)) return empty;
  let lines;
  try {
    lines = NodeFS.readFileSync(eventsFile, "utf8").trim().split("\n").slice(-windowLines);
  } catch {
    return empty;
  }
  const suggestAll = [];
  const suggestCached = [];
  const suggestModel = [];
  const upgradeTyped = [];
  const upgradeEmpty = [];
  const refusalsByRule = {};
  let http503Count = 0;
  let timeouts = 0;
  let clientAccepted = 0;
  let clientFollowupClean = 0;
  let clientFollowupCorrected = 0;

  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.httpStatus >= 500) http503Count += 1;
    if (e.rule === "timeout" || e.rule === "Aborted") timeouts += 1;
    if (e.outcome === "refused" && e.rule) {
      refusalsByRule[e.rule] = (refusalsByRule[e.rule] || 0) + 1;
    }
    if (e.endpoint === "/suggest" && typeof e.ms === "number" && e.ms >= 0) {
      suggestAll.push(e.ms);
      if (e.outcome === "stored_offer") {
        suggestCached.push(e.ms);
      } else if (e.outcome === "model_brief") {
        suggestModel.push(e.ms);
      }
    }
    if (e.endpoint === "/upgrade" && typeof e.ms === "number" && e.ms >= 0) {
      if (e.draftChars === 0) upgradeEmpty.push(e.ms);
      else if (e.draftChars > 0 && e.outcome === "rewritten") upgradeTyped.push(e.ms);
    }
    if (e.endpoint === "/client-event") {
      if (e.outcome === "suggestion_accepted") clientAccepted += 1;
      else if (e.outcome === "suggestion_followup_clean") clientFollowupClean += 1;
      else if (e.outcome === "suggestion_followup_corrected") clientFollowupCorrected += 1;
    }
  }
  return {
    totalEvents: lines.length,
    suggestMs: {
      count: suggestAll.length,
      p50: percentile(suggestAll, 50),
      p90: percentile(suggestAll, 90),
      max: suggestAll.length ? Math.max(...suggestAll) : 0,
    },
    suggestCachedMs: {
      count: suggestCached.length,
      p50: percentile(suggestCached, 50),
      p90: percentile(suggestCached, 90),
    },
    suggestModelMs: {
      count: suggestModel.length,
      p50: percentile(suggestModel, 50),
      p90: percentile(suggestModel, 90),
    },
    upgradeTypedMs: {
      count: upgradeTyped.length,
      p50: percentile(upgradeTyped, 50),
      p90: percentile(upgradeTyped, 90),
    },
    upgradeEmptyMs: {
      count: upgradeEmpty.length,
      p50: percentile(upgradeEmpty, 50),
      p90: percentile(upgradeEmpty, 90),
    },
    http503Count,
    timeouts,
    refusalsByRule,
    clientAccepted,
    clientFollowupClean,
    clientFollowupCorrected,
  };
}

// Extract privacy-safe offered-vs-sent ground truth from statev2.sqlite + composer-opportunities/.
export function collectSendOutcomes(userdataRoot, { host = "local" } = {}) {
  const dbPath = NodePath.join(userdataRoot, "statev2.sqlite");
  const oppDir = NodePath.join(userdataRoot, "composer-opportunities");
  if (!NodeFS.existsSync(dbPath) || !NodeFS.existsSync(oppDir)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const threads = db
      .prepare(
        `SELECT thread_id, json_extract(payload_json,'$.settledAt') AS settled_at
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL`,
      )
      .all();
    const runStmt = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_runs
       WHERE thread_id=? ORDER BY ordinal ASC`,
    );
    const msgStmt = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_messages
       WHERE thread_id=? AND role='user' ORDER BY created_at ASC`,
    );
    const delivered = openOutcomes(db);
    const records = [];
    for (const row of threads) {
      const oppFile = NodePath.join(
        oppDir,
        NodeCrypto.createHash("sha256").update(row.thread_id).digest("hex"),
      );
      if (!NodeFS.existsSync(oppFile)) continue;
      let opp;
      try {
        opp = JSON.parse(NodeFS.readFileSync(oppFile, "utf8"));
      } catch {
        continue;
      }
      const hist = Array.isArray(opp.history)
        ? opp.history
        : opp.text
          ? [{ key: opp.key, text: opp.text }]
          : [];
      if (!hist.length) continue;
      const runs = runStmt.all(row.thread_id).map((r) => JSON.parse(r.payload_json));
      const runByDigest = new Map();
      for (const r of runs) {
        const digest = NodeCrypto.createHash("sha256")
          .update(JSON.stringify([row.thread_id, r.id, r.providerInstanceId]))
          .digest("hex");
        runByDigest.set(digest, r);
      }
      const userMsgs = msgStmt
        .all(row.thread_id)
        .map((m) => JSON.parse(m.payload_json))
        .filter(
          (m) =>
            m.createdBy === "user" &&
            ["web", "mobile"].includes(m.creationSource) &&
            !m.notification &&
            !m.scheduledTaskId &&
            !m.senderThreadId &&
            !m.workflowScript,
        );
      const msgById = new Map(userMsgs.map((m) => [m.id, m]));
      const isOffer = (text) => hist.some((o) => o.text && computeEditRatio(o.text, text) <= 0.55);
      for (const item of hist) {
        const run = runByDigest.get(item.key);
        if (!run || typeof item.text !== "string" || !item.text.trim()) continue;
        const askMsg = run.userMessageId ? msgById.get(run.userMessageId) : null;
        const nextRun = runs.find((r) => r.ordinal > run.ordinal && r.userMessageId);
        if (!nextRun) continue;
        const nextMsg = msgById.get(nextRun.userMessageId);
        if (!nextMsg?.text) continue;
        // Skip slash housekeeping commands (/compact, /clear, /model, etc.) so
        // context compaction never registers as a false "ignored prompt" failure.
        if (isSlashHousekeepingCommand(nextMsg.text)) continue;

        const er = computeEditRatio(item.text, nextMsg.text);
        const exact = er === 0;
        const outcome = scoreSend({
          editRatio: er, nextRun, humanMessages: userMsgs, runs, settledAt: row.settled_at, delivered,
          advisory: ADVISORY_RE.test(nextMsg.text), isOffer,
        });
        if (!outcome) continue;
        const style = classifyBriefStyle(item.text);
        const provider = classifyProviderFamily(run.providerInstanceId);
        const surface = nextMsg.creationSource === "mobile" ? "mobile" : "web";
        const askSurface = askMsg?.creationSource === "mobile" ? "mobile" : "web";
        const turnClass = askMsg?.text
          ? classifyTurnClass({
              goal: askMsg.text,
              advisory: ADVISORY_RE.test(askMsg.text),
              turnKind: run.status === "failed" ? "failed_run" : "post_success",
            })
          : "open_strategic";

        records.push({
          host,
          at: nextMsg.createdAt || run.completedAt || "",
          provider,
          surface,
          askSurface,
          turnClass,
          style,
          chars: item.text.trim().length,
          paras: item.text.trim().split(/\n\s*\n/).filter((p) => p.trim()).length,
          editRatio: er,
          exact,
          ...outcome,
        });
      }
    }
    records.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return records;
  } finally {
    db.close();
  }
}

function emptyArm() {
  return { alpha: 1, beta: 1, n: 0, won: 0, exact: 0, rewardSum: 0, erSum: 0 };
}

function updateArm(arm, rec) {
  arm.n += 1;
  if (rec.won) arm.won += 1;
  if (rec.exact) arm.exact += 1;
  arm.rewardSum = Number((arm.rewardSum + rec.reward).toFixed(4));
  arm.erSum = Number((arm.erSum + rec.editRatio).toFixed(4));
  // Fractional Beta update: 1 for a delivered result nobody had to correct.
  arm.alpha = Number((arm.alpha + rec.reward).toFixed(4));
  arm.beta = Number((arm.beta + (1 - rec.reward)).toFixed(4));
}

function finalizeBucket(bucket) {
  const out = {};
  for (const style of ["concise_convergence", "developed_brief"]) {
    const a = bucket[style] || emptyArm();
    out[style] = {
      ...a,
      meanReward: Number((a.alpha / (a.alpha + a.beta)).toFixed(4)),
      winRate: a.n ? Number((a.won / a.n).toFixed(4)) : null,
      exactRate: a.n ? Number((a.exact / a.n).toFixed(4)) : null,
      avgEditRatio: a.n ? Number((a.erSum / a.n).toFixed(4)) : null,
    };
  }
  return out;
}

export function fitContextualBandit(records) {
  const buckets = new Map();
  const ensure = (key) => {
    let b = buckets.get(key);
    if (!b) {
      b = { concise_convergence: emptyArm(), developed_brief: emptyArm() };
      buckets.set(key, b);
    }
    return b;
  };
  for (const rec of records) {
    const surface = rec.askSurface || rec.surface || "web";
    const keys = [
      "global",
      `surface:${surface}`,
      `tc:${rec.turnClass}`,
      `tc:${rec.turnClass}|surface:${surface}`,
      `tc:${rec.turnClass}|provider:${rec.provider}`,
      `tc:${rec.turnClass}|surface:${surface}|provider:${rec.provider}`,
    ];
    for (const k of keys) {
      updateArm(ensure(k)[rec.style], rec);
    }
  }
  const serialized = {};
  for (const [k, b] of buckets) serialized[k] = finalizeBucket(b);
  return {
    version: 1,
    scoreVersion: SCORE_VERSION,
    updatedAt: new Date().toISOString(),
    totalOutcomes: records.length,
    buckets: serialized,
  };
}

export function selectStaticStyle(context) {
  if (!context) return "developed_brief";
  if (limitedBrief(context)) return "concise_convergence";
  if (context.advisory || context.turnKind === "question_advice") return "concise_convergence";
  return isConvergenceContext(context) ? "concise_convergence" : "developed_brief";
}

// Hierarchical empirical-Bayes contextual Beta-Bernoulli selector.
// Hard guardrails always win: explicit research asks -> developed_brief;
// explicit brevity/advisory/failed_run -> concise_convergence.
// For open/ambiguous turns, uses real send-outcome posteriors by (turnClass, surface, provider)
// with hierarchical shrinkage to parent buckets when sample size is small.
export function selectBanditStyle(context, banditState, { explore = false, minBucketN = 6 } = {}) {
  const staticChoice = selectStaticStyle(context);
  const text = [context?.draft, context?.goal, context?.originalGoal]
    .filter(Boolean)
    .join(" ");
  if (EXPLICIT_RESEARCH_RE.test(text) || needsDevelopedBrief(context)) {
    return { style: "developed_brief", bucket: "hard:needs_developed_brief", source: "guard", n: 0, meanReward: null };
  }
  if (limitedBrief(context || {}) || context?.advisory || context?.turnKind === "question_advice") {
    return { style: "concise_convergence", bucket: "hard:bounded_or_advisory", source: "guard", n: 0, meanReward: null };
  }
  if (context?.turnKind === "failed_run") {
    return { style: "concise_convergence", bucket: "hard:failed_run", source: "guard", n: 0, meanReward: null };
  }
  if (!banditState?.buckets || !banditState.totalOutcomes) {
    return { style: staticChoice, bucket: "fallback:no_state", source: "static_fallback", n: 0, meanReward: null };
  }
  const turnClass = classifyTurnClass(context);
  const surface = context?.surface === "mobile" ? "mobile" : "web";
  const provider = classifyProviderFamily(context?.provider);

  const hierarchy = [
    `tc:${turnClass}|surface:${surface}|provider:${provider}`,
    `tc:${turnClass}|surface:${surface}`,
    `tc:${turnClass}|provider:${provider}`,
    `surface:${surface}`,
    `tc:${turnClass}`,
    "global",
  ];
  let chosenKey = "global";
  let chosenBucket = banditState.buckets.global;
  for (const key of hierarchy) {
    const candidate = banditState.buckets[key];
    if (!candidate) continue;
    const minArmN = Math.min(candidate.concise_convergence.n, candidate.developed_brief.n);
    const totalN = candidate.concise_convergence.n + candidate.developed_brief.n;
    if (minArmN >= minBucketN || (key.includes("surface:mobile") && minArmN >= 4 && totalN >= 10)) {
      chosenKey = key;
      chosenBucket = candidate;
      break;
    }
  }
  if (!chosenBucket) {
    return { style: staticChoice, bucket: "fallback:empty", source: "static_fallback", n: 0, meanReward: null };
  }
  const cArm = chosenBucket.concise_convergence;
  const dArm = chosenBucket.developed_brief;
  const totalN = cArm.n + dArm.n;

  // Posterior mean + optional conservative UCB bonus for exploration.
  const scoreOf = (arm) => {
    const mean = arm.alpha / (arm.alpha + arm.beta);
    if (!explore) return mean;
    const bonus = 0.25 * Math.sqrt(Math.log(Math.max(2, totalN + 1)) / Math.max(1, arm.n + 1));
    return mean + bonus;
  };
  const cScore = scoreOf(cArm);
  const dScore = scoreOf(dArm);
  const style = dScore >= cScore ? "developed_brief" : "concise_convergence";
  return {
    style,
    bucket: chosenKey,
    source: "bandit",
    n: totalN,
    meanReward: Number((style === "developed_brief" ? dArm.meanReward : cArm.meanReward).toFixed(4)),
    competitorReward: Number((style === "developed_brief" ? cArm.meanReward : dArm.meanReward).toFixed(4)),
  };
}

// Chronological held-out offline evaluation (Li et al. matched-arm + stratified expected reward)
// comparing tightened static rules vs the contextual Beta-Bernoulli bandit on unseen turns.
export function evaluatePoliciesOffline(records, { trainFraction = 0.7 } = {}) {
  const ordered = [...records].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const split = Math.max(1, Math.floor(ordered.length * trainFraction));
  const train = ordered.slice(0, split);
  const test = ordered.slice(split);
  const model = fitContextualBandit(train);

  // Empirical outcome oracle estimated on the test set per (turnClass, surface, style) for
  // doubly-robust stratified expected reward alongside exact matched-arm evaluation.
  const testOracle = fitContextualBandit(test);

  const scorePolicy = (name, chooseFn) => {
    let matchedN = 0;
    let matchedWins = 0;
    let matchedExact = 0;
    let matchedRewardSum = 0;
    let matchedErSum = 0;
    let expectedRewardSum = 0;
    let expectedWinSum = 0;
    const pickedCounts = { concise_convergence: 0, developed_brief: 0 };

    for (const rec of test) {
      const ctx = {
        goal: rec.turnClass === "repair_convergence" ? "fix broken timeout" : "improve workflow",
        advisory: rec.turnClass === "advisory",
        turnKind: rec.turnClass === "advisory" ? "question_advice" : "post_success",
        surface: rec.askSurface || rec.surface,
        provider: rec.provider,
      };
      const picked = chooseFn(ctx, rec);
      pickedCounts[picked] = (pickedCounts[picked] || 0) + 1;
      if (picked === rec.style) {
        matchedN += 1;
        if (rec.won) matchedWins += 1;
        if (rec.exact) matchedExact += 1;
        matchedRewardSum += rec.reward;
        matchedErSum += rec.editRatio;
      }
      const surface = rec.askSurface || rec.surface || "web";
      const oBucket =
        testOracle.buckets[`tc:${rec.turnClass}|surface:${surface}`] ||
        testOracle.buckets[`surface:${surface}`] ||
        testOracle.buckets.global;
      const oArm = oBucket?.[picked];
      expectedRewardSum += oArm ? oArm.meanReward : 0.5;
      expectedWinSum += oArm?.winRate ?? (oArm ? oArm.meanReward : 0.5);
    }

    return {
      policy: name,
      testSize: test.length,
      matchedN,
      matchedWinRate: matchedN ? Number((matchedWins / matchedN).toFixed(4)) : null,
      matchedExactRate: matchedN ? Number((matchedExact / matchedN).toFixed(4)) : null,
      matchedAvgReward: matchedN ? Number((matchedRewardSum / matchedN).toFixed(4)) : null,
      matchedAvgEditRatio: matchedN ? Number((matchedErSum / matchedN).toFixed(4)) : null,
      stratifiedExpectedWinRate: test.length ? Number((expectedWinSum / test.length).toFixed(4)) : null,
      stratifiedExpectedReward: test.length ? Number((expectedRewardSum / test.length).toFixed(4)) : null,
      pickedCounts,
    };
  };

  return {
    trainSize: train.length,
    testSize: test.length,
    staticPolicy: scorePolicy("static_tightened", (ctx) => selectStaticStyle(ctx)),
    banditPolicy: scorePolicy("contextual_bandit", (ctx) => selectBanditStyle(ctx, model, { explore: false }).style),
    trainedModel: model,
  };
}

let cachedState = { at: 0, path: "", state: null };

export function loadBanditState(statePath = BANDIT_STATE_FILE, maxAgeMs = 60_000) {
  const now = Date.now();
  if (cachedState.state && cachedState.path === statePath && now - cachedState.at < maxAgeMs) {
    return cachedState.state;
  }
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
    if (parsed?.buckets && parsed.scoreVersion === SCORE_VERSION) {
      cachedState = { at: now, path: statePath, state: parsed };
      return parsed;
    }
  } catch {
    /* First run or missing state file. */
  }
  return null;
}

export function refreshBanditState(
  userdataRoot = NodePath.join(NodeOS.homedir(), ".t3/userdata"),
  eventsFile = NodePath.join(NodeOS.homedir(), ".local/state/t3-prompt-upgrade/events.jsonl"),
  statePath = BANDIT_STATE_FILE,
  extraRecords = [],
) {
  const localRecords = collectSendOutcomes(userdataRoot, { host: NodeOS.hostname() });
  const allRecords = [...localRecords, ...extraRecords];
  const state = fitContextualBandit(allRecords);
  state.latency = summarizeLatencyEvents(eventsFile);
  state.offlineComparison = evaluatePoliciesOffline(allRecords);
  try {
    NodeFS.mkdirSync(NodePath.dirname(statePath), { recursive: true, mode: 0o700 });
    const tmp = statePath + "." + process.pid + ".tmp";
    NodeFS.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmp, statePath);
    cachedState = { at: Date.now(), path: statePath, state };
  } catch {
    /* Non-fatal: never block interactive composer requests on state write. */
  }
  return { state, records: allRecords };
}
