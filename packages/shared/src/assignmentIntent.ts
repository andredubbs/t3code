const requestPrefix =
  /^(?:(?:please|just|only|first|next|then|also|actually|but)\b[,\s]*|(?:i (?:want|need) you to|i'd like you to|go ahead and)\s+)+/i;

const deliveryVerb =
  /^(?:build|implement|fix|repair|make|redesign|wire|integrate|change|create|deliver|add|update|edit|write|remove|replace|refactor|ship|deploy|publish|run|test|verify|extend|convert|automate|turn(?=[^\n.!?]{1,120}\binto\b))\b/i;
const deliveryObject =
  /^(?!(?:is|are|was|were|will|would|can|could|should|must|might|and|or)\b)\S/i;
const pendingApproval =
  /\b(?:after|once|if|when) (?:i|we) (?:approve|confirm|give (?:you )?(?:permission|approval|the go-ahead))\b/i;

const advisory =
  /^(?:advise|review|critique|audit|assess|evaluate|compare|diagnose|explain|describe|brainstorm|recommend|suggest|propose|outline|plan)\b(?! (?:is|are|was|were|will|would|failed)\b)|^(?:do (?:an?|the) (?:code )?review|run through|walk (?:me|us) through|take a look at)\b|^(?:tell|show) (?:me|us) (?:how|what|why|whether)\b/i;

const adviceRequested =
  /^(?:(?:give|send) (?:me|us) |(?:list|share|provide) |i (?:want|need) |i'd like )?(?:(?:your|some|a few|two|three|four|five|\d+) )?(?:ideas|options|advice|feedback|thoughts|recommendations)\b/i;

const advisoryDeliverable =
  /^(?:build|create|draft|make|prepare|write|deliver)\s+(?:(?:an?|the|some|your)\s+)?(?:(?:implementation|migration|test|rollout|design|project|detailed|step-by-step)\s+)?(?:plans?|proposals?|recommendations?|reviews?|(?:a )?list of ideas)\b/i;

const reviewOnly =
  /^(?:(?:advice|advisory|ideas|brainstorming|review|planning|feedback|recommendations) only|(?:just|only) (?:(?:give (?:me|us) |provide )?(?:advice|ideas|feedback|recommendations)|review)|keep (?:it|this) advisory|(?:keep (?:it|this) )?read[- ]only(?: review)?|no (?:edits|changes|implementation)|(?:do not|don't) (?:implement|edit|change) anything|(?:do not|don't) (?:make|apply) (?:any |the )?(?:edits|changes))(?: (?:yet|for now|please))?(?:[,.!;:]|$)/i;

const question =
  /^(?:how|what|why|when|where|which|who|whether|(?:should|would|could|can|may|will|do|does|did|is|are|was|were|have|has) (?:i|we|you|it|this|that|they|there|the))\b/i;

const politeDirective = /^(?:(?:can|could|would|will) you )?please\b[,\s]*/i;

const constraint = /^(?:do not|don't|never|without|using only|no)\b/i;
const embeddedAction =
  /\b(?:how|whether|if|should|would|could|can|(?:ways?|steps?|ideas|options|plan|proposal) to)\b/i;

function unquotedRequest(request: string): string {
  return request
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, " ")
    .replace(/^ {0,3}>[^\n]*/gm, " ")
    .replace(/(`+)[^\n]*?\1|“[^”]*”|‘(?:[^’]|’(?=[\p{L}\p{N}]))*’|"(?:\\.|[^"\\])*"/gu, " … ")
    .replace(/(?<![\p{L}\p{N}_])'(?:\\.|[^'\\\r\n]|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}_])/gu, " … ")
    .replaceAll("’", "'")
    .replace(/^[ \t]*(?:[-*+] |\d+[.)] |#{1,6} )/gm, "")
    .replace(/\*\*|__/g, "");
}

export function assignmentIntent(request: string): "advisory" | "execute" | "neutral" {
  let asksForAdvice = false;
  let asksForDelivery = false;
  let limitsToAdvice = false;

  for (const sentence of unquotedRequest(request).split(/(?<=[.!?])\s+|[;\r\n]+/)) {
    const trimmed = sentence.trim();
    const scope = trimmed.replace(/^please\b[,\s]*/i, "");
    if (reviewOnly.test(scope)) limitsToAdvice = true;

    // "Tell me what changed" after a delivery request describes the
    // receipt. It cannot demote "continue the unfinished work" to advice.
    if (/^(?:please |then |now )?(?:pick up and carry on|carry (?:on|through)|continue (?:the |this |our )?(?:unfinished |remaining |original )?(?:work|implementation|project)|finish (?:the |this )?(?:unfinished |remaining )?work)\b/i.test(trimmed) &&
        !trimmed.endsWith("?") && !pendingApproval.test(trimmed)) asksForDelivery = true;

    const isPoliteDirective = politeDirective.test(trimmed);
    if (!isPoliteDirective && (trimmed.endsWith("?") || question.test(trimmed))) {
      asksForAdvice = true;
      continue;
    }

    const directive = trimmed.replace(politeDirective, "").replace(requestPrefix, "");
    let hasDirective = false;
    for (const step of directive.split(/,\s+(?:and\s+)?then\s+/i)) {
      const parts = step.split(/(\s*,\s*|\s+(?:and(?:\s+then)?|then|but)\s+)/i);
      let previousIsConstraint = false;
      for (let index = 0; index < parts.length; index += 2) {
        if (previousIsConstraint && /^and\b/i.test(parts[index - 1]?.trim() ?? "")) break;
        const scopedClause = (parts[index] ?? "").trim();
        const clause = scopedClause.replace(requestPrefix, "");
        previousIsConstraint = constraint.test(clause);
        if (reviewOnly.test(scopedClause)) {
          limitsToAdvice = true;
        } else if (
          advisoryDeliverable.test(clause) ||
          advisory.test(clause) ||
          adviceRequested.test(clause)
        ) {
          hasDirective = true;
          asksForAdvice = true;
          // Coordinated verbs in an explanation or proposal can inherit its scope.
          if (embeddedAction.test(clause)) break;
        } else if (deliveryVerb.test(clause)) {
          const object = clause.replace(deliveryVerb, "").trim();
          if (deliveryObject.test(object) && !pendingApproval.test(object)) {
            hasDirective = true;
            asksForDelivery = true;
          }
        } else if (!previousIsConstraint) {
          break;
        } else {
          hasDirective = true;
        }
      }
      if (!hasDirective) break;
    }
  }

  if (asksForDelivery) return limitsToAdvice ? "neutral" : "execute";
  return asksForAdvice || limitsToAdvice ? "advisory" : "neutral";
}
