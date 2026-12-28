import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "@effect/vitest";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
export const ERROR_MESSAGE = 17;

export const makePartialQuotaReplay = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped();
  const session = "quota-journal-fixture";
  const conversations = path.join(profile, "antigravity-acp", "conversations");
  yield* fs.makeDirectory(conversations, { recursive: true });
  const dbPath = path.join(conversations, `${session}.db`);
  let nextIndex = 0;
  const append = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
      );
      for (const [type, payload] of steps) {
        db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)").run(nextIndex++, type, payload);
      }
    } finally {
      db.close();
    }
  };
  const text = Buffer.from("fixture");
  const finish = (lateSteps: ReadonlyArray<readonly [number, Uint8Array]>) =>
    Effect.gen(function* () {
      const check = yield* watchAntigravityPromptOutcome(profile, session);
      append([
        [USER_INPUT, text],
        [PLANNER_RESPONSE, text],
        [101, text],
      ]);
      const close = NodeSqlite.DatabaseSync.prototype.close;
      const spy = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "close");
      spy.mockImplementationOnce(function (this: NodeSqlite.DatabaseSync) {
        close.call(this);
        append(lateSteps);
      });
      return yield* check({ stopReason: "end_turn" }).pipe(
        Effect.ensuring(Effect.sync(() => spy.mockRestore())),
      );
    });

  return { profile, session, append, finish, text };
});

export const PARTIAL_QUOTA_ERROR = Buffer.from(
  "\u0012RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h59m28s.",
);
