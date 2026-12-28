import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeProviderPressure } from "./ProviderPressure.ts";
import { assert, it } from "@effect/vitest";
import { CheckpointId, CheckpointScopeId, CommandId, EventId, NodeId, ProviderSessionId, ProviderThreadId, ProviderTurnId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as LaunchTuning from "./LaunchTuning.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";

const { layerDatabase, layerEffectOutbox, layerAll: layerTest } = makePersistenceLayers();
const layerIsolatedOutbox = Layer.fresh(EffectOutbox.layer.pipe(Layer.provideMerge(layerDatabase)));

it.layer(layerTest)("Restart continuation claims", (it) => {
  it.effect("bounds restart claims across dispatch without blocking interactive work", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const workerId = "bounded-restart";
      const commandId = CommandId.make("command:bounded-restart");
      yield* outbox.enqueue(
        Array.from({ length: 5 }, (_, i) => ({
          id: `effect:bounded-restart:${i}`,
          commandId,
          threadId: ThreadId.make(`thread:bounded-restart:${i}`),
          request: {
            type: "provider-runtime.continue" as const,
            sourceRunId: RunId.make(`run:bounded-restart:${i}`),
          },
        })),
      );
      const claimed = yield* Effect.forEach([0, 1, 2, 3], () =>
        outbox.claimNext({ workerId }).pipe(Effect.map(Option.getOrThrow)),
      );
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:resumed', ${claimed[0]!.threadId}, 1, 'codex', 'running',
                ${DateTime.formatIso(yield* DateTime.now)}, '{"restartContinuationOfRunId":"run:original"}')
      `;
      yield* outbox.succeed({ workerId, effectId: claimed[0]!.id });
      assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
      yield* outbox.enqueue([
        {
          id: "effect:interactive",
          threadId: ThreadId.make("thread:interactive"),
          commandId,
          request: { type: "terminal.cleanup" },
        },
      ]);
      const interactive = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(interactive.id, "effect:interactive");
      yield* outbox.succeed({ workerId, effectId: interactive.id });
      // The fifth recovery still waits, but a newer turn on the same
      // thread must be able to clear its superseded predecessor.
      const threadId = ThreadId.make("thread:replaced");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('run:lost', ${threadId}, 1, 'codex', 'cancelled',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z', '{}'),
               ('run:fresh', ${threadId}, 2, 'codex', 'starting',
                '2026-01-01T00:00:02Z', NULL, '{}')
      `;
      yield* outbox.enqueue([
        {
          id: "effect:stale",
          commandId,
          threadId,
          request: { type: "provider-runtime.continue", sourceRunId: RunId.make("run:lost") },
        },
        {
          id: "effect:fresh",
          commandId,
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:fresh") },
        },
      ]);
      for (const id of ["effect:stale", "effect:fresh"]) {
        const effect = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        assert.equal(effect.id, id);
        yield* outbox.succeed({ workerId, effectId: id });
      }
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`;
      // A long-running first turn cannot monopolize the slot after its launch window.
      yield* TestClock.adjust(14_999);
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      yield* TestClock.adjust(1);
      assert.isTrue(Option.isSome(yield* outbox.nextClaimableAt()));
      const next = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(next.request.type, "provider-runtime.continue");
      for (const effect of [...claimed.slice(1), next]) {
        yield* outbox.succeed({ workerId, effectId: effect.id });
      }
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:resumed'`;
    }),
  );
});

it.effect("keeps human starts and a late Stop claimable while background starts are paced", () => {
  let clock = 0;
  const pressure = makeProviderPressure(
    () => clock,
    () => false,
  );
  const layers = EffectOutbox.layer.pipe(
    Layer.provide(Layer.succeed(EffectOutbox.BackgroundStartPressure, pressure)),
    Layer.provideMerge(layerDatabase),
  );
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const tuning = yield* LaunchTuning.LaunchTuning;
    const tuningFile = path.join(config.stateDir, LaunchTuning.filename);
    const reload = (settings: LaunchTuning.Settings) =>
      Effect.gen(function* () {
        const snapshot = tuning.snapshot();
        yield* fs.writeFileString(tuningFile, JSON.stringify(settings));
        yield* TestClock.adjust(LaunchTuning.reloadInterval);
        yield* snapshot.changed;
      });
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const workerId = "responsive-worker";
    const normal = { workerId, paceBackgroundStarts: true } as const;
    const start = (
      id: string,
      createdBy: "user" | "agent",
      scheduledTaskId?: string,
      availableAt = now,
    ) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${id}`);
        const runId = RunId.make(`run:${id}`);
        const messageId = `message:${id}`;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runId}, ${threadId}, 1, 'codex', 'starting', ${nowIso}, ${JSON.stringify({ userMessageId: messageId })})
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${threadId}, ${runId}, 'user', 0, ${nowIso}, ${nowIso},
          ${JSON.stringify({ createdBy, scheduledTaskId })})
      `;
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:${id}`),
            threadId,
            request: { type: "provider-turn.start", runId },
            availableAt,
          },
        ]);
      });
    yield* start("a-background", "agent", undefined, DateTime.subtract(now, { seconds: 20 }));
    yield* start("b-timer", "user", "scheduled-task");
    yield* start("c-background", "agent");
    pressure.observe(2000, 5);

    const first = yield* Effect.all(
      [outbox.claimNext(normal), outbox.claimNext(normal), outbox.claimNext(normal)],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(
      first.filter(Option.isSome).map(({ value }) => value.id),
      ["a-background"],
    );
    assert.equal(Option.getOrThrow(yield* outbox.get("b-timer")).attemptCount, 0);
    const next = Option.getOrThrow(yield* outbox.nextClaimableAt(normal));
    assert.equal(DateTime.toEpochMillis(next) - DateTime.toEpochMillis(now), 2000);

    yield* start("human", "user");
    assert.equal(
      Option.getOrThrow(yield* outbox.claimNext({ workerId, lane: "foreground" })).id,
      "human",
    );
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId, lane: "foreground" })));

    const stop = (id: string, thread: string, turn = "native-turn") => ({
      id,
      commandId: CommandId.make(`command:${id}`),
      threadId: ThreadId.make(`thread:${thread}`),
      request: {
        type: "provider-turn.interrupt" as const,
        providerSessionId: ProviderSessionId.make("session"),
        providerThreadId: ProviderThreadId.make("native-thread"),
        providerTurnId: ProviderTurnId.make(turn),
      },
    });
    yield* outbox.enqueue([
      stop("stop-other-thread", "already-running"),
      stop("stop-same-thread", "human", "human-turn"),
    ]);
    yield* outbox.notifyAvailable(["control"], 2);
    yield* outbox.awaitAvailable("control");
    const control = { workerId, lane: "control" } as const;
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(control)).id, "stop-other-thread");
    assert.isTrue(
      Option.isNone(yield* outbox.claimNext(control)),
      "same-thread ordering still applies",
    );
    yield* sql`
      INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
          status, payload_json)
      VALUES ('attempt-human', 'thread:human', 'run:human', 1, 'root', 'codex', 'native-thread',
        'running', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
      VALUES ('human-turn', 'thread:human', 'native-thread', 'root', 'attempt-human', 1, 'running', '{}')
    `;
    assert.isTrue(
      Option.isNone(yield* outbox.claimNext(control)),
      "an earlier attempt is insufficient",
    );
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.activeAttemptId', 'attempt-human')
      WHERE run_id = 'run:human'
    `;
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(control)).id, "stop-same-thread");
    assert.equal(Option.getOrThrow(yield* outbox.get("human")).status, "running");
    yield* outbox.cancelUnsettled({
      threadId: ThreadId.make("thread:b-timer"),
      effectTypes: ["provider-turn.start"],
      reason: "stop before provider startup",
    });
    assert.equal(Option.getOrThrow(yield* outbox.get("b-timer")).status, "cancelled");
    assert.equal(Option.getOrThrow(yield* outbox.get("b-timer")).attemptCount, 0);

    yield* start("d-aged", "agent", undefined, DateTime.subtract(now, { seconds: 18 }));
    yield* reload({ backgroundPriorityAgingMs: 60_000, backgroundStartSevereIntervalMs: 3_500 });
    clock = 2_000;
    const newDeadline = Option.getOrThrow(yield* outbox.nextClaimableAt(normal));
    const currentTime = yield* DateTime.now;
    assert.equal(DateTime.toEpochMillis(newDeadline) - DateTime.toEpochMillis(currentTime), 1_500);
    assert.isTrue(Option.isNone(yield* outbox.claimNext(normal)));

    clock = 3_500;
    yield* start("new-human", "user");
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(normal)).id, "new-human");

    yield* reload({ backgroundPriorityAgingMs: 1_000, backgroundStartSevereIntervalMs: 3_500 });
    yield* start("newer-human", "user", undefined, yield* DateTime.now);
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(normal)).id, "d-aged");
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(normal)).id, "newer-human");
    assert.isTrue(Option.isNone(yield* outbox.claimNext(normal)));
    clock = 10_001;
    assert.equal(Option.getOrThrow(yield* outbox.claimNext(normal)).id, "c-background");
  }).pipe(
    Effect.provide(
      Layer.merge(layers, LaunchTuning.layer).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-priority-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    ),
  );
});

it.effect("wakes idle effect workers on edits and uses the new liveness interval", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sleeping = yield* Queue.unbounded<void>();
    const executions = yield* Queue.unbounded<string>();
    const layerWorker = EffectWorker.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(EffectOutbox.EffectOutboxV2, {
            ...outbox,
            // Exercise the liveness fallback with missed outbox notifications.
            awaitAvailable: (lane) =>
              lane === "housekeeping"
                ? Queue.offer(sleeping, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.never,
          }),
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: (effect) => Queue.offer(executions, effect.id).pipe(Effect.asVoid),
          }),
        ),
      ),
    );
    const enqueue = (id: string) =>
      outbox.enqueue([
        {
          id,
          commandId: CommandId.make(`command:${id}`),
          threadId: ThreadId.make(`thread:${id}`),
          request: { type: "terminal.cleanup" },
        },
      ]);

    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({
        lanes: { housekeeping: { concurrency: 1 } },
      }).pipe(Effect.forkScoped);
      yield* Queue.take(sleeping);
      yield* enqueue("woken-by-reload");
      yield* fs.writeFileString(
        path.join(config.stateDir, LaunchTuning.filename),
        '{"workerLivenessPollMs":1000}',
      );
      yield* TestClock.adjust(LaunchTuning.reloadInterval);
      assert.equal(yield* Queue.take(executions), "woken-by-reload");

      yield* Queue.take(sleeping);
      yield* enqueue("woken-by-new-interval");
      yield* TestClock.adjust(999);
      assert.equal(yield* Queue.size(executions), 0);
      yield* TestClock.adjust(1);
      assert.equal(yield* Queue.take(executions), "woken-by-new-interval");
    }).pipe(Effect.provide(layerWorker));
  }).pipe(
    Effect.provide(
      layerEffectOutbox.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "launch-worker-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    ),
  ),
);

it.effect("keeps empty foreground and control probes off the writer connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "effect-lane-reader-" });
    const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      for (const lane of ["foreground", "control"] as const) {
        assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "probe", lane })));
        assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt({ lane })));
      }
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
    }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(database))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
