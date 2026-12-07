import { assert, it } from "@effect/vitest";

import { isOpenCodeAccountCap } from "./accountCap.ts";

it("treats OpenCode account caps as usage limits", () => {
  // Recorded from a Zen free model on 2026-12-07.
  assert.isTrue(
    isOpenCodeAccountCap(
      "provider.free-limit",
      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
    ),
  );
  assert.isTrue(isOpenCodeAccountCap("provider.unknown", "Workspace usage limit reached."));
  assert.isTrue(isOpenCodeAccountCap(undefined, "Spend limit exhausted for this workspace"));
  assert.isFalse(isOpenCodeAccountCap("provider.unknown", "Model is overloaded"));
});
