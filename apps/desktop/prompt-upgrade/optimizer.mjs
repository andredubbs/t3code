// Closed-loop prompt optimization comparing:
//   Approach A: Reflective Failure-Trace Rubric Optimizer (GEPA / TextReg-inspired)
//               Zero runtime latency (+0ms); mines real offer-vs-send failure patterns,
//               enforces cross-provider Pareto non-regression across Claude/Codex/Gemini,
//               and compiles a compact budgeted directive block (<=4 rules).
//   Approach B: Pairwise Preference Reranker (Best-of-2 + L2-Regularized Bradley-Terry
//               or optional warm LLM pairwise judge) scoring two candidate briefs drawn
//               from distinct strategic angles.
// Privacy invariant: raw conversation text is inspected ONLY in memory during offline
// fitting and NEVER written to disk — persisted policy contains ONLY aggregate counts,
// regularized weights, and generic directive strings.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  classifyBriefStyle,
  classifyProviderFamily,
  classifyTurnClass,
  computeEditRatio,
  isSlashHousekeepingCommand,
  loadOfferMetaMap,
  summarizeAttribution,
  ADVISORY_RE,
} from "./evaluator.mjs";
import { openOutcomes, SCORE_VERSION, scoreSend } from "./outcome.mjs";

export const OPTIMIZER_POLICY_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local/state/t3-prompt-upgrade/optimizer-policy.json",
);
export const POLICY_DIGEST_FILE = NodePath.join(
  NodeOS.homedir(),
  ".t3/userdata/composer-opportunities/policy-digest.json",
);

const ASST_UNFINISHED_RE =
  /\b(?:didn['’]?t (?:change|run|install|land|fix|schedule|establish|update)|haven['’]?t (?:changed|scheduled|installed|run|fixed)|waiting (?:for|on)|left alone|still open|won['’]?t stop|not (?:yet )?fixed|nothing is scheduled|none of the findings|blocked on|pending|deferred|remaining)\b/i;
const ASST_PLAN_RE =
  /\b(?:plan|phase\s+[123]|option\s+[12ab]|recommended|next steps|checklist|implementation plan|proposal|step\s+1)\b/i;
const ASST_QUESTION_RE =
  /\?\s*$|\b(?:should i|would you like|want me to|which option|tell me once|confirm if|shall i|ready to)\b/i;
const ASST_REVIEW_RE =
  /\b(?:review|audit|findings|blocking|blocker|verdict|approved|lgtm|pr\s*#?\d+|nit|checks?\s+(?:pass|green|fail))\b/i;

const OFFER_QUESTION_RE = /^\s*(?:what|how|why|which|should|would|could|can|is there|are there|do you)\b/i;
const OFFER_IMPERATIVE_OUTCOME_RE =
  /\b(?:i want|get me|make |build |turn |close |fix |give |finish |wire |run |move |ship |verify |ensure |stop |enforce |cut |eliminate |replace |compare |audit |take )\b/i;
const OFFER_CONCRETE_ANCHOR_RE =
  /(?:#\d+|\bPR\s*#?\d+|\b\d+(?:\.\d+)?%|\b\d+\s*(?:ms|s|sec|min|hours?|days?|threads?|files?|runs?|items?|tests?|chars?|bytes?|turns?|batches?|cases?|models?|endpoints?|agents?)\b|\$\d+)/i;
const OFFER_RESEARCH_LOOP_RE =
  /\b(?:research loop|external research|superloop|competing approach|practitioners|primary sources|literature|outside evidence)\b/i;
const OFFER_MULTI_COMPARE_RE =
  /\b(?:compare both|two competing|side-by-side|hill-climb|unseen second cycle|overturn|falsification)\b/i;
const OFFER_EXECUTION_CLOSE_RE =
  /\b(?:finish|close|unblock|resolve|fix|ensure|stop|enforce|run|install|verify|land|apply|wire|complete|answer|decide|settle|clear)\b/i;
const OFFER_MANUAL_HANDOFF_RE =
  /\b(?:i(?:'ll| will) (?:finish|complete|click|sign[- ]?in|unlock|press|approve|confirm|do|handle|run) .{0,45}\b(?:myself|manually|through settings|on (?:the )?(?:air|pro|phone))|once i (?:confirm|click|press|unlock|finish|sign[- ]?in))\b/i;
const OFFER_RHETORICAL_META_Q_RE =
  /^\s*(?:what would (?:a|an|it take|measuring|the most reliable)|where exactly did we|why are we talking about|how confident should i|can you reconstruct what actually)\b/i;
const ASST_ENGINEERING_RE =
  /\b(?:commit|branch|pr\s*#?\d+|repo|build|test|deploy|daemon|sqlite|typescript|python|script|endpoint|server|rpc|json|cli|launchd|docker|git)\b/i;
const SEND_FRUSTRATED_STOP_RE =
  /\b(?:waiting on|why did you stop|taking so long|wtf|fucking|misunderstood|focus on|still failing|still broken|stop skipping)\b/i;

export function extractContextFeatures(input) {
  const provider = classifyProviderFamily(input?.provider);
  const surface = input?.surface === "mobile" ? "mobile" : "web";
  const turnClass = classifyTurnClass(input);
  const asst = String(input?.result || "").trim();
  const tail = asst.slice(-700);
  return {
    provider,
    surface,
    turnClass,
    advisory: Boolean(input?.advisory || input?.turnKind === "question_advice"),
    asstUnfinishedOrHold: ASST_UNFINISHED_RE.test(asst),
    asstHasPlan: ASST_PLAN_RE.test(asst),
    asstEndsQuestion: ASST_QUESTION_RE.test(tail),
    asstHasReview: ASST_REVIEW_RE.test(asst),
    asstLong: asst.length > 3500,
    asstPersonalOrPracticalQA: !ASST_ENGINEERING_RE.test(asst) && !ASST_ENGINEERING_RE.test(String(input?.goal || "")),
  };
}

export function extractCandidateFeatures(text, context = {}) {
  const s = String(text || "").trim();
  const paras = s ? s.split(/\n\s*\n/).filter((p) => p.trim()).length : 0;
  const style = classifyBriefStyle(s);
  const first160 = s.slice(0, 160);
  const offerIsQuestion = !context.advisory && OFFER_QUESTION_RE.test(s) && s.includes("?");
  const offerFirstPersonOut = OFFER_IMPERATIVE_OUTCOME_RE.test(first160);
  const offerConcreteAnchor = OFFER_CONCRETE_ANCHOR_RE.test(s);
  const offerHasResearchLoop = OFFER_RESEARCH_LOOP_RE.test(s);
  const offerHasMultiCompare = OFFER_MULTI_COMPARE_RE.test(s);
  const offerOverlong = s.length > 2200 || paras >= 5;
  const offerTooShort = s.length < 700;
  const offerSweetSpot = s.length >= 1100 && s.length <= 2150 && paras >= 3 && paras <= 4;
  const offerAddressesOpenStep =
    OFFER_EXECUTION_CLOSE_RE.test(first160) && !offerIsQuestion && !offerOverlong;
  const offerManualHandoff = OFFER_MANUAL_HANDOFF_RE.test(s);
  const offerRhetoricalMetaQ = OFFER_RHETORICAL_META_Q_RE.test(s) && s.includes("?");
  const developedCleanSweet = style === "developed_brief" && !offerIsQuestion && !offerOverlong && !offerManualHandoff;
  const rlCleanAction = offerHasResearchLoop && !offerIsQuestion && !offerManualHandoff;
  return {
    chars: s.length,
    paras,
    style,
    developed: style === "developed_brief",
    offerIsQuestion,
    offerRhetoricalMetaQ,
    offerFirstPersonOut,
    offerConcreteAnchor,
    offerHasResearchLoop,
    offerHasMultiCompare,
    offerOverlong,
    offerTooShort,
    offerSweetSpot,
    offerAddressesOpenStep,
    offerManualHandoff,
    developedCleanSweet,
    rlCleanAction,
  };
}

export function classifyFailureTrace(ctx, cand, sentText = "") {
  if (cand.offerManualHandoff) return "manual_human_handoff";
  if (cand.offerRhetoricalMetaQ) return "rhetorical_meta_question";
  if (cand.offerIsQuestion && !ctx.advisory) return "question_opener_on_action";
  if (ctx.asstUnfinishedOrHold && (cand.offerOverlong || !cand.offerAddressesOpenStep)) {
    return "premature_stop_over_abstract";
  }
  if ((ctx.asstHasPlan || ctx.asstEndsQuestion) && !cand.offerAddressesOpenStep) {
    return "plan_question_ignored";
  }
  if (cand.offerTooShort) return "underdeveloped_short";
  if (cand.offerOverlong) return "overlong_bloat";
  if (!cand.offerConcreteAnchor) return "missing_concrete_anchor";
  if (SEND_FRUSTRATED_STOP_RE.test(sentText)) return "frustrated_redirect";
  return "topic_or_priority_mismatch";
}

// Extract detailed, privacy-safe feature records (zero raw text retained in output).
export function collectDetailedSendOutcomes(userdataRoot, { host = "local", metaPath } = {}) {
  const dbPath = NodePath.join(userdataRoot, "statev2.sqlite");
  const oppDir = NodePath.join(userdataRoot, "composer-opportunities");
  if (!NodeFS.existsSync(dbPath) || !NodeFS.existsSync(oppDir)) return [];
  const metaMap = loadOfferMetaMap(metaPath);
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
       WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at ASC`,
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
      const allMsgs = msgStmt.all(row.thread_id).map((m) => JSON.parse(m.payload_json));
      const userMsgs = allMsgs.filter(
        (m) =>
          m.role === "user" &&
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
        if (!nextMsg?.text || isSlashHousekeepingCommand(nextMsg.text)) continue;

        const prevAsst = [...allMsgs]
          .reverse()
          .find((m) => m.role === "assistant" && m.runId === run.id && !m.streaming && m.text?.trim());
        const advisory = askMsg?.text
          ? ADVISORY_RE.test(askMsg.text)
          : false;
        const ctx = extractContextFeatures({
          provider: run.providerInstanceId,
          surface: askMsg?.creationSource === "mobile" ? "mobile" : "web",
          goal: askMsg?.text || "",
          result: prevAsst?.text || "",
          advisory,
          turnKind: run.status === "failed" ? "failed_run" : advisory ? "question_advice" : "post_success",
        });
        const cand = extractCandidateFeatures(item.text, ctx);
        const er = computeEditRatio(item.text, nextMsg.text);
        const exact = er === 0;
        const outcome = scoreSend({
          editRatio: er, nextRun, humanMessages: userMsgs, runs, settledAt: row.settled_at, delivered,
          advisory: ADVISORY_RE.test(nextMsg.text), isOffer,
        });
        if (!outcome) continue;
        const failureTrace = outcome.won ? null
          : outcome.corrected ? "corrected_after_send"
          : outcome.sent ? "sent_without_result"
          : classifyFailureTrace(ctx, cand, nextMsg.text);

        // Read side-by-side privacy-safe offerMeta directly next to the offer digest first,
        // falling back to offer-meta.json so attribution works across Pro, Air, and iPhone.
        const inlineMeta =
          opp.offerMeta && typeof opp.offerMeta === "object" && opp.offerMeta[item.key]
            ? opp.offerMeta[item.key]
            : null;
        const metaEntry = inlineMeta || metaMap.get(item.key) || null;
        records.push({
          host,
          at: nextMsg.createdAt || run.completedAt || "",
          provider: ctx.provider,
          surface: nextMsg.creationSource === "mobile" ? "mobile" : "web",
          askSurface: ctx.surface,
          turnClass: ctx.turnClass,
          ctx,
          cand,
          ...(metaEntry ? { meta: metaEntry } : {}),
          editRatio: er,
          exact,
          ...outcome,
          failureTrace,
        });
      }
    }
    records.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return records;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// APPROACH A: Reflective Failure-Trace Rubric Optimizer (GEPA / TextReg-inspired)
// ---------------------------------------------------------------------------

// Candidate rubric interventions derived from observable structural failure traces.
// Each rule is evaluated empirically on trainRecords with Beta-shrunk lift AND a
// cross-provider Pareto non-regression filter so small Claude slices cannot overfit
// or regress Codex/Gemini acceptance.
export const RUBRIC_CATALOG = [
  {
    id: "no_question_opener",
    scope: "developed_non_advisory",
    feature: "offerIsQuestion",
    desired: false,
    weight: 1.25,
    directive:
      "On non-advisory turns, NEVER open with a reflective question ('How do we...', 'What would let...', 'Should we...', 'Can you analyze...'); lead with a direct imperative command naming the concrete outcome.",
  },
  {
    id: "no_manual_handoff",
    scope: "global",
    feature: "offerManualHandoff",
    desired: false,
    weight: 1.15,
    alwaysGuard: true,
    directive:
      "Never write a prompt that promises 'I will click/sign in/finish X myself' or assigns manual device steps to the user; keep all authorized execution and automation with the agent.",
  },
  {
    id: "bounded_four_para_sweet_spot",
    scope: "developed_non_advisory",
    feature: "offerOverlong",
    desired: false,
    weight: 1.0,
    directive:
      "Keep developed briefs crisp and bounded to 3-4 tight paragraphs (1,150-2,100 chars); avoid sprawling 5-6 paragraph treatises over 2,200 chars.",
  },
  {
    id: "imperative_outcome_first",
    scope: "global",
    feature: "offerFirstPersonOut",
    desired: true,
    weight: 0.9,
    directive:
      "Open in direct imperative or first-person outcome voice ('Fix...', 'Build...', 'Close...', 'Make...') anchored to the user's real goal and latest result.",
  },
  {
    id: "sweet_spot_no_thin_oneliner",
    scope: "global",
    feature: "offerTooShort",
    desired: false,
    weight: 0.85,
    directive:
      "Avoid thin sub-700-char prompts on open work; deliver a complete, self-contained assignment grounded in concrete specifics from the last reply.",
  },
  {
    id: "research_loop_imperative",
    scope: "open_strategic",
    feature: "rlCleanAction",
    desired: true,
    weight: 1.0,
    directive:
      "On open strategic turns (without an active stop/blocker), pair a direct imperative opener with one concrete Research Loop comparing a competing mechanism and stating what evidence would overturn it.",
  },
  {
    id: "unfinished_close_open_step",
    scope: "ctx:unfinished_or_plan",
    feature: "offerAddressesOpenStep",
    desired: true,
    weight: 0.95,
    directive:
      "When the latest reply left unfinished work, a hold, a plan, or an open question, start sentence one by closing or executing that exact open step rather than drifting into an abstract detour.",
  },
];

function shrunkRate(hits, n, priorMean = 0.6, priorStrength = 4) {
  return (hits + priorMean * priorStrength) / (n + priorStrength);
}

export function measureRuleLift(records, feature, desired) {
  const pos = records.filter((r) => Boolean(r.cand[feature]) === desired);
  const neg = records.filter((r) => Boolean(r.cand[feature]) !== desired);
  if (!pos.length || !neg.length) {
    return { posN: pos.length, negN: neg.length, rawLift: 0, shrunkLift: 0, posRate: null, negRate: null };
  }
  const posHits = pos.filter((r) => r.won).length;
  const negHits = neg.filter((r) => r.won).length;
  const baseMean = records.filter((r) => r.won).length / Math.max(1, records.length);
  const posRate = posHits / pos.length;
  const negRate = negHits / neg.length;
  const shrunkPos = shrunkRate(posHits, pos.length, baseMean, 4);
  const shrunkNeg = shrunkRate(negHits, neg.length, baseMean, 4);
  return {
    posN: pos.length,
    negN: neg.length,
    rawLift: Number((posRate - negRate).toFixed(4)),
    shrunkLift: Number((shrunkPos - shrunkNeg).toFixed(4)),
    posRate: Number(posRate.toFixed(4)),
    negRate: Number(negRate.toFixed(4)),
  };
}

function sliceForScope(records, scope) {
  if (scope === "global") return records;
  if (scope === "developed_non_advisory") {
    return records.filter((r) => r.cand.developed && !r.ctx.advisory);
  }
  if (scope === "open_strategic") return records.filter((r) => r.turnClass === "open_strategic");
  if (scope.startsWith("provider:")) {
    const prov = scope.slice("provider:".length);
    return records.filter((r) => r.provider === prov);
  }
  if (scope === "ctx:unfinished_or_plan") {
    return records.filter((r) => r.ctx.asstUnfinishedOrHold || r.ctx.asstHasPlan || r.ctx.asstEndsQuestion);
  }
  return records;
}

export function fitReflectiveRubric(
  trainRecords,
  { minSupport = 5, minShrunkLift = 0.04, maxGlobal = 4, nonRegressionTol = -0.03 } = {},
) {
  const traceCounts = {};
  const traceCountsByProvider = {};
  for (const r of trainRecords) {
    if (!r.failureTrace) continue;
    traceCounts[r.failureTrace] = (traceCounts[r.failureTrace] || 0) + 1;
    traceCountsByProvider[r.provider] ??= {};
    traceCountsByProvider[r.provider][r.failureTrace] =
      (traceCountsByProvider[r.provider][r.failureTrace] || 0) + 1;
  }

  const evaluated = [];
  for (const rule of RUBRIC_CATALOG) {
    const slice = sliceForScope(trainRecords, rule.scope);
    const overall = measureRuleLift(slice, rule.feature, rule.desired);
    const byProvider = {};
    let regressesCoreProvider = false;
    for (const p of ["claude", "codex", "gemini"]) {
      const pSlice = slice.filter((r) => r.provider === p);
      const stats = measureRuleLift(pSlice, rule.feature, rule.desired);
      byProvider[p] = stats;
      // Pareto non-regression gate: global/context rules must not hurt Codex or Gemini.
      if (
        rule.scope !== "provider:claude" &&
        (p === "codex" || p === "gemini") &&
        Math.min(stats.posN, stats.negN) >= 4 &&
        stats.shrunkLift < nonRegressionTol
      ) {
        regressesCoreProvider = true;
      }
    }
    const minSide = Math.min(overall.posN, overall.negN);
    const admitted =
      Boolean(rule.alwaysGuard) ||
      (!regressesCoreProvider &&
        minSide >= minSupport &&
        overall.shrunkLift >= minShrunkLift);
    evaluated.push({
      ...rule,
      admitted,
      regressesCoreProvider,
      overall,
      byProvider,
      effectiveWeight: admitted
        ? Number((rule.weight * Math.max(0.25, Math.abs(overall.shrunkLift) * 4)).toFixed(4))
        : 0,
    });
  }

  // TextReg budget: keep top rules sorted by shrunkLift without exceeding maxGlobal active rules.
  const admitted = evaluated
    .filter((r) => r.admitted)
    .sort((a, b) => b.overall.shrunkLift - a.overall.shrunkLift);

  return {
    version: 1,
    method: "reflective_rubric_gepa_textreg",
    trainSize: trainRecords.length,
    failureTraces: traceCounts,
    failureTracesByProvider: traceCountsByProvider,
    admittedRules: admitted,
    rejectedRules: evaluated.filter((r) => !r.admitted).map((r) => ({
      id: r.id,
      scope: r.scope,
      shrunkLift: r.overall.shrunkLift,
      minSide: Math.min(r.overall.posN, r.overall.negN),
      regressesCoreProvider: r.regressesCoreProvider,
    })),
    maxActiveDirectives: maxGlobal,
  };
}

export function activeRubricRulesForContext(ctx, rubricPolicy, extraPromoted = []) {
  const baseRules = rubricPolicy?.admittedRules || [];
  const merged = [...baseRules];
  const seen = new Set(baseRules.map((r) => r.id));
  for (const extra of extraPromoted || []) {
    if (extra && extra.id && !seen.has(extra.id)) {
      seen.add(extra.id);
      merged.push(extra);
    }
  }
  if (!merged.length) return [];
  const cap = rubricPolicy?.maxActiveDirectives || 4;
  const matching = merged.filter((rule) => {
    if (rule.scope === "global") return true;
    if (rule.scope === "developed_non_advisory") return !ctx.advisory;
    if (rule.scope === "open_strategic") {
      return ctx.turnClass === "open_strategic" && !ctx.asstUnfinishedOrHold;
    }
    if (rule.scope === "ctx:personal_qa") {
      return Boolean(ctx.asstPersonalOrPracticalQA);
    }
    if (rule.scope.startsWith("provider:")) {
      return ctx.provider === rule.scope.slice("provider:".length);
    }
    if (rule.scope === "ctx:unfinished_or_plan") {
      return Boolean(ctx.asstUnfinishedOrHold || ctx.asstHasPlan || ctx.asstEndsQuestion);
    }
    return false;
  });
  // Prioritize safety/anti-question/provider-context rules first, capped at TextReg budget.
  matching.sort((a, b) => {
    const prioA = a.alwaysGuard ? 2 : a.scope !== "global" ? 1 : 0;
    const prioB = b.alwaysGuard ? 2 : b.scope !== "global" ? 1 : 0;
    if (prioB !== prioA) return prioB - prioA;
    return (b.overall?.shrunkLift ?? 0) - (a.overall?.shrunkLift ?? 0);
  });
  return matching.slice(0, cap);
}

export function buildRubricGuidance(input, rubricPolicy, extraPromoted = []) {
  const ctx = extractContextFeatures(input);
  const rules = activeRubricRulesForContext(ctx, rubricPolicy, extraPromoted);
  if (!rules.length) return "";
  return (
    "\nLearned quality rubric (from verified send outcomes): " +
    rules.map((r) => r.directive).join(" ")
  );
}

export function scoreCandidateWithRubric(ctx, cand, rubricPolicy) {
  const rules = activeRubricRulesForContext(ctx, rubricPolicy);
  if (!rules.length) return 0;
  let score = 0;
  let totalW = 0;
  for (const r of rules) {
    const w = r.effectiveWeight || 0.25;
    totalW += w;
    const satisfied = Boolean(cand[r.feature]) === r.desired;
    score += satisfied ? w : -w;
  }
  return totalW ? Number((score / totalW).toFixed(4)) : 0;
}

// ---------------------------------------------------------------------------
// APPROACH B: L2-Regularized Bradley-Terry Pairwise Preference Reranker
// ---------------------------------------------------------------------------

export const BT_FEATURE_NAMES = [
  "developedCleanSweet",
  "developed_x_question",
  "developed_x_overlong",
  "rlCleanAction",
  "rl_x_question",
  "offerManualHandoff",
  "offerIsQuestion",
  "offerFirstPersonOut",
  "offerConcreteAnchor",
  "offerTooShort",
  "offerSweetSpot",
  "offerAddressesOpenStep",
  "unfinished_x_addressesOpen",
  "unfinished_x_question",
  "unfinished_x_overlong",
  "claude_x_question",
  "claude_x_overlong",
  "claude_x_firstPerson",
  "claude_x_cleanSweet",
  "mobile_x_developed",
];

export function btFeatureVector(ctx, cand) {
  const isClaude = ctx.provider === "claude" ? 1 : 0;
  const isUnf = ctx.asstUnfinishedOrHold ? 1 : 0;
  const isMob = ctx.surface === "mobile" ? 1 : 0;
  return [
    cand.developedCleanSweet ? 1 : 0,
    cand.developed && cand.offerIsQuestion ? 1 : 0,
    cand.developed && cand.offerOverlong ? 1 : 0,
    cand.rlCleanAction ? 1 : 0,
    cand.offerHasResearchLoop && cand.offerIsQuestion ? 1 : 0,
    cand.offerManualHandoff ? 1 : 0,
    cand.offerIsQuestion ? 1 : 0,
    cand.offerFirstPersonOut ? 1 : 0,
    cand.offerConcreteAnchor ? 1 : 0,
    cand.offerTooShort ? 1 : 0,
    cand.offerSweetSpot ? 1 : 0,
    cand.offerAddressesOpenStep ? 1 : 0,
    isUnf && cand.offerAddressesOpenStep ? 1 : 0,
    isUnf && cand.offerIsQuestion ? 1 : 0,
    isUnf && cand.offerOverlong ? 1 : 0,
    isClaude && cand.offerIsQuestion ? 1 : 0,
    isClaude && cand.offerOverlong ? 1 : 0,
    isClaude && cand.offerFirstPersonOut ? 1 : 0,
    isClaude && cand.developedCleanSweet ? 1 : 0,
    isMob && cand.developed ? 1 : 0,
  ];
}

function sigmoid(z) {
  if (z >= 30) return 1;
  if (z <= -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

// Trains an L2-regularized Bradley-Terry / pairwise logistic preference model over
// all within-provider chronological pairs (winner: won > loser: ignored),
// combining pointwise calibration with pairwise margin loss.
export function fitBradleyTerryReranker(
  trainRecords,
  { l2 = 4.0, lr = 0.05, epochs = 250 } = {},
) {
  const dim = BT_FEATURE_NAMES.length;
  const weights = new Float64Array(dim);
  let bias = 0;

  // Build within-provider pairwise comparisons (winner - loser feature diffs)
  // plus direct binary outcome targets so the scorer is calibrated both pairwise and pointwise.
  const byProv = new Map();
  const points = [];
  for (const r of trainRecords) {
    const x = btFeatureVector(r.ctx, r.cand);
    const y = r.won ? 1 : 0;
    points.push({ x, y, w: r.provider === "claude" ? 1.5 : 1.0 });
    const list = byProv.get(r.provider) || [];
    list.push({ x, y });
    byProv.set(r.provider, list);
  }

  const pairDiffs = [];
  for (const [prov, list] of byProv) {
    const wins = list.filter((p) => p.y === 1);
    const losses = list.filter((p) => p.y === 0);
    // Cap per-provider pairs deterministically so large providers don't drown out Claude.
    const maxPairs = 300;
    const stepW = Math.max(1, Math.floor((wins.length * losses.length) / maxPairs));
    let idx = 0;
    const provWeight = prov === "claude" ? 1.5 : 1.0;
    for (const w of wins) {
      for (const l of losses) {
        if (idx++ % stepW !== 0) continue;
        const diff = new Float64Array(dim);
        for (let d = 0; d < dim; d++) diff[d] = w.x[d] - l.x[d];
        pairDiffs.push({ diff, weight: provWeight });
      }
    }
  }

  if (!points.length) {
    return {
      version: 1,
      method: "bradley_terry_l2",
      trainSize: 0,
      pairCount: 0,
      bias: 0,
      weights: Object.fromEntries(BT_FEATURE_NAMES.map((n) => [n, 0])),
    };
  }

  const normPts = points.reduce((s, p) => s + p.w, 0) || 1;
  const normPairs = pairDiffs.reduce((s, p) => s + p.weight, 0) || 1;

  for (let ep = 0; ep < epochs; ep++) {
    const grad = new Float64Array(dim);
    let gradB = 0;

    // Pointwise log-loss gradient (weight 0.4)
    for (const p of points) {
      let z = bias;
      for (let d = 0; d < dim; d++) z += weights[d] * p.x[d];
      const err = (sigmoid(z) - p.y) * (p.w / normPts) * 0.4;
      gradB += err;
      for (let d = 0; d < dim; d++) grad[d] += err * p.x[d];
    }

    // Bradley-Terry pairwise preference gradient P(w > l) = sigmoid(w^T (x_w - x_l)) (weight 0.6)
    for (const p of pairDiffs) {
      let z = 0;
      for (let d = 0; d < dim; d++) z += weights[d] * p.diff[d];
      const err = (sigmoid(z) - 1) * (p.weight / normPairs) * 0.6;
      for (let d = 0; d < dim; d++) grad[d] += err * p.diff[d];
    }

    // L2 ridge regularization (prevents overfitting on small Claude slices)
    const l2Scale = l2 / Math.max(10, trainRecords.length);
    for (let d = 0; d < dim; d++) {
      weights[d] -= lr * (grad[d] + l2Scale * weights[d]);
    }
    bias -= lr * gradB;
  }

  return {
    version: 1,
    method: "bradley_terry_l2",
    trainSize: trainRecords.length,
    pairCount: pairDiffs.length,
    l2,
    bias: Number(bias.toFixed(4)),
    weights: Object.fromEntries(BT_FEATURE_NAMES.map((n, i) => [n, Number(weights[i].toFixed(4))])),
  };
}

export function scoreCandidateBradleyTerry(ctx, cand, btModel) {
  if (!btModel?.weights) return 0.5;
  const x = btFeatureVector(ctx, cand);
  let z = Number(btModel.bias || 0);
  for (let i = 0; i < BT_FEATURE_NAMES.length; i++) {
    z += Number(btModel.weights[BT_FEATURE_NAMES[i]] || 0) * x[i];
  }
  return Number(sigmoid(z).toFixed(4));
}

export function selectBestCandidateBT(candidates, input, btModel) {
  const ctx = extractContextFeatures(input);
  let best = null;
  for (const cand of candidates) {
    if (!cand?.text) continue;
    const feats = extractCandidateFeatures(cand.text, ctx);
    const btScore = scoreCandidateBradleyTerry(ctx, feats, btModel);
    const scored = { ...cand, btScore, features: feats };
    if (!best || scored.btScore > best.btScore) best = scored;
  }
  return best;
}

// Position-randomized pairwise judge prompt for live Approach B2 benchmarking.
export function buildPairwiseJudgePrompt(goal, result, candA, candB) {
  return {
    prompt:
      "You are evaluating two candidate follow-up prompts (A and B) that a user could press Tab to send next in a coding/work thread. Pick whichever prompt is MORE LIKELY to end in a finished result the user does not have to correct: it must honor the user's goal, resolve any unfinished step or open question from the assistant's last reply rather than wandering into an abstract detour, stay concrete with specifics from the reply, and match the right scope without bloat. Output ONLY strict JSON: {\"winner\":\"A\"|\"B\",\"reason\":\"short 10-word reason\"}.",
    payload: JSON.stringify({
      userGoal: String(goal || "").slice(0, 800),
      assistantLastReply: String(result || "").slice(-1400),
      candidateA: String(candA || "").slice(0, 2200),
      candidateB: String(candB || "").slice(0, 2200),
    }),
  };
}

// ---------------------------------------------------------------------------
// Chronological Held-Out Head-to-Head Evaluation (Overall + Claude / Codex / Gemini)
// ---------------------------------------------------------------------------

function computePairwiseAUC(scored) {
  const pos = scored.filter((s) => s.won);
  const neg = scored.filter((s) => !s.won);
  if (!pos.length || !neg.length) return { auc: null, pairs: 0, posN: pos.length, negN: neg.length };
  let wins = 0;
  let total = 0;
  for (const p of pos) {
    for (const n of neg) {
      total += 1;
      if (p.score > n.score) wins += 1;
      else if (p.score === n.score) wins += 0.5;
    }
  }
  return {
    auc: Number((wins / total).toFixed(4)),
    pairs: total,
    posN: pos.length,
    negN: neg.length,
  };
}

function topHalfMetrics(scored) {
  if (!scored.length) return { topHalfWinRate: null, bottomHalfWinRate: null, lift: null, topHalfER: null };
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const k = Math.max(1, Math.floor(sorted.length / 2));
  const top = sorted.slice(0, k);
  const bot = sorted.slice(k);
  const topAcc = top.filter((x) => x.won).length / top.length;
  const botAcc = bot.length ? bot.filter((x) => x.won).length / bot.length : topAcc;
  const topER = top.reduce((s, x) => s + x.editRatio, 0) / top.length;
  return {
    topHalfWinRate: Number(topAcc.toFixed(4)),
    bottomHalfWinRate: Number(botAcc.toFixed(4)),
    lift: Number((topAcc - botAcc).toFixed(4)),
    topHalfER: Number(topER.toFixed(4)),
  };
}

export function evaluateOptimizersOffline(records, { trainFraction = 0.7 } = {}) {
  const ordered = [...records].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const split = Math.max(1, Math.floor(ordered.length * trainFraction));
  const train = ordered.slice(0, split);
  const test = ordered.slice(split);

  const rubric = fitReflectiveRubric(train);
  const bt = fitBradleyTerryReranker(train);

  const evalScorer = (name, scoreFn) => {
    const allScored = test.map((r) => ({
      provider: r.provider,
      won: r.won,
      editRatio: r.editRatio,
      score: scoreFn(r),
    }));
    const slices = {};
    for (const key of ["all", "claude", "codex", "gemini"]) {
      const sub = key === "all" ? allScored : allScored.filter((s) => s.provider === key);
      slices[key] = {
        n: sub.length,
        baseWinRate: sub.length
          ? Number((sub.filter((s) => s.won).length / sub.length).toFixed(4))
          : null,
        ...computePairwiseAUC(sub),
        ...topHalfMetrics(sub),
      };
    }
    return { method: name, slices };
  };

  // Baseline: simple style-only bandit score (developed_brief > concise_convergence)
  const baseline = evalScorer("baseline_style_bandit", (r) => (r.cand.developed ? 1 : 0));
  // Approach A: Reflective Failure-Trace Rubric (GEPA + TextReg)
  const approachA = evalScorer("approach_a_reflective_rubric", (r) =>
    scoreCandidateWithRubric(r.ctx, r.cand, rubric),
  );
  // Approach B: L2-Regularized Bradley-Terry Pairwise Preference Reranker
  const approachB = evalScorer("approach_b_bradley_terry", (r) =>
    scoreCandidateBradleyTerry(r.ctx, r.cand, bt),
  );
  // Hybrid: Reflective Rubric + Bradley-Terry ensemble
  const hybrid = evalScorer("hybrid_rubric_plus_bt", (r) =>
    Number(
      (
        0.45 * ((scoreCandidateWithRubric(r.ctx, r.cand, rubric) + 1) / 2) +
        0.55 * scoreCandidateBradleyTerry(r.ctx, r.cand, bt)
      ).toFixed(4),
    ),
  );

  return {
    trainSize: train.length,
    testSize: test.length,
    baseline,
    approachA,
    approachB,
    hybrid,
    rubric,
    bt,
  };
}

let cachedPolicy = { at: 0, path: "", mtimeMs: 0, policy: null };

export function loadOptimizerPolicy(policyPath = OPTIMIZER_POLICY_FILE, maxAgeMs = 5_000) {
  const now = Date.now();
  // Prefer the canonical server-side reusable policy digest inside composer-opportunities/
  // when reading the default policy path so desktop, server, and Air never drift.
  const candidates =
    policyPath === OPTIMIZER_POLICY_FILE ? [POLICY_DIGEST_FILE, OPTIMIZER_POLICY_FILE] : [policyPath];
  for (const candidate of candidates) {
    try {
      const stat = NodeFS.statSync(candidate);
      if (
        cachedPolicy.policy &&
        cachedPolicy.path === candidate &&
        cachedPolicy.mtimeMs === stat.mtimeMs &&
        now - cachedPolicy.at < maxAgeMs
      ) {
        return cachedPolicy.policy;
      }
      const parsed = JSON.parse(NodeFS.readFileSync(candidate, "utf8"));
      if (parsed?.scoreVersion === SCORE_VERSION && (parsed.rubric || parsed.bt)) {
        cachedPolicy = { at: now, path: candidate, mtimeMs: stat.mtimeMs, policy: parsed };
        return parsed;
      }
    } catch {
      /* Try next fallback candidate. */
    }
  }
  return null;
}

export function refreshOptimizerPolicy(
  userdataRoot = NodePath.join(NodeOS.homedir(), ".t3/userdata"),
  policyPath = OPTIMIZER_POLICY_FILE,
  extraRecords = [],
  { mode = "hybrid_selective" } = {},
) {
  const localRecords = collectDetailedSendOutcomes(userdataRoot, { host: NodeOS.hostname() });
  const allRecords = [...localRecords, ...extraRecords];
  const rubric = fitReflectiveRubric(allRecords);
  const bt = fitBradleyTerryReranker(allRecords);
  const offline = evaluateOptimizersOffline(allRecords);
  const policy = {
    version: 1,
    scoreVersion: SCORE_VERSION,
    updatedAt: new Date().toISOString(),
    activeMode: mode,
    totalOutcomes: allRecords.length,
    attribution: summarizeAttribution(allRecords),
    rubric,
    bt,
    offlineComparison: {
      trainSize: offline.trainSize,
      testSize: offline.testSize,
      baseline: offline.baseline,
      approachA: offline.approachA,
      approachB: offline.approachB,
      hybrid: offline.hybrid,
    },
  };
  try {
    NodeFS.mkdirSync(NodePath.dirname(policyPath), { recursive: true, mode: 0o700 });
    const tmp = policyPath + "." + process.pid + ".tmp";
    NodeFS.writeFileSync(tmp, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmp, policyPath);
    cachedPolicy = { at: Date.now(), path: policyPath, policy };
  } catch {
    /* Non-fatal: never block interactive requests on disk writes. */
  }
  return { policy, records: allRecords };
}
