// @effect-diagnostics nodeBuiltinImport:off -- Owner verification uses O_NOFOLLOW, fstat and timing-safe comparison.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";

export const secretPattern = /^[0-9a-f]{64}$/;

interface HostRecord {
  readonly protocol: 1;
  readonly pid: number;
  readonly port: number;
  readonly socket: string;
  readonly nonce: string;
  readonly proof: string;
}

export function parseHostRecord(bytes: Buffer): HostRecord | undefined {
  const record = JSON.parse(bytes.toString("utf8")) as Partial<HostRecord> | null;
  if (
    record?.protocol !== 1 ||
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid <= 1 ||
    record.pid > 0x7fff_ffff ||
    typeof record.port !== "number" ||
    !Number.isInteger(record.port) ||
    record.port < 1 ||
    record.port > 65_535 ||
    typeof record.socket !== "string" ||
    !record.socket.startsWith("/") ||
    record.socket.includes("\0") ||
    typeof record.nonce !== "string" ||
    !/^[0-9a-f]{32}$/.test(record.nonce) ||
    typeof record.proof !== "string" ||
    !secretPattern.test(record.proof)
  ) {
    return undefined;
  }
  return {
    protocol: record.protocol,
    pid: record.pid,
    port: record.port,
    socket: record.socket,
    nonce: record.nonce,
    proof: record.proof,
  };
}

export async function readRegularFile(path: string, maxBytes: number, privateFile: boolean) {
  await using file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  const info = await file.stat();
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (privateFile && (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600)) ||
    info.size > maxBytes
  ) {
    return undefined;
  }
  const bytes = Buffer.alloc(maxBytes + 1);
  const { bytesRead } = await file.read(bytes);
  return bytesRead <= maxBytes ? bytes.subarray(0, bytesRead) : undefined;
}

export const safely = <A>(run: () => Promise<A>) =>
  Effect.promise(() => run().catch(() => undefined));

// An authenticated bridge only reports ready after publishing the signed serving PID.
// Keep the original process handle for stop/recovery, even on an adopted host.
export function signedBy(record: HostRecord, secret: string) {
  const proof = NodeCrypto.createHmac("sha256", secret)
    .update(JSON.stringify([record.protocol, record.pid, record.port, record.socket, record.nonce]))
    .digest();
  return NodeCrypto.timingSafeEqual(proof, Buffer.from(record.proof, "hex"));
}
export const servingPid = (marker: string, port: number, secret: string) =>
  safely(async () => {
    const bytes = await readRegularFile(marker, 4096, true);
    const record = bytes && parseHostRecord(bytes);
    return record && record.port === port && signedBy(record, secret) ? record.pid : undefined;
  });
