// Shared client-side guard for T3 Code's inline Prompt Upgrade button.
// Imported by PromptUpgradeButton.tsx, t3-upgrade-doctor, and regression tests
// so the live UI and diagnostic gates always execute identical rule logic.

export const MAX_DRAFT_CHARS = 48_000;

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
  /\b(?:do not|don['’]t|never)\s+(?:send|upload|share|pass|submit|route)\s+(?:(?:this|it|my|the|any)\s+)?(?:(?:draft|prompt|data|files?|content|thread|conversation|text|anything)\s+)?to\s+(?:the\s+)?(?:cloud|remote|external|third[- ]party|claude|anthropic|openai|gemini|any\s+(?:ai|llm|model|provider|server|api))\b|\bno\s+(?:cloud|remote)\s+(?:ai|llms?|models?|providers?|rewrites?|upgrades?)\b|\bkeep\s+(?:this|my|the)\s+(?:draft|prompt|thread|conversation|messages?)\s+(?:local[- ]only|on[- ]device(?:\s+only)?|off\s+(?:the\s+)?cloud)\b|\b(?:do not|don['’]t|never)\s+use\s+(?:claude|anthropic|a\s+cloud\s+(?:ai|llm|model)|the\s+prompt\s+upgrade|upgrade\s+prompt)\s+(?:for|on|to\s+(?:rewrite|upgrade|edit))\s+(?:this|my|the)\s+(?:draft|prompt|thread|conversation|message)\b/i;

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

/**
 * Evaluate a candidate rewrite returned by the editor on the client side.
 * Returns `{ rule, matched }` if the candidate should be rejected, or `null`.
 */
export function evaluateClientAcceptance(text, draft, said = "") {
  const normalize = (value) => value.trim().replace(/\s+/g, " ");
  if (!text || !text.trim()) return { rule: "empty", matched: "(empty response)" };
  if (text.trim() === "NO_CHANGE") return { rule: "no_change", matched: "NO_CHANGE" };
  if (normalize(text) === normalize(draft)) return { rule: "unchanged", matched: "(identical to draft)" };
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
