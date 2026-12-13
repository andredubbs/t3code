import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Admission from "./ProviderPoolAdmission.ts";

const request = {
  attemptId: "attempt:one",
  runId: "run:one",
  threadId: "thread:one",
  providerInstanceId: "seat",
  lane: "batch",
  explicitTarget: true,
} as const;

const exhausted = () =>
  Response.json(
    { rejectedAlternatives: [{ gate: "G8", reason: "quota_exhausted", evidence: { remainingPct: 0 } }] },
    { status: 503 },
  );
const saturated = () =>
  Response.json({ rejected: [{ summary: "concurrency_saturated" }] }, { status: 503 });
const admitted = () =>
  Response.json({ bucket: "bucket", seatId: "seat", target: "seat", lease: { id: "lease" } });

const withPool = (
  reply: () => Response,
  test: (
    pool: Admission.ProviderPoolLeaseService["Service"],
    received: (index: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const keyFile = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(keyFile, "test-only");
    const bridge = Admission.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_QUOTA_POOL_KEY_FILE: keyFile })),
      ),
    );
    const requests = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    let index = 0;
    yield* Admission.ProviderPoolLeaseService.use((pool) =>
      test(pool, (i) => Effect.promise(() => requests[i]!.promise)),
    ).pipe(
      Effect.provide(bridge),
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        requests[index++]?.resolve();
        return reply();
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("retries the same attempt past a stale zero window without duplicate leases", () => {
  let calls = 0;
  return withPool(
    () => (++calls < 3 ? exhausted() : admitted()),
    (pool, received) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(
          Effect.all([pool.acquireAttemptLease(request), pool.acquireAttemptLease(request)], {
            concurrency: "unbounded",
          }),
        );
        yield* received(0);
        yield* TestClock.adjust("500 millis");
        yield* received(1);
        yield* TestClock.adjust("19 seconds");
        assert.strictEqual(calls, 2);
        yield* TestClock.adjust("1 second");
        const [a, b] = yield* Fiber.join(pending);
        assert.strictEqual(a.kind, "acquired");
        assert.deepStrictEqual(a, b);
        assert.strictEqual(calls, 3);
      }),
  );
});

it.effect("backs off until a slot opens", () => {
  let calls = 0;
  return withPool(
    () => (++calls === 1 ? saturated() : admitted()),
    (pool, received) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(pool.acquireAttemptLease(request));
        yield* received(0);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(calls, 1);
        yield* TestClock.adjust("1 second");
        assert.strictEqual((yield* Fiber.join(pending)).kind, "acquired");
        assert.strictEqual(calls, 2);
      }),
  );
});

it.effect("stop wakes a saturated attempt without another acquire", () => {
  let calls = 0;
  return withPool(
    () => {
      calls++;
      return saturated();
    },
    (pool, received) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(pool.acquireAttemptLease(request));
        yield* received(0);
        yield* TestClock.adjust("1 second");
        yield* pool.releaseAttemptLease({ attemptId: request.attemptId, outcome: "cancelled" });
        assert.strictEqual((yield* Fiber.join(pending)).kind, "denied");
        assert.strictEqual(calls, 1);
      }),
  );
});

it.effect("a bridge error cannot bypass a confirmed refusal", () => {
  let calls = 0;
  return withPool(
    () => (++calls === 1 ? exhausted() : new Response(null, { status: 500 })),
    (pool, received) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(pool.acquireAttemptLease(request));
        yield* received(0);
        yield* TestClock.adjust("500 millis");
        const result = yield* Fiber.join(pending);
        assert.strictEqual(result.kind, "denied");
        if (result.kind === "denied") assert.strictEqual(result.reason, "quota_exhausted");
      }),
  );
});
