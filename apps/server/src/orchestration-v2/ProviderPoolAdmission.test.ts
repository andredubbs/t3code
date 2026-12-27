import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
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
    {
      rejectedAlternatives: [{ gate: "G8", evidence: { remainingPct: 0 } }],
    },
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

it.effect("releases a substituted account or model and binds retries to the selected pair", () => {
  const model = "opencode-go/deepseek-v4-flash";
  const chosen = { ...request, model, requireVerifiedTarget: true };
  const acquires: Array<Record<string, unknown>> = [];
  const releases: Array<Record<string, unknown>> = [];
  return withPool(
    (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (String(url).endsWith("/release")) {
        releases.push(body);
        return new Response(null, { status: 204 });
      }
      acquires.push(body);
      const target = {
        providerInstanceId: body.attemptId === "attempt:wrong-account" ? "vibe" : "seat",
        model: body.attemptId === "attempt:wrong-model" ? "another-model" : model,
      };
      return Response.json({
        bucket: "bucket",
        seatId: "seat",
        target,
        lease: { id: body.attemptId },
      });
    },
    (pool) =>
      Effect.gen(function* () {
        for (const attemptId of ["attempt:wrong-account", "attempt:wrong-model"]) {
          const result = yield* pool.acquireAttemptLease({ ...chosen, attemptId });
          assert.include(result, { kind: "denied", reason: "exact_target_mismatch" });
        }
        const admitted = yield* pool.acquireAttemptLease(chosen);
        assert.strictEqual(admitted.kind, "acquired");
        assert.deepStrictEqual(yield* pool.acquireAttemptLease(chosen), admitted);
        assert.include(yield* pool.acquireAttemptLease({ ...chosen, model: "different-model" }), {
          kind: "denied",
          reason: "exact_target_mismatch",
        });
        assert.deepStrictEqual(
          acquires.map(({ exactTarget, exactModel }) => [exactTarget, exactModel]),
          [
            ["seat", model],
            ["seat", model],
            ["seat", model],
          ],
        );
        assert.deepStrictEqual(
          releases.map(({ leaseId, outcome }) => [leaseId, outcome]),
          [
            ["attempt:wrong-account", "cancelled"],
            ["attempt:wrong-model", "cancelled"],
          ],
        );
      }),
  );
});

it.effect("holds cloud turns when the configured pool cannot verify the target", () =>
  withPool(
    () => new Response(null, { status: 401 }),
    (pool) =>
      Effect.gen(function* () {
        assert.include(
          yield* pool.acquireAttemptLease({ ...request, requireVerifiedTarget: true }),
          {
            kind: "denied",
            reason: "pool_target_unverified",
          },
        );
      }),
  ),
);

it.effect(
  "sends why a lease is pinned and the thread that started it; unknown stays absent",
  () => {
    const bodies: Array<Record<string, unknown>> = [];
    return withPool(
      (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return admitted();
      },
      (pool) =>
        Effect.gen(function* () {
          yield* pool.acquireAttemptLease({
            ...request,
            attemptId: "attempt:child",
            pinReason: "delegated_subagent",
            parentThreadId: "thread:parent",
          });
          yield* pool.acquireAttemptLease({ ...request, attemptId: "attempt:plain" });
          const child = bodies.find((body) => body.attemptId === "attempt:child");
          const plain = bodies.find((body) => body.attemptId === "attempt:plain");
          assert.strictEqual(child?.pinReason, "delegated_subagent");
          assert.strictEqual(child?.parentThreadId, "thread:parent");
          assert.notProperty(plain ?? {}, "pinReason");
          assert.notProperty(plain ?? {}, "parentThreadId");
        }),
    );
  },
);

it("names who chose the account from the run and its lineage", () => {
  const plain = {};
  const top = { relationshipToParent: null };
  const reason = Admission.leasePinReason;
  assert.strictEqual(reason(plain, top), "explicit_user");
  assert.strictEqual(reason(plain, { relationshipToParent: "fork" }), "explicit_user");
  assert.strictEqual(reason(plain, { relationshipToParent: "subagent" }), "delegated_subagent");
  assert.strictEqual(reason({ delegatedTaskId: "node:1" }, top), "delegated_subagent");
  assert.strictEqual(
    reason(plain, { relationshipToParent: null, workflowStep: true }),
    "workflow_step",
  );
  assert.strictEqual(reason({ restartContinuationOfRunId: "run:1" }, top), "restart_continuation");
  // An automatic switch after a usage limit outranks everything else: the router moved the work.
  assert.strictEqual(
    reason(
      { usageLimitContinuationOfRunId: "run:1", delegatedTaskId: "node:1" },
      { relationshipToParent: "subagent" },
    ),
    "usage_limit_fallback",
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

it.effect(
  "an installed server with no pool setting still asks the bridge; other homes stay out",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const userHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(userHome, ".config/t3-limits-bridge"), { recursive: true });
      yield* fs.writeFileString(
        path.join(userHome, ".config/t3-limits-bridge/management-key"),
        "test-only",
      );
      const previous = process.env.HOME;
      process.env.HOME = userHome;
      yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.HOME = previous)));
      let calls = 0;
      const acquire = (baseDir: string) =>
        Admission.ProviderPoolLeaseService.use((pool) => pool.acquireAttemptLease(request)).pipe(
          Effect.provide(
            Admission.layer.pipe(
              Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Layer.provide(ServerConfig.layerTest(userHome, baseDir)),
            ),
          ),
          Effect.provideService(FetchHttpClient.Fetch, async () => {
            calls++;
            return admitted();
          }),
        );
      const other = yield* acquire(yield* fs.makeTempDirectoryScoped());
      assert.deepStrictEqual([other.kind, calls], ["bypassed", 0]);
      const installed = yield* acquire(path.join(userHome, ".t3"));
      assert.deepStrictEqual([installed.kind, calls], ["acquired", 1]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a machine with no pool reads the walls and the chain the others sent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userHome = yield* fs.makeTempDirectoryScoped();
    const folder = path.join(userHome, ".config/t3-limits-bridge/peer-cooldowns");
    yield* fs.makeDirectory(folder, { recursive: true });
    const bucket = (id: string, remainingPercent: number | null) => ({
      id,
      seat: id,
      providerInstanceId: id,
      models: ["m"],
      availability: { remainingPercent, resetAt: null },
    });
    const send = (host: string, updatedAt: string, chains: object) =>
      fs.writeFileString(
        path.join(folder, `${host}.json`),
        JSON.stringify({ updatedAt, buckets: [bucket("spent", 0), bucket("live", null)], chains }),
      );
    yield* send("pro", "2026-01-01T00:00:00Z", {
      workhorse: [{ bucket: "live", providerInstanceId: "live", model: "m", options: {} }],
    });
    yield* send("air", "2026-01-01T00:01:00Z", {});
    const previous = process.env.HOME;
    process.env.HOME = userHome;
    yield* Effect.addFinalizer(() => Effect.sync(() => (process.env.HOME = previous)));
    const status = yield* Admission.ProviderPoolLeaseService.use((pool) =>
      pool.getPoolStatus(),
    ).pipe(
      Effect.provide(
        Admission.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          Layer.provide(ServerConfig.layerTest(userHome, path.join(userHome, ".t3"))),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, async () => admitted()),
    );
    assert.deepStrictEqual(
      status?.map(({ id, remainingPercent, routes }) => [id, remainingPercent, routes?.length]),
      [
        ["spent", 0, undefined],
        ["live", null, 1],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
