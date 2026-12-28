import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { dispatchAllowed } from "./McpStopGuard.ts";

const thread = ThreadId.make("test-thread");
const first = RunId.make("first");
const second = RunId.make("second");

it.effect(
  "blocks a late tool before provider acknowledgement and after restart until a fresh run",
  () =>
    Effect.gen(function* () {
      const stopped = new Set<RunId>();
      let active: RunId | null = first;
      const open = () => ({
        getThreadShell: () => Effect.succeed({ activeRunId: active, latestRunId: second }),
        hasRunInterruptRequest: (_: ThreadId, run: RunId) => Effect.succeed(stopped.has(run)),
      });
      expect(yield* dispatchAllowed(open(), thread)).toBe(true);
      stopped.add(first);
      expect(yield* dispatchAllowed(open(), thread)).toBe(false);
      expect(yield* dispatchAllowed(open(), thread)).toBe(false);
      active = null;
      expect(yield* dispatchAllowed(open(), thread)).toBe(false);
      active = second;
      expect(yield* dispatchAllowed(open(), thread)).toBe(true);
    }),
);

it.effect("rejects changed ownership and unavailable evidence", () =>
  Effect.gen(function* () {
    let active = first;
    const reader = {
      getThreadShell: () => Effect.succeed({ activeRunId: active, latestRunId: active }),
      hasRunInterruptRequest: () =>
        Effect.sync(() => {
          active = second;
          return false;
        }),
    };
    expect(yield* dispatchAllowed(reader, thread)).toBe(false);
    expect(
      yield* dispatchAllowed({ ...reader, getThreadShell: () => Effect.succeed(null) }, thread),
    ).toBe(false);
    expect(
      yield* dispatchAllowed(
        { ...reader, hasRunInterruptRequest: () => Effect.fail("busy") },
        thread,
      ),
    ).toBe(false);
  }),
);
