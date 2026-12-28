import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { cloudAccount, makeCloudWake, overflowMustStayLocal } from "./CloudOverflow.ts";

it("accepts only a verified account advertising the exact provider instance and model", () => {
  const selection = {
    instanceId: ProviderInstanceId.make("opencode-go-personal"),
    model: "opencode-go/deepseek-v4-flash",
  };
  const provider: ServerProvider = {
    instanceId: selection.instanceId,
    driver: ProviderDriverKind.make("opencode"),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated", profileId: "go-profile" },
    checkedAt: "2026-12-25T00:00:00Z",
    models: [{ slug: selection.model, name: "DeepSeek", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const sibling = { ...provider, instanceId: ProviderInstanceId.make("opencode-go-sibling") };
  expect(cloudAccount([sibling, provider], selection)).not.toBeNull();
  expect(cloudAccount([sibling], selection)).toBeNull();
  expect(cloudAccount([provider], { ...selection, model: "other/deepseek-v4-flash" })).toBeNull();
  for (const auth of [
    { ...provider.auth, status: "unknown" },
    { ...provider.auth, status: "unauthenticated" },
    { status: "authenticated", label: "Go" },
    { ...provider.auth, endpointUnknown: true },
  ] as const) {
    expect(cloudAccount([{ ...provider, auth }, sibling], selection)).toBeNull();
  }
});

it.effect("coalesces wake requests, times out a stuck POST and backs off before retrying", () =>
  Effect.gen(function* () {
    const environment = EnvironmentId.make("cloud-worker");
    const hook = "https://wake.invalid/worker";
    const entered = yield* Deferred.make<void>();
    const attempts = yield* Ref.make(0);
    const request = makeCloudWake(() =>
      Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 0
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(true),
        ),
      ),
    );
    const first = yield* request(environment, hook).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* request(environment, hook);
    expect(yield* Ref.get(attempts)).toBe(1);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(first);
    yield* request(environment, hook);
    expect(yield* Ref.get(attempts)).toBe(1);
    yield* TestClock.adjust("5 seconds");
    yield* request(environment, hook);
    yield* request(environment, hook);
    expect(yield* Ref.get(attempts)).toBe(2);
  }),
);

it("keeps explicit routing limits and Mac work on the source", () => {
  expect(overflowMustStayLocal("Continue the portable build.")).toBe(false);
  expect(overflowMustStayLocal("Keep this thread local.")).toBe(true);
  expect(overflowMustStayLocal("Never route this thread to a cloud provider.")).toBe(true);
  expect(overflowMustStayLocal("Run it in Xcode on my Mac.")).toBe(true);
});
