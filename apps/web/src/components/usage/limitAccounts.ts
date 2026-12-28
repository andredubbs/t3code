// Andrew, 2026-12-24: "These don't need to say codex, or Claude it's redundant" and "Limits are the
// same across every device, I don't need pro and air and VPs on here".
//
// A limit belongs to an account. These give Limits every account once, by its own name, whichever
// machines are signed in to it.
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";

type Driver = ServerProvider["driver"];

/** Other names a provider's accounts go by, besides the one on its card. */
const OTHER_PROVIDER_NAMES: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["Gemini"],
  codex: ["ChatGPT"],
};

/** The account's part of a name: "Codex Cornell" is "Cornell" under the Codex heading. */
export function accountLabel(driver: Driver, name: string): string {
  const full = name.trim();
  for (const provider of [
    PROVIDER_DISPLAY_NAMES[driver] ?? driver,
    ...(OTHER_PROVIDER_NAMES[driver] ?? []),
  ]) {
    if (!full.toLowerCase().startsWith(provider.toLowerCase())) continue;
    const rest = full.slice(provider.length);
    // "Codexia" is a name of its own; a provider's name ends at a space or a mark.
    if (!/^[^\p{L}\p{N}]/u.test(rest)) continue;
    const account = rest.replace(/^[^\p{L}\p{N}]+|[\s)\]]+$/gu, "");
    if (account) return account;
  }
  return full;
}

/** Two reports with one key are the same account. */
export const nameKey = (driver: Driver, name: string | null | undefined) =>
  `${driver}:${accountLabel(driver, name?.trim() || (PROVIDER_DISPLAY_NAMES[driver] ?? driver)).toLowerCase()}`;

const checkedMs = (account: LimitAccount) => Date.parse(account.limits.checkedAt);

/** T3 matches accounts by e-mail. One that reports none, such as OpenCode, is matched by name. */
function sameAccount(left: LimitAccount, right: LimitAccount): boolean {
  return (
    nameKey(left.driver, left.displayName) === nameKey(right.driver, right.displayName) &&
    (!left.email || !right.email) &&
    !left.environments.some((one) =>
      right.environments.some((other) => other.environmentId === one.environmentId),
    )
  );
}

function mergeAccount(first: LimitAccount, second: LimitAccount): LimitAccount {
  const [fresh, older] = checkedMs(second) > checkedMs(first) ? [second, first] : [first, second];
  return {
    ...first,
    displayName: first.displayName ?? second.displayName,
    email: first.email ?? second.email,
    plan: fresh.plan ?? older.plan,
    environments: [...first.environments, ...second.environments],
    redeem: fresh.redeem ?? older.redeem,
    limits: {
      ...fresh.limits,
      // One machine can see a window another does not; it stays put whichever answered last.
      windows: [
        ...fresh.limits.windows,
        ...older.limits.windows.filter(
          (window) => !fresh.limits.windows.some((other) => other.id === window.id),
        ),
      ],
    },
  };
}

/** Every account with limits, once. */
export function limitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts: LimitAccount[] = [];
  for (const account of collectLimitAccounts(presentations)) {
    const index = accounts.findIndex((seen) => sameAccount(seen, account));
    if (index < 0) accounts.push(account);
    else accounts[index] = mergeAccount(accounts[index]!, account);
  }
  return accounts;
}

/** The text without the machine T3 puts in front of it. */
function withoutMachine(text: string, presentations: LimitPresentations): string {
  for (const { entry } of presentations.values()) {
    const machine = `${entry.target.label} \u00b7 `;
    if (text.startsWith(machine)) return text.slice(machine.length);
  }
  return text;
}

export function limitQuotaSources(presentations: LimitPresentations) {
  return collectHttpQuotaSources(presentations).map((source) => ({
    ...source,
    label: withoutMachine(source.label, presentations),
  }));
}

export function withoutMachineNames(
  notices: readonly string[],
  presentations: LimitPresentations,
): readonly string[] {
  return [...new Set(notices.map((notice) => withoutMachine(notice, presentations)))];
}
