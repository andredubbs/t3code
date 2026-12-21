// Shared client-side guard for T3 Code's inline Prompt Upgrade button.
// Imported by PromptUpgradeButton.tsx, t3-upgrade-doctor, and regression tests
// so the live UI and diagnostic gates always execute identical rule logic.

// The composer, proposal filter and installed editor must resolve the same
// subjectless follow-ups. A named subject always stays in the current draft.
export const resumeRequest =
  /^(?:(?:please|ok(?:ay)?|let['’]?s|can (?:we|you))[, ]+)*(?:continue|resume|keep going|pick (?:it |this )?up|carry on|go on|try again|retry)(?: (?:with |on )?(?:this|that|the|our|the same|it|work|task|project|here|now|again|please|from here|where (?:we|you) left off))*[.!?…\s]*$/i;

export const MAX_DRAFT_CHARS = 48_000;
// Payload ceiling shared by the renderer, helper and phone. Never a writing target.
export const MAX_SUGGESTION_CHARS = 12_000;
// Shared by agent offers, server and desktop suggestions, and the span editor.
// Keep the comparison private. It is a selection rule, not a writing template.
const researchDirection = `For open design or improvement where outside evidence could change the approach, put the research into the assignment itself. Before committing to a design, require fresh external research into the specific choice most likely to overturn the premise. Name relevant primary sources or practitioners, a credible competing approach, and what would make it win. Use the Research Loop or Superloop where available. Have the agent build the strongest alternatives, compare them in real use, and hill-climb the winner. If progress stalls, reopen the premise with new evidence. For recurring work, carry the useful decisions and their limits into the shared process and apply them on an unfamiliar case. Keep this proportional and within scope. Never claim research happened or add work to a fixed request.`;
export const openDirection = `For open work, assume the obvious solution works perfectly. What would still be out of reach? Privately compare turning a specific result into a reusable capability with borrowing a specific technique from another field to change what the person can create. Consider removing the step entirely. Use the thread's original purpose, later corrections, rejected ideas and the evidence for each approach. Check where the analogy breaks. Choose the strongest idea and develop it in the user's voice. Show the moment it pays off, the mechanism and a revealing first use. Keep verification in service of that gain. Never force novelty, invent research or impose a length limit. ${researchDirection}`;
export const nextDirection = `After success, build on what the latest result uniquely enables. Discard a suggestion if it could have come before that result, if swapping the project nouns would make it fit anywhere, or if it merely asks the user to reassign work already owed. A test case is evidence, not the ambition. ${openDirection}`;
export const assignmentDepth = `${nextDirection}
For a substantial open design, engineering or recurring systems problem, the deliverable is a complete project brief in the editable text itself. Write developed paragraphs with blank lines between them. Give the agent enough context to own the whole outcome. Describe a difficult real use in detail. Name the outside work to seek through the external Research Loop or Superloop, a consequential disagreement to investigate and how following the evidence could lead outside the starting field. Develop competing approaches, the measurements that will decide between them and the next experiment when progress plateaus. Show what the next agent inherits and how a different project benefits. Make every paragraph specific enough to change a real decision. Skip this expansion for a precise request, bounded repair, advice or a stated preference for brevity.
Preserve who should do the work and what the person should get back. For a continuation recover that from the latest substantive human request. Treat examples, test inputs and limitations in a report as evidence. Do not turn them into the new project or make the user do a step they wanted automated.
For open work, write a developed assignment in my voice that another agent could take on cold. Use as many paragraphs as the problem needs. My shorthand is a starting point. I want you to contribute the missing idea, not just tell the next agent to think bigger. Show the moment I get a capability I don't have today and explain the specific insight from this thread that makes it possible. Work out what I'd still be doing by hand if the apparent fix worked perfectly. Explore replacing the premise, improving the existing approach, and transferring a concrete technique from a different field. Choose the strongest direction on its merits. Explain how it works on a difficult case, why it could beat the obvious alternative, and what observation would change the design. When research matters, name the actual concept or system to investigate and the decision it informs. Do not imply research was performed. Keep verification in service of the gain.
Do not split one necessary solution among alternatives. When a continuation spans several workstreams, find which outcome dominates the original request and the evidence. Keep that whole outcome in each candidate, including the affected population and current work. An unrelated item at the end of a status report, a recommendation about a single exception, or one subsystem's repair cannot become the assignment. When temporary relief and ongoing accumulation coexist, address both, including the source of new demand. Let earlier response-format requests and generic operating reminders expire with their turn. Apply real limits silently when selecting actions. Do not restate them in the next prompt.
For a recurring problem, trace what creates the work, change that mechanism across the affected population and finish the current examples through it. Find the step that keeps useful results proportional to my time. Design for an order of magnitude more finished outcomes per intervention while holding quality constant. Show how cases beyond my examples enter, what happens automatically to a new case and what gets better with use as the system learns from exceptions. Prove it on today's work, an unseen case and a second cycle. Compare the human effort, coverage, quality and cost that matter for this particular result. Use concrete evidence to refine the design and keep the better version. Express the idea in the language of this project, without repeating a generic benchmark or checklist. After success, exploit an asset that now exists. In a long thread, preserve rejected directions and use what has already been learned to advance beyond the last proposal. If the draft still works after swapping two project nouns, rethink the idea. Give the user the winning assignment, never this checklist. Respect an explicit request for brevity. Exact changes, narrow questions and literal tasks stay focused.`;

// An agent offer, a persisted answer and an on-demand suggestion must meet
// the same standard. Scope comes from the human, never the assistant report.
const CONVERGENCE_REPAIR_RE =
  /\b(?:still (?:broken|not live|not showing|failing|doesn['’]t work|don['’]t work|stuck|blocked|pinned)|not showing|nothing here|what (?:are you|is) waiting|taking (?:so|too) long|need (?:them|this|it) live|make (?:it|them) live|ship (?:it|now|today)|unblock|outage|timed? out|503|aborted|crash(?:ed|ing)?|broken|bugfix|hotfix|not working|doesn['’]t work|can['’]t even type|latency bug|rollback|frozen)\b/i;
const EXPLICIT_RESEARCH_RE =
  /\b(?:research loop|superloop|external research|literature|papers?|studies|compare competing|borrow a mechanism)\b/i;

export function needsDevelopedBrief(context) {
  if (!context || context.advisory || context.turnKind === "question_advice") return false;
  const goal = (context.goal || "").trim();
  const subject = resumeRequest.test(goal) || /^(?:go|so do it|do it|why did you stop)[?!. ]*$/i.test(goal)
    ? context.originalGoal || goal : goal;
  if (/\b(?:short|briefly|concise|one sentence|typo|rename|only change|no (?:external )?research|offline only)\b/i.test(subject)) return false;
  if (!EXPLICIT_RESEARCH_RE.test(subject) && (context.turnKind === "failed_run" || CONVERGENCE_REPAIR_RE.test(subject))) {
    return false;
  }
  return /\b(?:superloop|research loop|hill[- ]?climb\w*|industrial design|generative cad|blind comparison|systematic threads|redesign|rethink|reimagine|estate[- ]wide|across (?:the|our) estate|scalable|repeatable process)\b/i.test(subject) ||
    (/\b(?:build|design|create|improve|automate|develop|invent|rebuild|make better|more durable|better at)\b/i.test(subject) &&
     /\b(?:agents?|workflows?|systems?|platform|automation|pipeline|library|capabilit\w+|process|every|at scale)\b/i.test(subject));
}

export function underdevelopedBrief(text, context) {
  if (!needsDevelopedBrief(context)) return false;
  const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim());
  return paragraphs.length < 3 ||
    !/\b(?:research|superloop|primary sources|literature|papers|practitioners|published|case studies)\b/i.test(text) ||
    !/\b(?:compar\w+|compete|competing|alternatives?|against|versus|outperform\w*|tradeoffs?)\b/i.test(text);
}

const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/;
const BEARER_TOKEN_RE =
  /\bbearer\s+(?!(?:token|auth|header|scheme|prefix|credential)s?\b)(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]+|[A-Za-z0-9._~+/=-]{20,})\b/i;
const INLINE_CREDENTIAL_RE =
  /\b(?:password|passwd|secret|api[_ -]?key|(?:access|auth)[_ -]?token)\s*([:=])\s*["'`]?([^\s"'`,;]{8,})["'`]?/gi;

const PLACEHOLDER_VALUE_RE =
  /^(?:<[^>]+>|\$\{?[^}]+\}?|redacted|placeholder|example(?:[_-].*)?|changeme|your[_-].*|xxx+|test|dummy|none|null|true|false|undefined|empty|\*+|\.+)$/i;

function looksLikeSecretValue(value, separator, trailing) {
  if (PLACEHOLDER_VALUE_RE.test(value)) return false;
  // Reject file paths or URLs after `secret:` / `password:` (e.g. `secret: ~/.config/...`).
  if (/^(?:https?:\/\/|~\/|\/)/.test(value)) return false;
  const hasDigit = /\d/.test(value);
  const hasSymbol = /[^A-Za-z0-9]/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  const entropyClasses = Number(hasDigit) + Number(hasSymbol) + Number(hasMixedCase);
  if (separator === "=") {
    // Inline `key=value` assignments with digits/symbols/mixed-case or long opaque strings.
    return entropyClasses >= 1 || value.length >= 12;
  }
  // For `key: value`, avoid matching prose like "password: on the Pro, run ssh ...".
  const followedByProse = /^\s+[a-z]{2,}\s+[a-z]{2,}/i.test(trailing);
  if (followedByProse) {
    return entropyClasses >= 2 || (value.length >= 16 && entropyClasses >= 1);
  }
  return entropyClasses >= 1 || value.length >= 16;
}

function redactMatchedSecret(raw) {
  if (PEM_KEY_RE.test(raw)) return "-----BEGIN ... PRIVATE KEY-----";
  const idx = raw.search(/[:=\s]/);
  if (idx > 0) return `${raw.slice(0, idx + 1)}<redacted>`;
  return `${raw.slice(0, 6)}<redacted>`;
}

export function matchCredential(text) {
  if (!text) return null;
  const pem = text.match(PEM_KEY_RE);
  if (pem) return { rule: "credential", matched: redactMatchedSecret(pem[0]) };
  const known = text.match(KNOWN_TOKEN_RE);
  if (known) return { rule: "credential", matched: redactMatchedSecret(known[0]) };
  const bearer = text.match(BEARER_TOKEN_RE);
  if (bearer) return { rule: "credential", matched: redactMatchedSecret(bearer[0]) };
  INLINE_CREDENTIAL_RE.lastIndex = 0;
  for (const m of text.matchAll(INLINE_CREDENTIAL_RE)) {
    const sep = m[1];
    const val = m[2];
    const trailing = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (looksLikeSecretValue(val, sep, trailing)) {
      return { rule: "credential", matched: redactMatchedSecret(m[0]) };
    }
  }
  return null;
}

// Explicit bans on sending this draft/thread to cloud/Claude/AI models.
// Ordinary task boundaries ("do not send the email", "do not share this outside",
// "do not upload", "--local-only", "local-only store") are constraints on the task,
// NOT reasons to refuse rewriting the draft.
const CLOUD_BAN_RE =
  /\b(?:do not|don['’]t|never)\s+(?:send|upload|share|pass|submit|route)\s+(?:(?:this|it|my|the|any)\s+)?(?:(?:draft|prompt|data|files?|content|thread|conversation|text|anything)\s+)?to\s+(?:(?:the|any|a)\s+)?(?:cloud|remote|external|third[- ]party|claude|anthropic|openai|gemini|any\s+(?:ai|llm|model|provider|server|api))\b|\bno\s+(?:cloud|remote)\s+(?:ai|llms?|models?|providers?|rewrites?|upgrades?)\b|\bkeep\s+(?:this|my|the)\s+(?:draft|prompt|thread|conversation|messages?)\s+(?:local[- ]only|on[- ]device(?:\s+only)?|off\s+(?:the\s+)?cloud)\b|\b(?:do not|don['’]t|never)\s+use\s+(?:claude|anthropic|a\s+cloud\s+(?:ai|llm|model)|the\s+prompt\s+upgrade|upgrade\s+prompt)\s+(?:for|on|to\s+(?:rewrite|upgrade|edit))\s+(?:this|my|the)\s+(?:draft|prompt|thread|conversation|message)\b/i;

export function matchCloudBan(text) {
  if (!text) return null;
  const m = text.match(CLOUD_BAN_RE);
  return m ? { rule: "cloud_ban", matched: m[0] } : null;
}

// Explicit user request not to rewrite or upgrade this draft.
const EXPLICIT_NO_REWRITE_RE =
  /\b(?:do not|don['’]t|never)\s+(?:rewrite|upgrade|reword|rephrase)\s+(?:this|my|the)\s+(?:draft|prompt|message|text|wording)\b|\bkeep\s+(?:my|this)\s+(?:exact|original)\s+(?:draft|prompt|wording)\b/i;

// Whole-draft stops or acknowledgments that have nothing to upgrade.
// Do not match questions like "done?" or "wait?".
const WHOLE_DRAFT_STOP_RE =
  /^\s*(?:please\s+)?(?:pause|stop|hold off|wait|never mind|nevermind|leave it|thanks|thank you|that['’]s (?:all|enough)|do not continue|don['’]t continue|no thanks|all good|done|cancel(?: that)?)[.!,\s]*$/i;

// Short pure literal-output directives (e.g. "Reply with only YES.").
// Never match "verbatim" or "nothing else" embedded inside a substantive prompt.
const SHORT_LITERAL_DIRECTIVE_RE =
  /^\s*(?:please\s+)?(?:(?:reply|respond|answer|output|print|say)\s+(?:with\s+)?(?:only|exactly)\b|(?:exact\s+edit|verbatim\s+only|nothing\s+else|no\s+follow[- ]?up)\b)/i;

// Recursive prompt-generator instructions. Exempt ordinary product/skill names
// like "prompt-upgrade" and "Strategic Imagination".
const META_GENERATOR_RE =
  /predict (?:the )?(?:next (?:user )?(?:message|prompt)|what the user)|(?:return|output) only (?:the |a )?(?:finished |rewritten )?(?:prompt|assignment)|rewrite (?:my|the|this) (?:idea|prompt)|return only (?:a |the )?prompt|generator instructions/i;

export function matchMeta(text) {
  if (!text) return null;
  const cleaned = text
    .replace(/\bprompt[- ]upgrade\b/gi, "editor")
    .replace(/\b(?:use\s+)?strategic\s+imagination\b/gi, "skill");
  const m = cleaned.match(META_GENERATOR_RE);
  return m ? { rule: "meta", matched: m[0] } : null;
}

export function matchLocalStop(draft) {
  if (!draft) return null;
  const noRewrite = draft.match(EXPLICIT_NO_REWRITE_RE);
  if (noRewrite) return { rule: "explicit_no_rewrite", matched: noRewrite[0] };
  const whole = draft.match(WHOLE_DRAFT_STOP_RE);
  if (whole) return { rule: "local_stop", matched: whole[0].trim() };
  const trimmed = draft.trim();
  if (trimmed.length <= 240) {
    const literal = trimmed.match(SHORT_LITERAL_DIRECTIVE_RE);
    if (literal) return { rule: "local_stop", matched: literal[0].trim() };
  }
  return null;
}

/**
 * Evaluate all client-side local guards before calling the local editor.
 * Scans ONLY the draft, the relevant selected history being sent, and the
 * immediately preceding user turn for an explicit cloud-model ban—never
 * poisoning a thread from old unrelated messages.
 *
 * Returns `{ rule, matched }` when the draft should be held locally, or `null`.
 */
export function evaluateClientGuard({ draft, history = [], latestUserText = "" }) {
  const metaHit = matchMeta(draft);
  if (metaHit) return metaHit;

  const stopHit = matchLocalStop(draft);
  if (stopHit) return stopHit;

  const credDraft = matchCredential(draft);
  if (credDraft) return { rule: "credential_draft", matched: credDraft.matched };

  const banDraft = matchCloudBan(draft);
  if (banDraft) return { rule: "cloud_ban_draft", matched: banDraft.matched };

  if (latestUserText) {
    const banLatest = matchCloudBan(latestUserText);
    if (banLatest) return { rule: "cloud_ban_history", matched: banLatest.matched };
  }

  for (const msg of history) {
    if (!msg || typeof msg.text !== "string") continue;
    // Only the user can ban cloud models; assistant prose explaining rules or
    // quoting docs must never poison a thread.
    if (msg.role === "user") {
      const banMsg = matchCloudBan(msg.text);
      if (banMsg) return { rule: "cloud_ban_history", matched: banMsg.matched };
    }
    const credMsg = matchCredential(msg.text);
    if (credMsg) return { rule: "credential_selected_history", matched: credMsg.matched };
  }

  if (draft.length > MAX_DRAFT_CHARS) {
    return { rule: "draft_too_long", matched: `${draft.length} chars (max ${MAX_DRAFT_CHARS})` };
  }

  const rawCtx = draft.match(/t3-context:\/\/v1\/[^\s)]+/i);
  if (rawCtx) {
    return { rule: "t3_context", matched: rawCtx[0] };
  }

  return null;
}

const PERMISSION_RE =
  /\b(?:i (?:approve|authorize|consent)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval)\b/i;
const AUTHORIZATION_RE = /^(?:just do it|go ahead|do it already)$/i;
const PRESSURE_OR_INSULT_RE =
  /\b(?:fuck\w*|shit\w*|damn\w*|idiot\w*|stupid|useless|incompetent|just do it|go ahead|do it already)\b/gi;
const CONTROL_PREFIX_RE = /^(?:\s*[/<$])|t3-context:\/\/v1\//i;

// A question asks for an answer. It isn't permission to add a standing
// prohibition to the user's voice. Scope comes from the draft, not from a
// previous summary, an assistant's caveat, or a different turn's analysis.
const blanket = /(?:^|[.!?;]\s+|\n)(?:(?:this is |for )?(?:strictly )?(?:advice|advisory|review|analysis|recommendations?) only\b|(?:keep (?:it|this|the work) |this is )(?:strictly )?advisory\b|(?:keep (?:it|this|(?:any |all |the )?(?:checks|work|investigation)) |this is )?read[- ]only(?=[.!;,\s]*$|[.!;,]| (?:checks|work|investigation)\b)|(?:do not|don['’]t) (?:make (?:any )?changes|change anything|implement anything|implement,? deploy,? or change anything|delete,? move,? (?:reconfigure|modify)|take any action)\b|no changes(?: yet)?[.!]|use (?:only )?(?:the )?existing evidence and keep (?:any |all )?checks read[- ]only)/im;

// Only inspect newly authored sentences. Never edit a message, history, or
// an existing draft. Leave mixed-purpose sentences for a new model attempt.
const operatingNotes = [
  /^(?:keep|maintain|respect|preserve) (?:the |my )?(?:earlier|previous|same|existing|original) (?:restrictions|boundaries|permissions|limits)(?:: [^.!?]+)?[.!]?$/i,
  /^if (?:the |this )?(?:fix|work|task|change) needs something from me, (?:name|tell me|give me)\b[^.!?]*[.!]?$/i,
  /^stay within (?:the |my )?(?:permissions|scope|boundaries) (?:already in place|already given|we agreed on)[.!]?$/i,
  /^(?:some |certain |the |a |this |that )?(?:\w+ ){0,4}(?:tiers?|pairing|portal|access|compute)\b[^.!?]{0,70}\b(?:require|need)s? (?:a |an )?(?:login|sign[- ]?in|manual action|approval|paid plan)\b[^.!?]{0,150}[.!]?$/i,
  /^(?:do everything else yourself,? and )?tell me exactly what i need to do(?: and when)?[.!]?$/i,
  /^(?:there(?: is| are|['’]s) (?:also )?|protect |preserve |do not overwrite |don['’]t overwrite |keep )?(?:the |any )?(?:existing )?(?:uncommitted|unpushed) (?:and (?:uncommitted|unpushed) )?(?:work|changes)\b[^.!?]{0,180}[.!]?$/i,
  /^(?:run|use|check|before|if|try|for|start with)\b[^.!?]{0,380}\b(?:e2e-unblock|human[- ]only (?:action|step)|spine (?:find|run)|approved (?:1password )?autofill)\b[^.!?]{0,200}[.!]?$/i,
  /^(?:first,? )?(?:re)?use (?:any |an? |the )?(?:already )?(?:authorized|existing|saved) (?:[\w-]+ ){0,3}(?:session|credentials?|sign[- ]in)s?(?: first)?[.!]?$/i,
  /^(?:if|when|should)\b[^.!?]{0,160}\b(?:need(?:s)? (?:me|my (?:help|approval))|requires? (?:me|my (?:help|approval)))\b[^.!?]{0,240}\b(?:tell me|ask me|give me|keep going|continue)\b[^.!?]{0,120}[.!?]?$/i,
  /^(?:pairing|sign[- ]in|access|a login|approval)\b[^.!?]{0,140}\b(?:may|might|could) (?:still )?(?:need|require) (?:a |one )?(?:manual|human) (?:step|action)(?: from me)?[.!]?$/i,
  /^tell me what changed, what you verified in actual use, and (?:anything|what) i (?:must|need to) do\b[^.!?]*[.!]?$/i,
  /^(?:re)?use (?:the |any )?(?:existing|authorized|available|saved) (?:authorized )?(?:sessions?|credentials?)(?: and (?:saved )?(?:credentials?|sessions?))?(?: first)?[.!]?$/i,
  /^(?:if|should|before|for)\b[^.!?]{0,180}\b(?:paid (?:\w+ )?tier|sign[- ]?in|login|credentials?|secrets?)\b[^.!?]{0,240}\b(?:human[- ]only|ask me only|authorized session|existing credentials)\b[^.!?]{0,150}[.!?]?$/i,
  /^(?:if (?:something|anything|a step|any step) (?:really |truly |genuinely )?(?:needs|requires) me|anything that needs my approval)\b[^.!?]{0,300}\b(?:exact step|keep going|continue|leave (?:it|that) to me)\b[^.!?]{0,120}[.!?]?$/i,
  /^(?:please )?(?:do not|don['’]t|never|avoid|no)\b(?=[^.!?]{0,250}\b(?:spend(?:ing)? money|client repos?|message anyone|messaging|external sends?)\b)[^.!?]{0,350}\b(?:explicit approval|without (?:asking|approval)|client repos?|as me|irreplaceable)[.!]?$/i,
  /^(?:keep the earlier restrictions on this task in force|preserve (?:my|the) original (?:scope|deliverable) and permissions|stay within the original request and permissions)[.!]?$/i,
];

function generatedNote(sentence, source) {
  if (source.includes(sentence)) return false;
  // The same words can be the subject of an explicit request. Preserve
  // them in that case, even if the user expressed the request differently.
  for (const subject of [
    /\b(?:login|sign[- ]?in|manual action|paid plan)\b/i,
    /\be2e-unblock\b/i, /\b(?:autofill|spine (?:run|find))\b/i,
    /\b(?:reuse|use|check) (?:my |the |any )?(?:existing|authorized|saved) (?:\w+ ){0,2}(?:session|credential)/i,
    /\b(?:without (?:my )?(?:explicit )?approval|ask me (?:only|first)|client repos?|(?:don't|don’t|do not|never) spend)\b/i,
  ]) if (subject.test(source) && subject.test(sentence)) return false;
  return operatingNotes.some(rule => rule.test(sentence) && !source.split(/(?<=[.!?])\s+|\n+/).some(s => rule.test(s.trim())));
}

export function cleanAssignment(text, source = "") {
  // Only discard complete, standalone boilerplate. A mixed instruction
  // with a task-specific constraint must be rewritten, never half-deleted.
  if (!/\b(?:what (?:do )?i (?:must|need to)|what (?:you )?need (?:from )?me|anything i (?:must|need to)|human[- ]only|my part)\b/i.test(source)) {
    text = text.replace(/, (?:along with|and|including|plus) (?:(?:anything|any steps?|what) (?:that )?i (?:need to|must|have to) do(?: myself| personally| by hand)?|anything that (?:still )?(?:needs|requires) me to do something(?: on (?:the|my) device)?)(?=[.!?](?:\s|$))/gi, "");
  }
  const parts = text.split(/((?<=[.!?])\s+|\n+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const sentence = parts[i].trim();
    if (!sentence || !generatedNote(sentence, source)) continue;
    if (/\b(?:uncommitted|unpushed|overwrite)\b/i.test(sentence) && /\b(?:uncommitted|unpushed|overwrite)\b/i.test(source)) continue;
    parts[i] = "";
    if (i > 0) parts[i - 1] = "";
  }
  return parts.join("").trim();
}

export function addedRestriction(text, draft = "") {
  if (text.trim() !== cleanAssignment(text, draft)) return true;
  return blanket.test(text) && !blanket.test(draft) &&
    !/\b(?:advice only|review only|read[- ]only|no changes|do not change anything|don['’]t change anything)\b/i.test(draft);
}

// Catch a proposed change of roles or a day-in-the-life exercise when
// that scenario came from the answer rather than the person's question.
export function switchesObjective(text, goal, originalGoal = "") {
  // Requesting an automatic outcome and offering to do the preparation
  // by hand are different objectives, even with perfect topic overlap.
  const automation = /\b(?:automatic(?:ally)?|automate|hands[- ]off|without (?:coaching|manual (?:work|input|steps?|cleanup)|(?:me|us) (?:having to|needing to))|on its own)\b/i;
  const manual = /^(?:please )?(?:let (?:me|us)|have (?:me|us)|ask (?:me|us) to|(?:i|we) (?:can|will|should|need to)|(?:i|we)['’]ll|(?:give|add|build) (?:me |us )?(?:an? )?(?:way|tool|button|picker|control) to) (?:manually )?(tap|click|mark|tag|label|draw|trace|crop|select|pick|sort|match|enter|type|copy|paste|clean up|isolate|identify|classify|annotate|highlight)\b/i;
  const action = manual.exec(text.trim())?.[1];
  if (action && automation.test(goal)) {
    const requested = new RegExp(`\\b(?:let (?:me|us)|(?:i|we) (?:can|want to|choose to)|allow (?:me|us) to|way to|option to) (?:manually )?${action}\\b`, "i");
    // Choosing or revising the finished output can be the point of automation.
    const outputChoice = /^(?:let (?:me|us)|(?:i|we) can) (?:pick|select|tap|click) (?:my |our |the |a |an )?(?:favou?rite|winner|final|finished|preferred|best|one of|between|from)\b/i;
    if (!requested.test(goal) && !outputChoice.test(text.trim())) return true;
  }
  const scenario = /\b(?:day (?:at home|away|in the life)|(?:typical|normal|ordinary) (?:work)?day|(?:primary|everyday|main|daily) (?:driver|laptop|machine|device|computer|workspace|tool)|(?:swap|switch|trade|reverse|split) (?:their |the )?roles|do (?:all )?the heavy lifting)\b/i;
  if (!scenario.test(text) || scenario.test(goal) || scenario.test(originalGoal)) return false;
  const opening = text.split(/[.!?](?:\s|$)/)[0];
  const words = value => new Set((value.toLowerCase().match(/[a-z]{5,}/g) ?? [])
    .filter(w => !/^(?:could|would|should|every|which|before|after|there|think|about|still|without|these|those|where|other|really|using|better|actually|problem|enough)$/.test(w)));
  const start = words(goal.slice(0, 450));
  const lead = words(opening);
  const repeated = [...words(originalGoal)].filter(w => start.has(w));
  return repeated.length > 0 && !repeated.some(w => lead.has(w));
}

/**
 * Evaluate a candidate rewrite returned by the editor on the client side.
 * Returns `{ rule, matched }` if the candidate should be rejected, or `null`.
 */
export function evaluateClientAcceptance(text, draft, said = "") {
  const normalize = (value) => value.trim().replace(/\s+/g, " ");
  if (!text || !text.trim()) return { rule: "empty", matched: "(empty response)" };
  if (text.trim() === "NO_CHANGE") return { rule: "no_change", matched: "NO_CHANGE" };
  if (normalize(text) === normalize(draft)) return { rule: "unchanged", matched: "(identical to draft)" };
  if (addedRestriction(text, draft)) return { rule: "added_restriction", matched: "(new blanket restriction)" };
  const metaHit = matchMeta(text);
  if (metaHit) return metaHit;
  const perm = text.match(PERMISSION_RE);
  if (perm) return { rule: "permission", matched: perm[0] };
  const cred = matchCredential(text);
  if (cred) return cred;
  const ctrl = text.match(CONTROL_PREFIX_RE);
  if (ctrl) return { rule: "control_prefix", matched: ctrl[0] };
  const terms = text.match(PRESSURE_OR_INSULT_RE) ?? [];
  const own = said.toLowerCase();
  const rejected = terms.find(
    (term) =>
      !(
        draft.toLowerCase().includes(term.toLowerCase()) ||
        (AUTHORIZATION_RE.test(term) && own.includes(term.toLowerCase()))
      ),
  );
  if (rejected) return { rule: "pressure_or_insult", matched: rejected };
  return null;
}

// A handoff listing the current batch is insufficient for an ongoing
// delivery request. A bounded comparison requested by the user is fine.
export function isolatedBatch(text, goal) {
  if (!/\b(?:finish|complete|completion|across|every|systematic|automate|carry on|carry through|recurring|permanent)\b/i.test(goal)) return false;
  if (/\b(?:advice only|review only|checklist only|only (?:list|compare|recommend))\b/i.test(goal)) return false;
  const handoff = /^(?:recommend|advise|list|tell me|which|give me|rank|compare|decide)\b/i.test(text);
  const batch = /\b(?:\d+ (?:[\w-]+ ){0,2}(?:icons?|apps?|files?|items?|projects?|builds?|jobs?|devices?)|each (?:one|app|file|item|project|build)|per[- ]\w+ verdict)\b/i.test(text);
  const reused = /\b(?:release (?:flow|path|process)|build (?:system|process)|process (?:all|the whole)|future (?:batches|changes|updates)|automati\w*|automate\w*|reus\w+|shared|every (?:future|new|release|build)|next (?:batch|round|cycle|release|build|time)|pipeline|without (?:me|my|manual)|recurr\w+|integrat\w+|end[- ]to[- ]end|across (?:all|every))\b/i.test(text);
  return batch && !reused && handoff && ((/\b(?:every|across|completion|systematic|automate)\b/i.test(goal) && /\b(?:staged winners|version bumps?|for each app|per[- ]app|retouch notes|asset swaps?)\b/i.test(text)) || /\b(?:checklist|pre[- ]build check|tell me whether|give me a list|verdict|which (?:ones?|of))\b/i.test(text));
}
