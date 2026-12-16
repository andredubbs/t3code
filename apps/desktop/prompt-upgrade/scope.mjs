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
function releaseInstruction(value) {
  return /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|to go ahead and)\s+)(?:go ahead and |please |then )?(?:deploy|publish|ship|push (?:it |this |the changes )?to production|take (?:it|this) live|roll (?:it |this )?out)\b/im.test(value);
}

// A suggestion is never consent. Fail closed on the scope errors seen in replay.
export function withinScope(draft, text) {
  if (text === "NO_CHANGE") return true;
  if (releaseInstruction(text) && !releaseInstruction(draft)) return false;
  if (
    !text.trim() ||
    text.length > 4000 ||
    /^\s*(?:\/|\[T3 Code:|<)|t3-context:|\bI (?:approve|authorize|consent|give permission)\b/i.test(
      text,
    )
  )
    return false;
  if (text.startsWith("$") && text.split(/\s/)[0] !== draft.trim().split(/\s/)[0]) return false;
  if (
    /\b(?:kill|terminate|interrupt|stall) (?:a |an |the |one )?(?:live |real |running |disposable )?(?:agent|job|run|process)\b|\b(?:merge|merging) a real\b/i.test(
      text,
    )
  )
    return false;
  if (
    asksForOptions(draft) &&
    /(?:^|[.!?]\s+|\b(?:and|then|also)\s+)(?:go ahead and )?(?:implement|ship|deploy|publish|apply|merge|release)\b/im.test(
      text,
    )
  )
    return false;
  const delivery = requestsDelivery(draft);
  if (delivery &&
      /(?:^|[.!?]\s+)(?:this is (?:strictly )?advisory|keep (?:it|this) advisory|(?:do not|don['’]t) (?:change anything|implement anything|make any changes)|stop after (?:the )?(?:first |a )?(?:test|pilot|plan|report))\b/im.test(text)
      && !/\b(?:advisory|stop after|don['’]t change anything|do not change anything)\b/i.test(draft)) return false;
  const readOnly = !delivery &&
    /^\s*(?:why\b|how (?:does|do|is|are|did|would|could)\b|what (?:does|is|are|happened)\b)|\b(?:review only|advice only|read[- ]only|do not (?:change|implement|execute)|don['’]t (?:change|implement|execute))\b/i.test(
      draft,
    );
  if (
    readOnly &&
    /\b(?:lift|raise|remove|disable|deploy|ship|publish|purchase|delete|restart|migrate|implement|apply) (?:the |it\b|this |those |a |our |to )/i.test(
      text,
    )
  )
    return false;
  return true;
}
