/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- drives the standalone keeper process over its socket and its relay over HTTP */
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { makeHeldProcesses } from "./process/heldProcesses.ts";
import { startRelay } from "./providerKeeperRelay.ts";

/** A scripted agent. It answers like Claude or a JSON-RPC agent and counts the prompts it gets. */
const AGENT = `
const [, , kind, prompts] = process.argv;
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let pending = "";
let loaded = false;
process.stdin.on("data", (chunk) => {
  const lines = (pending + chunk).split("\\n");
  pending = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    const turn = (emit, finish) => {
      require("node:fs").appendFileSync(prompts, "prompt\\n");
      let step = 0;
      const timer = setInterval(() => {
        emit(++step);
        if (step === 5) { clearInterval(timer); finish(); }
      }, 100);
    };
    if (kind === "claude") {
      if (message.type === "control_request") out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
      if (message.type === "user") {
        out({ type: "user", uuid: message.uuid });
        turn((step) => out({ type: "assistant", step }), () => out({ type: "result" }));
      }
    } else {
      const reply = (result) => out({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") reply({ protocolVersion: 1 });
      if (message.method === "thread/start" || message.method === "thread/resume") {
        loaded = true;
        reply({ thread: { id: "t1" }, model: message.params.model });
      }
      if (message.method === "thread/unsubscribe") {
        loaded = false;
        reply({ status: "unsubscribed" });
        out({ method: "thread/closed", params: { threadId: "t1" } });
      }
      if (message.method === "thread/inject_items" || message.method === "turn/start") {
        if (!loaded) out({ id: message.id, error: { code: -32600, message: "thread not found: t1" } });
        else {
          if (message.method === "turn/start" && prompts) require("node:fs").appendFileSync(prompts, "turn\\n");
          reply({ accepted: true });
        }
      }
      if (message.method === "session/new") reply({ sessionId: "s1" });
      if (message.method === "session/prompt") turn(
        (step) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", step } }),
        () => reply({ stopReason: "end_turn" }),
      );
    }
  }
});
`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const until = (condition: () => boolean) =>
  expect.poll(condition, { timeout: 5_000, interval: 25 }).toBe(true);

const startKeeper = async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3k-"));
  cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const socket = NodePath.join(directory, "k.sock");
  const agent = NodePath.join(directory, "agent.cjs");
  NodeFS.writeFileSync(agent, AGENT);
  const keeper = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.join(import.meta.dirname, "providerKeeper.ts"), "--keep", socket],
    { stdio: "ignore" },
  );
  cleanups.push(() => keeper.kill("SIGTERM"));
  await until(() => NodeFS.existsSync(socket));
  return { directory, socket, agent };
};

/** One server's connection to a held process. */
const server = (socket: string, open: Record<string, unknown>) => {
  const connection = NodeNet.createConnection(socket);
  const received: Array<any> = [];
  const replies = new Map<number, (reply: any) => void>();
  let pending = "";
  connection.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.t === "out") {
        const message = JSON.parse(frame.d);
        received.push(message);
        replies.get(message.id)?.(message);
        replies.delete(message.id);
      }
    }
  });
  connection.write(`${JSON.stringify({ op: "open", env: {}, ...open })}\n`);
  const send = (message: unknown) =>
    connection.write(`${JSON.stringify({ t: "in", d: `${JSON.stringify(message)}\n` })}\n`);
  let nextId = 0;
  return {
    received,
    send,
    request: (method: string, params: Record<string, string>) =>
      new Promise<any>((resolve) => {
        const id = ++nextId;
        replies.set(id, resolve);
        send({ id, method, params });
      }),
    leave: () => connection.destroy(),
  };
};

describe("providerKeeper", () => {
  it("hands a running Claude turn to the next server without prompting the agent again", async () => {
    const { directory, socket, agent } = await startKeeper();
    const prompts = NodePath.join(directory, "prompts");
    const open = {
      key: "claude:claudeAgent:t1",
      protocol: "claude",
      command: process.execPath,
      args: [agent, "claude", prompts],
    };
    const first = server(socket, { ...open, keep: false, adopt: [] });
    first.send({ type: "control_request", request_id: "a", request: { subtype: "initialize" } });
    first.send({ type: "user", uuid: "uuid-1" });
    await until(() => first.received.some((message) => message.step === 2));
    first.leave();

    const second = server(socket, { ...open, keep: true, adopt: ["*"] });
    second.send({ type: "control_request", request_id: "b", request: { subtype: "initialize" } });
    second.send({ type: "user", uuid: "uuid-2" });
    await until(() => second.received.some((message) => message.type === "result"));

    expect(second.received[0].response.request_id).toBe("b");
    expect(second.received.find((message) => message.type === "user").uuid).toBe("uuid-2");
    expect(second.received.flatMap((message) => message.step ?? [])).toEqual([1, 2, 3, 4, 5]);
    expect(NodeFS.readFileSync(prompts, "utf8")).toBe("prompt\n");
  });

  it("reports keeper spawn errors to all waiters and retries a later start", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "held-"));
    cleanups.push(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const executable = NodePath.join(directory, "unavailable");
    const held = makeHeldProcesses(directory, executable);
    const relay = () => held.relay("http://127.0.0.1:8888/");
    await Promise.all([
      expect(relay()).rejects.toMatchObject({ code: "ENOENT" }),
      expect(relay()).rejects.toMatchObject({ code: "ENOENT" }),
    ]);
    // A different error proves we did not cache the failure of the initial start.
    NodeFS.writeFileSync(executable, "", { mode: 0o600 });
    await expect(relay()).rejects.toMatchObject({ code: "EACCES" });
  });

  it("reloads an idle Codex thread before history injection and turn start", async () => {
    const { socket, agent } = await startKeeper();
    const client = server(socket, {
      key: "codex:shared",
      protocol: "jsonrpc",
      command: process.execPath,
      args: [agent, "jsonrpc"],
      keep: false,
      adopt: [],
    });
    cleanups.push(client.leave);
    const { request } = client;
    await request("thread/start", { model: "original" });
    for (const method of ["thread/inject_items", "turn/start"]) {
      await request("thread/unsubscribe", { threadId: "t1" });
      const resumed = await request("thread/resume", { threadId: "t1", model: "selected" });
      const next = await request(method, { threadId: "t1" });
      expect(next.result).toEqual({ accepted: true });
      expect(resumed.result.model).toBe("selected");
    }
  });

  it("adopts an in-flight Codex turn without sending another resume or prompt", async () => {
    const { directory, socket, agent } = await startKeeper();
    const prompts = NodePath.join(directory, "prompts");
    const open = {
      key: "codex:shared",
      protocol: "jsonrpc",
      command: process.execPath,
      args: [agent, "jsonrpc", prompts],
    };
    const first = server(socket, { ...open, keep: false, adopt: [] });
    await first.request("thread/start", { model: "original" });
    await first.request("turn/start", { threadId: "t1" });
    first.leave();

    const second = server(socket, { ...open, keep: true, adopt: ["t1"] });
    cleanups.push(second.leave);
    const resumed = await second.request("thread/resume", { threadId: "t1", model: "other" });
    const adopted = await second.request("turn/start", { threadId: "t1" });
    expect(resumed.result.model).toBe("original");
    expect(adopted.result.accepted).toBe(true);
    expect(NodeFS.readFileSync(prompts, "utf8")).toBe("turn\n");
  });

  it("replays a JSON-RPC turn and its reply under the next server's request id", async () => {
    const { directory, socket, agent } = await startKeeper();
    const prompts = NodePath.join(directory, "prompts");
    const open = {
      key: "acp:antigravity:t2",
      protocol: "jsonrpc",
      command: process.execPath,
      args: [agent, "jsonrpc", prompts],
    };
    const first = server(socket, { ...open, keep: false, adopt: [] });
    first.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    first.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
    await until(() => first.received.some((message) => message.id === 2));
    first.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s1" } });
    await until(() => first.received.some((message) => message.params?.step === 2));
    first.leave();

    const second = server(socket, { ...open, keep: true, adopt: ["*"] });
    second.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    second.send({ jsonrpc: "2.0", id: 2, method: "session/resume", params: { sessionId: "s1" } });
    second.send({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: { sessionId: "s1" } });
    await until(() => second.received.some((message) => message.id === 9));

    expect(second.received.flatMap((message) => message.params?.step ?? [])).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(second.received.find((message) => message.id === 9).result.stopReason).toBe("end_turn");
    expect(NodeFS.readFileSync(prompts, "utf8")).toBe("prompt\n");
  });

  it("answers a tool call the server ended without a reply, then refused, on the third try", async () => {
    const calls: Array<any> = [];
    const upstream = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const call = JSON.parse(body);
        calls.push(call);
        response.writeHead(200, { "content-type": "text/event-stream" });
        // A stopping server ends the stream cleanly; a starting one may not know the turn yet.
        if (calls.length === 1) return response.end(": bye\n\n");
        const result = calls.length === 2 ? "Tool not dispatched." : "done";
        response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result })}\n\n`);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => void upstream.close());
    const address = upstream.address() as { port: number };
    const port = await startRelay(() => new URL(`http://127.0.0.1:${address.port}/mcp`));

    const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "delegate_task", arguments: {} },
      }),
    }).then((response) => response.text());

    expect(answer).toContain('"result":"done"');
    expect(answer).not.toContain("not dispatched");
    const ids = new Set(calls.map((call) => call.params.arguments.clientRequestId));
    expect([calls.length, ids.size]).toEqual([3, 1]);
  });
});
