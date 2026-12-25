import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

/**
 * Provider instance labels name three different things at once today: the provider, the
 * signed-in account, and an optional harness qualifier. A model belongs to the model picker,
 * never to this label. Keep the written form predictable so two accounts on one driver cannot
 * present as the same identity, and so a plan or tier word cannot stand in for an account.
 */
export const PROVIDER_IDENTITY_SEPARATOR = " — ";

const SEGMENT_SEPARATOR = /\s+[—–-]\s+|\s*[·:]\s*/u;

// A trailing parenthetical names the harness or experiment, not the account.
const TRAILING_QUALIFIER = /^(?<body>.*?)\s*\((?<qualifier>[^()]*)\)\s*$/u;

const PLAN_WORDS = new Set([
  "free",
  "freed",
  "pro",
  "plus",
  "max",
  "ultra",
  "team",
  "business",
  "enterprise",
  "basic",
  "starter",
  "trial",
  "student",
]);

const QUALIFIER_WORDS = new Set([
  "lab",
  "beta",
  "preview",
  "experimental",
  "dev",
  "development",
  "staging",
  "canary",
  "test",
]);

const CONNECTOR_WORDS = new Set(["on", "for", "the", "a", "an", "and", "of"]);

// Drivers whose instances are signed-in accounts, so a second instance must name its account.
const ACCOUNT_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
]);

// Product names that are not the provider name the client should show.
const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  chatgpt: "codex",
  openai: "codex",
  anthropic: "claudeAgent",
};

// A model family word names the model, never the provider or the account.
const MODEL_FAMILY =
  /(?:gpt|claude|opus|sonnet|haiku|gemini|deepseek|qwen|llama|mistral|composer)/iu;

export type ProviderInstanceLabelIssueCode =
  | "provider-mismatch"
  | "provider-alias"
  | "model-in-label"
  | "duplicate-label"
  | "plan-or-harness-as-identity"
  | "missing-account";

export interface ProviderInstanceLabelIssue {
  readonly code: ProviderInstanceLabelIssueCode;
  /** The provider name this instance's driver requires. */
  readonly providerLabel: string;
  /** The token that caused the issue, when one names it. */
  readonly found: string | null;
}

/** An unlabeled instance is ambiguous, not misleading; every other issue names a wrong identity. */
export function isProviderInstanceLabelBlockingIssue(issue: ProviderInstanceLabelIssue): boolean {
  return issue.code !== "missing-account";
}

export interface ProviderInstanceLabelInput {
  readonly label: string;
  readonly driver: ProviderDriverKind;
  /** Labels of the other instances on the same driver, so a second account stays distinct. */
  readonly siblingLabels?: ReadonlyArray<string>;
}

/** The provider name a driver shows; the first part of every first-party instance label. */
export function providerInstanceDriverLabel(driver: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[driver] ?? humanizeDriver(driver);
}

function humanizeDriver(driver: string): string {
  return driver
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function wordsIn(text: string): ReadonlyArray<string> {
  return text
    .split(/[\s,;]+/u)
    .map((word) => word.replace(/^[^\p{L}\p{N}@]+|[^\p{L}\p{N}@]+$/gu, ""))
    .filter((word) => word.length > 0);
}

function isPlanWord(word: string): boolean {
  return PLAN_WORDS.has(word.toLowerCase());
}

function isQualifierWord(word: string): boolean {
  return QUALIFIER_WORDS.has(word.toLowerCase());
}

function isAccountWord(word: string): boolean {
  if (word.includes("@")) return true;
  const normalized = word.toLowerCase();
  return (
    !isPlanWord(normalized) &&
    !isQualifierWord(normalized) &&
    !CONNECTOR_WORDS.has(normalized) &&
    !MODEL_FAMILY.test(normalized)
  );
}

function accountWords(words: ReadonlyArray<string>): ReadonlyArray<string> {
  return words.filter(isAccountWord);
}

function modelToken(words: ReadonlyArray<string>): string | null {
  for (const word of words) {
    const normalized = word.toLowerCase();
    // Provider names themselves can contain a family word ("Claude", "Grok Build"), but this
    // runs on the part after the provider, so only a model token lands here.
    if (!MODEL_FAMILY.test(normalized)) continue;
    return word;
  }
  return null;
}

function normalizedIdentity(label: string): string {
  return label
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .trim();
}

function splitLabel(label: string): { readonly body: string; readonly qualifier: string | null } {
  const trimmed = label.trim();
  const match = TRAILING_QUALIFIER.exec(trimmed);
  if (match?.groups?.body !== undefined) {
    return {
      body: match.groups.body.trim(),
      qualifier: match.groups.qualifier?.trim() || null,
    };
  }
  return { body: trimmed, qualifier: null };
}

function isProviderNameStart(segment: string, providerLabel: string): boolean {
  const normalizedSegment = segment.toLowerCase();
  const normalizedProvider = providerLabel.toLowerCase();
  return (
    normalizedSegment === normalizedProvider ||
    normalizedSegment.startsWith(`${normalizedProvider} `) ||
    normalizedSegment.startsWith(`${normalizedProvider}-`)
  );
}

/**
 * Reasons a provider instance label cannot stand as this instance's identity. An empty list
 * means the label names the right provider and a distinct account, and no model.
 */
export function providerInstanceLabelIssues(
  input: ProviderInstanceLabelInput,
): ReadonlyArray<ProviderInstanceLabelIssue> {
  const label = input.label.trim();
  const providerLabel = providerInstanceDriverLabel(input.driver);
  const issues: ProviderInstanceLabelIssue[] = [];

  if (label.length === 0) return issues;

  const { body, qualifier } = splitLabel(label);
  const segments = body.split(SEGMENT_SEPARATOR).filter((segment) => segment.trim().length > 0);

  // ACP harness labels name the agent and its team ("Astra team — OMP on Pro"), not an account
  // on a first-party driver, so only a duplicate can make one ambiguous.
  const firstParty = input.driver !== "acpRegistry";
  if (segments.length === 0) {
    if (firstParty) {
      issues.push({ code: "provider-mismatch", providerLabel, found: label });
    }
    return issues;
  }

  if (firstParty) {
    // The provider comes first, so a label cannot present a model family or another product
    // name ("Gemini", "ChatGPT") as if it were the provider.
    const first = segments[0]!.trim();
    if (!isProviderNameStart(first, providerLabel)) {
      const alias = PROVIDER_ALIASES[first.toLowerCase()];
      issues.push({
        code: alias === input.driver ? "provider-alias" : "provider-mismatch",
        providerLabel,
        found: first,
      });
    }
  }

  const rest = segments.slice(1).join(" ");
  const restWords = wordsIn(rest);

  const model =
    modelToken(restWords) ?? (qualifier === null ? null : modelToken(wordsIn(qualifier)));
  if (model !== null) {
    issues.push({ code: "model-in-label", providerLabel, found: model });
  }

  // Two instances that both fall back to their driver's name claim no separate identity yet.
  const duplicate =
    normalizedIdentity(label) === normalizedIdentity(providerLabel)
      ? undefined
      : (input.siblingLabels ?? []).find(
          (sibling) =>
            sibling.trim().length > 0 && normalizedIdentity(sibling) === normalizedIdentity(label),
        );
  if (duplicate !== undefined) {
    issues.push({ code: "duplicate-label", providerLabel, found: duplicate.trim() });
  }

  if (firstParty && ACCOUNT_DRIVERS.has(input.driver)) {
    const accounts = accountWords(restWords);
    if (accounts.length === 0) {
      // A plan or harness word ("Freed", "lab") is not an account even if it is not empty.
      const misuse = restWords.find((word) => isPlanWord(word) || isQualifierWord(word));
      if (misuse !== undefined) {
        issues.push({ code: "plan-or-harness-as-identity", providerLabel, found: misuse });
      }
      if ((input.siblingLabels ?? []).length > 0) {
        issues.push({ code: "missing-account", providerLabel, found: null });
      }
    }
  }

  return issues;
}

export function formatProviderInstanceLabel(input: {
  readonly driver: ProviderDriverKind;
  readonly account: string;
  readonly qualifier?: string | null;
}): string {
  const provider = providerInstanceDriverLabel(input.driver);
  const account = input.account.trim();
  if (account.length === 0) return provider;
  const qualifier = input.qualifier?.trim();
  return `${provider}${PROVIDER_IDENTITY_SEPARATOR}${account}${qualifier ? ` (${qualifier})` : ""}`;
}
