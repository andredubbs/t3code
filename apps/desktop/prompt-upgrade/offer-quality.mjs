const PIVOT_TRIGGER_RE = /\b(?:why did you add (?:this|that) to (?:the )?(?:\w+\s+){0,2}(?:website|dashboard|ui|panel)|don['’]t run (?:the )?(?:\w+\s+){0,2}(?:iphone|phone)\s+tap|leave (?:the )?(?:\w+\s+){0,2}(?:iphone|phone)\s+tap alone|keep (?:the )?(?:\w+\s+){0,2}experiment closed|drop (?:that|it|the)|forget (?:that|it)|wrong approach|change direction|no longer want|stop doing (?:this|that)|stop using|pivot|instead of (?:a |the )?(?:\w+\s+){0,2}(?:dashboard|website|panel|widget|phone tap|iphone tap|browser automation))\b/i;
const SURFACE_RULES = [
  ["dashboard", /\b(?:website|dashboard|panel|widget|ui card|activity tab|show .* in estate work)\b/i, /\b(?:website|dashboard|panel|widget|ui card|activity tab)\b/i],
  ["phone_tap", /\b(?:iphone|phone)\s+tap|touching the phone would teach|phone adds nothing|leave .* phone .* alone/i, /\b(?:tap (?:on|the) (?:iphone|phone)|run (?:the )?(?:iphone|phone) tap|use (?:the )?phone to tap)\b/i],
  ["browser_automation", /\bbrowser automation.*(?:obnoxious|annoying|stop|avoid|don['’]t)|stop using browser automation/i, /\bbrowser automation\b|\bautomate (?:the )?browser\b/i],
];

export function detectPivot(messages) {
  let pivoted = false;
  const dropSurfaces = new Set();
  let matchedTurn = "";
  for (const raw of Array.isArray(messages) ? messages : []) {
    const sample = String(raw || "");
    if (!sample) continue;
    const isPivot = PIVOT_TRIGGER_RE.test(sample);
    if (isPivot) {
      pivoted = true;
      matchedTurn = sample.slice(0, 160);
    }
    for (const [surface, triggerRe] of SURFACE_RULES) {
      if ((isPivot && triggerRe.test(sample)) || (surface === "browser_automation" && triggerRe.test(sample))) {
        pivoted = true;
        dropSurfaces.add(surface);
        if (!matchedTurn) matchedTurn = sample.slice(0, 160);
      }
    }
  }
  return { pivoted, dropSurfaces: [...dropSurfaces].sort(), matchedTurn };
}

export function filterPivotedSuggestions(options, pivotState) {
  const dropped = new Set(pivotState?.dropSurfaces || []);
  if (!dropped.size || !Array.isArray(options)) return Array.isArray(options) ? options : [];
  return options.filter((item) => {
    const text = String(item?.text || "");
    for (const [surface, , pitchRe] of SURFACE_RULES) {
      if (dropped.has(surface) && pitchRe.test(text)) return false;
    }
    return true;
  });
}

// Convergence lock: active bugfix, outage, blocked-release, or frustrated
// delivery threads must converge on shipping the fix rather than detouring
// into multi-hour external academic research loops.
const CONVERGENCE_SIGNAL =
  /\b(?:still (?:broken|not live|not showing|failing|doesn['’]t work|don['’]t work|stuck|blocked|pinned)|not showing|nothing here|finish it|what (?:are you|is) waiting|taking (?:so|too) long|need (?:them|this|it) live|make (?:it|them) live|ship (?:it|now|today)|unblock|outage|timed? out|503|aborted|crash(?:ed|ing)?|broken|bugfix|hotfix|not working|doesn['’]t work|can['’]t even type|latency bug|rollback|frozen)\b/i;
const EXPLICIT_RESEARCH_ASK =
  /\b(?:research loop|superloop|external research|literature|papers?|studies|investigate .{1,40}\b(?:work|library|method|paper)|compare competing|borrow a mechanism)\b/i;
const OPEN_STRATEGIC_SIGNAL =
  /\b(?:scale|across (?:the|our) estate|estate[- ]wide|reimagine|redesign|rethink|invent|new (?:feature|capability|workflow|system))\b/i;

export function isConvergenceContext(input) {
  if (!input || input.advisory) return false;
  const text = [input.draft, input.goal, input.originalGoal, ...(input.quotedFeedback ?? [])]
    .filter(Boolean)
    .join(" ");
  if (EXPLICIT_RESEARCH_ASK.test(text)) return false;
  if (input.turnKind === "failed_run") return true;
  if (CONVERGENCE_SIGNAL.test(text)) return true;
  if (input.turnKind === "frustrated_correction" && !OPEN_STRATEGIC_SIGNAL.test(text)) return true;
  const recentUsers = (input.threadArc ?? input.history ?? [])
    .filter((m) => m?.role === "user")
    .slice(-2)
    .map((m) => m.text || "")
    .join(" ");
  return CONVERGENCE_SIGNAL.test(recentUsers) && !EXPLICIT_RESEARCH_ASK.test(recentUsers);
}

export function limitedBrief(input) {
  return /\b(?:one sentence|briefly|keep (?:it|this) short|typo|only change|no (?:external )?research|offline only|do not browse|no web|just rename)\b/i.test(input.goal ?? "");
}

export function developed(text, input) {
  if (limitedBrief(input)) return true;
  const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim());
  if (input?.advisory || input?.turnKind === "question_advice") {
    return text.trim().length >= 140 &&
      paragraphs.length >= 1 &&
      text.includes("?");
  }
  if (isConvergenceContext(input)) {
    return paragraphs.length >= 2 &&
      text.trim().length >= 220 &&
      /\b(?:root cause|eliminat\w*|remov\w*|decoupl\w*|unblock\w*|fix|repair|replace|consolidat\w*|prevent\w*|durab\w*|contract|parity|fast-?path|timeout|live)\b/i.test(text) &&
      /\b(?:verif\w*|live|destination|end-?to-?end|real|measur\w*|confirm\w*|next cycle|recur\w*|replay)\b/i.test(text);
  }
  return paragraphs.length >= 4 &&
    /\b(?:research|superloop|primary sources|literature|studies|papers)\b/i.test(text) &&
    /\b(?:compare\w*|competing|alternatives?|against|versus|outperform\w*|tradeoffs?)\b/i.test(text) &&
    /\b(?:hill[- ]?climb\w*|iterat\w*|experiment\w*|unseen|held[- ]out|refine\w*)\b/i.test(text);
}
