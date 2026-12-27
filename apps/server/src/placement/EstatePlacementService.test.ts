import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

vi.mock("../policy/managedProviders.ts", () => ({}));

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  EstatePlacementService,
  makeEstatePlacementService,
} from "./EstatePlacementService.ts";

const makeTestLayer = (cachePath: string) =>
  Layer.effect(
    EstatePlacementService,
    makeEstatePlacementService({
      cachePath,
      policyPath: NodePath.join(NodePath.dirname(cachePath), "policy.json"),
      limitsPath: NodePath.join(NodePath.dirname(cachePath), "limits.json"),
    }),
  );

const mockSettings = Layer.succeed(
  ServerSettingsService.ServerSettingsService,
  {
    getSettings: Effect.succeed({
      defaultModelSelection: null,
      fallbackModelSelections: [],
      providerInstances: {},
      projectSettings: {},
      projectSettingsOverrides: {},
    }),
  } as unknown as ServerSettingsService.ServerSettingsService["Service"],
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("EstatePlacementService", () => {
  it("loads policy and returns identical held decisions that confirm cleanly", async () => {
    const tmpDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-placement-test-"));
    const cachePath = NodePath.join(tmpDir, "last-good.json");
    try {
      const program = Effect.gen(function* () {
        const placement = yield* EstatePlacementService;
        const first = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
        const second = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
        expect(first.landingLine).toBe(second.landingLine);
        expect(first.decisionId).not.toBe(second.decisionId);
        const confirmed = yield* placement.confirm({ decisionId: first.decisionId });
        expect(confirmed.landingLine).toBe(first.landingLine);
        expect(confirmed.changed).toBe(false);
      }).pipe(
        Effect.provide(
          makeTestLayer(cachePath).pipe(
            Layer.provide(mockSettings),
            Layer.provide(
              Layer.succeed(
                ServerEnvironment.ServerEnvironment,
                {
                  getEnvironmentId: Effect.succeed("cf5fc6c4-d041-4457-93eb-81085af40d05" as never),
                  getDescriptor: Effect.succeed({
                    environmentId: "cf5fc6c4-d041-4457-93eb-81085af40d05",
                    label: "VPS",
                  } as never),
                } as ServerEnvironment.ServerEnvironment["Service"],
              ),
            ),
          ),
        ),
      );

      await Effect.runPromise(program);
    } finally {
      NodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards from non-authority Macs to VPS authority and falls back to cache on blip", async () => {
    const tmpDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-placement-test-"));
    const cachePath = NodePath.join(tmpDir, "last-good.json");
    try {
      NodeFs.writeFileSync(
        NodePath.join(tmpDir, "policy.json"),
        JSON.stringify({
          authority: { role: "vps", environmentId: "cf5fc6c4-d041-4457-93eb-81085af40d05" },
        }),
      );
      const remoteDecision = {
        decisionId: "vps-dec-1",
        createdAt: "2026-12-25T03:30:00Z",
        expiresAt: "2026-12-25T03:30:30Z",
        source: "authority" as const,
        stale: false,
        action: "launch" as const,
        environmentId: "024cd91a-9366-437d-9283-8928d9a87bda",
        hostLabel: "Pro",
        projectId: "proj-scratch",
        modelSelection: null,
        startCleanSession: false,
        landingLine: "Lands on Pro / Claude Personal / Opus (low)",
        reason: null,
      };
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => remoteDecision,
      });
      vi.stubGlobal("fetch", fetchMock);

      const mockEnv = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        {
          getEnvironmentId: Effect.succeed("024cd91a-9366-437d-9283-8928d9a87bda" as never),
          getDescriptor: Effect.succeed({
            environmentId: "024cd91a-9366-437d-9283-8928d9a87bda",
            label: "Pro",
          } as never),
        } as ServerEnvironment.ServerEnvironment["Service"],
      );
      const mockPeers = Layer.succeed(
        PeerLinks.PeerLinks,
        {
          names: Effect.succeed([]),
          resolve: () =>
            Effect.succeed({
              url: "https://stinkers-vps.tail8c968a.ts.net:8445",
              token: "test-token",
              link: {},
              capabilities: {},
            }),
        } as unknown as PeerLinks.PeerLinks["Service"],
      );

      const program = Effect.gen(function* () {
        const placement = yield* EstatePlacementService;
        const live = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
        expect(live.source).toBe("authority");
        expect(live.stale).toBe(false);
        expect(live.landingLine).toBe("Lands on Pro / Claude Personal / Opus (low)");
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
          "https://stinkers-vps.tail8c968a.ts.net:8445/api/placement/decide",
        );

        // Simulate VPS blip -> must serve cached last-good answer marked stale.
        fetchMock.mockRejectedValueOnce(new Error("timeout"));
        const cached = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
        expect(cached.source).toBe("cache");
        expect(cached.stale).toBe(true);
        expect(cached.landingLine).toBe("Lands on Pro / Claude Personal / Opus (low)");
      }).pipe(
        Effect.provide(
          makeTestLayer(cachePath).pipe(
            Layer.provide(mockSettings),
            Layer.provide(mockEnv),
            Layer.provide(mockPeers),
          ),
        ),
      );

      await Effect.runPromise(program);
      expect(NodeFs.existsSync(cachePath)).toBe(true);
    } finally {
      NodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports draining=true in hostSnapshot while draining", async () => {
    const tmpDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-placement-test-"));
    const cachePath = NodePath.join(tmpDir, "last-good.json");
    try {
      const mockProjects = Layer.succeed(
        ProjectService.ProjectService,
        {
          snapshot: Effect.succeed({ projects: [] }),
        } as unknown as ProjectService.ProjectService["Service"],
      );
      const program = Effect.gen(function* () {
        const placement = yield* EstatePlacementService;
        expect((yield* placement.hostSnapshot()).draining).toBe(false);
        yield* placement.setDraining(true);
        expect((yield* placement.hostSnapshot()).draining).toBe(true);
        yield* placement.setDraining(false);
        expect((yield* placement.hostSnapshot()).draining).toBe(false);
      }).pipe(
        Effect.provide(
          makeTestLayer(cachePath).pipe(Layer.provide(mockSettings), Layer.provide(mockProjects)),
        ),
      );

      await Effect.runPromise(program);
    } finally {
      NodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prefers ServerSettings.newThreadHome and defaultModelSelection over policy fallback", async () => {
    const tmpDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-placement-test-"));
    const cachePath = NodePath.join(tmpDir, "last-good.json");
    try {
      const airSettings = Layer.succeed(
        ServerSettingsService.ServerSettingsService,
        {
          getSettings: Effect.succeed({
            newThreadHome: {
              environmentId: "e21e6594-c99d-41f1-8f78-006860103dca",
              projectId: "proj-air",
            },
            defaultModelSelection: {
              instanceId: "claude-personal",
              model: "claude-opus-5-6",
              options: [{ id: "effort", value: "medium" }],
              pinned: false,
            },
            fallbackModelSelections: [],
            providerInstances: {},
            projectSettings: {},
            projectSettingsOverrides: {},
          }),
        } as unknown as ServerSettingsService.ServerSettingsService["Service"],
      );
      const mockProjects = Layer.succeed(
        ProjectService.ProjectService,
        {
          snapshot: Effect.succeed({
            projects: [
              {
                id: "proj-air",
                title: "Air App",
                workspaceRoot: "/Users/andrewfuller/Projects/air-app",
                repositoryIdentity: null,
                archivedAt: null,
              },
            ],
          }),
        } as unknown as ProjectService.ProjectService["Service"],
      );
      const mockEnv = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        {
          getEnvironmentId: Effect.succeed("cf5fc6c4-d041-4457-93eb-81085af40d05" as never),
          getDescriptor: Effect.succeed({
            environmentId: "cf5fc6c4-d041-4457-93eb-81085af40d05",
            label: "VPS",
          } as never),
        } as ServerEnvironment.ServerEnvironment["Service"],
      );
      const program = Effect.gen(function* () {
        const placement = yield* EstatePlacementService;
        const decision = yield* placement.decide({ kind: "launch" });
        expect(decision.projectId).toBe("proj-air");
        expect(decision.landingLine).toContain("Opus (medium)");
      }).pipe(
        Effect.provide(
          makeTestLayer(cachePath).pipe(
            Layer.provide(airSettings),
            Layer.provide(mockProjects),
            Layer.provide(mockEnv),
          ),
        ),
      );
      await Effect.runPromise(program);
    } finally {
      NodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
