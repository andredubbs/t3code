import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  checkpointWalPassiveBeforeStop,
  createOuterFrontDoor,
  frontDoorLedgerPath,
} from "./outerFrontDoor.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const listenJson = (
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
) =>
  new Promise<{ server: NodeHttp.Server; origin: string; port: number }>((resolve) => {
    const server = NodeHttp.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });

describe("outerFrontDoor", () => {
  it("gates traffic during a doomed trial build, keeps picker alive, replays held write once on rollback, and resumes SSE from cursor", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fd-test-"));
    tempDirs.push(baseDir);

    const restoredReceived: Array<{ key: string; body: string }> = [];
    const trialReceived: Array<string> = [];
    const sseCursorsSeen: Array<string | null> = [];

    const restoredWorker = await listenJson((req, res) => {
      if (req.url === "/.well-known/t3/environment") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ label: "Pro", serverVersion: "1.0.0", alwaysOn: true }));
        return;
      }
      if (req.url?.startsWith("/events")) {
        const u = new URL(req.url, "http://127.0.0.1");
        const cursor = (req.headers["last-event-id"] as string | undefined) ?? u.searchParams.get("cursor");
        sseCursorsSeen.push(cursor ?? null);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (cursor === "evt-1") {
          res.write("id: evt-2\ndata: resumed-after-rollback\n\n");
        } else {
          res.write("id: evt-1\ndata: initial-event\n\n");
        }
        return;
      }
      if (req.method === "POST" && req.url === "/messages") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          restoredReceived.push({
            key: String(req.headers["x-idempotency-key"] ?? ""),
            body,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: true, worker: "restored-1.0.0" }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => new Promise((r) => { restoredWorker.server.close(() => r()); restoredWorker.server.closeAllConnections?.(); }));

    const doomedTrialWorker = await listenJson((req, res) => {
      trialReceived.push(`${req.method} ${req.url}`);
      res.writeHead(500);
      res.end("doomed trial");
    });
    cleanups.push(() => new Promise((r) => { doomedTrialWorker.server.close(() => r()); doomedTrialWorker.server.closeAllConnections?.(); }));

    const frontDoor = createOuterFrontDoor({
      baseDir,
      listenPort: 0,
      holdTimeoutMs: 5_000,
      heartbeatIntervalMs: 80,
    });
    const addr = await frontDoor.start();
    cleanups.push(() => frontDoor.stop());

    await frontDoor.setPhase("active", restoredWorker.origin, 1);
    const initialEnv = (await fetch(`${addr.origin}/.well-known/t3/environment`).then((r) => r.json())) as Record<string, unknown>;
    expect(initialEnv.serverVersion).toBe("1.0.0");

    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${addr.origin}/events?cursor=`, {
      headers: { accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    while (!sseBuf.includes("evt-1")) {
      const { value } = await reader.read();
      sseBuf += decoder.decode(value, { stream: true });
    }

    // Enter trial phase: doomed trial socket is OPEN, but front door MUST gate it
    await frontDoor.setPhase("trial", doomedTrialWorker.origin, 2);

    const pickerDuringTrial = await fetch(`${addr.origin}/.well-known/t3/environment`);
    expect(pickerDuringTrial.status).toBe(200);
    const pickerJson = (await pickerDuringTrial.json()) as Record<string, unknown>;
    expect(pickerJson.label).toBe("Pro");
    expect(pickerJson.frontDoorState).toBe("updating");

    // User sends a message mid-trial + duplicate retry
    const msgPromise1 = fetch(`${addr.origin}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-idempotency-key": "msg-mid-trial-1" },
      body: JSON.stringify({ text: "hello across rollback" }),
    });
    const msgPromise2 = fetch(`${addr.origin}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-idempotency-key": "msg-mid-trial-1" },
      body: JSON.stringify({ text: "hello across rollback" }),
    });

    await new Promise((r) => setTimeout(r, 180));
    expect(trialReceived).toEqual([]);
    expect(NodeFS.existsSync(frontDoorLedgerPath(baseDir))).toBe(true);

    // Roll back to restored worker and release gate
    const replay = await frontDoor.setPhase("active", restoredWorker.origin, 3);
    expect(replay.replayed).toBe(1);

    const [r1, r2] = await Promise.all([msgPromise1, msgPromise2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await r1.json()).toEqual({ accepted: true, worker: "restored-1.0.0" });
    expect(restoredReceived.length).toBe(1);
    expect(restoredReceived[0]?.key).toBe("msg-mid-trial-1");
    expect(trialReceived).toEqual([]);

    const deadline = Date.now() + 3_000;
    while (!sseBuf.includes("evt-2") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    expect(sseBuf).toContain(": front-door-hold");
    expect(sseBuf).toContain("resumed-after-rollback");
    expect(sseCursorsSeen).toContain("evt-1");
  });

  it("surfaces recovering state only when rollback itself fails", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fd-rec-"));
    tempDirs.push(baseDir);
    const frontDoor = createOuterFrontDoor({ baseDir, listenPort: 0 });
    const addr = await frontDoor.start();
    cleanups.push(() => frontDoor.stop());

    await frontDoor.setPhase("recovering");
    const res = await fetch(`${addr.origin}/.well-known/t3/environment`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as Record<string, unknown>).frontDoorState).toBe("recovering");
  });

  it("runs passive WAL checkpoint cleanly on missing DB path", async () => {
    const ckpt = await checkpointWalPassiveBeforeStop("/tmp/does-not-exist-t3-fd.sqlite");
    expect(ckpt.ok).toBe(true);
  });
});
