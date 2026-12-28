// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
// This runs before the CLI/Effect runtime, like the standalone service launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import type * as NodeStream from "node:stream";
import type { DesktopBackendBootstrap } from "@t3tools/contracts/desktopBootstrap";

type Bootstrap = DesktopBackendBootstrap & { t3Home: string; desktopBootstrapSecret: string };
type Host = {
  protocol: 1;
  pid: number;
  port: number;
  socket: string;
  nonce: string;
  proof: string;
};

const random = () => NodeCrypto.randomBytes(16).toString("hex");
function sign(secret: string, ...parts: ReadonlyArray<unknown>): string {
  return NodeCrypto.createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
}
function matches(a: string, b: string): boolean {
  return (
    typeof a === "string" &&
    /^[0-9a-f]{64}$/.test(a) &&
    NodeCrypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"))
  );
}
function privateDirectory(home: string) {
  const root = NodePath.join(home, "runtime", "desktop-continuity");
  const stat = NodeFS.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Continuity requires a private runtime directory");
  return root;
}
async function readBootstrap(input: NodeStream.Readable): Promise<Bootstrap> {
  const lines = NodeReadline.createInterface({ input });
  const timeout = setTimeout(() => input.destroy(new Error("Missing desktop bootstrap")), 15000);
  try {
    for await (const line of lines) {
      const data = JSON.parse(line) as Bootstrap;
      if (
        data.mode !== "desktop" ||
        !NodePath.isAbsolute(data.t3Home) ||
        !/^[a-f0-9]{64}$/.test(data.desktopBootstrapSecret) ||
        data.desktopTelemetryFd !== 4 ||
        data.desktopTelemetryControlFd !== 5 ||
        data.desktopBrowserFd !== 6 ||
        data.desktopBrowserControlFd !== 7
      )
        throw new Error("Incompatible desktop bootstrap");
      return data;
    }
    throw new Error("Missing desktop bootstrap");
  } finally {
    clearTimeout(timeout);
    lines.close();
  }
}
const alive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
function requireOptIn(root: string) {
  const path = NodePath.join(root, "enabled");
  const stat = NodeFS.lstatSync(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.size > 32 ||
    NodeFS.readFileSync(path, "utf8").trim() !== "1"
  )
    throw new Error("Desktop continuity disabled");
}
function checkHost(data: Bootstrap, h: Host) {
  return (
    h.protocol === 1 &&
    h.port === data.port &&
    alive(h.pid) &&
    matches(h.proof, sign(data.desktopBootstrapSecret, 1, h.pid, h.port, h.socket, h.nonce))
  );
}

// Non-desktop clients and other T3 homes may keep working after the window closes.
// Any uncertainty keeps the owner alive. Read only indexed active rows, never message contents.
export function hasOutstandingWork(db: NodeSqlite.DatabaseSync): boolean {
  return (
    !!db
      .prepare(`SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued','preparing','starting','running','waiting') LIMIT 1`)
      .get() ||
    !!db
      .prepare(
        "SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE status='pending' LIMIT 1",
      )
      .get() ||
    !!db
      .prepare(
        "SELECT 1 FROM orchestration_v2_effect_outbox WHERE status IN ('pending','running') LIMIT 1",
      )
      .get()
  );
}
const exposure = (data: Bootstrap) => [
  data.host,
  data.tailscaleServeEnabled,
  data.tailscaleServePort,
];
const controlReady = JSON.stringify({ version: 1, type: "serverReady" }) + "\n";
const childOptions = () => [...process.execArgv, process.argv[1]!];
const frame = (fd: number, chunk: Buffer) => fd + ":" + chunk.toString("base64") + "\n";
function forward(to: NodeStream.Writable, chunk: Buffer | string, from: NodeStream.Readable) {
  if (!to.write(chunk)) {
    from.pause();
    const resume = () => {
      to.off("close", resume);
      to.off("drain", resume);
      from.resume();
    };
    to.once("drain", resume);
    to.once("close", resume);
  }
}
function readFrames(
  source: NodeNet.Socket,
  outputs: ReadonlyMap<number, NodeStream.Writable>,
  accept: (line: string) => boolean,
) {
  let connected = false;
  const lines = NodeReadline.createInterface({ input: source });
  lines.on("error", () => source.destroy());
  lines.on("line", (line) => {
    if (!connected) {
      connected = accept(line);
      if (!connected) source.destroy();
      return;
    }
    const fd = Number(line[0]);
    const target = outputs.get(fd);
    if (!target || line[1] !== ":") {
      source.destroy();
      return;
    }
    if (!target.destroyed) forward(target, Buffer.from(line.slice(2), "base64"), source);
  });
  source.on("close", () => lines.close());
}

// The desktop supervises only this connection. The host is the one parent of the
// provider-owning server, including while no renderer is attached.
export async function bridge() {
  const input = new NodeNet.Socket({ fd: 3, readable: true, writable: false });
  const data = await readBootstrap(input);
  input.destroy();
  const root = privateDirectory(data.t3Home);
  const marker = NodePath.join(root, "host.json");
  let host: Host | undefined;
  if (NodeFS.existsSync(marker)) {
    const h = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as Host;
    if (checkHost(data, h)) host = h;
    else if (
      alive(h.pid) ||
      matches(h.proof, sign(data.desktopBootstrapSecret, 1, h.pid, h.port, h.socket, h.nonce))
    )
      throw new Error("Continuity host changed during adoption");
  }
  if (!host) {
    if (process.argv.includes("--attach-only")) throw new Error("Continuity host disappeared");
    requireOptIn(root);
    const owner = NodeChildProcess.spawn(process.execPath, [...childOptions(), "__desktop-owner"], {
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    owner.stdin.on("error", () => {});
    owner.stdin.end(JSON.stringify(data) + "\n");
    const lines = NodeReadline.createInterface({ input: owner.stdout });
    const timer = setTimeout(() => owner.stdout.destroy(), 15000);
    try {
      for await (const line of lines) {
        host = JSON.parse(line) as Host;
        break;
      }
    } finally {
      clearTimeout(timer);
      lines.close();
      owner.stdout.destroy();
      owner.unref();
    }
    if (!host || !checkHost(data, host)) throw new Error("Desktop host did not start");
  }
  const clientNonce = random();
  const channel = NodeNet.createConnection(host.socket);
  const hello = sign(
    data.desktopBootstrapSecret,
    "attach",
    host.nonce,
    clientNonce,
    exposure(data),
  );
  const response = sign(data.desktopBootstrapSecret, "accepted", host.nonce, clientNonce);
  channel.write(clientNonce + ":" + hello + "\n");
  const timer = setTimeout(() => channel.destroy(), 10000);
  const pipe = (fd: number, readable: boolean) =>
    new NodeNet.Socket({ fd, readable, writable: !readable });
  const events = pipe(4, true),
    commands = pipe(6, true);
  const telemetry = pipe(5, false),
    browser = pipe(7, false);
  const pipes = [events, commands, telemetry, browser];
  for (const fd of pipes) fd.on("error", () => channel.destroy());
  channel.on("error", () => channel.destroy());
  channel.once("close", () => {
    clearTimeout(timer);
    for (const fd of pipes) fd.destroy();
    process.exitCode = 1;
  });
  readFrames(
    channel,
    new Map<number, NodeStream.Writable>([
      [1, process.stdout],
      [2, process.stderr],
      [5, telemetry],
      [7, browser],
    ]),
    (proof) => {
      if (!matches(proof, response)) return false;
      clearTimeout(timer);
      for (const [fd, src] of [
        [4, events],
        [6, commands],
      ] as const)
        src.on("data", (chunk: Buffer) => forward(channel, frame(fd, chunk), src));
      return true;
    },
  );
}
export async function own() {
  const data = await readBootstrap(process.stdin);
  const root = privateDirectory(data.t3Home);
  const marker = NodePath.join(root, "host.json");
  requireOptIn(root);
  const nonce = random();
  const socket = NodePath.join(root, nonce.slice(0, 12) + ".sock");
  if (Buffer.byteLength(socket) >= 103) throw new Error("Desktop continuity socket path too long");
  let attached: NodeNet.Socket | undefined;
  let ready = false;
  let stopping = false;
  let quietSince = 0;
  const listener = NodeNet.createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socket, resolve);
  });
  NodeFS.chmodSync(socket, 0o600);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [...childOptions(), "--bootstrap-fd", "3"],
    {
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
    },
  );
  if (!child.pid) {
    listener.close();
    throw new Error("Could not launch desktop server");
  }
  const pid = child.pid;
  const secret = data.desktopBootstrapSecret;
  const host: Host = {
    protocol: 1,
    pid,
    port: data.port,
    socket,
    nonce,
    proof: sign(secret, 1, pid, data.port, socket, nonce),
  };
  const streams = child.stdio;
  const out = (fd: number) => streams[fd] as NodeStream.Writable;
  for (const stream of streams) stream?.on("error", () => {});
  out(3).end(JSON.stringify(data) + "\n");
  let pending = "";
  for (const id of [1, 2, 5, 7]) {
    const source = streams[id] as NodeStream.Readable;
    source.on("data", (chunk: Buffer) => {
      if (id === 5 && !ready) {
        const lines = (pending + chunk.toString()).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          try {
            if (JSON.parse(line).type !== "serverReady") continue;
          } catch {
            continue;
          }
          ready = true;
          const tmp = marker + "." + nonce;
          NodeFS.writeFileSync(tmp, JSON.stringify(host), { mode: 0o600, flag: "wx" });
          NodeFS.renameSync(tmp, marker);
        }
      }
      if (attached && !attached.destroyed) forward(attached, frame(id, chunk), source);
    });
  }
  const used = new Set<string>();
  listener.on("connection", (channel) => {
    channel.setTimeout(5000, () => channel.destroy());
    channel.on("error", () => channel.destroy());
    channel.on("close", () => {
      if (attached === channel) {
        attached = undefined;
        quietSince = 0;
      }
    });
    readFrames(
      channel,
      new Map([
        [4, out(4)],
        [6, out(6)],
      ]),
      (line) => {
        const [client, proof] = line.split(":");
        if (
          stopping ||
          attached ||
          !client ||
          !proof ||
          !/^[a-f0-9]{32}$/.test(client) ||
          used.has(client) ||
          !matches(proof, sign(secret, "attach", nonce, client, exposure(data)))
        )
          return false;
        used.add(client);
        channel.setTimeout(0);
        attached = channel;
        channel.write(sign(secret, "accepted", nonce, client) + "\n");
        if (ready) channel.write(frame(5, Buffer.from(controlReady)));
        return true;
      },
    );
  });
  process.stdout.end(JSON.stringify(host) + "\n");
  // Require a sustained empty interval. No wall-clock deadline kills a live run.
  const idle = setInterval(() => {
    if (attached || !ready || stopping) return;
    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      db = new NodeSqlite.DatabaseSync(NodePath.join(data.t3Home, "userdata", "statev2.sqlite"), {
        readOnly: true,
      });
      if (hasOutstandingWork(db)) {
        quietSince = 0;
        return;
      }
      if (!quietSince) quietSince = performance.now();
      else if (performance.now() - quietSince >= 30000) {
        stopping = true;
        listener.close();
        child.kill("SIGTERM");
      }
    } catch {
      quietSince = 0;
    } finally {
      db?.close();
    }
  }, 5000);
  child.once("exit", (code) => {
    clearInterval(idle);
    listener.close();
    attached?.destroy();
    try {
      if (JSON.parse(NodeFS.readFileSync(marker, "utf8")).nonce === nonce)
        NodeFS.unlinkSync(marker);
    } catch {
      /* A refused or incomplete startup never published this host. */
    }
    process.exitCode = code ?? 1;
  });
}
