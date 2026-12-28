import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  acknowledgeDetachedTask,
  readOrAdvanceServerEpoch,
  reconcileDetachedTasks,
  readRecentDetachedTaskSummary,
  spawnDetachedTask,
} from "./detachedTaskShim.ts";
import { resolveStableRelayPort, DEFAULT_MCP_RELAY_PORT } from "../providerKeeperRelay.ts";

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-detached-shim-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detachedTaskShim", () => {
  it("keeps the journal outside the DB snapshot and reconciles live and missed completions", async () => {
    const baseDir = makeTempDir();
    const epoch1 = readOrAdvanceServerEpoch(baseDir);
    expect(epoch1).toBe(1);

    const longTask = spawnDetachedTask({
      baseDir,
      taskId: "long-task",
      threadId: "thread-1",
      runId: "run-1",
      command: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 2000)"],
      serverEpoch: epoch1,
    });
    const shortTask = spawnDetachedTask({
      baseDir,
      taskId: "short-task",
      threadId: "thread-1",
      runId: "run-1",
      command: process.execPath,
      args: ["-e", "console.log(\"short-ok\"); process.exit(0)"],
      serverEpoch: epoch1,
    });

    // Wait for shortTask to exit while longTask stays alive across a simulated restart.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const check = reconcileDetachedTasks(baseDir, epoch1);
      if (check.missedCompletions.some((c) => c.taskId === "short-task")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const epoch2 = readOrAdvanceServerEpoch(baseDir);
    expect(epoch2).toBe(2);

    const rec = reconcileDetachedTasks(baseDir, epoch2);
    expect(rec.live.map((t) => t.taskId)).toContain(longTask.taskId);
    expect(rec.missedCompletions.map((t) => t.taskId)).toContain(shortTask.taskId);
    expect(NodeFS.readFileSync(shortTask.outputPath, "utf8")).toContain("short-ok");

    acknowledgeDetachedTask(baseDir, shortTask.taskId, epoch2, "completed");
    const afterAck = reconcileDetachedTasks(baseDir, epoch2);
    expect(afterAck.missedCompletions.map((t) => t.taskId)).not.toContain(shortTask.taskId);

    const summary = readRecentDetachedTaskSummary(baseDir, "thread-1");
    expect(summary).toContain("short-task: exited code=0");
    expect(summary).toContain("long-task:");

    // Clean up long task shim if still alive.
    try {
      process.kill(longTask.shimPid, "SIGTERM");
    } catch {}
  });

  it("derives stable loopback relay ports per host and distinct ports for isolated homes", () => {
    expect(
      resolveStableRelayPort("/Users/andrew/.t3/runtime/provider-keeper/1.sock", {}),
    ).toBe(DEFAULT_MCP_RELAY_PORT);
    const isoA = resolveStableRelayPort("/tmp/t3-iso-a/runtime/provider-keeper/1.sock", {});
    const isoB = resolveStableRelayPort("/tmp/t3-iso-b/runtime/provider-keeper/1.sock", {});
    expect(isoA).toBeGreaterThanOrEqual(47000);
    expect(isoA).toBeLessThan(48000);
    expect(isoA).toBe(resolveStableRelayPort("/tmp/t3-iso-a/runtime/provider-keeper/1.sock", {}));
    expect(isoA).not.toBe(isoB);
    expect(
      resolveStableRelayPort("/tmp/t3-iso-a/runtime/provider-keeper/1.sock", {
        T3_MCP_RELAY_PORT: "45678",
      }),
    ).toBe(45678);
  });
});
