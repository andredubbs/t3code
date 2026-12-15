import * as Path from "effect/Path";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";

export const filename = "launch-tuning.json";
export const reloadInterval = "2 seconds";
const maxFileBytes = 8 * 1024;

const boundedInteger = (minimum: number, maximum: number) =>
  Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const Settings = Schema.Struct({
  agentIntakeConcurrency: boundedInteger(1, 16),
  workerConcurrency: boundedInteger(2, 12),
  workerLivenessPollMs: boundedInteger(1_000, 60_000),
  backgroundPriorityAgingMs: boundedInteger(1_000, 120_000),
  backgroundStartSevereIntervalMs: boundedInteger(100, 10_000),
  backgroundStartModerateIntervalMs: boundedInteger(100, 10_000),
  backgroundStartRecoveryIntervalMs: boundedInteger(100, 10_000),
});
export type Settings = typeof Settings.Type;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Settings), {
  onExcessProperty: "error",
});

interface Snapshot {
  readonly settings: Settings;
  readonly changed: Effect.Effect<void>;
}

export const defaultSnapshot: Snapshot = { settings: {}, changed: Effect.never };

export class LaunchTuning extends Context.Service<
  LaunchTuning,
  { readonly snapshot: () => Snapshot }
>()("t3/orchestration-v2/LaunchTuning") {}

const make = Effect.gen(function* () {
  // Standalone stores and replay fixtures can run without a configured server.
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  if (config === undefined || fs === undefined || paths === undefined) {
    return LaunchTuning.of({ snapshot: () => defaultSnapshot });
  }

  const path = paths.join(config.stateDir, filename);
  const read = Effect.gen(function* () {
    const info = yield* fs.stat(path);
    if (info.type !== "File" || info.size > BigInt(maxFileBytes)) return null;
    const content = yield* fs
      .stream(path, { bytesToRead: maxFileBytes + 1 })
      .pipe(Stream.decodeText(), Stream.mkString);
    return Buffer.byteLength(content) > maxFileBytes ? null : content;
  }).pipe(
    Effect.catch((error) =>
      // A disappearance between stat and open has the same meaning as an absent file.
      Effect.succeed(error.reason._tag === "NotFound" ? "{}" : null),
    ),
  );

  let changed = Deferred.makeUnsafe<void>();
  let snapshot: Snapshot = { settings: {}, changed: Deferred.await(changed) };
  let lastRead: string | null | undefined;
  let warned = false;
  const refresh = Effect.gen(function* () {
    const content = yield* read;
    if (content === lastRead) return;
    lastRead = content;
    const decoded = content === null ? Option.none<Settings>() : decode(content);
    if (Option.isNone(decoded)) {
      if (warned) return;
      warned = true;
      yield* Effect.logWarning("Ignoring invalid or unreadable launch tuning", { path });
      return;
    }

    warned = false;
    const settings = decoded.value;
    if (
      Object.keys(Settings.fields).every((key) => {
        const field = key as keyof Settings;
        return settings[field] === snapshot.settings[field];
      })
    )
      return;

    const previous = changed;
    changed = Deferred.makeUnsafe<void>();
    snapshot = { settings, changed: Deferred.await(changed) };
    yield* Deferred.succeed(previous, undefined);
  });

  yield* refresh;
  yield* Effect.sleep(reloadInterval).pipe(
    Effect.andThen(refresh),
    Effect.forever,
    Effect.forkScoped,
  );
  return LaunchTuning.of({ snapshot: () => snapshot });
});

export const layer = Layer.effect(LaunchTuning, make);
