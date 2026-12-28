import { describe, expect, it } from "vite-plus/test";

import { classifyPoolDenialFailure } from "./PoolDenialFailure.ts";

const inOneHour = "2026-12-07T16:04:32.265Z";
const malformed = "not-a-timestamp";

// Every message below is a real pool refusal from Andrew's T3 history
// (statev2 error turn items), not a paraphrase.
const REFUSALS = [
  {
    name: "pinned account the router has never heard of",
    reason: "exact_target_not_configured",
    message:
      "No eligible capacity for this turn — claude-main:fable: that seat is not configured for routing.",
    resetAt: null,
  },
  {
    name: "stale or unavailable seat with no window",
    reason: "exact_target_ineligible",
    message:
      "No eligible capacity for this turn — claude-main: unavailable, exhausted, or stale; claude-main:fable: capability contract.",
    resetAt: null,
  },
  {
    name: "spent window with a named reset",
    reason: "quota_exhausted",
    message:
      "No eligible capacity for this turn — antigravity-stunkcandy:3p: quota exhausted; antigravity-stunkcandy:gemini: interactive reserve.",
    resetAt: inOneHour,
  },
  {
    name: "concurrent turn limit",
    reason: "concurrency_saturated",
    message: "This account is temporarily at its concurrent turn limit (40/40). Retry in a moment.",
    resetAt: null,
  },
  {
    name: "manually paused seat carrying a resume timestamp",
    reason: "seat_cooldown",
    message: "No eligible capacity for this turn — codex-cornell: cooldown.",
    resetAt: "2027-01-01T23:55:25.363Z",
  },
] as const;

describe("classifyPoolDenialFailure", () => {
  it("never reports a refusal with no reset time as a usage limit", () => {
    for (const refusal of REFUSALS.filter((entry) => entry.resetAt === null)) {
      const verdict = classifyPoolDenialFailure(refusal);
      expect({ name: refusal.name, class: verdict.class }).toEqual({
        name: refusal.name,
        class: "provider_error",
      });
      expect(verdict.retryable).toBe(refusal.reason !== "exact_target_not_configured");
    }
  });

  it("keeps a spent window with a reset as a usage limit so recovery can schedule", () => {
    const refusal = REFUSALS[2];
    expect(classifyPoolDenialFailure(refusal)).toEqual({
      class: "usage_limit",
      retryable: true,
      message: refusal.message,
    });
  });

  it("treats an unconfigured target as a setup defect and says what to do", () => {
    const verdict = classifyPoolDenialFailure(REFUSALS[0]);
    expect(verdict.class).toBe("provider_error");
    expect(verdict.retryable).toBe(false);
    expect(verdict.message).toContain("not configured in the provider pool");
    expect(verdict.message).not.toContain("usage limit");
  });

  it("does not call a routing cooldown a usage limit just because it has a resume time", () => {
    const paused = REFUSALS.find((entry) => entry.reason === "seat_cooldown");
    expect(paused).toBeDefined();
    const verdict = classifyPoolDenialFailure(paused!);
    expect(verdict).toEqual({
      class: "provider_error",
      retryable: true,
      message: paused!.message,
    });
  });

  it("never derives a usage limit from a reset timestamp alone", () => {
    const resetCarryingNonQuotaReasons = [
      "exact_target_ineligible",
      "seat_cooldown",
      "shared_cooldown",
      "model_cooldown",
      "quota_unverified",
      "stale",
      "concurrency_saturated",
      "exact_target_mismatch",
      "pool_unavailable",
      "no_eligible_bucket",
      "a_future_gate_we_have_not_named_yet",
    ];
    for (const reason of resetCarryingNonQuotaReasons) {
      const verdict = classifyPoolDenialFailure({
        reason,
        message: `No eligible capacity for this turn — codex-cornell: ${reason}.`,
        resetAt: "2027-01-01T23:55:25.363Z",
      });
      expect({ reason, class: verdict.class, retryable: verdict.retryable }).toEqual({
        reason,
        class: "provider_error",
        retryable: true,
      });
    }
  });

  it("keeps an explicit quota exhaustion a usage limit without a usable reset time", () => {
    for (const resetAt of [null, malformed]) {
      const verdict = classifyPoolDenialFailure({ ...REFUSALS[2], resetAt });
      expect(verdict.class).toBe("usage_limit");
      expect(verdict.retryable).toBe(true);
    }
  });

  it("does not parse prose to decide that a quota was spent", () => {
    const verdict = classifyPoolDenialFailure({
      reason: "pool_unavailable",
      message: "No eligible capacity for this turn — gemini: quota exhausted.",
      resetAt: inOneHour,
    });
    expect(verdict.class).toBe("provider_error");
  });

  it("never treats a user-initiated global pause as a usage limit or retryable failure", () => {
    const verdict = classifyPoolDenialFailure({
      reason: "global_paused",
      message: "Fleet routing is paused (Away stop). Resume with t3-pause resume.",
      resetAt: null,
    });
    expect(verdict).toEqual({
      class: "provider_error",
      retryable: false,
      message: "Fleet routing is paused (Away stop). Resume with t3-pause resume.",
    });
  });
});
