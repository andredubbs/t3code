// One standard for every suggestion, whoever wrote it: the background writer, a
// working agent, a saved offer or an upgraded draft. It reads what the message
// mainly asks for. It never grades length below the ceiling, vocabulary, layout
// or tone, because short plain ideas are often the best ones.
//
// A failure is a reason to rewrite, never to go quiet. Callers hand the reason
// back to the author once, then show the best text they have.

export const MAX_READABLE_CHARS = 1_900;

// "Now that X works, ..." or "Once Y lands, ..." sets the scene. The ask follows it.
const LEAD_IN =
  /^(?:now that|once|after|when|while|since|because|given(?: that)?|with|as|before|if|first|next|then|today|tonight|for now)\b[^.!?\n]{0,260}?,\s+(?=(?:please |now |then |first )?[a-z]+\b)/i;
const SOFT_START = /^(?:(?:please|now|then|first|next|also|just|ok(?:ay)?|let['’]?s|go ahead and|i want (?:you|us) to|i['’]d like (?:you|us) to|can you|could you)[,:]?\s+)+/i;

export function mainAsk(text) {
  let ask = String(text ?? "").trim().split(/(?<=[.!?])\s+|\n/)[0] ?? "";
  for (let i = 0; i < 2; i++) ask = ask.replace(LEAD_IN, "").replace(SOFT_START, "");
  return ask.trim();
}

// Finishing the current work. "Close the loop" and "land the idea" style phrases
// that go on to build something new are not chores, so look for the owed object.
const FINISH = /^(?:finish|complete|wrap up|close(?: out)?|land|merge|push|commit|clear|resume|continue|carry|take(?=[^.!?]*\bthrough\b)|get|bring|see|drive|execute|confirm|verify|re-?verify|recheck|double-check|re-?run|run|rerun|fix|repair|restore|leave|keep|stay|wait|hold|decide|drop|check)\b/i;
const OWED =
  /\b(?:remaining|leftover|left over|outstanding|unfinished|half-done|still[- ](?:open|pending|queued|running|unresolved|failing)|open (?:step|run|item|gap|hold|proof|completion|integration|post-merge|question|decision)s?|last (?:open )?(?:step|gap|piece|item|two|three|few)|pending|queued|in[- ]flight|stalled|stale|blocked|prerequisites?|final (?:receipt|step|check)|closeout|(?:concrete |open )?blockers|first (?:genuine |real )?(?:all-)?green|broken (?:\w+ )?(?:workflows?|routes?|tests?|checks?) first|landings?|merge train|land (?:test )?(?:run|queue|jobs?)|(?:PR|pull request) ?#?\d+|branch|worktree|rollout gap|(?:(?:\w+ ){0,3})gaps? (?:this|the|that) \w+ (?:just )?(?:exposed|found|showed)|(?:two|three|four|five|six|\d+) (?:open|live|truncated|failing|remaining|queued|held|real)\b)/i;
// Checking finished work is never an idea by itself.
const RECHECK = /^(?:independently |please )?(?:review and )?(?:re-?verify|verify|recheck|double-check|confirm|re-?run)\b/i;
const SHIP = /^(?:compose|cut|build|install|release|ship|merge|commit|push)\b[^.!?]{0,80}\b(?:next|updated|new|our|the) [^.!?]{0,60}\b(?:nightly|build|version|branch|module|candidate)\b/i;
const RETEST =
  /^(?:re-?run|run|execute|repeat|replay|confirm|verify|re-?verify|recheck|double-check|check|try|test|validate|prove)\b/i;
const PROBE =
  /\b(?:in shadow|shadow mode|offline|dry run|held-out|control arm|(?:steerability|treatment) arm|again|test|tests|drill|replay|experiment|comparison|check|checks|wave \d+|scorer|landed|reached main|proof \d)\b/i;
// "Use the 38 changes to find which ones we can verify" or "capture the comparisons" is the same chore with a softer verb.
const FIND_TO_VERIFY =
  /^(?:use|take|go through|review|audit|capture|collect)\b[^.!?]{0,160}\b(?:to (?:find|see|check) which|to (?:confirm|verify)|capture|screenshots?|dated proof)\b|^(?:capture|collect)\b[^.!?]{0,160}\b(?:comparisons?|crops?)\b/i;
const BUILDS =
  /\b(?:so that every|every (?:future|new|later)|for good|from now on|build|design|invent|replace|turn (?:it|them|this|that|the)|rip out|remove the need|never (?:have|need) to|without me)\b/i;

// Building something whose job is to stop, refuse or police other work.
const GUARD =
  /\b(?:gates?|gating|guards?|guardrails?|tripwires?|kill switch(?:es)?|lockouts?|approval step|fail[- ]closed|default-deny|promotion check|blocker rule|refusal path)\b|\bhas to pass before\b|\b(?:refuse|reject|veto|block)s?\b(?=[^.!?]{0,60}\b(?:any|every|until|unless|the (?:merge|land|deploy|release|run|start))\b)/i;
const GUARD_BODY =
  /\bimpossible to (?:ship|deploy|merge|release) past\b|\b(?:add|put|insert|wire|enforce|require)\s+(?:a |an |the )?(?:\w+\s+)?(?:check|gate|guard|guardrail|blocker|lock|lockout|rule)\b[^.!?]{0,120}\b(?:before|until|unless)\s+(?:a |an |the |any )?(?:\w+\s+)?(?:deploy|ship|merge|release|rollout)\b/i;
const GUARD_REMOVAL =
  /\b(?:remove|removing|delete|rip out|kill|drop|strip|retire|disabl(?:e|es|ed|ing)|turn(?:s|ed|ing)? off|get rid of|stop (?:adding|building)|without (?:a |any )?|no more|instead of (?:a |another )?|end)\b[^.!?]{0,60}\b(?:gate|gating|guard|guardrail|blocker|lock|approval|check)/i;
const ASKED_FOR_GUARD =
  /\b(?:gate|gates|guard|guards|guardrail|enforce\w*|block (?:it|them|any|every)|refuse|fail[- ]closed|make sure (?:it|this|that) (?:can(?:no|['’])t|never)|lock (?:it|this|down)|permission|approval|security|privacy|contract)\b/i;

const STOCK =
  /^(?:build|make|create) (?:me )?(?:the|a) (?:thing|system) that\b|\b(?:the deciding choice is|what makes this excellent|the hard (?:part|call) is|you['’]ll see it working when)\b/i;

const REASONS = {
  leftover:
    "It mainly asks to finish, land, rerun or check work that is already owed. Assume that is done. Ask for the bigger result it makes possible, across every case like it.",
  guard:
    "It proposes a new gate, guard or refusal nobody asked for. Remove what causes the problem, or make the right result happen by itself.",
  stock: "It uses a stock phrase. Name the actual thing in plain words from the first sentence.",
  too_long: `It runs past ${MAX_READABLE_CHARS} characters. Keep the one idea and how it works, and cut the rest.`,
};

/**
 * @param {string} text
 * @param {{ goal?: string, originalGoal?: string, advisory?: boolean, ownDraft?: boolean }} [context]
 * @returns {{ ok: boolean, failures: string[], reason: string }}
 */
export function checkSuggestion(text, context = {}) {
  const value = String(text ?? "").trim();
  const ask = mainAsk(value);
  const said = [context.goal, context.originalGoal].filter(Boolean).join("\n");
  const failures = [];
  // A person may ask to finish something. Only a suggestion can be lazy.
  if (!context.ownDraft && !context.advisory && !ask.endsWith("?") && !BUILDS.test(ask)) {
    if ((FINISH.test(ask) && OWED.test(ask)) || RECHECK.test(ask) || SHIP.test(ask) || (RETEST.test(ask) && PROBE.test(ask)) || FIND_TO_VERIFY.test(ask))
      failures.push("leftover");
  }
  const bodyGuard =
    !ASKED_FOR_GUARD.test(said) &&
    value.split(/(?<=[.!?])\s+|\n/).some((s) => GUARD_BODY.test(s) && !GUARD_REMOVAL.test(s));
  if ((GUARD.test(ask) && !GUARD_REMOVAL.test(ask) && !ASKED_FOR_GUARD.test(said)) || bodyGuard)
    failures.push("guard");
  if (STOCK.test(value)) failures.push("stock");
  if (value.length > MAX_READABLE_CHARS && !(context.ownDraft && said.length > MAX_READABLE_CHARS / 2))
    failures.push("too_long");
  return { ok: failures.length === 0, failures, reason: failures.map((f) => REASONS[f]).join(" ") };
}

/** Pick the best text on hand: fewest failures, earliest wins a tie. Never empty if any exists. */
export function bestSuggestion(candidates, context = {}) {
  let best = null;
  for (const text of candidates) {
    if (!text) continue;
    const verdict = checkSuggestion(text, context);
    if (!best || verdict.failures.length < best.failures.length) best = { text, ...verdict };
  }
  return best;
}
