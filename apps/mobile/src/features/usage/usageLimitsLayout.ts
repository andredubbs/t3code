import type { HttpQuotaAccount } from "@t3tools/contracts/providerUsageLimits";
import {
  displayLimitWindows,
  remainingPercent,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";

export type HttpQuotaAccountItem = typeof HttpQuotaAccount.Type;
export type HttpQuotaWindow = HttpQuotaAccountItem["windows"][number];

export const TIGHT_REMAINING_THRESHOLD = 25;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const HTTP_BOILERPLATE_WINDOWS: Record<string, true> = {
  "account status": true,
  "api key health": true,
  "api key": true,
  "api key limit": true,
  "quota windows": true,
  "provider limits": true,
  "registered subscription": true,
  limit: true,
  "limit window": true,
  "collector feed": true,
};

function windowPriorityRank(window: Pick<LimitPoolWindow, "id" | "kind">): number {
  if (window.kind === "weekly") return window.id.startsWith("seven_day_") ? 1 : 0;
  if (window.kind === "session") return 2;
  if (window.kind === "monthly") return 3;
  return 4;
}

/**
 * Order pool windows weekly-first (overarching weekly ahead of model-scoped weekly),
 * then session/5-hour windows, then monthly. Uses `.sort()` on a copy for Hermes.
 */
export function orderPoolWindows(windows: readonly LimitPoolWindow[]): readonly LimitPoolWindow[] {
  return [...windows]
    .map((window, index) => ({ window, index, rank: windowPriorityRank(window) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.window);
}

export function isWindowTight(window: LimitPoolWindow): boolean {
  return window.remainingPercent <= TIGHT_REMAINING_THRESHOLD || window.pace === "ahead";
}

export function isPoolTight(pool: LimitPool): boolean {
  return displayLimitWindows(pool).some(isWindowTight);
}

/**
 * Compact duration without trailing zero units (e.g. `16h`, `3d`, `3d 21h`, `1h 20m`, `45m`).
 */
export function formatCompactDuration(ms: number): string {
  const remaining = Math.max(0, ms);
  if (remaining === 0) return "0m";
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${Math.max(1, minutes)}m`;
}

export function soonestResetMs(window: LimitPoolWindow, now: number): number | null {
  let best: number | null = null;
  for (const reset of window.resets) {
    if (reset.at <= now || reset.restoresPercent <= 0) continue;
    if (best === null || reset.at < best) best = reset.at;
  }
  if (best !== null) return best;
  for (const member of window.members) {
    if (!member.window.resetsAt) continue;
    const at = Date.parse(member.window.resetsAt);
    if (!Number.isFinite(at) || at <= now) continue;
    if (best === null || at < best) best = at;
  }
  return best;
}

/** Whose reset a shared time is: undefined when every account in the row resets together. */
export function firstToReset(window: LimitPoolWindow, now: number) {
  const times = window.members.map((member) => {
    const at = member.window.resetsAt ? Date.parse(member.window.resetsAt) : Number.NaN;
    return at > now ? at : Number.NaN;
  });
  // Meters for one shared reset disagree by a few seconds. An unknown time (NaN) is never "together".
  if (Math.max(...times) - Math.min(...times) < 5 * MINUTE) return undefined;
  const at = soonestResetMs(window, now);
  return at === null ? undefined : window.members[times.indexOf(at)];
}

export function paceDeltaPercent(remaining: number, timeLeft: number | null): number | null {
  if (timeLeft === null) return null;
  return Math.round(timeLeft - remaining);
}

export function hasHttpQuotaMeter(window: HttpQuotaWindow): boolean {
  return (
    window.hasPercent !== false &&
    window.status !== "unknown" &&
    window.status !== "unreachable" &&
    window.status !== "estimated"
  );
}

export function isHttpWindowTight(window: HttpQuotaWindow): boolean {
  if (window.status === "unreachable" || window.status === "stale") return true;
  if (!hasHttpQuotaMeter(window)) return false;
  return remainingPercent(window) <= TIGHT_REMAINING_THRESHOLD;
}

export function cleanHttpQuotaTitle(window: HttpQuotaWindow): string {
  let title = window.label.trim();
  const isLegacyPackedLabel =
    title.startsWith("[") ||
    /^(?:API|Key|Code|Media|Image|Video|Audio|Cloud|Email|Tools|Sub|Harness):\s+/.test(title);
  if (isLegacyPackedLabel) {
    title = title.replace(/^\[[A-Z_]+\]\s+/, "");
    title = title.replace(
      /^(?:API|Key|Code|Media|Image|Video|Audio|Cloud|Email|Tools|Sub|Harness):\s+/,
      "",
    );
    const emDashSeparator = ` ${String.fromCharCode(0x2014)} `;
    if (title.includes(emDashSeparator)) {
      const head = title.split(emDashSeparator)[0]?.trim();
      if (head) title = head;
    }
    title = title.replace(
      /\s+\((?:Account status|API key health|API key|Quota windows|Provider limits|Registered subscription)\)$/i,
      "",
    );
  }
  return title.replace(/\b([A-Za-z][A-Za-z0-9-]*)\s+\1\b/gi, "$1").trim() || window.id;
}

/**
 * Split a packed label like "OpenRouter (Prepaid account)" into a clean name and quiet qualifier.
 */
export function parseHttpQuotaLabel(window: HttpQuotaWindow): {
  readonly primary: string;
  readonly detail: string | null;
} {
  const cleaned = cleanHttpQuotaTitle(window);
  const match = cleaned.match(/^(.+?)\s+\(([^()]+)\)$/);
  if (!match) {
    const windowName = window.window?.trim();
    const showWindow =
      Boolean(windowName) &&
      !HTTP_BOILERPLATE_WINDOWS[windowName!.toLowerCase()] &&
      !cleaned.toLowerCase().includes(windowName!.toLowerCase());
    return { primary: cleaned, detail: showWindow ? windowName! : null };
  }
  const primary = match[1]!.trim();
  const paren = match[2]!.trim();
  if (HTTP_BOILERPLATE_WINDOWS[paren.toLowerCase()]) {
    return { primary, detail: null };
  }
  return { primary, detail: paren };
}

export interface PartitionedHttpWindows {
  readonly metered: readonly HttpQuotaWindow[];
  readonly wallets: readonly HttpQuotaWindow[];
  readonly attention: readonly HttpQuotaWindow[];
  readonly unmeasured: readonly HttpQuotaWindow[];
}

export function partitionHttpWindows(windows: readonly HttpQuotaWindow[]): PartitionedHttpWindows {
  const metered: HttpQuotaWindow[] = [];
  const wallets: HttpQuotaWindow[] = [];
  const attention: HttpQuotaWindow[] = [];
  const unmeasured: HttpQuotaWindow[] = [];
  for (const window of windows) {
    if (window.status === "unreachable" || window.status === "stale") {
      attention.push(window);
    } else if (hasHttpQuotaMeter(window)) {
      metered.push(window);
    } else if (window.status === "unknown") {
      unmeasured.push(window);
    } else if (window.valueText?.trim()) {
      wallets.push(window);
    } else {
      unmeasured.push(window);
    }
  }
  return { metered, wallets, attention, unmeasured };
}

/**
 * Suppress redundant subheadings like "Estate API & Credits" -> "API & Credits".
 */
export function shouldShowHttpAccountLabel(
  sourceLabel: string,
  accountLabel: string,
  accountCount: number,
): boolean {
  if (accountCount <= 1) return false;
  const sourceNorm = sourceLabel.trim().toLowerCase();
  const accountNorm = accountLabel.trim().toLowerCase();
  if (!accountNorm) return false;
  return !sourceNorm.includes(accountNorm) && !accountNorm.includes(sourceNorm);
}

export function accountColumnsFitInline(count: number): boolean {
  return count <= 4;
}
