import { describe, expect, it } from "vite-plus/test";

import { parseRestartPlan } from "./RestartPlan.ts";

const clock = { nowMs: 1_000_000_000, bootS: 900_000, serverUptimeMs: 5_000 };
const plan = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    boot: 900_010,
    written_at: 1_000_000_000 - 5_000,
    limit: 2,
    threads: { a: { rank: 9 }, b: { rank: 3, hold: true }, c: { note: "Already sent" } },
    ...over,
  });

describe("parseRestartPlan", () => {
  it("reads order, limit, holds and notes", () => {
    expect(parseRestartPlan(plan(), clock)).toEqual({
      limit: 2,
      holdAll: false,
      held: ["b"],
      ranks: { a: 9, b: 3 },
      notes: { c: "Already sent" },
    });
  });

  it("waits briefly for this boot's plan, then goes ahead without one", () => {
    const old = plan({ boot: 100 });
    expect(parseRestartPlan(old, clock)?.holdAll).toBe(true);
    expect(parseRestartPlan(old, { ...clock, serverUptimeMs: 91_000 })).toBeUndefined();
  });

  it("ignores a plan nobody updates, and anything unreadable", () => {
    expect(parseRestartPlan(plan({ written_at: 1 }), clock)).toBeUndefined();
    expect(parseRestartPlan("{", clock)).toBeUndefined();
    expect(parseRestartPlan(plan({ version: 2 }), clock)).toBeUndefined();
  });
});
