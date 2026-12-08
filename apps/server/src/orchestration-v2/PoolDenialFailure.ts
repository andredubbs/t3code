import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts";

/**
 * How a provider-pool refusal reaches the thread.
 *
 * A pool refusal is not a usage limit unless the bridge named a reset time;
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

const UNCONFIGURED_TARGET_MESSAGE =
  "This model's account is not configured in the provider pool, so the turn never started. Pick a different model, or point this model at a pool account the router knows.";

/** A refusal only carries a quota window when the bridge named a reset time. */
const hasResetWindow = (value: string | null | undefined) =>
  value !== null && value !== undefined && Number.isFinite(Date.parse(value));

/**
 * Classifies a pool refusal for the thread's failure record.
 *
 * Only a refusal that names a reset time becomes a usage limit: that is the one
 * shape where waiting ends the blockage and the recovery banner can schedule a
 * resume. Everything else is a provider error that stays retryable on demand.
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
  if (hasResetWindow(denial.resetAt)) {
    return { class: "usage_limit", retryable: true, message: denial.message };
  }
  return { class: "provider_error", retryable: true, message: denial.message };
}
