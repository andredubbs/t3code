import type { HttpQuotaAccount } from "@t3tools/contracts";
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

/** Pick the headline window for a pool (weekly first, else first available). */
export function primaryPoolWindow(pool: LimitPool): LimitPoolWindow | undefined {
  return orderPoolWindows(displayLimitWindows(pool))[0];
}

export function poolHealthTone(remaining: number, pace: LimitPace | null): LimitHealthTone {
  if (remaining <= 0) return "exhausted";
  if (remaining <= TIGHT_REMAINING_THRESHOLD) return "tight";
  if (pace === "ahead") return "ahead";
  return "healthy";
}

export function poolAccountReadiness(window: LimitPoolWindow): {
  readonly ready: number;
  readonly total: number;
} {
  let ready = 0;
  for (const member of window.members) {
    if (remainingPercent(member.window) > 0) ready += 1;
  }
  return { ready, total: window.members.length };
}

export function isWindowTight(window: LimitPoolWindow): boolean {
  return window.remainingPercent <= TIGHT_REMAINING_THRESHOLD || window.pace === "ahead";
}

export function isPoolTight(pool: LimitPool): boolean {
  return displayLimitWindows(pool).some(isWindowTight);
}

export interface SoonestPoolRefill {
  readonly driver: LimitPool["driver"];
  readonly windowLabel: string;
  readonly restoresPercent: number;
  readonly at: number;
}

/** Find the soonest upcoming reset across all pools that restores capacity. */
export function findSoonestRefill(
  pools: readonly LimitPool[],
  now: number,
): SoonestPoolRefill | null {
  let best: SoonestPoolRefill | null = null;
  for (const pool of pools) {
    for (const window of displayLimitWindows(pool)) {
      for (const reset of window.resets) {
        if (reset.at <= now || reset.restoresPercent <= 0) continue;
        if (
          best === null ||
          reset.at < best.at ||
          (reset.at === best.at && reset.restoresPercent > best.restoresPercent)
        ) {
          best = {
            driver: pool.driver,
            windowLabel: window.label,
            restoresPercent: reset.restoresPercent,
            at: reset.at,
          };
        }
      }
    }
  }
  return best;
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
