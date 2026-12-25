/* oxlint-disable effecttsgo/node-builtin-import -- standalone outer front door inside serviceLauncher (no Effect runtime) */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export type FrontDoorPhase = "active" | "swapping" | "trial" | "recovering";

export interface OuterFrontDoorOptions {
  readonly baseDir: string;
  readonly listenHost?: string;
  readonly listenPort: number;
  readonly holdTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly log?: (line: string) => void;
}

export interface HeldWriteRecord {
  readonly idempotencyKey: string;
  readonly explicitKey: boolean;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBase64: string;
  readonly enqueuedAt: string;
  readonly epoch: number;
  readonly status: "held";
}

export interface DeliveredWriteRecord {
  readonly idempotencyKey: string;
  readonly deliveredEpoch: number;
  readonly statusCode: number;
  readonly contentType: string | null;
  readonly responseBody: string;
  readonly deliveredAt: string;
  readonly status: "delivered";
}

type WriteLedgerEntry = HeldWriteRecord | DeliveredWriteRecord;

export interface ReplaySummary {
  readonly replayed: number;
  readonly deduped: number;
  readonly failed: number;
}

export interface FrontDoorStateSnapshot {
  readonly phase: FrontDoorPhase;
  readonly workerOrigin: string | null;
  readonly epoch: number;
  readonly heldWrites: number;
  readonly cachedEnvironmentPresent: boolean;
}

export interface WalCheckpointResult {
  readonly ok: boolean;
  readonly busy: number | null;
  readonly logFrames: number | null;
  readonly checkpointedFrames: number | null;
  readonly durationMs: number;
  readonly error?: string;
}

const DEFAULT_HOLD_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 1_000;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const frontDoorDir = (baseDir: string) => NodePath.join(baseDir, "runtime", "front-door");
export const frontDoorLedgerPath = (baseDir: string) =>
  NodePath.join(frontDoorDir(baseDir), "held-writes.jsonl");
export const frontDoorEnvCachePath = (baseDir: string) =>
  NodePath.join(frontDoorDir(baseDir), "environment-cache.json");

function appendLedgerSync(filePath: string, entry: WriteLedgerEntry): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = NodeFS.openSync(filePath, "a", 0o600);
  try {
    NodeFS.writeSync(fd, JSON.stringify(entry) + "\n", undefined, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function loadLedger(filePath: string): {
  readonly held: Map<string, HeldWriteRecord>;
  readonly delivered: Map<string, DeliveredWriteRecord>;
} {
  const held = new Map<string, HeldWriteRecord>();
  const delivered = new Map<string, DeliveredWriteRecord>();
  let raw: string;
  try {
    raw = NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return { held, delivered };
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as WriteLedgerEntry;
      if (parsed.status === "held" && typeof parsed.idempotencyKey === "string") {
        if (!delivered.has(parsed.idempotencyKey)) held.set(parsed.idempotencyKey, parsed);
      } else if (parsed.status === "delivered" && typeof parsed.idempotencyKey === "string") {
        held.delete(parsed.idempotencyKey);
        delivered.set(parsed.idempotencyKey, parsed);
      }
    } catch {
      // Ignore partial trailing line from an unclean exit.
    }
  }
  return { held, delivered };
}

function extractIdempotencyKey(
  headers: NodeHttp.IncomingHttpHeaders,
  body: Buffer,
): { readonly key: string; readonly explicit: boolean } {
  for (const name of ["x-idempotency-key", "idempotency-key", "x-client-request-id"]) {
    const val = headers[name];
    if (typeof val === "string" && val.trim().length > 0) {
      return { key: val.trim(), explicit: true };
    }
  }
  if (body.length > 0) {
    try {
      const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      for (const field of ["idempotencyKey", "clientRequestId", "commandId"]) {
        const val = parsed[field];
        if (typeof val === "string" && val.trim().length > 0) {
          return { key: val.trim(), explicit: true };
        }
      }
    } catch {}
  }
  return { key: `fd-${NodeCrypto.randomUUID()}`, explicit: false };
}

function readRequestBody(req: NodeHttp.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sanitizeForwardHeaders(headers: NodeHttp.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding") {
      continue;
    }
    if (typeof v === "string") out[lower] = v;
    else if (Array.isArray(v)) out[lower] = v.join(", ");
  }
  return out;
}

function sendHttpRequest(
  origin: string,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  timeoutMs = 15_000,
): Promise<{ readonly statusCode: number; readonly headers: NodeHttp.IncomingHttpHeaders; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const target = new URL(path, origin);
    const req = NodeHttp.request(
      target,
      {
        method,
        agent: false,
        timeout: timeoutMs,
        headers: {
          ...headers,
          host: target.host,
          ...(body.length > 0 ? { "content-length": String(body.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 502,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("worker-timeout")));
    req.on("error", reject);
    if (body.length > 0) req.write(body);
    req.end();
  });
}

/**
 * Non-blocking pre-stop WAL checkpoint so the exclusive stop-and-hold window stays short
 * even on Pro's multi-gigabyte SQLite database (where a cold TRUNCATE checkpoint measured ~10s).
 */
export async function checkpointWalPassiveBeforeStop(dbPath: string): Promise<WalCheckpointResult> {
  const start = performance.now();
  if (!NodeFS.existsSync(dbPath)) {
    return { ok: true, busy: 0, logFrames: 0, checkpointedFrames: 0, durationMs: 0 };
  }
  try {
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (path: string) => {
        prepare: (sql: string) => { get: () => Record<string, number> | undefined };
        close: () => void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      return {
        ok: true,
        busy: row?.busy ?? null,
        logFrames: row?.log ?? null,
        checkpointedFrames: row?.checkpointed ?? null,
        durationMs: Math.round((performance.now() - start) * 10) / 10,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      ok: false,
      busy: null,
      logFrames: null,
      checkpointedFrames: null,
      durationMs: Math.round((performance.now() - start) * 10) / 10,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface OuterFrontDoor {
  start(): Promise<{ readonly port: number; readonly origin: string }>;
  stop(): Promise<void>;
  setPhase(phase: FrontDoorPhase, workerOrigin?: string, epoch?: number): Promise<ReplaySummary>;
  getState(): FrontDoorStateSnapshot;
}

export function createOuterFrontDoor(options: OuterFrontDoorOptions): OuterFrontDoor {
  const host = options.listenHost ?? "127.0.0.1";
  const holdTimeoutMs = options.holdTimeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const log = options.log ?? (() => undefined);
  const ledgerPath = frontDoorLedgerPath(options.baseDir);
  const envCachePath = frontDoorEnvCachePath(options.baseDir);

  const initialLedger = loadLedger(ledgerPath);
  const heldWrites = initialLedger.held;
  const deliveredWrites = initialLedger.delivered;

  let phase: FrontDoorPhase = "swapping";
  let workerOrigin: string | null = null;
  let epoch = 0;
  let cachedEnvironmentJson: string | null = null;
  try {
    cachedEnvironmentJson = NodeFS.readFileSync(envCachePath, "utf8");
  } catch {}

  const waiters = new Set<{
    readonly idempotencyKey: string;
    readonly resolve: (result: { statusCode: number; contentType: string | null; body: string }) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  const phaseWaiters = new Set<() => void>();
  const activeSseResets = new Set<() => void>();
  let server: NodeHttp.Server | undefined;
  let replaying: Promise<ReplaySummary> | undefined;

  const notifyPhaseChange = () => {
    for (const fn of [...phaseWaiters]) {
      phaseWaiters.delete(fn);
      fn();
    }
  };

  const waitForActive = (timeoutMs: number): Promise<boolean> => {
    if (phase === "active" && workerOrigin !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        phaseWaiters.delete(onChange);
        resolve(phase === "active" && workerOrigin !== null);
      };
      const onChange = () => {
        if ((phase === "active" && workerOrigin !== null) || phase === "recovering") done();
      };
      const timer = setTimeout(() => {
        phaseWaiters.delete(onChange);
        resolve(phase === "active" && workerOrigin !== null);
      }, timeoutMs);
      phaseWaiters.add(onChange);
    });
  };

  const buildEnvironmentResponse = (stateTag?: "updating") => {
    if (cachedEnvironmentJson === null) return null;
    if (!stateTag) return cachedEnvironmentJson;
    try {
      const parsed = JSON.parse(cachedEnvironmentJson) as Record<string, unknown>;
      return JSON.stringify({ ...parsed, frontDoorState: stateTag, alwaysOn: true });
    } catch {
      return cachedEnvironmentJson;
    }
  };

  const resolveWaitersForKey = (
    key: string,
    result: { statusCode: number; contentType: string | null; body: string },
  ) => {
    for (const waiter of [...waiters]) {
      if (waiter.idempotencyKey === key) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(result);
      }
    }
  };

  const replayHeldWrites = async (): Promise<ReplaySummary> => {
    let replayed = 0;
    let deduped = 0;
    let failed = 0;
    if (phase !== "active" || workerOrigin === null) {
      return { replayed, deduped, failed };
    }
    const targetOrigin = workerOrigin;
    const targetEpoch = epoch;
    for (const record of [...heldWrites.values()]) {
      const already = deliveredWrites.get(record.idempotencyKey);
      if (already !== undefined) {
        heldWrites.delete(record.idempotencyKey);
        deduped += 1;
        resolveWaitersForKey(record.idempotencyKey, {
          statusCode: already.statusCode,
          contentType: already.contentType,
          body: already.responseBody,
        });
        continue;
      }
      if (phase !== "active" || workerOrigin !== targetOrigin) break;
      try {
        const res = await sendHttpRequest(
          targetOrigin,
          record.method,
          record.path,
          { ...record.headers, "x-idempotency-key": record.idempotencyKey },
          Buffer.from(record.bodyBase64, "base64"),
        );
        const bodyText = res.body.toString("utf8");
        const contentType =
          typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : null;
        const delivered: DeliveredWriteRecord = {
          idempotencyKey: record.idempotencyKey,
          deliveredEpoch: targetEpoch,
          statusCode: res.statusCode,
          contentType,
          responseBody: bodyText,
          deliveredAt: new Date().toISOString(),
          status: "delivered",
        };
        appendLedgerSync(ledgerPath, delivered);
        heldWrites.delete(record.idempotencyKey);
        deliveredWrites.set(record.idempotencyKey, delivered);
        replayed += 1;
        resolveWaitersForKey(record.idempotencyKey, {
          statusCode: res.statusCode,
          contentType,
          body: bodyText,
        });
      } catch (error) {
        failed += 1;
        log(`[front-door] Failed to replay held write ${record.idempotencyKey}: ${String(error)}\n`);
        break;
      }
    }
    return { replayed, deduped, failed };
  };

  const handleSse = (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    let lastCursor =
      (typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null) ??
      reqUrl.searchParams.get("cursor");
    let closed = false;
    let upstreamReq: NodeHttp.ClientRequest | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();

    const stopHeartbeat = () => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };
    const startHeartbeat = () => {
      stopHeartbeat();
      heartbeat = setInterval(() => {
        if (!closed && !res.writableEnded) {
          res.write(": front-door-hold\n\n");
        }
      }, heartbeatIntervalMs);
    };

    const connectUpstream = () => {
      if (closed || res.writableEnded) return;
      if (phase !== "active" || workerOrigin === null) {
        startHeartbeat();
        void waitForActive(holdTimeoutMs).then((ready) => {
          if (ready && !closed) connectUpstream();
          else if (!closed && !res.writableEnded) startHeartbeat();
        });
        return;
      }
      stopHeartbeat();
      const target = new URL(req.url ?? "/", workerOrigin);
      if (lastCursor !== null && lastCursor.length > 0 && target.searchParams.has("cursor")) {
        target.searchParams.set("cursor", lastCursor);
      }
      const headers = sanitizeForwardHeaders(req.headers);
      if (lastCursor !== null && lastCursor.length > 0) {
        headers["last-event-id"] = lastCursor;
      }
      let buf = "";
      upstreamReq = NodeHttp.request(
        target,
        { method: "GET", agent: false, headers: { ...headers, host: target.host } },
        (upRes) => {
          upRes.setEncoding("utf8");
          upRes.on("data", (chunk: string) => {
            if (closed || res.writableEnded) return;
            buf += chunk;
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (line.startsWith("id:")) {
                const candidate = line.slice(3).trim();
                if (candidate.length > 0) lastCursor = candidate;
              }
            }
            res.write(chunk);
          });
          const reconnect = () => {
            if (closed || res.writableEnded) return;
            startHeartbeat();
            void waitForActive(holdTimeoutMs).then((ready) => {
              if (ready && !closed) connectUpstream();
            });
          };
          upRes.on("end", reconnect);
          upRes.on("error", reconnect);
          upRes.on("aborted", reconnect);
        },
      );
      upstreamReq.on("error", () => {
        if (closed || res.writableEnded) return;
        startHeartbeat();
        void waitForActive(holdTimeoutMs).then((ready) => {
          if (ready && !closed) connectUpstream();
        });
      });
      upstreamReq.end();
    };

    const resetForSwap = () => {
      if (upstreamReq !== undefined) {
        upstreamReq.destroy();
        upstreamReq = undefined;
      }
      startHeartbeat();
    };
    activeSseResets.add(resetForSwap);

    req.on("close", () => {
      closed = true;
      stopHeartbeat();
      activeSseResets.delete(resetForSwap);
      upstreamReq?.destroy();
    });

    connectUpstream();
  };

  const handleRequest = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const urlPath = req.url ?? "/";
    const parsedUrl = new URL(urlPath, "http://127.0.0.1");

    // 1. Presence / picker checks never stall or drop during swaps or trials.
    if (method === "GET" && parsedUrl.pathname === "/.well-known/t3/environment") {
      if (phase === "active" && workerOrigin !== null) {
        try {
          const upstream = await sendHttpRequest(
            workerOrigin,
            "GET",
            urlPath,
            sanitizeForwardHeaders(req.headers),
            Buffer.alloc(0),
            2_000,
          );
          if (upstream.statusCode === 200) {
            const text = upstream.body.toString("utf8");
            cachedEnvironmentJson = text;
            try {
              NodeFS.mkdirSync(NodePath.dirname(envCachePath), { recursive: true, mode: 0o700 });
              NodeFS.writeFileSync(envCachePath, text, { mode: 0o600 });
            } catch {}
          }
          res.writeHead(upstream.statusCode, { "content-type": "application/json" });
          res.end(upstream.body);
          return;
        } catch {
          // Fall back to cached presence while worker is blinking.
        }
      }
      if (phase === "recovering") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ frontDoorState: "recovering", status: "recovering" }));
        return;
      }
      const cached = buildEnvironmentResponse("updating");
      if (cached !== null) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(cached);
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ frontDoorState: "updating", status: "starting" }));
      return;
    }

    if (method === "GET" && parsedUrl.pathname === "/health") {
      res.writeHead(phase === "recovering" ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: phase !== "recovering", frontDoorState: phase, epoch }));
      return;
    }

    // 2. Live SSE stream with cursor tracking and swap hold heartbeats.
    const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
    if (method === "GET" && accept.includes("text/event-stream")) {
      handleSse(req, res);
      return;
    }

    // 3. Mutations: gate strictly during trial/swapping so doomed trials never eat messages.
    if (WRITE_METHODS.has(method)) {
      const body = await readRequestBody(req);
      const { key, explicit } = extractIdempotencyKey(req.headers, body);
      const prior = deliveredWrites.get(key);
      if (prior !== undefined) {
        res.writeHead(prior.statusCode, {
          "content-type": prior.contentType ?? "application/json",
          "x-front-door-deduped": "true",
        });
        res.end(prior.responseBody);
        return;
      }

      if (phase !== "active" || workerOrigin === null) {
        if (!heldWrites.has(key)) {
          const held: HeldWriteRecord = {
            idempotencyKey: key,
            explicitKey: explicit,
            method,
            path: urlPath,
            headers: sanitizeForwardHeaders(req.headers),
            bodyBase64: body.toString("base64"),
            enqueuedAt: new Date().toISOString(),
            epoch,
            status: "held",
          };
          appendLedgerSync(ledgerPath, held);
          heldWrites.set(key, held);
        }
        if (phase === "recovering") {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "held", idempotencyKey: key, frontDoorState: "recovering" }));
          return;
        }
        const prefer = typeof req.headers.prefer === "string" ? req.headers.prefer : "";
        if (prefer.includes("respond-async")) {
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "held", idempotencyKey: key, frontDoorState: phase }));
          return;
        }
        const outcome = await new Promise<{ statusCode: number; contentType: string | null; body: string } | null>(
          (resolve) => {
            const timer = setTimeout(() => {
              waiters.delete(entry);
              resolve(null);
            }, holdTimeoutMs);
            const entry = { idempotencyKey: key, resolve, timer };
            waiters.add(entry);
          },
        );
        if (outcome === null) {
          res.writeHead(202, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "held", idempotencyKey: key, frontDoorState: phase }));
          return;
        }
        res.writeHead(outcome.statusCode, {
          ...(outcome.contentType ? { "content-type": outcome.contentType } : {}),
          "x-front-door-replayed": "true",
        });
        res.end(outcome.body);
        return;
      }

      // Active fast-path.
      try {
        const upstream = await sendHttpRequest(
          workerOrigin,
          method,
          urlPath,
          sanitizeForwardHeaders(req.headers),
          body,
        );
        const bodyText = upstream.body.toString("utf8");
        const contentType =
          typeof upstream.headers["content-type"] === "string"
            ? upstream.headers["content-type"]
            : null;
        if (explicit) {
          const delivered: DeliveredWriteRecord = {
            idempotencyKey: key,
            deliveredEpoch: epoch,
            statusCode: upstream.statusCode,
            contentType,
            responseBody: bodyText,
            deliveredAt: new Date().toISOString(),
            status: "delivered",
          };
          appendLedgerSync(ledgerPath, delivered);
          deliveredWrites.set(key, delivered);
        }
        res.writeHead(upstream.statusCode, {
          ...(contentType ? { "content-type": contentType } : {}),
        });
        res.end(upstream.body);
      } catch {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "worker-unavailable", frontDoorState: phase }));
      }
      return;
    }

    // 4. Generic GET/HEAD/OPTIONS passthrough (never forwarded during trial/swapping).
    if (phase !== "active" || workerOrigin === null) {
      const ready = await waitForActive(Math.min(holdTimeoutMs, 5_000));
      if (!ready || workerOrigin === null) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ frontDoorState: phase, status: "updating" }));
        return;
      }
    }
    try {
      const upstream = await sendHttpRequest(
        workerOrigin,
        method,
        urlPath,
        sanitizeForwardHeaders(req.headers),
        Buffer.alloc(0),
      );
      const ct = upstream.headers["content-type"];
      res.writeHead(upstream.statusCode, ct ? { "content-type": ct } : undefined);
      res.end(upstream.body);
    } catch {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ frontDoorState: phase, status: "updating" }));
    }
  };

  const handleUpgrade = async (
    req: NodeHttp.IncomingMessage,
    clientSocket: NodeNet.Socket,
    head: Buffer,
  ) => {
    if (phase !== "active" || workerOrigin === null) {
      const ready = await waitForActive(holdTimeoutMs);
      if (!ready || workerOrigin === null) {
        clientSocket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        clientSocket.destroy();
        return;
      }
    }
    const target = new URL(req.url ?? "/", workerOrigin);
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const upstream = NodeNet.connect(port, target.hostname, () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]!;
        const v = req.rawHeaders[i + 1]!;
        if (k.toLowerCase() === "host") lines.push(`Host: ${target.host}`);
        else lines.push(`${k}: ${v}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    const tearDown = () => {
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", tearDown);
    clientSocket.on("error", tearDown);
  };

  return {
    start() {
      if (server !== undefined) {
        const addr = server.address() as { port: number };
        return Promise.resolve({ port: addr.port, origin: `http://${host}:${addr.port}` });
      }
      server = NodeHttp.createServer((req, res) => {
        handleRequest(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.on("upgrade", (req, socket, head) => {
        void handleUpgrade(req, socket as NodeNet.Socket, head);
      });
      server.requestTimeout = 0;
      return new Promise((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(options.listenPort, host, () => {
          const addr = server!.address() as { port: number };
          resolve({ port: addr.port, origin: `http://${host}:${addr.port}` });
        });
      });
    },
    stop() {
      for (const w of [...waiters]) {
        clearTimeout(w.timer);
        waiters.delete(w);
      }
      for (const reset of [...activeSseResets]) reset();
      notifyPhaseChange();
      if (server === undefined) return Promise.resolve();
      const s = server;
      server = undefined;
      return new Promise((resolve) => { s.close(() => resolve()); s.closeAllConnections?.(); });
    },
    async setPhase(nextPhase, nextOrigin, nextEpoch) {
      const prevPhase = phase;
      phase = nextPhase;
      if (nextOrigin !== undefined) workerOrigin = nextOrigin;
      if (nextEpoch !== undefined) epoch = nextEpoch;
      if (nextPhase === "swapping" || nextPhase === "trial") {
        for (const reset of [...activeSseResets]) reset();
      }
      notifyPhaseChange();
      if (nextPhase === "active" && workerOrigin !== null) {
        if (prevPhase !== "active" || heldWrites.size > 0) {
          replaying ??= replayHeldWrites().finally(() => {
            replaying = undefined;
          });
          return replaying;
        }
      }
      return { replayed: 0, deduped: 0, failed: 0 };
    },
    getState() {
      return {
        phase,
        workerOrigin,
        epoch,
        heldWrites: heldWrites.size,
        cachedEnvironmentPresent: cachedEnvironmentJson !== null,
      };
    },
  };
}
