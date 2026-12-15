import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import * as WorkerGenerations from "./WorkerGenerations.ts";

const Owner = Context.Service<{ readonly id: string }>("test/WorkerGenerations/Owner");

it.effect("hands claims to the new generation while old work drains and bounds overlap", () =>
  Effect.gen(function* () {
    const owner = { id: "server" };
    const claims = yield* Queue.unbounded<{
      revision: number;
      concurrency: number;
      owner: typeof owner;
    }>();
    const finishOldWork = yield* Deferred.make<void>();
    const oldRetired = yield* Deferred.make<void>();
    const oldDrained = yield* Deferred.make<void>();
    const prepared: number[] = [];
    let oldInterrupted = false;

    const manager = yield* WorkerGenerations.make(
      { revision: 10, concurrency: 2 },
      ({ revision, concurrency, retired, awaitRetired }) =>
        Effect.gen(function* () {
          prepared.push(revision);
          if (revision === 10) {
            yield* Effect.addFinalizer(() => Deferred.succeed(oldDrained, undefined));
          }
          return Effect.gen(function* () {
            const sharedOwner = yield* Owner;
            assert.isFalse(retired());
            yield* Queue.offer(claims, { revision, concurrency, owner: sharedOwner });
            if (revision === 10) {
              yield* Effect.all(
                [
                  Deferred.await(finishOldWork).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        oldInterrupted = true;
                      }),
                    ),
                  ),
                  awaitRetired.pipe(
                    Effect.tap(() => Effect.sync(() => assert.isTrue(retired()))),
                    Effect.andThen(Deferred.succeed(oldRetired, undefined)),
                  ),
                ],
                { concurrency: "unbounded" },
              );
            }
            yield* awaitRetired;
          });
        }),
    ).pipe(Effect.provideService(Owner, owner));

    assert.deepEqual(yield* Queue.take(claims), { revision: 10, concurrency: 2, owner });
    assert.equal(
      yield* Effect.scoped(manager.replace({ revision: 11, concurrency: 4 })),
      "replaced",
    );
    assert.deepEqual(yield* Queue.take(claims), { revision: 11, concurrency: 4, owner });
    yield* Deferred.await(oldRetired);
    assert.isFalse(yield* Deferred.isDone(oldDrained));

    assert.equal(yield* manager.replace({ revision: 11, concurrency: 1 }), "unchanged");
    assert.equal(yield* manager.replace({ revision: 9, concurrency: 1 }), "unchanged");
    const third = yield* Effect.forkScoped(manager.replace({ revision: 12, concurrency: 3 }), {
      startImmediately: true,
    });
    assert.deepEqual(prepared, [10, 11]);

    yield* Deferred.succeed(finishOldWork, undefined);
    assert.equal(yield* Fiber.join(third), "replaced");
    assert.isTrue(yield* Deferred.isDone(oldDrained));
    assert.isFalse(oldInterrupted);
    assert.deepEqual(yield* Queue.take(claims), { revision: 12, concurrency: 3, owner });
  }),
);

it.effect("rolls back a failed preparation and can retry the same revision", () =>
  Effect.gen(function* () {
    const heldBy = yield* Queue.unbounded<number>();
    const oldRetired = yield* Deferred.make<void>();
    const newReleased = yield* Deferred.make<void>();
    let failPreparation = true;

    const manager = yield* WorkerGenerations.make(
      { revision: 1, concurrency: 1 },
      ({ revision, awaitRetired }) =>
        Effect.gen(function* () {
          if (revision === 2 && failPreparation) {
            yield* Effect.addFinalizer(() => Deferred.succeed(newReleased, undefined));
            return yield* Effect.fail("worker preparation failed");
          }
          return Effect.gen(function* () {
            yield* Queue.offer(heldBy, revision);
            yield* awaitRetired;
            if (revision === 1) yield* Deferred.succeed(oldRetired, undefined);
          });
        }),
    );

    assert.equal(yield* Queue.take(heldBy), 1);
    const replacement = manager.replace({ revision: 2, concurrency: 2 });
    assert.equal(
      yield* Effect.match(replacement, { onFailure: (error) => error, onSuccess: () => undefined }),
      "worker preparation failed",
    );
    assert.isTrue(yield* Deferred.isDone(newReleased));
    assert.isFalse(yield* Deferred.isDone(oldRetired));

    failPreparation = false;
    assert.equal(yield* replacement, "replaced");
    yield* Deferred.await(oldRetired);
    assert.equal(yield* Queue.take(heldBy), 2);
  }),
);

it.effect("cleans up a cancelled preparation and releases workers with the owner scope", () =>
  Effect.gen(function* () {
    const preparing = yield* Deferred.make<void>();
    const candidateReleased = yield* Deferred.make<void>();
    const inFlight = yield* Deferred.make<void>();
    const incumbentReleased = yield* Deferred.make<void>();
    const incumbentRetired = yield* Deferred.make<void>();

    yield* Effect.scoped(
      Effect.gen(function* () {
        const manager = yield* WorkerGenerations.make(
          { revision: 1, concurrency: 1 },
          ({ revision, retired, awaitRetired }) =>
            Effect.gen(function* () {
              if (revision === 2) {
                yield* Effect.addFinalizer(() => Deferred.succeed(candidateReleased, undefined));
                yield* Deferred.succeed(preparing, undefined);
                return yield* Effect.never;
              }
              yield* Effect.addFinalizer(() => Deferred.succeed(incumbentReleased, undefined));
              return Effect.gen(function* () {
                assert.isFalse(retired());
                yield* Deferred.succeed(inFlight, undefined);
                yield* awaitRetired;
                yield* Deferred.succeed(incumbentRetired, undefined);
              });
            }),
        );

        yield* Deferred.await(inFlight);
        const replacing = yield* manager
          .replace({ revision: 2, concurrency: 2 })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(preparing);
        yield* Fiber.interrupt(replacing);
        assert.isTrue(yield* Deferred.isDone(candidateReleased));
        assert.isFalse(yield* Deferred.isDone(incumbentReleased));
      }),
    );

    assert.isFalse(yield* Deferred.isDone(incumbentRetired));
    assert.isTrue(yield* Deferred.isDone(incumbentReleased));
  }),
);
