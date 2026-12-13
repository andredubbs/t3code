import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = {
  shells: new Map<string, Record<string, unknown>>(),
  projections: new Map<string, Record<string, unknown>>(),
};

vi.mock(import("../../state/entities"), () => ({
  useProject: () => null,
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (state.shells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useQuietThreadShells: (() => [...state.shells.values()]) as never,
  useThreadProjection: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref
      ? { projection: state.projections.get(`${ref.environmentId}/${ref.threadId}`) ?? null }
      : null) as never,
}));

vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => false,
  CommandOutputPanel: () => null,
}));

import { render } from "../../../test/render";
import { backgroundWorkNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

const ENV_ID = EnvironmentId.make("env-1");
const PARENT_ID = ThreadId.make("parent-1");
const RUN_ID = RunId.make("run-1");

function makeSubagentItem(input: {
  readonly id: string;
  readonly subagentId: string;
  readonly childThreadId: string;
  readonly title: string;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly ordinal: number;
  readonly startedAt: string;
  readonly completedAt?: string | null;
  readonly result?: string | null;
}): Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }> {
  const startedAt = DateTime.makeUnsafe(input.startedAt);
  const completedAt = input.completedAt ? DateTime.makeUnsafe(input.completedAt) : null;
  return {
    id: TurnItemId.make(input.id),
    threadId: PARENT_ID,
    runId: RUN_ID,
    nodeId: NodeId.make(input.subagentId),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    title: input.title,
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt,
    type: "subagent",
    subagentId: NodeId.make(input.subagentId),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex-gmail"),
    childThreadId: ThreadId.make(input.childThreadId),
    prompt: input.title,
    result: input.result ?? null,
  };
}

function makeSubagentRecord(input: {
  readonly id: string;
  readonly childThreadId: string;
  readonly title: string;
  readonly status: OrchestrationV2Subagent["status"];
  readonly model: string;
  readonly startedAt: string;
  readonly completedAt?: string | null;
  readonly result?: string | null;
}): OrchestrationV2Subagent {
  const startedAt = DateTime.makeUnsafe(input.startedAt);
  const completedAt = input.completedAt ? DateTime.makeUnsafe(input.completedAt) : null;
  return {
    id: NodeId.make(input.id),
    threadId: PARENT_ID,
    runId: RUN_ID,
    parentNodeId: NodeId.make("root-1"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex-gmail"),
    providerThreadId: null,
    childThreadId: ThreadId.make(input.childThreadId),
    nativeTaskRef: null,
    prompt: input.title,
    title: input.title,
    model: input.model,
    status: input.status,
    result: input.result ?? null,
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt,
  };
}

function resetMockState() {
  state.shells.clear();
  state.projections.clear();
  return {
    [Symbol.dispose]() {
      state.shells.clear();
      state.projections.clear();
    },
  };
}

describe("SubagentCommandCenter", () => {
  it("renders live child work, orders running work first, collapses finished waves, and opens on click", async () => {
    using _reset = resetMockState();
    const nowIso = "2026-12-03T22:00:33.000Z";
    const olderIso = "2026-12-03T22:00:00.000Z";
    const tNow = DateTime.makeUnsafe(nowIso);

    state.shells.set(`${ENV_ID}/child-a`, {
      environmentId: ENV_ID,
      id: ThreadId.make("child-a"),
      title: "Wave A: Hygiene",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pullRequests: [],
    });
    state.projections.set(`${ENV_ID}/child-a`, {
      thread: { pullRequests: [] },
      messages: [],
      runtimeRequests: [],
      turnItems: [
        {
          id: TurnItemId.make("a-cmd"),
          threadId: ThreadId.make("child-a"),
          runId: RunId.make("r-a"),
          nodeId: NodeId.make("n-a"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: tNow,
          completedAt: null,
          updatedAt: tNow,
          type: "command_execution",
          input: "python3 audit_env.py",
        },
      ],
    });

    state.shells.set(`${ENV_ID}/child-b`, {
      environmentId: ENV_ID,
      id: ThreadId.make("child-b"),
      title: "Wave B: Editorial Gates",
      hasPendingApprovals: false,
      hasPendingUserInput: true,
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
    });
    state.projections.set(`${ENV_ID}/child-b`, {
      thread: { pullRequests: [] },
      messages: [],
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req-b"),
          nodeId: NodeId.make("n-b"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: tNow,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: TurnItemId.make("b-ask"),
          threadId: ThreadId.make("child-b"),
          runId: RunId.make("r-b"),
          nodeId: NodeId.make("n-b"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: tNow,
          completedAt: null,
          updatedAt: tNow,
          type: "user_input_request",
          requestId: RuntimeRequestId.make("req-b"),
          questions: [
            {
              id: "q1",
              header: "Merge",
              question: "Merge perks PR #50 now?",
              options: [{ label: "Yes", description: "Merge" }],
            },
          ],
        },
      ],
    });

    state.shells.set(`${ENV_ID}/child-d`, {
      environmentId: ENV_ID,
      id: ThreadId.make("child-d"),
      title: "Wave D: Repo Sweep",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pullRequests: [],
    });

    const onOpenThread = vi.fn();

    await using screen = await render(
      <ThreadNow
        attention={null}
        goal={null}
        work={backgroundWorkNowItem({
          environmentId: ENV_ID,
          threadId: PARENT_ID,
          tasks: [
            {
              taskId: "task-a",
              itemId: TurnItemId.make("item-a"),
              runId: RUN_ID,
              kind: "subagent",
              description: "Wave A: Hygiene",
              childThreadId: ThreadId.make("child-a"),
            },
            {
              taskId: "task-b",
              itemId: TurnItemId.make("item-b"),
              runId: RUN_ID,
              kind: "subagent",
              description: "Wave B: Editorial Gates",
              childThreadId: ThreadId.make("child-b"),
            },
          ],
          turnItems: [
            makeSubagentItem({
              id: "item-refusal",
              subagentId: "sub-refusal",
              childThreadId: "child-refusal",
              title: "Earlier launch",
              status: "failed",
              ordinal: 0,
              startedAt: olderIso,
              completedAt: olderIso,
              result: "No eligible capacity for this turn — codex: quota exhausted.",
            }),
            makeSubagentItem({
              id: "item-crash",
              subagentId: "sub-crash",
              childThreadId: "child-crash",
              title: "Provider crash",
              status: "failed",
              ordinal: 4,
              startedAt: olderIso,
              completedAt: nowIso,
              result: "Provider exited unexpectedly",
            }),
            makeSubagentItem({
              id: "item-a",
              subagentId: "sub-a",
              childThreadId: "child-a",
              title: "Wave A: Hygiene",
              status: "running",
              ordinal: 1,
              startedAt: olderIso,
            }),
            makeSubagentItem({
              id: "item-b",
              subagentId: "sub-b",
              childThreadId: "child-b",
              title: "Wave B: Editorial Gates",
              status: "running",
              ordinal: 2,
              startedAt: olderIso,
            }),
            makeSubagentItem({
              id: "item-d",
              subagentId: "sub-d",
              childThreadId: "child-d",
              title: "Wave D: Repo Sweep",
              status: "completed",
              ordinal: 3,
              startedAt: olderIso,
              completedAt: nowIso,
              result: "315/315 repos audited",
            }),
          ],
          subagents: [
            makeSubagentRecord({
              id: "sub-a",
              childThreadId: "child-a",
              title: "Wave A: Hygiene",
              status: "running",
              model: "gpt-6.1-terra",
              startedAt: olderIso,
            }),
            makeSubagentRecord({
              id: "sub-b",
              childThreadId: "child-b",
              title: "Wave B: Editorial Gates",
              status: "running",
              model: "gpt-6.1-terra",
              startedAt: olderIso,
            }),
            makeSubagentRecord({
              id: "sub-d",
              childThreadId: "child-d",
              title: "Wave D: Repo Sweep",
              status: "completed",
              model: "gemini-4-hydrogen",
              startedAt: olderIso,
              completedAt: nowIso,
              result: "315/315 repos audited",
            }),
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread,
        })}
      />,
    );

    const commandCenter = document.querySelector("[data-subagent-command-center='true']");
    expect(commandCenter).not.toBeNull();

    const rows = [...document.querySelectorAll("[data-subagent-command-center-row]")];
    expect(rows.map((row) => row.getAttribute("data-subagent-command-center-row"))).toEqual([
      "sub-a",
      "sub-b",
      "sub-crash",
    ]);

    await expect.element(page.getByText(/Merge perks PR #50 now\?/)).toBeVisible();
    await expect.element(page.getByText(/python3 audit_env\.py/)).toBeVisible();
    await expect.element(page.getByText("#50")).toBeVisible();

    // Finished cohort sibling Wave D collapses by default and expands on click.
    await expect.element(page.getByText("Wave D: Repo Sweep")).not.toBeInTheDocument();
    expect(commandCenter?.textContent).toContain("1 failed");
    await screen.getByRole("button", { name: /Show 2 more/ }).click();
    expect(
      commandCenter
        ?.querySelectorAll("[data-subagent-command-center-row]")[4]
        ?.getAttribute("data-subagent-command-center-row"),
    ).toBe("sub-refusal");
    await expect.element(page.getByText("Not started")).toBeVisible();
    await expect.element(page.getByText("Wave D: Repo Sweep")).toBeVisible();
    await expect.element(page.getByText("315/315 repos audited")).toBeVisible();

    // Clicking a row opens that subagent thread.
    await screen.getByRole("button", { name: "Open Wave A: Hygiene" }).click();
    expect(onOpenThread).toHaveBeenCalledWith(ThreadId.make("child-a"), undefined, "primary");

    // Clicking Details shows live activity inside the Background work dialog too.
    await screen.getByRole("button", { name: "Details", exact: true }).click();
    await expect
      .element(
        page
          .getByRole("dialog")
          .getByText(/python3 audit_env\.py/)
          .first(),
      )
      .toBeVisible();
  });
});
