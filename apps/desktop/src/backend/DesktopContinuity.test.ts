// @effect-diagnostics nodeBuiltinImport:off -- Test actual OS modes, locks and crypto without Keychain.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE, DESKTOP_UPDATE_IN_PROGRESS_TTL_MS } from "@t3tools/contracts/desktopBootstrap";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopContinuityRecord from "./DesktopContinuityRecord.ts";
import * as DesktopContinuity from "./DesktopContinuity.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";

const port = 43210;

function writeRecord(
  directory: string,
  secret: string,
  overrides: Partial<{ readonly pid: number; readonly port: number; readonly proof: string }> = {},
) {
  const record = {
    protocol: 1,
    pid: process.pid,
    port,
    socket: "/private/tmp/t3-desktop-continuity-test.sock",
    nonce: "ab".repeat(16),
    ...overrides,
  };
  const proof =
    overrides.proof ??
    NodeCrypto.createHmac("sha256", secret)
      .update(JSON.stringify([1, record.pid, record.port, record.socket, record.nonce]))
      .digest("hex");
  return NodeFSP.writeFile(
    NodePath.join(directory, "host.json"),
    JSON.stringify({ ...record, proof }),
    {
      mode: 0o600,
    },
  );
}

function withLock<A, E, R>(stateDir: string, effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "server-owner.sqlite"));
      lock.exec("BEGIN EXCLUSIVE");
      return lock;
    }),
    () => effect,
    (lock) => Effect.sync(() => lock.close()),
  );
}

const fixture = Effect.fnUntraced(function* (available = true) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-continuity-" });
  const directory = NodePath.join(home, "runtime", "desktop-continuity");
  const stateDir = NodePath.join(home, "userdata");
  const enabledPath = NodePath.join(directory, "enabled");
  const secretPath = NodePath.join(directory, "secret.bin");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o755 });
  yield* fs.makeDirectory(stateDir);
  const environment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: home,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "0.0.2",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provideMerge(DesktopConfig.layerTest({ T3CODE_HOME: home })));

  // This substitute tests the storage boundary without opening Electron or Keychain.
  const encryptionKey = NodeCrypto.randomBytes(32);
  let decryptCalls = 0;
  const storage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(available),
    encryptString: (value) =>
      Effect.sync(() => {
        const nonce = NodeCrypto.randomBytes(12);
        const cipher = NodeCrypto.createCipheriv("aes-256-gcm", encryptionKey, nonce);
        const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
      }),
    decryptString: (value) =>
      Effect.try({
        try: () => {
          decryptCalls++;
          const decipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            encryptionKey,
            value.subarray(0, 12),
          );
          decipher.setAuthTag(value.subarray(12, 28));
          return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString(
            "utf8",
          );
        },
        catch: (cause) => new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause }),
      }),
    selectedStorageBackend: Effect.succeedNone,
  });

  const make = DesktopContinuity.make.pipe(Effect.provide(Layer.mergeAll(environment, storage)));
  const enable = Effect.promise(() => NodeFSP.writeFile(enabledPath, "1\n"));
  const writeRuntime = (ownerPort: number, serverVersion?: string) =>
    NodeFSP.writeFile(
      NodePath.join(stateDir, "server-runtime.json"),
      JSON.stringify({ pid: process.pid, port: ownerPort, serverVersion }),
    );
  return {
    directory,
    updateMarkerPath: NodePath.join(home, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
    stateDir,
    secretPath,
    enabledPath,
    enable,
    make,
    environment,
    writeRuntime,
    decryptCalls: () => decryptCalls,
  };
});

describe("DesktopContinuity", () => {
  it.effect("persists a fresh ciphertext in a private directory on each cold launch", () =>
    Effect.gen(function* () {
      const home = yield* fixture();
      const firstApp = yield* home.make;
      assert.isUndefined(yield* firstApp.resolveLaunchSecret(port));
      yield* home.enable;
      const secret = yield* firstApp.resolveLaunchSecret(port);
      assert.match(secret ?? "", /^[0-9a-f]{64}$/);
      const firstCiphertext = yield* Effect.promise(() => NodeFSP.readFile(home.secretPath));

      // A matching record with a live PID still cannot authorize reuse without the home lock.
      yield* Effect.promise(() => writeRecord(home.directory, secret!));
      yield* Effect.promise(() => home.writeRuntime(port));
      const secondApp = yield* home.make;
      const replacement = yield* secondApp.resolveLaunchSecret(port);
      assert.match(replacement ?? "", /^[0-9a-f]{64}$/);
      assert.notEqual(replacement, secret);
      assert.equal(home.decryptCalls(), 0);

      const details = yield* Effect.promise(async () => ({
        directoryMode: (await NodeFSP.stat(home.directory)).mode & 0o777,
        fileMode: (await NodeFSP.stat(home.secretPath)).mode & 0o777,
        ciphertext: await NodeFSP.readFile(home.secretPath),
        names: await NodeFSP.readdir(home.directory),
      }));
      assert.equal(details.directoryMode, 0o700);
      assert.equal(details.fileMode, 0o600);
      assert.isFalse(details.ciphertext.equals(firstCiphertext));
      assert.isFalse(details.ciphertext.includes(replacement!));
      assert.sameMembers(details.names, ["enabled", "host.json", "secret.bin"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reattaches to the signed running owner after the opt-in is removed", () =>
    Effect.gen(function* () {
      const home = yield* fixture();
      yield* home.enable;
      const firstApp = yield* home.make;
      const secret = yield* firstApp.resolveLaunchSecret(port);
      assert.isString(secret);
      yield* Effect.promise(async () => {
        await writeRecord(home.directory, secret!);
        await home.writeRuntime(port);
        await NodeFSP.unlink(home.enabledPath);
      });
      const secondApp = yield* home.make;
      yield* withLock(
        home.stateDir,
        Effect.gen(function* () {
          assert.equal(yield* secondApp.findLivePort, port);
          let attachOnly = false;
          assert.isTrue(
            (yield* secondApp.resolveLaunchSecret(port, () => {
              attachOnly = true;
            })) === secret,
          );
          assert.isTrue(attachOnly);
          const marker = NodePath.join(home.directory, "host.json");
          assert.equal(
            yield* DesktopContinuityRecord.servingPid(marker, port, secret!),
            process.pid,
          );
          assert.isUndefined(yield* DesktopContinuityRecord.servingPid(marker, port + 1, secret!));
          assert.isUndefined(
            yield* DesktopContinuityRecord.servingPid(marker, port, "ab".repeat(32)),
          );
          assert.isUndefined(yield* secondApp.resolveLaunchSecret(port + 1));
        }),
      );
      assert.isUndefined(yield* secondApp.resolveLaunchSecret(port));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves ciphertext during unsigned and mismatched ownership conflicts", () =>
    Effect.gen(function* () {
      const home = yield* fixture();
      yield* home.enable;
      const continuity = yield* home.make;
      const secret = yield* continuity.resolveLaunchSecret(port);
      assert.isString(secret);
      yield* withLock(
        home.stateDir,
        Effect.gen(function* () {
          const before = yield* Effect.promise(() => NodeFSP.readFile(home.secretPath));
          assert.isUndefined(yield* continuity.resolveLaunchSecret(port));
          yield* Effect.promise(async () => {
            await writeRecord(home.directory, secret!);
            await home.writeRuntime(port + 1);
          });
          assert.isUndefined(yield* continuity.resolveLaunchSecret(port));
          assert.equal(home.decryptCalls(), 0);
          yield* Effect.promise(async () => {
            await home.writeRuntime(port);
            await writeRecord(home.directory, secret!, { proof: "0".repeat(64) });
          });
          assert.isUndefined(yield* continuity.resolveLaunchSecret(port));
          const after = yield* Effect.promise(() => NodeFSP.readFile(home.secretPath));
          assert.isTrue(after.equals(before));
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not reattach to the previous version while it drains after an update", () =>
    Effect.gen(function* () {
      const home = yield* fixture();
      yield* home.enable;
      const continuity = yield* home.make;
      const secret = yield* continuity.resolveLaunchSecret(port);
      assert.isString(secret);
      const startedAt = yield* Clock.currentTimeMillis;
      const expiresAt = startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS;
      yield* Effect.promise(async () => {
        await writeRecord(home.directory, secret!);
        await home.writeRuntime(port, "0.0.1");
        await NodeFSP.writeFile(home.updateMarkerPath, JSON.stringify({ startedAt, expiresAt }));
      });
      yield* withLock(
        home.stateDir,
        Effect.gen(function* () {
          yield* TestClock.adjust("75 seconds");
          assert.isUndefined(yield* continuity.findLivePort);
          assert.isUndefined(yield* continuity.resolveLaunchSecret(port));

          yield* TestClock.adjust("45 seconds");
          assert.equal(yield* continuity.findLivePort, port);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the protected secret in the packaged primary bootstrap and renderer token", () =>
    Effect.gen(function* () {
      const home = yield* fixture();
      yield* home.enable;
      const continuity = yield* home.make;
      const configuration = yield* DesktopBackendConfiguration.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            home.environment,
            DesktopState.layer,
            DesktopAppSettings.layerTest(),
            DesktopWslEnvironment.layerTest(),
            DesktopWslServerTree.layerTest().pipe(Layer.provide(home.environment)),
            Layer.mock(DesktopServerExposure.DesktopServerExposure, {
              backendConfig: Effect.succeed({
                port,
                bindHost: "127.0.0.1",
                httpBaseUrl: new URL(`http://127.0.0.1:${port}`),
                tailscaleServeEnabled: false,
                tailscaleServePort: 443,
              }),
            }),
            Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, {
              installIntoProcess: Effect.succeed(true),
              updates: Stream.empty,
            }),
          ),
        ),
      );
      assert.isFunction(configuration.setContinuityResolver);
      yield* configuration.setContinuityResolver!(continuity.resolveLaunchSecret);
      const managed = yield* configuration.resolvePrimary;
      const secret = managed.bootstrap.desktopBootstrapSecret;
      assert.match(secret ?? "", /^[0-9a-f]{64}$/);
      assert.deepEqual(managed.args.slice(2), [
        managed.entryPath,
        "__desktop-bridge",
        "--bootstrap-fd",
        "3",
      ]);
      assert.equal(managed.bootstrapDelivery, "fd3");
      assert.equal(managed.bootstrap.port, port);
      assert.deepEqual(
        [
          managed.bootstrap.desktopTelemetryFd,
          managed.bootstrap.desktopTelemetryControlFd,
          managed.bootstrap.desktopBrowserFd,
          managed.bootstrap.desktopBrowserControlFd,
        ],
        [4, 5, 6, 7],
      );
      assert.equal(
        yield* configuration.currentBootstrapToken,
        managed.bootstrap.desktopBootstrapToken,
      );
      assert.isFalse(managed.args.includes(secret!));
      assert.isFalse(Object.values(managed.env).includes(secret!));

      yield* Effect.promise(() => NodeFSP.unlink(home.enabledPath));
      const unmanaged = yield* configuration.resolvePrimary;
      assert.deepEqual(unmanaged.args.slice(2), [unmanaged.entryPath, "--bootstrap-fd", "3"]);
      assert.notEqual(unmanaged.bootstrap.desktopBootstrapSecret, secret);
      assert.equal(
        yield* configuration.currentBootstrapToken,
        unmanaged.bootstrap.desktopBootstrapToken,
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoServices.layer))),
  );

  it.effect("leaves the opt-in inactive when safeStorage cannot encrypt", () =>
    Effect.gen(function* () {
      const home = yield* fixture(false);
      yield* home.enable;
      const continuity = yield* home.make;
      assert.isUndefined(yield* continuity.resolveLaunchSecret(port));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(home.secretPath));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
