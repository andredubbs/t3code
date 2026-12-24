import { describe, expect, it } from "vite-plus/test";

import { providerDisplayName, providerHarnessName } from "@t3tools/contracts/providerIdentity";

import { providerClients } from "./providerClients.ts";

describe("provider client labels", () => {
  it("uses the canonical provider display name in every provider definition", () => {
    for (const definition of providerClients.definitions) {
      expect(definition.label).toBe(providerDisplayName(definition.driverKind));
      expect(providerHarnessName(definition.driverKind).length).toBeGreaterThan(0);
    }
  });

  it("does not give two providers the same label", () => {
    const labels = providerClients.definitions.map((definition) => definition.label);
    expect(new Set(labels).size).toBe(labels.length);
  });
});
