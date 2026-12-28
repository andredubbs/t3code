/**
 * Live-turn failover policy for waits that have not yet ended as a failed run:
 * rate limits, overload responses, mid-reply quota hits, long retry-after waits,
 * and sustained slow-token drips.
 *
 * Thresholds derived from Dec 22-24, 2026 Pro (3,459 runs, 187 failed) and Air
 * (90 runs, 47 failed) T3 SQLite logs:
 * - Hard denials (cooldown, quota_exhausted, auth 401, retry-after >= 60s) have
 *   near-zero short-window recovery: fail over immediately (0s wait).
 * - Transient throttle / overload waits: 30s grace catches 5 of 18 same-lane
 *   recoveries observed across Pro and Air (<= 30s), while 60s added only 1 and
 *   120s added 0. Without this cap, throttle/overload runs sat for 8.4m median
 *   (16.6m p90) and mid-turn usage-limit runs sat for 13.3m median (21.0m p90).
 * - Slow token drip: triggers only while actively streaming text output (never
 *   during thinking pauses, tool calls, or background waits) when throughput
 *   stays below 4 chars/sec continuously for 45s.
 */

export const LIVE_TRANSIENT_WAIT_MS = 30_000;
export const LONG_RETRY_AFTER_MS = 60_000;
export const SLOW_STREAM_WINDOW_MS = 45_000;
export const SLOW_STREAM_MIN_CHARS_PER_SEC = 4;

export type LiveWaitKind =
  | "quota_exhausted"
  | "usage_limit"
  | "seat_cooldown"
  | "auth_401"
  | "retry_after"
  | "rate_limit"
  | "overloaded"
  | "throttle_backoff"
  | "slow_stream"
  | "healthy";

export type LiveTurnWaitInput = {
  readonly kind: LiveWaitKind;
  /** Elapsed milliseconds since this wait/backoff or slow-stream window began. */
  readonly waitedMs: number;
  /** Optional provider retry-after hint in milliseconds. */
  readonly retryAfterMs?: number | null | undefined;
  /** Active text stream metrics (used only when kind === "slow_stream"). */
  readonly streamingText?: boolean | undefined;
  readonly charsEmittedInWindow?: number | undefined;
  readonly thinkingActive?: boolean | undefined;
  readonly toolCallActive?: boolean | undefined;
  readonly waitingOnBackgroundWork?: boolean | undefined;
  /** Standing user limits and routing holds. */
  readonly globalPaused?: boolean | undefined;
  readonly userStopped?: boolean | undefined;
  readonly pausedBackgroundJob?: boolean | undefined;
  readonly waitingOnUser?: boolean | undefined;
  readonly settled?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  readonly autoFallbackEnabled?: boolean | undefined;
};

export type LiveTurnWaitDecision =
  | { readonly action: "stay"; readonly reason: string }
  | { readonly action: "wait"; readonly waitMs: number; readonly reason: string }
  | {
      readonly action: "failover";
      readonly immediate: boolean;
      readonly reason:
        | "quota_exhausted"
        | "usage_limit"
        | "seat_cooldown"
        | "auth_401"
        | "retry_after_long"
        | "rate_limit"
        | "overloaded"
        | "throttle_backoff"
        | "slow_stream";
    };

export function classifyLiveTurnWait(input: LiveTurnWaitInput): LiveTurnWaitDecision {
  // Standing limits always win: never route around a user stop, pause, or hold.
  if (input.globalPaused === true) return { action: "stay", reason: "global_paused" };
  if (input.userStopped === true) return { action: "stay", reason: "user_stopped" };
  if (input.pausedBackgroundJob === true) {
    return { action: "stay", reason: "paused_background_job" };
  }
  if (input.waitingOnUser === true) return { action: "stay", reason: "waiting_on_user" };
  if (input.settled === true) return { action: "stay", reason: "settled" };
  if (input.archived === true) return { action: "stay", reason: "archived" };
  if (input.autoFallbackEnabled === false) return { action: "stay", reason: "autofallback_off" };
  if (input.pinned === true) return { action: "stay", reason: "pinned_model" };

  if (input.kind === "healthy") {
    return { action: "stay", reason: "healthy" };
  }

  // Hard denials never recover in a short window: move immediately (0s wait).
  if (
    input.kind === "quota_exhausted" ||
    input.kind === "usage_limit" ||
    input.kind === "seat_cooldown" ||
    input.kind === "auth_401"
  ) {
    return { action: "failover", immediate: true, reason: input.kind };
  }

  // Long retry-after (measured in minutes): move immediately instead of waiting it out.
  if (
    input.retryAfterMs != null &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs >= LONG_RETRY_AFTER_MS
  ) {
    return { action: "failover", immediate: true, reason: "retry_after_long" };
  }

  // Slow token drip: only trigger during active text streaming (never on thinking or tool pauses).
  if (input.kind === "slow_stream") {
    if (
      input.streamingText !== true ||
      input.thinkingActive === true ||
      input.toolCallActive === true ||
      input.waitingOnBackgroundWork === true
    ) {
      return { action: "stay", reason: "not_active_text_stream" };
    }
    const waitedMs = Math.max(0, input.waitedMs);
    const chars = Math.max(0, input.charsEmittedInWindow ?? 0);
    const charsPerSec = waitedMs > 0 ? chars / (waitedMs / 1000) : Infinity;
    if (waitedMs < SLOW_STREAM_WINDOW_MS) {
      return {
        action: "wait",
        waitMs: SLOW_STREAM_WINDOW_MS - waitedMs,
        reason: "slow_stream_grace",
      };
    }
    if (charsPerSec < SLOW_STREAM_MIN_CHARS_PER_SEC) {
      return { action: "failover", immediate: false, reason: "slow_stream" };
    }
    return { action: "stay", reason: "stream_rate_ok" };
  }

  // Transient rate limit, overload (529), short retry-after, or backoff: wait up to 30s once.
  const waitedMs = Math.max(0, input.waitedMs);
  const capMs =
    input.retryAfterMs != null && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? Math.min(LIVE_TRANSIENT_WAIT_MS, input.retryAfterMs)
      : LIVE_TRANSIENT_WAIT_MS;
  const reason =
    input.kind === "retry_after" ? "rate_limit" : input.kind;
  if (waitedMs < capMs) {
    return { action: "wait", waitMs: capMs - waitedMs, reason: "transient_grace" };
  }
  return { action: "failover", immediate: false, reason };
}

const REASON_LABELS: Record<
  Extract<LiveTurnWaitDecision, { readonly action: "failover" }>["reason"],
  string
> = {
  quota_exhausted: "ran out of quota",
  usage_limit: "hit its usage limit",
  seat_cooldown: "was on cooldown",
  auth_401: "rejected authentication",
  retry_after_long: "asked to wait minutes",
  rate_limit: "stayed rate-limited past 30s",
  overloaded: "stayed overloaded past 30s",
  throttle_backoff: "stayed throttled past 30s",
  slow_stream: "slowed to a crawl",
};

/** One short line shown in the thread so a change in lane/quality never surprises the user. */
export function formatAnsweredByLine(input: {
  readonly fallbackLabel: string;
  readonly originalLabel: string;
  readonly reason: Extract<LiveTurnWaitDecision, { readonly action: "failover" }>["reason"];
}): string {
  return `Answered by ${input.fallbackLabel} after ${input.originalLabel} ${REASON_LABELS[input.reason]}.`;
}

/** Parses Retry-After headers or prose delays ("retry after 120s", "try again in 3 minutes"). */
export function parseRetryAfterMs(text: string): number | null {
  if (!text) return null;
  const header = text.match(/retry[-_ ]after["'\s:=]+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|m|min|mins|minutes)?\b/i);
  if (header?.[1]) {
    const value = Number(header[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const unit = (header[2] ?? "s").toLowerCase();
    if (unit === "ms") return value;
    if (unit.startsWith("m")) return value * 60_000;
    return value * 1_000;
  }
  const prose = text.match(/(?:try again|retry|wait)\s+(?:in|for)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m)\b/i);
  if (prose?.[1] && prose[2]) {
    const value = Number(prose[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    return prose[2].toLowerCase().startsWith("m") ? value * 60_000 : value * 1_000;
  }
  return null;
}
