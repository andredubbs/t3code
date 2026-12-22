import { MAX_SUGGESTION_CHARS, addedRestriction, isolatedBatch, switchesObjective } from "./promptUpgradeGuard.js";

export type SuggestionQualityFailure =
  | "isolated_batch"
  | "added_restriction"
  | "switches_objective"
  | "too_short_or_empty"
  | "mad_lib_template"
  | "canned_keyword_template"
  | "lifted_filler_phrase"
  | "ungrounded_generic_template"
  | "low_topic_grounding"
  | "repeated_across_turns"
  | "restates_last_request"
  | "narrow_next_test_only"
  | "pretends_broken_turn_succeeded"
  | "ignores_new_result"
  | "research_stuck_in_advice"
  | "waiting_on_human_input"
  | "paranoid_failure_boilerplate"
  | "weak_ambition_no_mechanism_or_falsifier";

export type SuggestionQualityContext = {
  readonly goal: string;
  readonly originalGoal?: string | undefined;
  readonly reply: string;
  readonly turnKind?: string | undefined;
  readonly unfinished?: boolean | undefined;
  readonly advisory?: boolean | undefined;
  readonly produced?: {
    readonly outcomeKind?: string | undefined;
    readonly artifacts?: readonly string[] | undefined;
    readonly routes?: readonly string[] | undefined;
    readonly workflows?: readonly string[] | undefined;
    readonly verifiedClaims?: readonly string[] | undefined;
    readonly failureReason?: string | undefined;
  } | undefined;
  readonly priorProduced?: readonly string[] | undefined;
  readonly priorSuggestions?: readonly string[] | undefined;
  readonly sentUserMessages?: readonly string[] | undefined;
};

export type SuggestionQualityResult = {
  readonly ok: boolean;
  readonly reasons: readonly SuggestionQualityFailure[];
};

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

// Mad-Lib and rigid formulaic templates observed in real user complaints.
const MAD_LIB_TEMPLATE =
  /\b(?:turn this (?:one-off )?[^\n]{0,70}into a reusable|build on the new [“"][^”"]+[”"] capability|extend the new [“"][^”"]+[”"] capability|now that [“"][^”"]+[”"][^\n]{0,45}(?:are|is) (?:working|in place)|what decision could i make differently if i turned [“"]|borrow a concrete technique from another field to change what i can create with [“"]|the insight (?:from this case|here) (?:is|:))\b/i;

// Hard-coded topic-specific canned prompts from assignmentSelection.ts that misfire on passing mentions
// (e.g. "still get into the cabin?" firing on a trip-planning thread that explicitly said "not a shopping list").
const CANNED_KEYWORD_TEMPLATE =
  /^(?:which pack would i actually enjoy carrying for a full day and still get into the cabin|turn my wardrobe into a day-by-day outfit plan|could i live out of this bag for a week at home before i leave|what if a correction could improve the very next decision without another scheduled review|what if reopening a thread gave me the best new use for the work we just finished|make the composer suggest something i can do for the first time because the last assignment succeeded|use our separate votes to invent a day neither of us would have planned alone|let me step back into the same observation on my next visit and see what changed|which listings are worth a trip once i count the full round trip|what would make this used (?:pack|item) worth|how could one store visit make the whole secondhand search smarter|use the map to find two projects that could make something together neither could deliver alone|give me two ways into the next shortlist|turn the latest research result into a choice we couldn[’']t have put on the shortlist|choose by the finished fabric|let me predict the next action from what moved|find the first question i could answer by recognition and still get wrong in the field)/i;

// Quoted snippets lifted straight from user/assistant filler, typos, or verb/error fragments.
const WEAK_QUOTED_FRAGMENT =
  /^(?:saying\b|worked$|worked\b|open$|ready$|mean$|parts?$|control$|closing$|machine$|restore$|finish$|setting$|stronger$|actually\b|including\b|shows?\b|underlying\b|overwrote\b|claude\b|codex\b|gemini\b|doesnt$|sectinos$|rescind$|reminder$|interrupted$|recover$|continu\w*$|happen\w*$|reach$|why\b|what\b|how\b|just\b|still\b|really\b)/i;

// Thread-blind canned templates from static routes/checks that often misfire off-topic.
const UNGROUNDED_GENERIC_OPENING =
  /^(?:start at the point where i would actually use|take the strongest proposed solution and construct two almost identical|let me decide whether i need to act from the opening alone|find the moments where my only contribution was to tell the system to keep going|give me a way to find the first missing result without checking every item|show me which parts of the full set i asked for could vanish|make the second visit at my usual entry point|show me the first place the delivered version and the one i actually reach diverge|find one item marked complete that i still cannot use|replay the last case without my reminder|find the observation most likely to reverse the leading recommendation|separate what the checks established from what happens at my usual entry point|find the earliest moment a better decision would have spared me a correction|find the first point where what i can use diverges from what was built|find the first signal that says success even though the action i tried can still fail)/i;

// Replies where the assistant explicitly handed control back to the user for missing facts or a choice.
// Polite optional closing offers ("Let me know if you also want...") at the end of a completed reply
// do NOT mean the assistant is blocked on human input.
const WAITING_ON_HUMAN_TAIL =
  /\b(?:send (?:them|it|those) to me|if you(?:'d| would) rather(?=[^.!?\n]{0,140}(?:\?|, (?:let me know|tell me|choose|confirm|say so|reply)))|which (?:option|one|direction|approach|path) (?:do|would) you (?:want|prefer)|let me know (?:which|whether|what|how you want|if you (?:approve|confirm|authorize|grant|prefer|choose|decided|have the))|tell me (?:which|whether) you (?:want|prefer)|once you (?:send|share|confirm|provide|reply)|(?:drop|paste) (?:it|them) here|want me to [^\n.?]{3,60}\?)\b/i;

// Narrow single-step checks that stop short of any larger outcome or systemic lever.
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

export function isWaitingOnHumanInput(reply: string): boolean {
  const tail = reply.trim().slice(-650);
  if (!tail) return false;
  return WAITING_ON_HUMAN_TAIL.test(tail);
}

function stemToken(token: string): string {
  if (token.length > 6 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 5 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

const INJECTED_LINE =
  /predict (?:the )?(?:next (?:user )?(?:message|prompt)|what the user)|(?:return|output) only (?:the |a )?(?:finished |rewritten )?(?:prompt|assignment)|send the [^\n]{0,40} immediately/i;

export function extractDomainTerms(text: string): Set<string> {
  const cleanLines = text
    .split("\n")
    .filter((line) => !INJECTED_LINE.test(line))
    .join(" ");
  const tokens =
    cleanLines
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/!?\[[^\]]*\]\(t3-context:\/\/v1\/[^\s)]+\)/g, " ")
      .match(/[\p{L}\p{N}][\p{L}\p{N}_]{2,}/gu) ?? [];
  const terms = new Set<string>();
  for (const token of tokens) {
    if (token.length < 3 && !/^\d/.test(token)) continue;
    if (GENERIC_WORDS.has(token)) continue;
    const stemmed = stemToken(token);
    if (GENERIC_WORDS.has(stemmed)) continue;
    terms.add(stemmed);
  }
  return terms;
}

function lexicalWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );
}

// Broder (1997) word 3-shingles preserve clause phrasing & word order so a genuinely
// fresh mechanism sharing the same project nouns is not mistaken for a duplicate.
function wordShingles(text: string, k = 3): Set<string> {
  const seq =
    text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, " ")
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + k <= seq.length; i++) {
    out.add(seq.slice(i, i + k).join(" "));
  }
  return out;
}

function overlapRatio(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.min(a.size, b.size);
}

function jaccardRatio(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

export function hasLiftedFillerQuote(text: string): boolean {
  for (const match of text.matchAll(/[“"]([^”"\n]{2,44})[”"]/gu)) {
    const inner = (match[1] ?? "").trim();
    if (!inner) continue;
    // Mixed-case typos or shouting ("DOeSNT", "wORKED") while allowing legitimate names like "iPhone", "TestFlight", "RouteLLM".
    if (/[A-Z]{2,}[a-z][A-Z]+|^[a-z][A-Z]{2,}|^[A-Z]{2}[a-z]/.test(inner)) return true;
    if (WEAK_QUOTED_FRAGMENT.test(inner)) return true;
  }
  return false;
}

export function evaluateSuggestionQuality(
  suggestion: string,
  context: SuggestionQualityContext,
): SuggestionQualityResult {
  const reasons: SuggestionQualityFailure[] = [];
  const trimmed = suggestion.trim();
  if (trimmed.length < 70 || trimmed.length > MAX_SUGGESTION_CHARS) {
    reasons.push("too_short_or_empty");
    return { ok: false, reasons };
  }

  if (MAD_LIB_TEMPLATE.test(trimmed)) {
    reasons.push("mad_lib_template");
  }

  if (CANNED_KEYWORD_TEMPLATE.test(trimmed)) {
    reasons.push("canned_keyword_template");
  }

  if (hasLiftedFillerQuote(trimmed)) {
    reasons.push("lifted_filler_phrase");
  }

  if (isWaitingOnHumanInput(context.reply)) {
    reasons.push("waiting_on_human_input");
  }

  if (isolatedBatch(trimmed, context.goal)) reasons.push("isolated_batch");
  if (addedRestriction(trimmed, context?.goal)) reasons.push("added_restriction");
  if (switchesObjective(trimmed, context.goal, context.originalGoal)) reasons.push("switches_objective");
  const threadSource = [context.originalGoal ?? "", context.goal, context.reply].join(" ");
  const threadTerms = extractDomainTerms(threadSource);
  const suggestionTerms = extractDomainTerms(trimmed);
  let sharedDomain = 0;
  for (const term of suggestionTerms) {
    if (threadTerms.has(term)) sharedDomain++;
  }

  const isGenericTemplate = UNGROUNDED_GENERIC_OPENING.test(trimmed);
  if (isGenericTemplate) {
    reasons.push("ungrounded_generic_template");
  }

  // Require concrete topical anchoring to this thread whenever the thread itself has domain terms.
  const minAnchors = threadTerms.size >= 6 ? 2 : threadTerms.size >= 2 ? 1 : 0;
  if (minAnchors > 0 && sharedDomain < minAnchors) {
    reasons.push("low_topic_grounding");
  }

  // Cross-turn anti-repetition combining opening-clause match, Broder (1997) 3-word
  // shingle containment, and high-threshold unigram overlap so true restatements stay
  // blocked while fresh mechanisms sharing the same project nouns pass cleanly.
  const opening = trimmed.split(/(?<=[.!?])\s/)[0] ?? trimmed;
  const candWords = lexicalWords(trimmed);
  const candShingles = wordShingles(trimmed, 3);
  let repeated = false;
  for (const prior of context.priorSuggestions ?? []) {
    const p = prior.trim();
    if (!p) continue;
    const pOpening = p.split(/(?<=[.!?])\s/)[0] ?? p;
    const pShingles = wordShingles(p, 3);
    const shingleHit =
      candShingles.size >= 6 && pShingles.size >= 6 && overlapRatio(candShingles, pShingles) >= 0.35;
    if (
      (opening.length >= 24 && p.includes(opening)) ||
      (pOpening.length >= 24 && trimmed.includes(pOpening)) ||
      shingleHit ||
      overlapRatio(candWords, lexicalWords(p)) >= 0.8
    ) {
      repeated = true;
      break;
    }
  }
  if (!repeated) {
    for (const prior of context.sentUserMessages ?? []) {
      const p = prior.trim();
      if (p.length < 40) continue;
      const pOpening = p.split(/(?<=[.!?])\s/)[0] ?? p;
      const pShingles = wordShingles(p, 3);
      const shingleHit =
        candShingles.size >= 6 && pShingles.size >= 6 && overlapRatio(candShingles, pShingles) >= 0.35;
      if (
        (opening.length >= 32 && p.includes(opening)) ||
        (pOpening.length >= 32 && trimmed.includes(pOpening)) ||
        shingleHit ||
        jaccardRatio(candWords, lexicalWords(p)) >= 0.7
      ) {
        repeated = true;
        break;
      }
    }
  }
  if (repeated) {
    reasons.push("repeated_across_turns");
  }

  // Reject suggestions that merely restate the user's last message without advancing past it.
  const goalWords = lexicalWords(context.goal);
  if (goalWords.size >= 6 && jaccardRatio(candWords, goalWords) >= 0.52 && !LEVER_SIGNAL.test(trimmed)) {
    reasons.push("restates_last_request");
  }

  // Reject suggestions that stop at a narrow next test or log check.
  if (
    (NARROW_NEXT_TEST.test(trimmed) || trimmed.split(/\s+/).length < 22) &&
    !LEVER_SIGNAL.test(trimmed)
  ) {
    reasons.push("narrow_next_test_only");
  }

  // Never pretend a failed, frustrated, or clearly unfinished turn succeeded.
  if (
    (context.turnKind === "failed_run" ||
      context.turnKind === "frustrated_correction" ||
      context.unfinished === true) &&
    CELEBRATORY_SUCCESS.test(trimmed)
  ) {
    reasons.push("pretends_broken_turn_succeeded");
  }

  // A research answer (without an explicit advice-only ban) should lead to a decision
  // or safe actionable next step rather than trapping the user in "advice only, no changes yet".
  if (
    context.turnKind === "research_answer" &&
    !context.advisory &&
    /\b(?:advice only,\s*no changes|keep this advisory|do not make any changes|no changes yet)\b/i.test(
      trimmed,
    )
  ) {
    reasons.push("research_stuck_in_advice");
  }

  // On Cycle 2+ after a shipped feature, when the latest exchange produced concrete new
  // artifacts/routes/workflows/claims absent from prior turns, require anchoring to at least
  // one new term so the second suggestion cannot swap places with the first.
  if (
    context.turnKind === "post_success" &&
    context.produced &&
    Array.isArray(context.priorProduced) &&
    context.priorProduced.length > 0
  ) {
    const cleanRoutes = (context.produced.routes ?? []).map((r) =>
      String(r).replace(/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?=\/|$)/i, ""),
    );
    const producedText = [
      ...(context.produced.artifacts ?? []),
      ...cleanRoutes,
      ...(context.produced.workflows ?? []),
      ...(context.produced.verifiedClaims ?? []),
    ].join(" ");
    const priorTerms = extractDomainTerms(
      [context.originalGoal ?? "", ...context.priorProduced].join(" "),
    );
    const newProducedTerms = [...extractDomainTerms(producedText)].filter((t) => !priorTerms.has(t));
    if (newProducedTerms.length >= 2 && !newProducedTerms.some((t) => suggestionTerms.has(t))) {
      reasons.push("ignores_new_result");
    }
  }

  // Reject robotic paranoid failure-hunting tack-ons on completed, research, or advisory turns.
  if (
    (context.turnKind === "post_success" ||
      context.turnKind === "question_advice" ||
      context.turnKind === "research_answer") &&
    PARANOID_BOILERPLATE.test(trimmed)
  ) {
    reasons.push("paranoid_failure_boilerplate");
  }

  // Require a constructive or analytical lever so suggestions stay concrete without forcing
  // paranoid failure-mode clauses onto normal forward-looking next steps.
  const hasLever = LEVER_SIGNAL.test(trimmed);
  const hasFalsifier = FALSIFIER_SIGNAL.test(trimmed);
  const wordCount = trimmed.split(/\s+/).length;
  const substantiveAnchored = wordCount >= 45 && sharedDomain >= 3;
  if (substantiveAnchored ? !hasLever && !hasFalsifier : !hasLever) {
    reasons.push("weak_ambition_no_mechanism_or_falsifier");
  }

  return { ok: reasons.length === 0, reasons };
}
