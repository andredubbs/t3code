/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-console -- a standalone process with no Effect runtime to copy */
/**
 * Holds provider processes so a turn outlives its server. Built-ins only: it runs from a copy.
 * A reconnecting server starts the turn as usual; this answers the handshake and the sent prompt
 * from its record, replays the turn's output, then passes bytes through. See heldProcesses.ts.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";

import { resolveStableRelayPort, startRelay } from "./providerKeeperRelay.ts";

export const KEEPER_PROTOCOL = 1;

type Protocol = "claude" | "jsonrpc";
type Json = Record<string, any>;

export interface KeeperOpen {
  readonly op: "open";
  readonly key: string;
  readonly protocol: Protocol;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: Record<string, string>;
  /** Reattach to a process an earlier server left running, rather than replacing it. */
  readonly keep: boolean;
  /** Conversations whose running turn the new server is about to start again. `*` means all. */
  readonly adopt: ReadonlyArray<string>;
}

const HANDSHAKES = new Set([
  "initialize",
  "authenticate",
  "session/new",
  "session/load",
  "session/resume",
  "thread/start",
  "thread/resume",
]);
const TURN_REQUESTS = new Set(["session/prompt", "turn/start"]);
const MAX_BUFFER_BYTES = 48 * 1024 * 1024;
const STDERR_TAIL = 16 * 1024;

interface Line {
  readonly seq: number;
  readonly text: string;
}

interface Conversation {
  lines: Line[];
  bytes: number;
  /** A prompt was sent and its end has not been seen. */
  open: boolean;
  /** Claude: the prompt's uuid. JSON-RPC: the process-side id of the turn request. */
  promptId: string | number | undefined;
  /** The id the buffered output still carries, however many servers have taken the turn since. */
  echo: string | number | undefined;
  /** JSON-RPC turn response, kept so a restarted client gets it under its own id. */
  response: Json | undefined;
  responseSeq: number;
}

interface Client {
  readonly socket: NodeNet.Socket;
  /** Conversations still waiting for the restarted server to send its prompt. */
  readonly adopting: Set<string>;
  /** Output from while nobody listened is still owed. */
  unseen: boolean;
}

interface Held {
  readonly key: string;
  readonly protocol: Protocol;
  readonly child: NodeChildProcess.ChildProcess;
  client: Client | undefined;
  readonly handshakes: Map<string, Json>;
  /** Process-side request id -> who asked. */
  readonly requests: Map<string, { method: string; clientId: unknown; conversation: string }>;
  /** Requests the process made that nobody has answered. */
  readonly asks: Map<string, number>;
  readonly conversations: Map<string, Conversation>;
  seq: number;
  acked: number;
  nextId: number;
  stderr: string;
  exit: { code: number | null; signal: string | null } | undefined;
  /** The watching server has been told this unattached process started working again. */
  woke: boolean;
  orphan: ReturnType<typeof setTimeout> | undefined;
}

const parse = (text: string): Json | undefined => {
  if (!text.startsWith("{")) return undefined;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
};

const conversationOf = (message: Json | undefined): string => {
  const params = message?.params;
  return params?.threadId ?? params?.sessionId ?? message?.result?.sessionId ?? "";
};

const lineSplitter = (onLine: (line: string) => void) => {
  let pending = "";
  return (chunk: string) => {
    pending += chunk;
    let at = pending.indexOf("\n");
    while (at >= 0) {
      onLine(pending.slice(0, at));
      pending = pending.slice(at + 1);
      at = pending.indexOf("\n");
    }
  };
};

export function runKeeper(socketPath: string, options: { orphanMs: number; idleExitMs: number }) {
  const held = new Map<string, Held>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const watchers = new Set<NodeNet.Socket>();
  let upstream: URL | undefined;
  let relay: Promise<number> | undefined;
  let relayPort: number | undefined;
  const relayStatePath = NodePath.join(NodePath.dirname(socketPath), "relay.json");
  const writeRelayState = (port: number) => {
    try {
      const tmp = `${relayStatePath}.tmp.${process.pid}`;
      NodeFS.writeFileSync(
        tmp,
        JSON.stringify({
          pid: process.pid,
          port,
          upstream: upstream?.href ?? null,
          updatedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      NodeFS.renameSync(tmp, relayStatePath);
    } catch (error) {
      log("relay state write failed", String(error));
    }
  };

  const log = (...parts: unknown[]) => console.error(new Date().toISOString(), ...parts);
  const frame = (socket: NodeNet.Socket, value: unknown) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
  };

  const armIdleExit = () => {
    if (idle) clearTimeout(idle);
    idle = undefined;
    // Keep the keeper alive while it serves an active MCP tool relay so cached endpoints stay live.
    if (held.size === 0 && relay === undefined) {
      idle = setTimeout(() => process.exit(0), options.idleExitMs);
    }
  };

  /** With no server left to come back to, stop it rather than let an unwatched agent spend. */
  const armOrphan = (entry: Held) => {
    if (entry.orphan) clearTimeout(entry.orphan);
    entry.orphan = undefined;
    if (entry.client || watchers.size > 0) return;
    entry.orphan = setTimeout(() => {
      log("orphaned", entry.key);
      signalGroup(entry, "SIGTERM");
      drop(entry);
    }, options.orphanMs);
  };

  const wake = (entry: Held) => {
    if (entry.client || entry.woke || watchers.size === 0) return;
    entry.woke = true;
    for (const socket of watchers) frame(socket, { t: "wake", key: entry.key });
  };

  const unseenWork = (entry: Held) =>
    [...entry.conversations.values()].some(
      (found) =>
        !found.open &&
        found.lines.some(
          (line) =>
            line.seq > entry.acked &&
            (line.text.includes('"type":"assistant"') || line.text.includes('"session/update"')),
        ),
    );

  const signalGroup = (entry: Held, signal: NodeJS.Signals) => {
    const pid = entry.child.pid;
    if (pid === undefined || entry.exit) return;
    try {
      process.kill(-pid, signal);
    } catch {
      entry.child.kill(signal);
    }
  };

  const drop = (entry: Held) => {
    if (held.get(entry.key) === entry) held.delete(entry.key);
    if (entry.orphan) clearTimeout(entry.orphan);
    armIdleExit();
  };

  const conversation = (entry: Held, id: string): Conversation => {
    let found = entry.conversations.get(id);
    if (!found) {
      found = {
        lines: [],
        bytes: 0,
        open: false,
        promptId: undefined,
        echo: undefined,
        response: undefined,
        responseSeq: 0,
      };
      entry.conversations.set(id, found);
    }
    return found;
  };

  const record = (entry: Held, id: string, text: string): Line => {
    const line = { seq: ++entry.seq, text };
    const found = conversation(entry, id);
    found.lines.push(line);
    found.bytes += text.length;
    while (found.bytes > MAX_BUFFER_BYTES && found.lines.length > 1) {
      found.bytes -= found.lines.shift()!.text.length;
    }
    return line;
  };

  const deliver = (entry: Held, id: string, line: Line) => {
    const client = entry.client;
    if (!client) return;
    // Output with no conversation, such as a global notice, always passes.
    if (id !== "" && client.adopting.has(id)) return;
    frame(client.socket, { t: "out", s: line.seq, d: `${line.text}\n` });
  };

  /** Claude has one conversation per process. */
  const claudeFromProcess = (entry: Held, text: string) => {
    const message = parse(text);
    if (message?.type === "control_response") {
      const id = message.response?.request_id;
      const asked = entry.requests.get(String(id));
      entry.requests.delete(String(id));
      if (asked?.method === "initialize") entry.handshakes.set("initialize", message.response);
      // A reply belongs to the server that asked; it is never replayed.
      if (entry.client) frame(entry.client.socket, { t: "out", s: ++entry.seq, d: `${text}\n` });
      return;
    }
    // The whole message supersedes its streamed fragments; a long turn would pile them up.
    if (message?.type === "assistant") {
      const found = conversation(entry, "claude");
      found.lines = found.lines.filter((kept) => !kept.text.startsWith('{"type":"stream_event"'));
      found.bytes = found.lines.reduce((total, kept) => total + kept.text.length, 0);
    }
    const line = record(entry, "claude", text);
    if (message?.type === "control_request") entry.asks.set(String(message.request_id), line.seq);
    if (message?.type === "result") conversation(entry, "claude").open = false;
    const client = entry.client;
    if (client && !client.adopting.has("claude"))
      frame(client.socket, { t: "out", s: line.seq, d: `${text}\n` });
    // Claude starts a turn by itself when background work finishes.
    if (message?.type === "assistant" && !conversation(entry, "claude").open) wake(entry);
  };

  const jsonrpcFromProcess = (entry: Held, text: string) => {
    const message = parse(text);
    if (message && message.id !== undefined && message.method === undefined) {
      const asked = entry.requests.get(String(message.id));
      entry.requests.delete(String(message.id));
      if (!asked) return;
      if (HANDSHAKES.has(asked.method) && !message.error) {
        const about =
          asked.conversation || (message.result?.sessionId ?? message.result?.thread?.id);
        if (about === undefined) entry.handshakes.set(asked.method, message);
        else {
          entry.handshakes.set(`${asked.method} ${about}`, message);
          // Keep the handshake for a server taking over a running turn.
          entry.handshakes.set(`opened ${about}`, message);
        }
      }
      const rewritten = JSON.stringify({ ...message, id: asked.clientId });
      const id = asked.conversation || conversationOf(message);
      if (TURN_REQUESTS.has(asked.method)) {
        const found = conversation(entry, id);
        // A prompt's reply ends its turn; Codex answers as soon as the turn starts.
        if (asked.method === "session/prompt" || message.error) found.open = false;
        found.response = message;
        found.responseSeq = ++entry.seq;
      }
      const client = entry.client;
      if (!client) return;
      // Claimed by a turn being replayed: the replay sends it under the new id.
      if (TURN_REQUESTS.has(asked.method) && client.adopting.has(id)) return;
      frame(client.socket, { t: "out", s: ++entry.seq, d: `${rewritten}\n` });
      if (asked.method === "thread/resume" && !message.error) showUnseen(entry);
      return;
    }
    const id = conversationOf(message);
    const line = record(entry, id, text);
    if (message?.method !== undefined && message.id !== undefined)
      entry.asks.set(String(message.id), line.seq);
    if (message?.method === "turn/completed") conversation(entry, id).open = false;
    deliver(entry, id, line);
    if (message?.method === "session/update" && !conversation(entry, id).open) wake(entry);
  };

  const toProcess = (entry: Held, text: string) => {
    if (entry.exit) return;
    entry.child.stdin?.write(`${text}\n`);
  };

  /** Send the buffered turn to the restarted server, then let output flow. */
  const replay = (entry: Held, id: string, promptId: unknown) => {
    const client = entry.client;
    if (!client) return;
    client.adopting.delete(id);
    const found = conversation(entry, id);
    const unanswered = new Set(entry.asks.values());
    let responded = false;
    const response = () => {
      if (responded || !found.response || entry.protocol !== "jsonrpc") return;
      responded = true;
      frame(client.socket, {
        t: "out",
        s: found.responseSeq,
        d: `${JSON.stringify({ ...found.response, id: promptId })}\n`,
      });
    };
    for (const line of found.lines) {
      if (found.response && line.seq > found.responseSeq) response();
      const message = parse(line.text);
      const isAsk =
        message?.type === "control_request" ||
        (message?.method !== undefined && message.id !== undefined);
      // An answered question must not be asked twice.
      if (isAsk && !unanswered.has(line.seq)) continue;
      let text = line.text;
      if (
        entry.protocol === "claude" &&
        typeof found.echo === "string" &&
        typeof promptId === "string"
      ) {
        text = text.replaceAll(found.echo, promptId);
      }
      frame(client.socket, { t: "out", s: line.seq, d: `${text}\n` });
    }
    response();
    if (entry.protocol === "claude") found.promptId = promptId as string;
    if (entry.exit) {
      frame(client.socket, { t: "exit", ...entry.exit });
      drop(entry);
    }
  };

  const claudeFromClient = (entry: Held, text: string) => {
    const message = parse(text);
    const client = entry.client!;
    if (message?.type === "control_request") {
      const subtype = message.request?.subtype;
      const cached = subtype === "initialize" ? entry.handshakes.get("initialize") : undefined;
      if (cached) {
        frame(client.socket, {
          t: "out",
          s: ++entry.seq,
          d: `${JSON.stringify({ type: "control_response", response: { ...cached, request_id: message.request_id } })}\n`,
        });
        showUnseen(entry);
        return;
      }
      entry.requests.set(String(message.request_id), {
        method: subtype,
        clientId: message.request_id,
        conversation: "claude",
      });
      toProcess(entry, text);
      return;
    }
    if (message?.type === "control_response") {
      entry.asks.delete(String(message.response?.request_id));
      toProcess(entry, text);
      return;
    }
    if (message?.type === "user") {
      const found = conversation(entry, "claude");
      if (client.adopting.has("claude")) {
        replay(entry, "claude", message.uuid);
        return;
      }
      if (!found.open) {
        found.lines = [];
        found.bytes = 0;
        found.open = true;
        found.promptId = message.uuid;
        found.echo = message.uuid;
      }
    }
    toProcess(entry, text);
  };

  const jsonrpcFromClient = (entry: Held, text: string) => {
    const message = parse(text);
    const client = entry.client!;
    if (!message) return toProcess(entry, text);
    if (message.method === undefined) {
      entry.asks.delete(String(message.id));
      return toProcess(entry, text);
    }
    if (message.id === undefined) {
      if (message.method === "initialized" && entry.handshakes.has("initialized")) return;
      if (message.method === "initialized") entry.handshakes.set("initialized", message);
      return toProcess(entry, text);
    }
    if (HANDSHAKES.has(message.method)) {
      // One process can serve several conversations, so each keeps its own handshake.
      const wanted = message.params?.threadId ?? message.params?.sessionId;
      const fresh = message.method === "session/new" || message.method === "thread/start";
      const cached =
        wanted === undefined
          ? fresh
            ? undefined
            : entry.handshakes.get(message.method)
          : (entry.handshakes.get(`${message.method} ${wanted}`) ??
            entry.handshakes.get(`opened ${wanted}`));
      // Only replay a Codex handshake when taking over an existing turn. An idle
      // thread can have been unloaded, and a real resume also applies new settings.
      const needsLoad = message.method === "thread/resume" && !client.adopting.has(wanted);
      if (cached && !needsLoad) {
        frame(client.socket, {
          t: "out",
          s: ++entry.seq,
          d: `${JSON.stringify({ ...cached, id: message.id })}\n`,
        });
        if (wanted !== undefined) showUnseen(entry);
        return;
      }
    }
    const id = conversationOf(message);
    if (TURN_REQUESTS.has(message.method)) {
      const found = conversation(entry, id);
      if (client.adopting.has(id)) {
        const oldId = found.promptId;
        // The old request is still waiting in the process: answer the new id when it returns.
        const pending = entry.requests.get(String(oldId));
        if (pending) pending.clientId = message.id;
        replay(entry, id, message.id);
        return;
      }
      found.lines = [];
      found.bytes = 0;
      found.open = true;
      found.response = undefined;
    }
    const processId = ++entry.nextId + 1_000_000;
    entry.requests.set(String(processId), {
      method: message.method,
      clientId: message.id,
      conversation: id,
    });
    if (TURN_REQUESTS.has(message.method)) conversation(entry, id).promptId = processId;
    toProcess(entry, JSON.stringify({ ...message, id: processId }));
  };

  const open = (request: KeeperOpen, socket: NodeNet.Socket): Held => {
    let entry = held.get(request.key);
    // Unless this server means to take it over, a leftover would answer the wrong request. One
    // that never finished its handshake has nothing to answer the next server with.
    if (entry && (!request.keep || entry.handshakes.size === 0)) {
      log("replacing", entry.key);
      signalGroup(entry, "SIGTERM");
      drop(entry);
      entry = undefined;
    }
    if (!entry) {
      const child = NodeChildProcess.spawn(
        "/bin/sh",
        [
          "-c",
          // The provider can keep working after its pipes close; stop its group if this process dies.
          "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &\n" +
            'exec "$@" 3<&-',
          "t3-held",
          request.command,
          ...request.args,
        ],
        {
          cwd: request.cwd,
          env: request.env,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          detached: true,
        },
      );
      const created: Held = {
        key: request.key,
        protocol: request.protocol,
        child,
        client: undefined,
        handshakes: new Map(),
        requests: new Map(),
        asks: new Map(),
        conversations: new Map(),
        seq: 0,
        acked: 0,
        nextId: 0,
        stderr: "",
        exit: undefined,
        woke: false,
        orphan: undefined,
      };
      held.set(request.key, created);
      armIdleExit();
      child.stdout?.setEncoding("utf8").on(
        "data",
        lineSplitter((text) =>
          created.protocol === "claude"
            ? claudeFromProcess(created, text)
            : jsonrpcFromProcess(created, text),
        ),
      );
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        created.stderr = (created.stderr + chunk).slice(-STDERR_TAIL);
        if (created.client) frame(created.client.socket, { t: "err", d: chunk });
      });
      child.stdin?.on("error", () => {});
      const exited = (code: number | null, signal: string | null) => {
        if (created.exit) return;
        created.exit = { code, signal };
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }
        if (created.client) {
          frame(created.client.socket, { t: "exit", code, signal });
          drop(created);
        }
      };
      // "close" follows the last output; a lingering grandchild must not hold the exit back.
      child.on("close", exited);
      child.on("exit", (code, signal) => setTimeout(() => exited(code, signal), 2000));
      child.on("error", (error) => {
        created.stderr += String(error);
        if (created.client) frame(created.client.socket, { t: "err", d: String(error) });
        exited(127, null);
      });
      entry = created;
      log("spawned", request.key, child.pid);
    }

    if (entry.orphan) clearTimeout(entry.orphan);
    entry.orphan = undefined;
    entry.client?.socket.destroy();
    const adopting = new Set<string>();
    const reattached = entry.seq > 0 || entry.handshakes.size > 0;
    // The server only asks to take over a turn it still has as running, so replay that turn.
    for (const [id, found] of entry.conversations) {
      if (found.promptId === undefined) continue;
      if (request.adopt.includes("*") || request.adopt.includes(id)) adopting.add(id);
    }
    entry.client = { socket, adopting, unseen: request.keep && adopting.size === 0 };
    entry.woke = false;
    frame(socket, { t: "opened", pid: entry.child.pid, adopted: reattached });
    return entry;
  };

  /** Output produced while no server was listening, such as a background wake, after the handshake. */
  function showUnseen(entry: Held) {
    const client = entry.client!;
    if (!client.unseen) return;
    client.unseen = false;
    for (const found of entry.conversations.values()) {
      for (const line of found.lines) {
        if (line.seq > entry.acked)
          frame(client.socket, { t: "out", s: line.seq, d: `${line.text}\n` });
      }
    }
    if (entry.stderr) frame(client.socket, { t: "err", d: entry.stderr });
    if (entry.exit) {
      frame(client.socket, { t: "exit", ...entry.exit });
      drop(entry);
    }
  }

  const serve = (socket: NodeNet.Socket) => {
    let entry: Held | undefined;
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on(
      "data",
      lineSplitter((text) => {
        const message = parse(text);
        if (!message) return;
        if (!entry) {
          if (message.op === "list") {
            frame(socket, {
              t: "list",
              protocol: KEEPER_PROTOCOL,
              pid: process.pid,
              held: [...held.values()].map((value) => ({
                key: value.key,
                pid: value.child.pid,
                exited: value.exit !== undefined,
                attached: value.client !== undefined,
                conversations: [...value.conversations].map(([id, found]) => ({
                  id,
                  open: found.open,
                  unseen: found.lines.filter((line) => line.seq > value.acked).length,
                })),
              })),
            });
            return socket.end();
          }
          if (message.op === "relay") {
            upstream = new URL(message.upstream);
            if (relayPort !== undefined) writeRelayState(relayPort);
            relay ??= startRelay(() => upstream, {
              port: resolveStableRelayPort(socketPath),
              keepAlive: true,
              onListen: (port) => {
                relayPort = port;
                writeRelayState(port);
              },
            }).catch((error) => {
              relay = undefined;
              relayPort = undefined;
              armIdleExit();
              throw error;
            });
            armIdleExit();
            void relay.then(
              (port) => {
                relayPort = port;
                writeRelayState(port);
                frame(socket, { t: "relay", port });
                socket.end();
              },
              (error) => {
                log("relay failed", String(error));
                socket.end();
              },
            );
            return;
          }
          if (message.op === "watch") {
            watchers.add(socket);
            for (const value of held.values()) armOrphan(value);
            socket.on("close", () => {
              watchers.delete(socket);
              for (const value of held.values()) armOrphan(value);
            });
            for (const value of held.values()) if (!value.client && unseenWork(value)) wake(value);
            return;
          }
          if (message.op === "kill") {
            const found = held.get(message.key);
            if (found) {
              signalGroup(found, "SIGTERM");
              drop(found);
            }
            return socket.end();
          }
          if (message.op === "open") {
            const request = message as KeeperOpen;
            try {
              entry = open(request, socket);
            } catch (error) {
              frame(socket, { t: "err", d: String(error) });
              frame(socket, { t: "exit", code: 127, signal: null });
              socket.end();
            }
          }
          return;
        }
        if (entry.client?.socket !== socket) return;
        if (message.t === "in") {
          for (const line of String(message.d).split("\n")) {
            if (!line) continue;
            if (entry.protocol === "claude") claudeFromClient(entry, line);
            else jsonrpcFromClient(entry, line);
          }
        } else if (message.t === "ack") entry.acked = Math.max(entry.acked, message.s);
        else if (message.t === "eof") entry.child.stdin?.end();
        else if (message.t === "kill") signalGroup(entry, message.signal ?? "SIGTERM");
      }),
    );
    socket.on("close", () => {
      const found = entry;
      if (!found || found.client?.socket !== socket) return;
      found.client = undefined;
      log("detached", found.key);
      if (held.get(found.key) === found) armOrphan(found);
    });
  };

  const server = NodeNet.createServer(serve);
  server.on("error", (error: NodeJS.ErrnoException) => {
    log("listen failed", error.code);
    process.exit(error.code === "EADDRINUSE" ? 0 : 1);
  });
  process.umask(0o077);
  server.listen(socketPath, () => {
    log("keeper listening", socketPath, process.pid);
    armIdleExit();
  });
  const stop = () => {
    for (const entry of held.values()) signalGroup(entry, "SIGTERM");
    try {
      NodeFS.unlinkSync(socketPath);
    } catch {}
    try {
      const current = JSON.parse(NodeFS.readFileSync(relayStatePath, "utf8")) as { pid?: number };
      if (current.pid === process.pid) NodeFS.unlinkSync(relayStatePath);
    } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

/** What a server asks for when it starts the keeper. */
export const startKeeper = (socketPath: string) =>
  runKeeper(socketPath, {
    orphanMs: Number(process.env.T3CODE_KEEPER_ORPHAN_MS ?? 30 * 60_000),
    idleExitMs: Number(process.env.T3CODE_KEEPER_IDLE_MS ?? 10 * 60_000),
  });

// Run as its own copied file. A single-file executable calls `startKeeper` instead.
const [, , flag, socketPath] = process.argv;
if (flag === "--keep" && socketPath) startKeeper(socketPath);
