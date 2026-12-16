import { expect, it } from "vite-plus/test";
import { activeRunDetail, quietMinutes } from "./models.ts";

it("keeps work and quiet time distinct", () => {
  expect(quietMinutes(100, 99, 900000)).toBe(0);
  expect(quietMinutes(0, Number.NaN, 300000)).toBe(0);
  expect(quietMinutes(0, 60000, 239999)).toBe(0);
  expect(quietMinutes(0, 60000, 240000)).toBe(3);
  expect(quietMinutes(0, 260000, 260001)).toBe(0);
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
