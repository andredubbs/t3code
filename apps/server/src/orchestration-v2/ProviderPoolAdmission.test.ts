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
const serialQueued = (position = 1, depth = 2, retryAfterMs = 2_000) =>
  Response.json(
    {
      queue: { bucket: "pi:local-metal", position, depth, retryAfterMs },
      rejected: [
        {
          summary: "concurrency_saturated",
          evidence: {
            active: 1,
            max: 1,
            serialQueue: true,
            queuePosition: position,
            queueDepth: depth,
            retryAfterMs,
          },
        },
      ],
    },
    { status: 503 },
  );
const admitted = () =>
  Response.json({ bucket: "bucket", seatId: "seat", target: "seat", lease: { id: "lease" } });

const withPool = (
  reply: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Response,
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
    const requests = Array.from({ length: 16 }, () => Promise.withResolvers<void>());
    let index = 0;
    yield* Admission.ProviderPoolLeaseService.use((pool) =>
      test(pool, (i) => Effect.promise(() => requests[i]!.promise)),
    ).pipe(
      Effect.provide(bridge),
      Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
        requests[index++]?.resolve();
        return reply(input, init);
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

it.effect(
  "serial-queue attempts keep polling past the 60s regular backoff window until admitted",
  () => {
    let calls = 0;
    return withPool(
      () => (++calls <= 8 ? serialQueued(1, 2, 10_000) : admitted()),
      (pool, received) =>
        Effect.gen(function* () {
          const pending = yield* Effect.forkChild(pool.acquireAttemptLease(request));
          for (let i = 0; i < 8; i++) {
            yield* received(i);
            yield* TestClock.adjust("10 seconds");
          }
          assert.strictEqual((yield* Fiber.join(pending)).kind, "acquired");
          assert.strictEqual(calls, 9);
        }),
    );
  },
);

it.effect("cancelling a serial-queued attempt notifies /pool/release to dequeue its waiter", () => {
  const seenUrls: Array<string> = [];
  return withPool(
    (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return url.endsWith("/pool/release")
        ? Response.json({ ok: true, dequeued: true })
        : serialQueued();
    },
    (pool, received) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(pool.acquireAttemptLease(request));
        yield* received(0);
        yield* TestClock.adjust("1 second");
        yield* pool.releaseAttemptLease({ attemptId: request.attemptId, outcome: "cancelled" });
        const result = yield* Fiber.join(pending);
        assert.strictEqual(result.kind, "denied");
        assert.strictEqual(seenUrls.filter((u) => u.endsWith("/pool/acquire")).length, 1);
        assert.strictEqual(seenUrls.filter((u) => u.endsWith("/pool/release")).length, 1);
      }),
  );
});
