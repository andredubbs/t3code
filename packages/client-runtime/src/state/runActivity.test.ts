import { expect, it } from "vite-plus/test";
import { activeRunDetail, quietMinutes } from "./models.ts";

it("keeps work and quiet time distinct", () => {
  expect(quietMinutes(100, 99, 900000)).toBe(0);
  expect(quietMinutes(0, Number.NaN, 300000)).toBe(0);
  expect(quietMinutes(0, 60000, 239999)).toBe(0);
  expect(quietMinutes(0, 60000, 240000)).toBe(3);
  expect(quietMinutes(0, 260000, 260001)).toBe(0);
  // Live minute-quantized updates suppress false quiet alarms even when quiet-shell updatedAt is frozen
  const frozenQuietShellUpdate = 60_000;
  const liveMinuteQuantizedUpdate = Math.floor(295_000 / 60_000) * 60_000;
  expect(quietMinutes(0, frozenQuietShellUpdate, 300_000)).toBe(4);
  expect(quietMinutes(0, Math.max(frozenQuietShellUpdate, liveMinuteQuantizedUpdate), 300_000)).toBe(0);
});
it("uses only declared work and never echoes commands", () => {
  const task = { awaited: true, command: "land --sync" };
  expect(activeRunDetail({ pendingBackgroundTasks: [task] })).toBe("checks");
  expect(activeRunDetail({ pendingBackgroundTasks: [{ ...task, awaited: false }] })).toBeNull();
  expect(
    activeRunDetail({ pendingBackgroundTasks: [{ ...task, needsUserAction: true }] }),
  ).toBeNull();
  expect(activeRunDetail({ pendingBackgroundTasks: [{ ...task, command: "echo land" }] })).toBe(
    "background",
  );
  expect(activeRunDetail({ runtime: { status: "queued" } })).toBe("queued");
  expect(activeRunDetail({ runtime: { status: "running" }, runningSubagentCount: 1 })).toBe(
    "agents",
  );
});
