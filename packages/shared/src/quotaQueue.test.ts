import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_QUOTA_QUEUE,
  allocateQuotaQueue,
  attemptIdentity,
  decideWaitOrSwitch,
  gateAccepted,
  gateCapacity,
  gateRecoveryEstimateMs,
  gateRefused,
  gateTick,
  gateWithResetHint,
  isCompatibleRoute,
  maxWorthwhileWaitMs,
  newGate,
  quotaSeatKey,
  reconcileIntent,
  type ObservedThread,
  type QuotaQueueIntent,
  type QuotaQueueState,
} from "./quotaQueue.ts";

const MIN = 60_000;
const t0 = Date.parse("2026-12-19T21:19:00.000Z");
const neon = (instance: string, level = "high") => ({
  instanceId: ProviderInstanceId.make(instance),
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: level }],
});
const STUNK = "antigravity-stunkcandy:gemini";
const ICLOUD = "antigravity-icloud:gemini";

function intent(id: string, overrides: Partial<QuotaQueueIntent> = {}): QuotaQueueIntent {
  return {
    id,
    threadId: id,
    sourceRunId: `${id}:run:1`,
    chosen: neon("antigravity-stunkcandy"),
    seatKey: STUNK,
    enqueuedAtMs: t0,
    contextTokens: 240_000,
    state: "waiting",
    attempts: [],
    ...overrides,
  };
}

describe("seat gate", () => {
  it("closes once for a burst of refusals from the same exhaustion", () => {
    let gate = newGate(STUNK);
    const reset = t0 + 133 * MIN;
    for (let i = 0; i < 22; i += 1) gate = gateRefused(gate, t0 + i * 5_000, reset);
    expect(gate.state).toBe("closed");
    expect(gate.consecutiveRefusals).toBe(1);
    expect(gate.history.filter((entry) => entry.event === "refused")).toHaveLength(1);
    expect(gate.nextCheckAtMs).toBe(reset);
  });

  it("treats a reset time as a probe, and paces by what the seat accepts", () => {
    let gate = gateRefused(newGate(STUNK), t0, t0 + 60 * MIN);
    expect(gateCapacity(gateTick(gate, t0 + 59 * MIN), 0)).toBe(0);
    gate = gateTick(gate, t0 + 60 * MIN);
    expect(gate.state).toBe("probing");
    expect(gateCapacity(gate, 0)).toBe(1);
    expect(gateCapacity(gate, 1)).toBe(0);
    gate = gateAccepted(gate, t0 + 61 * MIN);
    expect([gate.state, gate.window]).toEqual(["open", 1]);
    gate = gateAccepted(gate, t0 + 62 * MIN);
    gate = gateAccepted(gate, t0 + 63 * MIN);
    expect(gate.window).toBe(3);
    gate = gateRefused(gate, t0 + 64 * MIN, undefined);
    expect([gate.state, gate.window]).toEqual(["closed", 1]);
    // A reset that turned out wrong backs off instead of hammering the seat.
    expect(gate.nextCheckAtMs).toBe(t0 + 69 * MIN);
  });
});

describe("wait or switch", () => {
  const sibling = { selection: neon("antigravity-icloud"), seatKey: ICLOUD, headroomPercent: 100 };

  it("keeps a long thread waiting for its own seat when it is back soon", () => {
    const decision = decideWaitOrSwitch({
      intent: { contextTokens: 650_000 },
      originRecoveryMs: t0 + 60 * MIN,
      nowMs: t0,
      candidates: [sibling],
    });
    expect(decision.action).toBe("wait");
  });

  it("moves a fresh thread to a free compatible seat", () => {
    const decision = decideWaitOrSwitch({
      intent: { contextTokens: 8_000 },
      originRecoveryMs: t0 + 60 * MIN,
      nowMs: t0,
      candidates: [sibling],
    });
    expect(decision).toMatchObject({ action: "switch", route: sibling });
  });

  it("waits when no compatible seat has capacity", () => {
    expect(
      decideWaitOrSwitch({
        intent: { contextTokens: 8_000 },
        originRecoveryMs: t0 + 600 * MIN,
        nowMs: t0,
        candidates: [{ ...sibling, headroomPercent: 3 }],
      }).action,
    ).toBe("wait");
  });

  it("gives longer threads proportionally more patience", () => {
    expect(maxWorthwhileWaitMs(10_000)).toBeLessThan(5 * MIN);
    expect(maxWorthwhileWaitMs(240_000)).toBeGreaterThan(45 * MIN);
    expect(maxWorthwhileWaitMs(650_000)).toBeGreaterThan(120 * MIN);
  });

  it("only treats the same model and options as compatible", () => {
    const chosen = neon("antigravity-stunkcandy");
    expect(isCompatibleRoute(chosen, neon("antigravity-icloud"))).toBe(true);
    expect(isCompatibleRoute(chosen, neon("antigravity-icloud", "low"))).toBe(false);
    expect(
      isCompatibleRoute(chosen, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "xhigh" }],
      }),
    ).toBe(false);
  });

  it("keys Antigravity seats by pool", () => {
    expect(quotaSeatKey(neon("antigravity-stunkcandy"))).toBe(STUNK);
    expect(quotaSeatKey({ instanceId: "antigravity-stunkcandy", model: "claude-opus-5-5" })).toBe(
      "antigravity-stunkcandy:3p",
    );
  });
});

describe("reconciliation", () => {
  const attempt = (n: number) => {
    const id = attemptIdentity(intent("a"), n);
    return {
      n,
      ...id,
      route: neon("antigravity-stunkcandy"),
      seatKey: STUNK,
      dispatchedAtMs: t0 + MIN,
    };
  };
  const observed = (runs: ObservedThread["runs"]): ObservedThread => ({
    exists: true,
    archivedOrSettled: false,
    selection: neon("antigravity-stunkcandy"),
    runs: [
      {
        id: "a:run:1",
        userMessageId: "m1",
        status: "failed",
        startedAt: true,
        capacityFailure: true,
        ordinal: 1,
      },
      ...runs,
    ],
    sourceRunOrdinal: 1,
  });

  it("finds an accepted attempt whose acknowledgment was lost instead of sending it again", () => {
    const pending = intent("a", { state: "dispatching", attempts: [attempt(1)] });
    const { intent: next, seatEvents } = reconcileIntent(
      pending,
      observed([
        {
          id: "a:run:2",
          userMessageId: attempt(1).messageId,
          status: "running",
          startedAt: true,
          capacityFailure: false,
          ordinal: 2,
        },
      ]),
      t0 + 2 * MIN,
    );
    expect(next.state).toBe("running");
    expect(next.attempts.at(-1)).toMatchObject({ runId: "a:run:2", outcome: "started" });
    expect(seatEvents).toEqual([{ seatKey: STUNK, kind: "accepted" }]);
  });

  it("keeps an unacknowledged attempt in dispatching so it is resent with the same id", () => {
    const pending = intent("a", { state: "dispatching", attempts: [attempt(1)] });
    expect(reconcileIntent(pending, observed([]), t0 + 2 * MIN).intent.state).toBe("dispatching");
  });

  it("returns a refused attempt to the queue and reports the refusal once", () => {
    const pending = intent("a", { state: "running", attempts: [attempt(1)] });
    const { intent: next, seatEvents } = reconcileIntent(
      pending,
      observed([
        {
          id: "a:run:2",
          userMessageId: attempt(1).messageId,
          status: "failed",
          startedAt: false,
          capacityFailure: true,
          ordinal: 2,
        },
      ]),
      t0 + 2 * MIN,
    );
    expect(next.state).toBe("waiting");
    expect(next.sourceRunId).toBe("a:run:2");
    expect(seatEvents).toEqual([{ seatKey: STUNK, kind: "refused" }]);
  });

  it("drops work a later run already carried", () => {
    const { intent: next } = reconcileIntent(
      intent("a"),
      observed([
        {
          id: "a:run:2",
          userMessageId: "manual",
          status: "completed",
          startedAt: true,
          capacityFailure: false,
          ordinal: 2,
        },
      ]),
      t0 + 2 * MIN,
    );
    expect(next).toMatchObject({ state: "done", doneReason: "superseded by run a:run:2" });
  });

  it("follows a restart's continuation run instead of sending the turn again", () => {
    const pending = intent("a", { state: "dispatching", attempts: [attempt(1)] });
    const { intent: next } = reconcileIntent(
      pending,
      observed([
        {
          id: "a:run:2",
          userMessageId: attempt(1).messageId,
          status: "cancelled",
          startedAt: true,
          capacityFailure: false,
          ordinal: 2,
          endedAtMs: t0 + MIN,
        },
        {
          id: "a:run:3",
          userMessageId: "restart:a:run:2",
          status: "running",
          startedAt: true,
          capacityFailure: false,
          ordinal: 3,
          continuationOf: "a:run:2",
        },
      ]),
      t0 + 2 * MIN,
    );
    expect(next).toMatchObject({ state: "running" });
    expect(next.attempts.at(-1)).toMatchObject({ runId: "a:run:3", outcome: "started" });
  });

  it("respects a stop, and reports a restart that never continued", () => {
    const pending = intent("a", { state: "running", attempts: [attempt(1)] });
    const stopped = reconcileIntent(
      pending,
      observed([
        {
          id: "a:run:2",
          userMessageId: attempt(1).messageId,
          status: "interrupted",
          startedAt: true,
          capacityFailure: false,
          ordinal: 2,
        },
      ]),
      t0 + 2 * MIN,
    ).intent;
    expect(stopped.state).toBe("cancelled");
    const orphaned = (at: number) =>
      reconcileIntent(
        pending,
        observed([
          {
            id: "a:run:2",
            userMessageId: attempt(1).messageId,
            status: "cancelled",
            startedAt: true,
            capacityFailure: false,
            ordinal: 2,
            endedAtMs: t0 + MIN,
          },
        ]),
        at,
      ).intent;
    expect(orphaned(t0 + 2 * MIN).state).toBe("running");
    expect(orphaned(t0 + 10 * MIN)).toMatchObject({
      state: "cancelled",
      doneReason: "cancelled with no continuation after restart",
    });
  });

  it("finishes when the run completes and follows a started run to its end", () => {
    const started = intent("a", {
      state: "running",
      attempts: [{ ...attempt(1), runId: "a:run:2", outcome: "started" }],
    });
    const { intent: next } = reconcileIntent(
      started,
      observed([
        {
          id: "a:run:2",
          userMessageId: attempt(1).messageId,
          status: "completed",
          startedAt: true,
          capacityFailure: false,
          ordinal: 2,
        },
      ]),
      t0 + 2 * MIN,
    );
    expect(next).toMatchObject({ state: "done", doneReason: "completed" });
  });
});

describe("allocation", () => {
  const closedState = (count: number, overrides?: (i: number) => Partial<QuotaQueueIntent>) => {
    const gate = gateRefused(newGate(STUNK), t0, t0 + 133 * MIN);
    const intents = Array.from({ length: count }, (_, i) =>
      intent(`t${String(i).padStart(2, "0")}`, { enqueuedAtMs: t0 + i * 1000, ...overrides?.(i) }),
    );
    return { ...EMPTY_QUOTA_QUEUE, gates: { [STUNK]: gate }, intents } satisfies QuotaQueueState;
  };

  it("holds the whole burst while the seat is closed and nothing compatible is free", () => {
    const result = allocateQuotaQueue({
      state: closedState(22),
      nowMs: t0 + MIN,
      candidatesFor: () => [],
    });
    expect(result.dispatches).toHaveLength(0);
    expect(result.waits).toHaveLength(22);
    expect(result.wakeAtMs).toBe(t0 + 133 * MIN);
  });

  it("probes with one turn at the reset, then drains by what the seat accepts", () => {
    const state = closedState(5);
    const probe = allocateQuotaQueue({ state, nowMs: t0 + 133 * MIN, candidatesFor: () => [] });
    expect(probe.dispatches.map((d) => d.intentId)).toEqual(["t00"]);
    expect(probe.gates[STUNK]!.state).toBe("probing");
  });

  it("moves short threads to a sibling seat that reopened first and leaves long ones waiting", () => {
    const state: QuotaQueueState = {
      ...closedState(4, (i) => ({ contextTokens: i < 2 ? 600_000 : 6_000 })),
      gates: {
        [STUNK]: gateRefused(newGate(STUNK), t0, t0 + 133 * MIN),
        [ICLOUD]: { ...gateAccepted(newGate(ICLOUD), t0 + 73 * MIN), window: 4 },
      },
    };
    const result = allocateQuotaQueue({
      state,
      nowMs: t0 + 75 * MIN,
      candidatesFor: () => [
        { selection: neon("antigravity-icloud"), seatKey: ICLOUD, headroomPercent: 90 },
      ],
    });
    expect(result.dispatches.map((d) => [d.intentId, d.kind])).toEqual([
      ["t02", "switch"],
      ["t03", "switch"],
    ]);
    expect(result.waits.map((w) => w.intentId)).toEqual(["t00", "t01"]);
  });

  it("alternates backlog and fresh work once a seat drains", () => {
    const reopened = t0 + 133 * MIN;
    const gate = {
      ...gateAccepted(gateTick(gateRefused(newGate(STUNK), t0, reopened), reopened), reopened),
      window: 4,
    };
    const intents = [
      intent("old1", { enqueuedAtMs: t0 }),
      intent("old2", { enqueuedAtMs: t0 + 1 }),
      intent("old3", { enqueuedAtMs: t0 + 2 }),
      intent("new1", { enqueuedAtMs: reopened + MIN }),
      intent("new2", { enqueuedAtMs: reopened + 2 * MIN }),
    ];
    const result = allocateQuotaQueue({
      state: { ...EMPTY_QUOTA_QUEUE, gates: { [STUNK]: gate }, intents },
      nowMs: reopened + 3 * MIN,
      candidatesFor: () => [],
    });
    expect(result.dispatches.map((d) => d.intentId)).toEqual(["old1", "new1", "old2", "new2"]);
  });

  it("never routes a chosen selection to a different model or effort", () => {
    const result = allocateQuotaQueue({
      state: closedState(1, () => ({ contextTokens: 1_000 })),
      nowMs: t0 + MIN,
      candidatesFor: (i) =>
        [{ selection: neon("antigravity-icloud"), seatKey: ICLOUD, headroomPercent: 100 }].filter(
          (candidate) => isCompatibleRoute(i.chosen, candidate.selection),
        ),
    });
    expect(result.dispatches[0]?.route).toEqual(neon("antigravity-icloud"));
  });
});

describe("reset reports", () => {
  it("plans around a seat's reported reset and checks no later than it", () => {
    const gate = gateRefused(newGate(STUNK), t0, undefined);
    expect(gate.nextCheckAtMs).toBe(t0 + 5 * MIN);
    const hinted = gateWithResetHint(gate, t0 + 133 * MIN, t0 + MIN);
    expect(gateRecoveryEstimateMs(hinted, t0 + MIN)).toBe(t0 + 133 * MIN);
    expect(hinted.nextCheckAtMs).toBe(t0 + 5 * MIN);
  });
});

describe("sibling probes", () => {
  it("tests a sibling seat that refused once its check time comes", () => {
    const sibling = gateTick(gateRefused(newGate(ICLOUD), t0, undefined), t0 + 6 * MIN);
    expect(sibling.state).toBe("probing");
    const result = allocateQuotaQueue({
      state: {
        ...EMPTY_QUOTA_QUEUE,
        gates: { [STUNK]: gateRefused(newGate(STUNK), t0, t0 + 133 * MIN), [ICLOUD]: sibling },
        intents: [
          intent("a", { contextTokens: 5_000 }),
          intent("b", { contextTokens: 5_000, enqueuedAtMs: t0 + 1 }),
        ],
      },
      nowMs: t0 + 6 * MIN,
      candidatesFor: () => [
        { selection: neon("antigravity-icloud"), seatKey: ICLOUD, headroomPercent: null },
      ],
    });
    expect(result.dispatches.map((d) => [d.intentId, d.seatKey])).toEqual([["a", ICLOUD]]);
  });
});

describe("reset after refusal", () => {
  it("still checks at a reported reset after a probe before it was refused", () => {
    let gate = gateWithResetHint(
      gateRefused(newGate(STUNK), t0, undefined),
      t0 + 30 * MIN,
      t0 + MIN,
    );
    for (let i = 0; i < 2; i += 1)
      gate = gateRefused(gateTick(gate, gate.nextCheckAtMs!), gate.nextCheckAtMs!, undefined);
    // Backoff alone would wait until minute 35; the reported reset brings it to 30.
    expect(gate.nextCheckAtMs).toBe(t0 + 30 * MIN);
  });
});
