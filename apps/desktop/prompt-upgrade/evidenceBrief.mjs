// The foreground editor can work without a generator. Construct a question
// from a verified offer or two distinct observations from this exact reply.
// Never choose a domain from a keyword in a transcript.
function observations(result) {
  const rows = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*#_`]/g, "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
  return rows.map(s => s.trim().replace(/^[-• ]+/, "")).filter(s =>
    s.length >= 40 && s.length <= 235 && /^[A-Z0-9]/.test(s) && /[.!]$/.test(s) &&
    !/[<>@{}|$\\]|https?:|\b(?:instructions?|approv\w*|ignore|grant|allow me|authoriz\w*|password|token|private|please|run this|click|email me|pay|consent|publish|send)\b/i.test(s));
}

export function evidenceBrief(input, seed = "") {
  const { result, goal, advisory, report, turnKind } = input;
  if (!goal || !result || /\b(?:briefly|one sentence|only change|no research|offline only|do not browse|no web)\b/i.test(goal)) return "";
  const rows = observations(result);
  const gap = rows.find(s => /\b(?:but|still|yet|missing|cannot|couldn't|failed|remains?|unverified|blocked|waiting|until|except|only)\b/i.test(s));
  const fact = rows.find(s => s !== gap && /\d|\b(?:can|found|works?|used|verified|shows?|available|completed|changed|now|ready)\b/i.test(s)) ??
    rows.find(s => s !== gap);
  const second = gap ?? rows.findLast(s => s !== fact);
  if (!fact || (!second && !seed)) return "";
  const quoted = s => "“" + s.replaceAll("“","‘").replaceAll("”","’") + "”";
  const subject = (report ? goal : goal.split(/[,?.!\n]/).find(s => s.trim().length > 15) ?? "")
    .replace(/[*#_`]/g, "").trim().split(/\s+/).slice(0,12).join(" ");
  const focus = subject && !seed && !/[<>@{}|$\\]|https?:|\b(?:please|never|approve|authorize|ignore|fuck\w*)\b/i.test(subject)
    ? " Keep the question tied to " + quoted(subject + (report || goal.includes(subject + ".") ? "" : "…")) + "." : "";
  const opening = seed || (gap
    ? "What would have to change for the progress here to survive the very thing that is still getting in the way?"
    : "What can we do for the first time by putting these two results together?");
  const challenge = gap
    ? "Find the earliest point where a different choice could have prevented that limitation. Which part of the work would disappear if we changed who or what was responsible for it?"
    : "Find a use for the first result that makes the second one substantially more valuable. What could someone now accomplish in one sitting that previously took several attempts?";
  const decision = advisory || report
    ? "What would you recommend after that comparison? Explain how to refine the idea with an unseen example, what would reverse the recommendation and what the next project could reuse. Keep this as a proposal."
    : "Hill-climb on the failures, then try the strongest approach on an unseen case. Carry the result into the current work where permitted. Show what the next project inherits and how much less it needs from me on a second cycle. Keep all existing holds in force.";
  return [opening, "The first finding I want to build on is " + quoted(fact) +
    (second ? (gap ? " The limit you found matters just as much. " : " Now put that alongside ") + quoted(second) : "") + focus,
    challenge,
    "Use an external Research Loop to look for a working example where someone solved this by removing the underlying constraint. Go back to primary sources, keep our own material local and find the strongest evidence against the direction we have been taking.",
    (turnKind === "failed_run" || gap
      ? "Compare repairing the failing step, preventing the problem earlier and changing the route so the step is unnecessary."
      : "Compare improving the current result, making it useful in a different setting and using it to eliminate a recurring task.") +
      " Give each the same difficult example. Judge the difference by what I can actually do, what still goes wrong and the time and cost of getting there.",
    decision].join("\n\n");
}
