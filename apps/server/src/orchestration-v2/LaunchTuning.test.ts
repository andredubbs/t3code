import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as LaunchTuning from "./LaunchTuning.ts";

const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "launch-tuning-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "keeps the last good settings across a bad edit and reloads replacements and removal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const file = path.join(config.stateDir, LaunchTuning.filename);
      const rejected = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const tuning = yield* LaunchTuning.LaunchTuning;
        const absent = tuning.snapshot();
        assert.deepEqual(absent.settings, {});
        assert.isFalse(yield* fs.exists(file));

        yield* fs.writeFileString(file, '{"agentIntakeConcurrency":2,"workerLivenessPollMs":2000}');
        yield* TestClock.adjust(LaunchTuning.reloadInterval);
        yield* absent.changed;
        const good = tuning.snapshot();
        assert.deepEqual(good.settings, { agentIntakeConcurrency: 2, workerLivenessPollMs: 2_000 });

        yield* fs.writeFileString(file, '{"agentIntakeConcurrency":3,"workerLivenessPollMs":0}');
        yield* TestClock.adjust(LaunchTuning.reloadInterval);
        yield* Deferred.await(rejected);
        assert.strictEqual(tuning.snapshot(), good);

        const replacement = path.join(config.stateDir, "replacement.json");
        yield* fs.writeFileString(replacement, '{"agentIntakeConcurrency":5}');
        yield* fs.rename(replacement, file);
        yield* TestClock.adjust(LaunchTuning.reloadInterval);
        yield* good.changed;
        const replaced = tuning.snapshot();
        assert.deepEqual(replaced.settings, { agentIntakeConcurrency: 5 });

        yield* fs.remove(file);
        yield* TestClock.adjust(LaunchTuning.reloadInterval);
        yield* replaced.changed;
        assert.deepEqual(tuning.snapshot().settings, {});
        assert.isFalse(yield* fs.exists(file));
      }).pipe(
        Effect.provide(
          LaunchTuning.layer.pipe(
            Layer.provide(
              Logger.layer([Logger.make(() => Deferred.doneUnsafe(rejected, Effect.void))], {
                mergeWithExisting: false,
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(configLayer)),
);

it.effect.each([
  "{",
  "null",
  "[]",
  '{"agentIntakeConcurrency":0}',
  '{"agentIntakeConcurrency":17}',
  '{"agentIntakeConcurrency":2.5}',
  '{"workerConcurrency":1}',
  '{"workerConcurrency":13}',
  '{"workerLivenessPollMs":60001}',
  '{"backgroundPriorityAgingMs":999}',
  '{"backgroundStartSevereIntervalMs":99}',
  '{"backgroundStartModerateIntervalMs":10001}',
  '{"backgroundStartRecoveryIntervalMs":"500"}',
  '{"agentIntakeConcurrency":2,"controlLane":false}',
  " ".repeat(8 * 1024) + '{"agentIntakeConcurrency":2}',
])("rejects invalid launch tuning case %# at startup", (invalid) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.writeFileString(path.join(config.stateDir, LaunchTuning.filename), invalid);
    yield* Effect.gen(function* () {
      const tuning = yield* LaunchTuning.LaunchTuning;
      assert.deepEqual(tuning.snapshot().settings, {});
    }).pipe(Effect.provide(LaunchTuning.layer));
  }).pipe(Effect.provide(configLayer)),
);
