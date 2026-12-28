import { describe, expect, it } from "vite-plus/test";

import {
  classifyLiveTurnWait,
  formatAnsweredByLine,
  LIVE_TRANSIENT_WAIT_MS,
  LONG_RETRY_AFTER_MS,
  parseRetryAfterMs,
  SLOW_STREAM_WINDOW_MS,
} from "./LiveTurnFailover.ts";

describe("classifyLiveTurnWait", () => {
  it("fails over immediately on hard denials and long retry-after waits", () => {
    for (const kind of ["quota_exhausted", "usage_limit", "seat_cooldown", "auth_401"] as const) {
      expect(classifyLiveTurnWait({ kind, waitedMs: 0 })).toEqual({
        action: "failover",
        immediate: true,
        reason: kind,
      });
    }
    expect(
      classifyLiveTurnWait({
        kind: "rate_limit",
        waitedMs: 0,
        retryAfterMs: LONG_RETRY_AFTER_MS,
      }),
    ).toEqual({
      action: "failover",
      immediate: true,
      reason: "retry_after_long",
    });
  });

  it("waits up to 30s on transient throttle/overload, then fails over", () => {
    for (const kind of ["rate_limit", "overloaded", "throttle_backoff"] as const) {
      expect(classifyLiveTurnWait({ kind, waitedMs: 10_000 })).toEqual({
        action: "wait",
        waitMs: LIVE_TRANSIENT_WAIT_MS - 10_000,
        reason: "transient_grace",
      });
      expect(classifyLiveTurnWait({ kind, waitedMs: LIVE_TRANSIENT_WAIT_MS })).toEqual({
        action: "failover",
        immediate: false,
        reason: kind,
      });
    }
    // A shorter retry-after hint caps the wait cleanly.
    expect(classifyLiveTurnWait({ kind: "retry_after", waitedMs: 0, retryAfterMs: 12_000 })).toEqual({
      action: "wait",
      waitMs: 12_000,
      reason: "transient_grace",
    });
    expect(
      classifyLiveTurnWait({ kind: "retry_after", waitedMs: 12_000, retryAfterMs: 12_000 }),
    ).toEqual({
      action: "failover",
      immediate: false,
      reason: "rate_limit",
    });
  });

  it("detects sustained slow text drips without firing on thinking, tools, or background waits", () => {
    expect(
      classifyLiveTurnWait({
        kind: "slow_stream",
        waitedMs: 20_000,
        streamingText: true,
        charsEmittedInWindow: 10,
      }),
    ).toEqual({
      action: "wait",
      waitMs: SLOW_STREAM_WINDOW_MS - 20_000,
      reason: "slow_stream_grace",
    });
    expect(
      classifyLiveTurnWait({
        kind: "slow_stream",
        waitedMs: SLOW_STREAM_WINDOW_MS,
        streamingText: true,
        charsEmittedInWindow: 60,
      }),
    ).toEqual({
      action: "failover",
      immediate: false,
      reason: "slow_stream",
    });
    expect(
      classifyLiveTurnWait({
        kind: "slow_stream",
        waitedMs: SLOW_STREAM_WINDOW_MS,
        streamingText: true,
        charsEmittedInWindow: 400,
      }),
    ).toEqual({ action: "stay", reason: "stream_rate_ok" });

    for (const guard of [
      { thinkingActive: true },
      { toolCallActive: true },
      { waitingOnBackgroundWork: true },
      { streamingText: false },
    ]) {
      expect(
        classifyLiveTurnWait({
          kind: "slow_stream",
          waitedMs: SLOW_STREAM_WINDOW_MS * 2,
          streamingText: true,
          charsEmittedInWindow: 0,
          ...guard,
        }),
      ).toEqual({ action: "stay", reason: "not_active_text_stream" });
    }
  });

  it("never routes around standing stops, pauses, holds, or pinned models", () => {
    for (const [guard, expectedReason] of [
      [{ globalPaused: true }, "global_paused"],
      [{ userStopped: true }, "user_stopped"],
      [{ pausedBackgroundJob: true }, "paused_background_job"],
      [{ waitingOnUser: true }, "waiting_on_user"],
      [{ settled: true }, "settled"],
      [{ archived: true }, "archived"],
      [{ autoFallbackEnabled: false }, "autofallback_off"],
      [{ pinned: true }, "pinned_model"],
    ] as const) {
      expect(
        classifyLiveTurnWait({
          kind: "quota_exhausted",
          waitedMs: 120_000,
          ...guard,
        }),
      ).toEqual({ action: "stay", reason: expectedReason });
    }
  });
});

describe("parseRetryAfterMs & formatAnsweredByLine", () => {
  it("parses header and prose retry-after delays", () => {
    expect(parseRetryAfterMs("Retry-After: 120")).toBe(120_000);
    expect(parseRetryAfterMs('{"retry_after": 15}')).toBe(15_000);
    expect(parseRetryAfterMs("retry-after: 3m")).toBe(180_000);
    expect(parseRetryAfterMs("Please try again in 4 minutes")).toBe(240_000);
    expect(parseRetryAfterMs("no delay here")).toBeNull();
  });

  it("formats one crisp line naming which lane answered", () => {
    expect(
      formatAnsweredByLine({
        fallbackLabel: "DeepSeek V4.1 Flash (ClinePass)",
        originalLabel: "Claude Opus 5.6 (Claude iCloud)",
        reason: "rate_limit",
      }),
    ).toBe(
      "Answered by DeepSeek V4.1 Flash (ClinePass) after Claude Opus 5.6 (Claude iCloud) stayed rate-limited past 30s.",
    );
  });
});
