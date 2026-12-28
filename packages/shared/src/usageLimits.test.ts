import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { FailedRoute } from "./fallbackRoutes.ts";
import {
  type LimitAccount,
  collectProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  elapsedShare,
  exhaustedUsageWindow,
  windowLimitsModel,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  resolveDeepSeekRoute,
  unshownFailedHubAccounts,
  intervalCapacity,
  resolveUsageLimitFallbackSelection,
  spendFirstSelection,
  resolveUsageLimitFallbackSelectionWithTrace,
  fallbackCostClass,
  isPrimaryModelSelectionRecovered,
  type BridgePoolBucketStatus,
  liveSeatForModel,
  isSeatDown,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it("keeps a pinned model and account when another route could take its work", () => {
    const current = { ...selection, pinned: true };
    expect(
      resolveNewThreadModelSelection({ ...defaults, defaultSelection: current }).selection,
    ).toEqual(current);
    expect(resolveUsageLimitFallbackSelection({ ...defaults, current })).toBeNull();
  });

  it("resolves the host's DeepSeek account and skips a disabled or exhausted seat", () => {
    const free = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "opencode/deepseek-v4.1-flash-free",
    };
    const cline = {
      instanceId: ProviderInstanceId.make("omp"),
      model: "cline-pass/deepseek-v4.1-flash-1214",
    };
    const catalog = (route: ModelSelection, driver: string) =>
      provider({
        instanceId: route.instanceId,
        driver: ProviderDriverKind.make(driver),
        models: [
          { slug: route.model, name: "DeepSeek Flash", isCustom: false, capabilities: null },
        ],
      });
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: cline,
      fallbackModelSelections: [free],
      providerInstances: {
        omp: { driver: ProviderDriverKind.make("acpRegistry"), enabled: true, config: {} },
        opencode: { driver: ProviderDriverKind.make("opencode"), enabled: true, config: {} },
      },
    };
    const pro = catalog(cline, "acpRegistry");
    const air = catalog(free, "opencode");
    expect(resolveDeepSeekRoute([pro, air], settings, null, now)?.selection).toEqual({
      ...cline,
      pinned: true,
    });
    expect(resolveDeepSeekRoute([air], settings, null, now)?.selection).toEqual({
      ...free,
      pinned: true,
    });
    expect(
      resolveDeepSeekRoute([{ ...pro, usageLimits: limited.usageLimits }, air], settings, null, now)
        ?.selection,
    ).toEqual({ ...free, pinned: true });
    expect(resolveDeepSeekRoute([{ ...pro, enabled: false }], settings, null, now)).toBeNull();
  });

  it.each(["gpt-6.3-astra", "openai-codex/gpt-6.3-astra", "gpt-astra-latest"])(
    "keeps %s on its model while an account can serve it, then on a comparable one",
    (model) => {
      const current = { ...selection, model, options: [{ id: "reasoningEffort", value: "xhigh" }] };
      const ember = { instanceId: ProviderInstanceId.make("muse-api"), model: "muse-ember-1.1" };
      const muse = provider({
        instanceId: ember.instanceId,
        driver: ProviderDriverKind.make("muse"),
      });
      const openCode = provider({
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        models: [
          {
            slug: "opencode/muse-ember-1.1-free",
            name: "Ember",
            isCustom: false,
            capabilities: null,
          },
        ],
      });
      const sibling = provider({ instanceId: ProviderInstanceId.make("codex-cornell") });
      const input = {
        now,
        current,
        providers: [limited, muse, openCode],
        fallbackSelection: ember,
        defaultSelection: current,
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          [...input.providers, sibling].map(({ instanceId, driver }) => [
            instanceId,
            { driver, enabled: true, config: {} },
          ]),
        ),
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          ember,
          { instanceId: openCode.instanceId, model: openCode.models[0]!.slug },
        ],
      };
      // The configured Ember route must actually be eligible for other work.
      expect(
        resolveUsageLimitFallbackSelection({ ...input, settings, current: selection })?.selection,
      ).toEqual(ember);
      expect(resolveNewThreadModelSelection(input)).toEqual({ selection: current, fallback: null });
      expect(resolveNewThreadModelSelection({ ...input, settings }).selection).toEqual(current);
      expect(resolveUsageLimitFallbackSelection({ ...input, settings })).toBeNull();
      expect(
        resolveUsageLimitFallbackSelection({ ...input, settings, preferFreeOpenCode: true }),
      ).toBeNull();

      const seat = (id: string, slug: string) => ({
        account: provider({
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make(id),
          models: [{ slug, name: slug, isCustom: false, capabilities: null }],
        }),
        bucket: { id, seat: id, providerInstanceId: id, models: [slug], funding: "F2" },
      });
      const ownEmber = seat("muse", "muse-ember-1.1");
      const claude = seat("claudeAgent", "claude-opus-5-6");
      const helium = seat("antigravity", "gemini-helium");
      const resolveWith = (from: ModelSelection, ...seats: (typeof helium)[]) =>
        resolveUsageLimitFallbackSelectionWithTrace({
          ...input,
          current: from,
          settings: {
            ...settings,
            providerInstances: {
              ...settings.providerInstances,
              ...Object.fromEntries(
                seats.map(({ account }) => [
                  account.instanceId,
                  { driver: account.driver, enabled: true, config: {} },
                ]),
              ),
            },
          },
          providers: [...input.providers, ...seats.map(({ account }) => account)],
          bridgeBuckets: seats.map(({ bucket }) => bucket),
        });
      // Ember is a lower level of model, and Claude is only for threads marked for Claude.
      const refused = resolveWith(current, ownEmber, claude);
      expect(refused.resolution).toBeNull();
      expect(refused.trace.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instanceId: "muse", reason: "below_tier" }),
          expect.objectContaining({ instanceId: "claudeAgent", reason: "pricier_tier" }),
        ]),
      );
      expect(resolveWith(current, ownEmber, claude, helium).resolution?.selection).toMatchObject({
        instanceId: "antigravity",
        model: "gemini-helium",
      });

      const healthy = { ...input, settings, providers: [...input.providers, sibling] };
      expect(resolveUsageLimitFallbackSelection(healthy)?.selection).toEqual({
        ...current,
        instanceId: sibling.instanceId,
      });
      expect(
        resolveNewThreadModelSelection({ ...healthy, explicitSelection: ember }).selection,
      ).toEqual(ember);
    },
  );
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { status: "error" as const, auth: { status: "unknown" as const } },
    { auth: { status: "unauthenticated" as const } },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  it("avoids a broken default even without quota data and preserves explicit selections", () => {
    const broken = provider({ status: "error", auth: { status: "unknown" } });
    const input = { ...defaults, providers: [broken, available] };
    expect(resolveNewThreadModelSelection(input).selection).toEqual(fallback);
    expect(
      resolveNewThreadModelSelection({ ...input, explicitSelection: selection }).selection,
    ).toEqual(selection);
    expect(
      resolveNewThreadModelSelection({
        ...input,
        providers: [provider({ status: "warning" }), available],
      }).selection,
    ).toEqual(selection);
  });
  const monthlySpend = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: 100,
  } as const;
  const spentSession = { ...window, usedPercent: 100 };
  it.each([
    [
      "with room in its plan windows",
      [
        { ...window, usedPercent: 18 },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 4 },
        monthlySpend,
      ],
      undefined,
      null,
    ],
    [
      "with an exhausted session",
      [monthlySpend, spentSession],
      spentSession,
      spentSession.resetsAt,
    ],
    ["with only a monthly spend cap", [monthlySpend], monthlySpend, null],
  ] as const)("resolves a Claude default %s", (_name, windows, expectedWindow, resetsAt) => {
    const claude = { ...available, usageLimits: { checkedAt: available.checkedAt, windows } };
    const result = resolveNewThreadModelSelection({
      defaultSelection: fallback,
      fallbackSelection: selection,
      providers: [claude, provider({})],
      now,
    });
    expect(result).toEqual(
      expectedWindow
        ? { selection, fallback: { provider: claude, resetsAt } }
        : { selection: fallback, fallback: null },
    );
    expect(exhaustedUsageWindow(claude, now)).toEqual(expectedWindow);
  });
  it("keeps a full allowance usable when it can go over", () => {
    const windows = [{ ...window, usedPercent: 100, overageAllowed: true }];
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows } }),
        now,
      ),
    ).toBeUndefined();
  });
  it.each([undefined])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/beam-contributor", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/iceman-contributor-free", false, undefined, undefined],
    [
      "opencode",
      ["go_weekly"],
      "opencode-go/beam-contributor",
      true,
      ["opencode-go/beam-contributor"],
      undefined,
    ],
    ["opencode", ["budget_all"], "opencode-go/beam-contributor", true, undefined, ["opencode-go"]],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("pace", () => {
  it("shows consumed quota and elapsed pace when used display is selected", () => {
    expect(usageLimitDisplayPercent(80, false)).toBe(80);
    expect(usageLimitDisplayPercent(80, true)).toBe(20);
    expect(usageLimitDisplayPercent(40, true)).toBe(60);
    expect(usageLimitDisplayPercent(100, true)).toBe(0);
    expect(usageLimitDisplayPercent(0, true)).toBe(100);
  });
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                displayName: "Work",
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      displayName: "Work",
      namedBy: { environmentId: "env-b", instanceId: "claude" },
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it.each([
    [
      "an anonymous remote quota source once",
      "http://100.64.0.1:8320/quota",
      "a",
      "a",
      ["Gateway"],
    ],
    [
      "a loopback quota source with the same accounts once",
      "http://localhost:8320/quota",
      "a",
      "a",
      ["Gateway"],
    ],
    [
      "a loopback quota source with distinct accounts per environment",
      "http://localhost:8320/quota",
      "laptop-a",
      "desktop-b",
      ["Laptop · Gateway", "Desktop · Gateway"],
    ],
  ] as const)("shows %s", (_, endpoint, firstAccountId, secondAccountId, labels) => {
    const quota = (at: string, accountId: string) => ({
      ...source,
      kind: "http" as const,
      label: "Gateway",
      endpoint,
      checkedAt: at,
      accounts: [],
      quotaAccounts: [{ id: accountId, label: at, windows: [window] }],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: { providers: [], usageLimitSources: [quota(checkedAt, firstAccountId)] },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [quota("2026-09-03T11:30:00.000Z", secondAccountId)],
          },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
    expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
  });

  it("merges identical loopback HTTP quota sources without dropping richer metadata or healthy data", () => {
    const breakdown = [
      {
        driver: "codex",
        window: "30d",
        sourceName: "estate-limits",
        totalTokens: 1000,
        totalCostUsd: 0.5,
        models: [{ id: "gpt-5.4", tokens: 1000, costUsd: 0.5, messages: 12, sharePercent: 100 }],
      },
    ];
    const proSource = {
      ...source,
      id: UsageLimitSourceId.make("estate-limits"),
      kind: "http" as const,
      label: "Estate limits",
      endpoint: "http://127.0.0.1:8790/quota",
      checkedAt: "2026-12-20T13:00:00.000Z",
      accounts: [],
      quotaAccounts: [
        { id: "estate-api", label: "API", windows: [window] },
        { id: "estate-tools", label: "Tools", windows: [window] },
      ],
      poolModelBreakdown: breakdown,
    };
    const airFresher = {
      ...source,
      id: UsageLimitSourceId.make("estate-limits"),
      kind: "http" as const,
      label: "Estate limits",
      endpoint: "http://127.0.0.1:8790/quota",
      checkedAt: "2026-12-20T13:05:00.000Z",
      accounts: [],
      quotaAccounts: [{ id: "estate-api", label: "API fresh", windows: [window] }],
    };
    const merged = collectHttpQuotaSources(
      new Map([
        [
          EnvironmentId.make("env-pro"),
          {
            entry: { target: { label: "MacBook Pro" } },
            serverConfig: { providers: [], usageLimitSources: [proSource] },
          },
        ],
        [
          EnvironmentId.make("env-air"),
          {
            entry: { target: { label: "MacBook Air" } },
            serverConfig: { providers: [], usageLimitSources: [airFresher] },
          },
        ],
      ]),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.label).toBe("Estate limits");
    expect(merged[0]?.quotaAccounts?.map((a) => `${a.id}:${a.label}`)).toEqual([
      "estate-api:API fresh",
      "estate-tools:Tools",
    ]);
    expect(merged[0]?.poolModelBreakdown).toEqual(breakdown);

    const withErroredPeer = collectHttpQuotaSources(
      new Map([
        [
          EnvironmentId.make("env-pro"),
          {
            entry: { target: { label: "MacBook Pro" } },
            serverConfig: { providers: [], usageLimitSources: [proSource] },
          },
        ],
        [
          EnvironmentId.make("env-air"),
          {
            entry: { target: { label: "MacBook Air" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  ...proSource,
                  checkedAt: "2026-12-20T13:10:00.000Z",
                  quotaAccounts: [],
                  error: "Connection refused",
                },
              ],
            },
          },
        ],
      ]),
    );
    expect(withErroredPeer).toHaveLength(1);
    expect(withErroredPeer[0]?.label).toBe("Estate limits");
    expect(withErroredPeer[0]?.error).toBeUndefined();
    expect(withErroredPeer[0]?.quotaAccounts).toHaveLength(2);
  });

  it("handles partial window overlap, distinct grant expiries, anti-staleness, and metadata preservation across Pro and Air", () => {
    const proAudit = {
      path: "/Users/test/.config/t3-limits-bridge/inactive-keys-audit.json",
      count: 12,
      generatedAt: "2026-12-20T15:00:00.000Z",
    };
    const proSource = {
      ...source,
      id: UsageLimitSourceId.make("estate-limits"),
      kind: "http" as const,
      label: "Estate limits",
      endpoint: "http://127.0.0.1:8790/quota",
      checkedAt: "2026-12-20T15:00:00.000Z",
      accounts: [],
      inactiveAudit: proAudit,
      quotaAccounts: [
        {
          id: "estate-api",
          label: "API & Credits",
          windows: [
            {
              ...window,
              id: "github-core",
              label: "GitHub API",
              usedPercent: 2,
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:00:00.000Z",
            },
            {
              ...window,
              id: "openai-promo-grant",
              label: "OpenAI Nov Grant",
              usedPercent: 0,
              unit: "USD",
              resetsAt: "2026-12-29T23:59:59.000Z",
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:00:00.000Z",
            },
            {
              ...window,
              id: "openai-promo-grant",
              label: "OpenAI Dec Grant",
              usedPercent: 0,
              unit: "USD",
              resetsAt: "2027-01-14T23:59:59.000Z",
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:00:00.000Z",
            },
            {
              ...window,
              id: "codex-icloud",
              label: "Codex iCloud",
              usedPercent: 38,
              status: "stale" as const,
              lastRefreshedAt: "2026-12-20T11:51:04.000Z",
            },
          ],
        },
        {
          id: "estate-tools",
          label: "Tools",
          windows: [
            {
              ...window,
              id: "devin-weekly",
              label: "Devin",
              usedPercent: 10,
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:00:00.000Z",
            },
          ],
        },
      ],
    };
    const airSource = {
      ...source,
      id: UsageLimitSourceId.make("estate-limits"),
      kind: "http" as const,
      label: "Estate limits",
      endpoint: "http://127.0.0.1:8790/quota",
      checkedAt: "2026-12-20T15:06:00.000Z",
      accounts: [],
      quotaAccounts: [
        {
          id: "estate-api",
          label: "API & Credits",
          windows: [
            {
              // Stale timeout on Air with newer checkedAt must NOT overwrite Pro live reading
              ...window,
              id: "github-core",
              label: "GitHub API",
              usedPercent: 0,
              status: "stale" as const,
              lastRefreshedAt: "2026-12-20T12:00:00.000Z",
            },
            {
              // Fresh live Codex iCloud on Air upgrades Pro stale reading
              ...window,
              id: "codex-icloud",
              label: "Codex iCloud",
              usedPercent: 38,
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:05:45.000Z",
            },
            {
              // Air-only discovered account joins cleanly
              ...window,
              id: "air-discovered-pool",
              label: "Air Pool",
              usedPercent: 15,
              status: "live" as const,
              lastRefreshedAt: "2026-12-20T15:05:45.000Z",
            },
          ],
        },
      ],
    };

    const merged = collectHttpQuotaSources(
      new Map([
        [
          EnvironmentId.make("env-pro"),
          {
            entry: { target: { label: "MacBook Pro" } },
            serverConfig: { providers: [], usageLimitSources: [proSource] },
          },
        ],
        [
          EnvironmentId.make("env-air"),
          {
            entry: { target: { label: "MacBook Air" } },
            serverConfig: { providers: [], usageLimitSources: [airSource] },
          },
        ],
      ]),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.label).toBe("Estate limits");
    expect(merged[0]?.inactiveAudit).toEqual(proAudit);
    const api = merged[0]?.quotaAccounts?.find((a) => a.id === "estate-api");
    expect(api?.windows).toHaveLength(5);
    expect(api?.windows.find((w) => w.id === "github-core")?.status).toBe("live");
    expect(api?.windows.find((w) => w.id === "github-core")?.usedPercent).toBe(2);
    expect(api?.windows.find((w) => w.id === "codex-icloud")?.status).toBe("live");
    expect(api?.windows.find((w) => w.id === "codex-icloud")?.lastRefreshedAt).toBe(
      "2026-12-20T15:05:45.000Z",
    );
    expect(api?.windows.filter((w) => w.id === "openai-promo-grant")).toHaveLength(2);
    expect(merged[0]?.quotaAccounts?.find((a) => a.id === "estate-tools")?.windows).toHaveLength(1);
  });

  it("keeps unreachable HTTP quota sources visible when they return no accounts", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("estate-limits"),
                kind: "http" as const,
                label: "Estate limits",
                checkedAt: "2026-12-18T20:00:00.000Z",
                accounts: [],
                error: "HTTP 503 from the HTTP quota source.",
              },
            ],
          },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.error).toBe("HTTP 503 from the HTTP quota source.");
  });

  it("names a failed account of a hub shared by two environments once", () => {
    const hub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    const failed = unshownFailedHubAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
          },
        ],
      ]),
    );
    expect([...failed.values()]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("keeps Codex monthly subscription usage separate from individual credit caps", () => {
    const monthly = {
      id: "primary",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 20,
      windowDurationMins: 30 * 24 * 60,
    } as const;
    const individual = {
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: 100,
    } as const;
    const account = (id: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
      key: id,
      driver: ProviderDriverKind.make("codex"),
      displayName: id,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: { checkedAt, windows },
    });

    for (const accounts of [
      [account("a", [monthly]), account("b", [individual])],
      [account("a", [individual]), account("b", [monthly])],
      [account("a", [monthly, individual]), account("b", [individual])],
      [account("a", [individual, monthly]), account("b", [monthly])],
    ]) {
      const [pool] = collectLimitPools(accounts, now);
      const rows = new Map(pool?.windows.map((row) => [row.id, row]));
      expect(rows.size).toBe(2);
      const subscription = rows.get("monthly");
      const credits = rows.get("monthly:individual");
      expect(subscription).toMatchObject({ label: "Monthly", remainingPercent: 80 });
      expect(credits).toMatchObject({ label: "Monthly credit limit", remainingPercent: 0 });
      expect(subscription?.members.every((member) => member.window.id === "primary")).toBe(true);
      expect(credits?.members.every((member) => member.window.id === "individual")).toBe(true);
    }
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
    const firstId = unnamed ? "alpha" : "zeta";
    const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
    const secondId = "beta";
    const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
    const antigravity = ProviderDriverKind.make("antigravity");
    const interleaved = [
      {
        id: `${firstId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Weekly",
        usedPercent: 55,
        windowDurationMins: 10_080,
      },
      {
        id: `${secondId}-5h`,
        kind: "session" as const,
        label: `${secondLabel} · 5-hour`,
        usedPercent: 10,
        windowDurationMins: 300,
      },
      {
        id: `${firstId}-5h`,
        kind: "session" as const,
        label: `${firstLabel} · 5-hour`,
        usedPercent: 80,
        windowDurationMins: 300,
      },
      {
        id: `${secondId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Claude and GPT weekly",
        usedPercent: 25,
        windowDurationMins: 10_080,
      },
    ];
    const [pool] = collectLimitPools(
      [
        {
          key: "antigravity:a@example.com",
          driver: antigravity,
          displayName: "Antigravity",
          email: "a@example.com",
          plan: undefined,
          accentColor: undefined,
          environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
          sourceLabel: null,
          redeem: null,
          limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
        },
      ],
      now,
    );
    expect(pool?.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);

    const agyInstance = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
    });
    const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
    expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
});

describe("automatic usage-limit fallback selection", () => {
  const agGmail = provider({
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Gmail",
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, id: "gemini-weekly", usedPercent: 100 }],
    },
  });
  const agIcloud = provider({
    instanceId: ProviderInstanceId.make("antigravity-icloud"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "iCloud",
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, id: "gemini-weekly", usedPercent: 71 }],
    },
  });
  const agStunkcandy = provider({
    instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "stunkcandy",
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, id: "gemini-weekly", usedPercent: 44 }],
    },
  });
  const codexCornell = provider({
    instanceId: ProviderInstanceId.make("codex-cornell"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex — cornell",
    models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, id: "primary", usedPercent: 100 }],
    },
  });
  const codexGmail = provider({
    instanceId: ProviderInstanceId.make("codex-gmail"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex — gmail",
    models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, id: "primary", usedPercent: 30 }],
    },
  });
  const opencodePaid = provider({
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    models: [
      {
        slug: "openrouter/anthropic/claude-opus-5.5",
        name: "OpenRouter Opus",
        isCustom: false,
        capabilities: null,
      },
    ],
  });

  const providers = [agGmail, agIcloud, agStunkcandy, codexCornell, codexGmail, opencodePaid];
  const enabledProviderInstances = {
    [agGmail.instanceId]: { driver: agGmail.driver, enabled: true, config: {} },
    [agIcloud.instanceId]: { driver: agIcloud.driver, enabled: true, config: {} },
    [agStunkcandy.instanceId]: { driver: agStunkcandy.driver, enabled: true, config: {} },
    [codexCornell.instanceId]: { driver: codexCornell.driver, enabled: true, config: {} },
    [codexGmail.instanceId]: { driver: codexGmail.driver, enabled: true, config: {} },
    [opencodePaid.instanceId]: { driver: opencodePaid.driver, enabled: true, config: {} },
  };

  it("routes an exhausted interval through Cornell, then Hydrogen (workhorse, never up to frontier), then waits for reset", () => {
    const resetAt = new Date(now + 3600000).toISOString();
    const input = {
      current: { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
      providers: [codexGmail, { ...codexCornell, usageLimits: codexGmail.usageLimits }, agIcloud],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
          { instanceId: agIcloud.instanceId, model: "gemini-4-hydrogen" },
        ],
      },
      bridgeBuckets: [codexGmail, codexCornell, agIcloud].map((entry, i) => ({
        id: entry.instanceId,
        seat: entry.instanceId,
        remainingPercent: i === 0 ? 0 : 72,
        resetAt,
      })),
      now,
    };
    expect(intervalCapacity(input)?.selection?.instanceId).toBe(codexCornell.instanceId);
    input.bridgeBuckets[1]!.remainingPercent = 0;
    expect(intervalCapacity(input)?.selection?.instanceId).toBe(agIcloud.instanceId);
    input.bridgeBuckets[2]!.remainingPercent = 0;
    expect(intervalCapacity(input)).toEqual({ resumeAt: resetAt });
    input.bridgeBuckets[0]!.remainingPercent = 100;
    expect(intervalCapacity(input)).toBeNull();
  });

  describe("the leftover that disappears first is spent first", () => {
    const order = (...entries: ReadonlyArray<readonly [string, string, number]>) => [
      {
        id: "any",
        seat: "any",
        spendFirst: entries.map(([pool, providerInstanceId, rank]) => ({
          pool,
          providerInstanceId,
          rank,
        })),
      },
    ];
    const icloudFirst = order(
      ["gemini", agIcloud.instanceId, 0],
      ["gemini", agStunkcandy.instanceId, 1],
      ["3p", agStunkcandy.instanceId, 0],
    );
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: enabledProviderInstances,
      autoFallbackLimitedThreads: true,
    };
    const start = (
      instanceId: ServerProvider["instanceId"],
      bridgeBuckets: ReturnType<typeof order>,
      overrides: { readonly model?: string; readonly off?: ServerProvider["instanceId"] } = {},
    ) =>
      spendFirstSelection({
        selection: {
          instanceId,
          model: overrides.model ?? "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
          pinned: true,
        },
        providers,
        settings:
          overrides.off === undefined
            ? settings
            : {
                ...settings,
                providerInstances: {
                  ...enabledProviderInstances,
                  [overrides.off]: {
                    ...enabledProviderInstances[overrides.off]!,
                    autoFallback: false,
                  },
                },
              },
        now,
        bridgeBuckets,
      });

    it("starts a thread on it, with the same model, options and pick", () => {
      expect(start(agStunkcandy.instanceId, icloudFirst)).toEqual({
        instanceId: agIcloud.instanceId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
        pinned: true,
      });
      expect(start(agIcloud.instanceId, icloudFirst).instanceId).toBe(agIcloud.instanceId);
    });

    it("leaves the account alone on a tie, without an order, or when it is itself left out of it", () => {
      const tie = order(["gemini", agIcloud.instanceId, 0], ["gemini", agStunkcandy.instanceId, 0]);
      const held = order(["gemini", agIcloud.instanceId, 0]);
      for (const buckets of [tie, held, order()]) {
        expect(start(agStunkcandy.instanceId, buckets).instanceId).toBe(agStunkcandy.instanceId);
      }
    });

    it("never starts on an account that is switched off for automatic use", () => {
      expect(
        start(agStunkcandy.instanceId, icloudFirst, { off: agIcloud.instanceId }).instanceId,
      ).toBe(agStunkcandy.instanceId);
    });

    it("decides which account a spent thread moves to, ahead of how full each one is", () => {
      const resolved = resolveUsageLimitFallbackSelection({
        current: { instanceId: agGmail.instanceId, model: "gemini-4-neon", pinned: true },
        providers,
        settings,
        now,
        bridgeBuckets: icloudFirst,
      });
      expect(resolved?.selection).toMatchObject({
        instanceId: agIcloud.instanceId,
        model: "gemini-4-neon",
      });
    });
  });

  it("prefers healthy sibling seats (same driver & model) ordered by highest headroom and preserves options when no ordered chain is set", () => {
    const current = {
      instanceId: agGmail.instanceId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    };
    const resolved = resolveUsageLimitFallbackSelection({
      current,
      providers,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
      },
      fallbackSelection: { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
      now,
    });
    expect(resolved?.tier).toBe("sibling");
    expect(resolved?.selection).toEqual({
      instanceId: agStunkcandy.instanceId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });
  });

  it("prefers healthy same-driver sibling seats before walking fallbackModelSelections (and never downgrades to free OpenCode while a sibling seat is healthy)", () => {
    const opencodeProvider: ServerProvider = {
      ...codexGmail,
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      models: [
        {
          slug: "opencode-go/iceman-contributor-free",
          name: "Iceman Contributor Free",
        } as ServerProvider["models"][number],
        { slug: "opencode/iceman-free", name: "Iceman Free" } as ServerProvider["models"][number],
      ],
    };
    const resolved = resolveUsageLimitFallbackSelection({
      current: { instanceId: agStunkcandy.instanceId, model: "gemini-4-neon" },
      providers: [...providers, opencodeProvider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...enabledProviderInstances,
          [opencodeProvider.instanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            enabled: true,
          },
        },
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: agStunkcandy.instanceId, model: "gemini-4-neon" },
          { instanceId: opencodeProvider.instanceId, model: "opencode-go/iceman-contributor-free" },
          { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
        ],
      },
      now,
    });
    expect(resolved?.tier).toBe("sibling");
    expect(resolved?.selection).toEqual({
      instanceId: agIcloud.instanceId,
      model: "gemini-4-neon",
    });
  });

  it("puts configured subscription fallbacks and singular fallbackModelSelection ahead of auto-injected free OpenCode backstops, and records per-candidate trace", () => {
    const opencodeProvider: ServerProvider = {
      ...codexGmail,
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      models: [
        {
          slug: "opencode-go/iceman-contributor-free",
          name: "Iceman Contributor Free",
        } as ServerProvider["models"][number],
      ],
    };
    const allSiblingsExhausted: BridgePoolBucketStatus[] = [
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G7", summary: "cooldown" }],
      },
      {
        id: "antigravity-icloud:gemini",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "codex-cornell",
        seat: "codex-cornell",
        providerInstanceId: "codex-cornell",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G7", summary: "cooldown" }],
      },
      {
        id: "codex-gmail",
        seat: "codex-gmail",
        providerInstanceId: "codex-gmail",
        funding: "F2",
        remainingPercent: 80,
        blockers: [],
      },
      {
        id: "opencode-go:iceman",
        seat: "opencode",
        providerInstanceId: "opencode",
        funding: "F0",
        remainingPercent: 100,
        models: ["opencode-go/iceman-contributor-free"],
        blockers: [],
      },
    ];
    const { resolution, trace } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: agStunkcandy.instanceId, model: "gemini-4-neon" },
      providers: [...providers, opencodeProvider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...enabledProviderInstances,
          [opencodeProvider.instanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            enabled: true,
          },
        },
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
          { instanceId: opencodeProvider.instanceId, model: "opencode-go/iceman-contributor-free" },
        ],
        fallbackModelSelection: { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
      },
      bridgeBuckets: allSiblingsExhausted,
      now,
    });
    expect(resolution?.tier).toBe("configured");
    expect(resolution?.selection).toEqual({
      instanceId: codexGmail.instanceId,
      model: "gpt-6.2-sol",
    });
    expect(trace.selectedTier).toBe("configured");
    expect(
      trace.skipped.some(
        (s) =>
          s.instanceId === agIcloud.instanceId &&
          s.tier === "sibling" &&
          (s.reason === "quota_exhausted" || s.reason.startsWith("bridge_blocked")),
      ),
    ).toBe(true);
    expect(
      trace.skipped.some(
        (s) =>
          s.instanceId === codexCornell.instanceId &&
          s.tier === "configured" &&
          (s.reason === "quota_exhausted" || s.reason.startsWith("bridge_blocked")),
      ),
    ).toBe(true);
  });

  it("allows Antigravity same-seat switch from exhausted 3P pool to healthy Gemini pool once, without looping", () => {
    const agStunkcandy3pExhausted = provider({
      instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          { ...window, id: "3p-5h", usedPercent: 100 },
          { ...window, id: "gemini-5h", usedPercent: 10 },
          { ...window, id: "gemini-weekly", usedPercent: 72 },
        ],
      },
    });
    const opencodeIceman = provider({
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      models: [
        {
          slug: "opencode-go/iceman-contributor-free",
          name: "Iceman",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity-stunkcandy:3p",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 0,
        models: ["claude-opus-5-5"],
        blockers: [{ gate: "G7", summary: "cooldown" }],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 28,
        models: ["gemini-4-neon"],
        blockers: [],
      },
      {
        id: "trial:opencode-go:iceman-contributor-free",
        seat: "opencode-go",
        providerInstanceId: "opencode",
        funding: "F0",
        chargeType: "free",
        status: "available",
        remainingPercent: 100,
        models: ["opencode-go/iceman-contributor-free"],
        privacy: ["estate"],
        surfaces: ["t3"],
        blockers: [],
      },
    ];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [agStunkcandy3pExhausted.instanceId]: {
          driver: agStunkcandy3pExhausted.driver,
          enabled: true,
          config: {},
        },
        [opencodeIceman.instanceId]: {
          driver: opencodeIceman.driver,
          enabled: true,
          config: {},
        },
      },
      autoFallbackLimitedThreads: true,
      fallbackModelSelections: [
        { instanceId: agStunkcandy3pExhausted.instanceId, model: "gemini-4-neon" },
        {
          instanceId: opencodeIceman.instanceId,
          model: "opencode-go/iceman-contributor-free",
        },
      ],
    };

    const first = resolveUsageLimitFallbackSelection({
      current: { instanceId: agStunkcandy3pExhausted.instanceId, model: "claude-opus-5-5" },
      providers: [agStunkcandy3pExhausted, opencodeIceman],
      settings,
      bridgeBuckets,
      lane: "batch",
      now,
    });
    expect(first?.selection).toEqual({
      instanceId: agStunkcandy3pExhausted.instanceId,
      model: "gemini-4-neon",
    });

    // Once gemini-4-neon has also been tried in this chain, stunkcandy is exhausted for both pools.
    const second = resolveUsageLimitFallbackSelection({
      current: { instanceId: agStunkcandy3pExhausted.instanceId, model: "gemini-4-neon" },
      providers: [agStunkcandy3pExhausted, opencodeIceman],
      settings,
      bridgeBuckets,
      excludedInstanceIds: new Set([agStunkcandy3pExhausted.instanceId]),
      excludedModels: new Set(["claude-opus-5-5", "gemini-4-neon"]),
      lane: "batch",
      now,
    });
    expect(second?.selection).toEqual({
      instanceId: opencodeIceman.instanceId,
      model: "opencode-go/iceman-contributor-free",
    });
  });

  it("ranks F2 and F1 subscription buckets ahead of F0 free trials in Tier 3 bridge discovery", () => {
    const claudeExhausted = provider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, usedPercent: 100 }],
      },
    });
    const agHealthy = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      models: [{ slug: "gemini-4-neon", name: "Neon", isCustom: false, capabilities: null }],
    });
    const museHealthy = provider({
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
      models: [{ slug: "muse-wonder-1.0", name: "Wonder", isCustom: false, capabilities: null }],
    });
    const opencodeIceman = provider({
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      models: [
        {
          slug: "opencode-go/iceman-contributor-free",
          name: "Iceman",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [claudeExhausted.instanceId]: { driver: claudeExhausted.driver, enabled: true, config: {} },
        [agHealthy.instanceId]: { driver: agHealthy.driver, enabled: true, config: {} },
        [museHealthy.instanceId]: { driver: museHealthy.driver, enabled: true, config: {} },
        [opencodeIceman.instanceId]: { driver: opencodeIceman.driver, enabled: true, config: {} },
      },
      autoFallbackLimitedThreads: true,
      fallbackModelSelections: [],
    };
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "trial:opencode-go:iceman-contributor-free",
        seat: "opencode-go",
        providerInstanceId: "opencode",
        funding: "F0",
        chargeType: "free",
        status: "available",
        remainingPercent: 100,
        models: ["opencode-go/iceman-contributor-free"],
        privacy: ["estate"],
        surfaces: ["t3"],
        blockers: [],
      },
      {
        id: "muse",
        seat: "muse",
        providerInstanceId: "muse",
        funding: "F1",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 100,
        models: ["muse-wonder-1.0"],
        blockers: [],
      },
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 84,
        models: ["gemini-4-neon"],
        blockers: [],
      },
    ];
    const pickedF2 = resolveUsageLimitFallbackSelection({
      current: { instanceId: claudeExhausted.instanceId, model: "claude-opus-5-5" },
      providers: [claudeExhausted, opencodeIceman, museHealthy, agHealthy],
      settings,
      bridgeBuckets,
      lane: "batch",
      now,
    });
    expect(pickedF2?.tier).toBe("bridge");
    expect(pickedF2?.selection).toEqual({
      instanceId: agHealthy.instanceId,
      model: "gemini-4-neon",
    });

    const pickedF1 = resolveUsageLimitFallbackSelection({
      current: { instanceId: claudeExhausted.instanceId, model: "claude-opus-5-5" },
      providers: [claudeExhausted, opencodeIceman, museHealthy, agHealthy],
      settings,
      excludedInstanceIds: new Set([agHealthy.instanceId]),
      bridgeBuckets,
      lane: "batch",
      now,
    });
    expect(pickedF1?.tier).toBe("bridge");
    expect(pickedF1?.selection).toEqual({
      instanceId: museHealthy.instanceId,
      model: "muse-wonder-1.0",
    });
  });

  it("ignores cross-pool Antigravity windows (3p vs gemini) inside bridge bucket.windows", () => {
    const agIcloud = provider({
      instanceId: ProviderInstanceId.make("antigravity-icloud"),
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
    });
    const agStunkcandy = provider({
      instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
    });
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity-stunkcandy:3p",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 0,
        models: ["claude-opus-5-5"],
        blockers: [{ gate: "G7", summary: "cooldown" }],
        windows: [
          { id: "gemini-weekly", kind: "weekly", usedPercent: 72 },
          { id: "3p-5h", kind: "session", usedPercent: 100 },
        ],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 28,
        models: ["gemini-4-neon"],
        blockers: [],
        windows: [
          { id: "gemini-weekly", kind: "weekly", usedPercent: 72 },
          { id: "3p-5h", kind: "session", usedPercent: 100 },
        ],
      },
      {
        id: "antigravity-icloud:3p",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        chargeType: "fixed_subscription",
        status: "available",
        remainingPercent: 94,
        models: ["claude-opus-5-5"],
        blockers: [],
        windows: [
          { id: "gemini-weekly", kind: "weekly", usedPercent: 99.5 },
          { id: "3p-weekly", kind: "weekly", usedPercent: 6 },
        ],
      },
    ];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [agStunkcandy.instanceId]: { driver: agStunkcandy.driver, enabled: true, config: {} },
        [agIcloud.instanceId]: { driver: agIcloud.driver, enabled: true, config: {} },
      },
      autoFallbackLimitedThreads: true,
      fallbackModelSelections: [{ instanceId: agStunkcandy.instanceId, model: "gemini-4-neon" }],
    };

    // 3P exhausted on stunkcandy -> icloud 3P has 94% left despite icloud gemini-weekly at 99.5%
    const sibling = resolveUsageLimitFallbackSelection({
      current: { instanceId: agStunkcandy.instanceId, model: "claude-opus-5-5" },
      providers: [agStunkcandy, agIcloud],
      settings,
      bridgeBuckets,
      lane: "batch",
      now,
    });
    expect(sibling?.tier).toBe("sibling");
    expect(sibling?.selection).toEqual({
      instanceId: agIcloud.instanceId,
      model: "claude-opus-5-5",
    });

    // External provider failing -> stunkcandy gemini-4-neon has 28% left despite stunkcandy 3p-5h at 100%
    const claude = provider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
    });
    const crossProvider = resolveUsageLimitFallbackSelection({
      current: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
      providers: [claude, agStunkcandy],
      settings,
      bridgeBuckets,
      lane: "batch",
      now,
    });
    expect(crossProvider?.tier).toBe("configured");
    expect(crossProvider?.selection).toEqual({
      instanceId: agStunkcandy.instanceId,
      model: "gemini-4-neon",
    });
  });

  it("falls through to the configured cross-provider chain when all sibling seats are exhausted or excluded", () => {
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G7", summary: "cooldown" }],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "antigravity-icloud:gemini",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "codex-cornell",
        seat: "codex-cornell",
        providerInstanceId: "codex-cornell",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G7", summary: "cooldown" }],
      },
      {
        id: "codex-gmail",
        seat: "codex-gmail",
        providerInstanceId: "codex-gmail",
        funding: "F2",
        remainingPercent: 70,
        blockers: [],
      },
    ];
    const resolved = resolveUsageLimitFallbackSelection({
      current: { instanceId: agGmail.instanceId, model: "gemini-4-neon" },
      providers,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
          {
            instanceId: codexGmail.instanceId,
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        ],
      },
      bridgeBuckets,
      now,
    });
    expect(resolved?.tier).toBe("configured");
    expect(resolved?.selection).toEqual({
      instanceId: codexGmail.instanceId,
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("never falls back to paid F3 bridge buckets or metered OpenRouter models", () => {
    const paidOnlyBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "antigravity-icloud:gemini",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        remainingPercent: 0,
        blockers: [{ gate: "G8", summary: "exhausted" }],
      },
      {
        id: "codex-gmail",
        seat: "codex-gmail",
        providerInstanceId: "codex-gmail",
        funding: "F3",
        chargeType: "metered",
        remainingPercent: 100,
        blockers: [],
      },
      {
        id: "openrouter",
        seat: "openrouter",
        providerInstanceId: "opencode",
        funding: "F3",
        chargeType: "metered",
        remainingPercent: 100,
        blockers: [],
      },
    ];
    const resolved = resolveUsageLimitFallbackSelection({
      current: { instanceId: agGmail.instanceId, model: "gemini-4-neon" },
      providers,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: opencodePaid.instanceId, model: "openrouter/anthropic/claude-opus-5.5" },
          { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
        ],
      },
      bridgeBuckets: paidOnlyBuckets,
      now,
    });
    expect(resolved).toBeNull();
  });

  it("leaves a spent default as the new thread's own model, and replaces one that is switched off", () => {
    const input = {
      defaultSelection: { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
      fallbackSelection: { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
      providers: [
        codexCornell,
        { ...codexGmail, usageLimits: codexCornell.usageLimits },
        agStunkcandy,
        agIcloud,
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: codexGmail.instanceId, model: "gpt-6.2-sol" },
          {
            instanceId: agStunkcandy.instanceId,
            model: "gemini-4-hydrogen",
            options: [{ id: "thought_level", value: "high" }],
          },
        ],
      },
      now,
    };
    expect(resolveNewThreadModelSelection(input)).toEqual({
      selection: input.defaultSelection,
      fallback: null,
    });
    const [seat, ...others] = input.providers;
    const resolved = resolveNewThreadModelSelection({
      ...input,
      providers: [{ ...seat!, enabled: false }, ...others],
    });
    expect(resolved.selection).toEqual({
      instanceId: agStunkcandy.instanceId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "high" }],
    });
    expect(resolved.fallback?.provider.instanceId).toBe(codexCornell.instanceId);
  });
});

describe("server-created fallback lane (Dec 8 Muse → DeepSeek → nothing)", () => {
  const muse = provider({
    instanceId: ProviderInstanceId.make("muse"),
    driver: ProviderDriverKind.make("muse"),
    models: [
      { slug: "muse-ember-1.1", name: "Ember 1.1", isCustom: false, capabilities: null },
      { slug: "muse-wonder-1.0", name: "Wonder 1.0", isCustom: false, capabilities: null },
    ],
  });
  const opencode = provider({
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    models: ["opencode-go/deepseek-v4.1-flash", "opencode-go/subq-savant-1.4-free"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
  });
  const bridgeBuckets: BridgePoolBucketStatus[] = [
    {
      id: "muse",
      seat: "muse",
      providerInstanceId: "muse",
      funding: "F1",
      chargeType: "fixed_subscription",
      status: "available",
      t3CooldownUntil: "2026-09-08T00:00:00.000Z",
      interactiveReservePct: 20,
    },
    {
      id: "opencode-go",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      models: ["opencode-go/deepseek-v4.1-flash"],
      funding: "F1",
      chargeType: "fixed_subscription",
      status: "available",
      remainingPercent: 11,
      interactiveReservePct: 20,
    },
    {
      id: "opencode-go:free",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      models: ["opencode/deepseek-v4.1-flash-free"],
      funding: "F0",
      chargeType: "free",
      status: "available",
      remainingPercent: 100,
      t3CooldownUntil: "2026-09-03T18:00:00.000Z",
      blockers: [{ gate: "G7", summary: "cooldown" }],
      interactiveReservePct: 20,
    },
    {
      id: "trial:opencode-go:subq-savant-1.4-free",
      seat: "opencode-go",
      providerInstanceId: "opencode-go",
      models: ["opencode-go/subq-savant-1.4-free"],
      funding: "F0",
      chargeType: "free",
      status: "available",
      remainingPercent: 100,
      interactiveReservePct: 20,
    },
  ];
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [muse.instanceId]: { driver: muse.driver, enabled: true, config: {} },
      [opencode.instanceId]: { driver: opencode.driver, enabled: true, config: {} },
    },
    autoFallbackLimitedThreads: true,
    fallbackModelSelections: [
      { instanceId: muse.instanceId, model: "muse-wonder-1.0" },
      { instanceId: opencode.instanceId, model: "opencode-go/deepseek-v4.1-flash" },
      { instanceId: opencode.instanceId, model: "opencode-go/subq-savant-1.4-free" },
    ],
  };
  const resolve = (lane: "interactive" | "batch") =>
    resolveUsageLimitFallbackSelection({
      current: { instanceId: muse.instanceId, model: "muse-ember-1.1" },
      providers: [muse, opencode],
      settings,
      now,
      bridgeBuckets,
      allowSiblingSeats: true,
      allowBridgeDiscovery: true,
      lane,
    });

  it("skips a subscription under the interactive reserve and lands on the open Go free model", () => {
    expect(resolve("batch")?.selection).toEqual({
      instanceId: opencode.instanceId,
      model: "opencode-go/subq-savant-1.4-free",
    });
  });

  it.each([
    { funding: "F3" },
    { chargeType: "usage_metered" },
    { privacy: ["public"] },
    { surfaces: ["cli"] },
    { models: ["opencode-go/another-model"] },
  ])("keeps unsafe or mismatched Go routes out of typed fallback (%o)", (overrides) => {
    const picked = resolveUsageLimitFallbackSelection({
      current: { instanceId: muse.instanceId, model: "muse-ember-1.1" },
      providers: [muse, opencode],
      settings,
      now,
      bridgeBuckets: bridgeBuckets.map((b) =>
        b.id === "opencode-go" ? { ...b, ...overrides } : b,
      ),
      lane: "interactive",
    });
    expect(picked?.selection.model).toBe("opencode-go/subq-savant-1.4-free");
  });

  it("still offers the reserve-protected subscription to typed turns", () => {
    expect(resolve("interactive")?.selection.model).toBe("opencode-go/deepseek-v4.1-flash");
  });
});

describe("return to primary needs headroom in every quota window (Dec 8 Muse bounce)", () => {
  const iso = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(now + offsetMs));
  const sessionWindow = (usedPercent: number) => ({
    id: "session",
    kind: "session" as const,
    label: "Session",
    usedPercent,
    resetsAt: iso(5 * 3_600_000),
  });
  const weeklyWindow = (usedPercent: number) => ({
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent,
    resetsAt: iso(5 * 86_400_000),
  });
  const muse = (
    windows:
      | ReadonlyArray<ReturnType<typeof sessionWindow> | ReturnType<typeof weeklyWindow>>
      | undefined,
  ) =>
    provider({
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
      models: [{ slug: "muse-ember-1.1", name: "Ember 1.1", isCustom: false, capabilities: null }],
      ...(windows === undefined
        ? {}
        : { usageLimits: { checkedAt: iso(-60_000), windows: [...windows] } }),
    });
  const selection = { instanceId: ProviderInstanceId.make("muse"), model: "muse-ember-1.1" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [selection.instanceId]: { driver: "muse", enabled: true, config: {} } },
  } as never;
  const recovered = (p: ServerProvider, bridgeBuckets?: readonly BridgePoolBucketStatus[]) =>
    isPrimaryModelSelectionRecovered({
      selection,
      providers: [p],
      now,
      settings,
      ...(bridgeBuckets === undefined ? {} : { bridgeBuckets }),
    });
  const openBucket = (overrides: Partial<BridgePoolBucketStatus> = {}): BridgePoolBucketStatus => ({
    id: "muse",
    seat: "muse",
    providerInstanceId: "muse",
    funding: "F1",
    chargeType: "fixed_subscription",
    status: "available",
    ...overrides,
  });

  it("stays on the fallback while weekly is empty even though the session window is full", () => {
    expect(recovered(muse([sessionWindow(0), weeklyWindow(100)]))).toBe(false);
    expect(recovered(muse([sessionWindow(0), weeklyWindow(98)]))).toBe(false);
  });

  it("returns only when session, weekly and monthly all have headroom", () => {
    expect(recovered(muse([sessionWindow(0), weeklyWindow(40)]))).toBe(true);
    const monthly = {
      id: "monthly",
      kind: "weekly" as const,
      label: "Monthly",
      usedPercent: 99,
      resetsAt: iso(20 * 86_400_000),
    };
    expect(recovered(muse([sessionWindow(0), weeklyWindow(40), monthly]))).toBe(false);
  });

  it("does not let a session-bound bridge figure hide an empty weekly window", () => {
    // The bridge's binding figure can be the session window alone (100% left) while the
    // provider's own weekly reading is spent; the tighter of the two decides.
    const bucket = openBucket({ remainingPercent: 100 });
    expect(recovered(muse([sessionWindow(0), weeklyWindow(97)]), [bucket])).toBe(false);
  });

  it("reads every window the bridge reports for the bucket", () => {
    const bucket = openBucket({
      remainingPercent: 100,
      windows: [
        { id: "session", kind: "session", remainingPercent: 100, resetAt: iso(5 * 3_600_000) },
        { id: "weekly", kind: "weekly", remainingPercent: 0, resetAt: iso(5 * 86_400_000) },
      ],
    });
    expect(recovered(muse([sessionWindow(0)]), [bucket])).toBe(false);
    const healthy = openBucket({
      windows: [
        { id: "session", kind: "session", remainingPercent: 100, resetAt: iso(5 * 3_600_000) },
        { id: "weekly", kind: "weekly", remainingPercent: 60, resetAt: iso(5 * 86_400_000) },
      ],
    });
    expect(recovered(muse([sessionWindow(0)]), [healthy])).toBe(true);
  });

  it("does not return on silence: no window reading and no open bridge bucket is not recovery", () => {
    expect(recovered(muse(undefined))).toBe(false);
    expect(recovered(muse(undefined), [openBucket()])).toBe(true);
    expect(
      recovered(muse(undefined), [openBucket({ blockers: [{ gate: "G7", summary: "cooldown" }] })]),
    ).toBe(false);
  });

  it("keeps codex-gmail eligible at 100% weekly when bridge reports active creditOverflow", () => {
    const codexGmail: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex-gmail"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex — gmail",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: new Date(now).toISOString(),
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: new Date(now).toISOString(),
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: iso(5 * 86_400_000),
          },
        ],
      },
    };
    const neon: ServerProvider = {
      ...codexGmail,
      instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "stunkcandy",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: new Date(now).toISOString(),
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 4,
            resetsAt: iso(5 * 86_400_000),
          },
        ],
      },
    };
    const defaultSelection = {
      instanceId: ProviderInstanceId.make("codex-gmail"),
      model: "gpt-6.2-sol",
    };
    const fallbackSelection = {
      instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
      model: "gemini-4-neon",
    };
    const withCredits = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection,
      providers: [codexGmail, neon],
      now,
      bridgeBuckets: [
        {
          id: "codex-gmail",
          seat: "codex-gmail",
          providerInstanceId: "codex-gmail",
          status: "available",
          remainingPercent: 0,
          creditOverflow: { available: true, unlimited: false, remaining: 13258, unit: "credits" },
        },
      ],
    });
    expect(withCredits.selection?.instanceId).toBe("codex-gmail");
    expect(withCredits.fallback).toBeNull();

    const withoutCredits = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection,
      providers: [codexGmail, neon],
      now,
      bridgeBuckets: [
        {
          id: "codex-gmail",
          seat: "codex-gmail",
          providerInstanceId: "codex-gmail",
          status: "available",
          remainingPercent: 0,
          creditOverflow: { available: true, unlimited: false, remaining: 0, unit: "credits" },
        },
      ],
    });
    expect(withoutCredits.selection?.instanceId).toBe("antigravity-stunkcandy");
  });
});

describe("resolveUsageLimitFallbackSelection (preferFreeOpenCode)", () => {
  const makeTestProvider = (input: {
    readonly instanceId: string;
    readonly driver: string;
    readonly models: ReadonlyArray<string>;
    readonly usedPercent?: number;
  }): ServerProvider => ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.instanceId,
    version: null,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T12:00:00.000Z",
    models: input.models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(input.usedPercent === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: "2026-09-03T12:00:00.000Z",
            windows: [
              {
                id: "primary",
                kind: "session" as const,
                label: "Primary",
                usedPercent: input.usedPercent,
                resetsAt: "2026-09-03T18:00:00.000Z",
              },
            ],
          },
        }),
  });

  it("skips restricted trials and paid Go in configured, catalog and bridge recovery", () => {
    const restricted = "opencode/nemotron-3.5-lightning-free";
    const paid = "opencode-go/kimi-k3";
    const beam = "opencode-go/beam-contributor";
    const current = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol" };
    const opencode = makeTestProvider({
      instanceId: "opencode",
      driver: "opencode",
      models: [restricted, paid, beam],
    });
    const fallback = (
      models: string[],
      preferFreeOpenCode: boolean,
      bridgeBuckets?: BridgePoolBucketStatus[],
    ) =>
      resolveUsageLimitFallbackSelection({
        current,
        providers: [
          { ...opencode, models: opencode.models.filter((m) => models.includes(m.slug)) },
        ],
        now,
        bridgeBuckets,
        preferFreeOpenCode,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [opencode.instanceId]: { driver: opencode.driver, enabled: true, config: {} },
          },
          fallbackModelSelections: models.map((model) => ({
            instanceId: opencode.instanceId,
            model,
          })),
        },
      });
    const bucket = {
      id: "trial:opencode-go:beam",
      seat: "opencode-go",
      providerInstanceId: "opencode",
      funding: "F0",
      chargeType: "free",
      status: "available",
      models: [beam],
      privacy: ["estate"],
      surfaces: ["t3"],
    };
    for (const prefer of [true, false]) {
      expect(fallback([restricted, paid], prefer)).toBeNull();
      expect(fallback([restricted, paid, beam], prefer)?.selection.model).toBe(beam);
      expect(fallback([beam], prefer, [bucket])?.selection.model).toBe(beam);
      for (const changes of [
        { funding: "F1" },
        { models: [restricted] },
        { privacy: ["public"] },
        { surfaces: ["cli"] },
        { expiresAt: "2000-01-01T00:00:00Z" },
        { expiresAt: "bad-time" },
        { chargeType: "metered" },
      ]) {
        expect(fallback([beam], prefer, [{ ...bucket, ...changes }])).toBeNull();
      }
    }
  });

  it("prefers free OpenCode lanes first when preferFreeOpenCode is enabled", () => {
    const codexCornell = makeTestProvider({
      instanceId: "codex-cornell",
      driver: "codex",
      models: ["gpt-6.2-sol"],
      usedPercent: 100,
    });
    const codexGmail = makeTestProvider({
      instanceId: "codex-gmail",
      driver: "codex",
      models: ["gpt-6.2-sol"],
      usedPercent: 20,
    });
    const opencodeFree = makeTestProvider({
      instanceId: "opencode",
      driver: "opencode",
      models: [
        "opencode/deepseek-v4.1-flash-free",
        "opencode/hy4-flash-free",
        "openrouter/anthropic/claude-opus-5.5",
      ],
    });
    const agStunkcandy = makeTestProvider({
      instanceId: "antigravity-stunkcandy",
      driver: "antigravity",
      models: ["gemini-4-hydrogen"],
      usedPercent: 10,
    });
    const enabledProviderInstances = {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      [codexCornell.instanceId]: { driver: codexCornell.driver, enabled: true },
      [codexGmail.instanceId]: { driver: codexGmail.driver, enabled: true },
      [opencodeFree.instanceId]: { driver: opencodeFree.driver, enabled: true },
      [agStunkcandy.instanceId]: { driver: agStunkcandy.driver, enabled: true },
    };
    const buckets: BridgePoolBucketStatus[] = [
      {
        id: "opencode-go:free",
        seat: "opencode-go",
        providerInstanceId: "opencode",
        funding: "F0",
        status: "available",
        remainingPercent: 100,
        models: ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"],
        blockers: [],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        status: "available",
        remainingPercent: 90,
        models: ["gemini-4-hydrogen"],
        blockers: [],
      },
    ];
    const resolved = resolveUsageLimitFallbackSelection({
      current: { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
      providers: [codexCornell, codexGmail, opencodeFree, agStunkcandy],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: agStunkcandy.instanceId, model: "gemini-4-hydrogen" },
        ],
      },
      bridgeBuckets: buckets,
      preferFreeOpenCode: true,
      now,
    });
    expect(resolved?.tier).toBe("free_opencode");
    expect(resolved?.selection).toEqual({
      instanceId: opencodeFree.instanceId,
      model: "opencode/deepseek-v4.1-flash-free",
    });

    const reserved = resolveUsageLimitFallbackSelection({
      current: { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
      providers: [codexCornell, opencodeFree, agStunkcandy],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        fallbackModelSelections: [
          { instanceId: agStunkcandy.instanceId, model: "gemini-4-hydrogen" },
        ],
      },
      bridgeBuckets: buckets.map((bucket) =>
        bucket.funding === "F0"
          ? { ...bucket, remainingPercent: 8, interactiveReservePct: 10 }
          : bucket,
      ),
      preferFreeOpenCode: true,
      lane: "batch",
      now,
    });
    expect(reserved?.selection.instanceId).toBe(agStunkcandy.instanceId);
    const fellThrough = resolveUsageLimitFallbackSelection({
      current: { instanceId: codexCornell.instanceId, model: "gpt-6.2-sol" },
      providers: [codexCornell, opencodeFree, agStunkcandy],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: enabledProviderInstances,
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [
          { instanceId: agStunkcandy.instanceId, model: "gemini-4-hydrogen" },
        ],
      },
      excludedInstanceIds: new Set([opencodeFree.instanceId]),
      bridgeBuckets: buckets,
      preferFreeOpenCode: true,
      now,
    });
    expect(fellThrough?.tier).toBe("configured");
    expect(fellThrough?.selection.instanceId).toBe(agStunkcandy.instanceId);
  });

  it("scopes prefixed Antigravity bridge window ids like antigravity-quota-summary-3p-5h to their own pool", () => {
    const agGmail = makeTestProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      models: ["gemini-4-neon", "claude-opus-5-5"],
      usedPercent: 85,
    });
    const agStunkcandy = makeTestProvider({
      instanceId: "antigravity-stunkcandy",
      driver: "antigravity",
      models: ["gemini-4-neon", "claude-opus-5-5"],
      usedPercent: 100,
    });
    const buckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        status: "available",
        remainingPercent: 14.6,
        models: ["gemini-4-neon"],
        blockers: [],
        windows: [
          { id: "antigravity-quota-summary-3p-5h", usedPercent: 100, remainingPercent: 0 },
          {
            id: "antigravity-quota-summary-3p-weekly",
            usedPercent: 50.69,
            remainingPercent: 49.31,
          },
          {
            id: "antigravity-quota-summary-gemini-5h",
            usedPercent: 58.65,
            remainingPercent: 41.35,
          },
          {
            id: "antigravity-quota-summary-gemini-weekly",
            usedPercent: 85.4,
            remainingPercent: 14.6,
          },
        ],
      },
      {
        id: "antigravity:3p",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        status: "available",
        remainingPercent: 0,
        models: ["claude-opus-5-5"],
        blockers: [],
        windows: [
          { id: "antigravity-quota-summary-3p-5h", usedPercent: 100, remainingPercent: 0 },
          {
            id: "antigravity-quota-summary-gemini-weekly",
            usedPercent: 85.4,
            remainingPercent: 14.6,
          },
        ],
      },
    ];
    const resolved = resolveUsageLimitFallbackSelection({
      current: { instanceId: agStunkcandy.instanceId, model: "gemini-4-neon" },
      providers: [agStunkcandy, agGmail],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [agStunkcandy.instanceId]: { driver: agStunkcandy.driver, enabled: true },
          [agGmail.instanceId]: { driver: agGmail.driver, enabled: true },
        },
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [{ instanceId: agGmail.instanceId, model: "gemini-4-neon" }],
      },
      bridgeBuckets: buckets,
      now: Date.parse("2026-12-19T12:00:00Z"),
    });
    expect(resolved?.tier).toBe("sibling");
    expect(resolved?.selection.instanceId).toBe(agGmail.instanceId);
    expect(resolved?.selection.model).toBe("gemini-4-neon");
  });
});

describe("fallback reasoning ceiling", () => {
  const claudeEffort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({
      id,
      label: id,
      ...(id === "medium" ? { isDefault: true } : {}),
    })),
  };
  // The target is a flat-subscription seat serving Opus: a Claude-subscription target is now
  // refused outright for a Gemini thread (see "fallback cost ceiling").
  const claude = (defaultEffort?: string) =>
    provider({
      instanceId: ProviderInstanceId.make("opus-seat"),
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              defaultEffort === undefined
                ? claudeEffort
                : {
                    ...claudeEffort,
                    options: claudeEffort.options.map(({ isDefault: _d, ...option }) =>
                      option.id === defaultEffort ? { ...option, isDefault: true } : option,
                    ),
                  },
            ],
          },
        },
      ],
    });
  const gemini = provider({
    instanceId: ProviderInstanceId.make("gemini-seat"),
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const opusAt = (effort?: string) => ({
    instanceId: ProviderInstanceId.make("opus-seat"),
    model: "claude-opus-5-5",
    ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
  });
  const geminiAt = (level?: string) => ({
    instanceId: gemini.instanceId,
    model: "gemini-4-neon",
    ...(level === undefined ? {} : { options: [{ id: "thought_level", value: level }] }),
  });
  const resolve = (
    current: ReturnType<typeof geminiAt>,
    chainEntry: ReturnType<typeof opusAt>,
    target = claude(),
  ) =>
    resolveUsageLimitFallbackSelection({
      current,
      providers: [gemini, target],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          [gemini, target].map(({ instanceId, driver }) => [
            instanceId,
            { driver, enabled: true, config: {} },
          ]),
        ),
        autoFallbackLimitedThreads: true,
        fallbackModelSelections: [chainEntry],
      },
      now,
      allowSiblingSeats: false,
    })?.selection;

  // 2026-12-19: a Gemini Neon High thread ran out and the chain's Opus Extra High entry took it.
  it("keeps a High thread at High when the chain entry says Extra High", () => {
    expect(resolve(geminiAt("high"), opusAt("xhigh"))).toEqual(opusAt("high"));
  });

  it("keeps Extra High only for a thread that already chose it", () => {
    expect(resolve(geminiAt("xhigh"), opusAt("xhigh"))).toEqual(opusAt("xhigh"));
  });

  it("caps a thread with no recorded level at High", () => {
    expect(resolve(geminiAt(), opusAt("xhigh"))).toEqual(opusAt("high"));
    expect(resolve(geminiAt(), opusAt("max"))).toEqual(opusAt("high"));
    expect(resolve(geminiAt(), opusAt("medium"))).toEqual(opusAt("medium"));
  });

  it("treats the chain entry's level as a budget cap", () => {
    expect(resolve(geminiAt("high"), opusAt("medium"))).toEqual(opusAt("medium"));
    expect(resolve(geminiAt("xhigh"), opusAt("medium"))).toEqual(opusAt("medium"));
  });

  it("carries the thread's level when the chain entry leaves it unset", () => {
    expect(resolve(geminiAt("high"), opusAt())).toEqual(opusAt("high"));
    expect(resolve(geminiAt("low"), opusAt())).toEqual(opusAt("low"));
  });

  it("does not inherit an Extra High default from the target", () => {
    expect(resolve(geminiAt(), opusAt(), claude("xhigh"))).toEqual(opusAt("high"));
    expect(resolve(geminiAt(), opusAt(), claude("medium"))).toEqual(opusAt());
  });

  it("bounds the single configured fallback for new threads too", () => {
    const resolution = resolveNewThreadModelSelection({
      defaultSelection: geminiAt("high"),
      fallbackSelection: opusAt("xhigh"),
      providers: [gemini, claude()],
      now,
    });
    expect(resolution.selection).toEqual(opusAt("high"));
  });
});

describe("fallback family ceiling (model-families tiers)", () => {
  it("never climbs from a workhorse thread to a frontier fallback", () => {
    const current = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-5-5" };
    const limited = provider({
      instanceId: current.instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, usedPercent: 100 }],
      },
    });
    const antigravity = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    });
    const opus = { instanceId: antigravity.instanceId, model: "claude-opus-5-5" };
    const helium = { instanceId: antigravity.instanceId, model: "gemini-helium" };
    const providers = [limited, antigravity];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map(({ instanceId, driver }) => [
          instanceId,
          { driver, enabled: true, config: {} },
        ]),
      ),
      autoFallbackLimitedThreads: true,
      fallbackModelSelections: [opus, helium],
    };
    const { resolution, trace } = resolveUsageLimitFallbackSelectionWithTrace({
      current,
      providers,
      settings,
      now,
      allowSiblingSeats: false,
      allowBridgeDiscovery: false,
    });
    expect(resolution?.selection.model).toBe("gemini-helium");
    expect(trace.skipped).toContainEqual(
      expect.objectContaining({ model: "claude-opus-5-5", reason: "above_tier" }),
    );
  });

  it("lets a frontier thread fall back down, never up", () => {
    const current = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" };
    const limited = provider({
      instanceId: current.instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, usedPercent: 100 }],
      },
    });
    const antigravity = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    });
    const providers = [limited, antigravity];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        providers.map(({ instanceId, driver }) => [
          instanceId,
          { driver, enabled: true, config: {} },
        ]),
      ),
      autoFallbackLimitedThreads: true,
      fallbackModelSelections: [{ instanceId: antigravity.instanceId, model: "gemini-helium" }],
    };
    expect(
      resolveUsageLimitFallbackSelectionWithTrace({
        current,
        providers,
        settings,
        now,
        allowSiblingSeats: false,
        allowBridgeDiscovery: false,
      }).resolution?.selection.model,
    ).toBe("gemini-helium");
  });
});

describe("fallback cost ceiling (Claude only from Claude)", () => {
  const exhausted = (instanceId: string, driver: string) =>
    provider({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, usedPercent: 100 }],
      },
    });
  const healthy = (instanceId: string, driver: string) =>
    provider({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
    });
  const settingsFor = (
    providers: ReadonlyArray<ReturnType<typeof provider>>,
    chain: ReadonlyArray<{ instanceId: string; model: string }>,
  ) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map(({ instanceId, driver }) => [
        instanceId,
        { driver, enabled: true, config: {} },
      ]),
    ),
    autoFallbackLimitedThreads: true,
    fallbackModelSelections: chain.map(({ instanceId, model }) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      model,
    })),
  });

  // 2026-12-19 21:18Z: stunkcandy ran out of Gemini and 20 threads moved onto Claude in 3 minutes.
  it("skips Claude at the top of the chain for an exhausted Gemini thread", () => {
    const gemini = exhausted("antigravity-stunkcandy", "antigravity");
    const claude = healthy("claudeAgent", "claudeAgent");
    const codex = healthy("codex-cornell", "codex");
    const providers = [gemini, claude, codex];
    const { resolution, trace } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: gemini.instanceId, model: "gemini-helium" },
      providers,
      settings: settingsFor(providers, [
        { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
        { instanceId: "codex-cornell", model: "gpt-6.2-sol" },
      ]),
      now,
      allowSiblingSeats: false,
      allowBridgeDiscovery: false,
    });
    expect(resolution?.selection.instanceId).toBe("codex-cornell");
    expect(trace.skipped).toContainEqual(
      expect.objectContaining({ instanceId: "claudeAgent", reason: "pricier_tier" }),
    );
  });

  it("waits instead of moving when Claude is the only candidate left", () => {
    const gemini = exhausted("antigravity-stunkcandy", "antigravity");
    const claude = healthy("claudeAgent", "claudeAgent");
    const freed = healthy("claude-freed", "claudeAgent");
    const providers = [gemini, claude, freed];
    const { resolution } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: gemini.instanceId, model: "gemini-4-neon" },
      providers,
      settings: settingsFor(providers, [
        { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        { instanceId: "claude-freed", model: "claude-sonnet-5-5" },
      ]),
      now,
    });
    expect(resolution).toBeNull();
  });

  it("moves free OpenCode work to a prepaid seat, never to Claude", () => {
    const free = exhausted("opencode", "opencode");
    const antigravity = healthy("antigravity-icloud", "antigravity");
    const claude = healthy("claude-icloud", "claudeAgent");
    const providers = [free, claude, antigravity];
    const move = (chain: readonly ModelSelection[]) =>
      resolveUsageLimitFallbackSelectionWithTrace({
        current: { instanceId: free.instanceId, model: "opencode/big-pickle" },
        providers,
        settings: settingsFor(providers, chain),
        now,
        allowSiblingSeats: false,
        allowBridgeDiscovery: false,
      });
    const sonnet = { instanceId: claude.instanceId, model: "claude-sonnet-5-5" };
    const helium = { instanceId: antigravity.instanceId, model: "gemini-helium" };
    expect(move([sonnet, helium]).resolution?.selection).toMatchObject(helium);
    expect(move([sonnet]).resolution).toBeNull();
    expect(move([sonnet]).trace.skipped).toContainEqual(
      expect.objectContaining({ instanceId: "claude-icloud", reason: "pricier_tier" }),
    );
  });

  it("keeps a Claude thread on Claude through a sibling seat", () => {
    const claude = exhausted("claudeAgent", "claudeAgent");
    const freed = healthy("claude-freed", "claudeAgent");
    const providers = [claude, freed];
    const { resolution } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: claude.instanceId, model: "claude-sonnet-5-5" },
      providers,
      settings: settingsFor(providers, []),
      now,
    });
    expect(resolution?.selection.instanceId).toBe("claude-freed");
  });

  // 2026-12-21: with the Codex login empty, the user asked for everything to fall back to Sonnet.
  const sonnet = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-5-6",
    options: [{ id: "effort", value: "high" }],
  };

  it("moves a Codex thread to the chosen Claude fallback ahead of a healthy sibling", () => {
    const gmail = exhausted("codex-gmail", "codex");
    const cornell = healthy("codex-cornell", "codex");
    const claude = healthy("claudeAgent", "claudeAgent");
    const providers = [gmail, cornell, claude];
    const { resolution } = resolveUsageLimitFallbackSelectionWithTrace({
      current: {
        instanceId: gmail.instanceId,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      providers,
      settings: { ...settingsFor(providers, []), fallbackModelSelection: sonnet },
      now,
    });
    expect(resolution?.selection).toEqual(sonnet);
  });

  it("uses the next seat when the chosen Claude fallback is itself exhausted", () => {
    const gmail = exhausted("codex-gmail", "codex");
    const cornell = healthy("codex-cornell", "codex");
    const claude = exhausted("claudeAgent", "claudeAgent");
    const providers = [gmail, cornell, claude];
    const { resolution } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: gmail.instanceId, model: "gpt-6.2-sol" },
      providers,
      settings: { ...settingsFor(providers, []), fallbackModelSelection: sonnet },
      now,
    });
    expect(resolution?.selection.instanceId).toBe("codex-cornell");
  });

  it("does not let a chain entry reach Claude while the chosen fallback is not Claude", () => {
    const gmail = exhausted("codex-gmail", "codex");
    const claude = healthy("claudeAgent", "claudeAgent");
    const providers = [gmail, claude];
    const { resolution } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: gmail.instanceId, model: "gpt-6.2-sol" },
      providers,
      settings: {
        ...settingsFor(providers, [{ instanceId: "claudeAgent", model: "claude-sonnet-5-6" }]),
        fallbackModelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-helium",
        },
      },
      now,
    });
    expect(resolution).toBeNull();
  });

  it("classes Antigravity's Claude models as a flat subscription, not the Claude meter", () => {
    const ag = healthy("antigravity", "antigravity");
    expect(fallbackCostClass(ag, { instanceId: ag.instanceId, model: "claude-opus-5-5" })).toBe(1);
    const cc = healthy("claude-cloud", "acpRegistry");
    expect(fallbackCostClass(cc, { instanceId: cc.instanceId, model: "x" })).toBe(2);
  });
});

describe("failover from a seat that cannot serve the model keeps the tier ceiling", () => {
  const icloud = provider({
    instanceId: ProviderInstanceId.make("antigravity-icloud"),
    driver: ProviderDriverKind.make("antigravity"),
  });
  const stunkcandy = provider({
    instanceId: ProviderInstanceId.make("antigravity-stunkcandy"),
    driver: ProviderDriverKind.make("antigravity"),
  });
  const providers = [icloud, stunkcandy];
  const settings = (fallbackModelSelections: ModelSelection[] = []) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map(({ instanceId, driver }) => [
        instanceId,
        { driver, enabled: true, config: {} },
      ]),
    ),
    autoFallbackLimitedThreads: true,
    fallbackModelSelections,
  });
  const helium = { instanceId: icloud.instanceId, model: "gemini-helium" };
  const resolve = (
    current: ModelSelection,
    extra: {
      tierIntent?: "low-cost" | "workhorse" | "frontier";
      fallbacks?: ModelSelection[];
    } = {},
  ) =>
    resolveUsageLimitFallbackSelectionWithTrace({
      current,
      providers,
      settings: settings(extra.fallbacks),
      now,
      // The failed hop's seat, which the worker excludes: the model is fine, that seat is not.
      excludedInstanceIds: new Set([icloud.instanceId]),
      allowSiblingSeats: true,
      allowBridgeDiscovery: false,
      ...(extra.tierIntent === undefined ? {} : { tierIntent: extra.tierIntent }),
    });

  it("lands the same workhorse model on the next healthy seat", () => {
    const { resolution } = resolve(helium, { tierIntent: "workhorse" });
    expect(resolution?.selection).toEqual({
      instanceId: stunkcandy.instanceId,
      model: "gemini-helium",
    });
    expect(resolution?.tier).toBe("sibling");
  });

  it("never steps up to a frontier model when no workhorse seat is left", () => {
    const claude = provider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
    });
    const opus = { instanceId: claude.instanceId, model: "claude-opus-5-5" };
    const onlyFrontierLeft = (tierIntent?: "workhorse") =>
      resolveUsageLimitFallbackSelectionWithTrace({
        current: helium,
        providers: [icloud, claude],
        settings: {
          ...settings([opus]),
          providerInstances: Object.fromEntries(
            [icloud, claude].map(({ instanceId, driver }) => [
              instanceId,
              { driver, enabled: true, config: {} },
            ]),
          ),
        },
        now,
        excludedInstanceIds: new Set([icloud.instanceId]),
        allowSiblingSeats: true,
        allowBridgeDiscovery: false,
        ...(tierIntent === undefined ? {} : { tierIntent }),
      });
    // The thread's model is workhorse, so the ceiling is too, with or without a recorded tier.
    for (const tierIntent of [undefined, "workhorse"] as const) {
      const { resolution, trace } = onlyFrontierLeft(tierIntent);
      expect(resolution).toBeNull();
      expect(trace.skipped).toContainEqual(
        // Refused for its tier, or for its cost class when Claude is only open to Claude threads.
        expect.objectContaining({
          model: "claude-opus-5-5",
          reason: expect.stringMatching(/^(above_tier|pricier_tier)$/),
        }),
      );
    }
  });

  it("does not keep a frontier model across seats for work created below frontier", () => {
    const opus = { instanceId: icloud.instanceId, model: "claude-opus-5-5" };
    // The thread was switched up to Opus after it was created as workhorse work.
    const { resolution } = resolve(opus, { tierIntent: "workhorse" });
    expect(resolution?.selection.model).not.toBe("claude-opus-5-5");
  });
});

describe("windowLimitsModel", () => {
  it.each([
    ["five_hour", null, true],
    ["five_hour", "claude-opus-5-5", true],
    ["seven_day_opus", null, false],
    ["seven_day_opus", "claude-opus-5-5", true],
    ["seven_day_opus", "claude-sonnet-5-5", false],
    ["3p-5h", null, false],
    ["3p-5h", "claude-opus-5-5", true],
    ["3p-5h", "claude-sonnet-5-5", true],
    ["3p-5h", "gpt-6.3-astra", true],
    ["3p-5h", "gemini-4-neon", false],
    ["3p-5h", "gemini-4-carbon", false],
    ["3p-5h", "gemini-helium", false],
    ["3p-5h", "antigravity-default", false],
    ["3p-weekly", null, false],
    ["3p-weekly", "claude-opus-5-5", true],
    ["3p-weekly", "gemini-4-neon", false],
    ["3p-quota", null, false],
    ["3p-quota", "claude-sonnet-5-5", true],
    ["3p-quota", "gemini-4-neon", false],
    ["antigravity-quota-summary-3p-5h", null, false],
    ["antigravity-quota-summary-3p-5h", "claude-opus-5-5", true],
    ["antigravity-quota-summary-3p-5h", "gemini-4-neon", false],
    ["gemini-5h", null, false],
    ["gemini-5h", "gemini-4-neon", true],
    ["gemini-5h", "gemini-helium", true],
    ["gemini-5h", "claude-opus-5-5", false],
    ["gemini-5h", "gpt-6.3-astra", false],
    ["antigravity-quota-summary-gemini-5h", null, false],
    ["antigravity-quota-summary-gemini-5h", "gemini-4-neon", true],
    ["antigravity-quota-summary-gemini-5h", "claude-opus-5-5", false],
  ] as const)("window %s limits model %s => %s", (id, model, expected) => {
    expect(windowLimitsModel({ id }, model)).toBe(expected);
  });

  it("keeps prefixed Antigravity bridge windows pool-scoped when checking account exhaustion", () => {
    const base: ServerProvider = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      status: "ready",
      enabled: true,
      installed: true,
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-09-03T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-09-03T12:00:00.000Z",
        windows: [
          { ...window, id: "antigravity-quota-summary-3p-5h", usedPercent: 100 },
          { ...window, id: "antigravity-quota-summary-gemini-5h", usedPercent: 20 },
        ],
      },
    };
    expect(exhaustedUsageWindow(base, now, null)).toBeUndefined();
    expect(
      exhaustedUsageWindow(
        {
          ...base,
          usageLimits: {
            checkedAt: "2026-09-03T12:00:00.000Z",
            windows: [
              { ...window, id: "antigravity-quota-summary-3p-5h", usedPercent: 100 },
              { ...window, id: "antigravity-quota-summary-gemini-5h", usedPercent: 100 },
            ],
          },
        },
        now,
        null,
      ),
    ).toBeDefined();
  });
});

describe("smart quota-aware fallback and autoFallback=false exclusions", () => {
  const now = Date.parse("2026-12-22T22:10:00.000Z");
  const makeProv = (id: string, driver: string, models: readonly string[]): ServerProvider =>
    provider({
      driver: ProviderDriverKind.make(driver),
      instanceId: ProviderInstanceId.make(id),
      displayName: id,
      checkedAt: "2026-12-22T22:09:00.000Z",
      models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    });

  it("never falls back to instances with autoFallback: false across sibling, configured, and bridge tiers", () => {
    const agGmail = makeProv("antigravity", "antigravity", ["gemini-helium"]);
    const agIcloud = makeProv("antigravity-icloud", "antigravity", ["gemini-helium"]);
    const agStunk = makeProv("antigravity-stunkcandy", "antigravity", ["gemini-helium"]);
    const omp = makeProv("omp", "omp", ["cline-pass/deepseek-v4.1-flash-1214"]);
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        remainingPercent: 0,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            usedPercent: 0,
            resetsAt: "2026-12-23T01:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            usedPercent: 100,
            resetsAt: "2026-12-25T20:13:00.000Z",
          },
        ],
      },
      {
        id: "antigravity-icloud:gemini",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        remainingPercent: 45,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            usedPercent: 100,
            resetsAt: "2026-12-22T23:36:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            usedPercent: 55,
            resetsAt: "2026-12-26T20:00:00.000Z",
          },
        ],
      },
      {
        id: "antigravity-stunkcandy:gemini",
        seat: "antigravity-stunkcandy",
        providerInstanceId: "antigravity-stunkcandy",
        funding: "F2",
        remainingPercent: 92,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            usedPercent: 8,
            resetsAt: "2026-12-23T01:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            usedPercent: 8,
            resetsAt: "2026-12-26T20:00:00.000Z",
          },
        ],
      },
      {
        id: "clinepass-gmail",
        seat: "clinepass-gmail",
        providerInstanceId: "clinepass-gmail",
        t3Instance: "omp",
        models: ["cline-pass/deepseek-v4.1-flash-1214"],
        funding: "F1",
        remainingPercent: 48,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            usedPercent: 8,
            resetsAt: "2026-12-23T02:00:00.000Z",
          },
          { id: "monthly", kind: "monthly", usedPercent: 52, resetsAt: "2027-01-01T00:00:00.000Z" },
        ],
      },
    ];
    const { resolution, trace } = resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: agGmail.instanceId, model: "gemini-helium" },
      providers: [agGmail, agIcloud, agStunk, omp],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        autoFallbackLimitedThreads: true,
        providerInstances: {
          [agGmail.instanceId]: { driver: agGmail.driver, enabled: true, config: {} },
          [agIcloud.instanceId]: { driver: agIcloud.driver, enabled: true, config: {} },
          [agStunk.instanceId]: {
            driver: agStunk.driver,
            enabled: true,
            autoFallback: false,
            config: {},
          },
          [omp.instanceId]: { driver: omp.driver, enabled: true, config: {} },
        },
        fallbackModelSelections: [
          { instanceId: agStunk.instanceId, model: "gemini-helium" },
          { instanceId: omp.instanceId, model: "cline-pass/deepseek-v4.1-flash-1214" },
        ],
      },
      bridgeBuckets,
      now,
    });
    expect(resolution?.selection).toEqual({
      instanceId: omp.instanceId,
      model: "cline-pass/deepseek-v4.1-flash-1214",
    });
    expect(trace.skipped).toContainEqual(
      expect.objectContaining({
        instanceId: agStunk.instanceId,
        reason: "auto_fallback_disabled",
      }),
    );
    expect(trace.skipped).toContainEqual(
      expect.objectContaining({
        instanceId: agIcloud.instanceId,
        reason: "bridge_exhausted",
      }),
    );
  });

  it("ranks configured Gemini and cheap lanes by remaining headroom, keeping OpenRouter DeepSeek after subscriptions", () => {
    const omp = makeProv("omp", "omp", ["cline-pass/deepseek-v4.1-flash-1214"]);
    const opencode = makeProv("opencode", "opencode", [
      "opencode-go/deepseek-v4.1-flash",
      "commandcode/deepseek/deepseek-v4.1-flash",
      "openrouter/deepseek/deepseek-v4.1-flash-1214",
    ]);
    const agGmail = makeProv("antigravity", "antigravity", ["gemini-helium"]);
    const agIcloud = makeProv("antigravity-icloud", "antigravity", ["gemini-helium"]);
    const bridgeBuckets: BridgePoolBucketStatus[] = [
      {
        id: "antigravity:gemini",
        seat: "antigravity",
        providerInstanceId: "antigravity",
        funding: "F2",
        remainingPercent: 85,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            usedPercent: 10,
            resetsAt: "2026-12-23T01:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            usedPercent: 15,
            resetsAt: "2026-12-26T20:00:00.000Z",
          },
        ],
      },
      {
        id: "antigravity-icloud:gemini",
        seat: "antigravity-icloud",
        providerInstanceId: "antigravity-icloud",
        funding: "F2",
        remainingPercent: 45,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            usedPercent: 20,
            resetsAt: "2026-12-23T01:00:00.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            usedPercent: 55,
            resetsAt: "2026-12-26T20:00:00.000Z",
          },
        ],
      },
      {
        id: "commandcode-goat",
        seat: "commandcode-goat",
        providerInstanceId: "commandcode",
        t3Instance: "opencode",
        models: ["commandcode/deepseek/deepseek-v4.1-flash"],
        funding: "F1",
        remainingPercent: 40,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            usedPercent: 0,
            resetsAt: "2026-12-23T02:00:00.000Z",
          },
          { id: "weekly", kind: "weekly", usedPercent: 60, resetsAt: "2026-12-27T00:00:00.000Z" },
        ],
      },
      {
        id: "openrouter",
        seat: "openrouter",
        providerInstanceId: "openrouter",
        funding: "F3",
        chargeType: "usage_metered",
        remainingPercent: 99,
      },
    ];
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoFallbackLimitedThreads: true,
      providerInstances: Object.fromEntries(
        [omp, opencode, agGmail, agIcloud].map(({ instanceId, driver }) => [
          instanceId,
          { driver, enabled: true, config: {} },
        ]),
      ),
      fallbackModelSelections: [
        { instanceId: agIcloud.instanceId, model: "gemini-helium" },
        { instanceId: opencode.instanceId, model: "commandcode/deepseek/deepseek-v4.1-flash" },
        { instanceId: agGmail.instanceId, model: "gemini-helium" },
        { instanceId: opencode.instanceId, model: "openrouter/deepseek/deepseek-v4.1-flash-1214" },
      ],
    };
    // Gmail Helium (85%) beats iCloud Helium (45%) and Command Code (40%) despite being listed later,
    // and beats OpenRouter (99% F3 prepaid) because subscriptions precede paid API credits.
    const first = resolveUsageLimitFallbackSelection({
      current: { instanceId: omp.instanceId, model: "cline-pass/deepseek-v4.1-flash-1214" },
      providers: [omp, opencode, agGmail, agIcloud],
      settings,
      bridgeBuckets,
      now,
    });
    expect(first?.selection).toEqual({
      instanceId: agGmail.instanceId,
      model: "gemini-helium",
    });

    // Once subscriptions are exhausted, OpenCode fails over across prefixes to OpenRouter DeepSeek.
    const exhaustedSubs: BridgePoolBucketStatus[] = bridgeBuckets.map((b) =>
      b.id === "openrouter" ? b : { ...b, remainingPercent: 0 },
    );
    const paidFallback = resolveUsageLimitFallbackSelection({
      current: {
        instanceId: opencode.instanceId,
        model: "commandcode/deepseek/deepseek-v4.1-flash",
      },
      providers: [omp, opencode, agGmail, agIcloud],
      settings,
      bridgeBuckets: exhaustedSubs,
      excludedInstanceIds: new Set([opencode.instanceId, omp.instanceId]),
      now,
    });
    expect(paidFallback?.selection).toEqual({
      instanceId: opencode.instanceId,
      model: "openrouter/deepseek/deepseek-v4.1-flash-1214",
    });
  });
});

describe("the chain computed for each turn", () => {
  const now = Date.parse("2026-12-24T22:00:00.000Z");
  const seat = (id: string, driver: string, models: readonly string[]): ServerProvider =>
    provider({
      driver: ProviderDriverKind.make(driver),
      instanceId: ProviderInstanceId.make(id),
      displayName: id,
      checkedAt: "2026-12-24T21:59:00.000Z",
      models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    });
  const zen = "opencode/deepseek-v4.1-flash-free";
  const pass = "cline-pass/deepseek-v4.1-flash-1214";
  const helium = "gemini-helium";
  const providers = [
    seat("opencode", "opencode", [zen]),
    seat("omp", "acpRegistry", [pass, "cline-pass/claude-opus-5-5"]),
    seat("antigravity", "antigravity", [helium, "claude-sonnet-5-5"]),
    seat("antigravity-icloud", "antigravity", [helium]),
    seat("claude-icloud", "claudeAgent", ["claude-sonnet-5-6"]),
    seat("codex-cornell", "codex", ["gpt-6.2-sol"]),
  ];
  type Route = readonly [
    instanceId: string,
    model: string,
    extra?: Partial<BridgePoolBucketStatus>,
  ];
  const pool = (...routes: readonly Route[]): readonly BridgePoolBucketStatus[] =>
    routes.map(([providerInstanceId, model, extra], rank) => ({
      id: `${providerInstanceId}:${rank}`,
      seat: `seat-${rank}`,
      models: [model],
      funding: "F1",
      status: "available",
      remainingPercent: 80,
      routes: [{ family: "low-cost", rank, providerInstanceId, model }],
      ...extra,
    }));
  // A stale saved list, to show that it is never read.
  const settings = {
    autoFallbackLimitedThreads: true,
    providerInstances: Object.fromEntries(
      providers.map(({ instanceId, driver }) => [
        instanceId,
        { driver, enabled: true, config: {} },
      ]),
    ),
    fallbackModelSelections: [{ instanceId: "opencode", model: zen }],
    fallbackModelSelection: { instanceId: "opencode", model: zen },
  } as unknown as ServerSettings;
  const next = (
    instanceId: string,
    model: string,
    bridgeBuckets: readonly BridgePoolBucketStatus[],
    failures?: readonly FailedRoute[],
  ) =>
    resolveUsageLimitFallbackSelectionWithTrace({
      current: { instanceId: ProviderInstanceId.make(instanceId), model },
      providers,
      settings,
      now,
      bridgeBuckets,
      lane: "batch",
      ...(failures === undefined ? {} : { failures }),
    });
  const all = pool(["omp", pass], ["antigravity", helium], ["antigravity-icloud", helium]);

  it("takes the pool's best route and ignores the saved list", () => {
    expect(next("opencode", zen, all).resolution).toMatchObject({
      tier: "chain",
      selection: { instanceId: "omp", model: pass },
    });
  });

  it("treats two harnesses on one model as one route when the model itself is down", () => {
    const down = [{ instanceId: "opencode", model: zen, scope: "upstream" }] as const;
    const { resolution, trace } = next("opencode", zen, all, down);
    expect(resolution?.selection).toMatchObject({ instanceId: "antigravity", model: helium });
    expect(trace.skipped).toContainEqual(
      expect.objectContaining({ instanceId: "omp", reason: "same_failure" }),
    );
  });

  it("uses a second account after a quota wall, but not after the model goes down", () => {
    const route = { instanceId: "antigravity", model: helium } as const;
    expect(
      next("antigravity", helium, all, [{ ...route, scope: "quota" }]).resolution?.selection,
    ).toMatchObject({ instanceId: "antigravity-icloud" });
    expect(
      next("antigravity", helium, all, [{ ...route, scope: "upstream" }]).resolution?.selection,
    ).toMatchObject({ instanceId: "omp" });
  });

  it("switches a picked model's account, never the model", () => {
    const pick = (instanceId: string, model: string) =>
      resolveUsageLimitFallbackSelectionWithTrace({
        current: { instanceId: ProviderInstanceId.make(instanceId), model, pinned: true },
        providers,
        settings,
        now,
        bridgeBuckets: all,
      }).resolution?.selection;
    expect(pick("antigravity", helium)).toEqual({
      instanceId: "antigravity-icloud",
      model: helium,
      pinned: true,
    });
    // Nothing else here has it, so nothing else takes the turn.
    expect(pick("opencode", zen)).toBeUndefined();
  });

  it("answers for another machine from its own sign-ins only", () => {
    const sonnet = {
      instanceId: ProviderInstanceId.make("claude-gmail"),
      model: "claude-sonnet-5-6",
    };
    const claude = (id: string, change: Partial<ServerProvider>) => ({
      ...seat(id, "claudeAgent", [sonnet.model]),
      ...change,
    });
    const spent: Partial<ServerProvider> = {
      usageLimits: {
        checkedAt: "2026-12-24T21:59:00.000Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: "2026-12-26T20:00:00.000Z",
          },
        ],
      },
    };
    const signedOut: Partial<ServerProvider> = {
      status: "error",
      auth: { status: "unauthenticated" },
    };
    const ask = (icloud: Partial<ServerProvider>) => {
      const here = [claude("claude-gmail", spent), claude("claude-icloud", icloud)];
      return liveSeatForModel({
        selection: sonnet,
        providers: here,
        settings: {
          ...settings,
          providerInstances: Object.fromEntries(
            here.map(({ instanceId, driver }) => [
              instanceId,
              { driver, enabled: true, config: {} },
            ]),
          ),
        } as unknown as ServerSettings,
        now,
      });
    };
    expect(ask(signedOut)).toBeNull();
    expect(ask({})).toMatchObject({ instanceId: "claude-icloud", model: sonnet.model });
  });

  it("knows a spent, held or signed-out seat before a turn is sent to it", () => {
    const down = (change: Partial<ServerProvider>, bucket: Partial<BridgePoolBucketStatus> = {}) =>
      isSeatDown({
        selection: { instanceId: ProviderInstanceId.make("antigravity"), model: helium },
        provider: { ...seat("antigravity", "antigravity", [helium]), ...change },
        now,
        bridgeBuckets: pool([
          "antigravity",
          helium,
          { providerInstanceId: "antigravity", ...bucket },
        ]),
      });
    expect(down({})).toBe(false);
    expect(down({}, { remainingPercent: 0 })).toBe(true);
    expect(down({}, { t3CooldownUntil: "2026-12-25T20:00:00.000Z" })).toBe(true);
    expect(down({ auth: { status: "unauthenticated" } })).toBe(true);
    // A paid wallet is the user's own choice to spend, not a dead seat.
    expect(down({}, { funding: "F3" })).toBe(false);
  });

  it("keeps a workhorse thread on a workhorse model when one is free", () => {
    const bridgeBuckets = pool(["omp", pass], ["antigravity", helium]).map((bucket) => ({
      ...bucket,
      routes: bucket.routes!.map((route) => ({ ...route, family: "workhorse" as const })),
    }));
    expect(next("codex-cornell", "gpt-6.2-sol", bridgeBuckets).resolution?.selection).toMatchObject(
      {
        instanceId: "antigravity",
      },
    );
    expect(
      next("codex-cornell", "gpt-6.2-sol", bridgeBuckets.slice(0, 1)).resolution?.selection,
    ).toMatchObject({ instanceId: "omp" });
  });

  it("sees a spent account behind a harness that still reads available", () => {
    const current = { instanceId: ProviderInstanceId.make("omp"), model: pass };
    const start = (left: number) => {
      // The harness itself always reads available; the pass it carries is what runs out.
      const bridgeBuckets = [
        { id: "omp", seat: "omp", providerInstanceId: "omp", models: ["*"], status: "available" },
        { id: "clinepass", seat: "clinepass", models: [pass], remainingPercent: left },
        ...pool(["antigravity", helium]),
      ];
      const provider = providers.find((entry) => entry.instanceId === current.instanceId);
      return isSeatDown({ selection: current, provider, now, bridgeBuckets })
        ? resolveUsageLimitFallbackSelection({ current, providers, settings, now, bridgeBuckets })
            ?.selection
        : current;
    };
    expect(start(20)).toMatchObject({ instanceId: "omp" });
    expect(start(0)).toMatchObject({ instanceId: "antigravity", model: helium });
  });

  it("brings a refilled seat back from the reading alone", () => {
    const spent = { remainingPercent: 0, routes: [] };
    const reading = (left: Partial<BridgePoolBucketStatus>) => [
      ...pool(["antigravity", helium, left]),
      ...pool(["opencode", zen]),
    ];
    expect(next("opencode", zen, reading(spent)).resolution).toBeNull();
    expect(next("opencode", zen, reading({})).resolution?.selection).toMatchObject({
      instanceId: "antigravity",
    });
  });

  it("never lets a ranking past the floors", () => {
    const reasons = (...routes: readonly Route[]) => {
      const { resolution, trace } = next("opencode", zen, pool(...routes));
      expect(resolution).toBeNull();
      return trace.skipped.map(({ reason }) => reason);
    };
    expect(reasons(["claude-icloud", "claude-sonnet-5-6"])).toEqual(["claude_only_from_claude"]);
    expect(reasons(["antigravity", "claude-sonnet-5-5"])).toEqual(["claude_only_from_claude"]);
    expect(reasons(["omp", pass, { funding: "F3" }])).toEqual(["bridge_paid_bucket"]);
    expect(
      reasons(["codex-cornell", "gpt-6.2-sol", { t3CooldownUntil: "2027-01-31T23:59:00.000Z" }]),
    ).toEqual(["bridge_cooldown"]);
    expect(reasons(["omp", "cline-pass/claude-opus-5-5"])).toEqual(["above_tier"]);
    expect(reasons(["antigravity", "subq-savant-1.4"])).toEqual(["named_use_only"]);
  });

  it("lets a Claude thread reach Claude through another account", () => {
    const viaGoogle = pool(["antigravity", "claude-sonnet-5-5"]).map((bucket) => ({
      ...bucket,
      routes: bucket.routes!.map((route) => ({ ...route, family: "workhorse" as const })),
    }));
    expect(next("claude-icloud", "claude-sonnet-5-6", viaGoogle).resolution?.selection).toEqual({
      instanceId: "antigravity",
      model: "claude-sonnet-5-5",
    });
  });

  it("tries an unproven route only after every proven one", () => {
    const held = pool(["antigravity", helium]).map((bucket) => ({
      ...bucket,
      blockers: [{ gate: "G7", summary: "cooldown" }],
      routes: bucket.routes!.map((route) => ({ ...route, unproven: true })),
    }));
    const rest = pool(["antigravity-icloud", helium], ["omp", pass]).slice(1);
    expect(next("opencode", zen, [...held, ...rest]).resolution?.selection.instanceId).toBe("omp");
    expect(next("opencode", zen, held).resolution?.selection.instanceId).toBe("antigravity");
  });
});
