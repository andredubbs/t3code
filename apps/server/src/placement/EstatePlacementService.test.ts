import { describe, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

vi.mock("../policy/managedProviders.ts", () => ({}));

import * as ServerSettingsService from "../serverSettings.ts";
import { EstatePlacementService, layer as placementLayer } from "./EstatePlacementService.ts";

describe("EstatePlacementService", () => {
  it("loads policy and returns identical held decisions that confirm cleanly", async () => {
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

    const program = Effect.gen(function* () {
      const placement = yield* EstatePlacementService;
      const first = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
      const second = yield* placement.decide({ kind: "launch", modelPreference: "opus-low" });
      expect(first.landingLine).toBe(second.landingLine);
      expect(first.decisionId).not.toBe(second.decisionId);
      const confirmed = yield* placement.confirm({ decisionId: first.decisionId });
      expect(confirmed.landingLine).toBe(first.landingLine);
      expect(confirmed.changed).toBe(false);
    }).pipe(Effect.provide(placementLayer.pipe(Layer.provide(mockSettings))));

    await Effect.runPromise(program);
  });
});
