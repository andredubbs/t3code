/**
 * The current "why is this thread waiting" line per thread, shared by the sweep that derives it
 * and the sockets that show it. Memory only: the next sweep rebuilds it after a restart.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export interface WaitReasonBoardShape {
  readonly get: (threadId: ThreadId) => string | undefined;
  readonly threadIds: () => ReadonlyArray<ThreadId>;
  /** The title a phone sends back on rename, without any reason it was shown in front. */
  readonly plainTitle: (threadId: ThreadId, title: string) => string;
  /** What an unfinished thread is doing next, or needs from the user. */
  readonly outcome: (threadId: ThreadId) => string | undefined;
  /** Replaces every reason and announces the threads whose line changed. */
  readonly replace: (next: ReadonlyMap<ThreadId, string>) => Effect.Effect<void>;
  readonly replaceOutcomes: (next: ReadonlyMap<ThreadId, string>) => Effect.Effect<void>;
  /** Which model a thread away from its own is standing in for, or the one it just returned to. */
  readonly detour: (threadId: ThreadId) => string | undefined;
  readonly replaceDetours: (next: ReadonlyMap<ThreadId, string>) => Effect.Effect<void>;
  readonly changes: Stream.Stream<ReadonlyArray<ThreadId>>;
}

export function makeWaitReasonBoard(): WaitReasonBoardShape {
  let current: ReadonlyMap<ThreadId, string> = new Map();
  let outcomes: ReadonlyMap<ThreadId, string> = new Map();
  let detours: ReadonlyMap<ThreadId, string> = new Map();
  // A rename box opened a few sweeps ago still holds an older line.
  const recent = new Map<ThreadId, Array<string>>();
  const updates = Effect.runSync(PubSub.unbounded<ReadonlyArray<ThreadId>>());
  const change = (before: ReadonlyMap<ThreadId, string>, next: ReadonlyMap<ThreadId, string>) => {
    const changed = [...new Set([...before.keys(), ...next.keys()])].filter(
      (threadId) => before.get(threadId) !== next.get(threadId),
    );
    for (const [threadId, line] of next) {
      const lines = recent.get(threadId) ?? [];
      if (!lines.includes(line)) recent.set(threadId, [line, ...lines].slice(0, 12));
    }
    return changed.length === 0 ? Effect.void : PubSub.publish(updates, changed);
  };
  return {
    get: (threadId) => current.get(threadId),
    outcome: (threadId) => outcomes.get(threadId),
    detour: (threadId) => detours.get(threadId),
    threadIds: () => [...new Set([...current.keys(), ...outcomes.keys(), ...detours.keys()])],
    plainTitle: (threadId, title) => {
      const shown = (recent.get(threadId) ?? []).find((line) => title.startsWith(`${line} - `));
      return shown === undefined ? title : title.slice(shown.length + 3);
    },
    replace: (next) =>
      Effect.suspend(() => {
        const published = change(current, next);
        current = next;
        return published;
      }),
    replaceOutcomes: (next) =>
      Effect.suspend(() => {
        const published = change(outcomes, next);
        outcomes = next;
        return published;
      }),
    replaceDetours: (next) =>
      Effect.suspend(() => {
        const published = change(detours, next);
        detours = next;
        return published;
      }),
    changes: Stream.fromPubSub(updates),
  };
}

export const WaitReasonBoard = Context.Reference<WaitReasonBoardShape>(
  "t3/orchestration-v2/WaitReasonBoard",
  { defaultValue: makeWaitReasonBoard },
);
