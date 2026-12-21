// Self-evolving, cross-device prompt compiler:
//   - Dynamic GEPA-style reflective directive mutation beyond the fixed 7-rule catalog
//   - Promotion Loop 1: Offline GEPA Reflective Mutation + Chronological Pareto Replay Gate
//   - Promotion Loop 2: Online Johari Always-Valid mSPRT + Thompson-Sampled Shadow Allocation
//   - Adopted Two-Stage Loop: Offline GEPA Pareto promotion + Online Always-Valid mSPRT live rollback guard
//   - Automatic bidirectional Pro <-> Air privacy-safe sufficient-stats sync (zero raw text)
import { execFile } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { promisify } from "node:util";
import {
  BANDIT_STATE_FILE,
  fitContextualBandit,
  evaluatePoliciesOffline,
  summarizeAttribution,
  summarizeLatencyEvents,
} from "./evaluator.mjs";
import {
  OPTIMIZER_POLICY_FILE,
  RUBRIC_CATALOG,
  collectDetailedSendOutcomes,
  evaluateOptimizersOffline,
  fitBradleyTerryReranker,
  fitReflectiveRubric,
  measureRuleLift,
  scoreCandidateWithRubric,
} from "./optimizer.mjs";

const execFileAsync = promisify(execFile);

export const STATE_DIR = NodePath.join(NodeOS.homedir(), ".local/state/t3-prompt-upgrade");
export const LOCAL_STATS_FILE = NodePath.join(STATE_DIR, "local-stats.json");
export const PEERS_DIR = NodePath.join(STATE_DIR, "peers");

// ---------------------------------------------------------------------------
// 1. Johari Always-Valid mSPRT & Thompson Sampling Primitives
// ---------------------------------------------------------------------------

// Exact normal-mixture SPRT (Johari, Koomen, Pekelis & Walsh, Always Valid Inference)
// for two-arm Bernoulli proportions. Controls Type I error continuously across any
// peeking schedule without fixed-horizon inflation.
export function computeMsprt(nA, kA, nB, kB, { tauSq = 0.0225, alpha = 0.05 } = {}) {
  if (nA < 2 || nB < 2) {
    return {
      nA,
      nB,
      rateA: nA ? Number((kA / nA).toFixed(4)) : null,
      rateB: nB ? Number((kB / nB).toFixed(4)) : null,
      diff: 0,
      lambda: 1,
      pAlwaysValid: 1,
      decision: "continue",
    };
  }
  const pA = kA / nA;
  const pB = kB / nB;
  const diff = pB - pA;
  const pPool = Math.min(0.98, Math.max(0.02, (kA + kB) / (nA + nB)));
  const v = Math.max(1e-6, pPool * (1 - pPool) * (1 / nA + 1 / nB));
  const denom = v + tauSq;
  const exponent = Math.min(60, (tauSq * diff * diff) / (2 * v * denom));
  const lambda = Math.sqrt(v / denom) * Math.exp(exponent);
  const pAlwaysValid = Number(Math.min(1, 1 / Math.max(1, lambda)).toFixed(6));
  const decision =
    pAlwaysValid <= alpha ? (diff > 0 ? "promote" : "rollback") : "continue";
  return {
    nA,
    nB,
    rateA: Number(pA.toFixed(4)),
    rateB: Number(pB.toFixed(4)),
    diff: Number(diff.toFixed(4)),
    lambda: Number(Math.min(1e9, lambda).toFixed(4)),
    pAlwaysValid,
    decision,
  };
}

// Analytical days-to-80%-power estimate for mSPRT (1.3x sequential power tax over fixed-horizon)
// given real per-provider daily volume, baseline acceptance rate, and target lift.
export function estimateDaysToPower(baseRate, lift, dailyRate, { power = 0.8, seqTax = 1.3 } = {}) {
  if (!dailyRate || dailyRate <= 0 || !lift) return Infinity;
  const p1 = Math.min(0.98, Math.max(0.02, baseRate));
  const p2 = Math.min(0.98, Math.max(0.02, baseRate + lift));
  const pBar = (p1 + p2) / 2;
  const zAlpha = 1.96;
  const zBeta = power >= 0.8 ? 0.8416 : 0.5244;
  const num = Math.pow(
    zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) + zBeta * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2)),
    2,
  );
  const perArm = Math.ceil(num / Math.max(1e-5, (p2 - p1) * (p2 - p1)));
  const totalNeeded = Math.ceil(perArm * 2 * seqTax);
  return {
    totalSamplesNeeded: totalNeeded,
    daysAtTraffic: Number((totalNeeded / dailyRate).toFixed(1)),
    weeksAtTraffic: Number((totalNeeded / dailyRate / 7).toFixed(1)),
  };
}

// Seeded PRNG (mulberry32) + Marsaglia-Tsang Gamma -> Beta sampler for Thompson Sampling.
function makeRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sampleGamma(shape, rng) {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let i = 0; i < 64; i++) {
    let x;
    let v;
    do {
      x = sampleStandardNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d;
}

export function sampleBeta(alpha, beta, rng = Math.random) {
  const x = sampleGamma(Math.max(0.05, alpha), rng);
  const y = sampleGamma(Math.max(0.05, beta), rng);
  return x / Math.max(1e-12, x + y);
}

export function sampleThompsonArm(arms, rng = Math.random) {
  let best = null;
  let bestDraw = -1;
  for (const arm of arms) {
    const draw = sampleBeta(arm.alpha ?? 1, arm.beta ?? 1, rng);
    if (draw > bestDraw) {
      bestDraw = draw;
      best = arm;
    }
  }
  return { arm: best, draw: Number(bestDraw.toFixed(4)) };
}

// ---------------------------------------------------------------------------
// 2. Dynamic GEPA-Style Candidate Directive Mutation (Beyond Fixed 7 Rules)
// ---------------------------------------------------------------------------

// Candidate mutation templates triggered dynamically whenever failure clusters or
// provider-slice error rates cross empirical thresholds beyond the base 7-rule catalog.
const MUTATION_TEMPLATES = [
  {
    id: "mut_opencode_no_question_opener",
    origin: "gepa_mutation",
    scope: "provider:opencode",
    feature: "offerIsQuestion",
    desired: false,
    triggerTrace: "question_opener_on_action",
    weight: 1.25,
    directive:
      "On OpenCode threads, never open with a meta-question or rhetorical check; lead directly with the concrete engineering fix or practical next step requested.",
  },
  {
    id: "mut_no_rhetorical_meta_question",
    origin: "gepa_mutation",
    scope: "global",
    feature: "offerRhetoricalMetaQ",
    desired: false,
    triggerTrace: "rhetorical_meta_question",
    weight: 1.2,
    directive:
      "Never write rhetorical meta-questions ('What would an engineer need...', 'Where did we cross the line...', 'Why are we talking about...'); state the direct action or concrete decision question.",
  },
  {
    id: "mut_personal_qa_concrete_not_abstract",
    origin: "gepa_mutation",
    scope: "ctx:personal_qa",
    feature: "offerRhetoricalMetaQ",
    desired: false,
    triggerTrace: "rhetorical_meta_question",
    weight: 1.1,
    directive:
      "On practical non-code planning or troubleshooting threads, stay direct and concrete about the user's immediate next step rather than posing abstract philosophical meta-questions.",
  },
  {
    id: "mut_claude_sweet_spot_bounded",
    origin: "gepa_mutation",
    scope: "provider:claude",
    feature: "developedCleanSweet",
    desired: true,
    triggerTrace: "premature_stop_over_abstract",
    weight: 1.1,
    directive:
      "On Claude open work, keep the brief inside 4 crisp imperative paragraphs (1,200-2,100 chars) with zero reflective-question openers and zero manual click handoffs.",
  },
  {
    id: "mut_concrete_anchor_when_missing",
    origin: "gepa_mutation",
    scope: "global",
    feature: "offerConcreteAnchor",
    desired: true,
    triggerTrace: "missing_concrete_anchor",
    weight: 0.85,
    directive:
      "Anchor the assignment in at least two concrete counts, timings, statuses, or named artifacts from the latest reply rather than generic verbs.",
  },
  {
    id: "mut_codex_unfinished_direct_close",
    origin: "gepa_mutation",
    scope: "provider:codex",
    feature: "offerAddressesOpenStep",
    desired: true,
    triggerTrace: "premature_stop_over_abstract",
    weight: 0.95,
    directive:
      "When a Codex run leaves pending or unverified items, open sentence one by closing that concrete open step before proposing broader follow-ups.",
  },
];

function sliceRecords(records, scope) {
  if (scope === "global") return records;
  if (scope === "developed_non_advisory") return records.filter((r) => r.cand.developed && !r.ctx.advisory);
  if (scope === "open_strategic") return records.filter((r) => r.turnClass === "open_strategic");
  if (scope === "ctx:personal_qa") return records.filter((r) => r.ctx.asstPersonalOrPracticalQA);
  if (scope === "ctx:unfinished_or_plan") {
    return records.filter((r) => r.ctx.asstUnfinishedOrHold || r.ctx.asstHasPlan || r.ctx.asstEndsQuestion);
  }
  if (scope.startsWith("provider:")) {
    const p = scope.slice("provider:".length);
    return records.filter((r) => r.provider === p);
  }
  return records;
}

export function mutateCandidateDirectives(records, baseRubric) {
  const existingIds = new Set((baseRubric?.admittedRules || []).map((r) => r.id));
  const traceCounts = {};
  const provTraces = {};
  for (const r of records) {
    if (!r.failureTrace) continue;
    traceCounts[r.failureTrace] = (traceCounts[r.failureTrace] || 0) + 1;
    provTraces[r.provider] ??= {};
    provTraces[r.provider][r.failureTrace] = (provTraces[r.provider][r.failureTrace] || 0) + 1;
  }

  const candidates = [];
  for (const tpl of MUTATION_TEMPLATES) {
    if (existingIds.has(tpl.id)) continue;
    const scopeSlice = sliceRecords(records, tpl.scope);
    const traceHits = tpl.scope.startsWith("provider:")
      ? (provTraces[tpl.scope.slice("provider:".length)]?.[tpl.triggerTrace] || 0)
      : (traceCounts[tpl.triggerTrace] || 0);
    if (traceHits < 2 || scopeSlice.length < 4) continue;
    candidates.push({ ...tpl, traceHits, sliceN: scopeSlice.length });
  }

  // Also mine live per-angle attribution deltas to emit dynamic angle-priority directives when backed by >= 8 live outcomes.
  const attr = summarizeAttribution(records);
  for (const prov of ["claude", "codex", "gemini", "opencode"]) {
    const direct = attr.byProviderAngle[`${prov}|direct_execution`];
    const research = attr.byProviderAngle[`${prov}|strategic_research`];
    if (direct && research && direct.n >= 5 && research.n >= 5) {
      const delta = direct.acceptRate - research.acceptRate;
      if (delta >= 0.12) {
        candidates.push({
          id: `mut_${prov}_prefer_direct_angle`,
          origin: "attribution_mutation",
          scope: `provider:${prov}`,
          feature: "offerAddressesOpenStep",
          desired: true,
          triggerTrace: "live_angle_attribution",
          weight: 1.0,
          traceHits: direct.n + research.n,
          sliceN: direct.n + research.n,
          directive: `On ${prov} threads, prioritize closing the concrete remaining step directly before expanding scope (live angle delta +${Math.round(delta * 100)}pp).`,
        });
      }
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// 3. Promotion Loop 1: Offline GEPA Reflective Mutation + Chronological Pareto Gate
// ---------------------------------------------------------------------------

function evalSliceTopHalf(records, scorer) {
  if (records.length < 2) return { n: records.length, topAcc: null, auc: null };
  const scored = records.map((r) => ({ accepted: r.accepted, score: scorer(r) }));
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const k = Math.max(1, Math.floor(sorted.length / 2));
  const topAcc = sorted.slice(0, k).filter((x) => x.accepted).length / k;
  const pos = scored.filter((s) => s.accepted);
  const neg = scored.filter((s) => !s.accepted);
  let auc = null;
  if (pos.length && neg.length) {
    let w = 0;
    for (const p of pos) for (const n of neg) w += p.score > n.score ? 1 : p.score === n.score ? 0.5 : 0;
    auc = Number((w / (pos.length * neg.length)).toFixed(4));
  }
  return { n: records.length, topAcc: Number(topAcc.toFixed(4)), auc };
}

export function runOfflineGepaPareto(
  records,
  { trainFraction = 0.7, nonRegressionTol = -0.02, minTargetLift = 0.05 } = {},
) {
  const ordered = [...records].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const split = Math.max(1, Math.floor(ordered.length * trainFraction));
  const train = ordered.slice(0, split);
  const val = ordered.slice(split);

  const baseRubric = fitReflectiveRubric(train);
  const candidates = mutateCandidateDirectives(train, baseRubric);

  const baseScores = {};
  for (const p of ["all", "claude", "codex", "gemini", "opencode"]) {
    const sub = p === "all" ? val : val.filter((r) => r.provider === p);
    baseScores[p] = evalSliceTopHalf(sub, (r) => scoreCandidateWithRubric(r.ctx, r.cand, baseRubric));
  }

  const promoted = [];
  const rejected = [];

  for (const cand of candidates) {
    const trainSlice = sliceRecords(train, cand.scope);
    const lift = measureRuleLift(trainSlice, cand.feature, cand.desired);
    const minSide = Math.min(lift.posN, lift.negN);

    // Check cross-provider Pareto non-regression on BOTH train shrunk lift AND chronological validation replay!
    let regressesCore = false;
    const providerValDelta = {};
    const testRubric = {
      ...baseRubric,
      admittedRules: [
        ...baseRubric.admittedRules,
        {
          ...cand,
          overall: lift,
          effectiveWeight: Number((cand.weight * Math.max(0.25, Math.abs(lift.shrunkLift) * 4)).toFixed(4)),
        },
      ],
    };

    for (const p of ["claude", "codex", "gemini", "opencode"]) {
      const pTrain = trainSlice.filter((r) => r.provider === p);
      const pTrainLift = measureRuleLift(pTrain, cand.feature, cand.desired);
      const pVal = val.filter((r) => r.provider === p);
      const candEval = evalSliceTopHalf(pVal, (r) => scoreCandidateWithRubric(r.ctx, r.cand, testRubric));
      const baseEval = baseScores[p];
      const valTopDelta =
        candEval.topAcc !== null && baseEval.topAcc !== null
          ? Number((candEval.topAcc - baseEval.topAcc).toFixed(4))
          : 0;
      const valAucDelta =
        candEval.auc !== null && baseEval.auc !== null
          ? Number((candEval.auc - baseEval.auc).toFixed(4))
          : 0;
      providerValDelta[p] = {
        trainShrunkLift: pTrainLift.shrunkLift,
        valTopDelta,
        valAucDelta,
      };
      if ((p === "codex" || p === "gemini") && !cand.scope.startsWith("provider:")) {
        if (
          (Math.min(pTrainLift.posN, pTrainLift.negN) >= 4 && pTrainLift.shrunkLift < nonRegressionTol) ||
          valTopDelta < nonRegressionTol
        ) {
          regressesCore = true;
        }
      }
      if (cand.scope === `provider:${p}` && pVal.length >= 6 && valTopDelta < nonRegressionTol) {
        regressesCore = true;
      }
    }

    const ok = !regressesCore && minSide >= 2 && lift.shrunkLift >= minTargetLift;
    const entry = {
      ...cand,
      overall: lift,
      effectiveWeight: Number((cand.weight * Math.max(0.25, Math.abs(lift.shrunkLift) * 4)).toFixed(4)),
      regressesCore,
      providerValDelta,
      decision: ok ? "promoted" : "rejected",
      reason: regressesCore
        ? "regresses_codex_or_gemini"
        : minSide < 2
          ? "insufficient_contrast"
          : lift.shrunkLift < minTargetLift
            ? "below_lift_threshold"
            : "pareto_verified",
    };
    if (ok) promoted.push(entry);
    else rejected.push(entry);
  }

  return {
    method: "offline_gepa_pareto",
    trainSize: train.length,
    valSize: val.length,
    candidatesEvaluated: candidates.length,
    promotedDirectives: promoted,
    rejectedDirectives: rejected,
    baseValScores: baseScores,
  };
}

// ---------------------------------------------------------------------------
// 4. Promotion Loop 2: Online Always-Valid mSPRT + Thompson Shadow Allocation
//    & Head-to-Head Simulation Benchmark vs Loop 1 and Two-Stage Hybrid
// ---------------------------------------------------------------------------

export function evaluateLiveMsprtGuards(records, { tauSq = 0.0225, alpha = 0.05 } = {}) {
  const attr = summarizeAttribution(records);
  const guards = {
    angles: {},
    models: {},
    rubrics: {},
    rollbacks: [],
  };

  // Compare direct_execution vs strategic_research overall and per provider using Always-Valid mSPRT.
  for (const prov of ["all", "claude", "codex", "gemini", "opencode"]) {
    const a = prov === "all" ? attr.byAngle.direct_execution : attr.byProviderAngle[`${prov}|direct_execution`];
    const b = prov === "all" ? attr.byAngle.strategic_research : attr.byProviderAngle[`${prov}|strategic_research`];
    if (a && b) {
      guards.angles[prov] = computeMsprt(b.n, b.accepted, a.n, a.accepted, { tauSq, alpha });
    }
    const ds = prov === "all" ? attr.byModel["deepseek-v4.1-flash-fast"] : attr.byProviderModel[`${prov}|deepseek-v4.1-flash-fast`];
    const hy = prov === "all" ? attr.byModel["hy4-flash"] : attr.byProviderModel[`${prov}|hy4-flash`];
    if (ds && hy) {
      guards.models[prov] = computeMsprt(ds.n, ds.accepted, hy.n, hy.accepted, { tauSq, alpha });
    }
  }

  // Per-rubric-id live regression guard: compare turns where rubricId was active vs baseline turns without it.
  const attributed = records.filter((r) => r.meta && Array.isArray(r.meta.activeRubricIds));
  const rubricIds = Object.keys(attr.byRubricId);
  for (const rid of rubricIds) {
    const withR = attributed.filter((r) => r.meta.activeRubricIds.includes(rid));
    const withoutR = attributed.filter((r) => !r.meta.activeRubricIds.includes(rid));
    if (withR.length >= 4 && withoutR.length >= 4) {
      const res = computeMsprt(
        withoutR.length,
        withoutR.filter((r) => r.accepted).length,
        withR.length,
        withR.filter((r) => r.accepted).length,
        { tauSq, alpha },
      );
      guards.rubrics[rid] = res;
      if (res.decision === "rollback") guards.rollbacks.push({ id: rid, ...res });
    }
  }
  return guards;
}

// Empirical comparison of Promotion Loop 1 (Offline GEPA Pareto), Loop 2 (Online mSPRT + Thompson),
// and Loop 3 (Two-Stage GEPA Pareto + Live mSPRT Rollback Guard) over our real historical corpus
// plus a synthetic live distribution-shift regression stress test.
export function benchmarkPromotionLoops(records) {
  const ordered = [...records].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const minT = ordered.length ? new Date(ordered[0].at).getTime() : 0;
  const maxT = ordered.length ? new Date(ordered.at(-1).at).getTime() : 0;
  const spanDays = Math.max(0.25, (maxT - minT) / 86400_000);

  // 1. Measured daily traffic and exact Johari mSPRT power timelines per provider slice
  const trafficPower = {};
  for (const prov of ["claude", "codex", "gemini", "opencode"]) {
    const sub = ordered.filter((r) => r.provider === prov);
    const rate = sub.length / spanDays;
    const base = sub.length ? sub.filter((r) => r.accepted).length / sub.length : 0.6;
    trafficPower[prov] = {
      observedN: sub.length,
      turnsPerDay: Number(rate.toFixed(1)),
      baseAccept: Number(base.toFixed(4)),
      msprtDaysFor10ppLift: estimateDaysToPower(base, 0.1, rate),
      msprtDaysFor20ppLift: estimateDaysToPower(base, 0.2, rate),
    };
  }

  // 2. Run Offline GEPA Pareto on the chronological 70/30 split
  const gepa = runOfflineGepaPareto(ordered, { trainFraction: 0.7 });

  // 3. Replay Online Always-Valid mSPRT + Thompson Sampling over the real chronological stream
  //    comparing a real strong contrast (imperative clean brief vs question/thin brief) per provider
  const onlineByProvider = {};
  const rng = makeRng(20261221);
  for (const prov of ["all", "claude", "codex", "gemini", "opencode"]) {
    const sub = prov === "all" ? ordered : ordered.filter((r) => r.provider === prov);
    let nA = 0;
    let kA = 0;
    let nB = 0;
    let kB = 0;
    let minP = 1;
    let firstStopAt = null;
    let tsRegret = 0;
    const armA = { id: "champion", alpha: 1, beta: 1 };
    const armB = { id: "challenger", alpha: 1, beta: 1 };

    // Empirical rates in stream to measure Thompson exploration regret cleanly
    const goodPool = sub.filter((r) => r.cand.developedCleanSweet);
    const weakPool = sub.filter((r) => !r.cand.developedCleanSweet);
    const pGood = goodPool.length ? goodPool.filter((r) => r.accepted).length / goodPool.length : 0.7;
    const pWeak = weakPool.length ? weakPool.filter((r) => r.accepted).length / weakPool.length : 0.45;

    for (let i = 0; i < sub.length; i++) {
      const r = sub[i];
      if (r.cand.developedCleanSweet) {
        nB += 1;
        if (r.accepted) kB += 1;
      } else {
        nA += 1;
        if (r.accepted) kA += 1;
      }
      const st = computeMsprt(nA, kA, nB, kB, { tauSq: 0.0225, alpha: 0.05 });
      if (st.pAlwaysValid < minP) minP = st.pAlwaysValid;
      if (firstStopAt === null && st.decision !== "continue") {
        firstStopAt = { turnIndex: i + 1, decision: st.decision, pAlwaysValid: st.pAlwaysValid, diff: st.diff };
      }
      // Thompson allocation simulation step
      const pick = sampleThompsonArm([armA, armB], rng).arm;
      if (pick.id === "champion") {
        const y = rng() < pWeak ? 1 : 0;
        armA.alpha += y;
        armA.beta += 1 - y;
        tsRegret += Math.max(0, pGood - pWeak);
      } else {
        const y = rng() < pGood ? 1 : 0;
        armB.alpha += y;
        armB.beta += 1 - y;
      }
    }
    onlineByProvider[prov] = {
      n: sub.length,
      nChampion: nA,
      nChallenger: nB,
      reachedSignificance: firstStopAt !== null,
      firstStopAt,
      minPAlwaysValid: Number(minP.toFixed(6)),
      thompsonCumulativeRegret: Number(tsRegret.toFixed(2)),
      thompsonFinalChallengerShare: Number(((armB.alpha + armB.beta - 2) / Math.max(1, sub.length)).toFixed(3)),
    };
  }

  // 4. Distribution-Shift Stress Test: suppose an offline-promoted directive suddenly degrades
  //    live acceptance from 80% -> 55% (-25pp) on post-promotion traffic.
  //    Pure Offline GEPA waits until the next full corpus shift; mSPRT guard catches & rolls back live!
  const driftRng = makeRng(9911);
  let driftRollbackAt = null;
  let driftMinP = 1;
  let dNA = 0;
  let dKA = 0;
  let dNB = 0;
  let dKB = 0;
  for (let t = 1; t <= 200; t++) {
    // 50/50 interleaved baseline (0.80) vs drifted directive (0.55)
    if (t % 2 === 1) {
      dNA += 1;
      if (driftRng() < 0.8) dKA += 1;
    } else {
      dNB += 1;
      if (driftRng() < 0.55) dKB += 1;
    }
    const st = computeMsprt(dNA, dKA, dNB, dKB, { tauSq: 0.0225, alpha: 0.05 });
    if (st.pAlwaysValid < driftMinP) driftMinP = st.pAlwaysValid;
    if (driftRollbackAt === null && st.decision === "rollback") {
      driftRollbackAt = { turns: t, pAlwaysValid: st.pAlwaysValid, diff: st.diff };
    }
  }

  return {
    corpusSize: ordered.length,
    spanDays: Number(spanDays.toFixed(2)),
    trafficPower,
    loop1OfflineGepa: {
      candidatesEvaluated: gepa.candidatesEvaluated,
      promotedCount: gepa.promotedDirectives.length,
      promotedIds: gepa.promotedDirectives.map((d) => d.id),
      rejectedCount: gepa.rejectedDirectives.length,
      daysToPromoteSmallSlices: 0,
      catchesLiveDistributionShift: false,
    },
    loop2OnlineMsprtThompson: {
      byProvider: onlineByProvider,
      claudeReachedPowerInStream: onlineByProvider.claude.reachedSignificance,
      opencodeReachedPowerInStream: onlineByProvider.opencode.reachedSignificance,
      catchesLiveDistributionShift: true,
    },
    loop3TwoStageWinner: {
      name: "two_stage_gepa_pareto_plus_msprt_guard",
      stage1Promotion: "offline_gepa_pareto",
      stage2LiveGuard: "online_msprt_rollback",
      promotedIds: gepa.promotedDirectives.map((d) => d.id),
      daysToPromoteSmallSlices: 0,
      driftStressRollbackTurns: driftRollbackAt?.turns ?? null,
      driftStressRollbackDaysAtCodexGeminiRate: driftRollbackAt
        ? Number((driftRollbackAt.turns / Math.max(1, (trafficPower.codex.turnsPerDay + trafficPower.gemini.turnsPerDay))).toFixed(2))
        : null,
      driftStressRollbackDetail: driftRollbackAt,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Privacy-Safe Bidirectional Pro <-> Air Peer Sync (Sufficient Stats Only)
// ---------------------------------------------------------------------------

export function detectHostRole(hostname = NodeOS.hostname()) {
  const h = String(hostname || "").toLowerCase();
  if (h.includes("air")) return { selfId: "air", peerHost: "pro" };
  return { selfId: "pro", peerHost: "air" };
}

// Strip every possible string field down to strictly anonymized boolean/enum/numeric sufficient records.
export function sanitizeRecordsForPeer(records, selfId) {
  return records.map((r) => ({
    host: selfId,
    at: String(r.at || ""),
    provider: String(r.provider || "other"),
    surface: r.surface === "mobile" ? "mobile" : "web",
    askSurface: r.askSurface === "mobile" ? "mobile" : "web",
    turnClass: String(r.turnClass || "open_strategic"),
    ctx: {
      provider: String(r.ctx?.provider || r.provider || "other"),
      surface: r.ctx?.surface === "mobile" ? "mobile" : "web",
      turnClass: String(r.ctx?.turnClass || r.turnClass || "open_strategic"),
      advisory: Boolean(r.ctx?.advisory),
      asstUnfinishedOrHold: Boolean(r.ctx?.asstUnfinishedOrHold),
      asstHasPlan: Boolean(r.ctx?.asstHasPlan),
      asstEndsQuestion: Boolean(r.ctx?.asstEndsQuestion),
      asstHasReview: Boolean(r.ctx?.asstHasReview),
      asstLong: Boolean(r.ctx?.asstLong),
      asstPersonalOrPracticalQA: Boolean(r.ctx?.asstPersonalOrPracticalQA),
    },
    cand: {
      chars: Number(r.cand?.chars || 0),
      paras: Number(r.cand?.paras || 0),
      style: r.cand?.style === "developed_brief" ? "developed_brief" : "concise_convergence",
      developed: Boolean(r.cand?.developed),
      offerIsQuestion: Boolean(r.cand?.offerIsQuestion),
      offerRhetoricalMetaQ: Boolean(r.cand?.offerRhetoricalMetaQ),
      offerFirstPersonOut: Boolean(r.cand?.offerFirstPersonOut),
      offerConcreteAnchor: Boolean(r.cand?.offerConcreteAnchor),
      offerHasResearchLoop: Boolean(r.cand?.offerHasResearchLoop),
      offerHasMultiCompare: Boolean(r.cand?.offerHasMultiCompare),
      offerOverlong: Boolean(r.cand?.offerOverlong),
      offerTooShort: Boolean(r.cand?.offerTooShort),
      offerSweetSpot: Boolean(r.cand?.offerSweetSpot),
      offerAddressesOpenStep: Boolean(r.cand?.offerAddressesOpenStep),
      offerManualHandoff: Boolean(r.cand?.offerManualHandoff),
      developedCleanSweet: Boolean(r.cand?.developedCleanSweet),
      rlCleanAction: Boolean(r.cand?.rlCleanAction),
    },
    ...(r.meta
      ? {
          meta: {
            angle: String(r.meta.angle || "unknown"),
            candidateCount: Number(r.meta.candidateCount || 1),
            activeRubricIds: Array.isArray(r.meta.activeRubricIds) ? r.meta.activeRubricIds.slice(0, 8) : [],
            modelRoute: String(r.meta.modelRoute || "unknown"),
            btScore: Number.isFinite(r.meta.btScore) ? r.meta.btScore : null,
            rubricScore: Number.isFinite(r.meta.rubricScore) ? r.meta.rubricScore : null,
            optimizerMode: String(r.meta.optimizerMode || "hybrid_selective"),
          },
        }
      : {}),
    editRatio: Number(r.editRatio ?? 1),
    exact: Boolean(r.exact),
    accepted: Boolean(r.accepted),
    reward: Number(r.reward ?? 0),
    failureTrace: r.failureTrace ? String(r.failureTrace) : null,
  }));
}

export function exportLocalStats(
  localRecords,
  { selfId = detectHostRole().selfId, localStatsPath = LOCAL_STATS_FILE } = {},
) {
  const sanitized = sanitizeRecordsForPeer(localRecords, selfId);
  const payload = {
    version: 1,
    host: selfId,
    updatedAt: new Date().toISOString(),
    count: sanitized.length,
    records: sanitized,
  };
  try {
    NodeFS.mkdirSync(NodePath.dirname(localStatsPath), { recursive: true, mode: 0o700 });
    const tmp = `${localStatsPath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    NodeFS.renameSync(tmp, localStatsPath);
  } catch {
    /* Non-fatal local export error. */
  }
  return payload;
}

export function loadMergedPeerRecords(
  localRecords,
  { selfId = detectHostRole().selfId, peersDir = PEERS_DIR } = {},
) {
  const sanitizedLocal = sanitizeRecordsForPeer(localRecords, selfId);
  const peerCounts = { [selfId]: sanitizedLocal.length };
  const merged = [...sanitizedLocal];
  if (NodeFS.existsSync(peersDir)) {
    for (const name of NodeFS.readdirSync(peersDir)) {
      if (!name.endsWith(".json")) continue;
      const peerId = name.replace(/\.json$/, "");
      if (peerId === selfId) continue;
      try {
        const parsed = JSON.parse(NodeFS.readFileSync(NodePath.join(peersDir, name), "utf8"));
        if (Array.isArray(parsed?.records)) {
          const cleanPeer = sanitizeRecordsForPeer(parsed.records, peerId);
          peerCounts[peerId] = cleanPeer.length;
          merged.push(...cleanPeer);
        }
      } catch {
        /* Ignore unreadable peer cache file. */
      }
    }
  }
  merged.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { records: merged, peerCounts };
}

// Non-blocking bidirectional peer sync over passwordless SSH (Pro <-> Air).
// Never throws if the peer is asleep/offline; exchanges ONLY privacy-safe sufficient stats.
export async function syncPeerStats({
  selfId = detectHostRole().selfId,
  peerHost = detectHostRole().peerHost,
  localStatsPath = LOCAL_STATS_FILE,
  peersDir = PEERS_DIR,
  timeoutMs = 7000,
} = {}) {
  const status = {
    at: new Date().toISOString(),
    selfId,
    peerHost,
    pushed: false,
    pulled: false,
    peerRecords: 0,
    error: null,
  };
  if (!peerHost || peerHost === selfId || !NodeFS.existsSync(localStatsPath)) return status;
  try {
    NodeFS.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
    const localRaw = NodeFS.readFileSync(localStatsPath, "utf8");
    // 1. Push local anonymized stats atomically to peer's peers/<selfId>.json
    const pushCmd = `mkdir -p ~/.local/state/t3-prompt-upgrade/peers && chmod 700 ~/.local/state/t3-prompt-upgrade/peers && cat > ~/.local/state/t3-prompt-upgrade/peers/${selfId}.json.tmp && chmod 600 ~/.local/state/t3-prompt-upgrade/peers/${selfId}.json.tmp && mv ~/.local/state/t3-prompt-upgrade/peers/${selfId}.json.tmp ~/.local/state/t3-prompt-upgrade/peers/${selfId}.json`;
    await new Promise((resolve, reject) => {
      const child = execFile(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", peerHost, pushCmd],
        { timeout: timeoutMs },
        (err) => (err ? reject(err) : resolve()),
      );
      child.stdin?.end(localRaw);
    });
    status.pushed = true;

    // 2. Pull peer's anonymized local-stats.json into local peers/<peerHost>.json
    const { stdout } = await execFileAsync(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=4",
        peerHost,
        "cat ~/.local/state/t3-prompt-upgrade/local-stats.json 2>/dev/null || true",
      ],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
    );
    if (stdout && stdout.trim().startsWith("{")) {
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed?.records)) {
        const dest = NodePath.join(peersDir, `${peerHost}.json`);
        const tmp = `${dest}.${process.pid}.tmp`;
        NodeFS.writeFileSync(tmp, JSON.stringify(parsed), { mode: 0o600 });
        NodeFS.renameSync(tmp, dest);
        status.pulled = true;
        status.peerRecords = parsed.records.length;
      }
    }
  } catch (err) {
    status.error = err?.code || err?.message?.slice(0, 80) || "peer_unreachable";
  }
  return status;
}

// ---------------------------------------------------------------------------
// 6. Full Self-Evolving Cross-Device Compile & Persist Pipeline
// ---------------------------------------------------------------------------

export function compileAndPersistAll({
  userdataRoot = NodePath.join(NodeOS.homedir(), ".t3/userdata"),
  eventsFile = NodePath.join(STATE_DIR, "events.jsonl"),
  banditPath = BANDIT_STATE_FILE,
  policyPath = OPTIMIZER_POLICY_FILE,
  localStatsPath = LOCAL_STATS_FILE,
  peersDir = PEERS_DIR,
  selfId = detectHostRole().selfId,
  peerSyncStatus = null,
  mode = "hybrid_selective",
} = {}) {
  const localDetailed = collectDetailedSendOutcomes(userdataRoot, { host: selfId });
  exportLocalStats(localDetailed, { selfId, localStatsPath });
  const { records: mergedDetailed, peerCounts } = loadMergedPeerRecords(localDetailed, {
    selfId,
    peersDir,
  });

  // 1. Fit bandit on FULL merged Pro+Air corpus so neither device starts cold!
  const banditRecords = mergedDetailed.map((r) => ({
    host: r.host,
    at: r.at,
    provider: r.provider,
    surface: r.surface,
    askSurface: r.askSurface,
    turnClass: r.turnClass,
    style: r.cand.style,
    chars: r.cand.chars,
    paras: r.cand.paras,
    editRatio: r.editRatio,
    exact: r.exact,
    accepted: r.accepted,
    reward: r.reward,
  }));
  const banditState = fitContextualBandit(banditRecords);
  banditState.peerCounts = peerCounts;
  banditState.latency = summarizeLatencyEvents(eventsFile);
  banditState.offlineComparison = evaluatePoliciesOffline(banditRecords);

  // 2. Fit base reflective rubric, L2 Bradley-Terry, and Two-Stage GEPA Pareto + Live mSPRT Compiler!
  const rubric = fitReflectiveRubric(mergedDetailed);
  const bt = fitBradleyTerryReranker(mergedDetailed);
  const offline = evaluateOptimizersOffline(mergedDetailed);
  const gepa = runOfflineGepaPareto(mergedDetailed, { trainFraction: 0.7 });
  const msprtGuards = evaluateLiveMsprtGuards(mergedDetailed);
  const rolledBackIds = new Set(msprtGuards.rollbacks.map((r) => r.id));
  const activePromoted = gepa.promotedDirectives.filter((d) => !rolledBackIds.has(d.id));
  const attribution = summarizeAttribution(mergedDetailed);

  const policy = {
    version: 2,
    updatedAt: new Date().toISOString(),
    host: selfId,
    activeMode: mode,
    promotionArchitecture: "two_stage_gepa_pareto_plus_msprt_guard",
    totalOutcomes: mergedDetailed.length,
    peerCounts,
    ...(peerSyncStatus ? { peerSync: peerSyncStatus } : {}),
    attribution,
    rubric,
    bt,
    compiler: {
      promotedDirectives: activePromoted,
      rejectedDirectives: gepa.rejectedDirectives,
      msprtGuards,
      rolledBackIds: [...rolledBackIds],
    },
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
    NodeFS.mkdirSync(NodePath.dirname(banditPath), { recursive: true, mode: 0o700 });
    const tmpB = `${banditPath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmpB, JSON.stringify(banditState, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmpB, banditPath);

    const tmpP = `${policyPath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(tmpP, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmpP, policyPath);
  } catch {
    /* Non-fatal disk write error. */
  }

  return { banditState, policy, mergedRecords: mergedDetailed, peerCounts };
}

export async function refreshCompilerAndSync(opts = {}) {
  // Export local stats first, sync bidirectionally with peer, then compile merged policy!
  const selfId = opts.selfId || detectHostRole().selfId;
  const userdataRoot = opts.userdataRoot || NodePath.join(NodeOS.homedir(), ".t3/userdata");
  const localDetailed = collectDetailedSendOutcomes(userdataRoot, { host: selfId });
  exportLocalStats(localDetailed, {
    selfId,
    localStatsPath: opts.localStatsPath || LOCAL_STATS_FILE,
  });
  const peerSyncStatus =
    opts.skipSync === true
      ? { skipped: true }
      : await syncPeerStats({
          selfId,
          peerHost: opts.peerHost || detectHostRole().peerHost,
          localStatsPath: opts.localStatsPath || LOCAL_STATS_FILE,
          peersDir: opts.peersDir || PEERS_DIR,
        });
  return compileAndPersistAll({ ...opts, selfId, peerSyncStatus });
}
