import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  artifactBlobPath,
  collectReferencedArtifactHashes,
  evictLocalArtifact,
  externalizeTurnItemsChunk,
  gcArtifactsAndHostRuntime,
  getArtifact,
  hydrateArtifact,
  putArtifact,
} from "./tieredArtifactStore.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const makeTemp = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tiered-store-"));
  tempDirs.push(dir);
  return dir;
};

describe("tieredArtifactStore", () => {
  it("deduplicates blobs, evicts only when mirrored and unprotected, and hydrates cleanly with SHA-256 verification", async () => {
    const baseDir = makeTemp();
    const remote = new Map<string, Buffer>();
    const payload = Buffer.from("x".repeat(8 * 1024));

    const first = putArtifact(baseDir, payload, { mimeType: "image/png" });
    const dup = putArtifact(baseDir, payload, { mimeType: "image/png" });
    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);
    expect(first.ref.sha256).toBe(dup.ref.sha256);

    // Must refuse eviction when not mirrored or when protected
    expect(evictLocalArtifact(baseDir, first.ref.sha256, { mirroredToRemote: false })).toBe(false);
    expect(
      evictLocalArtifact(baseDir, first.ref.sha256, {
        mirroredToRemote: true,
        protectedHashes: new Set([first.ref.sha256]),
      }),
    ).toBe(false);

    // Mirror to remote (simulated VPS), then evict local copy
    remote.set(first.ref.sha256, payload);
    expect(evictLocalArtifact(baseDir, first.ref.sha256, { mirroredToRemote: true })).toBe(true);
    expect(getArtifact(baseDir, first.ref.sha256)).toBeUndefined();

    // Hydrate fetches from remote, validates SHA-256, and repopulates local CAS
    const hydrated = await hydrateArtifact(baseDir, first.ref, async (sha) => remote.get(sha));
    expect(hydrated?.equals(payload)).toBe(true);
    expect(getArtifact(baseDir, first.ref.sha256)?.equals(payload)).toBe(true);

    // Rejects tampered remote blob
    NodeFS.rmSync(artifactBlobPath(baseDir, first.ref.sha256), { force: true });
    await expect(
      hydrateArtifact(baseDir, first.ref, async () => Buffer.from("tampered")),
    ).rejects.toThrow("integrity mismatch");
  });

  it("externalizes oversized tool items safely across mid-run DB rollback and GCs only unreferenced blobs", async () => {
    const baseDir = makeTemp();
    const dbPath = NodePath.join(baseDir, "userdata", "statev2.sqlite");
    NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    const snapshotPath = `${dbPath}.pre-snapshot`;

    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (path: string) => {
        exec: (sql: string) => void;
        prepare: (sql: string) => {
          run: (...args: Array<unknown>) => void;
          get: (...args: Array<unknown>) => Record<string, unknown> | undefined;
        };
        close: () => void;
      };
    };

    const bigOutput = "out-line-".repeat(900);
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE orchestration_v2_projection_turn_items (type TEXT, payload_json TEXT)");
    const ins = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?)");
    ins.run(
      "command_execution",
      JSON.stringify({ id: "cmd-1", type: "command_execution", title: "build", output: bigOutput }),
    );
    ins.run(
      "assistant_message",
      JSON.stringify({ id: "msg-1", type: "assistant_message", text: bigOutput }),
    );
    db.close();

    // Take pre-externalization snapshot (simulates rollback point)
    NodeFS.copyFileSync(dbPath, snapshotPath);

    const chunk = await externalizeTurnItemsChunk({ baseDir, dbPath, batchSize: 10 });
    expect(chunk.externalized).toBe(1);
    expect(chunk.done).toBe(true);

    const refsAfter = await collectReferencedArtifactHashes(dbPath);
    expect(refsAfter.size).toBe(1);
    const [sha] = [...refsAfter];

    // Assistant message must stay hot and inline
    const checkDb = new sqlite.DatabaseSync(dbPath);
    const msgRow = checkDb
      .prepare("SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE type = 'assistant_message'")
      .get();
    const cmdRow = checkDb
      .prepare("SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE type = 'command_execution'")
      .get();
    checkDb.close();
    expect(String(msgRow?.payload_json)).toContain("out-line-");
    expect(String(cmdRow?.payload_json)).toContain("__t3Artifact");

    // Simulate rollback to pre-externalization snapshot:
    NodeFS.copyFileSync(snapshotPath, dbPath);
    // Protected hash (e.g., active rollback snapshot) MUST survive GC
    const gcProtected = await gcArtifactsAndHostRuntime({
      baseDir,
      dbPath,
      protectedHashes: new Set([sha!]),
      orphanGraceMs: 0,
    });
    expect(gcProtected.removedBlobs).toBe(0);
    expect(getArtifact(baseDir, sha!)).toBeDefined();

    // Once unprotected and past grace window, orphan blob + stale parity + rotated logs clean up
    NodeFS.mkdirSync(NodePath.join(baseDir, "runtime", "parity-old"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(baseDir, "userdata", "logs"), { recursive: true });
    for (let i = 1; i <= 5; i++) {
      NodeFS.writeFileSync(
        NodePath.join(baseDir, "userdata", "logs", `server.trace.ndjson.${i}`),
        "log",
      );
    }
    const gcClean = await gcArtifactsAndHostRuntime({
      baseDir,
      dbPath,
      orphanGraceMs: 0,
      pruneRuntimeStale: true,
      keepRotatedLogs: 2,
      nowMs: Date.now() + 10_000,
    });
    expect(gcClean.removedBlobs).toBe(1);
    expect(gcClean.removedStaleRuntime).toEqual(["parity-old"]);
    expect(gcClean.removedRotatedLogs).toBe(3);
  });
});
