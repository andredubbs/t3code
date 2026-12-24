import { previewThreads } from "../threadRowPreviewThreads.ts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("orders the inbox by time waiting, keeping other shelves and the original preference intact", () => {
  const returned = {
    ...active!,
    createdAt: "2025-01-01T00:00:00.000Z",
    latestRun: null,
    unsettledAt: null,
  };
  const waiting = {
    ...settledOther!,
    createdAt: "2026-06-01T01:00:00.000Z",
    latestRun: null,
    unsettledAt: null,
  };
  const list = (inboxOldestFirst: boolean) =>
    partitionThreadList({
      threads: [
        returned,
        waiting,
        working!,
        { ...pinned!, pinnedAt: NOW },
        { ...settledOpen!, settledOverride: "settled" as const },
      ],
      now: NOW,
      workingShelfEnabled: true,
      inboxOldestFirst,
      isWorking: (thread) => thread.id === working!.id,
      inboxReturnAt: (thread) => (thread.id === returned.id ? Date.parse(NOW) : undefined),
    });
  const oldest = list(true);
  const newest = list(false);
  expect(oldest.activeThreads).toEqual([waiting, returned]);
  expect(newest.activeThreads).toEqual([returned, waiting]);
  expect(oldest.pinnedThreads).toEqual(newest.pinnedThreads);
  expect(oldest.workingThreads).toEqual(newest.workingThreads);
  expect(oldest.settledThreads).toEqual(newest.settledThreads);
});
