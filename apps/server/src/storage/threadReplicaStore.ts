/* oxlint-disable effecttsgo/node-builtin-import -- standalone thread replica ledger outside SQLite snapshots */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  getArtifact,
  hydrateArtifact,
  putArtifact,
  type ArtifactRef,
} from "./tieredArtifactStore.ts";

export type ThreadRoomState = "active" | "offline" | "torn_down";

export interface ReplicatedEvent {
  readonly eventId: string;
  readonly sequence: number;
  readonly eventType: string;
  readonly ownerEpoch: number;
  readonly originHost: string;
  readonly schemaVersion: number;
  readonly occurredAt: string;
  readonly payload: unknown;
  readonly artifactRefs?: ReadonlyArray<ArtifactRef>;
}

export interface ThreadReplicaMeta {
  readonly threadId: string;
  readonly ownerHost: string;
  readonly ownerEpoch: number;
  readonly lastSequence: number;
  readonly modelSelection: Readonly<Record<string, unknown>> | null;
  readonly roomState: ThreadRoomState;
  readonly schemaVersion: number;
  readonly updatedAt: string;
}

export interface QueuedOfflineReply {
  readonly idempotencyKey: string;
  readonly threadId: string;
  readonly text: string;
  readonly originClient: string;
  readonly enqueuedAt: string;
  readonly status: "queued" | "drained";
  readonly drainedEpoch?: number;
  readonly drainedAt?: string;
}

export interface PushEventBatchInput {
  readonly threadId: string;
  readonly ownerHost: string;
  readonly ownerEpoch: number;
  readonly modelSelection?: Readonly<Record<string, unknown>> | null;
  readonly roomState?: ThreadRoomState;
  readonly schemaVersion?: number;
  readonly events: ReadonlyArray<ReplicatedEvent>;
  readonly blobs?: ReadonlyArray<{ readonly data: Buffer | string; readonly mimeType?: string }>;
}

export type PushEventBatchResult =
  | {
      readonly ok: true;
      readonly meta: ThreadReplicaMeta;
      readonly appended: number;
      readonly deduplicated: number;
    }
  | {
      readonly ok: false;
      readonly reason: "stale-epoch" | "missing-artifact";
      readonly currentMeta: ThreadReplicaMeta | null;
      readonly missingSha256?: string;
      readonly deltaEvents?: ReadonlyArray<ReplicatedEvent>;
    };

export interface ReconcileResult {
  readonly action: "up-to-date" | "pull-forward" | "missing";
  readonly meta: ThreadReplicaMeta | null;
  readonly deltaEvents: ReadonlyArray<ReplicatedEvent>;
  readonly pendingReplies: ReadonlyArray<QueuedOfflineReply>;
}

export interface HydrateThreadResult {
  readonly meta: ThreadReplicaMeta;
  readonly events: ReadonlyArray<ReplicatedEvent>;
  readonly pendingReplies: ReadonlyArray<QueuedOfflineReply>;
  readonly hydratedArtifacts: ReadonlyArray<string>;
}

const encodeThreadDir = (threadId: string) =>
  encodeURIComponent(threadId).replaceAll("%", "_");

export const threadReplicaDir = (replicaDir: string, threadId: string) =>
  NodePath.join(replicaDir, "threads", encodeThreadDir(threadId));

const metaPath = (dir: string) => NodePath.join(dir, "meta.json");
const eventsPath = (dir: string) => NodePath.join(dir, "events.jsonl");
const repliesPath = (dir: string) => NodePath.join(dir, "queued-replies.jsonl");

function writeJsonAtomic(filePath: string, value: unknown): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  const fd = NodeFS.openSync(tmp, "w", 0o600);
  try {
    NodeFS.writeSync(fd, JSON.stringify(value), undefined, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmp, filePath);
}

function appendJsonLineSync(filePath: string, value: unknown): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = NodeFS.openSync(filePath, "a", 0o600);
  try {
    NodeFS.writeSync(fd, JSON.stringify(value) + "\n", undefined, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function readThreadReplicaMeta(
  replicaDir: string,
  threadId: string,
): ThreadReplicaMeta | null {
  try {
    return JSON.parse(
      NodeFS.readFileSync(metaPath(threadReplicaDir(replicaDir, threadId)), "utf8"),
    ) as ThreadReplicaMeta;
  } catch {
    return null;
  }
}

export function readThreadReplicaEvents(
  replicaDir: string,
  threadId: string,
  afterSequence = 0,
): ReadonlyArray<ReplicatedEvent> {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(eventsPath(threadReplicaDir(replicaDir, threadId)), "utf8");
  } catch {
    return [];
  }
  const byId = new Map<string, ReplicatedEvent>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as ReplicatedEvent;
      if (ev && typeof ev.eventId === "string" && typeof ev.sequence === "number") {
        if (!byId.has(ev.eventId)) byId.set(ev.eventId, ev);
      }
    } catch {
      // Ignore partial trailing line written during unclean shutdown.
    }
  }
  return [...byId.values()]
    .filter((ev) => ev.sequence > afterSequence)
    .sort((a, b) => a.sequence - b.sequence);
}

export function readQueuedOfflineReplies(
  replicaDir: string,
  threadId: string,
  onlyPending = true,
): ReadonlyArray<QueuedOfflineReply> {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(repliesPath(threadReplicaDir(replicaDir, threadId)), "utf8");
  } catch {
    return [];
  }
  const byKey = new Map<string, QueuedOfflineReply>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as QueuedOfflineReply;
      if (item && typeof item.idempotencyKey === "string") {
        byKey.set(item.idempotencyKey, item);
      }
    } catch {}
  }
  const values = [...byKey.values()];
  return onlyPending ? values.filter((item) => item.status === "queued") : values;
}

/**
 * Commits a logical orchestration event batch on the replica with strict ownership-epoch
 * fencing, artifact-first durability, and eventId deduplication.
 */
export function pushThreadEventBatch(
  replicaDir: string,
  input: PushEventBatchInput,
): PushEventBatchResult {
  const dir = threadReplicaDir(replicaDir, input.threadId);
  const current = readThreadReplicaMeta(replicaDir, input.threadId);

  // Fence stale owners before touching any files so a returning offline Mac can never
  // clobber newer turns committed under a higher ownership epoch.
  if (current !== null && input.ownerEpoch < current.ownerEpoch) {
    return {
      ok: false,
      reason: "stale-epoch",
      currentMeta: current,
      deltaEvents: readThreadReplicaEvents(replicaDir, input.threadId, 0),
    };
  }

  // Persist any inline-supplied blobs FIRST so event rows never point at missing hashes.
  if (input.blobs) {
    for (const blob of input.blobs) {
      putArtifact(replicaDir, blob.data, blob.mimeType ? { mimeType: blob.mimeType } : {});
    }
  }

  // Verify every referenced artifact hash exists in the replica CAS store before committing.
  for (const ev of input.events) {
    if (!ev.artifactRefs) continue;
    for (const ref of ev.artifactRefs) {
      if (getArtifact(replicaDir, ref.sha256) === undefined) {
        return {
          ok: false,
          reason: "missing-artifact",
          currentMeta: current,
          missingSha256: ref.sha256,
        };
      }
    }
  }

  const existingIds = new Set(
    readThreadReplicaEvents(replicaDir, input.threadId, 0).map((ev) => ev.eventId),
  );
  let appended = 0;
  let deduplicated = 0;
  let lastSequence = current?.lastSequence ?? 0;

  for (const ev of [...input.events].sort((a, b) => a.sequence - b.sequence)) {
    if (existingIds.has(ev.eventId)) {
      deduplicated += 1;
      continue;
    }
    appendJsonLineSync(eventsPath(dir), ev);
    existingIds.add(ev.eventId);
    appended += 1;
    if (ev.sequence > lastSequence) lastSequence = ev.sequence;
  }

  const nextMeta: ThreadReplicaMeta = {
    threadId: input.threadId,
    ownerHost: input.ownerHost,
    ownerEpoch: input.ownerEpoch,
    lastSequence,
    modelSelection:
      input.modelSelection !== undefined
        ? input.modelSelection
        : (current?.modelSelection ?? null),
    roomState: input.roomState ?? current?.roomState ?? "active",
    schemaVersion: input.schemaVersion ?? current?.schemaVersion ?? 1,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(metaPath(dir), nextMeta);
  return { ok: true, meta: nextMeta, appended, deduplicated };
}

/** Queues a user reply against the replica while the owning host is unreachable. */
export function enqueueOfflineReply(
  replicaDir: string,
  input: {
    readonly threadId: string;
    readonly idempotencyKey: string;
    readonly text: string;
    readonly originClient: string;
  },
): { readonly duplicate: boolean; readonly reply: QueuedOfflineReply } {
  const existing = readQueuedOfflineReplies(replicaDir, input.threadId, false).find(
    (item) => item.idempotencyKey === input.idempotencyKey,
  );
  if (existing !== undefined) {
    return { duplicate: true, reply: existing };
  }
  const reply: QueuedOfflineReply = {
    idempotencyKey: input.idempotencyKey,
    threadId: input.threadId,
    text: input.text,
    originClient: input.originClient,
    enqueuedAt: new Date().toISOString(),
    status: "queued",
  };
  appendJsonLineSync(repliesPath(threadReplicaDir(replicaDir, input.threadId)), reply);
  return { duplicate: false, reply };
}

/** Marks an offline reply drained once the winning owner executes it. */
export function markOfflineReplyDrained(
  replicaDir: string,
  threadId: string,
  idempotencyKey: string,
  drainedEpoch: number,
): void {
  const existing = readQueuedOfflineReplies(replicaDir, threadId, false).find(
    (item) => item.idempotencyKey === idempotencyKey,
  );
  if (!existing || existing.status === "drained") return;
  appendJsonLineSync(repliesPath(threadReplicaDir(replicaDir, threadId)), {
    ...existing,
    status: "drained",
    drainedEpoch,
    drainedAt: new Date().toISOString(),
  });
}

/**
 * Reconciles a returning host against the replica so it pulls forward any newer turns
 * and pending offline replies instead of overwriting or duplicating work.
 */
export function reconcileReturningHost(
  replicaDir: string,
  input: {
    readonly threadId: string;
    readonly localEpoch: number;
    readonly localLastSequence: number;
  },
): ReconcileResult {
  const meta = readThreadReplicaMeta(replicaDir, input.threadId);
  if (meta === null) {
    return { action: "missing", meta: null, deltaEvents: [], pendingReplies: [] };
  }
  const deltaEvents = readThreadReplicaEvents(
    replicaDir,
    input.threadId,
    input.localLastSequence,
  );
  const pendingReplies = readQueuedOfflineReplies(replicaDir, input.threadId, true);
  const behind =
    meta.ownerEpoch > input.localEpoch ||
    meta.lastSequence > input.localLastSequence ||
    deltaEvents.length > 0 ||
    pendingReplies.length > 0;
  return {
    action: behind ? "pull-forward" : "up-to-date",
    meta,
    deltaEvents,
    pendingReplies,
  };
}

/** Flush barrier run before a disposable room exits so final state outlives teardown. */
export function flushThreadBeforeTeardown(
  replicaDir: string,
  input: Omit<PushEventBatchInput, "roomState">,
): PushEventBatchResult {
  return pushThreadEventBatch(replicaDir, { ...input, roomState: "torn_down" });
}

/**
 * Hydrates a thread onto a fresh empty host (or failover host), verifying and pulling
 * referenced CAS blobs on demand and preserving the pinned modelSelection.
 */
export async function hydrateThreadFromReplica(
  replicaDir: string,
  targetBaseDir: string,
  threadId: string,
  options: { readonly claimOwnerHost?: string } = {},
): Promise<HydrateThreadResult | null> {
  const meta = readThreadReplicaMeta(replicaDir, threadId);
  if (meta === null) return null;
  const events = readThreadReplicaEvents(replicaDir, threadId, 0);
  const pendingReplies = readQueuedOfflineReplies(replicaDir, threadId, true);

  const hydratedArtifacts: string[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (!ev.artifactRefs) continue;
    for (const ref of ev.artifactRefs) {
      if (seen.has(ref.sha256)) continue;
      seen.add(ref.sha256);
      const data = await hydrateArtifact(targetBaseDir, ref, async (sha) =>
        getArtifact(replicaDir, sha),
      );
      if (data === undefined) {
        throw new Error(`Missing artifact ${ref.sha256} while hydrating ${threadId}`);
      }
      hydratedArtifacts.push(ref.sha256);
    }
  }

  let effectiveMeta = meta;
  if (options.claimOwnerHost !== undefined) {
    effectiveMeta = {
      ...meta,
      ownerHost: options.claimOwnerHost,
      ownerEpoch: meta.ownerEpoch + 1,
      roomState: "active",
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(metaPath(threadReplicaDir(replicaDir, threadId)), effectiveMeta);
  }

  return { meta: effectiveMeta, events, pendingReplies, hydratedArtifacts };
}

/**
 * Lightweight post-commit async flusher (zero daemon, zero idle timer): local turns
 * return immediately even during a VPS blip, while disposable rooms call flushBarrier().
 */
export function createAsyncReplicaFlusher(
  flushOne: (batch: PushEventBatchInput) => Promise<void>,
) {
  const queues = new Map<string, Promise<void>>();
  return {
    enqueue(batch: PushEventBatchInput): void {
      const prev = queues.get(batch.threadId) ?? Promise.resolve();
      const next = prev
        .then(() => flushOne(batch))
        .catch(() => undefined);
      queues.set(batch.threadId, next);
    },
    async flushBarrier(threadId: string): Promise<void> {
      const pending = queues.get(threadId);
      if (pending !== undefined) {
        await pending;
        queues.delete(threadId);
      }
    },
  };
}
