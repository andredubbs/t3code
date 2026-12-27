import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_EMPTY_POLICY,
  evaluateAutomaticMove,
  evaluateHostPressure,
  exactRouteMatches,
  hasConnectorParity,
  isHeldProviderInstance,
  isRegenerableIgnoredPath,
  mergePolicyWithLimits,
  normalizeRepoRelativeText,
  pickWorkLaunchHost,
  preservesBillingTier,
  threadLocalTieReason,
  type PlacementPolicy,
  type WorkPlacementHost,
  type WorkPlacementProject,
} from "./workPlacement.ts";

const NOW = Date.parse("2026-12-25T02:00:00Z");
const PRO = "024cd91a-9366-437d-9283-8928d9a87bda" as EnvironmentId;
const AIR = "air" as EnvironmentId;
const VPS = "vps" as EnvironmentId;

const TEST_POLICY: PlacementPolicy = mergePolicyWithLimits(
  {
    schema: "estate-placement-policy/v1",
    authority: { role: "vps", url: "https://stinkers-vps.tail8c968a.ts.net:8445", timeoutMs: 3000, decisionTtlMs: 30000 },
    preferredHome: { environmentId: PRO, label: "Pro", projectKind: "scratch", modelPreference: "opus-low", effort: "low" },
    heldLimitIds: ["cornell-chatgpt-reserved"],
    heldPatterns: [],
    billingBoundaries: {
      denyFreeDowngradePrefixes: ["cline-pass/deepseek-"],
      freeModelSuffix: "-free",
      denyApiCreditLimitIds: ["no-fable-opus-on-api"],
      denyApiCreditModels: ["opus", "fable"],
      denyApiCreditInstancePatterns: ["api_credit", "api-credit", "anthropic-credits"],
      connectorParityDrivers: ["claudeAgent"],
    },
    pressureThresholds: {
      starvedLoadPerCpu: 4.0,
      starvedCommitP95Ms: 250,
      starvedConsecutiveWindows: 2,
      starvedDiskFreeBytes: 15 * 1024 ** 3,
      starvedDiskFreePct: 2.0,
      recoverLoadPerCpu: 3.0,
      recoverCommitP95Ms: 150,
      recoverConsecutiveWindows: 2,
      recoverDiskFreeBytes: 18 * 1024 ** 3,
      recoverDiskFreePct: 2.0,
    },
  },
  {
    limits: [
      { id: "cornell-chatgpt-reserved", match: ["cornell|codex-cornell"] },
      { id: "no-fable-opus-on-api", match: ["opus", "fable"] },
    ],
  },
);

const makeProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: "claude-main" as ProviderInstanceId,
    driver: "claudeAgent" as ProviderDriverKind,
    displayName: "Claude Main",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: {
      status: "authenticated",
      email: "andrew.fuller1234@gmail.com",
      label: "Max",
      profileId: "claude-main",
    },
    models: [
      {
        slug: "claude-opus-5-6",
        name: "Claude Opus 5.6",
        isLegacy: false,
        isCustom: false,
        capabilities: null,
      },
    ],
    ...overrides,
  }) as ServerProvider;

const claudePersonal = (overrides: Partial<ServerProvider> = {}) =>
  makeProvider({
    instanceId: "claude-personal" as ProviderInstanceId,
    displayName: "Claude Personal",
    auth: {
      status: "authenticated",
      email: "andrew.fuller7@icloud.com",
      label: "Max",
      profileId: "claude-personal",
    },
    ...overrides,
  });

const settingsWith = (
  instances: Record<string, { driver: string; enabled: boolean }>,
  defaultSelection?: { instanceId: string; model: string },
): ServerSettings =>
  ({
    defaultModelSelection: defaultSelection
      ? { ...defaultSelection, pinned: false }
      : { instanceId: "claude-main", model: "claude-opus-5-6", pinned: false },
    fallbackModelSelections: [],
    providerInstances: instances,
    projectSettings: {},
    projectSettingsOverrides: {},
  }) as unknown as ServerSettings;

const scratchProject = (envId: EnvironmentId, id: string): WorkPlacementProject => ({
  environmentId: envId,
  projectId: id as ProjectId,
  title: "No project",
  workspaceRoot: "/Users/andrewfuller/.t3/scratch",
  isScratch: true,
});

describe("policy loading from limits.json", () => {
  it("loads held accounts and API-credit boundaries from data rather than code", () => {
    const cornell = makeProvider({
      instanceId: "codex-cornell" as ProviderInstanceId,
      driver: "codex" as ProviderDriverKind,
      displayName: "Codex — cornell",
      auth: { status: "authenticated", email: "af679@cornell.edu", label: "Plus" },
    });
    expect(isHeldProviderInstance(cornell, DEFAULT_EMPTY_POLICY)).toBe(false);
    expect(isHeldProviderInstance(cornell, TEST_POLICY)).toBe(true);
    expect(TEST_POLICY.preferredHome.effort).toBe("low");
  });
});

describe("host pressure calibration and hysteresis", () => {
  it("routes around sustained CPU overload when no database sample is available", () => {
    expect(evaluateHostPressure({ loadPerCpu: 5, load5PerCpu: 1 }, TEST_POLICY).starved).toBe(false);
    expect(evaluateHostPressure({ loadPerCpu: 5, load5PerCpu: 4.5 }, TEST_POLICY).starved).toBe(true);
    expect(
      evaluateHostPressure({ loadPerCpu: 2, load5PerCpu: 3.5, wasStarved: true }, TEST_POLICY).starved,
    ).toBe(true);
    expect(
      evaluateHostPressure({ loadPerCpu: 2, load5PerCpu: 2.5, wasStarved: true }, TEST_POLICY).starved,
    ).toBe(false);
    expect(evaluateHostPressure({ wasStarved: true }, TEST_POLICY).starved).toBe(true);
  });

  it("ignores single-window heavy build spikes", () => {
    expect(
      evaluateHostPressure(
        {
          loadPerCpu: 4.6,
          commitP95Ms: 55,
          diskFreeBytes: 60 * 1024 ** 3,
          diskFreePct: 10,
          consecutiveHotWindows: 1,
        },
        TEST_POLICY,
      ).starved,
    ).toBe(false);
    expect(
      evaluateHostPressure(
        { loadPerCpu: 4.6, commitP95Ms: 300, consecutiveHotWindows: 1 },
        TEST_POLICY,
      ).starved,
    ).toBe(false);
  });

  it("flags sustained CPU/SQL starvation and low disk, and holds until hysteresis clears", () => {
    expect(
      evaluateHostPressure(
        { loadPerCpu: 17.86, commitP95Ms: 2428, consecutiveHotWindows: 2 },
        TEST_POLICY,
      ).starved,
    ).toBe(true);
    expect(
      evaluateHostPressure({ diskFreeBytes: 11.7 * 1024 ** 3, diskFreePct: 0.6 }, TEST_POLICY)
        .starved,
    ).toBe(true);
    expect(
      evaluateHostPressure(
        {
          loadPerCpu: 1.5,
          commitP95Ms: 20,
          diskFreeBytes: 40 * 1024 ** 3,
          diskFreePct: 5,
          consecutiveHealthyWindows: 1,
          wasStarved: true,
        },
        TEST_POLICY,
      ).starved,
    ).toBe(true);
    expect(
      evaluateHostPressure(
        {
          loadPerCpu: 1.5,
          commitP95Ms: 20,
          diskFreeBytes: 40 * 1024 ** 3,
          diskFreePct: 5,
          consecutiveHealthyWindows: 2,
          wasStarved: true,
        },
        TEST_POLICY,
      ).starved,
    ).toBe(false);
  });
});

describe("unified policy-driven placement", () => {
  it("prefers Pro with No project and Opus (low) when Pro is healthy", () => {
    const proScratch = scratchProject(PRO, "pro-scratch");
    const airScratch = scratchProject(AIR, "air-scratch");
    const hosts: WorkPlacementHost[] = [
      {
        environmentId: PRO,
        label: "Pro",
        connected: true,
        health: { loadPerCpu: 1.0, commitP95Ms: 12, diskFreeBytes: 80 * 1024 ** 3, diskFreePct: 5 },
        providers: [makeProvider()],
        settings: settingsWith({ "claude-main": { driver: "claudeAgent", enabled: true } }),
      },
      {
        environmentId: AIR,
        label: "Air",
        connected: true,
        providers: [claudePersonal()],
        settings: settingsWith(
          { "claude-personal": { driver: "claudeAgent", enabled: true } },
          { instanceId: "claude-personal", model: "claude-opus-5-6" },
        ),
      },
    ];
    const picked = pickWorkLaunchHost({
      anchorProject: proScratch,
      projects: [proScratch, airScratch],
      hosts,
      preference: "opus-low",
      preferredHostId: PRO,
      policy: TEST_POLICY,
      now: NOW,
    });
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.host.environmentId).toBe(PRO);
      expect(picked.route.selection.options).toEqual([{ id: "effort", value: "low" }]);
      expect(picked.route.selection.pinned).toBe(false);
      expect(picked.reason).toContain("Lands on Pro");
    }
  });

  it("moves launch off Pro when Pro is draining or under sustained pressure", () => {
    const proScratch = scratchProject(PRO, "pro-scratch");
    const airScratch = scratchProject(AIR, "air-scratch");
    for (const badPro of [
      { draining: true },
      { health: { loadPerCpu: 17.86, commitP95Ms: 2428, consecutiveHotWindows: 2 } },
      { health: { diskFreeBytes: 11.7 * 1024 ** 3, diskFreePct: 0.6 } },
    ]) {
      const picked = pickWorkLaunchHost({
        anchorProject: proScratch,
        projects: [proScratch, airScratch],
        hosts: [
          {
            environmentId: PRO,
            label: "Pro",
            connected: true,
            ...badPro,
            providers: [makeProvider()],
            settings: settingsWith({ "claude-main": { driver: "claudeAgent", enabled: true } }),
          },
          {
            environmentId: AIR,
            label: "Air",
            connected: true,
            providers: [claudePersonal()],
            settings: settingsWith(
              { "claude-personal": { driver: "claudeAgent", enabled: true } },
              { instanceId: "claude-personal", model: "claude-opus-5-6" },
            ),
          },
        ],
        preference: "opus-low",
        preferredHostId: PRO,
        policy: TEST_POLICY,
        now: NOW,
      });
      expect(picked.ok).toBe(true);
      if (picked.ok) {
        expect(picked.host.environmentId).toBe(AIR);
        expect(picked.route.provider.instanceId).toBe("claude-personal");
      }
    }
  });

  it("enforces policy billing boundaries and connector parity", () => {
    const clinePass = makeProvider({
      instanceId: "omp" as ProviderInstanceId,
      driver: "omp" as ProviderDriverKind,
      displayName: "OMP",
      models: [
        {
          slug: "cline-pass/deepseek-v4.1-flash-1214",
          name: "DeepSeek Flash",
          isLegacy: false,
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const freeOpenCode = makeProvider({
      instanceId: "opencode" as ProviderInstanceId,
      driver: "opencode" as ProviderDriverKind,
      displayName: "OpenCode",
      models: [
        {
          slug: "opencode/deepseek-v4.1-flash-free",
          name: "DeepSeek Flash Free",
          isLegacy: false,
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    expect(
      preservesBillingTier({
        sourceProvider: clinePass,
        sourceModel: "cline-pass/deepseek-v4.1-flash-1214",
        candidateProvider: freeOpenCode,
        candidateModel: "opencode/deepseek-v4.1-flash-free",
        policy: TEST_POLICY,
      }),
    ).toBe(false);

    const apiCreditClaude = makeProvider({
      instanceId: "anthropic-credits" as ProviderInstanceId,
      displayName: "Claude API",
    });
    expect(
      preservesBillingTier({
        sourceProvider: makeProvider(),
        sourceModel: "claude-opus-5-6",
        candidateProvider: apiCreditClaude,
        candidateModel: "claude-opus-5-6",
        policy: TEST_POLICY,
      }),
    ).toBe(false);

    expect(hasConnectorParity("vps-hub-v1", "vps-hub-v1", true)).toBe(true);
    expect(hasConnectorParity("vps-hub-v1", "local-only", true)).toBe(false);
    expect(
      exactRouteMatches(
        [clinePass],
        [freeOpenCode],
        {
          instanceId: "omp" as ProviderInstanceId,
          model: "cline-pass/deepseek-v4.1-flash-1214",
          pinned: true,
        },
        TEST_POLICY,
      ),
    ).toBeNull();
  });

  it("switches to a healthy sibling seat in place before moving hosts", () => {
    const decision = evaluateAutomaticMove({
      sourceLabel: "Pro",
      sourceBlockedReason: "claude-main weekly limit exhausted",
      sourceHostBlocked: false,
      sourceProviders: [
        makeProvider({
          usageLimits: {
            checkedAt: new Date(NOW).toISOString(),
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: new Date(NOW + 86_400_000).toISOString(),
              },
            ],
          },
        }),
        claudePersonal(),
      ],
      sourceSettings: settingsWith({
        "claude-main": { driver: "claudeAgent", enabled: true },
        "claude-personal": { driver: "claudeAgent", enabled: true },
      }),
      sourceConnectorHubKey: "vps-hub-v1",
      modelSelection: {
        instanceId: "claude-main" as ProviderInstanceId,
        model: "claude-opus-5-6",
        pinned: false,
      },
      peerOptions: [
        {
          environmentId: VPS,
          label: "VPS",
          projectId: "proj-vps" as ProjectId,
          reason: null,
          providers: [claudePersonal()],
          settings: settingsWith({ "claude-personal": { driver: "claudeAgent", enabled: true } }),
          connectorHubKey: "vps-hub-v1",
        },
      ],
      isActiveTurn: false,
      policy: TEST_POLICY,
      now: NOW,
    });
    expect(decision.action).toBe("switch_seat");
    if (decision.action === "switch_seat") {
      expect(decision.providerInstanceId).toBe("claude-personal");
      expect(decision.startCleanSession).toBe(true);
    }
  });
});

describe("workspace portability helpers", () => {
  it("ignores regenerable build and cache folders when checking local ties", () => {
    expect(isRegenerableIgnoredPath("node_modules/")).toBe(true);
    expect(isRegenerableIgnoredPath("apps/web/.next/cache")).toBe(true);
    expect(isRegenerableIgnoredPath(".env.local")).toBe(false);

    expect(
      threadLocalTieReason({
        sourceLabel: "Pro",
        isActiveTurn: false,
        sourceInspection: {
          cwd: "/Users/andrewfuller/Work/repo",
          branch: "feat/move",
          changedPaths: ["src/index.ts"],
          moreChangedPaths: false,
          ignoredPaths: ["node_modules/", "dist/", ".DS_Store"],
          moreIgnoredPaths: false,
          otherCheckouts: ["/Users/andrewfuller/Work/other"],
          warning: null,
        },
      }),
    ).toBeNull();

    expect(
      threadLocalTieReason({
        sourceLabel: "Pro",
        isActiveTurn: false,
        sourceInspection: {
          cwd: "/Users/andrewfuller/Work/repo",
          branch: "feat/move",
          changedPaths: [],
          moreChangedPaths: false,
          ignoredPaths: ["node_modules/", ".env.local"],
          moreIgnoredPaths: false,
          otherCheckouts: [],
          warning: null,
        },
      }),
    ).toContain(".env.local");
  });

  it("rewrites absolute source checkout paths to repo-relative paths", () => {
    expect(
      normalizeRepoRelativeText(
        "Edited /Users/andrewfuller/Work/t3code/apps/server/src/foo.ts and /Users/andrewfuller/Work/t3code/README.md",
        "/Users/andrewfuller/Work/t3code",
      ),
    ).toBe("Edited apps/server/src/foo.ts and README.md");
  });

  it("lands a new project thread on a healthy host without the repo yet when Pro is draining", () => {
    const proProject: WorkPlacementProject = {
      environmentId: "pro" as EnvironmentId,
      projectId: "proj-pro" as ProjectId,
      title: "my-app",
      workspaceRoot: "/Users/andrewfuller/Projects/my-app",
      repositoryIdentity: "github.com/andredubbs/my-app",
    };
    const decision = pickWorkLaunchHost({
      anchorProject: proProject,
      projects: [proProject],
      hosts: [
        {
          environmentId: "pro" as EnvironmentId,
          label: "Pro",
          connected: true,
          draining: true,
          providers: [claudePersonal()],
          settings: settingsWith({
            "claude-personal": { driver: "claudeAgent", enabled: true },
          }),
        },
        {
          environmentId: "vps" as EnvironmentId,
          label: "VPS",
          connected: true,
          providers: [claudePersonal()],
          settings: settingsWith({
            "claude-personal": { driver: "claudeAgent", enabled: true },
          }),
        },
      ],
      preference: "opus-low",
      preferredHostId: "pro" as EnvironmentId,
      policy: TEST_POLICY,
      now: NOW,
    });
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.host.label).toBe("VPS");
      expect(decision.hydrateRepo).toBe(true);
      expect(decision.reason).toContain("will hydrate repo");
    }
  });
});
