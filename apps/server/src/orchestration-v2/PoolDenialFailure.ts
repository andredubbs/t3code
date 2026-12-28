import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts/orchestrationV2";

/**
 * How a provider-pool refusal reaches the thread.
 *
 * Only a refusal the pool explicitly classified as an exhausted quota is a
 * usage limit. A reset timestamp on its own describes when a hold lifts; it can
 * come from a manual pause, a cooldown, or another routing gate, so it must
 * never decide the failure class. Otherwise the thread shows "Usage limit
 * reached" for a limit nobody hit (canton-case-20261207-2a2c4709,
 * codex-cornell-20261221).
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

/** Global pause switched on by the user: never a usage limit, never routed around. */
const GLOBAL_PAUSED_REASON = "global_paused";

/** The only reason that means a quota window was actually spent. */
const QUOTA_EXHAUSTED_REASON = "quota_exhausted";

const UNCONFIGURED_TARGET_MESSAGE =
  "This model's account is not configured in the provider pool, so the turn never started. Pick a different model, or point this model at a pool account the router knows.";

const GLOBAL_PAUSED_MESSAGE =
  "Fleet routing is paused. Resume with t3-pause resume.";

/**
 * Classifies a pool refusal for the thread's failure record.
 *
 * A zero balance permits immediate fallback even without a scheduled reset.
 * Every other refusal, including cooldowns, unverified readings, concurrency
 * limits and unknown future reasons, stays a provider error and retryable on
 * demand. `resetAt` is deliberately ignored here: it is a routing hint, not
 * evidence that a quota window is spent.
 */
export function classifyPoolDenialFailure(denial: PoolDenialInput): PoolDenialVerdict {
  if (denial.reason === GLOBAL_PAUSED_REASON) {
    return {
      class: "provider_error",
      retryable: false,
      message: denial.message?.trim() || GLOBAL_PAUSED_MESSAGE,
    };
  }
  if (denial.reason === UNCONFIGURED_TARGET_REASON) {
    return {
      class: "provider_error",
      retryable: false,
      message: UNCONFIGURED_TARGET_MESSAGE,
    };
  }
  if (denial.reason === QUOTA_EXHAUSTED_REASON) {
    return { class: "usage_limit", retryable: true, message: denial.message };
  }
  return { class: "provider_error", retryable: true, message: denial.message };
}

/**
 * A turn the pool turned away before any work. It is not a spent quota, so it
 * keeps its own label, but another account can still serve it.
 */
export function isRetryablePoolRefusal(
  failure:
    | {
        readonly class?: string | null | undefined;
        readonly retryable?: boolean | null | undefined;
        readonly message: string;
      }
    | null
    | undefined,
): boolean {
  return (
    failure?.class === "provider_error" &&
    failure.retryable === true &&
    failure.message.toLowerCase().includes("no eligible capacity")
  );
}
