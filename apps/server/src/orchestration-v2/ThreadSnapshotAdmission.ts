import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

// The file-backed SQLite pool has twelve readers. A burst of reconnects must
// leave room for a short lookup without waiting behind every initial snapshot.
// Scope permits to a server and release them before opening the live stream.
const gates = new WeakMap<object, Semaphore.Semaphore>();

export const admitSubscriptionSnapshot = <A, E, R>(
  owner: object,
  load: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let gate = gates.get(owner);
    if (gate === undefined) {
      gate = Semaphore.makeUnsafe(8);
      gates.set(owner, gate);
    }
    return gate.withPermit(load);
  }).pipe(Effect.withSpan("ws.orchestrationV2.admitSubscriptionSnapshot"));
