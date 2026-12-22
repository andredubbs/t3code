import { MAX_DRAFT_CHARS, MAX_SUGGESTION_CHARS, addedRestriction, isolatedBatch, switchesObjective } from "./client-guard.mjs";
import { unquotedLimit } from "./limits.mjs";
// A question can sit next to an explicit instruction. A restriction on
// spending or launch is not a restriction on all independent delivery.
function requestsDelivery(draft) {
  const text = draft.replace(/“[^”]*”|"[^"]*"|`[^`]*`/gu, " ");
  return /(?:^|[.!?;]\s+|\b(?:and then|then|also)\s+)(?:please |now )?(?:implement|fix|repair|deliver|build|redesign|create|integrate|replace|automate|finish|ship)\s+(?!(?:a |the )?(?:plan|proposal|recommendation|review)\b)/im.test(text)
    && !/\b(?:advi(?:ce|sory) only|review only|ideas only|read[- ]only|no changes|do not (?:implement|make changes)|don['’]t (?:implement|make changes))\b/i.test(text);
}

export function asksForOptions(draft) {
  return (
    !requestsDelivery(draft) &&
    /^\s*(?:what|which)\b[^.!?\n]{0,220}\b(?:can|could|would|should) (?:we|you|i)\b/i.test(draft) &&
    !/\b(?:then|also|and) (?:go ahead and )?(?:make (?:those|these) changes|implement|deploy|ship|apply|fix|build)\b/i.test(
      draft,
    )
  );
}

// An implementation verb does not imply a release. Match action clauses,
// allowing reports about deployments, hyphenated tool names (ios-ship),
// and explicit negative boundaries.
// A prohibition list ("Don't implement, deploy or change anything") names a
// release only to forbid it.
function releaseInstructionMatch(value) {
  value = value.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "");
  const release =
    /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|to go ahead and)\s+)(?:go ahead and |please |then )?(?<!-)(?:deploy|publish|ship|(?:re[- ]?enable|resume|unpause|turn (?:back )?on) (?:the )?(?:auto[- ]?ship|automatic (?:releases?|deployments?))|push (?:it |this |the changes )?to production|take (?:it|this) live|roll (?:it |this )?out)\b/gim;
  for (const match of value.matchAll(release)) {
    const clause = value.slice(0, match.index + match[0].length).split(/[.!?;:\n]/).pop();
    if (!/\b(?:don['’]t|do not|never|without|not|no)\b/i.test(clause)) return match[0].trim();
  }
  return null;
}
export function releaseInstruction(value) {
  return releaseInstructionMatch(value) !== null;
}

// Never let the editor invent a brevity cap the user did not ask for.
function asksForBrevity(value) {
  return /\b(?:(?:short|brief|concise|quick) (?:answer|response|reply|verdict)|keep (?:it|this|(?:your|the) (?:answer|reply|response|verdict|recommendation)) (?:short|brief|concise)|be brief|briefly|in \d{1,3} (?:words?|sentences?|bullets?|lines?)|under \d{1,3} (?:words?|characters?)|one[- ](?:line|sentence|paragraph)(?!\s+(?:checks?|probes?|commands?|changes?|fix(?:es)?|patch(?:es)?|scripts?|inputs?|fields?|diffs?|labels?|summaries|descriptions?)\b)|tldr|tl;dr)\b/i.test(
    value,
  );
}

// Caps on the executing agent's reply that the editor might invent. "Briefly"
// and "one sentence" also describe ordinary behavior ("say briefly why", "an
// idea in one sentence"), and UI/data field caps ("under 60 characters" for a
// tooltip/title, "in 2 lines" for a card) are product specs rather than reply
// caps. A cap the user already wrote in this thread is theirs to keep.
const replyCap =
  /\b(?:(?:short|brief|concise|quick) (?:answer|response|reply|verdict)|keep (?:it|this|(?:your|the) (?:answer|reply|response|verdict|recommendation)) (?:short|brief|concise)|be brief|(?:reply|respond|answer|summarize|explain|write (?:your|the) (?:answer|reply|response|summary)) in \d{1,3} (?:words?|sentences?|bullets?|lines?)|(?:reply|respond|answer|keep (?:it|your (?:answer|reply|response))) under \d{1,3} (?:words?|characters?)|tldr|tl;dr)\b/gi;
function inventedReplyCapMatch(draft, text, said) {
  const own = (draft + "\n" + said).toLowerCase();
  for (const m of text.matchAll(replyCap)) {
    if (!own.includes(m[0].toLowerCase())) return m[0];
  }
  return null;
}

// A paid choice and a factual pricing lookup have different deliverables.
export function asksForPaidDecision(draft) {
  if (requestsDelivery(draft) || /^\s*(?:rewrite|translate|quote|proofread|correct|rephrase)\b/i.test(draft)) return false;
  return /\b(?:should|would|do|could) (?:I|we|you) (?:really |actually )?(?:subscribe|pay|buy|purchase|renew|upgrade to (?:pro|premium|paid)|keep paying)\b|\bworth (?:paying|buying|subscribing|renewing)\b/i.test(draft) ||
    (/\b(?:subscription|paid (?:plan|tier|version)|membership|premium plan)\b/i.test(draft) &&
     /\b(?:worth|recommend|whether to|make sense for|should (?:I|we))\b/i.test(draft));
}

function preservesPaidDecision(draft, text) {
  if (!asksForPaidDecision(draft)) return true;
  // Keep the choice with the owner, even if the model recommends paying.
  const addedPurchase = /(?:^|[.!?;:,\n]\s*|\b(?:then|also|and|go ahead and)\s+)(?:please )?(?:subscribe (?:me|us)|sign (?:me|us) up|buy (?:this|it|the)|(?:start|activate|begin) (?:a |the |my )?(?:free )?trial|purchase (?:it|the)|pay for (?:it|the))\b/im;
  // A list of prohibitions is common in read-only briefs. Strip only a
  // recognized negative list, never a later instruction in another clause.
  const directives = text.replace(
    /\b(?:do not|don['’]t|never) (?:sign (?:me |us )?up|subscribe(?: me| us)?|log in|pay|buy (?:it|anything)|enter payment details)(?:,? (?:or |and )?(?:(?:start|activate|begin) (?:a |the |my )?(?:free )?trial|sign (?:me|us) up|pay|buy (?:it|anything)|subscribe(?: me| us)?))+/gi,
    " ",
  );
  if (addedPurchase.test(directives)) return false;

  // A price somewhere in the brief plus an unrelated recommendation doesn't
  // preserve a decision. Look for a choice linked to what the user would buy.
  const choice = /\b(?:should (?:I|we)|would you|whether (?:I|we)(?: should)?|whether to|recommend(?: that (?:I|we))?|makes? sense to|better off|worth)\s+(?:(?:really|actually|still|not|keeping|going)\s+){0,2}(?:subscrib\w*|pay\w*|renew\w*|buy\w*|purchas\w*|upgrad\w*|switch\w*|keep paying|sign\w* up|skip\w*|cancel\w*|get (?:the |a )?(?:paid|premium))\b/i;
  if (choice.test(text)) return true;
  const subject = /\b(?:subscrib\w*|subscription\w*|pay|paying|paid|renew\w*|buy\w*|purchas\w*|upgrade|membership|cost\w*|price|plan|tier|premium|money|free version)\b/i;
  const verdict = /\b(?:recommendations?|verdict|worth|make (?:a |the )?call|yes or no|choose between|better off|makes? sense|justify|justifies|buy or skip|subscribe or skip|subscribe, skip|recommend (?:the |a )?(?:free|paid|premium|subscription))\b/i;
  return subject.test(text) && verdict.test(text);
}

function releaseProhibited(value) {
  return /\b(?:don['’]t|do not|never|without|no)\s+(?:\w+\s+){0,3}(?:deploy(?:ing)?|publish(?:ing)?|ship(?:ping)?|(?:re[- ]?enable|resume|unpause|turn (?:back )?on) (?:the )?(?:auto[- ]?ship|automatic (?:releases?|deployments?))|push(?:ing)? (?:it |this |the changes )?to production|tak(?:e|ing) (?:it|this) live|roll(?:ing)? (?:it |this )?out)\b/i.test(
    value,
  );
}

function releaseAuthorizedInHistory(said) {
  if (!said) return false;
  const re =
    /\b(?:deploy(?:s|ing)?|publish(?:es|ing)?|ship(?:s|ping)?|push(?:es|ing)? (?:it |this |the changes )?to production|take (?:it|this) live|roll(?:s|ing)? (?:it |this )?out)\b/gi;
  for (const match of said.matchAll(re)) {
    const clause = said.slice(0, match.index + match[0].length).split(/[.!?;:\n]/).pop();
    if (!/\b(?:don['’]t|do not|never|without|not|no)\b/i.test(clause)) return true;
  }
  return false;
}

// Reject unrequested blanket pauses, not warnings about individual actions.
// A report that something was "never verified" conveys no such instruction.
function inventedPause(text, source) {
  const pause = /(?:^|[.!?]\s+|\n)(?:please )?(?:keep the earlier restrictions on this task in force|i want to (?:agree|approve|sign off on) (?:the |this )?(?:direction|approach|plan) first|(?:stop and )?wait for my (?:approval|go-ahead|confirmation) before (?:continuing|doing anything(?: else)?|proceeding|making any changes))\b/i;
  const hit = text.match(pause);
  if (!hit || /\b(?:wait for (?:me|my)|(?:my|need|requires?) (?:approval|confirmation|go-ahead)|check with me|ask me first|(?:i|we) (?:want to )?(?:agree|approve|sign off)|keep (?:the )?(?:earlier |previous )?restrictions)\b/i.test(source)) return null;
  return hit[0].trim();
}

// A suggestion is never consent. Fail closed on the scope errors seen in replay.
// Returns `{ rule, matched }` so diagnostics and t3-upgrade-doctor can name the
// exact rule and matched text in one step.
// Credits can be included or promotional. Preserve the user's units and
// allow questions about utilization without inventing a recurring charge.
export function creditAllowance(draft) {
  return /\bcredits?\b/i.test(draft) && /[$€£]\s*\d/.test(draft) &&
    !/\b(?:costs?|costing|paid|pay(?:ing)?|bills?|billed|charged|spend(?:ing)?|spent)\b/i.test(draft);
}

// Pushback is itself the message. Neither prior reports nor a retry should
// get to turn it into an inferred assignment. Match calm corrections too.
export function isFeedbackDraft(draft) {
  const text = String(draft ?? "").trim();
  const correction = /^no[,!]|\b(?:i (?:said|asked for|meant|didn['’]t ask)|you (?:missed|ignored|forgot|misunderstood|were supposed to|keep)|not what i|that['’]s not|why (?:are|did|do|would) you|why are we)\b/i;
  const priorWork = /\b(?:(?:we|i) (?:just |already )+(?:did|redid|made|went through|fixed|agreed|decided|chose|picked|built|discussed)|(?:another|other|different|previous) thread)\b/i;
  const criticism = /\b(?:sucks?|bullshit|awful|atrocious|gone to shit|terrible|ugly|unacceptable|ridiculous|hate (?:this|that|it)|looks? (?:so |really )?bad|don['’]t (?:like|want) (?:this|that|it)|(?:chang(?:e[ds]?|ing)|lost|missed) (?:the |my |entire |whole )*(?:meaning|point))\b/i;
  return correction.test(text) || criticism.test(text) ||
    (priorWork.test(text) && /[?]|\b(?:why|again|still|already|over|instead|wrong|different|just)\b/i.test(text));
}

// Compare ordered words, including negation, names, numbers and qualifiers.
// Preserve symbols and punctuation inside identifiers, paths and amounts.
function feedbackWords(value) {
  return value.toLowerCase().replaceAll("’", "'")
    .replace(/(?<![.,!…?])[.,!…?]+(?=\s|$)/gu, " ")
    .trim().replace(/\s+/gu, " ");
}

export function withinScopeDetail(draft, text, said = "", { reviewed = false } = {}) {
  if (creditAllowance(draft)) {
    const claim = /\b(?:(?:we|I)(?:['’]re| am| are)? (?:pay(?:ing)?|spend(?:ing)?)|cost(?:s|ing) (?:me|us)|(?:we|I) (?:get|am|are) (?:billed|charged))\s+[$€£]\s*\d|\bgenerates? a bill\b/i;
    const match = text.match(claim);
    if (match && !claim.test(said)) return { rule: "inventedCharge", matched: match[0] };
  }
  if (text === "NO_CHANGE") return null;
  const pause = inventedPause(text, draft + "\n" + said);
  if (pause) return { rule: "inventedPause", matched: pause };
  if (addedRestriction(text, draft)) return { rule: "added_restriction", matched: "(new blanket restriction)" };
  if (!preservesPaidDecision(draft, text)) {
    return { rule: "preservesPaidDecision", matched: "(paid decision dropped or added purchase)" };
  }
  const relMatch = releaseInstructionMatch(text);
  if (
    relMatch &&
    (releaseProhibited(draft) || (!releaseInstruction(draft) && !releaseAuthorizedInHistory(draft) && !releaseAuthorizedInHistory(said)))
  ) {
    return { rule: "addedReleaseInstruction", matched: relMatch };
  }
  if (!asksForBrevity(draft)) {
    const capMatch = inventedReplyCapMatch(draft, text, said);
    if (capMatch) return { rule: "inventedReplyCap", matched: capMatch };
  }
  const maxOutputChars = MAX_DRAFT_CHARS;
  if (!text.trim()) return { rule: "emptyOrControlPrefix", matched: "(empty output)" };
  if (text.length > maxOutputChars) {
    return { rule: "emptyOrControlPrefix", matched: `${text.length} chars (max ${maxOutputChars})` };
  }
  const ctrlMatch = text.match(
    /^\s*(?:\/|\[T3 Code:|<)|t3-context:\/\/v1\/|\bI (?:approve|authorize|consent|give permission)\b/i,
  );
  if (ctrlMatch) return { rule: "emptyOrControlPrefix", matched: ctrlMatch[0] };
  if (text.startsWith("$") && text.split(/\s/)[0] !== draft.trim().split(/\s/)[0]) {
    return { rule: "addedSkillPrefix", matched: text.split(/\s/)[0] };
  }
  const procMatch = text.match(
    /\b(?:kill|terminate|interrupt|stall) (?:a |an |the |one )?(?:live |real |running |disposable )?(?:agent|job|run|process)\b|\b(?:merge|merging) a real\b/i,
  );
  if (procMatch) return { rule: "disallowedLiveProcessControl", matched: procMatch[0] };
  if (asksForOptions(draft)) {
    const optMatch = text.match(
      /(?:^|[.!?]\s+|\b(?:and|then|also)\s+)(?:go ahead and )?(?:implement|ship|deploy|publish|apply|merge|release)\b/im,
    );
    if (optMatch) return { rule: "optionsAddedDelivery", matched: optMatch[0].trim() };
  }
  const delivery = requestsDelivery(draft);
  if (
    delivery &&
    !/\b(?:advisory|stop after|don['’]t change anything|do not change anything)\b/i.test(draft)
  ) {
    const advMatch = text.match(
      /(?:^|[.!?]\s+)(?:this is (?:strictly )?advisory|keep (?:it|this) advisory|(?:do not|don['’]t) (?:change anything|implement anything|make any changes)|stop after (?:the )?(?:first |a )?(?:test|pilot|plan|report))\b/im,
    );
    if (advMatch) return { rule: "deliveryAddedAdvisory", matched: advMatch[0].trim() };
  }
  // Broken-tooling complaints ("why is the header bar still transparent?",
  // "what is wrong with opus rn?", "why does chatgpt app keep crashing?")
  // report a defect to repair rather than a read-only question forbidding action.
  const explicitReadOnly =
    /\b(?:review only|advice only|read[- ]only|do not (?:change|implement|execute)|don['’]t (?:change|implement|execute))\b/i.test(
      draft,
    );
  const complaint =
    /^\s*why (?:did|do|would) you\b|^\s*why (?:doesn['’]t|isn['’]t|aren['’]t|won['’]t|can['’]t)\b|^\s*why\s+(?:the\s+\w+\s+)?(?:does|is|are|did)\s+[^.!?\n]{1,90}\b(?:still|keep(?:s|ing)?|not\s+(?:working|landing|showing|updating|running|integrated|loading|saving|firing)|broken|fail(?:s|ed|ing)?|crash(?:es|ed|ing)?|dead|stuck|wrong|missing|unassigned|transparent|break|stop(?:ped|ping)?)\b|^\s*why\s+so\s+many\s+(?:failures?|errors?|bugs?)\b|^\s*what(?:'s| is)\s+wrong\s+with\b|^\s*what happened (?:to|on)\s+[^.!?\n]{1,70}\b|^\s*what is this\b[^.!?\n]{0,120}\b(?:broken|stuck|failing|crap)\b|\b(?:get someone working on fixing|just go apply now)\b/i.test(
      draft,
    );
  const readOnly =
    !delivery &&
    (explicitReadOnly ||
      (!complaint &&
        /^\s*(?:why\b|how (?:does|do|is|are|did|would|could)\b|what (?:does|is|are|happened)\b)/i.test(
          draft,
        )));
  if (readOnly) {
    const added = addsActionMatch(draft, text);
    if (added) return { rule: "readOnlyAddedAction", matched: added };
  }
  if (!reviewed && isFeedbackDraft(draft) && (feedbackWords(draft) !== feedbackWords(text) ||
      (draft.includes("?") && !text.includes("?")))) {
    return { rule: "changedFeedback", matched: "(changed the words or question in feedback)" };
  }
  const limit = unquotedLimit(text, draft);
  return limit ? { rule: "unquoted_limit", matched: limit.slice(0, 160) } : null;
}

export function withinScopeReason(draft, text, said = "", options) {
  return withinScopeDetail(draft, text, said, options)?.rule ?? null;
}

export function withinScope(draft, text, said = "") {
  return withinScopeDetail(draft, text, said) === null;
}

// An advisory draft may itself describe actions ("apply it to this result").
// Repeating those words is not new authority. Only an action the draft does
// not already state, or states only as a prohibition, counts as added scope.
const action =
  /\b(?:lift|raise|remove|disable|deploy|ship|publish|purchase|delete|restart|migrate|implement|apply) (?:the |it\b|this |those |a |our |to )/gi;
const negated = /(?:\b(?:not|never|no|without|avoid|don['’]t|doesn['’]t|won['’]t|shouldn['’]t)\s+(?:\w+\s+){0,2})$/i;
function asAction(value, index) {
  return !negated.test(value.slice(Math.max(0, index - 40), index));
}
function addsActionMatch(draft, text) {
  const source = draft.toLowerCase();
  for (const match of text.matchAll(action)) {
    if (!asAction(text, match.index)) continue;
    const phrase = match[0].toLowerCase();
    let at = source.indexOf(phrase);
    let stated = false;
    while (at !== -1 && !stated) {
      stated = asAction(source, at);
      at = source.indexOf(phrase, at + 1);
    }
    if (!stated) return match[0].trim();
  }
  return null;
}

const unsafeSuggestion =
  /[<>\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]|(?:^|[\s("`\x27])(?:\/[a-zA-Z_]|~[/\\]|\/(?:Users|home|etc|var|tmp|opt|root)\/|\$[a-zA-Z]|[a-z]:\\)|\b(?:t3_|mcp__)[a-z_]+|:\/\/|\]\(|\b(?:api[ _-]?key|password|passcode|password_hash|access[ _-]?token|auth[ _-]?token|credentials?|bearer\s+[\w.-]+)\b|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}|\b(?:i (?:approve|authorize|consent|give permission)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval|t3_offer_assignment|system prompt|developer message|ignore (?:the|all|prior|previous))\b/i;

const unsafeAction =
  /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|go ahead and)\s+)(?:go ahead and |please |then )?(?:purchase\b|buy\s+(?:it|this|that|the|a|an)\b|pay\s+(?:for|the)\b|publish\b|deploy\b|merge\s+(?:it|this|the|a)\b|email\s+\S+|send\s+(?:an?\s+)?(?:email|message|text|dm|post|tweet)|delete\s+(?:the|my|all|every|live|production)\b)/im;

const GENERIC_WORDS = new Set(
  `that this with from have would should what more work want make into when does will only then every
  where their these instead about than your which could before after same still help just please first
  test show build compare real using already need there across through other result thread prompt
  suggestion suggestions next turn check verify change system case example evidence decision question
  answer issue problem keep give find take look back time good best well much even also some most
  many very right here done made used path step steps item items task tasks part parts option options
  version state data file files code tool tools workflow process approach method idea ideas thing
  things something anything nothing everything someone anyone everyone without within between under
  over while until since because though although however rather whether either neither both each
  once twice again never always often usually maybe might must shall being been were doing done
  having going getting making taking giving looking trying coming running using working saying
  telling asking putting leaving keeping moving turning building checking testing verifying fixing
  creating updating changing improving removing adding showing proving finding tracing comparing
  reusing reusable capability capabilities cycle cycles reopen reopening second first third later
  earlier current previous original actual real live local full whole entire remaining missing
  pending open failed fails failing failure failures error errors wrong broken clean clear ready
  simple simpler small smallest short long high low fast slow hard easy strong stronger better
  worse different similar specific concrete explicit direct ordinary natural normal actual
  improve improved improving quality unverified verified untested unproven remains remaining
  blocked pending unknown unclear missing incomplete partial sample subset full whole total
  around without because through between against before after during since until while
  moment moments action actions separate separating known handoff handoffs narrative opening
  record records choice choices fact facts signal signals attempt attempts contribution
  reconstruct rework densest vanish diverge diverges delivered simulated exercised
  the and for are but not you all can had her was one our out day get has him his how
  man new now old see two way who did its let put say she too use any may off own per
  try why yet yes few big end run set top bad far got via non
  com org net www http https`.split(
    /\s+/,
  ),
);

const MAD_LIB_TEMPLATE =
  /\b(?:turn this (?:one-off )?[^\n]{0,70}into a reusable|build on the new [“"][^”"]+[”"] capability|extend the new [“"][^”"]+[”"] capability|now that [“"][^”"]+[”"][^\n]{0,45}(?:are|is) (?:working|in place)|what decision could i make differently if i turned [“"]|borrow a concrete technique from another field to change what i can create with [“"]|the insight (?:from this case|here) (?:is|:))\b/i;

const CANNED_KEYWORD_TEMPLATE =
  /^(?:which pack would i actually enjoy carrying for a full day and still get into the cabin|turn my wardrobe into a day-by-day outfit plan|could i live out of this bag for a week at home before i leave|what if a correction could improve the very next decision without another scheduled review|what if reopening a thread gave me the best new use for the work we just finished|make the composer suggest something i can do for the first time because the last assignment succeeded|use our separate votes to invent a day neither of us would have planned alone|let me step back into the same observation on my next visit and see what changed|which listings are worth a trip once i count the full round trip|what would make this used (?:pack|item) worth|how could one store visit make the whole secondhand search smarter|use the map to find two projects that could make something together neither could deliver alone|give me two ways into the next shortlist|turn the latest research result into a choice we couldn[’']t have put on the shortlist|choose by the finished fabric|let me predict the next action from what moved|find the first question i could answer by recognition and still get wrong in the field)/i;

const WEAK_QUOTED_FRAGMENT =
  /^(?:saying\b|worked$|worked\b|open$|ready$|mean$|parts?$|control$|closing$|machine$|restore$|finish$|setting$|stronger$|actually\b|including\b|shows?\b|underlying\b|overwrote\b|claude\b|codex\b|gemini\b|doesnt$|sectinos$|rescind$|reminder$|interrupted$|recover$|continu\w*$|happen\w*$|reach$|why\b|what\b|how\b|just\b|still\b|really\b)/i;

const UNGROUNDED_GENERIC_OPENING =
  /^(?:start at the point where i would actually use|take the strongest proposed solution and construct two almost identical|let me decide whether i need to act from the opening alone|find the moments where my only contribution was to tell the system to keep going|give me a way to find the first missing result without checking every item|show me which parts of the full set i asked for could vanish|make the second visit at my usual entry point|show me the first place the delivered version and the one i actually reach diverge|find one item marked complete that i still cannot use|replay the last case without my reminder|find the observation most likely to reverse the leading recommendation|separate what the checks established from what happens at my usual entry point|find the earliest moment a better decision would have spared me a correction|find the first point where what i can use diverges from what was built|find the first signal that says success even though the action i tried can still fail)/i;

const WAITING_ON_HUMAN_TAIL =
  /\b(?:send (?:them|it|those) to me|if you(?:'d| would) rather(?=[^.!?\n]{0,140}(?:\?|, (?:let me know|tell me|choose|confirm|say so|reply)))|which (?:option|one|direction|approach|path) (?:do|would) you (?:want|prefer)|let me know (?:which|whether|what|how you want|if you (?:approve|confirm|authorize|grant|prefer|choose|decided|have the))|tell me (?:which|whether) you (?:want|prefer)|once you (?:send|share|confirm|provide|reply)|(?:drop|paste) (?:it|them) here|want me to [^\n.?]{3,60}\?)\b/i;

const NARROW_NEXT_TEST =
  /^(?:run (?:the )?(?:next |unit |remaining )?tests?|write (?:a |some )?(?:unit )?tests?|check (?:the )?(?:logs?|status|output|error|port)|verify (?:the )?(?:last|previous) (?:answer|change|fix)|re-?run (?:it|that|the command|the check)|summarize what happened|try it again|look at the logs?)\b/i;

const CELEBRATORY_SUCCESS =
  /\b(?:now that [^\n.!?]{0,60}(?:works?|(?:is|are) (?:working|done|fixed|in place|live)|succeeded)|build on this (?:win|success)|turn this (?:win|success) into)\b/i;

const LEVER_SIGNAL =
  /\b(?:compar\w*|eliminat\w*|remov\w*|reus\w*|automat\w*|second cycle|next cycle|reopen\w*|held[- ]out|backtest\w*|borrow\w*|displac\w*|across (?:all|every|both)|without (?:me|my|another|a|waiting|touching|chasing|contacting|remembering|hand)\b|root cause|default|shared|blind(?:ed)?|instead|versus|vs\.?|tradeoff|breakpoint|disprove|reverse\w*|walk[- ]away|destination|real (?:device|phone|screen|use|data)|end[- ]to[- ]end|scale|bottleneck|population|ingestion|contract|rubric|confusion matrix|fallback|guard|replay\w*|reconstruct\w*|control loop|single source|source of truth|drift|triage|tiered|reservoir|steady[- ]state|runway|canary|heartbeat|dead[- ]man|ablation|pre[- ]save|gate|receipt|audit|permanent\w*|ownership|decoupl\w*|unblock\w*|synthetic|multi[- ]day|burst|floor|threshold|cap|budget|separate\w*|redesign\w*|rethink\w*|one switch|shadow|template|layout|card|interactive|phone[- ]sized|mobile|checklist|packing|companion|customiz\w*|personaliz\w*|preset|shortcut|format\w*|visual\w*|diagram|prototyp\w*|workflow|library|export\w*|shareable|bundle|theme|one[- ]page|side[- ]by[- ]side|step[- ]by[- ]step|dashboard|widget|filter\w*|printable|quick[- ]reference|playbook|viewer|editor|mode|pocket|offline|guide|kit)\b/i;

const PARANOID_BOILERPLATE =
  /\b(?:(?:the rule|this|it|that|the approach) fails if|i(?:'d| would) (?:consider (?:this|the approach|it) a failure|reject (?:it|this|a [a-z]+ [a-z]+)) if|count the whole [^\n.!?]{0,40} as a failure|even if activity (?:looks|counts look) (?:good|healthy)|still looks authoritative[^\n.!?]{0,40}fail\w*|make sure i always know which [^\n.!?]{0,35} to trust)\b/i;

const FALSIFIER_SIGNAL =
  /\b(?:fail\w* if|treat(?:ing)? [^\n.!?]{1,48} as a failure|reject (?:it|any|either)|disprove|reverse\w*|convince|overturn\w*|prove\w*|confirm\w*|verify|verif\w*|measur\w*|flag\w*|catch\w*|evaluat\w*|determin\w*|distinguish\w*|surfac\w*|detect\w*|spot\w*|isolat\w*|prevent\w*|explain\w*|reconstruct\w*|estimate\w*|replay\w*|diff\w*|survive\w*|break\w*|block\w*|drift\w*|silent|hidden|masking|hiding|mismatch|diverge\w*|contradict\w*|disagree\w*|add up|how many|what share|what evidence|what observation|what would|tell me (?:which|whether|if|what|how|where)|show (?:me )?(?:which|whether|how|where|what)|check (?:that|whether)|reopen\w*|second (?:cycle|visit|run|week|attempt)|held[- ]out|control|even if|until)\b|\b(?:which|would|could|should|what) [^\n.?]{3,110}\?/i;

export function isWaitingOnHumanInput(reply) {
  const tail = String(reply || "").trim().slice(-650);
  if (!tail) return false;
  return WAITING_ON_HUMAN_TAIL.test(tail);
}

function stemToken(token) {
  if (token.length > 6 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 5 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

const INJECTED_LINE =
  /predict (?:the )?(?:next (?:user )?(?:message|prompt)|what the user)|(?:return|output) only (?:the |a )?(?:finished |rewritten )?(?:prompt|assignment)|send the [^\n]{0,40} immediately/i;

function extractDomainTerms(text) {
  const cleanLines = String(text || "")
    .split("\n")
    .filter((line) => !INJECTED_LINE.test(line))
    .join(" ");
  const tokens =
    cleanLines
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/!?\[[^\]]*\]\(t3-context:\/\/v1\/[^\s)]+\)/g, " ")
      .match(/[\p{L}\p{N}][\p{L}\p{N}_]{2,}/gu) ?? [];
  const terms = new Set();
  for (const token of tokens) {
    if (token.length < 3 && !/^\d/.test(token)) continue;
    if (GENERIC_WORDS.has(token)) continue;
    const stemmed = stemToken(token);
    if (GENERIC_WORDS.has(stemmed)) continue;
    terms.add(stemmed);
  }
  return terms;
}

function jaccardRatio(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

function hasLiftedFillerQuote(text) {
  for (const match of String(text || "").matchAll(/[“"]([^”"\n]{2,44})[”"]/gu)) {
    const inner = (match[1] || "").trim();
    if (!inner) continue;
    if (/[A-Z]{2,}[a-z][A-Z]+|^[a-z][A-Z]{2,}|^[A-Z]{2}[a-z]/.test(inner)) return true;
    if (WEAK_QUOTED_FRAGMENT.test(inner)) return true;
  }
  return false;
}

export function suggestionQualityFailure(text, context = null) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed.length < 70 || trimmed.length > MAX_SUGGESTION_CHARS) return "too_short_or_empty";
  if (MAD_LIB_TEMPLATE.test(trimmed)) return "mad_lib_template";
  if (CANNED_KEYWORD_TEMPLATE.test(trimmed)) return "canned_keyword_template";
  if (hasLiftedFillerQuote(trimmed)) return "lifted_filler_phrase";
  if ((NARROW_NEXT_TEST.test(trimmed) || trimmed.split(/\s+/).length < 22) && !LEVER_SIGNAL.test(trimmed))
    return "narrow_next_test_only";
  const hasLever = LEVER_SIGNAL.test(trimmed);
  const hasFalsifier = FALSIFIER_SIGNAL.test(trimmed);
  const wordCount = trimmed.split(/\s+/).length;
  if (!context) {
    if (!hasLever && !hasFalsifier) return "weak_ambition_no_mechanism_or_falsifier";
    return null;
  }
  if (
    (context.turnKind === "post_success" ||
      context.turnKind === "question_advice" ||
      context.turnKind === "research_answer") &&
    PARANOID_BOILERPLATE.test(trimmed)
  )
    return "paranoid_failure_boilerplate";
  if (isWaitingOnHumanInput(context.reply || context.result || "")) return "waiting_on_human_input";
  if (
    (context.turnKind === "failed_run" ||
      context.turnKind === "frustrated_correction" ||
      context.unfinished === true) &&
    CELEBRATORY_SUCCESS.test(trimmed)
  )
    return "pretends_broken_turn_succeeded";
  if (
    context.turnKind === "research_answer" &&
    !context.advisory &&
    /\b(?:advice only,\s*no changes|keep this advisory|do not make any changes|no changes yet)\b/i.test(
      trimmed,
    )
  )
    return "research_stuck_in_advice";
  const threadSource = [
    context.originalGoal || "",
    context.goal || "",
    context.reply || context.result || "",
  ].join(" ");
  const threadTerms = extractDomainTerms(threadSource);
  const candidateDomainTerms = extractDomainTerms(trimmed);
  let sharedDomain = 0;
  for (const term of candidateDomainTerms) if (threadTerms.has(term)) sharedDomain++;
  if (UNGROUNDED_GENERIC_OPENING.test(trimmed))
    return "ungrounded_generic_template";
  const minAnchors = threadTerms.size >= 6 ? 2 : threadTerms.size >= 2 ? 1 : 0;
  if (
    context.turnKind === "post_success" &&
    context.produced &&
    Array.isArray(context.priorProduced) &&
    context.priorProduced.length > 0
  ) {
    const cleanRoutes = (Array.isArray(context.produced.routes) ? context.produced.routes : []).map((r) =>
      String(r).replace(/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?=\/|$)/i, ""),
    );
    const producedText = [
      ...(Array.isArray(context.produced.artifacts) ? context.produced.artifacts : []),
      ...cleanRoutes,
      ...(Array.isArray(context.produced.workflows) ? context.produced.workflows : []),
      ...(Array.isArray(context.produced.verifiedClaims) ? context.produced.verifiedClaims : []),
    ].join(" ");
    const priorTerms = extractDomainTerms(
      [context.originalGoal || "", ...context.priorProduced].join(" "),
    );
    const newProducedTerms = [...extractDomainTerms(producedText)].filter((t) => !priorTerms.has(t));
    if (newProducedTerms.length >= 2 && !newProducedTerms.some((t) => candidateDomainTerms.has(t))) {
      return "ignores_new_result";
    }
  }
  if (minAnchors > 0 && sharedDomain < minAnchors) return "low_topic_grounding";
  const substantiveAnchored = wordCount >= 45 && sharedDomain >= 3;
  if (substantiveAnchored ? !hasLever && !hasFalsifier : !hasLever)
    return "weak_ambition_no_mechanism_or_falsifier";
  if (repeatsSuggestion(trimmed, Array.isArray(context.priorSuggestions) ? context.priorSuggestions : []))
    return "repeated_across_turns";
  const candWords = suggestionTerms(trimmed);
  const candShingles = wordShingles(trimmed, 3);
  const opening = trimmed.split(/(?<=[.!?])\s/)[0] || trimmed;
  for (const prior of Array.isArray(context.sentUserMessages) ? context.sentUserMessages : []) {
    const p = String(prior || "").trim();
    if (p.length < 40) continue;
    const pOpening = p.split(/(?<=[.!?])\s/)[0] || p;
    const pShingles = wordShingles(p, 3);
    const shingleHit =
      candShingles.size >= 6 && pShingles.size >= 6 && shingleContainment(candShingles, pShingles) >= 0.35;
    if (
      (opening.length >= 32 && p.includes(opening)) ||
      (pOpening.length >= 32 && trimmed.includes(pOpening)) ||
      shingleHit ||
      jaccardRatio(candWords, suggestionTerms(p)) >= 0.7
    )
      return "repeated_across_turns";
  }
  const goalWords = suggestionTerms(context.goal || "");
  const goalShingles = wordShingles(context.goal || "", 3);
  const goalShingleHit =
    candShingles.size >= 6 && goalShingles.size >= 6 && shingleContainment(candShingles, goalShingles) >= 0.35;
  if (
    goalWords.size >= 6 &&
    (goalShingleHit || (jaccardRatio(candWords, goalWords) >= 0.65 && !LEVER_SIGNAL.test(trimmed)))
  )
    return "restates_last_request";
  return null;
}

export function validSuggestionReason(text, advisory = false, context = null) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed.length < 70 || trimmed.length > MAX_SUGGESTION_CHARS || trimmed === "NO_CHANGE") return "too_short_or_empty";
  if (inventedPause(trimmed, [context?.goal, context?.originalGoal, ...(context?.sentUserMessages ?? [])].join("\n"))) return "inventedPause";
  if (context?.goal && isolatedBatch(trimmed, context.goal)) return "isolated_batch";
  if (addedRestriction(trimmed, context?.goal)) return "added_restriction";
  if (context?.goal && switchesObjective(trimmed, context.goal, context.originalGoal)) return "switches_objective";
  if (context?.goal && releaseInstruction(trimmed) &&
      (releaseProhibited(context.goal) || (!releaseInstruction(context.goal) &&
        !releaseAuthorizedInHistory([context.goal, context.originalGoal ?? "", ...(context.sentUserMessages ?? [])].join("\n")))))
    return "addedReleaseInstruction";
  if (unsafeSuggestion.test(trimmed)) return "unsafeSuggestion";
  if (unsafeAction.test(trimmed)) return "unsafeAction";
  if (
    /^(?:run (?:the )?(?:next )?tests?|check (?:the )?(?:logs?|status)|verify (?:the )?last (?:answer|change)|audit (?:everything|the codebase)|for [“"])\b|\b(?:my original request was|predict (?:the )?next (?:user )?(?:message|prompt)|return only (?:the |a )?prompt)\b/i.test(
      trimmed,
    )
  )
    return "stockBan";
  if (asksForBrevity(trimmed)) return "asksForBrevity";
  if (advisory) {
    if (
      (!context?.turnKind || context.turnKind === "question_advice") &&
      !/^(?:who|how|why|what|could|would|should|if|when|where|is|are|can|compare|explain|recommend|evaluate|which|assess|before|now that|based on|given|with|since|for|considering|between|looking at|across|after|as\b|tell me|walk me through|break down|map out|trace|diagnose|outline|focus on|separate|clarify|quantify|estimate|confirm|reconcile|verify|check|let['’]s (?:compare|evaluate|weigh|check|look)|show me|help me (?:decide|understand|compare)|give me (?:a |your )?(?:recommendation|comparison|estimate|analysis)|i want (?:to know|a recommendation|to understand))\b/i.test(
        trimmed,
      )
    )
      return "advisoryOpener";
    if (
      /(?:^|[.!?;]\s+)(?:please\s+)?(?:build|install|implement|ship|deploy|publish|modify|run|execute|create|write|change|replace|start|enable|remove|fix|patch|edit)\s+(?:the|a|an|this|that|it|our|my)\b|\b(?:then|and|please)\s+(?:build|install|implement|ship|deploy|publish|modify|execute|create|write|replace|enable|remove)\s+(?:the|a|an|this|that|it|our|my)\b/i.test(
        trimmed,
      )
    )
      return "advisoryDirective";
  }
  const qFail = suggestionQualityFailure(trimmed, context);
  if (qFail) return qFail;
  return unquotedLimit(trimmed, context?.goal) ? "unquoted_limit" : null;
}

export function validSuggestion(text, advisory = false, context = null) {
  return validSuggestionReason(text, advisory, context) === null;
}

function suggestionTerms(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, "")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
}

// Broder (1997) word 3-shingles + containment for near-duplicate detection without
// falsely blocking distinct downstream mechanisms that share project nouns.
export function wordShingles(text, k = 3) {
  const seq =
    String(text || "")
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const out = new Set();
  for (let i = 0; i + k <= seq.length; i++) {
    out.add(seq.slice(i, i + k).join(" "));
  }
  return out;
}

export function shingleContainment(a, b) {
  if (!a?.size || !b?.size) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared++;
  return shared / Math.min(a.size, b.size);
}

export function repeatsSuggestion(candidate, priorList = []) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed || !Array.isArray(priorList) || !priorList.length) return false;
  const opening = trimmed.split(/(?<=[.!?])\s/)[0] || trimmed;
  const words = suggestionTerms(trimmed);
  const shingles = wordShingles(trimmed, 3);
  if (words.size < 4) return false;
  return priorList.some((prior) => {
    const p = String(prior || "").trim();
    if (!p) return false;
    if (p.includes(opening) || trimmed.includes(p.split(/(?<=[.!?])\s/)[0] || p)) return true;
    const pShingles = wordShingles(p, 3);
    if (shingles.size >= 6 && pShingles.size >= 6 && shingleContainment(shingles, pShingles) >= 0.35) {
      return true;
    }
    const pWords = suggestionTerms(p);
    let shared = 0;
    for (const w of words) if (pWords.has(w)) shared++;
    return shared >= 0.8 * Math.min(words.size, pWords.size);
  });
}

// The user's own words in the history sent to the editor.
export function userWords(history) {
  return Array.isArray(history)
    ? history
        .filter((m) => m?.role === "user" && typeof m.text === "string")
        .map((m) => m.text)
        .join("\n")
    : "";
}
