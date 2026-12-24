import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

type StopReader<E> = {
  readonly getThreadShell: (id: ThreadId) => Effect.Effect<
    {
      readonly activeRunId: RunId | null;
      readonly latestRunId: RunId | null;
    } | null,
    E
  >;
  readonly hasRunInterruptRequest: (id: ThreadId, run: RunId) => Effect.Effect<boolean, E>;
};

// Read the durable stop marker at dispatch. A still-running provider and its
// valid session token can outlive Stop. A new run has a separate identity.
export const dispatchAllowed = Effect.fn("McpStopGuard.dispatchAllowed")(
  function* <E>(reader: StopReader<E>, threadId: ThreadId) {
    const shell = yield* reader.getThreadShell(threadId);
    const run = shell?.activeRunId ?? shell?.latestRunId;
    if (run == null || (yield* reader.hasRunInterruptRequest(threadId, run))) return false;
    // A stop can settle a run while the indexed check is in flight.
    const current = yield* reader.getThreadShell(threadId);
    return current?.activeRunId === run;
  },
  (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
);
