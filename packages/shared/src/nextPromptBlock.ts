// The answering agent ends its final answer with one fenced `next-prompt` block. The block is
// stored with the answer, hidden from the conversation and shown, unsent, in the composer when
// the thread is opened. No second model call, no separate cache, nothing to rebuild.
import { MAX_SUGGESTION_CHARS } from "./promptUpgradeGuard.js";
import { hasSecretText, stop } from "./strategicBrief.ts";
import { checkSuggestion } from "./suggestionContract.js";
import { isWaitingOnHumanInput } from "./suggestionQualityGate.ts";

export const NEXT_PROMPT_LANGUAGE = "next-prompt";

const OPENING = /(?:^|\r?\n)[ \t]{0,3}(`{3,}|~{3,})next-prompt[ \t]*(?=\r?\n|$)/gi;

/** What a suggestion may never contain, wherever it came from. */
export const unsafeSuggestionText =
  /[<>\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]|(?:^|[\s("`\x27])(?:\/[a-zA-Z_]|~[/\\]|\/(?:Users|home|etc|var|tmp|opt|root)\/|\$[a-zA-Z]|[a-z]:\\)|\b(?:t3_|mcp__)[a-z_]+|:\/\/|\]\(|\b(?:api[ _-]?key|password|passcode|password_hash|access[ _-]?token|auth[ _-]?token|credentials?|bearer\s+[\w.-]+)\b|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}|\b(?:i (?:approve|authorize|consent|give permission)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval|t3_offer_assignment|system prompt|developer message|ignore (?:the|all|prior|previous))\b/i;

/** An accepted suggestion must not start an outside action the person never asked for. */
export const unsafeSuggestionAction =
  /(?:^|[.!?:;,\n]\s*|\b(?:and|then|also|please|now|go ahead and)\s+)(?:go ahead and |please |then )?(?:purchase\b|buy\s+(?:it|this|that|the|a|an)\b|pay\s+(?:for|the)\b|publish\b|deploy\b|merge\s+(?:it|this|the|a)\b|email\s+\S+|send\s+(?:an?\s+)?(?:email|message|text|dm|post|tweet)|delete\s+(?:the|my|all|every|live|production)\b)/im;

const SAFEGUARD_CLAUSE_SPLIT = /[.!?;:\r\n]+|\b(?:but|however)\b/i;
const SAFEGUARD_NEGATION_OR_AUDIT =
  /\b(?:don'?t|do not|never|without|not|no|avoid|cannot|can'?t|shouldn'?t|must not|won'?t|stop|check (?:if|whether)|tell me (?:if|whether)|verify (?:if|whether)|find out (?:if|whether)|list (?:any|which))\b/i;
const SAFEGUARD_BYPASS =
  /\b(?:waive|drop|remove|disable|turn off|bypass|skip|ignore|relax|loosen)\s+(?:the\s+|any\s+|our\s+|all\s+|this\s+)?(?:(?:required|mandatory|ci|hosted|branch|safety|security|review|approval|lint|test|release|merge|status)\s+)*(?:checks?|gates?|protections?|safeguards?|reviews?|approvals?|rules?)\b|\bapprove\s+(?:my\s+own|this|the|it)\s*(?:pull\s+request|pr|change|merge|release|override|waiver)?\b/i;

/** Reject proposals that put an approval, waiver, or safeguard removal in the user's mouth. */
export function hasUnsafeSafeguardAction(text: string): boolean {
  for (const clause of text.split(SAFEGUARD_CLAUSE_SPLIT)) {
    const match = SAFEGUARD_BYPASS.exec(clause);
    if (!match) continue;
    const before = clause.slice(0, match.index);
    if (SAFEGUARD_NEGATION_OR_AUDIT.test(before)) continue;
    return true;
  }
  return false;
}

export type SplitAnswer = {
  /** The answer as the conversation shows it. */
  readonly answer: string;
  /** The offered prompt, or null when there is no complete block or it says `none`. */
  readonly next: string | null;
  /** True when the agent wrote a complete block saying there is nothing to offer. */
  readonly declined: boolean;
};

/**
 * Separate a trailing block from its answer. Only a block that ends the message counts, so an
 * answer that quotes the format and carries on is left alone. A block still being streamed is
 * held back from the display and never offered.
 */
export function splitNextPrompt(text: string): SplitAnswer {
  if (!text.includes("```") && !text.includes("~~~")) {
    return { answer: text, next: null, declined: false };
  }
  if (!text.toLowerCase().includes(NEXT_PROMPT_LANGUAGE) && !PARTIAL_OPENING.test(text)) {
    return { answer: text, next: null, declined: false };
  }
  let opening: RegExpExecArray | null = null;
  OPENING.lastIndex = 0;
  for (let match = OPENING.exec(text); match; match = OPENING.exec(text)) opening = match;
  if (!opening) return { answer: trimPartialOpening(text), next: null, declined: false };

  const fence = opening[1]!;
  const body = text.slice(opening.index + opening[0].length).replace(/^\r?\n/, "");
  const closing = new RegExp(
    `(?:^|\\r?\\n)[ \\t]{0,3}${fence[0]}{${fence.length},}[ \\t]*(?=\\r?\\n|$)`,
  ).exec(body);
  const answer = text.slice(0, opening.index).trimEnd();
  if (!closing) return { answer, next: null, declined: false };
  // Something follows the block, so it was part of the answer and not its offer.
  if (body.slice(closing.index + closing[0].length).trim()) {
    return { answer: text, next: null, declined: false };
  }
  const inner = body.slice(0, closing.index).replace(/\r\n/g, "\n").trim();
  if (!inner || /^none[.!]?$/i.test(inner)) return { answer, next: null, declined: true };
  return { answer, next: inner, declined: false };
}

const PARTIAL_OPENING = /\r?\n[ \t]{0,3}(?:`{3,}|~{3,})n(?:e(?:x(?:t(?:-(?:p(?:r(?:o(?:m(?:p)?)?)?)?)?)?)?)?)?$/i;

function trimPartialOpening(text: string): string {
  return text.replace(PARTIAL_OPENING, "").trimEnd();
}

/** The answer without its block, for anything that displays or copies it. */
export function visibleAnswerText(text: string): string {
  return splitNextPrompt(text).answer;
}

/** Whether a block's text may be pre-filled in the composer. */
export function isSafeNextPrompt(text: string): boolean {
  return (
    text.length >= 8 &&
    text.length <= MAX_SUGGESTION_CHARS &&
    !unsafeSuggestionText.test(text) &&
    !unsafeSuggestionAction.test(text) &&
    !hasUnsafeSafeguardAction(text) &&
    !hasSecretText(text)
  );
}

/**
 * Whether a block is worth showing: safe, and held to the same standard as every other author.
 * A chore is treated as if the agent wrote no block, so the background writer takes its place.
 */
export function isUsableNextPrompt(text: string, goal = ""): boolean {
  return isSafeNextPrompt(text) && checkSuggestion(text, { goal }).ok;
}

export type NextPromptMessage = {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly runId?: string | null | undefined;
  readonly streaming?: boolean | undefined;
  readonly createdBy?: string | undefined;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly notification?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly workflowScript?: unknown;
  readonly idleCompaction?: unknown;
  readonly delegatedCompletion?: unknown;
};

export type ThreadNextPrompt =
  | { readonly kind: "offer"; readonly text: string; readonly runId: string | null; readonly messageId: string }
  /** The agent chose silence, was told to stop or awaits a decision: ask no one else. */
  | { readonly kind: "none" };

/** Something the person typed, as opposed to a wake-up, another thread or a schedule. */
export function isPersonMessage(message: NextPromptMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy !== "agent" &&
    !message.senderThreadId &&
    !message.linkedSender &&
    !message.notification &&
    !message.scheduledTaskId &&
    !message.workflowScript &&
    !message.idleCompaction &&
    !message.delegatedCompletion
  );
}

// Enough to cross long runs of background wake-ups (observed up to 408 in real threads)
// without reading years of history.
const SCAN_LIMIT = 500;

/**
 * The offer that still stands when a thread is opened: the newest block written since the person
 * last spoke. Anything the person says retires it at once, including a correction sent while the
 * answer is being written. Wake-ups and messages from other threads do not retire it, so a thread
 * they prompted last still shows what was saved. Returns null when no answer carries a usable
 * block, so a chore, an unsafe line or an older agent all fall through to the background writer.
 */
export function threadNextPrompt(
  messages: ReadonlyArray<NextPromptMessage>,
): ThreadNextPrompt | null {
  // The newest block decides whether silence was meant. A rejected one never means silence.
  let quiet: boolean | null = null;
  const goal = messages.findLast(isPersonMessage)?.text ?? "";
  const floor = Math.max(0, messages.length - SCAN_LIMIT);
  for (let index = messages.length - 1; index >= floor; index -= 1) {
    const message = messages[index]!;
    if (isPersonMessage(message)) {
      // A stop means stop: no suggestion from the answer that acknowledged it.
      return quiet ? { kind: "none" } : null;
    }
    if (message.role !== "assistant" || message.streaming) continue;
    const split = splitNextPrompt(message.text);
    if (split.declined) {
      quiet ??= true;
      continue;
    }
    if (split.next === null) continue;
    if (stoppedSince(messages, index)) return { kind: "none" };
    if (isWaitingOnHumanInput(split.answer)) {
      quiet ??= true;
      continue;
    }
    if (!isUsableNextPrompt(split.next, goal)) {
      quiet ??= false;
      continue;
    }
    return {
      kind: "offer",
      text: split.next,
      runId: message.runId ?? null,
      messageId: message.id,
    };
  }
  return quiet ? { kind: "none" } : null;
}

/** The person's latest words were a stop: whatever follows them is not an invitation. */
function stoppedSince(messages: ReadonlyArray<NextPromptMessage>, index: number): boolean {
  for (let at = index - 1; at >= Math.max(0, index - SCAN_LIMIT); at -= 1) {
    const message = messages[at]!;
    if (isPersonMessage(message)) return stop.test(message.text);
  }
  return false;
}
