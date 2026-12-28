import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Sqlite from "../persistence/Sqlite.ts";
import { readDirectTurns } from "./directTurns.ts";
import { DAY_MS, insertRun, NOW } from "./directTurns.testFixtures.ts";

const read = readDirectTurns(NOW - 30 * DAY_MS);

it.effect("counts a turn a person typed and a model finished, under the model that answered", () =>
  Effect.gen(function* () {
    yield* insertRun({
      id: "typed",
      model: "gemini-4-neon",
      served: "gemini-4-neon-high",
      instance: "agy",
    });
    const turns = yield* read;
    assert.strictEqual(turns.length, 1);
    assert.strictEqual(turns[0]?.servedModel, "gemini-4-neon-high");
    assert.deepStrictEqual(turns[0]?.route, { instanceId: "agy", slug: "gemini-4-neon" });
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("falls back to the model asked for when the provider reported none", () =>
  Effect.gen(function* () {
    yield* insertRun({ id: "silent", model: "muse-ember-1.1", served: null, instance: "muse" });
    const turns = yield* read;
    assert.deepStrictEqual(
      turns.map((turn) => turn.servedModel),
      ["muse-ember-1.1"],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("leaves out everything the stack runs on its own", () =>
  Effect.gen(function* () {
    yield* insertRun({ id: "typed", model: "claude-opus-5-5", served: "claude-opus-5-5" });
    yield* insertRun({
      id: "agent",
      model: "claude-haiku-5-5",
      message: { createdBy: "agent", creationSource: "mcp" },
    });
    yield* insertRun({
      id: "provider",
      model: "claude-haiku-5-5",
      message: { createdBy: "agent", creationSource: "provider" },
    });
    yield* insertRun({
      id: "relay",
      model: "hy4",
      message: { createdBy: "user", creationSource: "web", senderThreadId: "thread-2" },
    });
    yield* insertRun({
      id: "notice",
      model: "hy4",
      message: { createdBy: "user", creationSource: "server", notification: { kind: "pr" } },
    });
    yield* insertRun({
      id: "done",
      model: "hy4",
      message: {
        createdBy: "user",
        creationSource: "server",
        delegatedCompletion: { taskId: "t" },
      },
    });
    yield* insertRun({
      id: "script",
      model: "hy4",
      message: { createdBy: "user", creationSource: "server", workflowScript: { id: "s" } },
    });
    yield* insertRun({
      id: "scheduled",
      model: "hy4",
      message: { createdBy: "user", creationSource: "server", scheduledTaskId: "task" },
    });
    yield* insertRun({
      id: "compact",
      model: "hy4",
      message: { createdBy: "user", creationSource: "server", idleCompaction: true },
    });
    yield* insertRun({ id: "legacy", model: "hy4", message: {} });
    const turns = yield* read;
    assert.deepStrictEqual(
      turns.map((turn) => turn.servedModel),
      ["claude-opus-5-5"],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("counts finished turns only, and only within the window", () =>
  Effect.gen(function* () {
    yield* insertRun({ id: "ok" });
    for (const status of ["failed", "cancelled", "interrupted", "running", "queued"]) {
      yield* insertRun({ id: status, status });
    }
    yield* insertRun({ id: "old", daysAgo: 45 });
    assert.strictEqual((yield* read).length, 1);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("counts a retry once: a continuation of a finished turn is the same turn", () =>
  Effect.gen(function* () {
    // The first try finished; a restart and a manual continue replayed it.
    yield* insertRun({ id: "first", daysAgo: 3 });
    yield* insertRun({ id: "replay", daysAgo: 2, restartOf: "first" });
    yield* insertRun({ id: "continue", daysAgo: 2, manualOf: "first" });
    // The first try failed, so its continuation is the run that finished the work.
    yield* insertRun({ id: "failed-first", status: "failed", daysAgo: 3 });
    yield* insertRun({ id: "rescue", daysAgo: 2, manualOf: "failed-first" });
    const turns = yield* read;
    assert.strictEqual(turns.length, 2);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
