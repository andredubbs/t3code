import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceIdentity,
} from "./providerInstanceDisplay.ts";

const snapshot = (input: { instanceId: string; driver: string; displayName?: string }) => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
});

describe("resolveProviderInstanceIdentity", () => {
  it("keeps an explicit account label even when it equals the provider name", () => {
    for (const input of [
      { instanceId: "codex_pool", driver: "codex", displayName: "Codex" },
      { instanceId: "claudeAgent_school", driver: "claudeAgent", displayName: "Claude Code" },
    ]) {
      const identity = resolveProviderInstanceIdentity(snapshot(input));
      expect(identity.accountLabel).toBe(input.displayName);
      expect(identity.providerLabelConfigured).toBe(true);
    }
  });

  it("keeps an account label that tells two accounts on one provider apart", () => {
    const identity = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "codex-freed", driver: "codex", displayName: "Codex — Gmail" }),
    );

    expect(identity).toEqual({
      providerName: "Codex",
      harnessName: "Codex",
      accountLabel: "Codex — Gmail",
      providerLabelConfigured: true,
    });
  });

  it("never synthesizes an account label from the routing instance id", () => {
    // `codex-freed` is routing identity; "Codex Freed" was a misleading generated account name.
    const codexFreed = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "codex-freed", driver: "codex" }),
    );
    expect(codexFreed.accountLabel).toBe("Codex");
    expect(codexFreed.accountLabel).not.toBe("Codex Freed");

    const unnamedPool = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "codex_pool", driver: "codex", displayName: "Codex" }),
    );
    expect(unnamedPool.accountLabel).toBe("Codex");

    const claude = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "claudeAgent_school", driver: "claudeAgent" }),
    );
    expect(claude.accountLabel).toBe("Claude Code");

    const duplicate = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "antigravity_2", driver: "antigravity", displayName: "Antigravity" }),
    );
    expect(duplicate.accountLabel).toBe("Antigravity 2");

    const namedFreed = resolveProviderInstanceIdentity(
      snapshot({
        instanceId: "antigravity_freed",
        driver: "antigravity",
        displayName: "Antigravity",
      }),
    );
    expect(namedFreed.accountLabel).toBe("Antigravity");
    expect(namedFreed.accountLabel).not.toContain("Freed");
  });

  it("falls back to the provider name for unknown drivers, not the instance id", () => {
    const identity = resolveProviderInstanceIdentity(
      snapshot({ instanceId: "custom_account", driver: "mystery-driver" }),
    );
    expect(identity.providerName).toBe("Mystery Driver");
    expect(identity.accountLabel).toBe("Mystery Driver");
  });

  it("trims an explicit account label and ignores a blank one", () => {
    expect(
      resolveProviderInstanceDisplayName(
        snapshot({ instanceId: "codex-gmail", driver: "codex", displayName: "  Codex — Gmail " }),
      ),
    ).toBe("Codex — Gmail");
    expect(
      resolveProviderInstanceDisplayName(
        snapshot({ instanceId: "codex-gmail", driver: "codex", displayName: "   " }),
      ),
    ).toBe("Codex");
  });
});
