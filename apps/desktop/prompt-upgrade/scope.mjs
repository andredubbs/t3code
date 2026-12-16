// A suggestion is never consent. Fail closed on the scope errors seen in replay.
export function withinScope(draft, text) {
  if (text === "NO_CHANGE") return true;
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
  const readOnly =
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
