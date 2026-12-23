import { describe, expect, it } from "vite-plus/test";

import {
  commandExitNote,
  planWaits,
  UNVERIFIABLE_WAIT_MS,
  WAIT_SETTLE_GRACE_MS,
  type WaitEvidence,
  waitReason,
} from "./WaitLiveness.ts";

const now = 10 * UNVERIFIABLE_WAIT_MS;
const wait = (overrides: Partial<WaitEvidence> = {}): WaitEvidence => ({
  taskId: "task-1",
  kind: "command",
  awaited: true,
  description: "Watch my merge queue entry",
  exitedAt: null,
  sessionEndedAt: null,
  verifiable: true,
  startedAt: 0,
  ...overrides,
});
const plan = (
  waits: ReadonlyArray<WaitEvidence>,
  expectsWake = true,
  lastTurnAt: number | null = null,
) => planWaits({ waits, now, expectsWake, lastTurnAt });

it("reports the exit marker without including command output", () => {
  expect(commandExitNote("some output\n[exited with code 17]\n")).toBe("exited with code 17");
  expect(commandExitNote("[killed]")).toBe("killed");
  expect(commandExitNote("[exited with code 0]\nstill working")).toBeUndefined();
});

describe("planWaits", () => {
  it("leaves running work alone however long it has run", () => {
    expect(plan([wait()])).toEqual({ close: [], wake: null });
  });

  it("gives the provider's own notification time to arrive", () => {
    const justEnded = wait({ exitedAt: now - WAIT_SETTLE_GRACE_MS + 1 });
    expect(plan([justEnded])).toEqual({ close: [], wake: null });
  });

  it.each([
    ["an unreported exit", wait({ exitedAt: now - WAIT_SETTLE_GRACE_MS })],
    ["an ended provider session", wait({ sessionEndedAt: now - WAIT_SETTLE_GRACE_MS })],
  ])("closes and wakes once for %s", (_label, dead) => {
    const first = plan([dead]);
    expect(first.close).toEqual(["task-1"]);
    expect(first.wake?.key).toBe("task-1");
    expect(plan([dead]).wake?.key).toBe(first.wake?.key);
  });

  it("closes dead waits without waking a stopped, failed or settled thread", () => {
    expect(plan([wait({ exitedAt: 0 })], false)).toEqual({ close: ["task-1"], wake: null });
  });

  it("recovers only confirmed, awaited command results after a provider fails", () => {
    const result = planWaits({
      waits: [
        wait({ exitedAt: 200, note: "exited with code 1" }),
        wait({ taskId: "unconfirmed", verifiable: false, startedAt: 100 }),
        wait({ taskId: "child", kind: "subagent", exitedAt: 200 }),
        wait({ taskId: "daemon", awaited: false, exitedAt: 200 }),
        wait({ taskId: "seen", exitedAt: 10 }),
      ],
      now,
      expectsWake: false,
      recoverFailedCommands: true,
      lastTurnAt: 50,
    });
    expect(result.close).toEqual(["task-1", "child", "daemon", "seen"]);
    expect(result.wake?.key).toBe("task-1");
    expect(result.wake?.text).toContain("exited with code 1");
  });

  it("clears quietly when a turn has started since the work ended", () => {
    const ended = wait({ exitedAt: 1_000 });
    expect(plan([ended], true, 2_000)).toEqual({ close: ["task-1"], wake: null });
    expect(plan([ended], true, 500).wake).not.toBeNull();
    const quiet = wait({ verifiable: false, startedAt: 1_000 });
    expect(plan([quiet], true, 2_000)).toEqual({ close: ["task-1"], wake: null });
  });

  it("does not wake for work nobody waits on", () => {
    expect(plan([wait({ exitedAt: 0, awaited: false })])).toEqual({
      close: ["task-1"],
      wake: null,
    });
  });

  it("never judges a child thread, which reports through its own delivery", () => {
    expect(plan([wait({ kind: "subagent", sessionEndedAt: 0 })])).toEqual({
      close: [],
      wake: null,
    });
  });

  it("closes a child agent whose outcome is established, and says why", () => {
    const ended = wait({ kind: "subagent", exitedAt: 0, note: "the child agent failed" });
    const result = plan([ended]);
    expect(result.close).toEqual(["task-1"]);
    expect(result.wake?.text).toContain("Watch my merge queue entry: the child agent failed.");
  });

  it("checks in once on a quiet wait nothing can verify", () => {
    const quiet = wait({ verifiable: false, startedAt: now - UNVERIFIABLE_WAIT_MS });
    expect(plan([quiet]).close).toEqual(["task-1"]);
    expect(plan([quiet]).wake?.text).toContain("cannot tell whether it still runs");
    expect(plan([wait({ verifiable: false, startedAt: now - 1 })]).wake).toBeNull();
    expect(plan([quiet], false)).toEqual({ close: [], wake: null });
  });
});

describe("waitReason", () => {
  const command = { kind: "command", awaited: true, description: "Wait for the release" } as const;

  it("prefers the landing line, then agents, then the awaited command", () => {
    const agent = { kind: "subagent", awaited: true, childTitle: "Check the Air" } as const;
    expect(
      waitReason({
        tasks: [command, agent],
        landing: { position: 3, total: 14 },
        limitedProvider: null,
      }),
    ).toBe("Landing 3 of 14");
    expect(waitReason({ tasks: [command, agent], landing: null, limitedProvider: null })).toBe(
      "On agent Check the Air",
    );
    expect(waitReason({ tasks: [command], landing: null, limitedProvider: null })).toBe(
      "The release",
    );
  });

  it("names the program when only a raw command is known", () => {
    const raw = {
      kind: "command",
      awaited: true,
      description: "cd /repo && PYTHONPATH=src python3 -m oind.budget_verifier; pytest -q",
    } as const;
    expect(waitReason({ tasks: [raw], landing: null, limitedProvider: null })).toBe(
      "Running oind.budget_verifier",
    );
  });

  it("says when a usage limit holds the queue, and nothing when nothing is open", () => {
    expect(waitReason({ tasks: [], landing: null, limitedProvider: "Claude" })).toBe(
      "Held by Claude limit",
    );
    expect(waitReason({ tasks: [], landing: null, limitedProvider: null })).toBeNull();
  });
});
