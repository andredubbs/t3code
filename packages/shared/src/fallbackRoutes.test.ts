import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  failureScope,
  type FailureScope,
  sharesFailure,
  upstreamFamily,
} from "./fallbackRoutes.ts";

const harness = (instanceId: string, driver = instanceId) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
});

describe("failureScope", () => {
  // Real messages from failed turns on the two Macs, Dec 10 to 24.
  it.each<[string, string, FailureScope]>([
    ["usage_limit", "You have reached your Antigravity quota for this period.", "quota"],
    [
      "provider_error",
      "No eligible capacity for this turn — codex-gmail: unavailable, exhausted, or stale.",
      "quota",
    ],
    [
      "provider_error",
      "Internal error: Provider request failed: 401 Unauthorized (type=authentication_error param=invalid_api_key)",
      "credential",
    ],
    [
      "provider_error",
      "OAuth refresh failed for google-ai-ultra: Your Google AI Ultra plan sign-in is no longer valid. Run /login",
      "credential",
    ],
    ["transport_error", "Connection failed: error sending request", "route"],
    [
      "unknown",
      "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider",
      "route",
    ],
    ["provider_error", "API Error: 529 overloaded_error", "upstream"],
  ])("%s: %s", (failureClass, message, scope) => {
    expect(failureScope({ class: failureClass, message })).toBe(scope);
  });
});

describe("sharesFailure", () => {
  it("names one model family across harnesses and resellers", () => {
    for (const model of [
      "opencode/deepseek-v4.1-flash-free",
      "cline-pass/deepseek-v4.1-flash-1214",
      "commandcode/deepseek/deepseek-v4.1-flash",
      "deepseek-v4-1-flash-1017",
    ]) {
      expect(upstreamFamily(model)).toBe("deepseek");
    }
  });

  it("spreads a rejected key to presets that share it and to nothing else", () => {
    const failed = {
      instanceId: "omp",
      model: "meta/muse-ember-1.1",
      scope: "credential",
    } as const;
    const shares = (id: string, model: string) =>
      sharesFailure(failed, harness("omp"), harness(id, "omp"), model);
    expect(shares("omp-sherlock", "meta/muse-ember-1.1")).toBe(true);
    expect(shares("omp", "cline-pass/deepseek-v4.1-flash-1214")).toBe(false);
  });

  it("keeps Antigravity's two allowances apart on quota, together on sign-in", () => {
    const seat = harness("antigravity");
    const failed = { instanceId: "antigravity", model: "claude-sonnet-5-5" };
    expect(sharesFailure({ ...failed, scope: "quota" }, seat, seat, "gemini-helium")).toBe(false);
    expect(sharesFailure({ ...failed, scope: "credential" }, seat, seat, "gemini-helium")).toBe(
      true,
    );
  });
});
