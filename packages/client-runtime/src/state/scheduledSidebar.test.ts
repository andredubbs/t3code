import { expect, it } from "vite-plus/test";
import { isQuietScheduledRun } from "./scheduledSidebar.ts";
const base = {
  title: "[Scheduled] Example",
  latestUserAuthoredMessageAt: null,
  pinnedAt: null,
  runtime: { status: "running", lastError: null },
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
};
it("only hides active, explicitly marked runs", () => {
  expect(isQuietScheduledRun(base)).toBe(true);
  for (const change of [
    { title: "ordinary" },
    { latestUserAuthoredMessageAt: "today" },
    { pinnedAt: "today" },
    { hasPendingApprovals: true },
    { hasPendingUserInput: true },
    { hasActionableProposedPlan: true },
    { runtime: null },
    { runtime: { status: "running", lastError: "failure" } },
    { stallState: {} },
    { limitRecovery: {} },
  ]) {
    expect(isQuietScheduledRun({ ...base, ...change })).toBe(false);
  }
  for (const status of ["failed", "waiting", "completed", "cancelled"]) {
    expect(isQuietScheduledRun({ ...base, runtime: { status, lastError: null } })).toBe(false);
  }
});
