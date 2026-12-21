import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts";

/**
 * How a provider-pool refusal reaches the thread.
 *
 * A quota gate with zero remaining or an explicit reset identifies a usage limit;
 * otherwise the thread shows "Reset time unavailable; retry manually" for a
 * limit nobody hit (canton-case-20261207-2a2c4709).
 */
export type PoolDenialVerdict = {
  readonly class: Extract<OrchestrationV2ProviderFailureClass, "usage_limit" | "provider_error">;
  readonly retryable: boolean;
  readonly message: string;
};

export type PoolDenialInput = {
  readonly reason: string;
  readonly message: string;
  readonly resetAt?: string | null | undefined;
};

/** Refusals that describe T3's own routing setup, not the account's quota. */
const UNCONFIGURED_TARGET_REASON = "exact_target_not_configured";

/**
 * Seat/model cooldowns are routing pauses (including an operator pause to reserve
 * an account). They can carry a reset timestamp, but that does not mean a quota
 * window was spent, so they must not be reported as a usage limit.
 */
const COOLDOWN_REASONS = new Set(["seat_cooldown", "shared_cooldown", "model_cooldown"]);

const UNCONFIGURED_TARGET_MESSAGE =
  "This model's account is not configured in the provider pool, so the turn never started. Pick a different model, or point this model at a pool account the router knows.";

/** A refusal only carries a quota window when the bridge named a reset time. */
const hasResetWindow = (value: string | null | undefined) =>
  value !== null && value !== undefined && Number.isFinite(Date.parse(value));

/**
 * Classifies a pool refusal for the thread's failure record.
 *
 * A zero balance permits immediate fallback even without a scheduled reset.
 * Ambiguous refusals stay retryable on demand.
 */
export function classifyPoolDenialFailure(denial: PoolDenialInput): PoolDenialVerdict {
  if (denial.reason === UNCONFIGURED_TARGET_REASON) {
    return {
      class: "provider_error",
      retryable: false,
      message: UNCONFIGURED_TARGET_MESSAGE,
    };
  }
  if (denial.reason === "concurrency_saturated" || denial.reason === "exact_target_mismatch") {
    return { class: "provider_error", retryable: true, message: denial.message };
  }
  if (COOLDOWN_REASONS.has(denial.reason)) {
    return { class: "provider_error", retryable: true, message: denial.message };
  }
  if (denial.reason === "quota_exhausted" || hasResetWindow(denial.resetAt)) {
    return { class: "usage_limit", retryable: true, message: denial.message };
  }
  return { class: "provider_error", retryable: true, message: denial.message };
}
