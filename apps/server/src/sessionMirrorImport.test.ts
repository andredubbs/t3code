import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "./orchestration-v2/ThreadImportService.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { bringIn, parseMoved } from "./sessionMirror.ts";

const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("A moved conversation must not start anything"),
};
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "session-mirror" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);
const layer = Layer.mergeAll(
  runtime,
  ThreadImportService.layer.pipe(Layer.provide(Layer.mergeAll(runtime, NodeCrypto.layer))),
  Layer.succeed(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("air-env")),
  } as never),
  Layer.succeed(ProjectService.ProjectService)({
    listShells: () =>
      Effect.succeed([{ id: ProjectId.make("project:shared"), workspaceRoot: "/shared" } as never]),
  } as never),
  Layer.succeed(ManagedProjectFolders.ManagedProjectFolders)({
    ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
    folderForThread: () => Effect.succeedSome("/scratch/moved"),
  } as never),
);

const at = "2026-12-22T20:00:00.000Z";
const model = { instanceId: "codex", model: "gpt-5.4" };
const moved = (epoch: number) =>
  parseMoved(
    JSON.stringify({
      version: 1,
      epoch,
      from: "pro",
      environmentId: "pro-env",
      threads: [
        {
          id: "a",
          title: "Shared repo",
          root: "/shared",
          model,
          live: true,
          messages: [
            { role: "user", at, text: "one" },
            { role: "assistant", at, text: "two" },
          ],
        },
        {
          id: "b",
          title: "Elsewhere",
          root: "/only-there",
          model,
          live: true,
          messages: [{ role: "user", at, text: "three" }],
        },
      ],
      drafts: {
        drafts: [
          { environmentId: "pro-env", threadId: "a", text: "half a" },
          { environmentId: null, threadId: null, text: "a new idea" },
        ],
        open: { environmentId: "pro-env", threadId: "a" },
      },
    }),
  )!;

it.effect(
  "opens the other Mac's conversations here with their history, once, and starts nothing",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const first = yield* bringIn(moved(1), Date.parse(at));
      assert.equal(Object.keys(first.threads).length, 3);
      const a = yield* store.getThreadProjection(first.threads.a as never);
      assert.deepEqual(
        a.messages.map((message) => message.text),
        ["one", "two"],
      );
      assert.equal(a.thread.projectId, "project:shared");
      assert.equal(a.runs.length, 0);
      const b = yield* store.getThreadProjection(first.threads.b as never);
      assert.equal(b.thread.projectId, "project:scratch");
      assert.equal(b.thread.worktreePath, "/scratch/moved");
      assert.deepEqual(first.move.open, { environmentId: "air-env", threadId: first.threads.a! });
      assert.deepEqual(
        first.move.drafts.map((draft) => draft.text),
        ["half a", "a new idea"],
      );
      // The same conversation moving again stays the same thread.
      const second = yield* bringIn(moved(2), Date.parse(at));
      assert.deepEqual(second.threads, first.threads);
    }).pipe(Effect.provide(layer)),
);
