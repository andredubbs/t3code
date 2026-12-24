import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopWorkflowRecovery, DesktopWorkflowResult } from "@t3tools/contracts/ipc";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LifeBuoyIcon, MessageCircleQuestionIcon } from "lucide-react";
import { useRef, useState } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { fillComposer, workflowSeeds } from "./seeds";

type WorkflowPanel = "recover" | "decisions";

const recoverDraftContext: Record<DesktopWorkflowRecovery["reason"], string> = {
  failed: "The latest run failed.",
  interrupted: "The latest run was interrupted.",
  quota: "The latest run stopped or queued for capacity.",
  timeout: "The latest run timed out.",
  asked_to_proceed: "The last reply stopped at a question about proceeding.",
  delivery_pending:
    "The last reply reported that delivery or destination verification was pending.",
};

function WorkflowControl({ panel }: { panel: WorkflowPanel }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<DesktopWorkflowResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const recover = panel === "recover";
  const title = recover ? gt`Recover interrupted work` : gt`Decisions`;

  const requestVersion = useRef(0);

  const changeOpen = (next: boolean) => {
    const version = ++requestVersion.current;
    setOpen(next);
    if (!next) return;
    setResult(null);
    setFailed(false);
    setChanged(false);
    const request = recover
      ? { type: "recover" as const, threadId: null }
      : { type: "decisions" as const };
    window.desktopBridge?.getWorkflowThreads?.(request).then(
      (view) => {
        if (version === requestVersion.current) setResult(view);
      },
      () => {
        if (version === requestVersion.current) setFailed(true);
      },
    );
  };

  const openThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    changeOpen(false);
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };

  const prepareDraft = async (item: DesktopWorkflowRecovery) => {
    if (!result || busy) return;
    setBusy(true);
    const version = requestVersion.current;
    try {
      const current = await window.desktopBridge?.getWorkflowThreads?.({
        type: "recover",
        threadId: item.threadId,
      });
      if (version !== requestVersion.current) return;
      const fresh = current?.recoveries[0];
      if (current?.environmentId !== result.environmentId || fresh?.runId !== item.runId) {
        setResult({
          ...result,
          recoveries: result.recoveries.filter((row) => row.threadId !== item.threadId),
        });
        setChanged(true);
        return;
      }
      const environmentId = EnvironmentId.make(current.environmentId);
      const threadId = ThreadId.make(fresh.threadId);
      const ref = scopeThreadRef(environmentId, threadId);
      const request = `${recoverDraftContext[fresh.reason]}\n\n${workflowSeeds.finish}`;
      const draft = fillComposer(readComposerDraftPrompt(ref) ?? "", request);
      if (draft !== null) useComposerDraftStore.getState().setPrompt(ref, draft);
      openThread(environmentId, threadId);
    } catch {
      if (version === requestVersion.current) setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const labels = {
    failed: gt`Run failed`,
    interrupted: gt`Run interrupted`,
    quota: gt`Waiting for capacity`,
    timeout: gt`Run timed out`,
    asked_to_proceed: gt`Asked whether to proceed`,
    delivery_pending: gt`Delivery or verification pending`,
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover open={open} onOpenChange={changeOpen}>
        <PopoverTrigger
          render={<SidebarMenuButton aria-label={title} data-workflow-button={panel} size="icon" />}
        >
          {recover ? <LifeBuoyIcon aria-hidden /> : <MessageCircleQuestionIcon aria-hidden />}
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" className="w-[min(32rem,calc(100vw-1.5rem))]">
          <PopoverTitle>{title}</PopoverTitle>
          {changed ? (
            <p role="status">
              <T>That thread changed. Reopen this panel to refresh.</T>
            </p>
          ) : null}
          {failed ? (
            <p className="mt-2 text-sm text-muted-foreground" role="alert">
              <T>T3 could not read local thread state. Reopen this panel to retry.</T>
            </p>
          ) : !result ? (
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              <T>Reading local thread state.</T>
            </p>
          ) : recover ? (
            result.recoveries.length ? (
              <ul className="mt-3 max-h-[60vh] space-y-2 overflow-y-auto">
                {result.recoveries.map((item) => (
                  <li
                    key={item.threadId}
                    className="flex items-start justify-between gap-2 rounded-md border p-2"
                  >
                    <div className="min-w-0">
                      <p className="break-words text-sm font-medium">{item.title}</p>
                      <p className="text-xs text-muted-foreground">{labels[item.reason]}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => void prepareDraft(item)}
                    >
                      <T>Fill draft</T>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-muted-foreground">
                <T>No interrupted work found.</T>
              </p>
            )
          ) : result.decisions.length ? (
            <ul className="mt-3 max-h-[60vh] space-y-2 overflow-y-auto">
              {result.decisions.map((item) => (
                <li key={item.id} className="space-y-2 rounded-md border p-2">
                  <p className="break-words text-sm font-medium">{item.question}</p>
                  <blockquote className="border-s ps-2 text-sm text-muted-foreground">
                    {item.quote}
                  </blockquote>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      openThread(
                        EnvironmentId.make(result.environmentId),
                        ThreadId.make(item.threadId),
                      )
                    }
                  >
                    {item.title}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">
              <T>No open decisions with a verified source in local T3.</T>
            </p>
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function SidebarWorkflowControls() {
  if (typeof window === "undefined" || !window.desktopBridge?.getWorkflowThreads) return null;
  return (
    <>
      <WorkflowControl panel="recover" />
      <WorkflowControl panel="decisions" />
    </>
  );
}
