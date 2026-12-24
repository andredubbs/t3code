/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- a held process is a plain Node child to its adapter, and the SDK hook that takes it is synchronous */
/**
 * Server side of the provider keeper (../providerKeeper.ts). A held process looks like any
 * child to its adapter. Before shutting down for a restart the server freezes its handles, so
 * teardown never reaches the real process and the next server can take the turn back.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeStream from "node:stream";

import * as NodeSink from "@effect/platform-node/NodeSink";
import * as NodeEffectStream from "@effect/platform-node/NodeStream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";

export const KEEPER_PROTOCOL = 1;
export type HeldProtocol = "claude" | "jsonrpc";

export interface HeldSpawn {
  readonly key: string;
  readonly protocol: HeldProtocol;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

/** How the next spawn of a key should treat a process an earlier server left running. */
export interface HeldMark {
  readonly adopt: ReadonlyArray<string>;
}

export interface HeldListing {
  readonly key: string;
  readonly pid: number | undefined;
  readonly exited: boolean;
  readonly conversations: ReadonlyArray<{
    readonly id: string;
    readonly open: boolean;
    readonly unseen: number;
  }>;
}

export class HeldChild extends NodeEvents.EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** True once the process an earlier server started answered this handle. */
  adopted = false;
  readonly stdout = new NodeStream.PassThrough();
  readonly stderr = new NodeStream.PassThrough();
  readonly stdin: NodeStream.Writable;
  #socket: NodeNet.Socket | undefined;
  #queued: Array<unknown> = [];
  #frozen = false;
  #done = false;
  readonly onDone: () => void;

  constructor(onDone: () => void) {
    super();
    this.onDone = onDone;
    this.stdin = new NodeStream.Writable({
      decodeStrings: false,
      write: (chunk, _encoding, callback) => {
        this.#send({ t: "in", d: chunk.toString() });
        callback();
      },
      final: (callback) => {
        this.#send({ t: "eof" });
        callback();
      },
    });
  }

  #send(value: unknown) {
    if (this.#frozen || this.#done) return;
    if (this.#socket) this.#socket.write(`${JSON.stringify(value)}\n`);
    else this.#queued.push(value);
  }

  attach(socket: NodeNet.Socket, open: unknown) {
    if (this.#frozen) return socket.destroy();
    socket.setEncoding("utf8");
    socket.write(`${JSON.stringify(open)}\n`);
    this.#socket = socket;
    for (const value of this.#queued.splice(0)) this.#send(value);
    let pending = "";
    socket.on("data", (chunk: string) => {
      pending += chunk;
      let at = pending.indexOf("\n");
      while (at >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        at = pending.indexOf("\n");
        if (this.#frozen) continue;
        this.#receive(JSON.parse(line) as Record<string, any>);
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.#exit(1, null));
  }

  #receive(message: Record<string, any>) {
    switch (message.t) {
      case "opened":
        this.pid = message.pid;
        this.adopted = message.adopted;
        this.emit("spawn");
        return;
      case "out":
        this.stdout.write(message.d);
        // Unacknowledged output is what the next server is shown after a restart.
        this.#send({ t: "ack", s: message.s });
        return;
      case "err":
        this.stderr.write(message.d);
        return;
      case "exit":
        if (this.pid === undefined) return this.fail(new Error("Provider process failed to start"));
        this.#exit(message.code, message.signal);
    }
  }

  #exit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.#done || this.#frozen) return;
    this.#done = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.onDone();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }

  fail(error: Error) {
    if (this.#done || this.#frozen) return;
    if (this.listenerCount("error") > 0) this.emit("error", error);
    this.#exit(1, null);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.#frozen || this.#done) return false;
    this.killed = true;
    this.#send({ t: "kill", signal });
    return true;
  }

  /** Stop listening and stop talking. The process keeps running under the keeper. */
  freeze() {
    this.#frozen = true;
  }
}

export interface HeldProcesses {
  readonly spawn: (spawn: HeldSpawn) => HeldChild;
  readonly list: () => Promise<ReadonlyArray<HeldListing>>;
  readonly mark: (key: string, mark: HeldMark) => void;
  readonly kill: (key: string) => Promise<void>;
  /** Tell the keeper where this server's tools are; returns the address agents should call. */
  readonly relay: (endpoint: string) => Promise<string>;
  /** Called when a process no server is attached to starts working by itself. */
  readonly watch: (onWake: (key: string) => void) => () => void;
  /** Keys this server has running processes for. */
  readonly live: () => ReadonlyArray<string>;
  readonly handOff: () => number;
  readonly handingOff: () => boolean;
  /** A surviving agent still holds its old tool token, so reopening its session must not revoke it. */
  readonly keepTools: (threadId: string) => void;
  /** True once for a thread named to `keepTools`. */
  readonly claimsTools: (threadId: string) => boolean;
  /** True once, if the server before this one handed over on purpose a short while ago. */
  readonly takeHandoffNote: () => boolean;
  /** Where state that must survive the server, such as tool tokens, can be kept. */
  readonly directory: string;
}

/** `family:instance:thread` (`shared` for all of an instance's), plus `#n` for a second process. */
export const parseKey = (key: string) => {
  const match = /^([a-z]+):([^:]+):(.+?)(?:#\d+)?$/.exec(key);
  return match ? { family: match[1]!, instanceId: match[2]!, threadId: match[3]! } : undefined;
};

export const HeldProcesses = Context.Reference<HeldProcesses | undefined>(
  "t3/process/HeldProcesses",
  {
    defaultValue: () => undefined,
  },
);

export const keeperEnabled = (
  baseDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) => {
  if (platform === "win32" || env.T3CODE_PROVIDER_KEEPER === "off") return false;
  if (env.T3CODE_PROVIDER_KEEPER === "1") return true;
  try {
    return NodeFS.existsSync(NodePath.join(baseDir, "runtime", "provider-keeper", "enabled"));
  } catch {
    return false;
  }
};

const paths = (baseDir: string) => {
  const directory = NodePath.join(baseDir, "runtime", "provider-keeper");
  const preferred = NodePath.join(directory, `${KEEPER_PROTOCOL}.sock`);
  // Unix socket paths are limited to about 100 bytes.
  const socket =
    preferred.length < 100
      ? preferred
      : NodePath.join(
          NodeOS.tmpdir(),
          `t3keep-${NodeCrypto.createHash("sha256").update(preferred).digest("hex").slice(0, 16)}.sock`,
        );
  return { directory, socket };
};

const connect = (socket: string) =>
  new Promise<NodeNet.Socket>((resolve, reject) => {
    const connection = NodeNet.createConnection(socket);
    connection.once("connect", () => {
      connection.removeListener("error", reject);
      resolve(connection);
    });
    connection.once("error", reject);
  });

const request = async (socket: string, message: unknown) => {
  const connection = await connect(socket);
  return new Promise<string>((resolve, reject) => {
    let body = "";
    connection.setEncoding("utf8");
    connection.on("data", (chunk: string) => (body += chunk));
    connection.on("error", reject);
    connection.on("end", () => resolve(body));
    connection.write(`${JSON.stringify(message)}\n`);
  });
};

/** A module and every file it imports by relative path, such as a bundler's runtime chunk. */
const closure = (entry: URL, found = new Map<string, Buffer>()) => {
  const name = NodePath.basename(entry.pathname);
  if (found.has(name)) return found;
  const code = NodeFS.readFileSync(entry);
  found.set(name, code);
  for (const match of code.toString().matchAll(/(?:from|import)\s*["'](\.\/[^"']+)["']/g)) {
    closure(new URL(match[1]!, entry), found);
  }
  return found;
};

/** The keeper's source as bundled next to this server, or the module itself when run unbundled. */
const keeperSource = () => {
  for (const name of ["./providerKeeper.mjs", "../providerKeeper.ts"]) {
    const url = new URL(name, import.meta.url);
    if (NodeFS.existsSync(url)) return { url };
  }
  return undefined;
};

const writeKeeper = (directory: string) => {
  const source = keeperSource()!;
  const files = closure(source.url);
  const hash = NodeCrypto.createHash("sha256");
  for (const code of files.values()) hash.update(code);
  // A private copy: the app bundle this came from can be replaced under a running keeper.
  const copy = NodePath.join(directory, `keeper-${hash.digest("hex").slice(0, 12)}`);
  NodeFS.mkdirSync(copy, { recursive: true, mode: 0o700 });
  for (const [name, code] of files) {
    NodeFS.writeFileSync(NodePath.join(copy, name), code, { mode: 0o600 });
  }
  return NodePath.join(copy, NodePath.basename(source.url.pathname));
};

export const makeHeldProcesses = (
  baseDir: string,
  executable = process.execPath,
): HeldProcesses => {
  const { directory, socket } = paths(baseDir);
  const note = NodePath.join(directory, "handed-off");
  // Tells an updater that restarting this server leaves these providers' turns running.
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(directory, "server.json"),
    JSON.stringify({ pid: process.pid, drivers: ["claudeAgent", "codex", "antigravity"] }),
    { mode: 0o600 },
  );
  const children = new Set<HeldChild>();
  const inUse = new Set<string>();
  const marks = new Map<string, HeldMark>();
  const keptTools = new Set<string>();
  let starting: Promise<void> | undefined;
  let handingOff = false;

  const start = async () => {
    try {
      (await connect(socket)).destroy();
      return;
    } catch {}
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    // A single-file executable carries the keeper inside itself.
    const entry = NodeSea.isSea()
      ? ["__provider-keeper", socket]
      : [writeKeeper(directory), "--keep", socket];
    NodeFS.rmSync(socket, { force: true });
    const log = NodeFS.openSync(NodePath.join(directory, "keeper.log"), "a", 0o600);
    try {
      const child = NodeChildProcess.spawn(executable, entry, {
        cwd: directory,
        detached: true,
        stdio: ["ignore", log, log],
        env: {
          ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
          HOME: process.env.HOME,
          PATH: process.env.PATH,
          ...(process.env.T3CODE_KEEPER_ORPHAN_MS
            ? { T3CODE_KEEPER_ORPHAN_MS: process.env.T3CODE_KEEPER_ORPHAN_MS }
            : {}),
        },
      });
      // Resource pressure can reject spawn asynchronously. Propagate that failure
      // to the waiting provider, not the server's uncaught error handler.
      child.unref();
      await NodeEvents.EventEmitter.once(child, "spawn");
    } finally {
      NodeFS.closeSync(log);
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        (await connect(socket)).destroy();
        return;
      } catch {}
    }
    throw new Error(`The provider keeper did not start; see ${directory}/keeper.log`);
  };
  const ensure = () => (starting ??= start().finally(() => (starting = undefined)));

  return {
    spawn: (spawn) => {
      // Two processes may ask for one key, such as a model switch starting before the old exit.
      let key = spawn.key;
      for (let suffix = 2; inUse.has(key); suffix++) key = `${spawn.key}#${suffix}`;
      inUse.add(key);
      const mark = marks.get(key);
      marks.delete(key);
      const child: HeldChild = new HeldChild(() => {
        inUse.delete(key);
        children.delete(child);
      });
      children.add(child);
      if (handingOff) child.freeze();
      const env = Object.fromEntries(
        Object.entries(spawn.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      );
      ensure()
        .then(() => connect(socket))
        .then((connection) =>
          child.attach(connection, {
            op: "open",
            key,
            protocol: spawn.protocol,
            command: spawn.command,
            args: spawn.args,
            cwd: spawn.cwd,
            env,
            keep: mark !== undefined,
            adopt: mark?.adopt ?? [],
          }),
        )
        .catch((error) => child.fail(error));
      return child;
    },
    list: async () => {
      try {
        const body = await request(socket, { op: "list" });
        return (JSON.parse(body) as { held: ReadonlyArray<HeldListing> }).held;
      } catch {
        return [];
      }
    },
    // Several threads can share a process; each adds the turn it wants back.
    mark: (key, mark) =>
      void marks.set(key, { adopt: [...(marks.get(key)?.adopt ?? []), ...mark.adopt] }),
    kill: async (key) => {
      await request(socket, { op: "kill", key }).catch(() => "");
    },
    relay: async (endpoint) => {
      await ensure();
      const { port } = JSON.parse(await request(socket, { op: "relay", upstream: endpoint })) as {
        port: number;
      };
      const url = new URL(endpoint);
      url.port = String(port);
      url.hostname = "127.0.0.1";
      return url.href;
    },
    watch: (onWake) => {
      let stopped = false;
      let connection: NodeNet.Socket | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const again = () => {
        if (!stopped) retry = setTimeout(listen, 5000).unref();
      };
      const listen = () => {
        connect(socket)
          .then((opened) => {
            if (stopped) return void opened.destroy();
            connection = opened;
            let pending = "";
            opened.setEncoding("utf8");
            opened.on("data", (chunk: string) => {
              const lines = (pending + chunk).split("\n");
              pending = lines.pop()!;
              for (const line of lines) {
                const message = JSON.parse(line) as { t: string; key: string };
                if (message.t === "wake" && !handingOff) onWake(message.key);
              }
            });
            opened.on("error", () => {});
            opened.on("close", again);
            opened.write(`${JSON.stringify({ op: "watch" })}\n`);
          })
          // No keeper yet: nothing is held, so look again later.
          .catch(again);
      };
      listen();
      return () => {
        stopped = true;
        if (retry) clearTimeout(retry);
        connection?.destroy();
      };
    },
    live: () => [...inUse],
    handOff: () => {
      handingOff = true;
      for (const child of children) child.freeze();
      NodeFS.writeFileSync(note, "", { mode: 0o600 });
      return children.size;
    },
    takeHandoffNote: () => {
      try {
        const written = NodeFS.statSync(note).mtimeMs;
        NodeFS.rmSync(note);
        return Date.now() - written < 30 * 60_000;
      } catch {
        return false;
      }
    },
    handingOff: () => handingOff,
    keepTools: (threadId) => void keptTools.add(threadId),
    claimsTools: (threadId) => keptTools.delete(threadId),
    directory,
  };
};

export const layer = Layer.effect(
  HeldProcesses,
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    // A build without the keeper runs provider processes itself.
    return keeperEnabled(baseDir, env, platform) &&
      (NodeSea.isSea() || keeperSource() !== undefined)
      ? makeHeldProcesses(baseDir)
      : undefined;
  }),
);

const word = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

const ioError = (method: string) => (cause: unknown) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "HeldProcesses",
    method,
    cause,
  });

/** Wait for a held process to end, or return at once if this server has let go of it. */
const exited = (child: HeldChild) =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
    const done = () => resume(Effect.void);
    child.once("exit", done);
    return Effect.sync(() => void child.removeListener("exit", done));
  });

const stop = (child: HeldChild, signal: NodeJS.Signals = "SIGTERM") =>
  Effect.suspend(() => {
    if (!child.kill(signal)) return Effect.void;
    return exited(child).pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.sync(() => void child.kill("SIGKILL")),
      }),
    );
  });

/**
 * The spawner a provider adapter sees: its long-lived agent process is held by the keeper,
 * everything it needs a handle for works as with a local child.
 */
export const holdSpawner = (
  held: HeldProcesses,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  hold: {
    readonly family: "codex" | "acp";
    readonly instanceId: string;
    /** Defaults to the `T3CODE_THREAD_ID` an agent process is given; none means a helper. */
    readonly threadId?: string | undefined;
  },
) =>
  ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand") return spawner.spawn(command);
    const { options } = command;
    return Effect.gen(function* () {
      const host = yield* HostProcess.Environment;
      const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(options.extendEnv ? { ...host, ...options.env } : (options.env ?? host)).map(
          ([name, value]) => [name, value === undefined ? undefined : word(value)],
        ),
      );
      const threadId = hold.threadId ?? env.T3CODE_THREAD_ID;
      if (threadId === undefined) return yield* spawner.spawn(command);
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          held.spawn({
            key: `${hold.family}:${hold.instanceId}:${threadId}`,
            protocol: "jsonrpc",
            command: command.command,
            args: command.args.map(word),
            cwd: options.cwd,
            env,
          }),
        ),
        (child) => stop(child),
      );
      yield* Effect.callback<void, PlatformError.PlatformError>((resume) => {
        if (child.pid !== undefined) return resume(Effect.void);
        child.once("spawn", () => resume(Effect.void));
        child.once("error", (error) => resume(Effect.fail(ioError("spawn")(error))));
      });
      const output = (readable: NodeStream.Readable, name: string) =>
        NodeEffectStream.fromReadable<Uint8Array, PlatformError.PlatformError>({
          evaluate: () => readable,
          onError: ioError(name),
        });
      const stdout = output(child.stdout, "stdout");
      const stderr = output(child.stderr, "stderr");
      const exitStatus = exited(child).pipe(
        Effect.map(() =>
          child.signalCode === null
            ? ({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(child.exitCode ?? 1) } as const)
            : ({ _tag: "Signaled", signal: child.signalCode } as const),
        ),
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(child.pid ?? 0),
        exitStatus,
        exitCode: exitStatus.pipe(
          Effect.flatMap((status) =>
            status._tag === "Exited"
              ? Effect.succeed(status.code)
              : Effect.fail(ioError("exitCode")(new Error(`Terminated by ${status.signal}`))),
          ),
        ),
        isRunning: Effect.sync(() => child.exitCode === null && child.signalCode === null),
        kill: (killOptions) => stop(child, killOptions?.killSignal as NodeJS.Signals | undefined),
        stdin: NodeSink.fromWritable<PlatformError.PlatformError, Uint8Array>({
          evaluate: () => child.stdin,
          onError: ioError("stdin"),
          endOnDone: false,
        }),
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: () =>
          NodeSink.fromWritable<PlatformError.PlatformError, Uint8Array>({
            evaluate: () => child.stdin,
            onError: ioError("fd"),
            endOnDone: false,
          }),
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    });
  });
