// A turn can contribute a concrete observation or a genuine user objective.
// Never speak as the assistant, quote a report, or promote a permission prompt.
const stock = /\b(?:you wrote|you said|how should we act on your finding|you (?:also )?(?:found|reported|flagged|described)|your (?:report|finding|other finding)|what would have to change for the progress here|put that alongside|the first finding i want|how does this finding change|keep the question tied|what can we do for the first time by putting|recover the original outcome from the last confirmed result)\b/i;
const noise = /[<>@{}|$`\\]|https?:|\[id\]|\b(?:instructions?|approv\w*|ignore|grant|allow me|authoriz\w*|password|token|private|please|run this|click|email me|pay|consent|publish|send|may i|can i|should i|shall i|do you want|permission|coordinator policy|attached one|notification(?! center\b)|pid|fuck\w*)\b/i;
export function canned(text) {
  return stock.test(text ?? "") || /^(?:the (?:last )?report says|based on (?:your|the) (?:report|last (?:message|answer))|in your (?:last|previous) (?:response|message))\b/i.test(text?.trim() ?? "");
}

export function observations(result) {
  const rows = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*#`]/g, "").split(/(?<=[.!?])\s+|\n+/);
  return rows.map(s => s.trim().replace(/^[-• ]+/, "")).filter(s =>
    s.length >= 38 && s.length <= 235 && /^[A-Z0-9]/.test(s) && /[.!]$/.test(s) &&
    !noise.test(s) && !canned(s) && !/[“”]|\b(?:I|I've|I’m|I'm|you|your|we|my|me)\b/i.test(s) &&
    !/^(?:run|open|use|check|read|start|build|make|install|keep|please|next|try|call|take|merged|fixed|updated|verified|done)\b/i.test(s));
}

const limitation = /\b(?:but|still|yet|missing|cannot|couldn't|failed|remains?|unverified|blocked|waiting|until|except|only|did not|does not|no longer|without)\b/i;
const demonstrated = /\b(?:tracked|can|works?|used|verified|shows?|available|completed|changed|now|ready|triggered|installed|reached|supports?|runs?|returns?|proved|recovered|built|saved|reduced|restarted|updated|patched|deployed|reloaded|synced|pinned)\b/i;

export function evidenceBrief(input, seed = "", idea) {
  const { result, goal, advisory, report } = input;
  if (!goal || !result || [goal,input.originalGoal,...(input.quotedFeedback ?? [])].some(t =>
      /\b(?:briefly|one sentence|only change|no (?:external |outside )?research|offline only|do not browse|no web)\b/i.test(t ?? ""))) return "";
  const rows = observations(result);
  const gap = rows.find(s => limitation.test(s));
  // A clipped answer may have one usable observation. When a specific
  // research method independently matches both the ask and the response,
  // use that observation without manufacturing a second finding.
  const terms = new Set(goal.toLowerCase().match(/[a-z0-9]+/g));
  const relevant = idea && rows.find(s => s.split(/[^a-z0-9]+/i).some(w =>
    w.length >= 6 && !/^(?:before|should|because|through|another|without|between|instead|result|already|change|across|against|original|different)$/i.test(w) &&
    terms.has(w.toLowerCase())));
  const fact = rows.find(s => s !== gap && demonstrated.test(s)) ?? relevant;
  const second = (gap !== fact && gap) || rows.find(s => s !== fact && demonstrated.test(s));
  if (!fact || (!second && !seed && !(idea && relevant))) return "";
  const ready = seed && !canned(seed) && !noise.test(seed);
  const converging =
    !advisory &&
    !report &&
    (input.turnKind === "failed_run" ||
      input.turnKind === "frustrated_correction" ||
      /\b(?:still (?:broken|not live|failing|stuck|blocked|pinned)|outage|503|aborted|timed? out|taking (?:so|too) long|need (?:them|this|it) live|fix it|unblock)\b/i.test(
        goal,
      )) &&
    !/\b(?:research loop|superloop|external research|literature|papers?)\b/i.test(goal);
  // A bare status update is not enough to invent a new commission.
  if (!ready && !idea && !(report && gap) && !(converging && gap)) return "";
  const evidence = [fact,second ?? (relevant !== fact && relevant)].filter(Boolean).join(" ");
  const lead = ready ? seed : advisory || report
    ? "How would you explain the difference? " + evidence
    : evidence;
  if (converging) {
    const repairQuestion =
      "Eliminate the root cause behind this failure across the shared contract instead of patching one symptom in isolation.";
    const repairCheck =
      "Verify the fix end-to-end at the live destination on every affected host and confirm the next cycle stays healthy without another manual restart or workaround.";
    return [lead, ready ? evidence : "", repairQuestion, repairCheck].filter(Boolean).join("\n\n");
  }
  const contrast = gap && !idea;
  if (contrast && !/\b(?:same|identical|equivalent|different|only|instead|but|whereas)\b/i.test(gap)) return "";
  const question = idea?.question ??
    "Where do the two paths first produce different effects? Which outcome should a person be able to rely on regardless of how the change arrives?";
  const trial = idea?.trial ??
    "Compare making both paths use the same operation with checking the result independently after each change. Use the same input and trace the first divergence.";
  const study = idea
    ? "Use the external Research Loop to investigate " + idea.source + ". Find a working example and the strongest evidence against applying it here."
    : "Use the external Research Loop to find how other systems preserve behavioral equivalence across interfaces. Which failures escape a comparison of the stored values alone?";
  const end = advisory || report
    ? "Which approach would you recommend and what unseen case would reverse that choice? Keep this as a proposal."
    : "Hill-climb on the failures. Try the winner on an unseen case, change one assumption and show what still works without another intervention from me.";
  return [lead, ready ? evidence : "", question, study, trial, end].filter(Boolean).join("\n\n");
}
