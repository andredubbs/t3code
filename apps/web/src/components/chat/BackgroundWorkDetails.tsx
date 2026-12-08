import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { deriveLiveSubagentActivity } from "@t3tools/client-runtime/state/subagent-activity";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { T, useGT, useMessages } from "gt-react";
import { AlertCircleIcon, CheckIcon, CircleDashedIcon } from "lucide-react";
import { useState } from "react";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { useProject, useQuietThreadShell, useThreadProjection } from "../../state/entities";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";

function RemoteSubagentOpenButton(props: {
  readonly parentRef: ScopedThreadRef;
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
  readonly title: string;
  readonly onOpened: () => void;
}) {
  const opener = useLinkedThreadOpener(props.parentRef, props.remoteChild, props.title);
  const trigger = useSideThreadTrigger();
  if (!opener) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      {...trigger(
        (intent) => {
          props.onOpened();
          opener.open(intent);
        },
        { panel: opener.mode === "linked" },
      )}
    >
      <T>Open subagent</T>
    </Button>
  );
}

function SubagentTaskLiveDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly parentRef: ScopedThreadRef;
  readonly childThreadId: ThreadId;
  readonly subagent: OrchestrationV2Subagent | undefined;
  readonly item:
    | Extract<ThreadStructure["turnItems"][number], { readonly type: "subagent" }>
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const childRef = scopeThreadRef(props.environmentId, props.childThreadId);
  const childProjection = useThreadProjection(childRef)?.projection ?? null;
  const childShell = useQuietThreadShell(childRef);
  const parentShell = useQuietThreadShell(props.parentRef);
  const parentProject = useProject(
    parentShell ? scopeProjectRef(props.environmentId, parentShell.projectId) : null,
  );
  const childProject = useProject(
    childShell ? scopeProjectRef(props.environmentId, childShell.projectId) : null,
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;

  const status = props.subagent?.status ?? props.item?.status ?? "running";
  const progress = props.subagent?.progress ?? props.item?.progress;
  const result = props.subagent?.result ?? props.item?.result ?? null;
  const live = deriveLiveSubagentActivity(
    {
      status,
      progress,
      result,
      startedAt: props.subagent?.startedAt ?? props.item?.startedAt ?? null,
      completedAt: props.subagent?.completedAt ?? props.item?.completedAt ?? null,
      updatedAt: props.subagent?.updatedAt ?? props.item?.updatedAt ?? null,
      childProjection,
      childShell,
    },
    m,
  );

  const selection = props.subagent?.modelSelection ?? childShell?.modelSelection;
  const providerInstanceId =
    selection?.instanceId ?? props.subagent?.providerInstanceId ?? props.item?.providerInstanceId;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const { modelLabel, workspace } = resolveSubagentMetadata(
    {
      model: props.subagent?.model ?? null,
      modelSelection: selection,
      provider,
      parentThread: parentShell ?? undefined,
      childThread: childShell ?? undefined,
      parentProject: parentProject ?? undefined,
      childProject: childProject ?? undefined,
    },
    m,
  );

  const metaParts = [
    ...(modelLabel && modelLabel !== m("Not reported") ? [modelLabel] : []),
    ...workspace.map((entry) => `${entry.label}: ${entry.value}`),
    ...(live.toolCount > 0 ? [gt`${{ count: live.toolCount }} tools`] : []),
    ...live.pullRequests.map((pr) => `#${pr.number}`),
  ];

  return (
    <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 p-2.5 text-xs">
      {metaParts.length > 0 ? (
        <div className="text-2xs text-muted-foreground">{metaParts.join(" · ")}</div>
      ) : null}
      {live.activity ? (
        <div
          className={cn(
            "font-medium",
            live.activityTone === "destructive"
              ? "text-destructive"
              : live.activityTone === "warning"
                ? "text-warning-foreground"
                : "text-foreground/90",
          )}
        >
          {live.activity}
        </div>
      ) : null}
      {live.recentSteps.length > 0 ? (
        <ul className="space-y-1 border-t border-border/50 pt-1.5 text-2xs text-muted-foreground">
          {live.recentSteps.map((step) => (
            <li key={step.id} className="flex items-center gap-1.5 min-w-0">
              {step.failed ? (
                <AlertCircleIcon className="size-3 shrink-0 text-destructive" />
              ) : step.status === "completed" ? (
                <CheckIcon className="size-3 shrink-0 text-success" />
              ) : (
                <CircleDashedIcon className="size-3 shrink-0 text-info" />
              )}
              <span className="min-w-0 truncate">{step.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function BackgroundWorkDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel?: string | undefined;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const kindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };
  const [open, setOpen] = useState(false);
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const subagentsById = new Map((props.subagents ?? []).map((agent) => [agent.id, agent] as const));
  const sections = props.tasks.map((task) => {
    const item = props.turnItems.findLast((candidate) =>
      task.itemId === undefined
        ? (candidate.nativeItemRef?.nativeId || candidate.id) === (task.nativeItemId ?? task.taskId)
        : candidate.id === task.itemId,
    );
    const subagentItem = item?.type === "subagent" ? item : undefined;
    const subagent = subagentItem ? subagentsById.get(subagentItem.subagentId) : undefined;
    const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
    const description = task.description?.trim();
    const describedApart = !!description && description !== command?.trim();
    const title = describedApart
      ? description
      : command
        ? gt({ context: "title of a background shell command" })`Command`
        : kindLabel(task.kind);
    const itemId = task.itemId ?? (item?.type === "command_execution" ? item.id : undefined);
    const outputItemId = itemId && streamsOutput && item?.status === "running" ? itemId : undefined;
    const childThreadId =
      task.kind === "subagent"
        ? (task.childThreadId ?? subagentItem?.childThreadId ?? undefined)
        : undefined;
    const remoteChild =
      task.kind === "subagent" && subagentItem
        ? (subagentItem.remoteChild ?? subagent?.remoteChild)
        : undefined;
    const addsToLine =
      (describedApart && description !== props.lineLabel) ||
      (!!command && command.trim() !== props.lineLabel) ||
      !!childThreadId ||
      !!remoteChild;
    return {
      task,
      item,
      subagentItem,
      subagent,
      command,
      title,
      outputItemId,
      childThreadId,
      remoteChild,
      addsToLine,
    };
  });
  const [only] = sections.length === 1 ? sections : [];
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const probedItemId =
    only && !only.addsToLine && only.outputItemId !== outputSeenFor ? only.outputItemId : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: {
            threadId: only.task.sourceThreadId ?? only.item?.threadId ?? props.threadId,
            itemId: probedItemId,
          },
        })
      : null,
  );
  if (probedItemId && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probedItemId);
  }
  const repeatsLine =
    !!only && !only.addsToLine && (!only.outputItemId || only.outputItemId !== outputSeenFor);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        // Opening a dialog that only repeats the line is noise, unless the line is cut off.
        render={
          <InlineButton
            className={repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
          />
        }
      >
        <T>Details</T>
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Background work</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-5">
            {sections.map(
              ({
                task,
                item,
                subagentItem,
                subagent,
                command,
                title,
                outputItemId,
                childThreadId,
                remoteChild,
              }) => (
                <section key={task.taskId} className="space-y-2 text-sm">
                  <div className="flex items-baseline justify-between gap-3">
                    <h3 className="font-medium">{title}</h3>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {backgroundWorkHoldsCompletion([task])
                        ? gt({ context: "status of background work" })`Waiting`
                        : gt({ context: "status of background work" })`Running`}
                    </span>
                  </div>
                  {command ? (
                    <div className="rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                      <ShellCommandBlock command={command} />
                    </div>
                  ) : null}
                  {task.kind === "subagent" && childThreadId ? (
                    <SubagentTaskLiveDetails
                      environmentId={props.environmentId}
                      parentRef={parentRef}
                      childThreadId={childThreadId}
                      subagent={subagent}
                      item={subagentItem}
                    />
                  ) : null}
                  {outputItemId ? (
                    <div className="font-mono text-xs whitespace-pre-wrap break-words">
                      <CommandOutputPanel
                        environmentId={props.environmentId}
                        threadId={task.sourceThreadId ?? item?.threadId ?? props.threadId}
                        itemId={outputItemId}
                      />
                    </div>
                  ) : null}
                  {childThreadId ? (
                    <Button
                      size="sm"
                      variant="outline"
                      {...trigger((intent) => {
                        setOpen(false);
                        props.onOpenThread(childThreadId, undefined, intent);
                      })}
                    >
                      <T>Open subagent</T>
                    </Button>
                  ) : remoteChild ? (
                    <RemoteSubagentOpenButton
                      parentRef={parentRef}
                      remoteChild={remoteChild}
                      title={title}
                      onOpened={() => setOpen(false)}
                    />
                  ) : null}
                </section>
              ),
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
