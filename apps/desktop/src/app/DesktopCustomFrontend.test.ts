import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";

const unused = Effect.die("unused");

describe("DesktopCustomFrontend", () => {
  it.effect("does not reload when a watched build file changes without a new index.html", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-custom-frontend-" });
      const dist = path.join(root, "dist");
      yield* realFs.makeDirectory(path.join(dist, "assets"), { recursive: true });
      yield* realFs.writeFileString(path.join(dist, "index.html"), "<script src=/assets/a.js>");
      yield* realFs.writeFileString(path.join(dist, "assets", "chunk.js"), "export {}");

      // Windows reports an NTFS last-access update after a read as a change event.
      const watches: Array<string> = [];
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const reloads = yield* Ref.make(0);
      const reloaded = yield* Queue.unbounded<void>();
      // The debounce starts its timer as it sees an event; adjusting before then wakes nothing.
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const timers = yield* Queue.unbounded<void>();
      const clock: Clock.Clock = {
        ...testClock,
        sleep: (duration) =>
          Queue.offer(timers, undefined).pipe(Effect.andThen(testClock.sleep(duration))),
      };
      const layer = DesktopCustomFrontend.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, {
              ...realFs,
              watch: (watched, options) => {
                watches.push(watched);
                return options?.recursive ? Stream.fromQueue(events) : Stream.never;
              },
            }),
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              pickFolder: () => unused,
              pickFiles: () => unused,
              showMessageBox: () => unused,
              showMessageBoxSync: () => unused,
              showErrorBox: () => unused,
            }),
            Layer.succeed(DesktopWindow.DesktopWindow, {
              runMainContentsCommand: () =>
                Ref.update(reloads, (n) => n + 1).pipe(
                  Effect.andThen(Queue.offer(reloaded, undefined)),
                ),
            } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.strictEqual(error, undefined);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* Queue.clear(reloaded);
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "assets", "chunk.js") });
        yield* Queue.take(timers);
        yield* testClock.adjust("1 second");

        // The watcher handles one event at a time, so the next timer means this one is done.
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "index.html") });
        yield* Queue.take(timers);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* realFs.writeFileString(
          path.join(dist, "index.html"),
          "<script src=/assets/rebuilt.js>",
        );
        yield* testClock.adjust("1 second");
        yield* Queue.take(reloaded);
        assert.strictEqual(yield* Ref.get(reloads), 2);

        // A managed release can change its index while someone is typing.
        const builds = path.join(root, ".local", "share", "t3-mods", "frontends");
        const managed = path.join(builds, "release");
        yield* realFs.makeDirectory(managed, { recursive: true });
        yield* realFs.writeFileString(path.join(managed, "index.html"), "v1");
        watches.length = 0;
        yield* frontend.choose({ directory: managed }, () => Effect.succeed(true));
        assert.strictEqual(yield* Ref.get(reloads), 3);
        yield* realFs.writeFileString(path.join(managed, "index.html"), "version 2");
        yield* testClock.adjust("1 second");
        assert.deepStrictEqual(watches, []);
        assert.strictEqual(yield* Ref.get(reloads), 3);
        yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.isTrue(watches.includes(yield* realFs.realPath(dist)));
        assert.strictEqual(yield* Ref.get(reloads), 4);
      }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-clears a stale managed customFrontend pin when a newer packaged app boots", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-stale-frontend-" });
      const builds = path.join(root, ".local", "share", "t3-mods", "frontends");
      const staleDir = path.join(builds, "upgrade-d27e-654601");
      const currentDir = path.join(builds, "upgrade-abcd-657402");
      yield* realFs.makeDirectory(staleDir, { recursive: true });
      yield* realFs.makeDirectory(currentDir, { recursive: true });
      yield* realFs.writeFileString(path.join(staleDir, "index.html"), "old");
      yield* realFs.writeFileString(path.join(currentDir, "index.html"), "new");
      const staleReal = yield* realFs.realPath(staleDir);
      const currentReal = yield* realFs.realPath(currentDir);

      const reloads = yield* Ref.make(0);
      const settingsLayer = DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        customFrontend: { directory: staleReal },
      });
      const layer = DesktopCustomFrontend.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, realFs),
            settingsLayer,
            Layer.succeed(ElectronApp.ElectronApp, {
              metadata: Effect.succeed({
                appVersion: "0.1.18-nightly.20261221.657402",
                appPath: "/Applications/T3 Code (Nightly).app",
                isPackaged: true,
                resourcesPath: "/Applications/T3 Code (Nightly).app/Contents/Resources",
                runningUnderArm64Translation: false,
              }),
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              pickFolder: () => unused,
              pickFiles: () => unused,
              showMessageBox: () => unused,
              showMessageBoxSync: () => unused,
              showErrorBox: () => unused,
            }),
            Layer.succeed(DesktopWindow.DesktopWindow, {
              runMainContentsCommand: () => Ref.update(reloads, (n) => n + 1),
            } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ),
        ),
        Layer.merge(settingsLayer),
      );

      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* frontend.start;
        assert.isUndefined(frontend.current());
        assert.isNull((yield* settings.get).customFrontend);
        assert.strictEqual(yield* Ref.get(reloads), 0);

        // A managed frontend matching the running build stays active.
        assert.isFalse(
          DesktopCustomFrontend.isStaleManagedFrontend(
            currentReal,
            "0.1.18-nightly.20261221.657402",
            path,
          ),
        );
        assert.isTrue(
          DesktopCustomFrontend.isStaleManagedFrontend(
            staleReal,
            "0.1.18-nightly.20261221.657402",
            path,
          ),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
