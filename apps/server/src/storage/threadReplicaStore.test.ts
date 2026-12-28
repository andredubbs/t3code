import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { getArtifact, putArtifact } from "./tieredArtifactStore.ts";
import {
  createAsyncReplicaFlusher,
  enqueueOfflineReply,
  flushThreadBeforeTeardown,
  hydrateThreadFromReplica,
  markOfflineReplyDrained,
  pushThreadEventBatch,
  readQueuedOfflineReplies,
  reconcileReturningHost,
  type ReplicatedEvent,
} from "./threadReplicaStore.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const makeTemp = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

describe("threadReplicaStore", () => {
  it("fences stale returning hosts, preserves offline replies without duplicates, supports room teardown, and hydrates fresh hosts with pinned model", async () => {
    const replicaDir = makeTemp("t3-replica-");
    const freshHostDir = makeTemp("t3-fresh-host-");
    const imageBytes = Buffer.from("fake-png-bytes-".repeat(400));
    const stored = putArtifact(replicaDir, imageBytes, { mimeType: "image/png" });

    const pinnedModel = { instanceId: "codex-icloud", model: "gpt-6.3-astra", effort: "high" };
    const ev1: ReplicatedEvent = {
      eventId: "e-1",
      sequence: 1,
      eventType: "user_message",
      ownerEpoch: 1,
      originHost: "pro",
      schemaVersion: 182,
      occurredAt: "2026-12-25T16:00:00Z",
      payload: { text: "check screenshot" },
      artifactRefs: [stored.ref],
    };

    // Missing artifact check rejects before committing event
    const missingRes = pushThreadEventBatch(replicaDir, {
      threadId: "th-1",
      ownerHost: "pro",
      ownerEpoch: 1,
      modelSelection: pinnedModel,
      events: [
        {
          ...ev1,
          eventId: "e-missing",
          artifactRefs: [{ sha256: "a".repeat(64), bytes: 10, version: 1 }],
        },
      ],
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.reason).toBe("missing-artifact");

    // Pro commits turn 1 (epoch 1, seq 1)
    const r1 = pushThreadEventBatch(replicaDir, {
      threadId: "th-1",
      ownerHost: "pro",
      ownerEpoch: 1,
      modelSelection: pinnedModel,
      events: [ev1],
    });
    expect(r1.ok).toBe(true);

    // Pro drops offline; user queues a reply (+ duplicate retry) on the VPS replica
    const q1 = enqueueOfflineReply(replicaDir, {
      threadId: "th-1",
      idempotencyKey: "reply-k1",
      text: "keep going on Air",
      originClient: "iphone",
    });
    const q2 = enqueueOfflineReply(replicaDir, {
      threadId: "th-1",
      idempotencyKey: "reply-k1",
      text: "keep going on Air",
      originClient: "iphone",
    });
    expect(q1.duplicate).toBe(false);
    expect(q2.duplicate).toBe(true);

    // Failover continues thread on Air (epoch 2, seq 2)
    const r2 = pushThreadEventBatch(replicaDir, {
      threadId: "th-1",
      ownerHost: "air",
      ownerEpoch: 2,
      events: [
        {
          eventId: "e-2",
          sequence: 2,
          eventType: "assistant_message",
          ownerEpoch: 2,
          originHost: "air",
          schemaVersion: 183, // different schema version tolerated!
          occurredAt: "2026-12-25T16:02:00Z",
          payload: { text: "continued on air", extraNewField: true },
        },
      ],
    });
    expect(r2.ok).toBe(true);

    // Stale Pro wakes up hours later and attempts a write under epoch 1 -> FENCED!
    const staleWrite = pushThreadEventBatch(replicaDir, {
      threadId: "th-1",
      ownerHost: "pro",
      ownerEpoch: 1,
      events: [
        {
          eventId: "e-stale",
          sequence: 2,
          eventType: "assistant_message",
          ownerEpoch: 1,
          originHost: "pro",
          schemaVersion: 182,
          occurredAt: "2026-12-25T18:00:00Z",
          payload: { text: "should never overwrite" },
        },
      ],
    });
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) expect(staleWrite.reason).toBe("stale-epoch");

    // Pro reconciles cleanly: pulls forward e-2 and queued reply
    const rec = reconcileReturningHost(replicaDir, {
      threadId: "th-1",
      localEpoch: 1,
      localLastSequence: 1,
    });
    expect(rec.action).toBe("pull-forward");
    expect(rec.deltaEvents.map((e) => e.eventId)).toEqual(["e-2"]);
    expect(rec.pendingReplies.map((p) => p.idempotencyKey)).toEqual(["reply-k1"]);

    markOfflineReplyDrained(replicaDir, "th-1", "reply-k1", 2);
    expect(readQueuedOfflineReplies(replicaDir, "th-1", true)).toHaveLength(0);

    // Disposable VPS room teardown flush barrier
    const roomFlush = flushThreadBeforeTeardown(replicaDir, {
      threadId: "room-9",
      ownerHost: "vps-room-9",
      ownerEpoch: 1,
      modelSelection: pinnedModel,
      blobs: [{ data: imageBytes, mimeType: "image/png" }],
      events: [
        {
          eventId: "r-1",
          sequence: 1,
          eventType: "assistant_message",
          ownerEpoch: 1,
          originHost: "vps-room-9",
          schemaVersion: 182,
          occurredAt: "2026-12-25T16:10:00Z",
          payload: { text: "room final answer" },
          artifactRefs: [stored.ref],
        },
      ],
    });
    expect(roomFlush.ok).toBe(true);
    if (roomFlush.ok) expect(roomFlush.meta.roomState).toBe("torn_down");

    // Fresh empty host hydrates torn-down room + cold image + claims epoch 2 with pinned model intact
    const hydrated = await hydrateThreadFromReplica(replicaDir, freshHostDir, "room-9", {
      claimOwnerHost: "new-mac",
    });
    expect(hydrated).not.toBeNull();
    expect(hydrated?.meta.ownerHost).toBe("new-mac");
    expect(hydrated?.meta.ownerEpoch).toBe(2);
    expect(hydrated?.meta.modelSelection).toEqual(pinnedModel);
    expect(hydrated?.events.map((e) => e.eventId)).toEqual(["r-1"]);
    expect(getArtifact(freshHostDir, stored.ref.sha256)?.equals(imageBytes)).toBe(true);
  });

  it("supports non-blocking post-commit async flushing with a teardown barrier", async () => {
    const flushed: string[] = [];
    const flusher = createAsyncReplicaFlusher(async (batch) => {
      await new Promise((r) => setTimeout(r, 40));
      flushed.push(batch.threadId);
    });
    flusher.enqueue({ threadId: "t-async", ownerHost: "pro", ownerEpoch: 1, events: [] });
    expect(flushed).toEqual([]);
    await flusher.flushBarrier("t-async");
    expect(flushed).toEqual(["t-async"]);
  });
});
