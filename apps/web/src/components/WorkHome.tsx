import { useAtomValue } from "@effect/atom-react";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  scopeProjectRef,
  scopedProjectKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ArrowRightIcon, MonitorUpIcon, PlusIcon, RotateCcwIcon, SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { PlacementDecision } from "@t3tools/contracts/environmentHttp";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { isElectron } from "../env";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadActions } from "../hooks/useThreadActions";
import {
  useAllEnvironmentShellsBootstrapped,
  useDelegatedUnderParent,
  useProjects,
  useVisibleThreadShells,
} from "../state/entities";
import { useEnvironments, useEnvironmentProvidersIgnoringCheckedAt } from "../state/environments";
import { useConnectLinkedEnvironment } from "../state/linkedThreadView";
import { useLinkedEnvironments } from "../state/peerLinks";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import {
  fallbackCandidateRejectionReason,
  providerRouteLabel,
  resolveDeepSeekRoute,
} from "@t3tools/shared/usageLimits";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { canMoveThreadsAtom } from "../state/threadHandoff";
import { WorkThreadMoveDialog } from "./WorkThreadMoveDialog";
import { NoProjectsHero } from "./NoProjectsHero";
import { WorkspacePageHeader } from "./WorkspacePageHeader";
import { Button } from "./ui/button";
import { SidebarInset } from "./ui/sidebar";

const PAGE_SIZE = 30;
const AUTO_HOST = "auto";
const preferenceSchema = Schema.Literals(["default", "deepseek", "opus-low"]);

function threadKey(thread: EnvironmentThreadShell) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function WorkHome() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const linked = useLinkedEnvironments(primaryId);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const projects = useProjects();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const threads = useVisibleThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const now = useNowMinute();
  const openDraft = useNewThreadHandler();
  const { unsettleThread } = useThreadActions();

  const [moving, setMoving] = useState<ScopedThreadRef | null>(null);
  const [view, setView] = useState<"active" | "settled">("active");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [projectKey, setProjectKey] = useLocalStorage("t3code:work-project:v1", "", Schema.String);
  const [hostChoice, setHostChoice] = useLocalStorage(
    "t3code:work-host:v1",
    AUTO_HOST,
    Schema.String,
  );
  const [preference, setPreference] = useLocalStorage(
    "t3code:work-model:v1",
    "default",
    preferenceSchema,
  );
  const [launching, setLaunching] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [decision, setDecision] = useState<PlacementDecision | null>(null);

  const hosts = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const hostLabel = (id: EnvironmentId) => hosts.get(id)?.label ?? linked.get(id) ?? id;
  const projectOptions = projects.filter((project) => project.archivedAt == null);
  const byProject = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    ]),
  );
  const selected =
    projectOptions.find(
      (project) =>
        scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === projectKey,
    ) ??
    projectOptions.find((project) => project.environmentId === primaryId) ??
    projectOptions[0];

  const placementRequest = {
    kind: "launch" as const,
    ...(selected ? { projectId: selected.id } : {}),
    modelPreference: preference,
    ...(hostChoice === AUTO_HOST
      ? {}
      : { preferredEnvironmentId: hostChoice }),
  };
  const requestKey = JSON.stringify(placementRequest);

  // Ask the single server placement authority; Work never decides host/seat client-side.
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const token = isElectron ? await readDesktopPrimaryBearerToken() : null;
        const res = await fetch(resolvePrimaryEnvironmentHttpUrl("/api/placement/decide"), {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(placementRequest),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const next = (await res.json()) as PlacementDecision;
        setDecision(next);
      } catch {
        // Keep last good decision visible on a transient network blip.
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, now]);

  const selectedProject =
    decision?.environmentId && decision?.projectId
      ? (byProject.get(
          scopedProjectKey(
            scopeProjectRef(
              decision.environmentId as EnvironmentId,
              decision.projectId as typeof selected extends undefined
                ? never
                : NonNullable<typeof selected>["id"],
            ),
          ),
        ) ?? selected)
      : selected;
  const selectedHost = selectedProject ? hosts.get(selectedProject.environmentId) : undefined;
  const selectedProviders = selectedProject
    ? (providersByEnvironment.get(selectedProject.environmentId) ?? [])
    : [];
  const route =
    preference === "deepseek" && selectedProject && selectedHost?.serverConfig
      ? resolveDeepSeekRoute(
          selectedProviders,
          selectedHost.serverConfig.settings,
          selectedProject.id,
          Date.parse(now),
        )
      : null;

  const shelf = useOlderSettledShelf({
    scopes: environments.map(({ environmentId }) => ({ environmentId, projectIds: null })),
    expanded: view === "settled",
    visibleCount: limit,
  });
  const partition = partitionThreadList({
    threads,
    now,
    delegatedUnderParent,
    workingShelfEnabled: true,
  });
  const active = [
    ...partition.pinnedThreads,
    ...partition.workingThreads,
    ...partition.activeThreads,
  ]
    .filter((thread) => thread.handoff?.state !== "departed")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const settled = partition.settledThreads.filter(
    (thread) => thread.handoff?.state !== "departed" && shelf.isListed(thread),
  );
  const settledFailed = useOlderSettledShelfGrowth(shelf, settled);
  const needle = query.trim().toLocaleLowerCase();
  const matches = (thread: EnvironmentThreadShell) => {
    const project = byProject.get(
      scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
    );
    return [thread.title, project?.title, hostLabel(thread.environmentId)].some((value) =>
      value?.toLocaleLowerCase().includes(needle),
    );
  };
  const rows = (view === "active" ? active : settled).filter(matches);
  const recent = [
    ...active,
    ...partition.settledThreads.filter((thread) => thread.handoff?.state !== "departed"),
  ].reduce<EnvironmentThreadShell | undefined>(
    (latest, thread) =>
      thread.lastVisitedAt &&
      (!latest?.lastVisitedAt || thread.lastVisitedAt > latest.lastVisitedAt)
        ? thread
        : latest,
    undefined,
  );
  const more =
    rows.length > limit ||
    (view === "settled" && shelf.unloadedCount(partition.visibleThreads) > 0);

  async function restore(thread: EnvironmentThreadShell) {
    setRestoring(threadKey(thread));
    setError(null);
    const failed = gt`Could not restore the thread. Check the host connection and try again.`;
    const result = await unsettleThread(scopeThreadRef(thread.environmentId, thread.id)).catch(
      () => null,
    );
    setRestoring(null);
    if (result?._tag !== "Success") {
      setError(failed);
      return;
    }
    setView("active");
    setQuery("");
    setLimit(PAGE_SIZE);
  }

  async function startDraft() {
    if (!selectedProject) return;
    setLaunching(true);
    setError(null);
    let confirmed = decision;
    if (decision?.decisionId) {
      const token = isElectron ? await readDesktopPrimaryBearerToken().catch(() => null) : null;
      const next = await fetch(resolvePrimaryEnvironmentHttpUrl("/api/placement/confirm"), {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ decisionId: decision.decisionId, request: placementRequest }),
      })
        .then((res) => (res.ok ? (res.json() as Promise<PlacementDecision>) : null))
        .catch(() => null);
      if (next) {
        confirmed = next;
        setDecision(next);
      }
    }
    const targetProject =
      confirmed?.environmentId && confirmed?.projectId
        ? (byProject.get(
            scopedProjectKey(
              scopeProjectRef(
                confirmed.environmentId as EnvironmentId,
                confirmed.projectId as typeof selectedProject.id,
              ),
            ),
          ) ?? selectedProject)
        : selectedProject;
    const chosenSelection = (confirmed?.modelSelection ??
      (targetProject.id === selectedProject.id ? route?.selection : undefined)) as
      | ModelSelection
      | undefined;
    const opened = await openDraft(
      scopeProjectRef(targetProject.environmentId, targetProject.id),
      chosenSelection ? { modelSelection: chosenSelection } : undefined,
    ).catch(() => null);
    setLaunching(false);
    if (opened === null) setError(gt`Could not open a draft. Try again.`);
  }

  function threadContext(thread: EnvironmentThreadShell) {
    const project = byProject.get(
      scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
    );
    return [hostLabel(thread.environmentId), project?.title].filter(Boolean).join(" / ");
  }

  function threadStatusNote(thread: EnvironmentThreadShell): string | null {
    const host = hosts.get(thread.environmentId);
    if (!host || host.connection.phase !== "connected") {
      return gt`Waiting on ${{ host: hostLabel(thread.environmentId) }}: offline.`;
    }
    const providers = providersByEnvironment.get(thread.environmentId) ?? [];
    const provider = providers.find(
      (entry) => entry.instanceId === thread.modelSelection.instanceId,
    );
    if (!provider) return null;
    const rejection = fallbackCandidateRejectionReason({
      provider,
      model: thread.modelSelection.model,
      now: Date.parse(now),
      settings: host.serverConfig?.settings,
      projectId: thread.projectId,
      configuredInteractive: true,
    });
    if (rejection === "quota_exhausted") {
      return gt`Waiting on ${{ host: hostLabel(thread.environmentId) }}: ${{ account: provider.displayName ?? provider.instanceId }} is out of headroom.`;
    }
    if (rejection === "provider_unavailable") {
      return gt`Waiting on ${{ host: hostLabel(thread.environmentId) }}: ${{ account: provider.displayName ?? provider.instanceId }} is unavailable.`;
    }
    return null;
  }

  function restoreButton(thread: EnvironmentThreadShell) {
    return (
      <Button
        variant="ghost"
        size="sm"
        disabled={
          restoring !== null || hosts.get(thread.environmentId)?.connection.phase !== "connected"
        }
        onClick={() => void restore(thread)}
      >
        <RotateCcwIcon className="size-3.5" />
        <T>Restore</T>
      </Button>
    );
  }

  if (bootstrapped && projects.length === 0 && environments.length === 1 && linked.size === 0) {
    return <NoProjectsHero />;
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Work`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      {moving ? <WorkThreadMoveDialog threadRef={moving} onClose={() => setMoving(null)} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-5 py-8 sm:px-10 sm:py-12">
          <header>
            <h1 className="text-3xl font-semibold tracking-tight">
              <T>Work</T>
            </h1>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm text-muted-foreground">
              {environments.map((host) => (
                <span key={host.environmentId} className="inline-flex items-center gap-1.5">
                  <span
                    className={
                      host.connection.phase === "connected"
                        ? "size-1.5 rounded-full bg-success"
                        : "size-1.5 rounded-full bg-muted-foreground"
                    }
                  />
                  {host.label}
                  {host.connection.phase === "connected" ? null : <T>Offline</T>}
                </span>
              ))}
              {primaryId
                ? [...linked]
                    .filter(([id]) => !hosts.has(id))
                    .map(([id, label]) => (
                      <WorkHostConnect
                        key={id}
                        viaEnvironmentId={primaryId}
                        environmentId={id}
                        label={label}
                      />
                    ))
                : null}
              {environments.length < 2 && linked.size === 0 ? (
                <Link to="/settings/connections" className="underline underline-offset-4">
                  <T>Connect a machine</T>
                </Link>
              ) : null}
            </div>
          </header>
          {recent ? (
            <div className="flex min-w-0 items-center gap-2 rounded-xl border bg-card px-4 py-3">
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId: recent.environmentId, threadId: recent.id }}
                className="flex min-w-0 flex-1 items-center gap-4 hover:underline"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-muted-foreground">
                    <T>Continue where you left off</T>
                  </span>
                  <span className="block truncate text-sm font-medium">{recent.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {threadContext(recent)}
                  </span>
                </span>
                <ArrowRightIcon className="size-4 shrink-0" />
              </Link>
              <MoveButton thread={recent} onMove={setMoving} />
              {recent.settledOverride === "settled" ? restoreButton(recent) : null}
            </div>
          ) : null}
          <section aria-label={gt`New thread`} className="rounded-xl border bg-card p-4">
            <h2 className="mb-3 text-sm font-semibold">
              <T>New thread</T>
            </h2>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                <T>Project and host</T>
                <select
                  className="rounded-md border bg-background px-2 py-2 text-sm text-foreground"
                  value={
                    selected
                      ? scopedProjectKey(scopeProjectRef(selected.environmentId, selected.id))
                      : ""
                  }
                  onChange={(event) => setProjectKey(event.target.value)}
                >
                  {projectOptions.length === 0 ? (
                    <option value="">{gt`No connected projects`}</option>
                  ) : null}
                  {projectOptions.map((project) => {
                    const key = scopedProjectKey(
                      scopeProjectRef(project.environmentId, project.id),
                    );
                    return (
                      <option key={key} value={key}>
                        {project.title} / {hostLabel(project.environmentId)}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label className="flex min-w-32 flex-col gap-1 text-xs text-muted-foreground">
                <T>Host</T>
                <select
                  className="rounded-md border bg-background px-2 py-2 text-sm text-foreground"
                  value={hostChoice}
                  onChange={(event) => setHostChoice(event.target.value)}
                >
                  <option value={AUTO_HOST}>{gt`Auto`}</option>
                  {environments.map((host) => (
                    <option key={host.environmentId} value={host.environmentId}>
                      {host.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-32 flex-col gap-1 text-xs text-muted-foreground">
                <T>Model</T>
                <select
                  className="rounded-md border bg-background px-2 py-2 text-sm text-foreground"
                  value={preference}
                  onChange={(event) => {
                    const value = event.target.value;
                    setPreference(
                      value === "deepseek"
                        ? "deepseek"
                        : value === "opus-low"
                          ? "opus-low"
                          : "default",
                    );
                  }}
                >
                  <option value="default">{gt`Project default`}</option>
                  <option value="opus-low">Opus (low)</option>
                  <option value="deepseek">DeepSeek</option>
                </select>
              </label>
              <Button
                onClick={() => void startDraft()}
                disabled={launching || !selectedProject || selectedHost?.connection.phase !== "connected"}
              >
                <PlusIcon className="size-4" />
                <T>Open draft</T>
              </Button>
            </div>
            <p role="status" className="mt-3 text-xs text-muted-foreground">
              {decision ? (
                decision.stale ? (
                  `${decision.landingLine} (cached)`
                ) : (
                  decision.landingLine
                )
              ) : selectedProject ? (
                [hostLabel(selectedProject.environmentId), selectedProject.title].join(" / ")
              ) : null}
              {preference === "deepseek" ? (
                route && selectedProject ? (
                  <>
                    {" / "}
                    {[
                      hostLabel(selectedProject.environmentId),
                      providerRouteLabel(route.provider, route.model),
                      route.model.name,
                    ].join(" / ")}
                  </>
                ) : (
                  <>
                    {" "}
                    <T>DeepSeek is unavailable for this project on the selected host.</T>
                  </>
                )
              ) : null}
            </p>
          </section>
          <section aria-label={gt`Threads`} className="min-w-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex gap-1 rounded-lg bg-muted p-1" aria-label={gt`Thread status`}>
                {(["active", "settled"] as const).map((status) => (
                  <Button
                    key={status}
                    size="sm"
                    variant={view === status ? "outline" : "ghost"}
                    aria-pressed={view === status}
                    onClick={() => {
                      setView(status);
                      setLimit(PAGE_SIZE);
                    }}
                  >
                    {status === "active" ? <T>Active</T> : <T>Settled</T>}
                  </Button>
                ))}
              </div>
              <label className="flex items-center gap-2 rounded-md border px-2.5">
                <SearchIcon className="size-4 text-muted-foreground" />
                <input
                  aria-label={gt`Filter threads`}
                  placeholder={gt`Filter threads`}
                  className="w-40 bg-transparent py-2 text-sm outline-hidden"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setLimit(PAGE_SIZE);
                  }}
                />
              </label>
            </div>
            {error ? (
              <p role="alert" className="mb-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {rows.length === 0 && bootstrapped && !shelf.loading ? (
              <p className="py-6 text-sm text-muted-foreground">
                <T>No matching threads.</T>
              </p>
            ) : null}
            <ul className="divide-y rounded-lg border empty:hidden">
              {rows.slice(0, limit).map((thread) => (
                <li key={threadKey(thread)} className="flex min-w-0 items-center gap-2 px-3 py-2">
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId: thread.environmentId, threadId: thread.id }}
                    className="min-w-0 flex-1 rounded-sm py-0.5 hover:underline"
                  >
                    <span className="block truncate text-sm font-medium">{thread.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {threadContext(thread)}
                    </span>
                    {threadStatusNote(thread) ? (
                      <span className="block truncate text-xs text-warning-foreground">
                        {threadStatusNote(thread)}
                      </span>
                    ) : null}
                  </Link>
                  <MoveButton thread={thread} onMove={setMoving} />
                  {view === "settled" ? restoreButton(thread) : null}
                </li>
              ))}
            </ul>
            {more ? (
              <Button
                className="mt-3"
                variant="outline"
                size="sm"
                disabled={view === "settled" && shelf.loading}
                onClick={() =>
                  settledFailed ? shelf.retry() : setLimit((count) => count + PAGE_SIZE)
                }
              >
                {shelf.loading ? <T>Loading…</T> : settledFailed ? <T>Retry</T> : <T>Show more</T>}
              </Button>
            ) : null}
          </section>
        </div>
      </div>
    </SidebarInset>
  );
}

function MoveButton({
  thread,
  onMove,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly onMove: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const permitted = useAtomValue(canMoveThreadsAtom(thread.environmentId));
  if (!permitted || thread.archivedAt !== null || !threadCanStartHandoff(thread.handoff))
    return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={gt`Move thread ${{ title: thread.title }}`}
      onClick={() => onMove(scopeThreadRef(thread.environmentId, thread.id))}
    >
      <MonitorUpIcon className="size-3.5" />
      <T>Move</T>
    </Button>
  );
}

function WorkHostConnect(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const { state, connect } = useConnectLinkedEnvironment(null, {
    ...props,
    id: `work:${props.environmentId}`,
  });
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={state.phase === "connecting"}
      aria-label={gt`Connect to ${{ host: props.label }}`}
      onClick={() => void connect()}
    >
      {props.label}
      {state.phase === "connecting" ? (
        <T>Connecting…</T>
      ) : state.phase === "unreachable" ? (
        <T>Retry</T>
      ) : (
        <T>Connect</T>
      )}
    </Button>
  );
}
