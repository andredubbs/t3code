import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateAutomaticMove,
  evaluateHostPressure,
  exactRouteMatches,
  hasConnectorParity,
  isHeldProviderInstance,
  pickWorkLaunchHost,
  preservesBillingTier,
  type WorkPlacementHost,
  type WorkPlacementProject,
} from "./workPlacement.ts";

const NOW = Date.parse("2026-12-25T02:00:00Z");
const PRO = "024cd91a-9366-437d-9283-8928d9a87bda" as EnvironmentId;
const AIR = "air" as EnvironmentId;
const VPS = "vps" as EnvironmentId;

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

describe("host pressure calibration and hysteresis", () => {
  it("ignores single-window heavy build spikes", () => {
    expect(
      evaluateHostPressure({
        loadPerCpu: 4.6,
        commitP95Ms: 55,
        diskFreeBytes: 60 * 1024 ** 3,
        diskFreePct: 10,
        consecutiveHotWindows: 1,
      }).starved,
    ).toBe(false);
    expect(
      evaluateHostPressure({
        loadPerCpu: 4.6,
        commitP95Ms: 300,
        consecutiveHotWindows: 1,
      }).starved,
    ).toBe(false);
  });

  it("flags sustained CPU/SQL starvation and low disk, and holds until hysteresis clears", () => {
    expect(
      evaluateHostPressure({
        loadPerCpu: 17.86,
        commitP95Ms: 2428,
        consecutiveHotWindows: 2,
      }).starved,
    ).toBe(true);
    expect(
      evaluateHostPressure({
        diskFreeBytes: 11.7 * 1024 ** 3,
        diskFreePct: 0.6,
      }).starved,
    ).toBe(true);
    // Single healthy window stays recovering (anti-thrash stickiness)
    expect(
      evaluateHostPressure({
        loadPerCpu: 1.5,
        commitP95Ms: 20,
        diskFreeBytes: 40 * 1024 ** 3,
        diskFreePct: 5,
        consecutiveHealthyWindows: 1,
        wasStarved: true,
      }).starved,
    ).toBe(true);
    // Two consecutive healthy windows clear starvation
    expect(
      evaluateHostPressure({
        loadPerCpu: 1.5,
        commitP95Ms: 20,
        diskFreeBytes: 40 * 1024 ** 3,
        diskFreePct: 5,
        consecutiveHealthyWindows: 2,
        wasStarved: true,
      }).starved,
    ).toBe(false);
  });
});

describe("unified Work + Earshot placement", () => {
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

  it("moves Earshot launch off Pro when Pro is draining or under sustained pressure", () => {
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
        now: NOW,
      });
      expect(picked.ok).toBe(true);
      if (picked.ok) {
        expect(picked.host.environmentId).toBe(AIR);
        expect(picked.route.provider.instanceId).toBe("claude-personal");
        expect(picked.reason).toContain("preferred host unavailable");
      }
    }
  });

  it("enforces hard boundaries: no Cline Pass -> free OpenCode, no Opus -> API credits, no Cornell", () => {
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
      }),
    ).toBe(false);

    const cornell = makeProvider({
      instanceId: "codex-cornell" as ProviderInstanceId,
      driver: "codex" as ProviderDriverKind,
      displayName: "Codex — cornell",
      auth: { status: "authenticated", email: "af679@cornell.edu", label: "Plus" },
    });
    expect(isHeldProviderInstance(cornell)).toBe(true);
    expect(hasConnectorParity("vps-hub-v1", "vps-hub-v1", true)).toBe(true);
    expect(hasConnectorParity("vps-hub-v1", "local-only", true)).toBe(false);
    expect(
      exactRouteMatches([clinePass], [freeOpenCode], {
        instanceId: "omp" as ProviderInstanceId,
        model: "cline-pass/deepseek-v4.1-flash-1214",
        pinned: true,
      }),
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
      now: NOW,
    });
    expect(decision.action).toBe("switch_seat");
    if (decision.action === "switch_seat") {
      expect(decision.providerInstanceId).toBe("claude-personal");
      expect(decision.startCleanSession).toBe(true);
    }
  });

  it("moves across hosts when the host itself is draining and preserves local tie checks", () => {
    const base = {
      sourceLabel: "Pro",
      sourceBlockedReason: "restarting for an update",
      sourceHostBlocked: true,
      sourceProviders: [makeProvider()],
      sourceConnectorHubKey: "vps-hub-v1",
      modelSelection: {
        instanceId: "claude-main" as ProviderInstanceId,
        model: "claude-opus-5-6",
        pinned: false,
      },
      peerOptions: [
        {
          environmentId: AIR,
          label: "Air",
          projectId: "proj-air" as ProjectId,
          reason: null,
          providers: [claudePersonal()],
          settings: settingsWith({ "claude-personal": { driver: "claudeAgent", enabled: true } }),
          connectorHubKey: "vps-hub-v1",
        },
      ],
      isActiveTurn: false,
      now: NOW,
    };
    const move = evaluateAutomaticMove({ ...base, draftText: "keep this draft" });
    expect(move.action).toBe("move");
    if (move.action === "move") {
      expect(move.targetEnvironmentId).toBe(AIR);
      expect(move.reviewedMove.modelSelection.instanceId).toBe("claude-personal");
      expect(move.reviewedMove.draftText).toBe("keep this draft");
    }
    expect(evaluateAutomaticMove({ ...base, hasActiveTerminal: true }).action).toBe("tied");
    expect(
      evaluateAutomaticMove({
        ...base,
        peerOptions: [{ ...base.peerOptions[0]!, connectorHubKey: "mismatch" }],
      }).action,
    ).toBe("waiting");
  });
});
