import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  lookupQueuedRunIdempotency,
  recordQueuedRunIdempotency,
} from "./queuedRunIdempotency.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("queuedRunIdempotency", () => {
  it("deduplicates queued run keys across server epochs", () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-idem-"));
    tempDirs.push(baseDir);

    const first = recordQueuedRunIdempotency(baseDir, {
      key: "msg-req-42",
      runId: "run-1",
      threadId: "thread-a",
      serverEpoch: 1,
    });
    expect(first.duplicate).toBe(false);

    const dup = recordQueuedRunIdempotency(baseDir, {
      key: "msg-req-42",
      runId: "run-2",
      threadId: "thread-a",
      serverEpoch: 2,
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.entry.runId).toBe("run-1");
    expect(lookupQueuedRunIdempotency(baseDir, "msg-req-42", "thread-a")?.runId).toBe("run-1");
    expect(lookupQueuedRunIdempotency(baseDir, "msg-req-42", "thread-b")).toBeUndefined();
  });
});
