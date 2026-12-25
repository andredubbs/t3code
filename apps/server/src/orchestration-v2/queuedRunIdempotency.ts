/* oxlint-disable effecttsgo/node-builtin-import -- file-backed ledger outside SQLite snapshots */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface QueuedRunIdempotencyEntry {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly serverEpoch: number;
  readonly recordedAt: string;
}

const MAX_ENTRIES = 2_000;
const TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export const queuedRunIdempotencyPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "queued-run-idempotency.json");

function loadEntries(baseDir: string, nowMs = Date.now()): QueuedRunIdempotencyEntry[] {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(queuedRunIdempotencyPath(baseDir), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is QueuedRunIdempotencyEntry => {
      if (!item || typeof item !== "object") return false;
      if (typeof item.key !== "string" || typeof item.runId !== "string") return false;
      if (typeof item.threadId !== "string" || typeof item.recordedAt !== "string") return false;
      const age = nowMs - Date.parse(item.recordedAt);
      return Number.isFinite(age) && age <= TTL_MS;
    });
  } catch {
    return [];
  }
}

export function lookupQueuedRunIdempotency(
  baseDir: string,
  key: string,
  threadId: string,
  nowMs = Date.now(),
): QueuedRunIdempotencyEntry | undefined {
  return loadEntries(baseDir, nowMs).find((entry) => entry.key === key && entry.threadId === threadId);
}

export function recordQueuedRunIdempotency(
  baseDir: string,
  entry: Omit<QueuedRunIdempotencyEntry, "recordedAt"> & { readonly recordedAt?: string },
): { readonly duplicate: boolean; readonly entry: QueuedRunIdempotencyEntry } {
  const nowMs = Date.now();
  const entries = loadEntries(baseDir, nowMs);
  const existing = entries.find(
    (item) => item.key === entry.key && item.threadId === entry.threadId,
  );
  if (existing !== undefined) {
    return { duplicate: true, entry: existing };
  }
  const saved: QueuedRunIdempotencyEntry = {
    key: entry.key,
    runId: entry.runId,
    threadId: entry.threadId,
    serverEpoch: entry.serverEpoch,
    recordedAt: entry.recordedAt ?? new Date(nowMs).toISOString(),
  };
  const next = [...entries, saved].slice(-MAX_ENTRIES);
  const file = queuedRunIdempotencyPath(baseDir);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  NodeFS.renameSync(tmp, file);
  return { duplicate: false, entry: saved };
}
