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
  if (trimmed.length < 24) return true;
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
