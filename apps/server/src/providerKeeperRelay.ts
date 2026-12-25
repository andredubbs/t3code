/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-console -- part of the standalone keeper process */
/**
 * Held agents call T3's tools through here, so a restarting server costs them a pause, not an error.
 * Calls wait while no server answers, the tool session is re-opened on the new one, and a call that
 * was cut is sent again only when repeating it is safe.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

export const DEFAULT_MCP_RELAY_PORT = 3774;

/**
 * Deterministic loopback port per keeper socket so harnesses reconnect to the same
 * endpoint across keeper and server restarts. Isolated test homes get distinct hash ports.
 */
export function resolveStableRelayPort(
  socketPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const configured = Number(env.T3_MCP_RELAY_PORT);
  if (Number.isInteger(configured) && configured > 0 && configured < 65536) {
    return configured;
  }
  const normalized = NodePath.resolve(socketPath).replaceAll("\\", "/");
  if (normalized.endsWith("/.t3/runtime/provider-keeper/1.sock")) {
    return DEFAULT_MCP_RELAY_PORT;
  }
  const hash = NodeCrypto.createHash("sha256").update(normalized).digest();
  return 47000 + (hash.readUInt16BE(0) % 1000);
}

export interface StartRelayOptions {
  readonly port?: number;
  readonly keepAlive?: boolean;
  readonly onListen?: (port: number) => void;
}

/** Tools that take `clientRequestId`: sending one twice has one effect. */
const DEDUPED = new Set([
  "delegate_task",
  "t3_thread_send",
  "t3_thread_launch",
  "create_threads",
  "schedule_task",
]);
const READ_ONLY = /(?:_read|_list|_status|_search|_wait|_capabilities)$|^(?:list_|read_)/;
const RETRY_MS = 500;
/** T3 says this of a call it did nothing with, such as one from a turn it has yet to record. */
const NOT_DISPATCHED = "Tool not dispatched";
const NOT_DISPATCHED_TRIES = 20;
const GIVE_UP_MS = 10 * 60_000;

interface Session {
  initialize: string;
  /** The id the server that is running now knows this session by. */
  current: string;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_MS));

export function startRelay(upstream: () => URL | undefined, options: StartRelayOptions = {}) {
  const sessions = new Map<string, Session>();

  const send = (
    method: string,
    headers: NodeHttp.IncomingHttpHeaders,
    body: string,
  ): Promise<NodeHttp.IncomingMessage> =>
    new Promise((resolve, reject) => {
      const target = upstream();
      if (!target) return reject(Object.assign(new Error("no server"), { sent: false }));
      let connected = false;
      const request = NodeHttp.request(
        target,
        {
          method,
          agent: false,
          headers: { ...headers, host: target.host, "content-length": Buffer.byteLength(body) },
        },
        resolve,
      );
      request.on("socket", (socket) => socket.once("connect", () => (connected = true)));
      request.on("error", (error) => reject(Object.assign(error, { sent: connected })));
      request.end(body);
    });

  const read = (response: NodeHttp.IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => (response.complete ? resolve(body) : reject(new Error("cut off"))));
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("cut off")));
    });

  /** Open the same tool session on a server that has never heard of it. */
  const reopen = async (headers: NodeHttp.IncomingHttpHeaders, session: Session) => {
    const { "mcp-session-id": _, ...bare } = headers;
    const response = await send("POST", bare, session.initialize);
    await read(response);
    const id = response.headers["mcp-session-id"];
    if (response.statusCode !== 200 || typeof id !== "string") return false;
    session.current = id;
    await read(
      await send(
        "POST",
        { ...bare, "mcp-session-id": id },
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ),
    );
    return true;
  };

  const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    let body = await read(request);
    const method = request.method ?? "POST";
    const clientSession = request.headers["mcp-session-id"];
    const session = typeof clientSession === "string" ? sessions.get(clientSession) : undefined;
    let message: any;
    try {
      message = JSON.parse(body);
    } catch {}
    let safe = message?.method !== "tools/call";
    if (message?.method === "tools/call") {
      const name = String(message.params?.name);
      if (DEDUPED.has(name)) {
        message.params.arguments ??= {};
        // Unique per call, and the same for every resend of this one.
        message.params.arguments.clientRequestId ??= `held-${NodeCrypto.randomUUID()}`;
        body = JSON.stringify(message);
        safe = true;
      } else safe = READ_ONLY.test(name);
    }
    const fail = () => {
      if (response.headersSent) return response.destroy();
      if (message?.id === undefined) return response.writeHead(503).end();
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32000,
            message:
              "T3 restarted during this call. Check what it already did before calling it again.",
          },
        }),
      );
    };
    const started = Date.now();
    let refusals = 0;
    const retryRefusal = (text: string) =>
      message?.method === "tools/call" &&
      text.includes(NOT_DISPATCHED) &&
      refusals++ < NOT_DISPATCHED_TRIES;
    while (Date.now() - started < GIVE_UP_MS && !response.destroyed) {
      const headers = {
        ...request.headers,
        ...(session ? { "mcp-session-id": session.current } : {}),
      };
      let answer: NodeHttp.IncomingMessage;
      try {
        answer = await send(method, headers, body);
      } catch (error: any) {
        if (error.sent && !safe) return fail();
        await pause();
        continue;
      }
      // Still starting.
      if (answer.statusCode === 503) {
        answer.resume();
        await pause();
        continue;
      }
      if (answer.statusCode === 404 && session) {
        answer.resume();
        if (!(await reopen(headers, session).catch(() => false))) await pause();
        continue;
      }
      if (answer.statusCode === 401) {
        console.error("tool call refused", method, message?.method, message?.params?.name ?? "");
      }
      const stream = String(answer.headers["content-type"]).startsWith("text/event-stream");
      const opened = answer.headers["mcp-session-id"];
      if (message?.method === "initialize" && typeof opened === "string") {
        sessions.set(opened, { initialize: body, current: opened });
      }
      // The agent keeps the session id it was first given.
      const forwarded = {
        ...answer.headers,
        ...(opened && typeof clientSession === "string" ? { "mcp-session-id": clientSession } : {}),
      };
      if (!stream) {
        try {
          const text = await read(answer);
          if (retryRefusal(text)) {
            await pause();
            continue;
          }
          response.writeHead(answer.statusCode ?? 200, forwarded).end(text);
          return;
        } catch {
          if (!safe) return fail();
          await pause();
          continue;
        }
      }
      if (!response.headersSent) response.writeHead(answer.statusCode ?? 200, forwarded);
      // A listening stream has no reply to wait for; the agent reopens it.
      if (method === "GET") {
        response.on("close", () => answer.destroy());
        answer.on("error", () => response.end());
        answer.pipe(response);
        return;
      }
      // A server shutting down ends a stream cleanly, so only the reply itself means answered.
      const outcome = await new Promise<"answered" | "refused" | "cut">((resolve) => {
        let pending = "";
        let outcome: "answered" | "refused" | "cut" = "cut";
        const forward = (event: string) => {
          if (
            message?.id !== undefined &&
            event.includes(`"id":${JSON.stringify(message.id)}`) &&
            /"(?:result|error)":/.test(event)
          ) {
            outcome = retryRefusal(event) ? "refused" : "answered";
            if (outcome === "refused") return;
          }
          response.write(event);
        };
        answer.setEncoding("utf8");
        answer.on("data", (chunk: string) => {
          const events = (pending + chunk).split("\n\n");
          pending = events.pop()!;
          for (const event of events) forward(`${event}\n\n`);
        });
        const done = () => {
          if (pending) forward(pending);
          pending = "";
          resolve(outcome);
        };
        answer.on("end", done);
        answer.on("error", done);
        answer.on("aborted", done);
      });
      if (outcome === "answered" || message?.id === undefined) return void response.end();
      if (outcome === "cut" && !safe) return fail();
      await pause();
    }
    fail();
  };

  const server = NodeHttp.createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  server.requestTimeout = 0;
  const listenOnce = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => reject(error);
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        if (options.keepAlive !== true) {
          server.unref();
        }
        const bound = (server.address() as { port: number }).port;
        options.onListen?.(bound);
        resolve(bound);
      });
    });
  const preferred = options.port ?? 0;
  return listenOnce(preferred).catch((error: NodeJS.ErrnoException) => {
    if (preferred !== 0 && error.code === "EADDRINUSE") {
      return listenOnce(0);
    }
    throw error;
  });
}
