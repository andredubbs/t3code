import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  checkStallFailoverGate,
  CLAUDE_DEEP_SILENCE_MS,
  CLAUDE_FAST_SILENCE_MS,
  CODEX_SILENCE_MS,
  DEFAULT_OPACITY_SILENCE_MS,
  deriveLiveTurnStatus,
  evaluateLaneSilence,
  laneSilenceThresholdMs,
} from "./LiveTurnProgress.ts";

describe("laneSilenceThresholdMs", () => {
  it("uses empirically separated thresholds for Claude and conservative overlap fallbacks elsewhere", () => {
    expect(laneSilenceThresholdMs("claudeAgent", "low")).toEqual({
      thresholdMs: CLAUDE_FAST_SILENCE_MS,
      basis: "clean_separation",
    });
    expect(laneSilenceThresholdMs("claudeAgent", "medium")).toEqual({
      thresholdMs: CLAUDE_FAST_SILENCE_MS,
      basis: "clean_separation",
    });
    expect(laneSilenceThresholdMs("claudeAgent", "high")).toEqual({
      thresholdMs: CLAUDE_DEEP_SILENCE_MS,
      basis: "clean_separation",
    });
    expect(laneSilenceThresholdMs("codex", "default")).toEqual({
      thresholdMs: CODEX_SILENCE_MS,
      basis: "overlap_fallback",
    });
    for (const driver of ["antigravity", "omp", "mistral", "muse", "opencode"]) {
      expect(laneSilenceThresholdMs(driver, "xhigh")).toEqual({
        thresholdMs: DEFAULT_OPACITY_SILENCE_MS,
        basis: "overlap_fallback",
      });
    }
  });
});

describe("deriveLiveTurnStatus", () => {
  it("returns null for every terminal run status so stale Working cannot persist", () => {
    for (const runStatus of ["completed", "failed", "interrupted", "cancelled", "rolled_back"]) {
      expect(
        deriveLiveTurnStatus({
          runStatus,
          lastProgressAtMs: 0,
          nowMs: 3_600_000,
          activeToolLabel: "Running tests",
        }),
      ).toBeNull();
    }
  });

  it("surfaces tool, background, cooldown, release-queue, pause, and switch states on one line", () => {
    const base = { runStatus: "running", lastProgressAtMs: 1_000, nowMs: 10_000 };

    expect(deriveLiveTurnStatus({ ...base, activeToolLabel: "Running tests on Air" })).toMatchObject({
      phase: "tool_running",
      label: "Running tests on Air",
      stallEligible: false,
    });
    expect(deriveLiveTurnStatus({ ...base, cooldownAccountLabel: "Antigravity" })).toMatchObject({
      phase: "cooldown_wait",
      label: "Waiting on Antigravity cooldown",
      stallEligible: false,
    });
    expect(deriveLiveTurnStatus({ ...base, releaseQueueAccountLabel: "Claude iCloud" })).toMatchObject({
      phase: "release_queue_wait",
      label: "Waiting to test Claude iCloud",
      stallEligible: false,
    });
    expect(deriveLiveTurnStatus({ ...base, hasPendingBackgroundTasks: true })).toMatchObject({
      phase: "subagent_waiting",
      label: "Waiting on background work",
      stallEligible: false,
    });
    expect(deriveLiveTurnStatus({ ...base, globalPaused: true })).toMatchObject({
      phase: "global_paused",
      label: "Paused",
      stallEligible: false,
    });
    expect(
      deriveLiveTurnStatus({
        ...base,
        switchedToLabel: "DeepSeek V4.1 Flash (Mistral)",
        switchedFromLabel: "Claude Opus 5.6",
        switchedReason: "rate_limit",
      }),
    ).toMatchObject({
      phase: "switched_lane",
      label: "Answered by DeepSeek V4.1 Flash (Mistral) after Claude Opus 5.6 stayed rate-limited past 30s.",
      stallEligible: false,
    });
  });
});

describe("evaluateLaneSilence", () => {
  it("never fails over a quiet turn running a long legitimate tool or waiting on cooldown", () => {
    const tenMinutes = 10 * 60_000;
    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "claudeAgent",
        effort: "low",
        lastProgressAtMs: 0,
        nowMs: tenMinutes,
        activeToolLabel: "Running build on Air",
      }),
    ).toMatchObject({ action: "stay", reason: "tool_running" });

    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "antigravity",
        effort: "high",
        lastProgressAtMs: 0,
        nowMs: tenMinutes,
        cooldownAccountLabel: "Antigravity",
      }),
    ).toMatchObject({ action: "stay", reason: "cooldown_wait" });

    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "claudeAgent",
        effort: "high",
        lastProgressAtMs: 0,
        nowMs: tenMinutes,
        hasPendingBackgroundTasks: true,
      }),
    ).toMatchObject({ action: "stay", reason: "subagent_waiting" });
  });

  it("moves a silent Claude high turn at 60s and leaves Antigravity xhigh alone past 60s", () => {
    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "claudeAgent",
        effort: "high",
        lastProgressAtMs: 0,
        nowMs: 45_000,
        modelLabel: "Opus 5.6",
      }),
    ).toMatchObject({ action: "wait", waitMs: 15_000, thresholdMs: 60_000 });

    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "claudeAgent",
        effort: "high",
        lastProgressAtMs: 0,
        nowMs: 60_000,
        modelLabel: "Opus 5.6",
      }),
    ).toMatchObject({ action: "failover", elapsedMs: 60_000, thresholdMs: 60_000 });

    expect(
      evaluateLaneSilence({
        runStatus: "running",
        driver: "antigravity",
        effort: "xhigh",
        lastProgressAtMs: 0,
        nowMs: 180_000,
        modelLabel: "Gemini Helium",
      }),
    ).toMatchObject({ action: "wait", thresholdMs: 600_000, basis: "overlap_fallback" });
  });

  it("respects pinned models, paused background jobs, and global pause", () => {
    for (const [guard, reason] of [
      [{ pinned: true }, "pinned_model"],
      [{ pausedBackgroundJob: true }, "paused_background_job"],
      [{ globalPaused: true }, "global_paused"],
      [{ autoFallbackEnabled: false }, "autofallback_off"],
    ] as const) {
      expect(
        evaluateLaneSilence({
          runStatus: "running",
          driver: "claudeAgent",
          effort: "low",
          lastProgressAtMs: 0,
          nowMs: 120_000,
          ...guard,
        }),
      ).toMatchObject({ action: "stay", reason });
    }
  });
});

describe("checkStallFailoverGate", () => {
  it("delegates stall-triggered moves directly to ReleaseQueue.ask", () => {
    const ask = vi.fn(() => ({ open: false as const, why: "first" as const }));
    const selection: ModelSelection = {
      instanceId: "omp" as ModelSelection["instanceId"],
      model: "cline-pass/deepseek-v4.1-flash-1214",
    };
    const movedSince = () => false;
    const answer = checkStallFailoverGate({
      releaseQueue: { ask },
      selection,
      movedSince,
      nowMs: 123_456,
    });
    expect(answer).toEqual({ open: false, why: "first" });
    expect(ask).toHaveBeenCalledWith({
      selection,
      kind: "restart",
      movedSince,
      nowMs: 123_456,
    });
  });
});
