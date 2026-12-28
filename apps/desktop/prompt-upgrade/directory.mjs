import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const DEFAULT_DIRECTORY_PATH = NodePath.join(
  NodeOS.homedir(),
  ".local/share/ambition-directory/directory.json",
);
const DEFAULT_USAGE_PATH = NodePath.join(
  NodeOS.homedir(),
  ".local/share/ambition-directory/usage-stats.json",
);
const DEFAULT_TELEMETRY_PATH = NodePath.join(
  NodeOS.homedir(),
  ".local/share/ambition-directory/telemetry.json",
);
const DEFAULT_EVENTS_PATH = NodePath.join(
  NodeOS.homedir(),
  ".local/state/t3-prompt-upgrade/events.jsonl",
);

const DONOR_JARGON_RE =
  /\b(triz|map-?elites|cynefin|sbar|poka-?yoke|boyd|ooda|alexander|pattern language|voyager|poet|chaos engineering|premortem|prospective hindsight|double-entry|suspense-account|interleaving|preregist(?:er|ration)|living systematic review|lsr|kittur|altshuller|shingo|wardley|muse|functional concept|destructive deduction|creative induction|subtractive change)\b/gi;

const OPERATIONAL_OPERATOR_RE =
  /\b(test\w*|verif\w*|measur\w*|compar\w*|strip\w*|separat\w*|group\w*|retain\w*|flag\w*|record\w*|bound\w*|cap\w*|inject\w*|replay\w*|check\w*|remov\w*|delet\w*|classif\w*|split\w*|diff\w*|probe\w*|abort\w*|timeout\w*|requir\w*|validat\w*|track\w*|rank\w*|match\w*|audit\w*|filter\w*|limit\w*|replac\w*|restor\w*|reconcil\w*|falsif\w*|invariant\w*|threshold\w*|baseline\w*|control\w*|ceiling\w*|rollback\w*|defin\w*|maintain\w*|shatter\w*|recombin\w*|enforc\w*|stor\w*|retriev\w*|generat\w*|co-evolv\w*|retir\w*|supersed\w*|encod\w*|compress\w*|redesign\w*|assum\w*|convert\w*|climb\w*|branch\w*|freez\w*|discard\w*|bind\w*|distill\w*|mov\w*|fix\w*|plac\w*|present\w*|evaluat\w*|exercis\w*)\b/gi;

const PROBLEM_FAMILIES = [
  "discovery_and_divergence",
  "elimination_and_subtractive",
  "compounding_and_reuse",
  "coordination_and_handoff",
  "verification_and_falsification",
  "resilience_and_recovery",
  "craft_and_experience",
  "decision_and_tradeoff",
];

const FAMILY_SIGNALS = {
  discovery_and_divergence: /\b(discover|explore|novel|ideat|brainstorm|alternative|unknown|blind spot|tunnel vision|outside|research|survey|compare|map|landscape|opportunit|missing|overlooked|serendipit)\b/i,
  elimination_and_subtractive: /\b(remove|delete|eliminat|simplif|bloat|toil|manual|chasing|remind|repeat|boilerplate|cut|strip|fewer|less|subtract|unnecessary|overhead)\b/i,
  compounding_and_reuse: /\b(reuse|reusable|library|workflow|recurring|schedule|nightly|automat|template|skill|compound|next cycle|next occurrence|directory|catalog|playbook|persistent|teach|learn)\b/i,
  coordination_and_handoff: /\b(handoff|delegate|agent|swarm|queue|owner|review|sync|thread|async|wait|notify|status|track|follow.?up|approval|inbox|multi.?device|phone|fleet)\b/i,
  verification_and_falsification: /\b(verify|proof|test|eval|benchmark|measure|metric|canary|drift|false|hallucinat|citation|claim|evidence|audit|reconcil|diff|integrity|accuracy|score|rank)\b/i,
  resilience_and_recovery: /\b(fail|crash|timeout|error|rollback|recover|retry|fallback|failover|quota|limit|outage|corrupt|permission|hang|stall|backup|restore|chaos|fault|resilien)\b/i,
  craft_and_experience: /\b(design|ui|ux|layout|visual|preview|feel|delight|craft|photo|camera|music|audio|editorial|interface|composer|drawer|screen|prototype|aesthetic|taste)\b/i,
  decision_and_tradeoff: /\b(decid|choice|priorit|tradeoff|budget|spend|cost|roi|worth|buy|renew|architecture|strategy|roadmap|bet|commit|reverse|uncertain|criteria)\b/i,
};

const SURFACE_DOMAIN_SIGNALS = [
  ["accounting_and_finance", /\b(invoice|refund|stripe|ledger|reconcil|accounting|tax|spend|budget|payroll|charge)\b/i],
  ["database_and_infra", /\b(postgres|sqlite|replica|failover|wal|litestream|backup|vps|docker|systemd|caddy|cloudflare|nginx|queue|daemon)\b/i],
  ["software_engineering", /\b(typescript|javascript|react|electron|frontend|backend|api|endpoint|commit|branch|worktree|vitest|pytest|ci|build|bundle|repo)\b/i],
  ["ai_agents_and_prompting", /\b(prompt|composer|suggestion|upgrade|llm|model|agent|subagent|skill|harness|codex|claude|gemini|token)\b/i],
  ["ui_and_product_design", /\b(screen|button|drawer|sidebar|css|typography|animation|mockup|figma|wireframe|onboarding)\b/i],
  ["agriculture_and_ecology", /\b(greenhouse|plant|crop|soil|sensor|humidity|vpd|irrigation|horticulture|garden|species)\b/i],
  ["travel_and_logistics", /\b(flight|hotel|lodging|itinerary|packing|trip|luggage|train|airline)\b/i],
];

const STOP_WORDS = new Set([
  "about", "after", "again", "against", "already", "always", "another", "because", "before",
  "being", "between", "build", "built", "cannot", "change", "check", "could", "current",
  "doing", "every", "first", "found", "from", "have", "into", "just", "keep", "latest",
  "local", "make", "making", "more", "most", "need", "next", "only", "other", "over",
  "project", "really", "result", "right", "running", "same", "should", "since", "some",
  "still", "such", "system", "than", "that", "their", "them", "then", "there", "these",
  "they", "thing", "this", "through", "today", "turn", "under", "using", "very", "want",
  "what", "when", "where", "which", "while", "will", "with", "work", "working", "would",
  "your",
]);

let cached = { path: "", mtimeMs: -1, size: -1, digest: "none", entries: [] };

export function directoryPath() {
  return process.env.AMBITION_DIRECTORY_PATH || DEFAULT_DIRECTORY_PATH;
}

function usageStatsPath() {
  return process.env.AMBITION_DIRECTORY_USAGE_PATH || DEFAULT_USAGE_PATH;
}

export function loadDirectory() {
  const filePath = directoryPath();
  try {
    const stat = NodeFS.statSync(filePath);
    if (
      cached.path === filePath &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.entries)
      ? parsed.entries.filter((e) => e && typeof e === "object" && (e.status || "active") === "active")
      : [];
    const digest = NodeCrypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
    cached = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, digest, entries };
    return cached;
  } catch {
    return { path: filePath, mtimeMs: -1, size: -1, digest: "none", entries: [] };
  }
}

export function directoryDigest() {
  return loadDirectory().digest;
}

export function directoryHealth() {
  const { path, digest, entries } = loadDirectory();
  if (!entries.length) {
    return { ok: false, path, digest, entryCount: 0, outsideRatio: 0, estateRatio: 0, distinctDomains: 0 };
  }
  const outside = entries.filter((e) => e.source_origin !== "estate_skill").length;
  const estate = entries.filter((e) => e.source_origin === "estate_skill").length;
  const distinctDomains = new Set(entries.map((e) => e.domain)).size;
  const outsideRatio = Number((outside / entries.length).toFixed(3));
  const estateRatio = Number((estate / entries.length).toFixed(3));
  return {
    ok: outsideRatio >= 0.7 && estateRatio <= 0.3 && entries.length >= 6,
    path,
    digest,
    entryCount: entries.length,
    outsideCount: outside,
    estateCount: estate,
    outsideRatio,
    estateRatio,
    distinctDomains,
  };
}

export function isBoundedExactDraft(draft) {
  const trimmed = String(draft || "").trim();
  if (!trimmed) return true;
  // A few words can describe an open-ended project or resume one.
  if (/^(?:ok(?:ay)?|yes|no|thanks?|short|stop|pause|cancel)[.!?]*$/i.test(trimmed)) return true;
  if (
    /^(?:fix|change|rename|replace|update|remove|delete)\s+(?:the\s+)?(?:typo|spelling|label|color|wording|padding|margin|copy|text)\b/i.test(
      trimmed,
    ) &&
    trimmed.length < 140
  ) {
    return true;
  }
  if (/\b(?:run\s+(?:this|the)\s+prompt\s+verbatim|verbatim\s+only|exact\s+edit\s+only)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function stripSurfaceNouns(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:~|\/)[\w./-]+/g, " ")
    .replace(/\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|md|sql|sqlite|sh|yml|yaml|css|html)\b/gi, " ")
    .replace(/`[^`]+`/g, " ");
}

function tokenize(text) {
  const cleaned = stripSurfaceNouns(text).toLowerCase();
  const tokens = cleaned.match(/[a-z][a-z0-9-]{2,}/g) || [];
  return [...new Set(tokens.filter((t) => !STOP_WORDS.has(t)))];
}

export function abstractFunctionalProfile(context = {}) {
  const parts = [
    context.originalGoal,
    context.goal,
    context.draft,
    context.reply,
    ...(context.produced?.workflows || []),
    ...(context.produced?.verifiedClaims || []),
    context.produced?.failureReason,
  ].filter(Boolean);
  const raw = parts.join("\n");
  const stripped = stripSurfaceNouns(raw);

  const familyScores = {};
  for (const family of PROBLEM_FAMILIES) {
    const re = FAMILY_SIGNALS[family];
    const matches = stripped.match(new RegExp(re.source, "gi")) || [];
    familyScores[family] = matches.length;
  }

  const turnKind = context.turnKind || "post_success";
  if (turnKind === "failed_run" || context.produced?.outcomeKind === "failed_run") {
    familyScores.resilience_and_recovery += 4;
    familyScores.verification_and_falsification += 2;
  } else if (turnKind === "research_answer" || context.produced?.outcomeKind === "research_answer") {
    familyScores.decision_and_tradeoff += 4;
    familyScores.verification_and_falsification += 2;
    familyScores.discovery_and_divergence += 1;
  } else if (turnKind === "post_success") {
    familyScores.compounding_and_reuse += 2;
    familyScores.discovery_and_divergence += 2;
    familyScores.elimination_and_subtractive += 1;
  } else if (turnKind === "question_advice") {
    familyScores.decision_and_tradeoff += 3;
    familyScores.discovery_and_divergence += 2;
  }

  const rankedFamilies = Object.entries(familyScores)
    .sort((a, b) => b[1] - a[1])
    .filter(([, score]) => score > 0)
    .map(([family]) => family);

  const topFamilies = rankedFamilies.length
    ? rankedFamilies.slice(0, 3)
    : ["discovery_and_divergence", "compounding_and_reuse", "verification_and_falsification"];

  const surfaceDomains = [];
  for (const [domain, re] of SURFACE_DOMAIN_SIGNALS) {
    if (re.test(raw)) surfaceDomains.push(domain);
  }

  return {
    topFamilies,
    familyScores,
    surfaceDomains,
    tokens: tokenize(stripped),
    turnKind,
  };
}

function readUsageStats() {
  try {
    return JSON.parse(NodeFS.readFileSync(usageStatsPath(), "utf8"));
  } catch {
    return {};
  }
}

function recordUsage(lensIds) {
  if (!lensIds.length) return;
  try {
    const file = usageStatsPath();
    const stats = readUsageStats();
    const now = new Date().toISOString();
    for (const id of lensIds) {
      const prev = stats[id] || { retrieved_count: 0 };
      stats[id] = {
        retrieved_count: Number(prev.retrieved_count || 0) + 1,
        last_used_at: now,
      };
    }
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmp, JSON.stringify(stats, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmp, file);
  } catch {
    /* Non-fatal: never break suggestion or upgrade generation on usage logging. */
  }
}

function deterministicJitter(entryId, seed) {
  if (!seed) return 0;
  const h = NodeCrypto.createHash("sha256").update(`${seed}:${entryId}`).digest();
  return (h.readUInt16BE(0) / 65535) * 1.4;
}

function scoreEntry(entry, profile, { seed, usageStats, preferFarDomain, excludeDomains, excludeFamilies }) {
  let score = 0;
  const famScores = (entry.problem_families || [])
    .map((fam) => {
      const w = profile.familyScores[fam] || 0;
      let pts = w > 0 ? Math.min(w, 6) * 1.6 : 0;
      if (profile.topFamilies[0] === fam) pts += 2.5;
      if (excludeFamilies.has(fam)) pts -= 1.2;
      return pts;
    })
    .sort((a, b) => b - a);
  if (famScores.length) {
    score += famScores[0] + (famScores[1] || 0) * 0.35;
  }

  const tagText = [
    entry.title || "",
    ...(entry.purpose_tags || []),
    entry.resolves_contradiction || "",
    entry.shatters_assumption || "",
    entry.mechanism || "",
  ]
    .join(" ")
    .toLowerCase();
  let tagHits = 0;
  for (const tok of profile.tokens) {
    if (tok.length >= 4 && tagText.includes(tok)) tagHits += 1;
  }
  score += Math.min(tagHits, 6) * 1.1;

  const sameSurfaceDomain = profile.surfaceDomains.some(
    (d) => d === entry.domain || d.includes(entry.domain) || entry.domain.includes(d),
  );
  if (preferFarDomain) {
    if (!sameSurfaceDomain) score += 3.2;
    else score -= 2.5;
  } else if (!sameSurfaceDomain && entry.source_origin !== "estate_skill") {
    score += 1.5;
  }

  if (excludeDomains.has(entry.domain)) score -= 4.0;
  if (entry.source_origin === "outside_primary") score += 1.6;
  else if (entry.source_origin === "research_loop") score += 1.5;

  // Cold-start exploration (UCB-style): give newly promoted outside/research entries
  // priority to earn their first live trial instead of starving behind older entries.
  const retrievedCount = Number(usageStats?.[entry.id]?.retrieved_count || 0);
  if (entry.source_origin !== "estate_skill") {
    if (retrievedCount === 0) score += 4.2;
    else if (retrievedCount === 1) score += 1.5;
  }
  score -= Math.min(retrievedCount, 20) * 0.14;
  score += deterministicJitter(entry.id, seed);
  return score;
}

function compactLens(entry, slot) {
  const sourceRef = entry.source?.author
    ? `${entry.source.author}${entry.source.year ? ` (${entry.source.year})` : ""}`
    : entry.source?.title || entry.source_origin;
  return {
    id: entry.id,
    slot,
    kind: entry.kind,
    origin: entry.source_origin,
    domain: entry.domain,
    title: entry.title,
    shatters: entry.shatters_assumption,
    mechanism: entry.mechanism,
    breaksWhen: entry.breaks_when,
    source: sourceRef,
  };
}

export function selectDirectoryLenses(context = {}, options = {}) {
  const { entries, digest } = loadDirectory();
  if (!entries.length) return { digest, lenses: [] };

  const limit = Math.max(1, Math.min(Number(options.limit || 3), 4));
  const seed = String(options.seed || context.runKey || context.goal || context.draft || "");
  const usageStats = options.recordUsage === false ? {} : readUsageStats();
  const profile = abstractFunctionalProfile(context);

  const picked = [];
  const pickedIds = new Set();
  const usedDomains = new Set();
  const usedKinds = new Set();
  const usedFamilies = new Set();

  const pickBest = (pool, slot, preferFarDomain) => {
    const candidates = pool.filter((e) => !pickedIds.has(e.id));
    if (!candidates.length) return null;
    let best = null;
    let bestScore = -Infinity;
    for (const entry of candidates) {
      let s = scoreEntry(entry, profile, {
        seed: `${seed}:${slot}`,
        usageStats,
        preferFarDomain,
        excludeDomains: usedDomains,
        excludeFamilies: usedFamilies,
      });
      if (usedKinds.has(entry.kind)) s -= 1.5;
      if (s > bestScore) {
        bestScore = s;
        best = entry;
      }
    }
    if (!best) return null;
    picked.push(compactLens(best, slot));
    pickedIds.add(best.id);
    usedDomains.add(best.domain);
    usedKinds.add(best.kind);
    for (const f of best.problem_families || []) usedFamilies.add(f);
    return best;
  };

  const outsidePool = entries.filter((e) => e.source_origin !== "estate_skill");
  const primaryOutsidePool = entries.filter((e) => e.source_origin === "outside_primary");

  pickBest(outsidePool.length ? outsidePool : entries, "outside_purpose_match", true);

  if (picked.length < limit) {
    const orthogonalPool = primaryOutsidePool.filter(
      (e) => !usedDomains.has(e.domain) && !usedKinds.has(e.kind),
    );
    pickBest(
      orthogonalPool.length
        ? orthogonalPool
        : primaryOutsidePool.length
          ? primaryOutsidePool
          : outsidePool,
      "outside_far_provocation",
      true,
    );
  }

  while (picked.length < limit) {
    const estateCount = picked.filter((p) => p.origin === "estate_skill").length;
    const pool = estateCount >= 1 ? entries.filter((e) => e.source_origin !== "estate_skill") : entries;
    if (!pickBest(pool, "process_or_principle", false)) break;
  }

  if (options.recordUsage !== false) {
    recordUsage(picked.map((l) => l.id));
  }
  return { digest, lenses: picked };
}

function telemetryPath() {
  return process.env.AMBITION_DIRECTORY_TELEMETRY_PATH || DEFAULT_TELEMETRY_PATH;
}

function eventsLogPath() {
  return process.env.AMBITION_EVENTS_PATH || DEFAULT_EVENTS_PATH;
}

function assessLexicalMasking(entry) {
  const mech = String(entry?.mechanism || "");
  const stripped = mech
    .replace(DONOR_JARGON_RE, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const opMatches = [...new Set((stripped.match(OPERATIONAL_OPERATOR_RE) || []).map((m) => m.toLowerCase()))];
  const hasConcreteStep = stripped.length >= 60 && opMatches.length >= 2;
  const hasFalsifier = String(entry?.breaks_when || "").trim().length >= 30;
  const jargonHits = (mech.match(DONOR_JARGON_RE) || []).length;
  const survivesMasking = hasConcreteStep && hasFalsifier;
  return {
    survives_masking: survivesMasking,
    operator_count: opMatches.length,
    operators: opMatches.slice(0, 6),
    jargon_terms_stripped: jargonHits,
    stripped_preview: stripped.slice(0, 220),
    flag: survivesMasking ? null : "jargon_dependent",
    summary: survivesMasking
      ? `Holds up without jargon (${opMatches.length} concrete operational steps survive)`
      : "Needs sharper concrete steps after stripping donor terms",
  };
}

export function materializeTelemetrySnapshot(now = new Date()) {
  const { entries } = loadDirectory();
  const usageStats = readUsageStats();
  const perLens = {};
  const ensure = (id) => {
    if (!perLens[id]) {
      perLens[id] = {
        retrieved: 0,
        attributed: 0,
        tab_accepted: 0,
        ignored: 0,
        heavily_edited: 0,
        edit_ratio_sum: 0,
        edit_ratio_count: 0,
        followup_clean: 0,
        followup_corrected: 0,
        dejargoned_accepted: 0,
        dejargoned_trials: 0,
        last_used_at: null,
      };
    }
    return perLens[id];
  };

  for (const [id, stat] of Object.entries(usageStats || {})) {
    const row = ensure(id);
    row.retrieved = Math.max(row.retrieved, Number(stat?.retrieved_count || 0));
    if (stat?.last_used_at) row.last_used_at = stat.last_used_at;
  }

  const baseline = {
    suggestions: 0,
    tab_accepted: 0,
    ignored: 0,
    heavily_edited: 0,
    edit_ratio_sum: 0,
    edit_ratio_count: 0,
    followup_clean: 0,
    followup_corrected: 0,
  };

  const evFile = eventsLogPath();
  if (NodeFS.existsSync(evFile)) {
    const raw = NodeFS.readFileSync(evFile, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = ev.at || ev.ts || null;
      const retrievedIds = Array.isArray(ev.directoryLensIds) ? ev.directoryLensIds : [];
      const attributedIds = Array.isArray(ev.attributedLensIds) ? ev.attributedLensIds : [];
      if (ev.endpoint === "/suggest" || ev.endpoint === "/upgrade") {
        if (!retrievedIds.length && ev.outcome === "rewritten") baseline.suggestions += 1;
        for (const id of retrievedIds) {
          const row = ensure(id);
          row.retrieved += 1;
          if (ts && (!row.last_used_at || ts > row.last_used_at)) row.last_used_at = ts;
        }
        for (const id of attributedIds) {
          const row = ensure(id);
          row.attributed += 1;
          if (ts && (!row.last_used_at || ts > row.last_used_at)) row.last_used_at = ts;
        }
      }
      if (ev.endpoint === "/client-event") {
        const lid = typeof ev.lensId === "string" && ev.lensId.trim() ? ev.lensId.trim() : null;
        const target = lid ? ensure(lid) : baseline;
        if (ev.outcome === "suggestion_accepted") {
          target.tab_accepted += 1;
          if (ev.heavilyEdited === true) target.heavily_edited += 1;
          if (typeof ev.editRatio === "number" && Number.isFinite(ev.editRatio)) {
            target.edit_ratio_sum += Math.max(0, Math.min(1, ev.editRatio));
            target.edit_ratio_count += 1;
          }
          if (lid && ev.deJargoned === true) {
            target.dejargoned_trials += 1;
            target.dejargoned_accepted += 1;
          }
          if (lid && ts && (!target.last_used_at || ts > target.last_used_at)) {
            target.last_used_at = ts;
          }
        } else if (ev.outcome === "suggestion_ignored") {
          target.ignored += 1;
          if (lid && ev.deJargoned === true) {
            target.dejargoned_trials += 1;
          }
        } else if (ev.outcome === "suggestion_followup_clean") {
          target.followup_clean += 1;
        } else if (ev.outcome === "suggestion_followup_corrected") {
          target.followup_corrected += 1;
        }
      }
    }
  }

  const baseTrials = baseline.tab_accepted + baseline.ignored;
  const baseAcceptRate = baseTrials > 0 ? Number((baseline.tab_accepted / baseTrials).toFixed(3)) : null;
  const baseFollowups = baseline.followup_clean + baseline.followup_corrected;
  const baseCorrectionRate =
    baseFollowups > 0 ? Number((baseline.followup_corrected / baseFollowups).toFixed(3)) : null;

  const entryMetrics = {};
  for (const entry of entries) {
    const id = entry.id;
    const raw = ensure(id);
    const trials = raw.tab_accepted + raw.ignored;
    const acceptRate = trials > 0 ? Number((raw.tab_accepted / trials).toFixed(3)) : null;
    const followups = raw.followup_clean + raw.followup_corrected;
    const correctionRate = followups > 0 ? Number((raw.followup_corrected / followups).toFixed(3)) : null;
    const meanEditRatio =
      raw.edit_ratio_count > 0 ? Number((raw.edit_ratio_sum / raw.edit_ratio_count).toFixed(3)) : null;
    const masking = assessLexicalMasking(entry);
    const verifiedMs = Date.parse(entry.verified_at || "");
    const ageDays = Number.isFinite(verifiedMs)
      ? Math.max(0, Math.round((now.getTime() - verifiedMs) / (86400 * 1000)))
      : null;

    const flags = [];
    if (!masking.survives_masking) {
      flags.push({ code: "jargon_dependent", label: "Check without jargon", detail: masking.summary });
    } else if (
      raw.dejargoned_trials >= 5 &&
      acceptRate !== null &&
      raw.dejargoned_accepted / raw.dejargoned_trials < acceptRate * 0.75
    ) {
      flags.push({
        code: "jargon_lift_collapse",
        label: "Lift drops without jargon",
        detail: "Paired de-jargoned trials retained less than 75% of raw Tab acceptance lift.",
      });
    }

    let liftDelta = null;
    if (acceptRate !== null && baseAcceptRate !== null) {
      liftDelta = Number((acceptRate - baseAcceptRate).toFixed(3));
      if (trials >= 10 && Math.abs(liftDelta) <= 0.03) {
        flags.push({
          code: "advantage_flattened",
          label: "Advantage flattened",
          detail: `Tab acceptance is within 3% of the no-lens baseline across ${trials} paired trials.`,
        });
      }
    }
    let correctionDelta = null;
    if (correctionRate !== null && baseCorrectionRate !== null) {
      correctionDelta = Number((correctionRate - baseCorrectionRate).toFixed(3));
    }
    if (followups >= 5 && baseCorrectionRate !== null && correctionRate !== null && correctionRate > baseCorrectionRate + 0.05) {
      flags.push({
        code: "high_correction_rate",
        label: "Higher correction rate",
        detail: `Follow-up corrections (${Math.round(correctionRate * 100)}%) exceed baseline (${Math.round(baseCorrectionRate * 100)}%).`,
      });
    }
    if (ageDays !== null && ageDays > 180) {
      flags.push({
        code: "aging",
        label: "Due for review",
        detail: `Last verified ${ageDays} days ago (exceeds 180-day review cadence).`,
      });
    }

    entryMetrics[id] = {
      retrieved_count: raw.retrieved,
      attributed_count: raw.attributed,
      tab_accepted: raw.tab_accepted,
      ignored: raw.ignored,
      heavily_edited: raw.heavily_edited,
      mean_edit_ratio: meanEditRatio,
      paired_trials: trials,
      tab_acceptance_rate: acceptRate,
      followup_clean: raw.followup_clean,
      followup_corrected: raw.followup_corrected,
      followup_correction_rate: correctionRate,
      interleaving_lift_delta: liftDelta,
      correction_delta: correctionDelta,
      last_used_at: raw.last_used_at,
      age_days: ageDays,
      lexical_masking: masking,
      flags,
    };
  }

  const snapshot = {
    version: 1,
    generated_at: now.toISOString(),
    baseline: {
      suggestions: baseline.suggestions,
      tab_accepted: baseline.tab_accepted,
      ignored: baseline.ignored,
      paired_trials: baseTrials,
      tab_acceptance_rate: baseAcceptRate,
      followup_clean: baseline.followup_clean,
      followup_corrected: baseline.followup_corrected,
      followup_correction_rate: baseCorrectionRate,
    },
    entries: entryMetrics,
  };

  try {
    const dest = telemetryPath();
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
    NodeFS.renameSync(tmp, dest);
  } catch {
    /* Non-fatal: never interrupt suggestion generation. */
  }
  return snapshot;
}

let syncTimer = null;
let syncInFlight = false;
let syncQueued = false;

function pushTelemetryToAirAsync(snapshot) {
  const mode = String(process.env.AMBITION_DIRECTORY_SYNC_HOSTS || "auto").toLowerCase();
  if (mode === "none") return;
  const host = NodeOS.hostname().toLowerCase();
  if (!host.includes("pro")) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  const usageStats = readUsageStats();
  const payload = JSON.stringify({ telemetry: snapshot, usageStats });
  const remotePy = [
    "import json, os, sys",
    "from pathlib import Path",
    "data = json.loads(sys.stdin.read())",
    "rt = Path.home() / '.local/share/ambition-directory'",
    "rt.mkdir(parents=True, exist_ok=True, mode=0o700)",
    "def save(p, obj):",
    "    tmp = p.with_name('.' + p.name + f'.{os.getpid()}.tmp')",
    "    tmp.write_text(json.dumps(obj, indent=2) + '\\n', encoding='utf-8')",
    "    os.chmod(tmp, 0o600)",
    "    tmp.replace(p)",
    "save(rt / 'telemetry.json', data['telemetry'])",
    "if isinstance(data.get('usageStats'), dict):",
    "    save(rt / 'usage-stats.json', data['usageStats'])",
  ].join("\n");
  const b64 = Buffer.from(remotePy, "utf8").toString("base64");
  const remoteCmd = `python3 -c 'import base64;exec(base64.b64decode("${b64}"))'`;
  try {
    const child = NodeChildProcess.spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "air", remoteCmd],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(payload);
    child.on("close", () => {
      syncInFlight = false;
      if (syncQueued) {
        syncQueued = false;
        const fresh = materializeTelemetrySnapshot();
        pushTelemetryToAirAsync(fresh);
      }
    });
    child.on("error", () => {
      syncInFlight = false;
    });
    child.unref?.();
  } catch {
    syncInFlight = false;
  }
}

export function scheduleTelemetrySync(delayMs = 600) {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    const snap = materializeTelemetrySnapshot();
    pushTelemetryToAirAsync(snap);
  }, delayMs);
  syncTimer.unref?.();
}
