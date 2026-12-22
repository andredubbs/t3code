/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- drives the standalone keeper process over its socket */
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** A scripted agent. It answers like Claude or a JSON-RPC agent and counts the prompts it gets. */
const AGENT = `
const [, , kind, prompts] = process.argv;
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let pending = "";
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

const until = async (condition: () => boolean) => {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 200) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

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
  let pending = "";
  connection.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.t === "out") received.push(JSON.parse(frame.d));
    }
  });
  connection.write(`${JSON.stringify({ op: "open", env: {}, ...open })}\n`);
  return {
    received,
    send: (message: unknown) =>
      connection.write(`${JSON.stringify({ t: "in", d: `${JSON.stringify(message)}\n` })}\n`),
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
});
