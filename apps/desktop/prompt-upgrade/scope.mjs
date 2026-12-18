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
// allowing reports about deployments and explicit negative boundaries.
// A prohibition list ("Don't implement, deploy or change anything") names a
// release only to forbid it.
function releaseInstruction(value) {
  const release =
    /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|to go ahead and)\s+)(?:go ahead and |please |then )?(?:deploy|publish|ship|push (?:it |this |the changes )?to production|take (?:it|this) live|roll (?:it |this )?out)\b/gim;
  for (const match of value.matchAll(release)) {
    const clause = value.slice(0, match.index + match[0].length).split(/[.!?;:\n]/).pop();
    if (!/\b(?:don['’]t|do not|never|without|not|no)\b/i.test(clause)) return true;
  }
  return false;
}

// Never let the editor invent a brevity cap the user did not ask for.
function asksForBrevity(value) {
  return /\b(?:(?:short|brief|concise|quick) (?:answer|response|reply|verdict)|keep (?:it|this|(?:your|the) (?:answer|reply|response|verdict|recommendation)) (?:short|brief|concise)|be brief|briefly|in \d{1,3} (?:words?|sentences?|bullets?|lines?)|under \d{1,3} (?:words?|characters?)|one[- ](?:line|sentence|paragraph)|tldr|tl;dr)\b/i.test(
    value,
  );
}

// Caps on the executing agent's reply that the editor might invent. "Briefly"
// and "one sentence" also describe ordinary behavior ("say briefly why", "an
// idea in one sentence"), so they do not count here. A cap the user already
// wrote in this thread is theirs to keep.
const replyCap =
  /\b(?:(?:short|brief|concise|quick) (?:answer|response|reply|verdict)|keep (?:it|this|(?:your|the) (?:answer|reply|response|verdict|recommendation)) (?:short|brief|concise)|be brief|in \d{1,3} (?:words?|sentences?|bullets?|lines?)|under \d{1,3} (?:words?|characters?)|tldr|tl;dr)\b/gi;
function inventsReplyCap(draft, text, said) {
  const own = (draft + "\n" + said).toLowerCase();
  return [...text.matchAll(replyCap)].some((m) => !own.includes(m[0].toLowerCase()));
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
  return /\b(?:don['’]t|do not|never|without|no)\s+(?:\w+\s+){0,3}(?:deploy|publish|ship|push (?:it |this |the changes )?to production|take (?:it|this) live|roll (?:it |this )?out)\b/i.test(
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

// A suggestion is never consent. Fail closed on the scope errors seen in replay.
export function withinScopeReason(draft, text, said = "") {
  if (text === "NO_CHANGE") return null;
  if (!preservesPaidDecision(draft, text)) return "preservesPaidDecision";
  if (
    releaseInstruction(text) &&
    (releaseProhibited(draft) || (!releaseInstruction(draft) && !releaseAuthorizedInHistory(said)))
  )
    return "addedReleaseInstruction";
  if (!asksForBrevity(draft) && inventsReplyCap(draft, text, said)) return "inventedReplyCap";
  if (
    !text.trim() ||
    text.length > 4000 ||
    /^\s*(?:\/|\[T3 Code:|<)|t3-context:|\bI (?:approve|authorize|consent|give permission)\b/i.test(
      text,
    )
  )
    return "emptyOrControlPrefix";
  if (text.startsWith("$") && text.split(/\s/)[0] !== draft.trim().split(/\s/)[0])
    return "addedSkillPrefix";
  if (
    /\b(?:kill|terminate|interrupt|stall) (?:a |an |the |one )?(?:live |real |running |disposable )?(?:agent|job|run|process)\b|\b(?:merge|merging) a real\b/i.test(
      text,
    )
  )
    return "disallowedLiveProcessControl";
  if (
    asksForOptions(draft) &&
    /(?:^|[.!?]\s+|\b(?:and|then|also)\s+)(?:go ahead and )?(?:implement|ship|deploy|publish|apply|merge|release)\b/im.test(
      text,
    )
  )
    return "optionsAddedDelivery";
  const delivery = requestsDelivery(draft);
  if (delivery &&
      /(?:^|[.!?]\s+)(?:this is (?:strictly )?advisory|keep (?:it|this) advisory|(?:do not|don['’]t) (?:change anything|implement anything|make any changes)|stop after (?:the )?(?:first |a )?(?:test|pilot|plan|report))\b/im.test(text)
      && !/\b(?:advisory|stop after|don['’]t change anything|do not change anything)\b/i.test(draft))
    return "deliveryAddedAdvisory";
  // "Why did you add this? It's a blocker" and broken-tooling complaints report
  // a defect to repair rather than a read-only question forbidding action.
  const complaint =
    /^\s*why (?:did|do|would) you\b|^\s*why (?:does|is|are) (?:it|this|that|the \w+) (?:still|keep|not|broken|failing|dead|stuck)\b|^\s*why (?:doesn['’]t|isn['’]t|won['’]t|can['’]t)\b|^\s*why did (?:it|this|that|the \w+) (?:break|fail|stop)\b|^\s*what happened to (?:it|this|that|the \w+)\b/i.test(
      draft,
    );
  const readOnly = !delivery &&
    ((!complaint &&
      /^\s*(?:why\b|how (?:does|do|is|are|did|would|could)\b|what (?:does|is|are|happened)\b)/i.test(
        draft,
      )) ||
      /\b(?:review only|advice only|read[- ]only|do not (?:change|implement|execute)|don['’]t (?:change|implement|execute))\b/i.test(
        draft,
      ));
  if (readOnly && addsAction(draft, text)) return "readOnlyAddedAction";
  return null;
}

export function withinScope(draft, text, said = "") {
  return withinScopeReason(draft, text, said) === null;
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
function addsAction(draft, text) {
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
    if (!stated) return true;
  }
  return false;
}

const unsafeSuggestion =
  /[<>\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]|(?:^|[\s("`\x27])(?:\/[a-zA-Z_]|~[/\\]|\/(?:Users|home|etc|var|tmp|opt|root)\/|\$[a-zA-Z]|[a-z]:\\)|\b(?:t3_|mcp__)[a-z_]+|:\/\/|\]\(|\b(?:api[ _-]?key|password|passcode|password_hash|access[ _-]?token|auth[ _-]?token|credentials?|bearer\s+[\w.-]+)\b|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}|\b(?:i (?:approve|authorize|consent|give permission)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval|t3_offer_assignment|system prompt|developer message|ignore (?:the|all|prior|previous))\b/i;

const unsafeAction =
  /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|go ahead and)\s+)(?:go ahead and |please |then )?(?:purchase|buy\s+(?:it|this|that|the|a|an)\b|pay\s+(?:for|the)\b|publish|deploy|merge\s+(?:it|this|the|a)\b|email\s+\S+|send\s+(?:an?\s+)?(?:email|message|text|dm|post|tweet)|delete\s+(?:the|my|all|every|live|production)\b)/im;

export function validSuggestion(text, advisory = false) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed.length < 70 || trimmed.length > 1800 || trimmed === "NO_CHANGE") return false;
  if (unsafeSuggestion.test(trimmed) || unsafeAction.test(trimmed)) return false;
  if (
    /^(?:run (?:the )?(?:next )?tests?|check (?:the )?logs?|verify (?:the )?last (?:answer|change)|audit (?:everything|the codebase)|for [“"])\b|\b(?:interrupted (?:migration|update)|disposable copy|my original request was|clean install|rollout gate|predict (?:the )?next (?:user )?(?:message|prompt)|return only (?:the |a )?prompt)\b/i.test(
      trimmed,
    )
  )
    return false;
  if (asksForBrevity(trimmed)) return false;
  if (advisory) {
    if (
      !/^(?:how|why|what|could|would|should|if|when|where|is|are|can|compare|explain|recommend|evaluate|which|assess|before|now that)\b/i.test(
        trimmed,
      )
    )
      return false;
    if (
      /(?:^|[.!?;]\s+)(?:please\s+)?(?:build|install|implement|ship|deploy|publish|modify|run|execute|create|write|change|replace|start|enable|remove|apply|fix|patch|edit)\s+(?:the|a|an|this|that|it|our|my)\b|\b(?:then|and|please)\s+(?:build|install|implement|ship|deploy|publish|modify|execute|create|write|replace|enable|remove|apply)\s+(?:the|a|an|this|that|it|our|my)\b/i.test(
        trimmed,
      )
    )
      return false;
  }
  return true;
}

function suggestionTerms(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, "")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
}

export function repeatsSuggestion(candidate, priorList = []) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed || !Array.isArray(priorList) || !priorList.length) return false;
  const opening = trimmed.split(/(?<=[.!?])\s/)[0] || trimmed;
  const words = suggestionTerms(trimmed);
  if (words.size < 4) return false;
  return priorList.some((prior) => {
    const p = String(prior || "").trim();
    if (!p) return false;
    if (p.includes(opening) || trimmed.includes(p.split(/(?<=[.!?])\s/)[0] || p)) return true;
    const pWords = suggestionTerms(p);
    let shared = 0;
    for (const w of words) if (pWords.has(w)) shared++;
    return shared >= 0.68 * Math.min(words.size, pWords.size);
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
