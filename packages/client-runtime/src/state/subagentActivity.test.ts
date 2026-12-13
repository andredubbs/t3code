import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveLiveSubagentActivity,
  formatCompactSubagentAge,
  SUBAGENT_QUIET_AFTER_MS,
} from "./subagentActivity.ts";

const t0 = DateTime.makeUnsafe("2026-12-03T22:00:00Z");
const t0Ms = DateTime.toEpochMillis(t0);
const t1 = DateTime.makeUnsafe("2026-12-03T22:00:12Z");
const t1Ms = DateTime.toEpochMillis(t1);

const baseItemFields = {
  threadId: ThreadId.make("child-1"),
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("node-1"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
};

describe("deriveLiveSubagentActivity", () => {
  it("surfaces active command execution and tool count from a child projection", () => {
    const activity = deriveLiveSubagentActivity({
      status: "running",
      startedAt: t0,
      updatedAt: t0,
      nowMs: t1Ms + 8_000,
      childProjection: {
        messages: [],
        runtimeRequests: [],
        turnItems: [
          {
            ...baseItemFields,
            id: TurnItemId.make("cmd-done"),
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: t0,
            completedAt: t0,
            updatedAt: t0,
            type: "command_execution",
            input: "git status -sb",
          },
          {
            ...baseItemFields,
            id: TurnItemId.make("cmd-live"),
            ordinal: 2,
            status: "running",
            title: null,
            startedAt: t1,
            completedAt: null,
            updatedAt: t1,
            type: "command_execution",
            input: "pnpm --filter @t3tools/web test",
          },
        ],
      },
    });

    expect(activity.workerState).toBe("active");
    expect(activity.attentionGroup).toBe(1);
    expect(activity.activityTone).toBe("active");
    expect(activity.activity).toContain("pnpm --filter @t3tools/web test");
    expect(activity.currentToolStartedAtMs).toBe(t1Ms);
    expect(activity.toolCount).toBe(2);
    expect(activity.recentSteps.map((step) => step.id)).toEqual(["cmd-live", "cmd-done"]);
  });

  it("prioritizes pending approval or user input above running work", () => {
    const activity = deriveLiveSubagentActivity({
      status: "running",
      startedAt: t0,
      updatedAt: t0,
      nowMs: t1Ms,
      childProjection: {
        messages: [],
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("req-1"),
            nodeId: NodeId.make("node-1"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: t1,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            ...baseItemFields,
            id: TurnItemId.make("ask-1"),
            ordinal: 1,
            status: "running",
            title: null,
            startedAt: t1,
            completedAt: null,
            updatedAt: t1,
            type: "user_input_request",
            requestId: RuntimeRequestId.make("req-1"),
            questions: [
              {
                id: "q1",
                header: "Target",
                question: "Which environment should I deploy?",
                options: [{ label: "Staging", description: "Staging env" }],
              },
            ],
          },
        ],
      },
      childShell: {
        hasPendingApprovals: false,
        hasPendingUserInput: true,
        pullRequests: [],
      },
    });

    expect(activity.workerState).toBe("needs_input");
    expect(activity.attentionGroup).toBe(0);
    expect(activity.activityTone).toBe("warning");
    expect(activity.activity).toContain("Which environment should I deploy?");
  });

  it("marks an idle active worker with no in-flight tool as quiet after 60s", () => {
    const activity = deriveLiveSubagentActivity({
      status: "running",
      startedAt: t0,
      updatedAt: t0,
      nowMs: t0Ms + SUBAGENT_QUIET_AFTER_MS + 1_000,
      childProjection: {
        messages: [
          {
            id: MessageId.make("msg-1"),
            threadId: ThreadId.make("child-1"),
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            role: "assistant",
            text: "Checking repository state",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: t0,
            updatedAt: t0,
          },
        ],
        runtimeRequests: [],
        turnItems: [],
      },
    });

    expect(activity.workerState).toBe("quiet");
    expect(activity.activity).toBe("Checking repository state");
    expect(activity.activityTone).toBe("muted");
  });

  it("surfaces real error details on failed subagents and PR links from child shell", () => {
    const activity = deriveLiveSubagentActivity({
      status: "failed",
      startedAt: t0,
      completedAt: t1,
      updatedAt: t1,
      nowMs: t1Ms,
      childProjection: {
        messages: [],
        runtimeRequests: [],
        turnItems: [
          {
            ...baseItemFields,
            id: TurnItemId.make("err-1"),
            ordinal: 1,
            status: "failed",
            title: null,
            startedAt: t1,
            completedAt: t1,
            updatedAt: t1,
            type: "error",
            failure: {
              class: "provider_error",
              message: "Postgres connection refused on port 5432",
              code: null,
              retryable: null,
            },
          },
        ],
      },
      childShell: {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pullRequests: [
          {
            source: "agent",
            host: "github.com",
            repository: "andredubbs/perks",
            number: 50,
            url: "https://github.com/andredubbs/perks/pull/50",
            linkedAt: "2026-12-03T22:00:00.000Z" as never,
            snapshot: null,
            stack: null,
          },
        ],
      },
    });

    expect(activity.workerState).toBe("failed");
    expect(activity.attentionGroup).toBe(0);
    expect(activity.activityTone).toBe("destructive");
    expect(activity.activity).toBe("Postgres connection refused on port 5432");
    expect(activity.pullRequests).toHaveLength(1);
    expect(activity.pullRequests[0]?.number).toBe(50);
  });

  it("keeps pool refusals neutral without hiding fast failures", () => {
    for (const reason of ["quota exhausted", "concurrency_saturated"]) {
      const activity = deriveLiveSubagentActivity({
        status: "failed",
        result: "No eligible capacity for this turn — seat: " + reason + ".",
      });
      expect(activity.workerState).toBe("rejected");
      expect(activity.activityTone).toBe("muted");
    }
    expect(
      deriveLiveSubagentActivity({ status: "failed", result: "Provider exited" }).workerState,
    ).toBe("failed");
  });

  it("falls back to provider_native progress or waiting for first progress", () => {
    const native = deriveLiveSubagentActivity({
      status: "running",
      progress: "Inspecting schema migrations",
      startedAt: t0,
      updatedAt: t0,
      nowMs: t1Ms,
    });
    expect(native.workerState).toBe("active");
    expect(native.activity).toBe("Inspecting schema migrations");

    const fresh = deriveLiveSubagentActivity({
      status: "pending",
      startedAt: t0,
      updatedAt: t0,
      nowMs: t1Ms,
    });
    expect(fresh.workerState).toBe("active");
    expect(fresh.activity).toBe("Waiting for first progress");
  });

  it("formats compact ages in 5s steps under a minute", () => {
    expect(formatCompactSubagentAge(t0Ms, t0Ms + 3_000)).toBe("now");
    expect(formatCompactSubagentAge(t0Ms, t0Ms + 14_000)).toBe("10s");
    expect(formatCompactSubagentAge(t0Ms, t0Ms + 125_000)).toBe("2m");
    expect(formatCompactSubagentAge(t0Ms, t0Ms + 7_200_000)).toBe("2h");
  });
});

void CommandId;
void EnvironmentId;
void ProjectId;
void ProviderDriverKind;
void ProviderInstanceId;
