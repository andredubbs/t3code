// oxlint-disable effecttsgo/node-builtin-import -- The packaged Electron protocol owns this one-shot process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MAX_REQUEST = 128_000;
const MAX_RESPONSE = 192_000;
const editorPath = () =>
  NodePath.join(NodeOS.homedir(), ".local/share/t3-mods/prompt-upgrade/demand.mjs");
const pending = new Set<string>();
const endpoints = new Set(["/upgrade", "/suggest", "/client-event"]);

function failure(status: number, code: string): Response {
  return Response.json({ code }, { status, headers: { "cache-control": "no-store" } });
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
  const entry = editorPath();
  const stat = await NodeFSP.lstat(entry).catch(() => null);
  if (
    !stat?.isFile() ||
    (stat.mode & 0o022) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    return failure(409, "unconfigured");
  }
  const body = await requestBody(request).catch(() => null);
  if (body === null) return failure(413, "invalid_payload");
  if (request.signal.aborted) return failure(503, "timeout");
  if (pending.has(endpoint)) return failure(429, "busy");
  pending.add(endpoint);
  try {
    return await new Promise<Response>((resolve) => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(75_000)]);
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
