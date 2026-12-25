// @effect-diagnostics nodeBuiltinImport:off -- A real loopback HTTP server and lease file stand in for the bridge.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { it as effectIt } from "@effect/vitest";
import { expect, it } from "vite-plus/test";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderPoolAdmission from "./ProviderPoolAdmission.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { makeReleaseQueue, ReleaseQueue } from "./ReleaseQueue.ts";
import * as ThreadOutcomeWorker from "./ThreadOutcomeWorker.ts";
import { TurnRouter, type TurnStart } from "./TurnRouter.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { WaitReasonBoard } from "./WaitReasonBoard.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("pool-test-account");
// A spent window still has a reset ahead of it; a past timestamp is not a window
// the thread can wait for, so keep this in the future.
const resetAt = "2099-01-01T00:00:00.000Z";

const request = {
  attemptId: "attempt:one",
  runId: "run:one",
  threadId: "thread:one",
  providerInstanceId: instanceId,
  lane: "interactive",
  explicitTarget: true,
  nowMs: Date.parse("2026-12-03T12:00:00Z"),
} as const;

type Body = Record<string, unknown>;
type Reply = { readonly status: number; readonly body: object };
const acquired = (attemptId: unknown, target: string = instanceId): Reply => ({
  status: 200,
  body: {
    bucket: "test-bucket",
    seatId: "test-seat",
    target,
    lease: { id: `lease-for:${String(attemptId)}` },
  },
});
const denied: Reply = {
  status: 503,
  body: {
    reason: "exact_target_ineligible",
    message: "No eligible capacity for this turn — model: quota exhausted.",
    resetAt,
    rejectedAlternatives: [{ gate: "G8", reason: "exhausted", evidence: { resetAt } }],
  },
};

async function fakeBridge(
  admit: (body: Body) => Reply | undefined | Promise<Reply | undefined> = (body) =>
    acquired(body.attemptId),
  readStatus?: () => object,
) {
  const root = await mkdtemp(join(tmpdir(), "t3-provider-pool-"));
  const keyFile = join(root, "key");
  const stateFile = join(root, "leases.json");
  const key = randomUUID();
  await writeFile(keyFile, key, { mode: 0o600 });
  const acquisitions: Body[] = [];
  const releases: Body[] = [];
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const server = createServer((incoming, response) => {
    void (async () => {
      if (incoming.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401).end();
        return;
      }
      if (incoming.method === "GET" && incoming.url === "/pool/status?chain=1" && readStatus) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(readStatus()));
        return;
      }
      if (incoming.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Body;
      const send = (reply: Reply) => {
        response.writeHead(reply.status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(reply.body));
      };
      if (incoming.url === "/pool/acquire") {
        acquisitions.push(body);
        requested.resolve();
        const reply = await admit(body);
        if (reply !== undefined) send(reply);
      } else if (incoming.url === "/pool/release") {
        releases.push(body);
        send({ status: 200, body: { released: true } });
        released.resolve();
      } else {
        response.writeHead(404).end();
      }
    })().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP listener");
  const layer = (options: { durable?: boolean; missingKey?: boolean } = {}) =>
    ProviderPoolAdmission.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_QUOTA_POOL_KEY_FILE: options.missingKey === true ? join(root, "missing") : keyFile,
            T3_QUOTA_POOL_PORT: String(address.port),
            ...(options.durable === true ? { T3_QUOTA_POOL_LEASE_STATE_FILE: stateFile } : {}),
          }),
        ),
      ),
    );
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return {
    acquisitions,
    releases,
    requested: requested.promise,
    released: released.promise,
    stateFile,
    layer,
    close,
    [Symbol.asyncDispose]: async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const acquire = ProviderPoolAdmission.ProviderPoolLeaseService.use((pool) =>
  pool.acquireAttemptLease(request),
);

it("coalesces repeated in-flight acquisition and allows independent concurrent attempts", async () => {
  await using bridge = await fakeBridge();
  await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* ProviderPoolAdmission.ProviderPoolLeaseService;
      const [first, second, independent] = yield* Effect.all(
        [
          pool.acquireAttemptLease(request),
          pool.acquireAttemptLease(request),
          pool.acquireAttemptLease({ ...request, attemptId: "attempt:two", explicitTarget: false }),
        ],
        { concurrency: "unbounded" },
      );
      expect(first).toEqual(second);
      expect(first.kind).toBe("acquired");
      expect(independent.kind).toBe("acquired");
      expect(yield* pool.acquireAttemptLease(request)).toEqual(first);
      expect(bridge.acquisitions).toHaveLength(2);
      expect(bridge.acquisitions.find((body) => body.attemptId === request.attemptId)).toEqual({
        attemptId: request.attemptId,
        threadId: request.threadId,
        exactTarget: instanceId,
        lane: "interactive",
        surface: "t3",
        owner: "t3-server",
        ttlSeconds: 900,
      });
      expect(
        bridge.acquisitions.find((body) => body.attemptId === "attempt:two"),
      ).not.toHaveProperty("exactTarget");
    }).pipe(Effect.provide(bridge.layer())),
  );
});

it.each(["timeout", "refused connection", "missing key"] as const)(
  "fails open on %s",
  async (failure) => {
    await using bridge = await fakeBridge(() => undefined);
    if (failure === "refused connection") await bridge.close();
    const result = await Effect.runPromise(
      acquire.pipe(Effect.provide(bridge.layer({ missingKey: failure === "missing key" }))),
    );
    expect(result).toEqual({
      kind: "bypassed",
      reason: {
        timeout: "bridge_timeout",
        "refused connection": "bridge_unreachable",
        "missing key": "bridge_key_unavailable",
      }[failure],
    });
    expect(bridge.acquisitions).toHaveLength(failure === "timeout" ? 1 : 0);
  },
);

effectIt.live("puts the pool's computed chain on the buckets it names", () =>
  Effect.gen(function* () {
    const route = { providerInstanceId: "omp", model: "cline-pass/deepseek-v4.1-flash-1214" };
    const bridge = yield* Effect.acquireDisposable(
      Effect.promise(() =>
        fakeBridge(
          () => undefined,
          () => ({
            buckets: [
              { id: "clinepass", seat: "clinepass" },
              { id: instanceId, seat: instanceId },
            ],
            chains: {
              "low-cost": [{ bucket: "clinepass", ...route, options: {} }],
              workhorse: [
                { bucket: "unreadable" },
                { bucket: "clinepass", ...route, unproven: true },
              ],
            },
          }),
        ),
      ),
    );
    const status = yield* ProviderPoolAdmission.ProviderPoolLeaseService.use((pool) =>
      pool.getPoolStatus(),
    ).pipe(Effect.provide(bridge.layer()));
    expect(status).toEqual([
      {
        id: "clinepass",
        seat: "clinepass",
        routes: [
          { family: "low-cost", rank: 0, ...route },
          { family: "workhorse", rank: 1, ...route, unproven: true },
        ],
      },
      { id: instanceId, seat: instanceId },
    ]);
  }),
);

effectIt.live("keeps a reported cooldown when the bridge goes silent", () =>
  Effect.gen(function* () {
    const held = "held-account";
    const lapsed = "lapsed-account";
    const bridge = yield* Effect.acquireDisposable(
      Effect.promise(() =>
        fakeBridge(
          () => undefined,
          () => ({
            buckets: [
              [held, "2999-01-01T00:00:00.000Z"],
              [lapsed, "2000-01-01T00:00:00.000Z"],
              [instanceId, null],
            ].map(([id, t3CooldownUntil]) => ({
              id,
              seat: id,
              providerInstanceId: id,
              t3CooldownUntil,
            })),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const pool = yield* ProviderPoolAdmission.ProviderPoolLeaseService;
      const start = (providerInstanceId: string) =>
        pool.acquireAttemptLease({
          ...request,
          attemptId: `attempt:${providerInstanceId}`,
          providerInstanceId,
        });
      expect(yield* pool.getPoolStatus()).toHaveLength(3);
      yield* Effect.promise(() => bridge.close());

      expect(yield* pool.getPoolStatus()).toMatchObject([{ id: held }]);
      expect(yield* start(held)).toMatchObject({ kind: "denied", reason: "cooldown" });
      expect(yield* start(lapsed)).toMatchObject({ kind: "bypassed" });
      expect(yield* start(instanceId)).toMatchObject({ kind: "bypassed" });
    }).pipe(Effect.provide(bridge.layer()));
  }),
);

it("cancels a substituted lease even if the bridge returns 200", async () => {
  await using bridge = await fakeBridge((body) => acquired(body.attemptId, "wrong-account"));
  expect(await Effect.runPromise(acquire.pipe(Effect.provide(bridge.layer())))).toMatchObject({
    kind: "denied",
    reason: "exact_target_mismatch",
  });
  expect(bridge.releases).toEqual([
    {
      leaseId: `lease-for:${request.attemptId}`,
      attemptId: request.attemptId,
      outcome: "cancelled",
    },
  ]);
});

it("rehydrates a durable lease on startup and releases the orphan as cancelled", async () => {
  await using bridge = await fakeBridge();
  const layer = bridge.layer({ durable: true });
  const admission = await Effect.runPromise(acquire.pipe(Effect.provide(layer)));
  expect(admission.kind).toBe("acquired");
  if (admission.kind !== "acquired") throw new Error("Expected an acquired lease");
  expect(JSON.parse(await readFile(bridge.stateFile, "utf8"))).toEqual([admission.lease]);
  expect(bridge.releases).toEqual([]);

  await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.use((pool) =>
      pool.reconcileOrphanedLeases(),
    ).pipe(Effect.provide(layer)),
  );
  expect(bridge.releases).toEqual([
    {
      leaseId: admission.lease.leaseId,
      attemptId: request.attemptId,
      outcome: "cancelled",
    },
  ]);
  expect(JSON.parse(await readFile(bridge.stateFile, "utf8"))).toEqual([]);
});

const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "fake-model" };
type ProviderResult = "completed" | "limited" | "reject" | "wait";

const account = (id: typeof instanceId): ServerProvider => ({
  instanceId: id,
  driver,
  displayName: id,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-22T15:00:00.000Z",
  models: [{ slug: "fake-model", name: "Fake", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

function fakeAdapter(
  results: ProviderResult | ((turn: number) => ProviderResult),
  starts: ProviderAdapter.ProviderAdapterTurnInput[],
  account: typeof instanceId = instanceId,
) {
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: account,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const providerSessionId = session.providerSessionId;
        return {
          instanceId: account,
          driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver,
            providerInstanceId: account,
            status: "ready",
            cwd: session.runtimePolicy.cwd ?? tmpdir(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`native:${threadId}`),
              driver,
              providerInstanceId: account,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              starts.push(turn);
              const result = typeof results === "function" ? results(starts.length) : results;
              if (result === "reject") {
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                  cause: new Error("Fake provider refused the request"),
                });
              }
              const providerTurnId = ProviderTurnId.make(`turn:${turn.attemptId}`);
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
              if (result === "wait") return;
              const terminal: ProviderAdapter.ProviderAdapterEvent = {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                threadDisposition: "reusable",
                ...(result === "limited"
                  ? ({
                      status: "failed",
                      failure: makeProviderFailure({ class: "usage_limit", resetAt }),
                      failureItemOrdinal: 101,
                    } as const)
                  : ({ status: "completed", failure: null } as const)),
              };
              yield* Queue.offer(events, terminal);
              yield* Queue.offer(events, terminal);
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
}

const threadId = ThreadId.make("thread:pool-integration");
const dispatch = (createdBy: "user" | "agent" = "user", pinned = false) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-pool-thread"),
      threadId,
      projectId: ProjectId.make("project:pool-test"),
      title: "Pool test",
      modelSelection: pinned ? { ...modelSelection, pinned: true } : modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-pool-message"),
      threadId,
      messageId: MessageId.make("message:pool-test"),
      text: "Test a provider turn",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy,
      creationSource: createdBy === "agent" ? "mcp" : "web",
    });
  });

const terminalAttempt = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  return yield* sink.stream({ threadId, eventType: "run-attempt.updated" }).pipe(
    Stream.filterMap((stored) =>
      stored.event.type === "run-attempt.updated" &&
      stored.event.payload.status !== "pending" &&
      stored.event.payload.status !== "running"
        ? Result.succeed(stored.event)
        : Result.fail(undefined),
    ),
    Stream.runHead,
    Effect.map((event) => {
      if (event._tag === "None") throw new Error("Expected a terminal attempt");
      return event.value;
    }),
  );
});

it.each([
  { providerResult: "completed", outcome: "ok", status: "completed" },
  { providerResult: "limited", outcome: "rate_limited", status: "failed" },
  { providerResult: "reject", outcome: "error", status: "failed" },
] as const)(
  "releases once for committed $providerResult even with duplicate terminals",
  async ({ providerResult, outcome, status }) => {
    await using bridge = await fakeBridge();
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: `provider-pool-${providerResult}` },
      ProviderAdapterRegistry.layerSingle(fakeAdapter(providerResult, starts)),
      { runEffectWorker: false, providerPool: bridge.layer() },
    );
    const settled = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        yield* dispatch();
        yield* worker.drain();
        const terminal = yield* terminalAttempt;
        yield* Effect.promise(() => bridge.released);
        yield* sink.write({
          events: [{ ...terminal, id: EventId.make("event:duplicate-terminal") }],
        });
        return terminal.payload;
      }).pipe(Effect.provide(runtime)),
    );
    expect(settled.status).toBe(status);
    expect(starts).toHaveLength(1);
    expect(bridge.acquisitions).toHaveLength(1);
    expect(bridge.releases).toEqual([
      {
        leaseId: `lease-for:${settled.id}`,
        attemptId: settled.id,
        outcome,
        // A limit names the model that ran, so the pool charges the bucket serving it.
        ...(providerResult === "limited" ? { resetAt, servedModel: modelSelection.model } : {}),
      },
    ]);
  },
);

it.each(["user", "agent"] as const)(
  "settles a denied %s turn as usage_limit before provider dispatch",
  async (createdBy) => {
    await using bridge = await fakeBridge(() => denied);
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: `provider-pool-denied-${createdBy}` },
      ProviderAdapterRegistry.layerSingle(fakeAdapter("wait", starts)),
      { runEffectWorker: false, providerPool: bridge.layer() },
    );
    const projection = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* dispatch(createdBy);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(Effect.provide(runtime)),
    );
    expect(starts).toEqual([]);
    expect(bridge.releases).toEqual([]);
    expect(bridge.acquisitions.length).toBeGreaterThan(0);
    expect(bridge.acquisitions).toEqual(
      bridge.acquisitions.map(() =>
        expect.objectContaining({
          exactTarget: instanceId,
          lane: createdBy === "agent" ? "batch" : "interactive",
        }),
      ),
    );
    expect(projection.attempts[0]?.status).toBe("failed");
    expect(projection.turnItems).toContainEqual(
      expect.objectContaining({
        type: "error",
        failure: expect.objectContaining({ class: "usage_limit", resetAt }),
      }),
    );
  },
);

it("releases as cancelled when Stop commits while admission is in flight", async () => {
  const proceed = Promise.withResolvers<void>();
  await using bridge = await fakeBridge(async (body) => {
    await proceed.promise;
    return acquired(body.attemptId);
  });
  const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "provider-pool-stop-in-admission" },
    ProviderAdapterRegistry.layerSingle(fakeAdapter("wait", starts)),
    { runEffectWorker: false, providerPool: bridge.layer() },
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* dispatch();
      const draining = yield* worker.drain().pipe(Effect.forkChild);
      yield* Effect.promise(() => bridge.requested);
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-pool-thread"),
          threadId,
        })
        .pipe(Effect.ensuring(Effect.sync(() => proceed.resolve())));
      yield* Fiber.join(draining);
      yield* Effect.promise(() => bridge.released);
    }).pipe(Effect.provide(runtime)),
  );
  expect(starts).toEqual([]);
  expect(bridge.releases).toEqual([
    {
      leaseId: `lease-for:${String(bridge.acquisitions[0]?.attemptId)}`,
      attemptId: bridge.acquisitions[0]?.attemptId,
      outcome: "cancelled",
    },
  ]);
});

it("decodes nested live t3-limits-bridge acquire payloads and releases the lease on completion", async () => {
  await using bridge = await fakeBridge((body) => ({
    status: 200,
    body: {
      ok: true,
      leaseId: `live-lease:${String(body.attemptId)}`,
      lease: {
        leaseId: `live-lease:${String(body.attemptId)}`,
        bucket: `${String(body.exactTarget)}:gemini`,
        seatId: String(body.exactTarget),
        target: {
          providerInstanceId: String(body.exactTarget),
          model: "gemini-4-neon",
          options: {},
        },
        acquiredAt: "2026-12-05T15:28:20.339Z",
        expiresAt: "2026-12-05T15:43:20.339Z",
      },
    },
  }));
  const admission = await Effect.runPromise(
    Effect.gen(function* () {
      const pool = yield* ProviderPoolAdmission.ProviderPoolLeaseService;
      const result = yield* pool.acquireAttemptLease({
        attemptId: "attempt:nested-live-shape",
        runId: "run:1",
        threadId: "thread:1",
        providerInstanceId: "antigravity-stunkcandy",
        lane: "interactive",
        explicitTarget: true,
      });
      yield* pool.releaseAttemptLease({
        attemptId: "attempt:nested-live-shape",
        outcome: "ok",
      });
      return result;
    }).pipe(Effect.provide(bridge.layer())),
  );
  expect(admission).toEqual({
    kind: "acquired",
    lease: expect.objectContaining({
      attemptId: "attempt:nested-live-shape",
      leaseId: "live-lease:attempt:nested-live-shape",
      bucket: "antigravity-stunkcandy:gemini",
      seatId: "antigravity-stunkcandy",
      target: "antigravity-stunkcandy",
    }),
  });
  expect(bridge.releases).toEqual([
    {
      leaseId: "live-lease:attempt:nested-live-shape",
      attemptId: "attempt:nested-live-shape",
      outcome: "ok",
    },
  ]);
});

it("classifies bridge concurrency_saturated 503 denials distinctly from usage limits", async () => {
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      rejected: [
        {
          bucket: "antigravity-stunkcandy:gemini",
          gate: "G8",
          summary: "concurrency_saturated",
          evidence: { active: 40, max: 40 },
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toEqual({
    kind: "denied",
    reason: "concurrency_saturated",
    message: "This account is temporarily at its concurrent turn limit (40/40). Retry in a moment.",
    resetAt: null,
  });
});

it("names a routing cooldown and its note without emitting a quota reset timestamp", async () => {
  const note = "Paused by Andrew to reserve Cornell ChatGPT account";
  const message =
    "No eligible capacity for this turn — codex-cornell: reserved until 2027-01-01T23:55:25.363Z (" +
    note +
    ").";
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "codex-cornell",
      message,
      resetAt: null,
      resumeAt: "2027-01-01T23:55:25.363Z",
      rejected: [
        {
          bucket: "codex-cornell",
          gate: "G7",
          reason: "seat_cooldown",
          summary: "cooldown",
          note,
          evidence: { holdUntil: 1798847725363, scope: "seat", note },
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toEqual({
    kind: "denied",
    reason: "seat_cooldown",
    message,
    resetAt: null,
  });
});

it("keeps a reset timestamp on the new explicit quota_exhausted gate", async () => {
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "antigravity-stunkcandy",
      message:
        "No eligible capacity for this turn — antigravity-stunkcandy:gemini: quota exhausted.",
      resetAt: "2026-12-22T00:31:00.000Z",
      rejected: [
        {
          bucket: "antigravity-stunkcandy:gemini",
          gate: "G8",
          reason: "quota_exhausted",
          summary: "unavailable, exhausted, or stale",
          evidence: { remainingPercent: 0, resetAt: "2026-12-22T00:31:00.000Z" },
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toMatchObject({
    kind: "denied",
    reason: "quota_exhausted",
    resetAt: "2026-12-22T00:31:00.000Z",
  });
});

it("does not invent quota exhaustion from a new reason or a bare percentage", async () => {
  for (const rejected of [
    {
      bucket: "future-seat",
      gate: "G8",
      reason: "some_new_upstream_reason",
      evidence: { remainingPct: 0, resetAt: "2027-01-01T23:55:25.363Z" },
    },
    {
      bucket: "future-seat",
      gate: "G9",
      reason: "interactive_reserve",
      evidence: { remainingPercent: 0, resetAt: "2027-01-01T23:55:25.363Z" },
    },
  ]) {
    await using bridge = await fakeBridge(() => ({
      status: 503,
      body: {
        ok: false,
        reason: "exact_target_ineligible",
        target: "future-seat",
        message: "No eligible capacity for this turn — future-seat: unavailable.",
        resetAt: null,
        rejected: [rejected],
      },
    }));
    const admission = await Effect.runPromise(
      ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
        Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
        Effect.provide(bridge.layer()),
      ),
    );
    expect(admission).toMatchObject({ kind: "denied", resetAt: null });
    expect((admission as { reason: string }).reason).not.toBe("quota_exhausted");
    expect((admission as { reason: string }).reason).not.toBe("usage_limit");
  }
});

it("trusts the bridge's shared-contract classification over any local reinterpretation", async () => {
  const note = "Paused by Andrew to reserve Cornell ChatGPT account";
  const message = `No eligible capacity for this turn — codex-cornell: reserved until 2027-01-01T23:55:25.363Z (${note}).`;
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "codex-cornell",
      message,
      resetAt: null,
      resumeAt: "2027-01-01T23:55:25.363Z",
      contractVersion: 1,
      classification: {
        code: "seat_cooldown",
        usageLimit: false,
        retryable: true,
        resetAt: null,
        resumeAt: "2027-01-01T23:55:25.363Z",
        note,
      },
      // Even a misleading raw rejection carrying a quota-shaped percentage
      // cannot override the canonical classification.
      rejected: [
        {
          bucket: "codex-cornell",
          gate: "G8",
          reason: "invented_future_reason",
          evidence: { remainingPct: 0, resetAt: "2027-01-01T23:55:25.363Z" },
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toEqual({
    kind: "denied",
    reason: "seat_cooldown",
    message,
    resetAt: null,
  });
});

it("consumes an explicit quota verdict with its reset time from the shared contract", async () => {
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "antigravity-stunkcandy",
      message:
        "No eligible capacity for this turn — antigravity-stunkcandy:gemini: quota exhausted.",
      resetAt: "2026-12-22T00:31:00.000Z",
      contractVersion: 1,
      classification: {
        code: "quota_exhausted",
        usageLimit: true,
        retryable: true,
        resetAt: "2026-12-22T00:31:00.000Z",
        resumeAt: null,
        note: null,
      },
      rejected: [
        {
          bucket: "antigravity-stunkcandy:gemini",
          gate: "G8",
          reason: "quota_exhausted",
          evidence: { remainingPercent: 0, resetAt: "2026-12-22T00:31:00.000Z" },
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toMatchObject({
    kind: "denied",
    reason: "quota_exhausted",
    resetAt: "2026-12-22T00:31:00.000Z",
  });
});

it("names an unverified quota reading instead of calling it a pinned-seat failure", async () => {
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "antigravity-stunkcandy",
      message:
        "No eligible capacity for this turn — antigravity-stunkcandy:3p: requested model not configured for bucket; antigravity-stunkcandy:gemini: quota observation unverified.",
      resetAt: null,
      rejected: [
        {
          bucket: "antigravity-stunkcandy:3p",
          gate: "G1",
          summary: "requested model not configured for bucket",
        },
        {
          bucket: "antigravity-stunkcandy:gemini",
          gate: "G8",
          reason: "quota_unverified",
          summary: "quota observation unverified",
        },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toMatchObject({
    kind: "denied",
    reason: "quota_unverified",
    resetAt: null,
  });
});

it("names an unconfigured pinned target instead of calling every refusal a usage limit", async () => {
  // Captured live from the bridge: a pinned instance the router does not route.
  await using bridge = await fakeBridge(() => ({
    status: 503,
    body: {
      ok: false,
      reason: "exact_target_ineligible",
      target: "claude-main:fable",
      message:
        "No eligible capacity for this turn — claude-main:fable: that seat is not configured for routing.",
      resetAt: null,
      rejected: [
        { bucket: null, target: "claude-main:fable", reason: "exact_target_not_configured" },
      ],
    },
  }));
  const admission = await Effect.runPromise(
    ProviderPoolAdmission.ProviderPoolLeaseService.pipe(
      Effect.flatMap((pool) => pool.acquireAttemptLease(request)),
      Effect.provide(bridge.layer()),
    ),
  );
  expect(admission).toEqual({
    kind: "denied",
    reason: "exact_target_not_configured",
    message:
      "No eligible capacity for this turn — claude-main:fable: that seat is not configured for routing.",
    resetAt: null,
  });
});

// 2026-12-22: three turns refused while the account awaited a quota reading. The refusal is not a
// usage limit, so automatic fallback skipped it and the thread sat failed with fallbacks configured.
it("moves a turn the pool refuses without a spent quota to the fallback account", async () => {
  const fallbackInstanceId = ProviderInstanceId.make("pool-test-fallback");
  await using bridge = await fakeBridge((body) =>
    body.exactTarget === instanceId
      ? {
          status: 503,
          body: {
            reason: "exact_target_ineligible",
            message:
              "No eligible capacity for this turn — pool-test-account: awaiting post-reset observation.",
          },
        }
      : acquired(body.attemptId, String(body.exactTarget)),
  );
  const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const fallbackSelection = { instanceId: fallbackInstanceId, model: "fake-model" };
  const settings = {
    autoFallbackLimitedThreads: true,
    fallbackModelSelection: fallbackSelection,
    providerInstances: {
      [instanceId]: { driver, enabled: true, config: {} },
      [fallbackInstanceId]: { driver, enabled: true, config: {} },
    },
  };
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "provider-pool-refusal-fallback" },
    ProviderAdapterRegistry.layerFromAdapters([
      fakeAdapter("wait", starts),
      fakeAdapter("completed", starts, fallbackInstanceId),
    ]),
    { runEffectWorker: false, providerPool: bridge.layer(), settings },
  );
  let sweep: Effect.Effect<void> = Effect.die("sweep not registered");
  const recovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
            }),
        }),
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
            ThreadManagement.ThreadManagementService.of({
              dispatch: orchestrator.dispatch,
            } as never),
          ),
        ),
        ServerSettings.layerTest(settings),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([account(instanceId), account(fallbackInstanceId)]),
        }),
      ),
    ),
  );
  const projection = await Effect.runPromise(
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* dispatch();
      yield* worker.drain();
      yield* Effect.gen(function* () {
        yield* sweep;
        yield* worker.drain();
      }).pipe(Effect.provide(recovery));
      return yield* orchestrator.getThreadProjection(threadId);
    }).pipe(Effect.provide(runtime)),
  );
  expect(projection.runs.map((run) => run.providerInstanceId)).toEqual([
    instanceId,
    fallbackInstanceId,
  ]);
  expect(projection.runs[1]?.manualContinuationOfRunId).toBe(projection.runs[0]?.id);
  // The refused request reaches the fallback account; nobody has to type it again.
  expect(starts.map((turn) => turn.message.text)).toEqual([
    expect.stringContaining("Test a provider turn"),
  ]);
});

const fallbackInstanceId = ProviderInstanceId.make("pool-test-fallback");
const outcomeSettings = {
  autoFallbackLimitedThreads: true,
  fallbackModelSelection: { instanceId: fallbackInstanceId, model: "fake-model" },
  providerInstances: {
    [instanceId]: { driver, enabled: true, config: {} },
    [fallbackInstanceId]: { driver, enabled: true, config: {} },
  },
};
// One database, shared by the runtime and the worker that reads it.
const outcomeRuntime = (
  name: string,
  adapters: Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0],
  pool: ReturnType<Awaited<ReturnType<typeof fakeBridge>>["layer"]>,
) => {
  const database = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      {
        runEffectWorker: false,
        providerPool: pool,
        settings: outcomeSettings,
        databaseLayer: database,
      },
    ),
    database,
    pool,
  );
};
const outcomeServices = Layer.mergeAll(
  Layer.sync(ReleaseQueue, makeReleaseQueue),
  ServerSettings.layerTest(outcomeSettings),
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
      ThreadManagement.ThreadManagementService.of({ dispatch: orchestrator.dispatch } as never),
    ),
  ),
  Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([account(instanceId), account(fallbackInstanceId)]),
  }),
);
const minutesFromNow = (minutes: number) =>
  Effect.map(DateTime.now, (now) => DateTime.toEpochMillis(now) + minutes * 60_000);

// The outcome check acts on state, whatever a failure is called: the last refusal from every
// account used to leave the thread failed with nobody acting on it.
effectIt.live("starts a new turn on a live account instead of failing on a spent one first", () =>
  Effect.gen(function* () {
    const bridge = yield* Effect.acquireDisposable(
      Effect.promise(() =>
        fakeBridge(
          (body) => acquired(body.attemptId, String(body.exactTarget)),
          () => ({
            buckets: [instanceId, fallbackInstanceId].map((seat) => ({
              id: seat,
              seat,
              providerInstanceId: seat,
              models: [modelSelection.model],
              status: "available",
              availability: { remainingPercent: seat === instanceId ? 0 : 80 },
            })),
          }),
        ),
      ),
    );
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = outcomeRuntime(
      "turn-starts-on-live-account",
      [fakeAdapter("completed", starts), fakeAdapter("completed", starts, fallbackInstanceId)],
      bridge.layer(),
    );
    const services = Layer.provideMerge(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void })),
      ),
      Layer.mergeAll(
        outcomeServices,
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(Orchestrator.OrchestratorV2, ({ dispatch: send, getThreadShell }) =>
            ThreadManagement.ThreadManagementService.of({
              dispatch: send,
              getThreadShell,
            } as never),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const router = yield* TurnRouter;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-pool-thread"),
        threadId,
        projectId: ProjectId.make("project:pool-test"),
        title: "Pool test",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const routed = yield* router.beforeStart!<Extract<TurnStart, { type: "message.dispatch" }>>({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "Test a provider turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(routed.modelSelection).toMatchObject({ instanceId: fallbackInstanceId });
      // The thread's own model is remembered, so this is a detour and not a new choice.
      expect(router.primaryOf!(threadId)).toMatchObject({ instanceId });
      yield* orchestrator.dispatch(routed);
      yield* worker.drain();
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      expect(runs.map((run) => run.providerInstanceId)).toEqual([fallbackInstanceId]);
      expect(runs[0]?.status).not.toBe("failed");

      // A new thread's first message travels in the command that creates it.
      const newThreadId = ThreadId.make("thread:new-on-live-account");
      const created = yield* router.beforeStart!({
        type: "thread.create",
        commandId: CommandId.make("create-with-message"),
        threadId: newThreadId,
        projectId: ProjectId.make("project:pool-test"),
        title: "New on a live account",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        initialMessage: {
          messageId: MessageId.make("message:new-first"),
          text: "Test a provider turn",
          attachments: [],
        },
        createdBy: "user",
        creationSource: "web",
      });
      expect(created.modelSelection).toMatchObject({ instanceId: fallbackInstanceId });
      expect(router.primaryOf!(newThreadId)).toMatchObject({ instanceId });
      yield* orchestrator.dispatch(created);
      yield* worker.drain();
      const first = yield* orchestrator.getThreadProjection(newThreadId);
      expect(first.runs.map((run) => run.providerInstanceId)).toEqual([fallbackInstanceId]);
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(services, runtime)));
  }),
);

effectIt.live(
  "starts a thread on the account whose leftover goes first, then leaves it there",
  () =>
    Effect.gen(function* () {
      let first: string = fallbackInstanceId;
      const bridge = yield* Effect.acquireDisposable(
        Effect.promise(() =>
          fakeBridge(
            (body) => acquired(body.attemptId, String(body.exactTarget)),
            () => ({
              buckets: [instanceId, fallbackInstanceId].map((seat) => ({
                id: seat,
                seat,
                providerInstanceId: seat,
                models: [modelSelection.model],
                status: "available",
                availability: { remainingPercent: seat === instanceId ? 98 : 52 },
              })),
              spendFirst: [instanceId, fallbackInstanceId].map((seat) => ({
                pool: "codex",
                providerInstanceId: seat,
                rank: seat === first ? 0 : 1,
              })),
            }),
          ),
        ),
      );
      const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
      const runtime = outcomeRuntime(
        "thread-starts-on-expiring-account",
        [fakeAdapter("completed", starts), fakeAdapter("completed", starts, fallbackInstanceId)],
        bridge.layer(),
      );
      const services = Layer.provideMerge(
        UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void })),
        ),
        Layer.mergeAll(
          outcomeServices,
          Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.map(Orchestrator.OrchestratorV2, ({ dispatch: send, getThreadShell }) =>
              ThreadManagement.ThreadManagementService.of({
                dispatch: send,
                getThreadShell,
              } as never),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const router = yield* TurnRouter;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-pool-thread"),
          threadId,
          projectId: ProjectId.make("project:pool-test"),
          title: "Pool test",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const message = (id: string): Extract<TurnStart, { type: "message.dispatch" }> => ({
          type: "message.dispatch" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          commandId: CommandId.make(`command:${id}`),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: "Test a provider turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" as const },
        });
        const routed = yield* router.beforeStart!(message("first"));
        expect(routed.modelSelection).toMatchObject({ instanceId: fallbackInstanceId });
        // This is where the thread lives now, not a detour to come back from.
        expect(router.primaryOf!(threadId)).toBeUndefined();
        yield* orchestrator.dispatch(routed);
        yield* worker.drain();
        // The order turns round, and the conversation stays on the account that holds it.
        first = instanceId;
        const next = yield* router.beforeStart!(message("second"));
        expect(next.modelSelection).toBeUndefined();
        yield* orchestrator.dispatch(next);
        yield* worker.drain();
        const { runs, thread } = yield* orchestrator.getThreadProjection(threadId);
        expect(thread.modelSelection.instanceId).toBe(fallbackInstanceId);
        expect(runs.map((run) => run.providerInstanceId)).toEqual([
          fallbackInstanceId,
          fallbackInstanceId,
        ]);
        // An agent that names an account gets that account.
        const named = { ...modelSelection, instanceId: fallbackInstanceId, pinned: true };
        const create = (createdBy: "agent" | "user") =>
          router.beforeStart!<Extract<TurnStart, { type: "thread.create" }>>({
            type: "thread.create",
            commandId: CommandId.make(`create-named-${createdBy}`),
            threadId: ThreadId.make(`thread:named-${createdBy}`),
            projectId: ProjectId.make("project:pool-test"),
            title: "Named",
            modelSelection: named,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            initialMessage: {
              messageId: MessageId.make(`message:named-${createdBy}`),
              text: "Test a provider turn",
              attachments: [],
            },
            createdBy,
            creationSource: "web",
          });
        expect((yield* create("agent")).modelSelection).toBe(named);
        expect((yield* create("user")).modelSelection).toMatchObject({ instanceId, pinned: true });
      }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(services, runtime)));
    }),
);

it("dates a retry when every account refuses, and finishes once one frees up", async () => {
  let open = false;
  await using bridge = await fakeBridge(
    (body) =>
      open
        ? acquired(body.attemptId, String(body.exactTarget))
        : {
            status: 503,
            body: {
              reason: "exact_target_ineligible",
              message: "No eligible capacity for this turn — account: awaiting observation.",
            },
          },
    () => ({
      buckets: [
        {
          id: "pool-test",
          seat: instanceId,
          providerInstanceId: instanceId,
          status: open ? "available" : "unavailable",
        },
      ],
    }),
  );
  const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const runtime = outcomeRuntime(
    "thread-outcome-all-refused",
    [fakeAdapter("completed", starts), fakeAdapter("completed", starts, fallbackInstanceId)],
    bridge.layer(),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const board = yield* WaitReasonBoard;
      const sweep = yield* ThreadOutcomeWorker.makeSweep;
      yield* dispatch();
      yield* worker.drain();
      const at = (minutes: number) =>
        minutesFromNow(minutes).pipe(
          Effect.flatMap(sweep),
          Effect.andThen(worker.drain()),
          Effect.andThen(orchestrator.getThreadProjection(threadId)),
        );
      // The other account is tried, and refuses too.
      expect((yield* at(3)).runs.map((run) => run.providerInstanceId)).toEqual([
        instanceId,
        fallbackInstanceId,
      ]);
      expect((yield* at(4)).runs).toHaveLength(2);
      expect(board.outcome(threadId)).toMatch(/^Waiting for .+ to open$/);
      // Going back to the first account does not make it any less refused.
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("return-to-origin"),
        threadId,
        modelSelection,
      });
      expect((yield* at(600)).runs).toHaveLength(2);
      open = true;
      yield* at(601);
      const sink = yield* EventSink.EventSinkV2;
      // The third run finishes on the ingestion fiber, after the drain returns.
      yield* sink.stream({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.ordinal === 3 &&
            stored.event.payload.status === "completed",
        ),
        Stream.runHead,
      );
      yield* at(602);
      expect(board.outcome(threadId)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(outcomeServices, runtime))),
  );
  expect(starts.map((turn) => turn.message.text)).toEqual([
    expect.stringContaining("Test a provider turn"),
  ]);
});

// 2026-12-20: one restart sent 97 interrupted turns to six dead accounts at once and 92 failed.
effectIt.live("sends one waiting turn first, then the rest in the order people need them", () =>
  Effect.gen(function* () {
    let answer: "shut" | "refuses" | "open" = "shut";
    const bridge = yield* Effect.acquireDisposable(
      Effect.promise(() =>
        fakeBridge(
          (body) =>
            answer === "open"
              ? acquired(body.attemptId, String(body.exactTarget))
              : {
                  status: 503,
                  body: {
                    reason: "exact_target_ineligible",
                    message: "No eligible capacity for this turn — account: awaiting observation.",
                  },
                },
          () => ({
            buckets: [
              {
                id: "pool-test",
                seat: instanceId,
                providerInstanceId: instanceId,
                models: [modelSelection.model],
                status: answer === "shut" ? "unavailable" : "available",
              },
            ],
          }),
        ),
      ),
    );
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = outcomeRuntime(
      "thread-outcome-release-order",
      [fakeAdapter("completed", starts)],
      bridge.layer(),
    );
    const onlyAccount = Layer.mergeAll(
      outcomeServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([account(instanceId)]),
      }),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const board = yield* WaitReasonBoard;
      const queue = yield* ReleaseQueue;
      const sql = yield* SqlClient.SqlClient;
      const sweep = yield* ThreadOutcomeWorker.makeSweep;
      const waiting = [
        { name: "automation", createdBy: "agent", source: "mcp" },
        { name: "older", createdBy: "user", source: "web" },
        { name: "picked", createdBy: "user", source: "web", pinned: true },
        { name: "phone", createdBy: "user", source: "mobile" },
      ] as const;
      for (const { name, createdBy, source, ...rest } of waiting) {
        const id = ThreadId.make(`thread:${name}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${name}`),
          threadId: id,
          projectId: ProjectId.make("project:pool-test"),
          title: name,
          modelSelection: { ...modelSelection, ...rest },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy,
          creationSource: source,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${name}`),
          threadId: id,
          messageId: MessageId.make(`message:${name}`),
          text: name,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy,
          creationSource: source,
        });
        yield* worker.drain();
      }
      // 2026-12-25: a restart failed a turn that was asking something, and its dead question held it.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('dead', 'thread:older', 'node', 'user_input', 'pending', '2026-12-25T03:29:39.915Z',
          '{"id":"dead","nodeId":"node","providerTurnId":null,"nativeRequestRef":null,"kind":"user_input","status":"pending","responseCapability":{"type":"live","providerSessionId":"gone"},"createdAt":"2026-12-25T03:29:39.915Z","resolvedAt":null}')
      `;
      const refusedOnce = bridge.acquisitions.length;
      let minute = 3;
      const next = Effect.suspend(() => minutesFromNow(minute++)).pipe(
        Effect.flatMap(sweep),
        Effect.andThen(worker.drain()),
      );
      const line = (name: string) => board.outcome(ThreadId.make(`thread:${name}`));
      yield* next;
      expect(bridge.acquisitions).toHaveLength(refusedOnce);

      // A half fix: the account reads open and still refuses. One turn finds out for everyone.
      answer = "refuses";
      yield* next;
      yield* next;
      yield* next;
      expect(bridge.acquisitions).toHaveLength(refusedOnce + 1);
      expect(bridge.acquisitions.at(-1)).toMatchObject({ threadId: "thread:phone" });
      expect(line("automation")).toMatch(/^Waiting for .+ to open$/);

      answer = "shut";
      yield* next;
      answer = "open";
      yield* next;
      expect(starts).toHaveLength(1);
      expect(line("picked")).toMatch(/^Next in line for /);
      expect(line("automation")).toMatch(/^In line for .+, 2 ahead$/);
      for (let pass = 0; pass < 8 && starts.length < 4; pass += 1) {
        yield* Stream.runHead(queue.changes).pipe(Effect.timeoutOption("250 millis"));
        yield* next;
      }
      expect(starts.map(({ threadId: id }) => id)).toEqual([
        "thread:phone",
        "thread:picked",
        "thread:older",
        "thread:automation",
      ]);
      const asked = yield* orchestrator.getThreadProjection(ThreadId.make("thread:older"));
      expect(asked.runtimeRequests.map(({ status }) => status)).toEqual(["expired"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(onlyAccount, runtime)));
  }),
);

it("waits for a picked model while every account that has it is cooling down", async () => {
  let open = false;
  let cooldownUntil: string | null = null;
  await using bridge = await fakeBridge(
    (body) =>
      open
        ? acquired(body.attemptId, String(body.exactTarget))
        : {
            status: 503,
            body: {
              reason: "exact_target_ineligible",
              message: "No eligible capacity for this turn — pool-test: cooldown.",
            },
          },
    () => ({
      buckets: [instanceId, fallbackInstanceId].map((seat) => ({
        id: seat,
        seat,
        providerInstanceId: seat,
        models: [modelSelection.model],
        status: "available",
        t3CooldownUntil: cooldownUntil,
      })),
    }),
  );
  const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const runtime = outcomeRuntime(
    "thread-outcome-pinned-cooldown",
    [fakeAdapter("completed", starts), fakeAdapter("completed", starts, fallbackInstanceId)],
    bridge.layer(),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sweep = yield* ThreadOutcomeWorker.makeSweep;
      yield* dispatch("agent", true);
      yield* worker.drain();
      cooldownUntil = new Date(yield* minutesFromNow(90)).toISOString();
      const at = (minutes: number) =>
        minutesFromNow(minutes).pipe(Effect.flatMap(sweep), Effect.andThen(worker.drain()));
      // The refusal is older than the retry worker's local cooldown, but the pool still knows.
      yield* at(20);
      expect(bridge.acquisitions).toHaveLength(1);
      expect(starts).toHaveLength(0);
      open = true;
      cooldownUntil = null;
      yield* at(21);
      expect(bridge.acquisitions.map((entry) => entry.exactTarget)).toEqual([
        instanceId,
        instanceId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(outcomeServices, runtime))),
  );
  expect(starts).toHaveLength(1);
});

it("continues a run the stall watchdog stopped, and leaves a stopped one alone", async () => {
  await using bridge = await fakeBridge();
  for (const [reason, runs] of [
    ["Interrupted idle run (20m without output) for stall nudge.", 2],
    ["Stopped by user", 1],
  ] as const) {
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = outcomeRuntime(
      `thread-outcome-stop-${runs}`,
      [fakeAdapter("wait", starts), fakeAdapter("wait", starts, fallbackInstanceId)],
      bridge.layer(),
    );
    const projection = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sweep = yield* ThreadOutcomeWorker.makeSweep;
        yield* dispatch();
        yield* worker.drain();
        const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt-pool-run"),
          threadId,
          runId: run!.id,
          reason,
        });
        yield* worker.drain();
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.stream({ threadId, eventType: "run.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status === "interrupted",
          ),
          Stream.runHead,
        );
        yield* minutesFromNow(11).pipe(Effect.flatMap(sweep));
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(outcomeServices, runtime))),
    );
    expect(projection.runs).toHaveLength(runs);
  }
});

it.each([
  { closedBy: "an agent", commandId: "mcp:close-out", runs: 2 },
  { closedBy: "the user", commandId: "0f8c2b51-6f0e-4d0e-9a11-6a3f3f0b7d10", runs: 1 },
])(
  "retries a failure no label matches on a thread $closedBy settled: $runs runs",
  async ({ commandId, runs }) => {
    await using bridge = await fakeBridge((body) =>
      acquired(body.attemptId, String(body.exactTarget)),
    );
    const starts: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const runtime = outcomeRuntime(
      `thread-outcome-settled-${runs}`,
      [
        fakeAdapter((turn) => (turn === 1 ? "reject" : "completed"), starts),
        fakeAdapter("completed", starts, fallbackInstanceId),
      ],
      bridge.layer(),
    );
    const projection = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sweep = yield* ThreadOutcomeWorker.makeSweep;
        yield* dispatch();
        yield* worker.drain();
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(commandId),
          threadId,
        });
        yield* minutesFromNow(3).pipe(Effect.flatMap(sweep));
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(outcomeServices, runtime))),
    );
    expect(projection.runs).toHaveLength(runs);
    expect(projection.thread.settledOverride === "settled").toBe(runs === 1);
  },
);
