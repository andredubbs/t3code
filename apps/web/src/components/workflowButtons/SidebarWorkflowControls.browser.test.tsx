import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopWorkflowRecovery, DesktopWorkflowView } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarWorkflowControls } from "./SidebarWorkflowControls";

const environmentId = EnvironmentId.make("local-fixture");
const fixture = {
  threadId: ThreadId.make("tool-migration"),
  runId: "run:fixture",
  title: "Tool migration",
  reason: "interrupted",
} satisfies DesktopWorkflowRecovery;

function renderSidebar() {
  return render(
    <SidebarProvider>
      <ul>
        <SidebarWorkflowControls />
      </ul>
    </SidebarProvider>,
  );
}

it("reads at demand, then opens the right thread with an unsent draft that preserves typing", async () => {
  const getWorkflowThreads = vi.fn(async () => ({
    environmentId,
    recoveries: [fixture],
    decisions: [],
  }));
  using _bridge = stubGlobal("desktopBridge", { getWorkflowThreads });
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, fixture.threadId);
  const other = scopeThreadRef(environmentId, ThreadId.make("other"));
  using _drafts = { [Symbol.dispose]: () => useComposerDraftStore.setState(store, true) };
  store.setPrompt(target, "Check the installed output.  ");
  store.setPrompt(other, "Untouched.");
  await using screen = await renderSidebar();

  expect(getWorkflowThreads).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Recover interrupted work" }).click();
  await expect.element(screen.getByText("Tool migration")).toBeVisible();
  await screen.getByRole("button", { name: "Fill draft" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local-fixture/tool-migration"),
  );
  expect(readComposerDraftPrompt(target)).toMatch(
    /^Check the installed output\.  \n\nThe latest run was interrupted\./,
  );
  expect(readComposerDraftPrompt(other)).toBe("Untouched.");
  expect(getWorkflowThreads).toHaveBeenLastCalledWith({
    type: "recover",
    threadId: fixture.threadId,
  });
});

it("drops a stale row before filling and renders owner evidence in Decisions", async () => {
  const getWorkflowThreads = vi.fn(async (view: DesktopWorkflowView) => ({
    environmentId,
    recoveries: view.type === "recover" && view.threadId === null ? [fixture] : [],
    decisions:
      view.type === "decisions"
        ? [
            {
              id: "choose",
              threadId: fixture.threadId,
              title: "Tool migration",
              question: "Which cohort goes first?",
              quote: "I will choose which cohort goes first.",
            },
          ]
        : [],
  }));
  using _bridge = stubGlobal("desktopBridge", { getWorkflowThreads });
  const target = scopeThreadRef(environmentId, fixture.threadId);
  const existing = readComposerDraftPrompt(target);
  await using screen = await renderSidebar();
  await screen.getByRole("button", { name: "Recover interrupted work" }).click();
  await screen.getByRole("button", { name: "Fill draft" }).click();
  await expect
    .element(screen.getByText("That thread changed. Reopen this panel to refresh."))
    .toBeVisible();
  expect(readComposerDraftPrompt(target)).toBe(existing);
  expect(screen.router?.state.location.pathname).toBe("/");
  await screen.getByRole("button", { name: "Recover interrupted work" }).click();
  await screen.getByRole("button", { name: "Decisions" }).click();
  await expect.element(screen.getByText("Which cohort goes first?")).toBeVisible();
  await expect.element(screen.getByText("I will choose which cohort goes first.")).toBeVisible();
});
