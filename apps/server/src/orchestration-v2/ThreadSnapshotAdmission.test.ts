import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { admitSubscriptionSnapshot } from "./ThreadSnapshotAdmission.ts";

it.effect(
  "reconnect bursts leave a reader free and release capacity after interruption and failure",
  () =>
    Effect.gen(function* () {
      const server = {};
      const full = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      let active = 0;
      let peak = 0;
      const work = Effect.gen(function* () {
        active += 1;
        peak = Math.max(active, peak);
        if (active === 8) yield* Deferred.succeed(full, undefined);
        yield* Deferred.await(release);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active -= 1;
          }),
        ),
      );
      const running = yield* Effect.forEach([0, 1, 2, 3, 4, 5, 6, 7], () =>
        admitSubscriptionSnapshot(server, work).pipe(Effect.forkChild),
      );
      yield* Deferred.await(full);
      const waiting = yield* admitSubscriptionSnapshot(server, work).pipe(Effect.forkChild);
      const queued = yield* admitSubscriptionSnapshot(
        server,
        Deferred.succeed(resumed, undefined).pipe(Effect.andThen(Effect.fail("snapshot failed"))),
      ).pipe(Effect.exit, Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(resumed));
      assert.equal(yield* admitSubscriptionSnapshot({}, Effect.succeed(7)), 7);
      yield* Fiber.interrupt(waiting);
      yield* Fiber.interrupt(running[0]!);
      yield* Deferred.await(resumed);
      assert.equal((yield* Fiber.join(queued))._tag, "Failure");
      yield* admitSubscriptionSnapshot(server, Effect.void);
      yield* Deferred.succeed(release, undefined);
      for (const f of running.slice(1)) yield* Fiber.join(f);
      assert.equal(peak, 8);
      assert.equal(active, 0);
    }),
);
