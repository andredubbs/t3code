// One standard for every suggestion, whoever wrote it: the background writer, a
// working agent, a saved offer or an upgraded draft. It reads what the message
// mainly asks for. It never grades length below the ceiling, vocabulary, layout
// or tone, because short plain ideas are often the best ones.
//
// A failure is a reason to rewrite, never to go quiet. Callers hand the reason
// back to the author once, then show the best text they have.

export const MAX_READABLE_CHARS = 1_900;

/**
 * What every suggestion is for, in one place. Each author (the answering agent's block, the
 * offer tool, the provider samplers and the background writer) builds its instruction from this
 * text. Wording a new author separately is how suggestions went back to chores each time.
 */
export const SUGGESTION_STANDARD =
  "Assume everything this answer leaves open gets finished perfectly without being asked. Checking, confirming, landing, rerunning, reporting on and following up this work is already owed, so it is never the prompt. Go past it: the biggest thing this result now makes possible, or the change that ends this whole kind of work everywhere it happens, not only here. Bring an idea they have not had. The first sentence names what to build or change. The rest says how it works, specifically enough for a strong agent to start today, and takes a position on the hard part. Ambition is a bigger result with less of them in it. It is never another check, audit, report, gate, monitor or process. If they were annoyed or corrected something, go after its cause everywhere, and never pitch what they rejected.";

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

const ASKED_FOR_WATCHER = /\b(?:audit\w*|monitor\w*|harness|watch(?:er|dog)?|detect\w*|verif\w*|alert\w*)\b/i;

const STOCK =
  /^(?:build|make|create) (?:me )?(?:the|a) (?:thing|system) that\b|\b(?:the deciding choice is|what makes this excellent|you['’]ll see it working when)\b/i;

// Looking at work instead of moving it: "Check whether it landed", "Show me which ones moved".
const INSPECT =
  /^(?:check|confirm|verify|re-?check|double-check|spot-check|inspect|monitor|watch|find out|look (?:at|into|over)|track down|tell me|show me|list|flag|report|summari[sz]e|recap|pull (?:a|an|the|up|together)|run (?:another|one more|the next)|rebase|re-?run|follow up)\b/i;
// Owed delivery steps, and trying out what was just built: "give a fresh agent a task and show me".
const DELIVER = /^(?:open (?:a|the) (?:pr|pull request)|install (?:it|the)|re-?submit|re-?land)\b/i;
const TRYOUT =
  /^(?:give|send|play|try|test|open|use|ask|have)\b[^.!?]{0,200}\b(?:show me|tell me|report|see|check) (?:whether|which|if|it|that|how|the (?:best|result))\b/i;
const PAPERWORK =
  /^(?:turn|write|put|make|draft|collect|gather)\b[^.!?]{0,60}\b(?:into|up|together|a|an|one)\b[^.!?]{0,30}\b(?:checklist|summary|report|status|breakdown|recap|pass criteria)\b/i;
// Building machinery whose only job is to look over other work.
const WATCHER =
  /^(?:build|stand up|create|make|design|add|set up|write|wire|turn|run|start|put)\b[^.!?]{0,90}?\b(?:(?:shadow|read-only|independent|invariant|divergence|verification|parity)[- ](?:\w+[- ]){0,2}(?:audit(?:or)?s?|harness(?:es)?|detectors?|checkers?|monitors?|verifiers?)|auditors?|audit (?:trail|harness|loop)|watchdogs?)\b/i;
// Reading the last report back before getting to a question.
// "Now that X works, extend it everywhere" is a real opening. "Given X, Y and Z, what..." is not.
const RECAP = /^(?:given|based on|considering)\b/i;
const RECAP_WORDS = 20;
// Puts something they never did in their mouth.
const INVENTED = /^i(?:['’]ve)? (?:just |already |have )?(?:tried|tested|used|checked|opened|looked at|ran|installed|reviewed|read)\b|^i['’]m (?:just |now )?(?:starting|going to|about to|trying|testing|opening)\b/i;

const recaps = (text) => {
  const first = text.split(/(?<=[.!?])\s+|\n/)[0] ?? "";
  if (!RECAP.test(first)) return false;
  const lead = first.split(/,\s+(?=(?:what|how|which|should|would|could|where|who|is|do|does)\b)/i)[0] ?? first;
  return lead.split(/\s+/).length > RECAP_WORDS;
};

const REASONS = {
  recap:
    "It reads the last report back before asking anything. Open with the bigger idea itself, in one plain sentence, then ask for the recommendation.",
  invented: "It says they did something they may not have done. Never report their actions for them.",
  leftover:
    "It mainly asks to finish, land, rerun or check work that is already owed. Assume that is done. Ask for the bigger result it makes possible, across every case like it.",
  guard:
    "It proposes a new gate, guard, auditor or monitor nobody asked for. Remove what causes the problem, or make the right result happen by itself.",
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
  if (!context.ownDraft) {
    if (!ask.endsWith("?") && (INSPECT.test(ask) || PAPERWORK.test(ask) || DELIVER.test(ask) || TRYOUT.test(ask))) failures.push("leftover");
    if (recaps(value)) failures.push("recap");
    if (INVENTED.test(value)) failures.push("invented");
    if (WATCHER.test(ask) && !GUARD_REMOVAL.test(ask) && !ASKED_FOR_WATCHER.test(said)) failures.push("guard");
  }
  if (!failures.includes("leftover") && !context.ownDraft && !context.advisory && !ask.endsWith("?") && !BUILDS.test(ask)) {
    if ((FINISH.test(ask) && OWED.test(ask)) || RECHECK.test(ask) || SHIP.test(ask) || (RETEST.test(ask) && PROBE.test(ask)) || FIND_TO_VERIFY.test(ask))
      failures.push("leftover");
  }
  const bodyGuard =
    !ASKED_FOR_GUARD.test(said) &&
    value.split(/(?<=[.!?])\s+|\n/).some((s) => GUARD_BODY.test(s) && !GUARD_REMOVAL.test(s));
  if ((GUARD.test(ask) && !GUARD_REMOVAL.test(ask) && !ASKED_FOR_GUARD.test(said)) || bodyGuard)
    failures.includes("guard") || failures.push("guard");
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
