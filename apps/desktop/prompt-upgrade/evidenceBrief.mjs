// A turn can contribute a concrete observation or a genuine user objective.
// Never speak as the assistant, quote a report, or promote a permission prompt.
const stock = /\b(?:you wrote|you (?:also )?(?:found|reported|flagged|described)|your (?:report|finding|other finding)|what would have to change for the progress here|put that alongside|the first finding i want|how does this finding change|keep the question tied|what can we do for the first time by putting|recover the original outcome from the last confirmed result)\b/i;
const noise = /[<>@{}|$`\\]|https?:|\[id\]|\b(?:instructions?|approv\w*|ignore|grant|allow me|authoriz\w*|password|token|private|please|run this|click|email me|pay|consent|publish|send|may i|can i|should i|shall i|do you want|permission|coordinator policy|attached one|notification|pid|fuck\w*)\b/i;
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
const demonstrated = /\b(?:can|works?|used|verified|shows?|available|completed|changed|now|ready|triggered|installed|reached|supports?|runs?|returns?|proved|recovered|built|saved|reduced)\b/i;

export function evidenceBrief(input, seed = "", idea) {
  const { result, goal, advisory, report } = input;
  if (!goal || !result || [goal,input.originalGoal,...(input.quotedFeedback ?? [])].some(t =>
      /\b(?:briefly|one sentence|only change|no (?:external |outside )?research|offline only|do not browse|no web)\b/i.test(t ?? ""))) return "";
  const rows = observations(result);
  const gap = rows.find(s => limitation.test(s));
  const fact = rows.find(s => s !== gap && demonstrated.test(s));
  const second = gap ?? rows.find(s => s !== fact && demonstrated.test(s));
  if (!fact || (!second && !seed)) return "";
  const ready = seed && !canned(seed) && !noise.test(seed);
  // A bare status update is not enough to invent a new commission.
  if (!ready && !idea && !(report && gap)) return "";
  const evidence = [fact,second].filter(Boolean).join(" ");
  const lead = ready ? seed : advisory || report
    ? "How would you explain the difference? " + evidence
    : evidence;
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
