import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { PanelLayoutControls } from "./PanelLayoutControls";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { useThreadDetailsAttention } from "./threadDetailsAttention";
import type { KnownTerminalSession } from "@t3tools/client-runtime/state/terminal";
import type { ResolveThreadDetailsAttentionInput } from "./threadDetailsAttention";

const queryAtomsSeen: Array<unknown> = [];

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (atom: unknown) => {
    queryAtomsSeen.push(atom);
    return { data: null, error: null } as never;
  },
}));

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const threadRef: ScopedThreadRef = {
  environmentId,
  threadId: ThreadId.make("thread-1"),
};

const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function makeSession(
  label: string,
  status: "starting" | "running" | "exited" | "error",
  exitCode: number | null = null,
): KnownTerminalSession {
  return {
    target: { environmentId, threadId: threadRef.threadId, terminalId: `term-${label}` },
    state: {
      summary: {
        threadId: threadRef.threadId,
        terminalId: `term-${label}`,
        cwd: "/work/repo/.t3/worktrees/wt-1",
        worktreePath: "/work/repo/.t3/worktrees/wt-1",
        status,
        pid: status === "running" ? 1234 : null,
        exitCode,
        exitSignal: null,
        hasRunningSubprocess: status === "running",
        label,
        updatedAt: "2026-12-19T12:00:00.000Z",
      },
      buffer: {
        history: "",
        historySequenceState: 0,
        sequence: 0,
        cols: 80,
        rows: 24,
        sessionGeneration: "gen-1",
        error: null,
      },
    },
  } as unknown as KnownTerminalSession;
}

function makePrLink(checksState: "passing" | "failing" | "pending"): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "andredubbs/t3code",
    number: 88,
    url: "https://github.com/andredubbs/t3code/pull/88",
    source: "created",
    linkedAt: "2026-12-19T12:00:00.000Z",
    snapshot: {
      state: "open",
      title: "Dark cockpit PR",
      headBranch: "feat/dark-cockpit",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-12-19T12:00:00.000Z",
      syncedAt: "2026-12-19T12:00:00.000Z",
      checksState,
      mergeability: "mergeable",
    },
    stack: null,
  };
}

function LiveHeaderHarness({
  sessions,
  pullRequests,
  worktreePath,
  gitStatus,
  isWorking = false,
}: {
  readonly sessions: ReadonlyArray<KnownTerminalSession>;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly worktreePath: string | null;
  readonly gitStatus: ResolveThreadDetailsAttentionInput["gitStatus"];
  readonly isWorking?: boolean;
}) {
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const attention = useThreadDetailsAttention({
    enabled: true,
    environmentId,
    projectId,
    sessions,
    pullRequests,
    fallbackPullRequestLink: null,
    worktreePath,
    gitStatus,
    isWorking,
  });
  const anchor = { current: document.body };
  const handle = PopoverCreateHandle();

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <PanelLayoutControls
          terminalAvailable
          terminalOpen={false}
          terminalShortcutLabel="⌘J"
          threadPanelOpen={inlineOpen}
          threadPanelAttention={attention}
          threadPanelPresentation="inline"
          threadPanelShortcutLabel="⇧⌘B"
          rightPanelAvailable
          rightPanelOpen={false}
          rightPanelShortcutLabel="⌘\\"
          onToggleTerminal={() => {}}
          onToggleThreadPanel={() =>
            useRightPanelStore.getState().toggleThreadPanel(threadRef, "inline")
          }
          onToggleRightPanel={() => {}}
        />
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={anchor}
          handle={handle}
          contentKey="1"
        >
          {() => <div data-testid="mounted-details-body">Mounted details body</div>}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

const cleanGitStatus: NonNullable<ResolveThreadDetailsAttentionInput["gitStatus"]> = {
  isRepo: true,
  hasWorkingTreeChanges: false,
};

it("stays quiet on idle threads and updates live while ThreadDetailsCard stays unmounted", async () => {
  queryAtomsSeen.length = 0;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  await using screen = await render(
    <LiveHeaderHarness
      sessions={[makeSession("Shell", "running")]}
      pullRequests={[]}
      worktreePath="/work/repo/.t3/worktrees/wt-1"
      gitStatus={cleanGitStatus}
    />,
  );

  // Inline details card starts closed & unmounted, button is quiet, and no PR query is mounted.
  await expect.element(page.getByTestId("mounted-details-body")).not.toBeInTheDocument();
  expect(document.querySelector("[data-thread-details-attention]")).toBeNull();
  expect(queryAtomsSeen.every((atom) => atom === null)).toBe(true);
  await expect
    .element(page.getByRole("button", { name: "Toggle thread details panel" }))
    .toBeVisible();

  // While the details card remains unmounted, a dev server crash lights up an error dot.
  await screen.rerender(
    <LiveHeaderHarness
      sessions={[makeSession("Dev server", "exited", 1)]}
      pullRequests={[]}
      worktreePath="/work/repo/.t3/worktrees/wt-1"
      gitStatus={cleanGitStatus}
    />,
  );
  await expect.element(page.getByTestId("mounted-details-body")).not.toBeInTheDocument();
  expect(
    document
      .querySelector("[data-thread-details-attention]")
      ?.getAttribute("data-thread-details-attention"),
  ).toBe("error");
  await expect
    .element(
      page.getByRole("button", {
        name: "Toggle thread details panel (Dev server exited (1))",
      }),
    )
    .toBeVisible();

  // Opening the Thread Details panel clears the dot while the panel is visible.
  await page
    .getByRole("button", {
      name: "Toggle thread details panel (Dev server exited (1))",
    })
    .click();
  await expect.element(page.getByTestId("mounted-details-body")).toBeVisible();
  expect(document.querySelector("[data-thread-details-attention]")).toBeNull();

  // Closing the panel again and receiving a live PR check failure while unmounted lights error dot
  // and subscribes to the open PR detail atom.
  await act(() => useRightPanelStore.getState().toggleThreadPanel(threadRef, "inline"));
  queryAtomsSeen.length = 0;
  await screen.rerender(
    <LiveHeaderHarness
      sessions={[makeSession("Dev server", "running")]}
      pullRequests={[makePrLink("failing")]}
      worktreePath="/work/repo/.t3/worktrees/wt-1"
      gitStatus={cleanGitStatus}
    />,
  );
  await expect.element(page.getByTestId("mounted-details-body")).not.toBeInTheDocument();
  expect(queryAtomsSeen.some((atom) => atom !== null)).toBe(true);
  expect(
    document
      .querySelector("[data-thread-details-attention]")
      ?.getAttribute("data-thread-details-attention"),
  ).toBe("error");

  // Once PR checks pass and only an idle dirty worktree remains, dot shifts to amber warning.
  await screen.rerender(
    <LiveHeaderHarness
      sessions={[makeSession("Dev server", "running")]}
      pullRequests={[makePrLink("passing")]}
      worktreePath="/work/repo/.t3/worktrees/wt-1"
      gitStatus={{
        ...cleanGitStatus,
        hasWorkingTreeChanges: true,
      }}
    />,
  );
  expect(
    document
      .querySelector("[data-thread-details-attention]")
      ?.getAttribute("data-thread-details-attention"),
  ).toBe("warning");

  // Cleaning the worktree returns the button to completely quiet.
  await screen.rerender(
    <LiveHeaderHarness
      sessions={[makeSession("Dev server", "running")]}
      pullRequests={[makePrLink("passing")]}
      worktreePath="/work/repo/.t3/worktrees/wt-1"
      gitStatus={cleanGitStatus}
    />,
  );
  expect(document.querySelector("[data-thread-details-attention]")).toBeNull();
});
