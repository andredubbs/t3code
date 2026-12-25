import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const badgeNow = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={badgeNow}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

// Andrew, 2026-12-25: "Need all of them to have their actual reset clocks".
it("gives every account in a row its own reset", async () => {
  const providers = [
    claude("claudeAgent", 88, "2026-01-03T00:00:00.000Z"),
    claude("claudeAgent_2", 0, "2026-01-07T00:00:00.000Z"),
  ];
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={badgeNow}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );
  const resets = [...screen.container.querySelectorAll("[data-limit-reset]")].map(
    ({ textContent }) => textContent,
  );
  expect(resets).toHaveLength(2);
  expect(resets[0]).toContain("in 2d");
  expect(resets[1]).toContain("in 6d");
});

const environmentId = EnvironmentId.make("primary");
const checkedAt = "2026-12-19T20:30:00.000Z";
const breakdownNow = Date.parse("2026-12-19T20:35:00.000Z");

function provider(
  driver: string,
  instanceId: string,
  displayName: string,
  windows: ServerProvider["usageLimits"] extends infer U
    ? U extends { windows: infer W }
      ? W
      : never
    : never,
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    checkedAt,
    displayName,
    instanceId: ProviderInstanceId.make(instanceId),
    models: [],
    slashCommands: [],
    skills: [],
    enabled: true,
    installed: true,
    version: null,
    auth: { status: "authenticated" },
    status: "ready",
    usageLimits: {
      checkedAt,
      windows,
    },
  };
}

it("renders compact per-model breakdown per pool, expand toggle, and no per-model data state", async () => {
  const source: UsageLimitSourceSnapshot = {
    id: UsageLimitSourceId.make("estate-limits"),
    kind: "http",
    label: "Estate limits",
    checkedAt,
    accounts: [],
    quotaAccounts: [
      {
        id: "estate-api",
        label: "API & Credits",
        windows: [
          {
            id: "kp-openrouter_benchmark_api_key",
            kind: "other",
            label: "OpenRouter (benchmark)",
            usedPercent: 10,
            status: "live",
            window: "API key",
            unit: "%",
            basis: "remaining",
            valueText: "90% left",
            hasPercent: true,
            lastRefreshedAt: checkedAt,
            sourceName: "key_probe",
          },
        ],
      },
    ],
    poolModelBreakdown: [
      {
        driver: "antigravity",
        window: "7d",
        sourceName: "tokscale_daily_ledger",
        lastRefreshedAt: "2026-12-19T20:00:00.000Z",
        totalTokens: 1000,
        totalCostUsd: 12.5,
        models: [
          {
            id: "gemini-4-neon",
            tokens: 500,
            costUsd: 6,
            messages: 10,
            sharePercent: 50,
            scope: "gemini",
          },
          {
            id: "gemini-4-helium",
            tokens: 200,
            costUsd: 3,
            messages: 5,
            sharePercent: 20,
            scope: "gemini",
          },
          {
            id: "gemini-4-hydrogen",
            tokens: 120,
            costUsd: 1.5,
            messages: 3,
            sharePercent: 12,
            scope: "gemini",
          },
          {
            id: "claude-opus-5-5",
            tokens: 100,
            costUsd: 1.2,
            messages: 2,
            sharePercent: 10,
            scope: "3p",
          },
          {
            id: "gpt-6.2-sol",
            tokens: 80,
            costUsd: 0.8,
            messages: 1,
            sharePercent: 8,
            scope: "3p",
          },
        ],
      },
      {
        driver: "cursor",
        window: "7d",
        sourceName: "tokscale_daily_ledger",
        totalTokens: 0,
        totalCostUsd: 0,
        models: [],
        note: "No activity in last 7 days (last seen 2026-10-13)",
      },
    ],
    inactiveAudit: {
      path: "/Users/example/.config/t3-limits-bridge/inactive-keys-audit.json",
      count: 47,
      generatedAt: checkedAt,
    },
  };

  const presentations = new Map([
    [
      environmentId,
      {
        entry: { target: { label: "Pro" } },
        serverConfig: {
          providers: [
            provider("antigravity", "antigravity-stunkcandy", "stunkcandy", [
              { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 40 },
            ]),
            provider("cursor", "cursor", "Cursor", [
              { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: 100 },
            ]),
          ],
          usageLimitSources: [source],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations as never}
        now={breakdownNow}
        usageTotals={[
          { provider: "antigravity", totalTokens: 5000, costUsd: 10 },
          { provider: "cursor", totalTokens: 0, costUsd: 0 },
        ]}
      />
    </RegistryContext.Provider>,
  );

  // Pools render before API sources.
  const poolsEl = screen.container.querySelector('[data-limits-section="pools"]')!;
  const apiEl = screen.container.querySelector('[data-limits-section="api-sources"]')!;
  expect(poolsEl.compareDocumentPosition(apiEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // Compact view shows top 4 models and expand toggle for the 5th.
  const agBreakdown = screen.container.querySelector('[data-pool-model-breakdown="antigravity"]')!;
  expect(agBreakdown.textContent).toContain("gemini-4-neon");
  expect(agBreakdown.textContent).toContain("claude-opus-5-5");
  expect(agBreakdown.textContent).not.toContain("gpt-6.2-sol");
  expect(agBreakdown.textContent).toContain("Refreshed 35m ago");
  expect(agBreakdown.textContent).not.toContain("\u00b7");

  await screen.getByRole("button", { name: /Show all 5 models/ }).click();
  expect(agBreakdown.textContent).toContain("gpt-6.2-sol");

  // Empty driver shows explicit no per-model data state with honest note.
  const cursorBreakdown = screen.container.querySelector('[data-pool-model-breakdown="cursor"]')!;
  expect(cursorBreakdown.textContent).toContain("No per-model data");
  expect(cursorBreakdown.textContent).toContain("2026-10-13");
});

it("renders calm controls without duplicate strips, orders weekly before session, filters tight items, flattens API cards, and collapses unmeasured APIs", async () => {
  const now = Date.parse("2026-12-23T12:00:00.000Z");
  const checkedAt = "2026-12-23T11:59:30.000Z";
  const source: UsageLimitSourceSnapshot = {
    id: UsageLimitSourceId.make("estate-api"),
    kind: "http",
    label: "Estate API & Credits",
    checkedAt,
    accounts: [],
    quotaAccounts: [
      {
        id: "credits",
        label: "API & Credits",
        windows: [
          {
            id: "or-tight",
            kind: "other",
            label: "OpenRouter (Prepaid)",
            usedPercent: 92,
            status: "live",
            hasPercent: true,
            valueText: "$14 left / $175 total",
          },
          {
            id: "gh-healthy",
            kind: "other",
            label: "GitHub API",
            usedPercent: 10,
            status: "live",
            hasPercent: true,
            valueText: "90% left",
          },
          {
            id: "fal-balance",
            kind: "other",
            label: "fal.ai",
            usedPercent: 0,
            status: "live",
            hasPercent: false,
            basis: "balance",
            valueText: "$12.50",
          },
        ],
      },
      {
        id: "estate-attention",
        label: "Attention",
        windows: [
          {
            id: "oa-stale",
            kind: "other",
            label: "OpenAI Admin",
            usedPercent: 44,
            status: "stale",
            hasPercent: true,
          },
          {
            id: "dg-unmeasured",
            kind: "other",
            label: "Deepgram",
            usedPercent: 0,
            status: "unknown",
            hasPercent: false,
            reason: "Pay-as-you-go API",
          },
        ],
      },
    ],
  };
  const presentations = new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex-a"),
              driver: ProviderDriverKind.make("codex"),
              displayName: "Account A",
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt,
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                account: { email: "alpha@example.com", plan: "Pro" },
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 10,
                    resetsAt: "2026-12-23T15:00:00.000Z",
                  },
                  {
                    id: "secondary",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 85,
                    resetsAt: "2026-12-26T12:00:00.000Z",
                  },
                ],
              },
            },
            {
              instanceId: ProviderInstanceId.make("claude-a"),
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: "Account B",
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt,
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                account: { email: "beta@example.com", plan: "Max" },
                windows: [
                  {
                    id: "seven_day",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 20,
                    resetsAt: "2026-12-28T12:00:00.000Z",
                  },
                ],
              },
            },
          ],
          usageLimitSources: [source],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled presentations={presentations as never} now={now} />
    </RegistryContext.Provider>,
  );

  // Duplicate top provider percentage strip and mixed-unit tight count are gone.
  expect(screen.container.querySelector("[data-limits-overview]")).toBeNull();
  const controls = screen.container.querySelector("[data-limits-controls]")!;
  expect(controls).not.toBeNull();
  expect(controls.textContent).not.toMatch(/Tight\s*\(/);
  expect(controls.textContent).not.toContain("attention");

  // Inside Codex card, Weekly row appears before 5-hour session row, with its own reset time and no ready count.
  const codexCard = screen.container.querySelector('[data-pool-card="codex"]')!;
  const windowLabels = [...codexCard.querySelectorAll("[data-limit-window]")].map((el) =>
    el.getAttribute("data-limit-window"),
  );
  expect(windowLabels).toEqual(["weekly", "session"]);
  expect(codexCard.textContent).toContain("in 3d");
  expect(codexCard.textContent).not.toContain("ready");

  // Duplicate "API & Credits" subheading under "Estate API & Credits" is suppressed.
  const apiSection = screen.container.querySelector('[data-limits-section="api-sources"]')!;
  expect(apiSection.textContent?.match(/API & Credits/g)?.length).toBe(1);

  // Stale row shows a single inline word without duplicate count banners.
  expect(apiSection.textContent).toContain("OpenAI Admin");
  expect(apiSection.textContent).toContain("stale");
  expect(apiSection.textContent).not.toContain("STALE (");

  // Balance-only item renders in compact wallet chip strip.
  expect(screen.container.textContent).toContain("fal.ai");
  expect(screen.container.textContent).toContain("$12.50");

  // Unmeasured APIs stay collapsed by default until toggled.
  expect(screen.container.textContent).not.toContain("Deepgram");
  await screen.getByRole("button", { name: /^Unmeasured \(1\)$/i }).click();
  expect(screen.container.textContent).toContain("Deepgram");

  // Tight filter hides healthy Claude pool and healthy GitHub API row, keeps Codex and OpenRouter.
  await screen.getByRole("button", { name: /^Tight$/i }).click();
  expect(screen.container.querySelector('[data-pool-card="codex"]')).not.toBeNull();
  expect(screen.container.querySelector('[data-pool-card="claudeAgent"]')).toBeNull();
  expect(screen.container.textContent).toContain("OpenRouter");
  expect(screen.container.textContent).not.toContain("GitHub API");
});
