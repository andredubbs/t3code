import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeCloudWake, overflowMustStayLocal } from "./CloudOverflow.ts";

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
