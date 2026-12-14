import { assert, it } from "@effect/vitest";
import { temporaryProviderFailure } from "./ProviderTurnStartService.ts";

it.each([
  "AcpProcessExitedError",
  "CodexAppServerTransportError",
  "ProviderAdapterThreadInUseError",
])("paces a wrapped %s instead of forking a native session", (tag) => {
  assert.isTrue(temporaryProviderFailure({ cause: { _tag: tag } }));
  assert.isFalse(temporaryProviderFailure({ cause: { _tag: "InvalidInputError" } }));
});
