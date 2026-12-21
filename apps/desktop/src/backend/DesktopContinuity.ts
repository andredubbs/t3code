// @effect-diagnostics nodeBuiltinImport:off - The credential and owner record require O_NOFOLLOW and fstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

import {
  parseHostRecord,
  readRegularFile,
  safely,
  secretPattern,
  signedBy,
} from "./DesktopContinuityRecord.ts";
export type ResolveLaunchSecret = (
  port: number,
  onAdopt?: () => void,
) => Effect.Effect<string | undefined>;

export const supported = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  environment.platform === "darwin" && environment.isPackaged && !environment.isDevelopment;

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const context = yield* Effect.context<
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >();
  const path = environment.path;
  const directory = path.join(environment.baseDir, "runtime", "desktop-continuity");
  const enabledPath = path.join(directory, "enabled");
  const secretPath = path.join(directory, "secret.bin");
  const hostPath = path.join(directory, "host.json");
  const encryptionAvailable = safeStorage.isEncryptionAvailable.pipe(
    Effect.orElseSucceed(() => false),
  );
  const isHomeLocked = DesktopHomeOwner.isHomeOwnershipLocked().pipe(
    Effect.provideContext(context),
  );
  const readLiveHomeOwner = DesktopHomeOwner.readLiveHomeOwner().pipe(
    Effect.provideContext(context),
  );
  const updateHandoffDeadline = DesktopHomeOwner.updateHandoffDeadline().pipe(
    Effect.provideContext(context),
  );

  const readHostRecord = safely(async () => {
    const info = await NodeFSP.lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
      return undefined;
    }
    const bytes = await readRegularFile(hostPath, 4096, true);
    return bytes === undefined ? undefined : parseHostRecord(bytes);
  });

  const findLiveHost = Effect.fn("DesktopContinuity.findLiveHost")(function* (port?: number) {
    if (!(yield* isHomeLocked)) return undefined;
    const record = yield* readHostRecord;
    if (record === undefined || (port !== undefined && record.port !== port)) return undefined;
    const matches = (owner: DesktopHomeOwner.HomeOwner) =>
      owner.pid === record.pid && owner.port === record.port;
    const hasRecordedOwner = Effect.gen(function* () {
      const owner = yield* readLiveHomeOwner;
      if (Option.isNone(owner) || !matches(owner.value)) return false;
      // The prior desktop can leave a valid owner record while its detached backend drains.
      return (
        owner.value.serverVersion === environment.appVersion ||
        (yield* updateHandoffDeadline) === undefined
      );
    });
    if (!(yield* hasRecordedOwner) || !(yield* encryptionAvailable)) return undefined;

    const ciphertext = yield* safely(() => readRegularFile(secretPath, 4096, true));
    if (ciphertext === undefined || ciphertext.length === 0) return undefined;
    const secret = yield* safeStorage
      .decryptString(ciphertext)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (secret === undefined || !secretPattern.test(secret)) return undefined;

    if (!signedBy(record, secret)) return undefined;
    if (!(yield* hasRecordedOwner) || !(yield* isHomeLocked)) return undefined;
    return { secret, port: record.port };
  });

  const createSecret = Effect.gen(function* () {
    const enabled = yield* safely(
      async () => (await readRegularFile(enabledPath, 32, false))?.toString("utf8").trim() === "1",
    );
    if (!enabled || !(yield* encryptionAvailable)) return undefined;

    const secret = NodeCrypto.randomBytes(32).toString("hex");
    const ciphertext = yield* safeStorage
      .encryptString(secret)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (ciphertext === undefined || ciphertext.length === 0 || (yield* isHomeLocked)) {
      return undefined;
    }
    const persisted = yield* safely(async () => {
      // The opt-in file can be created before the desktop has secured the directory.
      await using dir = await NodeFSP.open(
        directory,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
      );
      if ((await dir.stat()).uid !== process.getuid?.()) return false;
      await dir.chmod(0o700);

      const temporaryPath = path.join(directory, `.secret-${NodeCrypto.randomUUID()}.tmp`);
      try {
        {
          await using file = await NodeFSP.open(temporaryPath, "wx", 0o600);
          await file.chmod(0o600);
          await file.writeFile(ciphertext);
          await file.sync();
        }
        await NodeFSP.rename(temporaryPath, secretPath);
        return true;
      } finally {
        await NodeFSP.rm(temporaryPath, { force: true });
      }
    });
    return persisted ? secret : undefined;
  });

  const resolveLaunchSecret: ResolveLaunchSecret = Effect.fn(
    "DesktopContinuity.resolveLaunchSecret",
  )(function* (port, onAdopt) {
    const live = yield* findLiveHost(port);
    if (live !== undefined) {
      onAdopt?.();
      return live.secret;
    }
    if (yield* isHomeLocked) return undefined;
    return yield* createSecret;
  });

  return {
    findLivePort: findLiveHost().pipe(Effect.map((live) => live?.port)),
    resolveLaunchSecret,
  };
});
