import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  makePersistenceLayers,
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
                '2026-01-01T00:00:00Z', '{"restartContinuationOfRunId":"run:original"}')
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
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
                 WHERE run_id = 'run:resumed'`;
      const next = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(next.request.type, "provider-runtime.continue");
      for (const effect of [...claimed.slice(1), next]) {
        yield* outbox.succeed({ workerId, effectId: effect.id });
      }
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:resumed'`;
    }),
  );

});
