import { ProviderDriverKind } from "@t3tools/contracts";
import type { LimitPool, LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  findSoonestRefill,
  httpQuotaSubtitle,
  isHttpWindowTight,
  orderPoolWindows,
  paceDeltaPercent,
  parseHttpQuotaLabel,
  poolAccountReadiness,
  poolHealthTone,
  shouldShowRowRefreshAge,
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

describe("findSoonestRefill and poolAccountReadiness", () => {
  it("picks the earliest future refill with positive restoration across pools", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const makePool = (driver: string, windows: LimitPoolWindow[]): LimitPool => ({
      driver: ProviderDriverKind.make(driver),
      accounts: [],
      windows,
    });
    const soonest = findSoonestRefill(
      [
        makePool("claudeAgent", [
          makeWindow({
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            resets: [
              { member: {} as never, at: now - 1000, restoresPercent: 50 },
              { member: {} as never, at: now + 7_200_000, restoresPercent: 33 },
            ],
          }),
        ]),
        makePool("codex", [
          makeWindow({
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            resets: [
              { member: {} as never, at: now + 3_600_000, restoresPercent: 0 },
              { member: {} as never, at: now + 5_400_000, restoresPercent: 25 },
            ],
          }),
        ]),
      ],
      now,
    );
    expect(soonest).toEqual({
      driver: ProviderDriverKind.make("codex"),
      windowLabel: "Weekly",
      restoresPercent: 25,
      at: now + 5_400_000,
    });
  });

  it("counts ready accounts with remaining capacity > 0", () => {
    const window = makeWindow({
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      members: [
        {
          account: {} as never,
          refillPercent: 0,
          window: { id: "w", kind: "weekly", label: "Weekly", usedPercent: 100 },
        },
        {
          account: {} as never,
          refillPercent: 0,
          window: { id: "w", kind: "weekly", label: "Weekly", usedPercent: 40 },
        },
        {
          account: {} as never,
          refillPercent: 0,
          window: { id: "w", kind: "weekly", label: "Weekly", usedPercent: 0 },
        },
      ],
    });
    expect(poolAccountReadiness(window)).toEqual({ ready: 2, total: 3 });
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
