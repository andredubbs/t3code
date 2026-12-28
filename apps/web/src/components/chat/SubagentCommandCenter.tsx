import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  deriveLiveSubagentActivity,
  formatCompactSubagentAge,
  SUBAGENT_QUIET_AFTER_MS,
  SUBAGENT_TOOL_ELAPSED_MIN_MS,
  type SubagentWorkerState,
} from "@t3tools/client-runtime/state/subagent-activity";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
} from "@t3tools/client-runtime/state/subagent-display";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2PendingBackgroundTask, OrchestrationV2RemoteTaskChild, OrchestrationV2Subagent, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  HelpCircleIcon,
  PauseCircleIcon,
  SquareIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { tickTextContent } from "../../lib/tickTextContent";
import {
  useProject,
  useQuietThreadShell,
  useQuietThreadShells,
  useThreadProjection,
} from "../../state/entities";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { Tooltip, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";

const COLLAPSED_ACTIVE_CAP = 5;
const COARSE_TICK_MS = 5_000;

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

export interface CommandCenterWorkerEntry {
  readonly key: string;
  readonly subagentId: NodeId | null;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly driver: ProviderDriverKind | undefined;
  readonly providerInstanceId: ProviderInstanceId;
  readonly childThreadId: ThreadId | null;
  readonly remoteChild: OrchestrationV2RemoteTaskChild | undefined;
  readonly title: string;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly progress: string | null | undefined;
  readonly result: string | null;
  readonly model: string | null;
  readonly modelSelection: OrchestrationV2Subagent["modelSelection"];
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
  readonly order: number;
}

function useCoarseNowMs(active: boolean): number {
  const subscribe = (onChange: () => void) => {
    if (!active) return () => {};
    const timer = setInterval(onChange, COARSE_TICK_MS);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(subscribe, () =>
    active ? Math.floor(Date.now() / COARSE_TICK_MS) * COARSE_TICK_MS : 0,
  );
}

function isoOrNull(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function formatToolElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

function matchSubagentItem(
  task: OrchestrationV2PendingBackgroundTask,
  turnItems: ThreadStructure["turnItems"],
): SubagentTurnItem | undefined {
  const item = turnItems.findLast((candidate) =>
    task.itemId === undefined
      ? (candidate.nativeItemRef?.nativeId || candidate.id) === (task.nativeItemId ?? task.taskId)
      : candidate.id === task.itemId,
  );
  return item?.type === "subagent" ? item : undefined;
}

export function buildCommandCenterWorkers(input: {
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent> | undefined;
}): ReadonlyArray<CommandCenterWorkerEntry> {
  const gtFallback = "Subagent";
  const subagentsById = new Map((input.subagents ?? []).map((agent) => [agent.id, agent] as const));
  const subagentsByChildThreadId = new Map(
    (input.subagents ?? []).flatMap((agent) =>
      agent.childThreadId ? [[agent.childThreadId, agent] as const] : [],
    ),
  );
  const workers: CommandCenterWorkerEntry[] = [];
  const seenSubagentIds = new Set<NodeId>();
  const seenChildThreadIds = new Set<ThreadId>();
  const cohortRunIds = new Set<string>();

  let order = 0;
  for (const task of input.tasks) {
    if (task.kind !== "subagent") continue;
    const item = matchSubagentItem(task, input.turnItems);
    const agent =
      (item ? subagentsById.get(item.subagentId) : undefined) ??
      (task.childThreadId ? subagentsByChildThreadId.get(task.childThreadId) : undefined);
    const subagentId = item?.subagentId ?? agent?.id ?? null;
    const childThreadId = task.childThreadId ?? item?.childThreadId ?? agent?.childThreadId ?? null;
    if (subagentId !== null) seenSubagentIds.add(subagentId);
    if (childThreadId !== null) seenChildThreadIds.add(childThreadId);
    const runId = task.runId ?? item?.runId ?? agent?.runId ?? null;
    if (runId !== null) cohortRunIds.add(runId);

    const rawTitle =
      task.description?.trim() || item?.title?.trim() || agent?.title?.trim() || gtFallback;

    workers.push({
      key: subagentId ?? childThreadId ?? task.taskId,
      subagentId,
      origin: item?.origin ?? agent?.origin ?? "app_owned",
      driver: item?.driver ?? agent?.driver,
      providerInstanceId:
        item?.providerInstanceId ??
        agent?.providerInstanceId ??
        task.providerInstanceId ??
        ("unknown" as ProviderInstanceId),
      childThreadId,
      remoteChild: item?.remoteChild ?? agent?.remoteChild,
      title: formatSubagentDisplayTitle(rawTitle),
      status: agent?.status ?? item?.status ?? "running",
      progress: agent?.progress ?? item?.progress,
      result: agent?.result ?? item?.result ?? null,
      model: agent?.model ?? null,
      modelSelection: agent?.modelSelection,
      startedAt: agent?.startedAt ?? item?.startedAt ?? null,
      completedAt: agent?.completedAt ?? item?.completedAt ?? null,
      updatedAt: agent?.updatedAt ?? item?.updatedAt ?? null,
      order: order++,
    });
  }

  if (workers.length === 0) return [];

  // Keep settled siblings from the same run cohort visible so finished/failed waves do not silently vanish.
  for (const candidate of input.turnItems) {
    if (candidate.type !== "subagent") continue;
    if (seenSubagentIds.has(candidate.subagentId)) continue;
    if (candidate.childThreadId !== null && seenChildThreadIds.has(candidate.childThreadId))
      continue;
    if (candidate.runId === null || !cohortRunIds.has(candidate.runId)) continue;
    const agent = subagentsById.get(candidate.subagentId);
    seenSubagentIds.add(candidate.subagentId);
    if (candidate.childThreadId !== null) seenChildThreadIds.add(candidate.childThreadId);
    workers.push({
      key: candidate.subagentId,
      subagentId: candidate.subagentId,
      origin: candidate.origin,
      driver: candidate.driver,
      providerInstanceId: candidate.providerInstanceId,
      childThreadId: candidate.childThreadId,
      remoteChild: candidate.remoteChild ?? agent?.remoteChild,
      title: formatSubagentDisplayTitle(
        candidate.title?.trim() || agent?.title?.trim() || gtFallback,
      ),
      status: agent?.status ?? candidate.status,
      progress: agent?.progress ?? candidate.progress,
      result: agent?.result ?? candidate.result,
      model: agent?.model ?? null,
      modelSelection: agent?.modelSelection,
      startedAt: agent?.startedAt ?? candidate.startedAt,
      completedAt: agent?.completedAt ?? candidate.completedAt,
      updatedAt: agent?.updatedAt ?? candidate.updatedAt,
      order: order++,
    });
  }

  return workers;
}

function coarseAttentionGroup(
  worker: CommandCenterWorkerEntry,
  shell: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput"> | undefined,
  nowMs: number,
): { readonly group: 0 | 1 | 2; readonly state: SubagentWorkerState } {
  if (worker.status === "failed") return { group: 0, state: "failed" };
  if (worker.status === "cancelled" || worker.status === "interrupted") {
    return { group: 0, state: "stopped" };
  }
  if (worker.status === "completed") return { group: 2, state: "completed" };
  if (worker.status === "idle") return { group: 2, state: "idle" };
  if (shell?.hasPendingApprovals || shell?.hasPendingUserInput) {
    return { group: 0, state: "needs_input" };
  }
  const updatedMs = worker.updatedAt ? DateTime.toEpochMillis(worker.updatedAt) : null;
  if (updatedMs !== null && nowMs > 0 && nowMs - updatedMs >= SUBAGENT_QUIET_AFTER_MS) {
    return { group: 1, state: "quiet" };
  }
  return { group: 1, state: "active" };
}

function WorkerStateGlyph({ state }: { readonly state: SubagentWorkerState }) {
  switch (state) {
    case "needs_input":
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning-foreground"
        >
          <HelpCircleIcon className="size-3" />
        </span>
      );
    case "failed":
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive"
        >
          <AlertCircleIcon className="size-3" />
        </span>
      );
    case "stopped":
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <SquareIcon className="size-2.5 fill-current" />
        </span>
      );
    case "completed":
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-success/15 text-success"
        >
          <CheckIcon className="size-3" />
        </span>
      );
    case "idle":
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <PauseCircleIcon className="size-3" />
        </span>
      );
    case "quiet":
      return (
        <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">
          <span className="size-2 rounded-full bg-muted-foreground/50" />
        </span>
      );
    case "active":
      return (
        <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">
          <span className="size-2 rounded-full bg-info motion-safe:animate-pulse" />
        </span>
      );
  }
}

function PullRequestChip({ pr }: { readonly pr: ThreadPullRequestLink }) {
  const Icon = PullRequestGlyph.pullRequest;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded border border-border/70 bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
      <Icon aria-hidden className="size-3" />#{pr.number}
    </span>
  );
}

function SubagentCommandCenterRow(props: {
  readonly environmentId: EnvironmentId;
  readonly parentRef: ScopedThreadRef;
  readonly worker: CommandCenterWorkerEntry;
  readonly nowMs: number;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}) {
  const { environmentId, parentRef, worker, nowMs } = props;
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();

  const childRef =
    worker.childThreadId !== null ? scopeThreadRef(environmentId, worker.childThreadId) : null;
  const childProjection = useThreadProjection(childRef)?.projection ?? null;
  const childShell = useQuietThreadShell(childRef);
  const parentShell = useQuietThreadShell(parentRef);
  const parentProject = useProject(
    parentShell ? scopeProjectRef(environmentId, parentShell.projectId) : null,
  );
  const childProject = useProject(
    childShell ? scopeProjectRef(environmentId, childShell.projectId) : null,
  );
  const providers =
    useAtomValue(
      serverEnvironment.providersValueAtom(worker.remoteChild?.environmentId ?? environmentId),
    ) ?? EMPTY_SERVER_PROVIDERS;

  const live = deriveLiveSubagentActivity(
    {
      status: worker.status,
      progress: worker.progress,
      result: worker.result,
      startedAt: worker.startedAt,
      completedAt: worker.completedAt,
      updatedAt: worker.updatedAt,
      childProjection,
      childShell,
      nowMs,
    },
    m,
  );

  const remoteOpener = useLinkedThreadOpener(parentRef, worker.remoteChild, worker.title);
  const open =
    worker.childThreadId !== null
      ? (intent: SideThreadOpenIntent) =>
          props.onOpenThread(worker.childThreadId!, undefined, intent)
      : (remoteOpener?.open ?? null);
  const panel = worker.childThreadId !== null || remoteOpener?.mode === "linked";

  const selection = worker.modelSelection ?? childShell?.modelSelection;
  const providerInstanceId = selection?.instanceId ?? worker.providerInstanceId;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const { modelLabel } = resolveSubagentMetadata(
    {
      model: worker.model,
      modelSelection: selection,
      provider,
      parentThread: parentShell ?? undefined,
      childThread: childShell ?? undefined,
      parentProject: parentProject ?? undefined,
      childProject: childProject ?? undefined,
    },
    m,
  );

  const title = formatSubagentDisplayTitle(childShell?.title ?? worker.title);
  const timing = {
    status: worker.status,
    startedAt: isoOrNull(worker.startedAt),
    completedAt: isoOrNull(worker.completedAt),
  };

  const stateBadge =
    live.workerState === "needs_input"
      ? gt`needs input`
      : live.workerState === "failed"
        ? gt`failed`
        : live.workerState === "stopped"
          ? gt`stopped`
          : live.workerState === "quiet"
            ? gt`quiet`
            : null;

  const ageText =
    live.workerState === "quiet" ? formatCompactSubagentAge(live.lastActivityAtMs, nowMs) : null;

  const toolStartedAtMs = live.currentToolStartedAtMs;
  const showToolElapsed = toolStartedAtMs !== null && isActiveSubagentStatus(worker.status);

  const rowContent = (
    <>
      <WorkerStateGlyph state={live.workerState} />
      <EnvironmentSubagentAvatar
        environmentId={environmentId}
        providerInstanceId={providerInstanceId}
        driver={worker.driver}
        remote={worker.remoteChild}
        status={undefined}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-2">
        <span className="flex min-w-0 items-center gap-1.5 sm:max-w-[36%] sm:shrink-0">
          <span className="min-w-0 truncate text-xs font-medium text-foreground">{title}</span>
          {stateBadge ? (
            <span
              className={cn(
                "shrink-0 rounded px-1 py-0.5 text-3xs font-medium leading-none",
                live.workerState === "failed"
                  ? "bg-destructive/15 text-destructive"
                  : live.workerState === "needs_input"
                    ? "bg-warning/15 text-warning-foreground"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {stateBadge}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs",
            live.activityTone === "destructive"
              ? "text-destructive"
              : live.activityTone === "warning"
                ? "text-warning-foreground"
                : live.activityTone === "active"
                  ? "text-foreground/85"
                  : "text-muted-foreground",
          )}
        >
          {live.activity ?? gt`Running`}
          {showToolElapsed && toolStartedAtMs !== null ? (
            <span
              ref={tickTextContent((tickMs) => {
                const elapsed = tickMs - toolStartedAtMs;
                return elapsed > SUBAGENT_TOOL_ELAPSED_MIN_MS
                  ? ` · ${formatToolElapsed(elapsed)}`
                  : "";
              }, true)}
              className="text-warning-foreground tabular-nums"
            />
          ) : null}
        </span>
      </span>
      {live.pullRequests.slice(0, 2).map((pr) => (
        <PullRequestChip key={`${pr.repository}:${pr.number}`} pr={pr} />
      ))}
      {modelLabel && modelLabel !== m("Not reported") ? (
        <span className="hidden shrink-0 text-3xs text-muted-foreground/80 sm:inline">
          {modelLabel}
        </span>
      ) : null}
      {live.toolCount > 0 ? (
        <span className="hidden shrink-0 text-3xs text-muted-foreground/75 tabular-nums md:inline">
          {gt`${{ count: live.toolCount }}t`}
        </span>
      ) : null}
      {ageText ? (
        <span className="shrink-0 text-3xs text-muted-foreground/75 tabular-nums">{ageText}</span>
      ) : null}
      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
        <AgentElapsed agent={timing} compact />
      </span>
      {open !== null ? (
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover/worker:text-foreground"
        />
      ) : null}
    </>
  );

  const rowClassName =
    "group/worker flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left";

  return (
    <Tooltip>
      <TooltipTrigger
        delay={250}
        render={
          open === null ? (
            <div data-subagent-command-center-row={worker.key} className={rowClassName}>
              {rowContent}
            </div>
          ) : (
            <button
              type="button"
              data-subagent-command-center-row={worker.key}
              aria-label={gt`Open ${{ title }}`}
              {...trigger(open, { panel })}
              className={cn(
                rowClassName,
                "cursor-pointer transition-colors hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              )}
            >
              {rowContent}
            </button>
          )
        }
      />
      <ThreadHoverCardPopup side="top">
        <SubagentTooltipContent
          title={title}
          model={worker.model}
          providerInstanceId={providerInstanceId}
          origin={worker.origin}
          modelSelection={selection}
          provider={provider}
          providers={providers}
          driver={worker.remoteChild === undefined ? worker.driver : undefined}
          elapsed={
            <AgentElapsed
              agent={{
                status: worker.status,
                startedAt: isoOrNull(worker.startedAt),
                completedAt: isoOrNull(worker.completedAt),
              }}
            />
          }
          status={worker.status}
          result={worker.result}
          progress={live.activity}
          parentThread={parentShell ?? undefined}
          childThread={childShell ?? undefined}
          parentProject={parentProject ?? undefined}
          childProject={childProject ?? undefined}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}

export function SubagentCommandCenter(props: {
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
}) {
  const gt = useGT();
  const workers = buildCommandCenterWorkers({
    tasks: props.tasks,
    turnItems: props.turnItems,
    subagents: props.subagents,
  });
  const shells = useQuietThreadShells();
  const [expandedAll, setExpandedAll] = useState(false);

  const hasActiveWorker = workers.some((worker) => isOrchestrationV2WorkActive(worker.status));
  const nowMs = useCoarseNowMs(hasActiveWorker);

  if (workers.length === 0) return null;

  const shellById = new Map(
    shells
      .filter((shell) => shell.environmentId === props.environmentId)
      .map((shell) => [shell.id, shell] as const),
  );
  const classified = workers
    .map((worker) => {
      const shell = worker.childThreadId ? shellById.get(worker.childThreadId) : undefined;
      const { group, state } = coarseAttentionGroup(worker, shell, nowMs);
      return { worker, group, state };
    })
    .sort((left, right) => left.group - right.group || left.worker.order - right.worker.order);

  const attentionRows = classified.filter((entry) => entry.group === 0);
  const activeRows = classified.filter((entry) => entry.group === 1);
  const finishedRows = classified.filter((entry) => entry.group === 2);

  const visibleRows = expandedAll
    ? classified
    : [...attentionRows, ...activeRows.slice(0, COLLAPSED_ACTIVE_CAP)];
  const hiddenActiveCount = expandedAll ? 0 : Math.max(0, activeRows.length - COLLAPSED_ACTIVE_CAP);
  const hiddenFinishedCount = expandedAll ? 0 : finishedRows.length;
  const hiddenTotal = hiddenActiveCount + hiddenFinishedCount;
  const collapsible =
    hiddenTotal > 0 ||
    (expandedAll && (activeRows.length > COLLAPSED_ACTIVE_CAP || finishedRows.length > 0));

  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const needsInputCount = attentionRows.filter((entry) => entry.state === "needs_input").length;
  const failedCount = attentionRows.filter((entry) => entry.state === "failed").length;

  return (
    <TooltipProvider>
      <div
        data-subagent-command-center="true"
        className="rounded-lg border border-border/70 bg-card/55 p-1 shadow-xs"
      >
        {needsInputCount > 0 || failedCount > 0 || finishedRows.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 px-2 pt-1 pb-0.5 text-3xs text-muted-foreground">
            {needsInputCount > 0 ? (
              <span className="font-medium text-warning-foreground">
                <T>
                  <Var>{needsInputCount}</Var> needs input
                </T>
              </span>
            ) : null}
            {failedCount > 0 ? (
              <span className="font-medium text-destructive">
                <T>
                  <Var>{failedCount}</Var> failed
                </T>
              </span>
            ) : null}
            {activeRows.length > 0 ? (
              <span>
                <T>
                  <Var>{activeRows.length}</Var> running
                </T>
              </span>
            ) : null}
            {finishedRows.length > 0 ? (
              <span>
                <T>
                  <Var>{finishedRows.length}</Var> finished
                </T>
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="divide-y divide-border/40">
          {visibleRows.map(({ worker }) => (
            <SubagentCommandCenterRow
              key={worker.key}
              environmentId={props.environmentId}
              parentRef={parentRef}
              worker={worker}
              nowMs={nowMs}
              onOpenThread={props.onOpenThread}
            />
          ))}
        </div>
        {collapsible ? (
          <button
            type="button"
            onClick={() => setExpandedAll((current) => !current)}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-3xs text-muted-foreground transition-colors hover:bg-accent/25 hover:text-foreground"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 shrink-0 transition-transform", expandedAll && "rotate-180")}
            />
            {expandedAll ? (
              <T>Show fewer subagents</T>
            ) : (
              <span>
                {gt`Show ${{ count: hiddenTotal }} more`}
                {hiddenFinishedCount > 0 && hiddenActiveCount === 0
                  ? ` (${gt`${{ count: hiddenFinishedCount }} finished`})`
                  : null}
              </span>
            )}
          </button>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
