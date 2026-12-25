/* oxlint-disable effecttsgo/node-builtin-import -- standalone content-addressed store and GC outside SQLite snapshots */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Matches StepRetention.ts MIN_EXPIRED_ITEM_BYTES: moves ~68% of Air and ~69% of Pro turn_items JSON bytes. */
export const DEFAULT_TOOL_INLINE_LIMIT_BYTES = 4 * 1024;
/** Keeps smaller reasoning/handoff/file_change rows inline while externalizing heavy blobs. */
export const DEFAULT_GENERAL_INLINE_LIMIT_BYTES = 16 * 1024;
/** Types whose text always stays hot and searchable inline in statev2.sqlite. */
export const HOT_INLINE_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_message",
  "assistant_message",
  "checkpoint",
  "subagent",
  "system_notice",
  "notification",
  "web_search",
]);
/** Types eligible for inline externalization when exceeding size cutoff. */
export const EXTERNALIZABLE_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "reasoning",
  "handoff",
  "file_change",
  "file_search",
]);

export interface ArtifactRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly version: 1;
  readonly mimeType?: string;
  readonly mirrored?: "vps";
}

export interface PutArtifactResult {
  readonly ref: ArtifactRef;
  readonly path: string;
  readonly deduplicated: boolean;
}

export interface ExternalizeChunkOptions {
  readonly baseDir: string;
  readonly dbPath: string;
  readonly afterRowid?: number;
  readonly batchSize?: number;
  readonly toolLimitBytes?: number;
  readonly generalLimitBytes?: number;
  readonly incrementalVacuumPages?: number;
}

export interface ExternalizeChunkResult {
  readonly scanned: number;
  readonly externalized: number;
  readonly bytesExternalized: number;
  readonly lastRowid: number;
  readonly done: boolean;
  readonly vacuumedPages: number;
}

export interface GcOptions {
  readonly baseDir: string;
  readonly dbPath?: string;
  readonly protectedHashes?: ReadonlySet<string>;
  readonly orphanGraceMs?: number;
  readonly nowMs?: number;
  readonly detachedOutputRetentionMs?: number;
  readonly acknowledgedTaskIds?: ReadonlySet<string>;
  readonly pruneRuntimeStale?: boolean;
  readonly keepRotatedLogs?: number;
  readonly scratchRetentionMs?: number;
}

export interface GcResult {
  readonly referencedCount: number;
  readonly removedBlobs: number;
  readonly removedBlobBytes: number;
  readonly removedTempFiles: number;
  readonly removedDetachedOutputs: number;
  readonly removedStaleRuntime: ReadonlyArray<string>;
  readonly removedRotatedLogs: number;
  readonly removedScratchDirs: number;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export const artifactsRootDir = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", "artifacts", "sha256");

export const artifactBlobPath = (baseDir: string, sha256: string) => {
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`Invalid artifact sha256: ${sha256}`);
  }
  return NodePath.join(artifactsRootDir(baseDir), sha256.slice(0, 2), sha256);
};

export function sha256Hex(data: Buffer | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

export function inlineThresholdForType(
  type: string,
  toolLimitBytes = DEFAULT_TOOL_INLINE_LIMIT_BYTES,
  generalLimitBytes = DEFAULT_GENERAL_INLINE_LIMIT_BYTES,
): number | null {
  if (HOT_INLINE_ITEM_TYPES.has(type)) return null;
  if (type === "command_execution" || type === "dynamic_tool") return toolLimitBytes;
  if (EXTERNALIZABLE_ITEM_TYPES.has(type)) return generalLimitBytes;
  return null;
}

/**
 * Atomically persists a blob in the content-addressed store (temp file + fsync + rename).
 * Safe against crashes and DB rollbacks because blobs land before DB pointers update.
 */
export function putArtifact(
  baseDir: string,
  data: Buffer | string,
  options: { readonly mimeType?: string } = {},
): PutArtifactResult {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const sha256 = sha256Hex(buf);
  const target = artifactBlobPath(baseDir, sha256);
  if (NodeFS.existsSync(target)) {
    return {
      ref: {
        sha256,
        bytes: buf.length,
        version: 1,
        ...(options.mimeType ? { mimeType: options.mimeType } : {}),
      },
      path: target,
      deduplicated: true,
    };
  }
  const dir = NodePath.dirname(target);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  const fd = NodeFS.openSync(tmp, "w", 0o600);
  try {
    NodeFS.writeSync(fd, buf);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  try {
    NodeFS.renameSync(tmp, target);
  } catch (error) {
    NodeFS.rmSync(tmp, { force: true });
    if (!NodeFS.existsSync(target)) throw error;
  }
  return {
    ref: {
      sha256,
      bytes: buf.length,
      version: 1,
      ...(options.mimeType ? { mimeType: options.mimeType } : {}),
    },
    path: target,
    deduplicated: false,
  };
}

/** Reads a local artifact and validates its SHA-256 hash before returning it. */
export function getArtifact(baseDir: string, sha256: string): Buffer | undefined {
  const target = artifactBlobPath(baseDir, sha256);
  let buf: Buffer;
  try {
    buf = NodeFS.readFileSync(target);
  } catch {
    return undefined;
  }
  if (sha256Hex(buf) !== sha256) {
    // Never return a corrupted blob; remove it so hydration can refetch cleanly.
    NodeFS.rmSync(target, { force: true });
    return undefined;
  }
  return buf;
}

/**
 * Hydrates a cold blob on demand: checks local CAS first, then falls back to an optional
 * remote mirror (such as the VPS), verifies SHA-256 integrity, and repopulates local CAS.
 */
export async function hydrateArtifact(
  baseDir: string,
  ref: ArtifactRef,
  remoteFetch?: (sha256: string) => Promise<Buffer | undefined>,
): Promise<Buffer | undefined> {
  const local = getArtifact(baseDir, ref.sha256);
  if (local !== undefined) return local;
  if (remoteFetch === undefined) return undefined;
  const remote = await remoteFetch(ref.sha256);
  if (remote === undefined) return undefined;
  if (sha256Hex(remote) !== ref.sha256) {
    throw new Error(`Remote artifact integrity mismatch for ${ref.sha256}`);
  }
  putArtifact(baseDir, remote, ref.mimeType ? { mimeType: ref.mimeType } : {});
  return remote;
}

/**
 * Drops a local cold blob only after remote mirroring is confirmed and the hash is
 * not protected by an in-flight turn, held write, or active rollback snapshot.
 */
export function evictLocalArtifact(
  baseDir: string,
  sha256: string,
  options: { readonly mirroredToRemote: boolean; readonly protectedHashes?: ReadonlySet<string> },
): boolean {
  if (!options.mirroredToRemote) return false;
  if (options.protectedHashes?.has(sha256)) return false;
  const target = artifactBlobPath(baseDir, sha256);
  if (!NodeFS.existsSync(target)) return false;
  NodeFS.rmSync(target, { force: true });
  return true;
}

/** Builds a compact hot metadata row preserving indexed fields and searchable titles. */
export function buildSlimTurnItemRow(
  parsed: Readonly<Record<string, unknown>>,
  ref: ArtifactRef,
): Record<string, unknown> {
  return {
    id: parsed.id,
    threadId: parsed.threadId,
    runId: parsed.runId,
    nodeId: parsed.nodeId,
    providerThreadId: parsed.providerThreadId,
    providerTurnId: parsed.providerTurnId,
    parentItemId: parsed.parentItemId,
    ordinal: parsed.ordinal,
    type: parsed.type,
    status: parsed.status,
    title: typeof parsed.title === "string" ? parsed.title.slice(0, 200) : undefined,
    startedAt: parsed.startedAt,
    completedAt: parsed.completedAt,
    updatedAt: parsed.updatedAt,
    exitCode: parsed.exitCode,
    __t3Artifact: ref,
  };
}

/**
 * Externalizes one bounded chunk of oversized turn_items rows inline into the CAS store.
 * Always writes & fsyncs blobs before rewriting DB rows so rolling back mid-run never
 * creates dangling pointers or corrupts live state.
 */
export async function externalizeTurnItemsChunk(
  options: ExternalizeChunkOptions,
): Promise<ExternalizeChunkResult> {
  const afterRowid = options.afterRowid ?? 0;
  const batchSize = options.batchSize ?? 250;
  const toolLimit = options.toolLimitBytes ?? DEFAULT_TOOL_INLINE_LIMIT_BYTES;
  const generalLimit = options.generalLimitBytes ?? DEFAULT_GENERAL_INLINE_LIMIT_BYTES;

  const sqlite = (await import("node:sqlite")) as {
    DatabaseSync: new (path: string) => {
      prepare: (sql: string) => {
        all: (...args: Array<unknown>) => Array<Record<string, unknown>>;
        run: (...args: Array<unknown>) => unknown;
        get: (...args: Array<unknown>) => Record<string, unknown> | undefined;
      };
      exec: (sql: string) => void;
      close: () => void;
    };
  };

  const db = new sqlite.DatabaseSync(options.dbPath);
  let scanned = 0;
  let externalized = 0;
  let bytesExternalized = 0;
  let lastRowid = afterRowid;
  let done = false;
  let vacuumedPages = 0;

  try {
    const rows = db
      .prepare(
        `SELECT rowid, type, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE rowid > ?
           AND type IN ('command_execution','dynamic_tool','reasoning','handoff','file_change','file_search')
           AND LENGTH(payload_json) >= ?
         ORDER BY rowid
         LIMIT ?`,
      )
      .all(afterRowid, Math.min(toolLimit, generalLimit), batchSize);

    scanned = rows.length;
    if (rows.length < batchSize) done = true;

    const pendingUpdates: Array<{ readonly rowid: number; readonly slimJson: string; readonly bytes: number }> = [];
    for (const row of rows) {
      const rowid = Number(row.rowid);
      lastRowid = rowid;
      const type = typeof row.type === "string" ? row.type : "";
      const threshold = inlineThresholdForType(type, toolLimit, generalLimit);
      if (threshold === null) continue;
      const rawJson = typeof row.payload_json === "string" ? row.payload_json : "";
      const rawBuf = Buffer.from(rawJson, "utf8");
      if (rawBuf.length < threshold) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawJson) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.__t3Artifact !== undefined) continue;
      // Write & fsync blob FIRST so a crash or DB rollback leaves zero dangling DB references.
      const { ref } = putArtifact(options.baseDir, rawBuf, { mimeType: "application/json" });
      pendingUpdates.push({
        rowid,
        slimJson: JSON.stringify(buildSlimTurnItemRow(parsed, ref)),
        bytes: rawBuf.length,
      });
    }

    if (pendingUpdates.length > 0) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare(
          "UPDATE orchestration_v2_projection_turn_items SET payload_json = ? WHERE rowid = ?",
        );
        for (const item of pendingUpdates) {
          stmt.run(item.slimJson, item.rowid);
          externalized += 1;
          bytesExternalized += item.bytes;
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }

    const vacuumPages = options.incrementalVacuumPages ?? 0;
    if (vacuumPages > 0) {
      const av = db.prepare("PRAGMA auto_vacuum").get();
      if (av && Number(Object.values(av)[0]) === 2) {
        db.exec(`PRAGMA incremental_vacuum(${Math.floor(vacuumPages)})`);
        vacuumedPages = Math.floor(vacuumPages);
      }
    }
  } finally {
    db.close();
  }

  return { scanned, externalized, bytesExternalized, lastRowid, done, vacuumedPages };
}

/** Collects every artifact sha256 currently referenced by the hot DB. */
export async function collectReferencedArtifactHashes(dbPath: string): Promise<Set<string>> {
  const refs = new Set<string>();
  if (!NodeFS.existsSync(dbPath)) return refs;
  const sqlite = (await import("node:sqlite")) as {
    DatabaseSync: new (path: string, opts?: { readonly readOnly?: boolean }) => {
      prepare: (sql: string) => { all: () => Array<{ readonly sha?: unknown }> };
      close: () => void;
    };
  };
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT json_extract(payload_json, '$.__t3Artifact.sha256') AS sha
         FROM orchestration_v2_projection_turn_items
         WHERE json_valid(payload_json)
           AND json_extract(payload_json, '$.__t3Artifact.sha256') IS NOT NULL`,
      )
      .all();
    for (const row of rows) {
      if (typeof row.sha === "string" && SHA256_RE.test(row.sha)) refs.add(row.sha);
    }
  } finally {
    db.close();
  }
  return refs;
}

/**
 * Reference-counted garbage collection and boundary-only host cleanup across artifacts,
 * completed task outputs, stale parity/backup artifacts, rotated logs, and expired scratch.
 * Never removes any hash referenced by the DB, protectedHashes, or inside orphanGraceMs.
 */
export async function gcArtifactsAndHostRuntime(options: GcOptions): Promise<GcResult> {
  const nowMs = options.nowMs ?? Date.now();
  const orphanGraceMs = options.orphanGraceMs ?? 24 * 60 * 60 * 1_000;
  const protectedHashes = options.protectedHashes ?? new Set<string>();
  const referenced = options.dbPath
    ? await collectReferencedArtifactHashes(options.dbPath)
    : new Set<string>();

  let removedBlobs = 0;
  let removedBlobBytes = 0;
  let removedTempFiles = 0;
  const root = artifactsRootDir(options.baseDir);
  if (NodeFS.existsSync(root)) {
    for (const bucket of NodeFS.readdirSync(root, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bucketDir = NodePath.join(root, bucket.name);
      for (const entry of NodeFS.readdirSync(bucketDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = NodePath.join(bucketDir, entry.name);
        if (entry.name.includes(".tmp.")) {
          const stat = NodeFS.statSync(full);
          if (nowMs - stat.mtimeMs > Math.min(orphanGraceMs, 60 * 60 * 1_000)) {
            NodeFS.rmSync(full, { force: true });
            removedTempFiles += 1;
          }
          continue;
        }
        if (!SHA256_RE.test(entry.name)) continue;
        if (referenced.has(entry.name) || protectedHashes.has(entry.name)) continue;
        const stat = NodeFS.statSync(full);
        if (nowMs - stat.mtimeMs < orphanGraceMs) continue;
        removedBlobBytes += stat.size;
        NodeFS.rmSync(full, { force: true });
        removedBlobs += 1;
      }
    }
  }

  let removedDetachedOutputs = 0;
  const detachedOutDir = NodePath.join(options.baseDir, "runtime", "detached-tasks", "outputs");
  if (options.detachedOutputRetentionMs !== undefined && NodeFS.existsSync(detachedOutDir)) {
    for (const entry of NodeFS.readdirSync(detachedOutDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const taskId = entry.name.slice(0, -4);
      if (options.acknowledgedTaskIds && !options.acknowledgedTaskIds.has(taskId)) continue;
      const full = NodePath.join(detachedOutDir, entry.name);
      const stat = NodeFS.statSync(full);
      if (nowMs - stat.mtimeMs >= options.detachedOutputRetentionMs) {
        NodeFS.rmSync(full, { force: true });
        removedDetachedOutputs += 1;
      }
    }
  }

  const removedStaleRuntime: string[] = [];
  if (options.pruneRuntimeStale) {
    const rtDir = NodePath.join(options.baseDir, "runtime");
    if (NodeFS.existsSync(rtDir)) {
      for (const entry of NodeFS.readdirSync(rtDir, { withFileTypes: true })) {
        if (entry.name.startsWith("parity-")) {
          NodeFS.rmSync(NodePath.join(rtDir, entry.name), { recursive: true, force: true });
          removedStaleRuntime.push(entry.name);
        }
      }
    }
    const backupDir = NodePath.join(rtDir, "db-backup");
    if (NodeFS.existsSync(backupDir)) {
      for (const entry of NodeFS.readdirSync(backupDir, { withFileTypes: true })) {
        if (entry.name.endsWith(".retained")) {
          NodeFS.rmSync(NodePath.join(backupDir, entry.name), { recursive: true, force: true });
          removedStaleRuntime.push(`db-backup/${entry.name}`);
        }
      }
    }
  }

  let removedRotatedLogs = 0;
  if (options.keepRotatedLogs !== undefined) {
    const logsDir = NodePath.join(options.baseDir, "userdata", "logs");
    if (NodeFS.existsSync(logsDir)) {
      for (const prefix of ["server.trace.ndjson.", "desktop.trace.ndjson."]) {
        const files = NodeFS.readdirSync(logsDir)
          .filter((name) => name.startsWith(prefix))
          .map((name) => {
            const full = NodePath.join(logsDir, name);
            return { full, mtimeMs: NodeFS.statSync(full).mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of files.slice(options.keepRotatedLogs)) {
          NodeFS.rmSync(stale.full, { force: true });
          removedRotatedLogs += 1;
        }
      }
    }
  }

  let removedScratchDirs = 0;
  if (options.scratchRetentionMs !== undefined) {
    const scratchDir = NodePath.join(options.baseDir, "scratch");
    if (NodeFS.existsSync(scratchDir)) {
      for (const entry of NodeFS.readdirSync(scratchDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = NodePath.join(scratchDir, entry.name);
        const stat = NodeFS.statSync(full);
        if (nowMs - stat.mtimeMs >= options.scratchRetentionMs) {
          NodeFS.rmSync(full, { recursive: true, force: true });
          removedScratchDirs += 1;
        }
      }
    }
  }

  return {
    referencedCount: referenced.size,
    removedBlobs,
    removedBlobBytes,
    removedTempFiles,
    removedDetachedOutputs,
    removedStaleRuntime,
    removedRotatedLogs,
    removedScratchDirs,
  };
}
