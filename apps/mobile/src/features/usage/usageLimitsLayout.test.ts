import type { LimitPool, LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";
import {
  accountColumnsFitInline,
  firstToReset,
  formatCompactDuration,
  isHttpWindowTight,
  isPoolTight,
  isWindowTight,
  orderPoolWindows,
  paceDeltaPercent,
  parseHttpQuotaLabel,
  partitionHttpWindows,
  shouldShowHttpAccountLabel,
  soonestResetMs,
  type HttpQuotaWindow,
} from "./usageLimitsLayout";

function makeWindow(
  overrides: Partial<LimitPoolWindow> & Pick<LimitPoolWindow, "id" | "kind">,
): LimitPoolWindow {
  return {
    label: overrides.id,
    usedPercent: 50,
    remainingPercent: 50,
    paceRemainingPercent: null,
    pace: null,
    columns: [],
    members: [],
    resets: [],
    ...overrides,
  };
}

function makeHttpWindow(
  overrides: Partial<HttpQuotaWindow> & Pick<HttpQuotaWindow, "id" | "label">,
): HttpQuotaWindow {
  return {
    kind: "other",
    usedPercent: 40,
    hasPercent: true,
    status: "live",
    ...overrides,
  };
}

describe("orderPoolWindows", () => {
  it("puts overarching weekly ahead of scoped weekly, session, and monthly without mutating input", () => {
    const session = makeWindow({ id: "five_hour", kind: "session", label: "5-hour" });
    const monthly = makeWindow({ id: "monthly", kind: "monthly", label: "Monthly" });
    const sonnet = makeWindow({ id: "seven_day_sonnet", kind: "weekly", label: "Sonnet" });
    const weekly = makeWindow({ id: "seven_day", kind: "weekly", label: "Weekly" });
    const input = [session, monthly, sonnet, weekly];

    const ordered = orderPoolWindows(input);

    expect(ordered.map((w) => w.id)).toEqual([
      "seven_day",
      "seven_day_sonnet",
      "five_hour",
      "monthly",
    ]);
    expect(input.map((w) => w.id)).toEqual([
      "five_hour",
      "monthly",
      "seven_day_sonnet",
      "seven_day",
    ]);
  });
});

describe("tight filters", () => {
  it("treats low remaining percent or ahead-of-pace windows as tight", () => {
    expect(isWindowTight(makeWindow({ id: "a", kind: "weekly", remainingPercent: 25 }))).toBe(true);
    expect(
      isWindowTight(makeWindow({ id: "b", kind: "weekly", remainingPercent: 26, pace: "on" })),
    ).toBe(false);
    expect(
      isWindowTight(makeWindow({ id: "c", kind: "weekly", remainingPercent: 70, pace: "ahead" })),
    ).toBe(true);
  });

  it("checks any display window when determining whether a pool is tight", () => {
    const healthyPool = {
      driver: "codex",
      accounts: [],
      windows: [makeWindow({ id: "weekly", kind: "weekly", remainingPercent: 80 })],
    } as unknown as LimitPool;
    const tightPool = {
      driver: "claudeAgent",
      accounts: [],
      windows: [
        makeWindow({ id: "weekly", kind: "weekly", remainingPercent: 80 }),
        makeWindow({ id: "five_hour", kind: "session", remainingPercent: 10 }),
      ],
    } as unknown as LimitPool;

    expect(isPoolTight(healthyPool)).toBe(false);
    expect(isPoolTight(tightPool)).toBe(true);
  });

  it("treats stale, unreachable, and <=25% metered HTTP windows as tight", () => {
    expect(isHttpWindowTight(makeHttpWindow({ id: "a", label: "A", usedPercent: 75 }))).toBe(true);
    expect(isHttpWindowTight(makeHttpWindow({ id: "b", label: "B", usedPercent: 74 }))).toBe(false);
    expect(
      isHttpWindowTight(makeHttpWindow({ id: "c", label: "C", status: "stale", usedPercent: 10 })),
    ).toBe(true);
    expect(
      isHttpWindowTight(
        makeHttpWindow({ id: "d", label: "D", status: "unreachable", hasPercent: false }),
      ),
    ).toBe(true);
    expect(
      isHttpWindowTight(
        makeHttpWindow({ id: "e", label: "E", hasPercent: false, valueText: "$24.80" }),
      ),
    ).toBe(false);
  });
});

describe("formatCompactDuration", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  it("drops trailing zero units", () => {
    expect(formatCompactDuration(0)).toBe("0m");
    expect(formatCompactDuration(15_000)).toBe("1m");
    expect(formatCompactDuration(45 * MIN)).toBe("45m");
    expect(formatCompactDuration(16 * HOUR)).toBe("16h");
    expect(formatCompactDuration(1 * HOUR + 20 * MIN)).toBe("1h 20m");
    expect(formatCompactDuration(3 * DAY)).toBe("3d");
    expect(formatCompactDuration(3 * DAY + 21 * HOUR)).toBe("3d 21h");
  });
});

describe("paceDeltaPercent and soonestResetMs", () => {
  it("computes pace delta cleanly", () => {
    expect(paceDeltaPercent(27, 60)).toBe(33);
    expect(paceDeltaPercent(72, 60)).toBe(-12);
    expect(paceDeltaPercent(50, null)).toBeNull();
  });

  it("picks the soonest future reset that restores capacity", () => {
    const now = 1_000_000;
    const window = makeWindow({
      id: "weekly",
      kind: "weekly",
      resets: [
        { at: now - 5_000, restoresPercent: 30, member: {} as never },
        { at: now + 90_000, restoresPercent: 30, member: {} as never },
        { at: now + 40_000, restoresPercent: 30, member: {} as never },
        { at: now + 10_000, restoresPercent: 0, member: {} as never },
      ],
    });
    expect(soonestResetMs(window, now)).toBe(now + 40_000);
  });

  it("names the account that resets first, unless they all reset together", () => {
    const now = Date.parse("2026-12-25T01:30:00.000Z");
    const row = (...times: (string | null)[]) => {
      const members = times.map((resetsAt, index) => ({
        account: { key: `a${index}` },
        window: { resetsAt },
      }));
      return makeWindow({ id: "weekly", kind: "weekly", members: members as never, resets: [] });
    };
    const gmail = "2026-12-25T20:13:12.000Z";
    const icloud = "2026-12-26T22:32:25.000Z";
    expect(firstToReset(row(icloud, gmail), now)?.account.key).toBe("a1");
    expect(firstToReset(row(gmail, null), now)?.account.key).toBe("a0");
    expect(firstToReset(row(gmail, "2026-12-25T20:13:40.000Z"), now)).toBeUndefined();
    expect(firstToReset(row(gmail), now)).toBeUndefined();
    expect(firstToReset(row(null, null), now)).toBeUndefined();
  });
});

describe("HTTP label parsing and partitioning", () => {
  it("splits qualifier parens and drops boilerplate labels", () => {
    expect(
      parseHttpQuotaLabel(makeHttpWindow({ id: "1", label: "OpenRouter (Prepaid account)" })),
    ).toEqual({
      primary: "OpenRouter",
      detail: "Prepaid account",
    });
    expect(parseHttpQuotaLabel(makeHttpWindow({ id: "2", label: "API: Foo (API key)" }))).toEqual({
      primary: "Foo",
      detail: null,
    });
  });

  it("partitions metered, wallet, attention, and unmeasured windows cleanly", () => {
    const result = partitionHttpWindows([
      makeHttpWindow({ id: "m", label: "GitHub", usedPercent: 10 }),
      makeHttpWindow({ id: "w", label: "fal.ai", hasPercent: false, valueText: "$24.80" }),
      makeHttpWindow({ id: "s", label: "OpenAI Admin", status: "stale" }),
      makeHttpWindow({ id: "u", label: "Unmeasured", status: "unknown", hasPercent: false }),
      makeHttpWindow({ id: "e", label: "Empty", hasPercent: false }),
    ]);

    expect(result.metered.map((w) => w.id)).toEqual(["m"]);
    expect(result.wallets.map((w) => w.id)).toEqual(["w"]);
    expect(result.attention.map((w) => w.id)).toEqual(["s"]);
    expect(result.unmeasured.map((w) => w.id)).toEqual(["u", "e"]);
  });

  it("suppresses duplicate HTTP subheadings", () => {
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "API & Credits", 2)).toBe(false);
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "Media", 2)).toBe(true);
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "Media", 1)).toBe(false);
  });

  it("keeps up to four accounts inline under the bar", () => {
    expect(accountColumnsFitInline(2)).toBe(true);
    expect(accountColumnsFitInline(4)).toBe(true);
    expect(accountColumnsFitInline(5)).toBe(false);
  });
});
