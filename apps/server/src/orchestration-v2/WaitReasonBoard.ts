/**
 * The current "why is this thread waiting" line per thread, shared by the sweep that derives it
 * and the sockets that show it. Memory only: the next sweep rebuilds it after a restart.
 */
import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export interface WaitReasonBoardShape {
  readonly get: (threadId: ThreadId) => string | undefined;
  readonly threadIds: () => ReadonlyArray<ThreadId>;
  /** The title a phone sends back on rename, without any reason it was shown in front. */
  readonly plainTitle: (threadId: ThreadId, title: string) => string;
  /** Replaces every reason and announces the threads whose line changed. */
  readonly replace: (next: ReadonlyMap<ThreadId, string>) => Effect.Effect<void>;
  readonly changes: Stream.Stream<ReadonlyArray<ThreadId>>;
}

export function makeWaitReasonBoard(): WaitReasonBoardShape {
  let current: ReadonlyMap<ThreadId, string> = new Map();
  // A rename box opened a few sweeps ago still holds an older line.
  const recent = new Map<ThreadId, Array<string>>();
  const updates = Effect.runSync(PubSub.unbounded<ReadonlyArray<ThreadId>>());
  return {
    get: (threadId) => current.get(threadId),
    threadIds: () => [...current.keys()],
    plainTitle: (threadId, title) => {
      const shown = (recent.get(threadId) ?? []).find((line) => title.startsWith(`${line} - `));
      return shown === undefined ? title : title.slice(shown.length + 3);
    },
    replace: (next) =>
      Effect.suspend(() => {
        const changed = [...new Set([...current.keys(), ...next.keys()])].filter(
          (threadId) => current.get(threadId) !== next.get(threadId),
        );
        current = next;
        for (const [threadId, line] of next) {
          const lines = recent.get(threadId) ?? [];
          if (!lines.includes(line)) recent.set(threadId, [line, ...lines].slice(0, 12));
        }
        return changed.length === 0 ? Effect.void : PubSub.publish(updates, changed);
      }),
    changes: Stream.fromPubSub(updates),
  };
}

export const WaitReasonBoard = Context.Reference<WaitReasonBoardShape>(
  "t3/orchestration-v2/WaitReasonBoard",
  { defaultValue: makeWaitReasonBoard },
);
