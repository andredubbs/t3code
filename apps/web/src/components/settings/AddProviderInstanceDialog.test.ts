import { describe, expect, it } from "vite-plus/test";

import { resolveWizardNavigation } from "./AddProviderInstanceDialog.logic";

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });

  it("blocks Next while the label names a plan instead of an account", () => {
    expect(
      resolveWizardNavigation(1, 2, 3, {
        instanceIdError: null,
        identityError: "Freed names a plan or harness, not the account.",
      }),
    ).toEqual({
      kind: "blocked",
      step: 1,
      error: "Freed names a plan or harness, not the account.",
    });
  });
});
