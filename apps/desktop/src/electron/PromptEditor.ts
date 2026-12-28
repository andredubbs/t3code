// oxlint-disable effecttsgo/node-builtin-import -- The packaged Electron protocol owns this one-shot process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MAX_REQUEST = 128_000;
const MAX_RESPONSE = 192_000;
const RESIDENT_VERIFY_TTL_MS = 15_000;
const promptUpgradeDir = () =>
  NodePath.join(NodeOS.homedir(), ".local/share/t3-mods/prompt-upgrade");
const editorPath = () => NodePath.join(promptUpgradeDir(), "demand.mjs");
const localConfigPath = () => NodePath.join(promptUpgradeDir(), "upgrade-local.json");
const pending = new Set<string>();
const endpoints = new Set(["/upgrade", "/suggest", "/client-event"]);
let verifiedResident: { port: number; key: string; until: number } | null = null;

function failure(status: number, code: string): Response {
  return Response.json({ code }, { status, headers: { "cache-control": "no-store" } });
}

function hmacHex(key: string, data: string): string {
  return NodeCrypto.createHmac("sha256", key).update(data).digest("hex");
}

async function readResidentConfig(): Promise<{ port: number; key: string } | null> {
  const file = localConfigPath();
  const stat = await NodeFSP.lstat(file).catch(() => null);
  if (
    !stat?.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(await NodeFSP.readFile(file, "utf8")) as {
      port?: unknown;
      key?: unknown;
    };
    if (
      !Number.isInteger(parsed.port) ||
      (parsed.port as number) < 1024 ||
      (parsed.port as number) > 65535 ||
      typeof parsed.key !== "string" ||
      !/^[a-f0-9]{64}$/.test(parsed.key)
    ) {
      return null;
    }
    return { port: parsed.port as number, key: parsed.key };
  } catch {
    return null;
  }
}

// Fast-path directly to the authenticated resident loopback listener so routine
// /suggest, /upgrade and /client-event calls do not spawn a 50 MB Node child
// per click. Falls back cleanly to demand.mjs --once when no resident is up.
async function proxyResidentEditor(
  endpoint: string,
  body: string,
  proof: string,
  signal: AbortSignal,
): Promise<Response | null> {
  const cfg = await readResidentConfig();
  if (!cfg) {
    verifiedResident = null;
    return null;
  }
  const url = `http://127.0.0.1:${cfg.port}${endpoint}`;
  const now = Date.now();
  const cached =
    verifiedResident &&
    verifiedResident.port === cfg.port &&
    verifiedResident.key === cfg.key &&
    verifiedResident.until > now;
  try {
    if (!cached) {
      const challenge = NodeCrypto.randomUUID();
      const probe = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: { Origin: "t3code://app", "Content-Type": "application/json" },
        body: challenge,
        signal: AbortSignal.any([signal, AbortSignal.timeout(350)]),
      });
      if (!probe.ok) return null;
      const expected = hmacHex(cfg.key, `server:${challenge}`);
      const actual = (await probe.text()).trim();
      if (
        actual.length !== expected.length ||
        !NodeCrypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
      ) {
        verifiedResident = null;
        return null;
      }
      verifiedResident = { port: cfg.port, key: cfg.key, until: Date.now() + RESIDENT_VERIFY_TTL_MS };
    }
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Origin: "t3code://app",
        "Content-Type": "application/json",
        "X-T3-Edit": proof,
      },
      body,
      signal,
    });
    const text = response.status === 204 ? null : await response.text();
    if (text !== null && Buffer.byteLength(text, "utf8") > MAX_RESPONSE) {
      return failure(503, "backend_error");
    }
    return new Response(text, {
      status: response.status,
      headers: {
        "cache-control": "no-store",
        "content-type":
          response.headers.get("content-type") === "application/json; charset=utf-8"
            ? "application/json; charset=utf-8"
            : "text/plain; charset=utf-8",
      },
    });
  } catch {
    verifiedResident = null;
    if (signal.aborted) return failure(503, "timeout");
    return null;
  }
}

async function requestBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes).toString("utf8");
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function runPromptEditor(request: Request, endpoint: string): Promise<Response> {
  if (!endpoints.has(endpoint)) return new Response(null, { status: 404 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const origin = request.headers.get("origin");
  const proof = request.headers.get("x-t3-edit");
  if ((origin && origin !== "t3code://app") || !proof || !/^[a-f0-9]{64}$/.test(proof)) {
    return failure(403, "unrecognized_editor");
  }
  if (request.headers.get("content-type") !== "application/json") {
    return failure(400, "invalid_payload");
  }
  const body = await requestBody(request).catch(() => null);
  if (body === null) return failure(413, "invalid_payload");
  if (request.signal.aborted) return failure(503, "timeout");
  if (pending.has(endpoint)) return failure(429, "busy");
  pending.add(endpoint);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(75_000)]);
    const direct = await proxyResidentEditor(endpoint, body, proof, signal);
    if (direct !== null) return direct;
    const entry = editorPath();
    const stat = await NodeFSP.lstat(entry).catch(() => null);
    if (
      !stat?.isFile() ||
      (stat.mode & 0o022) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    ) {
      return failure(409, "unconfigured");
    }
    return await new Promise<Response>((resolve) => {
      const child = NodeChildProcess.spawn(process.execPath, [entry, "--once", endpoint, proof], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "ignore"],
        signal,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdin.on("error", () => {});
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_RESPONSE) chunks.push(chunk);
        else child.kill();
      });
      child.once("error", () => {
        // An abort still owns the slot until the provider child has drained.
        if (!child.pid) resolve(failure(503, "backend_error"));
      });
      child.once("close", (code) => {
        if (signal.aborted || code !== 0 || size > MAX_RESPONSE) {
          resolve(failure(503, signal.aborted ? "timeout" : "backend_error"));
          return;
        }
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!Number.isInteger(result.status) || typeof result.text !== "string") {
            throw new Error("Invalid editor response");
          }
          resolve(
            new Response(result.status === 204 ? null : result.text, {
              status: result.status,
              headers: {
                "cache-control": "no-store",
                "content-type":
                  result.contentType === "application/json; charset=utf-8"
                    ? result.contentType
                    : "text/plain; charset=utf-8",
              },
            }),
          );
        } catch {
          resolve(failure(503, "backend_error"));
        }
      });
      child.stdin.end(body);
    });
  } finally {
    pending.delete(endpoint);
  }
}
