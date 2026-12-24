import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { providerModelKey, sortProviderModelItems } from "@t3tools/client-runtime/model-ordering";

const item = (instance: string, slug: string) => ({
  instanceId: ProviderInstanceId.make(instance),
  slug,
});

describe("sortProviderModelItems", () => {
  const items = [
    item("claude", "claude-opus-5-5"),
    item("codex", "gpt-6.3-astra"),
    item("agy", "gemini-4-neon"),
    item("muse", "muse-ember-1.1"),
  ];

  it("keeps instance then catalog order without a model order", () => {
    const sorted = sortProviderModelItems(items, {
      instanceOrder: ["agy", "claude", "codex", "muse"].map((id) => ProviderInstanceId.make(id)),
    });
    expect(sorted.map((entry) => entry.slug)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "gpt-6.3-astra",
      "muse-ember-1.1",
    ]);
  });

  it("shows models in the order of the given keys, ahead of instance order", () => {
    const sorted = sortProviderModelItems(items, {
      instanceOrder: ["agy", "claude", "codex", "muse"].map((id) => ProviderInstanceId.make(id)),
      modelKeyOrder: [
        providerModelKey(ProviderInstanceId.make("codex"), "gpt-6.3-astra"),
        providerModelKey(ProviderInstanceId.make("muse"), "muse-ember-1.1"),
        providerModelKey(ProviderInstanceId.make("agy"), "gemini-4-neon"),
      ],
    });
    // A model missing from the keys follows those that are listed.
    expect(sorted.map((entry) => entry.slug)).toEqual([
      "gpt-6.3-astra",
      "muse-ember-1.1",
      "gemini-4-neon",
      "claude-opus-5-5",
    ]);
  });
});
