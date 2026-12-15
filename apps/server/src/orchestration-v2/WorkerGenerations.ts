import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

interface WorkerGenerationPolicy {
  readonly revision: number;
  readonly concurrency: number;
}

interface WorkerGenerationOptions extends WorkerGenerationPolicy {
  readonly retired: () => boolean;
  readonly awaitRetired: Effect.Effect<void>;
}

// The factory prepares a generation inside its own scope before yielding its claim loop.
// The loop must return after retirement and after its in-flight work has drained.
export const make = Effect.fn("WorkerGenerations.make")(function* <E, PrepareContext, RunContext>(
  initial: WorkerGenerationPolicy,
  prepare: (
    options: WorkerGenerationOptions,
  ) => Effect.Effect<Effect.Effect<void, never, RunContext>, E, PrepareContext>,
) {
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<Exclude<PrepareContext | RunContext, Scope.Scope>>();
  const mutex = yield* Semaphore.make(1);
  let current:
    | {
        readonly revision: number;
        readonly retirement: Deferred.Deferred<void>;
        readonly fiber: Fiber.Fiber<void, E>;
      }
    | undefined;
  let draining: Fiber.Fiber<void, E> | undefined;

  const replace = Effect.fn("WorkerGenerations.replace")(
    ({ revision, concurrency }: WorkerGenerationPolicy) =>
      mutex.withPermit(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (current !== undefined && revision <= current.revision) {
              return "unchanged" as const;
            }
            if (draining !== undefined) {
              yield* restore(Fiber.await(draining));
              draining = undefined;
            }

            const prepared = yield* Deferred.make<void>();
            const activate = yield* Deferred.make<void>();
            const retirement = yield* Deferred.make<void>();
            const retired = () => Deferred.isDoneUnsafe(retirement);
            const fiber = yield* Effect.scoped(
              Effect.gen(function* () {
                const daemon = yield* prepare({
                  revision,
                  concurrency,
                  retired,
                  awaitRetired: Deferred.await(retirement),
                });
                yield* Deferred.succeed(prepared, undefined);
                yield* Deferred.await(activate);
                yield* daemon.pipe(
                  Effect.onExit((exit) => {
                    if (Exit.isFailure(exit)) {
                      return Cause.hasInterruptsOnly(exit.cause)
                        ? Effect.void
                        : Effect.logError(
                            "Orchestration worker generation failed",
                            { revision },
                            exit.cause,
                          );
                    }
                    return retired()
                      ? Effect.void
                      : Effect.logError(
                          "Orchestration worker generation exited before retirement",
                          { revision },
                        );
                  }),
                );
              }),
            ).pipe(Effect.provideContext(context), Effect.forkIn(scope));

            yield* restore(Effect.raceFirst(Deferred.await(prepared), Fiber.join(fiber))).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) ? Fiber.interrupt(fiber) : Effect.void,
              ),
            );

            // Commit before opening the new generation's claim loop.
            if (current !== undefined) {
              draining = current.fiber;
              yield* Deferred.succeed(current.retirement, undefined);
            }
            current = { revision, retirement, fiber };
            yield* Deferred.succeed(activate, undefined);
            return "replaced" as const;
          }),
        ),
      ),
  );

  yield* replace(initial);
  return { replace };
});
