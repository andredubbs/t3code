import { describe, expect, it } from "vite-plus/test";

import { ProviderDriverKind } from "./providerInstance.ts";
import {
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_HARNESS_NAMES,
  PROVIDER_IDENTITIES,
  humanizeProviderSlug,
  isProviderDefaultDisplayName,
  providerDisplayName,
  providerHarnessName,
  providerIdentity,
} from "./providerIdentity.ts";

describe("provider identity", () => {
  it("gives every provider a unique, readable UI name and harness name", () => {
    const displayNames = PROVIDER_IDENTITIES.map((identity) => identity.displayName);
    const harnessNames = PROVIDER_IDENTITIES.map((identity) => identity.harnessName);

    expect(new Set(displayNames).size).toBe(displayNames.length);
    expect(new Set(harnessNames).size).toBe(harnessNames.length);
    for (const identity of PROVIDER_IDENTITIES) {
      expect(identity.displayName).toBe(identity.displayName.trim());
      expect(identity.displayName.length).toBeGreaterThan(0);
      expect(identity.harnessName).toBe(identity.harnessName.trim());
      expect(identity.harnessName.length).toBeGreaterThan(0);
    }
  });

  it("derives the provider display and harness maps from the same definitions", () => {
    for (const identity of PROVIDER_IDENTITIES) {
      expect(PROVIDER_DISPLAY_NAMES[identity.driverKind]).toBe(identity.displayName);
      expect(PROVIDER_HARNESS_NAMES[identity.driverKind]).toBe(identity.harnessName);
      expect(providerDisplayName(identity.driverKind)).toBe(identity.displayName);
      expect(providerHarnessName(identity.driverKind)).toBe(identity.harnessName);
    }
    expect(Object.keys(PROVIDER_DISPLAY_NAMES).sort()).toEqual(
      PROVIDER_IDENTITIES.map((identity) => identity.driverKind).sort(),
    );
  });

  it("uses the official provider product names rather than a model or shorthand label", () => {
    expect(providerDisplayName("claudeAgent")).toBe("Claude Code");
    expect(providerDisplayName("cursor")).toBe("Grok Build");
    expect(providerDisplayName("grok")).toBe("Grok Build (legacy ACP)");
    expect(providerDisplayName("codex")).toBe("Codex");
    // "Claude" is a model family abbreviation, not the provider's product name.
    expect(isProviderDefaultDisplayName("claudeAgent", "Claude")).toBe(false);
    expect(isProviderDefaultDisplayName("claudeAgent", "Claude Code")).toBe(true);
  });

  it("humanizes unknown driver slugs and keeps their harness slug", () => {
    const unknown = ProviderDriverKind.make("mystery-driver");
    expect(providerIdentity(unknown)).toBeUndefined();
    expect(providerDisplayName(unknown)).toBe("Mystery Driver");
    expect(providerHarnessName(unknown)).toBe("mystery-driver");
    expect(humanizeProviderSlug("mysteryDriver")).toBe("Mystery Driver");
  });

  it("distinguishes a provider's own name from an account label", () => {
    expect(isProviderDefaultDisplayName("codex", "Codex")).toBe(true);
    expect(isProviderDefaultDisplayName("codex", "  codex ")).toBe(true);
    expect(isProviderDefaultDisplayName("codex", "Codex — Gmail")).toBe(false);
    expect(isProviderDefaultDisplayName("codex", "Codex Freed")).toBe(false);
  });
});
