import type {
  HttpQuotaAccount,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  displayLimitWindows,
  type LimitPace,
  type LimitPool,
  type LimitPoolWindow,
  remainingPercent,
} from "@t3tools/shared/usageLimits";

export type HttpQuotaAccountItem = typeof HttpQuotaAccount.Type;
export type HttpQuotaWindow = HttpQuotaAccountItem["windows"][number];

export type LimitHealthTone = "exhausted" | "tight" | "ahead" | "healthy";

export const TIGHT_REMAINING_THRESHOLD = 25;
const SAME_REFRESH_TOLERANCE_MS = 2 * 60_000;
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

const REDUNDANT_BASIS_VALUES: Record<string, true> = {
  status: true,
  remaining: true,
  used: true,
  balance: true,
};

function windowPriorityRank(window: Pick<LimitPoolWindow, "id" | "kind">): number {
  if (window.kind === "weekly") return window.id.startsWith("seven_day_") ? 1 : 0;
  if (window.kind === "session") return 2;
  if (window.kind === "monthly") return 3;
  return 4;
}

/**
 * Place weekly budgets first (overarching weekly ahead of model-scoped weekly),
 * followed by session/5-hour throttles and monthly windows, preserving original
 * relative order within each tier.
 */
export function orderPoolWindows(windows: readonly LimitPoolWindow[]): readonly LimitPoolWindow[] {
  return windows
    .map((window, index) => ({ window, index, rank: windowPriorityRank(window) }))
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.window);
}

export function poolHealthTone(remaining: number, pace: LimitPace | null): LimitHealthTone {
  if (remaining <= 0) return "exhausted";
  if (remaining <= TIGHT_REMAINING_THRESHOLD) return "tight";
  if (pace === "ahead") return "ahead";
  return "healthy";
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

export type ResetTime =
  | { readonly kind: "at"; readonly at: string; readonly countdown: string }
  /** A window that opens on first use has no reset until then. */
  | { readonly kind: "unused" }
  /** The reset came after the last reading, so the percentage beside it is older than the reset. */
  | { readonly kind: "passed"; readonly at: string };

/** When one account's own limit resets. Null when its provider gives no time. */
export function resetTime(
  window: Pick<
    ServerProviderUsageWindow,
    "kind" | "usedPercent" | "resetsAt" | "windowDurationMins"
  >,
  checkedAt: string | undefined,
  now: number,
): ResetTime | null {
  const at = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (window.kind === "session" && window.usedPercent === 0) {
    // Codex dates an unused window from the moment it is asked, so that time only ever moves away.
    // The reading can be a few minutes older than `checkedAt`.
    const asked = checkedAt ? Date.parse(checkedAt) : now;
    const length = (window.windowDurationMins ?? 300) * MINUTE;
    if (!Number.isFinite(at) || at - asked > length - 10 * MINUTE) return { kind: "unused" };
  }
  if (!window.resetsAt || !Number.isFinite(at)) return null;
  return at <= now
    ? { kind: "passed", at: window.resetsAt }
    : { kind: "at", at: window.resetsAt, countdown: formatCompactDuration(at - now) };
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
 * Split a packed label like "OpenRouter (Prepaid account)" or
 * "Codex iCloud (Weekly)" into a clean primary service name and compact qualifier.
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
  const windowName = window.window?.trim();
  if (
    windowName &&
    /^(?:\d+[mhdw]|hourly|daily|weekly|monthly)$/i.test(windowName) &&
    !paren.toLowerCase().includes(windowName.toLowerCase()) &&
    !primary.toLowerCase().includes(windowName.toLowerCase())
  ) {
    return { primary, detail: `${paren}, ${windowName}` };
  }
  return { primary, detail: paren };
}

function isRedundantUnit(unitLow: string, valueLow: string): boolean {
  if (unitLow === "status" || unitLow === "%" || unitLow === "percent") return true;
  if (valueLow.includes(unitLow)) return true;
  if ((unitLow === "usd" || unitLow === "dollars") && valueLow.includes("$")) return true;
  if ((unitLow === "cr" || unitLow === "credits") && /\bcr\b|credit/.test(valueLow)) return true;
  return false;
}

/**
 * Build a concise, non-redundant note for an HTTP quota row.
 * Suppresses boilerplate basis words ("remaining", "used", "balance", "status")
 * and text already represented by the title or valueText.
 */
export function httpQuotaSubtitle(
  window: HttpQuotaWindow,
  parsed: { readonly primary: string; readonly detail: string | null },
  hasRefreshedAge: boolean,
): string {
  const fullLower = `${parsed.primary} ${parsed.detail ?? ""}`.toLowerCase();
  const windowName = window.window?.trim();
  const showWindow =
    Boolean(windowName) &&
    !HTTP_BOILERPLATE_WINDOWS[windowName!.toLowerCase()] &&
    !fullLower.includes(windowName!.toLowerCase());
  const unitLow = window.unit?.toLowerCase();
  const valueLow = (window.valueText ?? "").toLowerCase();
  const showUnit = Boolean(window.unit) && !isRedundantUnit(unitLow!, valueLow);
  const showBasis = Boolean(window.basis) && !REDUNDANT_BASIS_VALUES[window.basis!.toLowerCase()];
  const reason = window.reason?.trim();
  const suppressRedundantAge = hasRefreshedAge && /^Last refreshed \d+m ago$/i.test(reason ?? "");
  const showReason =
    Boolean(reason) &&
    !suppressRedundantAge &&
    reason!.toLowerCase() !== (window.valueText ?? "").trim().toLowerCase();

  const metaParts = [
    window.accountLabel && !fullLower.includes(window.accountLabel.toLowerCase())
      ? window.accountLabel
      : null,
    showWindow ? windowName : null,
    showUnit ? window.unit : null,
    showBasis ? window.basis : null,
  ].filter(Boolean);

  const parts: string[] = [];
  if (metaParts.length > 0) parts.push(metaParts.join(", "));
  if (showReason && reason) parts.push(reason);
  return parts.join(": ");
}

/**
 * Only show a per-row refresh age when it adds signal beyond the section header's
 * checkedAt timestamp (e.g. stale/observed rows, divergent timestamps, or missing source time).
 */
export function shouldShowRowRefreshAge(window: HttpQuotaWindow, sourceCheckedAt: string): boolean {
  const status = window.status ?? "live";
  if (status === "stale" || status === "unreachable" || status === "unknown") return true;
  const sourceMs = Date.parse(sourceCheckedAt);
  const rowMs = window.lastRefreshedAt ? Date.parse(window.lastRefreshedAt) : Number.NaN;
  if (!Number.isFinite(sourceMs)) return true;
  if (!Number.isFinite(rowMs)) return status !== "live";
  return Math.abs(sourceMs - rowMs) > SAME_REFRESH_TOLERANCE_MS;
}

/** Format compact pace delta in percentage points relative to even window progress. */
export function paceDeltaPercent(remaining: number, timeLeft: number | null): number | null {
  if (timeLeft === null) return null;
  // Positive = ahead of pace (spent more than elapsed time); negative = headroom under pace.
  return Math.round(timeLeft - remaining);
}
