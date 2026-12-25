/**
 * Single source of truth for a live turn's progress state, read by both:
 * 1. Live-turn lane failover (via lane-calibrated silence thresholds and the
 *    existing ReleaseQueue canary gate).
 * 2. The thread's single status line on phone/Earshot/Work/sidebar.
 *
 * Non-tool wire-gap thresholds measured from 95 matched Pro thread logs
 * (Dec 22-24, 2026):
 * - Claude low (n=23, max 11.9s) and medium (n=17, max 16.1s): 30s ceiling (0% overlap).
 * - Claude high (n=238, p95 29.9s, p99 43.6s, max 50.0s): 60s ceiling (0% overlap).
 * - Codex default (n=25 ok max 90.5s on item/completed -> turn/moderationMetadata;
 *   n=3 throttle max 56.3s): heavy overlap at 30-60s, so 120s ceiling (0% ok overlap)
 *   plus immediate handling of explicit rate_limit/overload/retry-after events.
 * - Antigravity / ACP / OMP / Mistral / Muse / OpenCode: healthy default/xhigh runs
 *   had 210s-861s silent gaps overlapping the single 97.3s throttle run. No tight
 *   no-tokens timer is safe; use 600s ceiling and rely on each provider's own
 *   session/update, retry-after, error, and cooldown events.
 */

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatAnsweredByLine, type LiveTurnWaitDecision } from "./LiveTurnFailover.ts";
import type { ReleaseAnswer, ReleaseQueueShape } from "./ReleaseQueue.ts";

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export const CLAUDE_FAST_SILENCE_MS = 30_000;
export const CLAUDE_DEEP_SILENCE_MS = 60_000;
export const CODEX_SILENCE_MS = 120_000;
export const DEFAULT_OPACITY_SILENCE_MS = 600_000;

export function laneSilenceThresholdMs(
  driver: string | null | undefined,
  effort: string | null | undefined,
): { readonly thresholdMs: number; readonly basis: "clean_separation" | "overlap_fallback" } {
  const normDriver = (driver ?? "").toLowerCase();
  const normEffort = (effort ?? "").toLowerCase();
  if (normDriver === "claudeagent" || normDriver === "claude") {
    if (normEffort === "low" || normEffort === "medium") {
      return { thresholdMs: CLAUDE_FAST_SILENCE_MS, basis: "clean_separation" };
    }
    return { thresholdMs: CLAUDE_DEEP_SILENCE_MS, basis: "clean_separation" };
  }
  if (normDriver === "codex") {
    return { thresholdMs: CODEX_SILENCE_MS, basis: "overlap_fallback" };
  }
  // Antigravity, OMP, Mistral, Muse, OpenCode: healthy silent thinking overlaps throttle gaps.
  return { thresholdMs: DEFAULT_OPACITY_SILENCE_MS, basis: "overlap_fallback" };
}

export type LiveStatusPhase =
  | "global_paused"
  | "waiting_on_user"
  | "cooldown_wait"
  | "release_queue_wait"
  | "tool_running"
  | "subagent_waiting"
  | "switched_lane"
  | "provider_wait"
  | "thinking"
  | "writing";

export type LiveTurnProgressInput = {
  readonly runStatus: string;
  readonly lastProgressAtMs: number;
  readonly nowMs: number;
  readonly driver?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly modelLabel?: string | null | undefined;
  readonly providerLabel?: string | null | undefined;
  /** Active tool label (e.g. "Running tests", "Pulling logs", "Editing files"). */
  readonly activeToolLabel?: string | null | undefined;
  readonly hasPendingBackgroundTasks?: boolean | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly waitingOnUser?: boolean | undefined;
  readonly globalPaused?: boolean | undefined;
  readonly userStopped?: boolean | undefined;
  readonly pausedBackgroundJob?: boolean | undefined;
  readonly settled?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly pinned?: boolean | undefined;
  readonly autoFallbackEnabled?: boolean | undefined;
  /** Cooldown wait label (owned by the cooldown branch; surfaced here, never stalled). */
  readonly cooldownAccountLabel?: string | null | undefined;
  /** ReleaseQueue canary wait label (when queued behind a probe). */
  readonly releaseQueueAccountLabel?: string | null | undefined;
  /** Explicit provider wait state (rate limit, overload, retry-after, backoff, slow drip). */
  readonly providerWaitReason?: string | null | undefined;
  /** Set when this turn moved onto a stand-in lane (single shared line). */
  readonly switchedToLabel?: string | null | undefined;
  readonly switchedFromLabel?: string | null | undefined;
  readonly switchedReason?:
    | Extract<LiveTurnWaitDecision, { readonly action: "failover" }>["reason"]
    | null
    | undefined;
  readonly streamingText?: boolean | undefined;
};

export type LiveTurnStatus = {
  readonly phase: LiveStatusPhase;
  /** The single line shown in the thread, on the phone, in Earshot, and in Work. */
  readonly label: string;
  readonly lastProgressAtMs: number;
  /** True only when silence could mean a dead/throttled lane (never while busy or waiting). */
  readonly stallEligible: boolean;
};

/**
 * Computes the single authoritative live status line for a turn.
 * Returns null as soon as the run is no longer active so clients never display
 * stale "Working" state after completion, failure, stop, or cancel.
 */
export function deriveLiveTurnStatus(input: LiveTurnProgressInput): LiveTurnStatus | null {
  if (TERMINAL_RUN_STATUSES.has(input.runStatus)) return null;
  if (input.userStopped === true || input.settled === true || input.archived === true) {
    return null;
  }

  const base = { lastProgressAtMs: input.lastProgressAtMs };

  if (input.globalPaused === true) {
    return { ...base, phase: "global_paused", label: "Paused", stallEligible: false };
  }
  if (input.waitingOnUser === true) {
    return { ...base, phase: "waiting_on_user", label: "Needs you", stallEligible: false };
  }
  if (input.cooldownAccountLabel) {
    return {
      ...base,
      phase: "cooldown_wait",
      label: `Waiting on ${input.cooldownAccountLabel} cooldown`,
      stallEligible: false,
    };
  }
  if (input.releaseQueueAccountLabel) {
    return {
      ...base,
      phase: "release_queue_wait",
      label: `Waiting to test ${input.releaseQueueAccountLabel}`,
      stallEligible: false,
    };
  }
  if (input.activeToolLabel) {
    return {
      ...base,
      phase: "tool_running",
      label: input.activeToolLabel,
      stallEligible: false,
    };
  }
  if (input.hasPendingBackgroundTasks === true || input.blockedOnThreadWait === true) {
    return {
      ...base,
      phase: "subagent_waiting",
      label: "Waiting on background work",
      stallEligible: false,
    };
  }
  if (input.switchedToLabel) {
    const label =
      input.switchedFromLabel && input.switchedReason
        ? formatAnsweredByLine({
            fallbackLabel: input.switchedToLabel,
            originalLabel: input.switchedFromLabel,
            reason: input.switchedReason,
          })
        : `Answered by ${input.switchedToLabel}`;
    return { ...base, phase: "switched_lane", label, stallEligible: false };
  }
  if (input.providerWaitReason) {
    const target = input.providerLabel ?? input.modelLabel ?? "provider";
    return {
      ...base,
      phase: "provider_wait",
      label: `Waiting on ${target} (${input.providerWaitReason})`,
      stallEligible: true,
    };
  }
  const target = input.modelLabel ?? input.providerLabel ?? "model";
  return input.streamingText === true
    ? { ...base, phase: "writing", label: `Writing on ${target}`, stallEligible: true }
    : { ...base, phase: "thinking", label: `Thinking on ${target}`, stallEligible: true };
}

export type LaneSilenceDecision =
  | { readonly action: "stay"; readonly reason: string; readonly status: LiveTurnStatus | null }
  | {
      readonly action: "wait";
      readonly waitMs: number;
      readonly thresholdMs: number;
      readonly basis: "clean_separation" | "overlap_fallback";
      readonly status: LiveTurnStatus;
    }
  | {
      readonly action: "failover";
      readonly elapsedMs: number;
      readonly thresholdMs: number;
      readonly basis: "clean_separation" | "overlap_fallback";
      readonly status: LiveTurnStatus;
    };

/**
 * Evaluates whether a quiet live turn has actually stalled on its lane.
 * Reads the exact same LiveTurnStatus shown to the user so the UI and failover
 * can never disagree.
 */
export function evaluateLaneSilence(input: LiveTurnProgressInput): LaneSilenceDecision {
  const status = deriveLiveTurnStatus(input);
  if (status === null) return { action: "stay", reason: "run_not_active", status };
  if (input.pausedBackgroundJob === true) {
    return { action: "stay", reason: "paused_background_job", status };
  }
  if (input.autoFallbackEnabled === false) {
    return { action: "stay", reason: "autofallback_off", status };
  }
  if (input.pinned === true) {
    return { action: "stay", reason: "pinned_model", status };
  }
  if (!status.stallEligible) {
    return { action: "stay", reason: status.phase, status };
  }
  const { thresholdMs, basis } = laneSilenceThresholdMs(input.driver, input.effort);
  const elapsedMs = Math.max(0, input.nowMs - input.lastProgressAtMs);
  if (elapsedMs < thresholdMs) {
    return {
      action: "wait",
      waitMs: thresholdMs - elapsedMs,
      thresholdMs,
      basis,
      status,
    };
  }
  return { action: "failover", elapsedMs, thresholdMs, basis, status };
}

/**
 * Routes any stall-triggered move through the existing ReleaseQueue canary gate
 * from Model Routing Failures so herds cannot bypass it via a separate path.
 */
export function checkStallFailoverGate(input: {
  readonly releaseQueue: Pick<ReleaseQueueShape, "ask">;
  readonly selection: ModelSelection;
  readonly movedSince: (atMs: number) => boolean;
  readonly nowMs: number;
}): ReleaseAnswer {
  return input.releaseQueue.ask({
    selection: input.selection,
    kind: "restart",
    movedSince: input.movedSince,
    nowMs: input.nowMs,
  });
}
