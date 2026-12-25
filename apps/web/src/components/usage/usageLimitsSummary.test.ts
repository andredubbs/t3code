import type { LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  accountColumnsFitInline,
  firstToReset,
  formatCompactDuration,
  httpQuotaSubtitle,
  isHttpWindowTight,
  orderPoolWindows,
  paceDeltaPercent,
  parseHttpQuotaLabel,
  partitionHttpWindows,
  poolHealthTone,
  shouldShowHttpAccountLabel,
  shouldShowRowRefreshAge,
  soonestResetMs,
  type HttpQuotaWindow,
} from "./usageLimitsSummary";

function makeWindow(
  overrides: Partial<LimitPoolWindow> & {
    readonly id: string;
    readonly kind: LimitPoolWindow["kind"];
    readonly label: string;
  },
): LimitPoolWindow {
  return {
    members: [],
    columns: [],
    remainingPercent: 50,
    usedPercent: 50,
    pace: "on",
    paceRemainingPercent: 50,
    resets: [],
    ...overrides,
  };
}

function makeHttpWindow(
  overrides: Partial<HttpQuotaWindow> & { readonly id: string; readonly label: string },
): HttpQuotaWindow {
  return {
    kind: "other",
    usedPercent: 20,
    status: "live",
    hasPercent: true,
    ...overrides,
  };
}

describe("orderPoolWindows", () => {
  it("places overarching weekly first, then scoped weekly, then session and monthly", () => {
    const ordered = orderPoolWindows([
      makeWindow({ id: "five_hour", kind: "session", label: "5-hour" }),
      makeWindow({ id: "monthly_spend", kind: "monthly", label: "Monthly" }),
      makeWindow({ id: "seven_day_sonnet", kind: "weekly", label: "Sonnet" }),
      makeWindow({ id: "seven_day", kind: "weekly", label: "Weekly" }),
      makeWindow({ id: "seven_day_opus", kind: "weekly", label: "Opus" }),
    ]);
    expect(ordered.map((w) => w.id)).toEqual([
      "seven_day",
      "seven_day_sonnet",
      "seven_day_opus",
      "five_hour",
      "monthly_spend",
    ]);
  });
});

describe("poolHealthTone and paceDeltaPercent", () => {
  it("classifies exhausted, tight, ahead, and healthy pools", () => {
    expect(poolHealthTone(0, "ahead")).toBe("exhausted");
    expect(poolHealthTone(18, "under")).toBe("tight");
    expect(poolHealthTone(60, "ahead")).toBe("ahead");
    expect(poolHealthTone(60, "on")).toBe("healthy");
  });

  it("computes positive delta when ahead of pace and negative when under pace", () => {
    expect(paceDeltaPercent(30, 55)).toBe(25);
    expect(paceDeltaPercent(70, 50)).toBe(-20);
    expect(paceDeltaPercent(50, null)).toBeNull();
  });
});

describe("formatCompactDuration and soonestResetMs", () => {
  it("drops trailing zero units", () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    expect(formatCompactDuration(0)).toBe("0m");
    expect(formatCompactDuration(15_000)).toBe("1m");
    expect(formatCompactDuration(45 * MIN)).toBe("45m");
    expect(formatCompactDuration(16 * HOUR)).toBe("16h");
    expect(formatCompactDuration(1 * HOUR + 20 * MIN)).toBe("1h 20m");
    expect(formatCompactDuration(3 * DAY)).toBe("3d");
    expect(formatCompactDuration(3 * DAY + 21 * HOUR)).toBe("3d 21h");
  });

  it("picks the earliest future reset that restores capacity", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const window = makeWindow({
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      resets: [
        { member: {} as never, at: now - 1000, restoresPercent: 50 },
        { member: {} as never, at: now + 7_200_000, restoresPercent: 33 },
        { member: {} as never, at: now + 3_600_000, restoresPercent: 0 },
        { member: {} as never, at: now + 5_400_000, restoresPercent: 25 },
      ],
    });
    expect(soonestResetMs(window, now)).toBe(now + 5_400_000);
  });

  it("names the account that resets first, unless they all reset together", () => {
    const now = Date.parse("2026-12-25T01:30:00.000Z");
    const row = (...times: (string | null)[]) => {
      const members = times.map((resetsAt, index) => ({
        account: { key: `a${index}` },
        window: { resetsAt },
      }));
      return makeWindow({
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        members: members as never,
        resets: [],
      });
    };
    const gmail = "2026-12-25T20:13:12.000Z";
    const icloud = "2026-12-26T22:32:25.000Z";
    expect(firstToReset(row(icloud, gmail), now)?.account.key).toBe("a1");
    expect(firstToReset(row(gmail, null), now)?.account.key).toBe("a0");
    expect(firstToReset(row(gmail, "2026-12-25T20:13:40.000Z"), now)).toBeUndefined();
    expect(firstToReset(row(gmail), now)).toBeUndefined();
    expect(firstToReset(row(null, null), now)).toBeUndefined();
  });

  it("keeps up to four accounts aligned inline under the bar", () => {
    expect(accountColumnsFitInline(2)).toBe(true);
    expect(accountColumnsFitInline(4)).toBe(true);
    expect(accountColumnsFitInline(5)).toBe(false);
  });
});

describe("partitionHttpWindows and shouldShowHttpAccountLabel", () => {
  it("partitions metered, wallet, attention, and unmeasured windows cleanly", () => {
    const result = partitionHttpWindows([
      makeHttpWindow({ id: "m", label: "GitHub API", usedPercent: 10 }),
      makeHttpWindow({ id: "w", label: "fal.ai", hasPercent: false, valueText: "$12.50" }),
      makeHttpWindow({ id: "s", label: "OpenAI Admin", status: "stale" }),
      makeHttpWindow({ id: "u", label: "Deepgram", status: "unknown", hasPercent: false }),
      makeHttpWindow({ id: "e", label: "Other", hasPercent: false }),
    ]);
    expect(result.metered.map((w) => w.id)).toEqual(["m"]);
    expect(result.wallets.map((w) => w.id)).toEqual(["w"]);
    expect(result.attention.map((w) => w.id)).toEqual(["s"]);
    expect(result.unmeasured.map((w) => w.id)).toEqual(["u", "e"]);
  });

  it("suppresses redundant subheadings matching or contained in the source label", () => {
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "API & Credits", 2)).toBe(false);
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "Media", 2)).toBe(true);
    expect(shouldShowHttpAccountLabel("Estate API & Credits", "Media", 1)).toBe(false);
  });
});

describe("HTTP quota label cleaning and refresh-age suppression", () => {
  it("splits parenthetical qualifiers and drops boilerplate labels", () => {
    expect(
      parseHttpQuotaLabel(
        makeHttpWindow({
          id: "or-1",
          label: "OpenRouter (Prepaid account)",
          window: "Prepaid account",
          basis: "remaining",
        }),
      ),
    ).toEqual({ primary: "OpenRouter", detail: "Prepaid account" });

    expect(
      parseHttpQuotaLabel(
        makeHttpWindow({
          id: "or-2",
          label: "OpenRouter (API key limit)",
          window: "API key limit",
        }),
      ),
    ).toEqual({ primary: "OpenRouter", detail: null });
  });

  it("suppresses redundant basis words and duplicated window text in subtitles", () => {
    const w = makeHttpWindow({
      id: "or-1",
      label: "OpenRouter (Prepaid account)",
      window: "Prepaid account",
      basis: "remaining",
      unit: "USD",
      valueText: "$14.23 left / $175 total",
    });
    const parsed = parseHttpQuotaLabel(w);
    expect(httpQuotaSubtitle(w, parsed, true)).toBe("");

    const gh = makeHttpWindow({
      id: "gh-1",
      label: "GitHub API (GraphQL)",
      window: "1h",
      unit: "%",
      basis: "remaining",
      valueText: "90.4% left",
    });
    const parsedGh = parseHttpQuotaLabel(gh);
    expect(parsedGh).toEqual({ primary: "GitHub API", detail: "GraphQL, 1h" });
    expect(httpQuotaSubtitle(gh, parsedGh, true)).toBe("");
  });

  it("hides per-row refresh age for live rows near sourceCheckedAt and shows it for stale or divergent rows", () => {
    const checkedAt = "2026-12-23T12:00:00.000Z";
    expect(
      shouldShowRowRefreshAge(
        makeHttpWindow({
          id: "a",
          label: "A",
          status: "live",
          lastRefreshedAt: "2026-12-23T11:59:10.000Z",
        }),
        checkedAt,
      ),
    ).toBe(false);
    expect(
      shouldShowRowRefreshAge(
        makeHttpWindow({
          id: "b",
          label: "B",
          status: "live",
          lastRefreshedAt: "2026-12-23T11:45:00.000Z",
        }),
        checkedAt,
      ),
    ).toBe(true);
    expect(
      shouldShowRowRefreshAge(
        makeHttpWindow({ id: "c", label: "C", status: "stale", lastRefreshedAt: checkedAt }),
        checkedAt,
      ),
    ).toBe(true);
  });

  it("flags unreachable, stale, and low-remaining metered windows as tight", () => {
    expect(isHttpWindowTight(makeHttpWindow({ id: "1", label: "A", usedPercent: 80 }))).toBe(true);
    expect(isHttpWindowTight(makeHttpWindow({ id: "2", label: "B", usedPercent: 40 }))).toBe(false);
    expect(
      isHttpWindowTight(makeHttpWindow({ id: "3", label: "C", status: "stale", usedPercent: 10 })),
    ).toBe(true);
    expect(
      isHttpWindowTight(makeHttpWindow({ id: "4", label: "D", hasPercent: false, usedPercent: 0 })),
    ).toBe(false);
  });
});
