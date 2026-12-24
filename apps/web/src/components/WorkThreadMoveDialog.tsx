import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { defaultHandoffTarget, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadMoveSource } from "@t3tools/contracts/rpc";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveDeepSeekRoute, reviewedMoveModel } from "@t3tools/shared/usageLimits";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import {
  composerDraftHasNonPromptContent,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "~/composerDraftStore";
import { useProject, useThreadShell } from "~/state/entities";
import { useEnvironments, useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { useConnectLinkedEnvironment } from "~/state/linkedThreadView";
import { useEnvironmentQuery } from "~/state/query";
import { useKnownTerminalSessions } from "~/state/terminalSessions";
import { threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useHandoffProject } from "./chat/useHandoffProject";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

const modelKey = ({ instanceId, model }: ModelSelection) => JSON.stringify([instanceId, model]);

export function WorkThreadMoveDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const now = useNowMinute();
  const thread = useThreadShell(threadRef);
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const draft = useComposerThreadDraft(threadRef);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, inspectSource: true },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const [targetId, setTargetId] = useState<EnvironmentId | null>(null);
  const [addedProject, setAddedProject] = useState<{
    environmentId: EnvironmentId;
    projectId: ProjectId;
  }>();
  const [pickedModel, setPickedModel] = useState<{ environmentId: EnvironmentId; key: string }>();
  const [moving, setMoving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const options = targets.data?.options ?? [];
  const target = defaultHandoffTarget(options, targetId);
  const sourceHost = environments.find((host) => host.environmentId === threadRef.environmentId);
  const destination = environments.find((host) => host.environmentId === target?.environmentId);
  const connected = destination?.connection.phase === "connected";
  const config = destination?.serverConfig;
  const canReview = config?.environment.capabilities.reviewedThreadMove === true;
  const project = useHandoffProject(
    threadRef,
    target?.environmentId,
    target?.projectSelectionRequired === true,
    moving,
    target?.projectChoices,
  );
  const projectId =
    project.projectId ??
    (addedProject?.environmentId === target?.environmentId ? addedProject?.projectId : undefined) ??
    target?.projectId;
  const destinationProject =
    useProject(target && projectId ? scopeProjectRef(target.environmentId, projectId) : null) ??
    (projectId === target?.matchedProject?.id ? target?.matchedProject : undefined);
  const scratch = targets.data?.scratch === true;

  const providers =
    connected && target ? (providersByEnvironment.get(target.environmentId) ?? []) : [];
  const catalog = providers.flatMap((provider) =>
    provider.models.flatMap((model) => {
      const selection: ModelSelection = {
        instanceId: provider.instanceId,
        model: model.slug,
        pinned: true,
      };
      const reviewed = reviewedMoveModel([provider], selection);
      return reviewed ? [{ key: modelKey(selection), selection, ...reviewed }] : [];
    }),
  );
  const settings = config
    ? resolveProjectSettings(config.settings, projectId ?? null).settings
    : null;
  const deepseek =
    thread && config && /deepseek/i.test(thread.modelSelection.model)
      ? resolveDeepSeekRoute(providers, config.settings, projectId ?? null, Date.parse(now))
      : null;
  const sameSlug = catalog.filter(
    (option) => option.selection.model === thread?.modelSelection.model,
  );
  const suggested =
    deepseek?.selection ??
    (thread && catalog.some((option) => option.key === modelKey(thread.modelSelection))
      ? thread.modelSelection
      : undefined) ??
    (sameSlug.length === 1 ? sameSlug[0]?.selection : undefined) ??
    settings?.defaultModelSelection ??
    (catalog.length === 1 ? catalog[0]?.selection : undefined);
  const selectedKey =
    pickedModel?.environmentId === target?.environmentId ? pickedModel?.key : undefined;
  const selected = catalog.find(
    ({ key }) => key === (selectedKey ?? (suggested ? modelKey(suggested) : "")),
  );
  const waitingForMove = moving || status !== null;
  const canMove = Boolean(
    target &&
    (destinationProject || scratch) &&
    selected &&
    connected &&
    canReview &&
    sourceHost?.connection.phase === "connected" &&
    sourceHost.serverConfig?.environment.capabilities.reviewedThreadMove &&
    targets.error === null &&
    !targets.isPending &&
    !waitingForMove &&
    thread &&
    threadCanMoveNow(thread),
  );

  async function move() {
    if (!canMove || !target || !selected) return;
    setMoving(true);
    setError(null);
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const prompt = draft
      ? [
          replaceComposerContextReferences(draft.prompt, (ref) => ref.label),
          ...draft.terminalContexts
            .filter((context) => context.text)
            .map(
              (context) =>
                `Terminal output from ${context.terminalLabel}, lines ${context.lineStart}-${context.lineEnd}\n${context.text}`,
            ),
        ]
          .filter(Boolean)
          .join("\n\n")
      : "";
    if (prompt.length > 120_000) {
      setMoving(false);
      setError(gt`The draft is too long to transfer. Shorten it before moving this thread.`);
      return;
    }
    const result = await start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: target.environmentId,
        ...(scratch || !projectId ? {} : { projectId }),
        reviewedMove: {
          account: selected.account,
          modelSelection: selected.selection,
          ...(prompt?.trim() ? { draftText: prompt } : {}),
        },
      },
    });
    setMoving(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : gt`The move could not be confirmed.`);
      targets.refresh();
      return;
    }
    if (result.value.state !== "departed") {
      setStatus(
        gt`The source is still confirming ownership. Open the thread to see where it continues.`,
      );
      return;
    }
    const moved = result.value;
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(moved.environmentId, moved.threadId)),
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !moving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Move thread</T>
          </DialogTitle>
          <DialogDescription>{thread?.title}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {targets.error ? (
              <p role="alert" className="text-sm text-destructive">
                {targets.error}
              </p>
            ) : null}
            {targets.data === null && targets.error === null ? (
              <p role="status">
                <T>Checking linked machines…</T>
              </p>
            ) : null}
            {targets.data !== null && options.length === 0 ? (
              <p>
                <T>Link a destination machine in Settings to move this thread.</T>
              </p>
            ) : null}
            {options.length > 0 ? (
              <label className="flex flex-col gap-1 text-sm">
                <T>Destination machine</T>
                <select
                  className="w-full rounded-md border bg-background px-2 py-2"
                  value={target?.environmentId ?? ""}
                  disabled={waitingForMove}
                  onChange={(event) => {
                    setTargetId(event.target.value as EnvironmentId);
                    setError(null);
                  }}
                >
                  <option value="" disabled>{gt`Choose a machine`}</option>
                  {options.map((option) => (
                    <option
                      key={option.environmentId}
                      value={option.environmentId}
                      disabled={option.reason !== null && !option.projectSelectionRequired}
                    >
                      {option.label}
                      {option.reason !== null && !option.projectSelectionRequired
                        ? ` / ${option.reason}`
                        : ""}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {target && !connected ? (
              <MoveHostConnect
                viaEnvironmentId={threadRef.environmentId}
                environmentId={target.environmentId}
                label={target.label}
              />
            ) : null}
            {target && connected && !canReview ? (
              <p className="text-sm">
                <T>Update T3 on this machine to confirm the model account before moving.</T>
              </p>
            ) : null}
            {target && connected && canReview ? (
              <div className="space-y-2 text-sm">
                <div className="font-medium">
                  <T>Destination project</T>
                </div>
                {project.picker}
                {destinationProject ? (
                  <p className="break-all">
                    <strong>{destinationProject.title}</strong>{" "}
                    <span className="text-muted-foreground">
                      {destinationProject.workspaceRoot}
                    </span>
                  </p>
                ) : scratch ? (
                  <p>
                    <T>No project</T>
                  </p>
                ) : (
                  <p className="text-muted-foreground">{target.reason}</p>
                )}
                {project.clone && !destinationProject ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={moving}
                    onClick={() =>
                      project.clone?.((id) => {
                        setAddedProject({ environmentId: target.environmentId, projectId: id });
                      })
                    }
                  >
                    <T>Add project on destination</T>
                  </Button>
                ) : null}
                <label className="flex flex-col gap-1">
                  <span className="font-medium">
                    <T>Model and account</T>
                  </span>
                  <select
                    className="w-full rounded-md border bg-background px-2 py-2"
                    value={selected?.key ?? ""}
                    disabled={waitingForMove || catalog.length === 0}
                    onChange={(event) => {
                      setPickedModel({
                        environmentId: target.environmentId,
                        key: event.target.value,
                      });
                      setError(null);
                    }}
                  >
                    <option value="" disabled>
                      {catalog.length === 0 ? gt`No available models` : gt`Choose a model account`}
                    </option>
                    {catalog.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label} / {option.model.slug}
                      </option>
                    ))}
                  </select>
                </label>
                {selected ? (
                  <p className="break-all text-muted-foreground">
                    {selected.label} / {selected.selection.instanceId} / {selected.model.slug}
                  </p>
                ) : null}
              </div>
            ) : null}
            {targets.data !== null ? (
              <MoveSourceDetails
                threadRef={threadRef}
                source={targets.data.source}
                label={sourceHost?.label ?? threadRef.environmentId}
                scratch={scratch}
                hasDraft={draft.prompt.trim().length > 0}
                hasLocalDraftExtras={composerDraftHasNonPromptContent(draft)}
              />
            ) : null}
            {thread && !threadCanMoveNow(thread) && !waitingForMove ? (
              <p role="status" className="text-sm">
                <T>
                  Open the source thread to finish queued or running work, or resolve any limits on
                  moving it.
                </T>
              </p>
            ) : null}
            <p className="text-sm text-muted-foreground">
              <T>
                The destination opens with the conversation. The source becomes read-only. The next
                turn starts when you send.
              </T>
            </p>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {status ? (
              <p role="status" className="text-sm">
                {status}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={moving} onClick={onClose}>
            <T>Close</T>
          </Button>
          <Button disabled={!canMove} onClick={() => void move()}>
            {moving
              ? gt`Moving…`
              : target
                ? gt`Move to ${{ machine: target.label }}`
                : gt`Move thread`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MoveHostConnect({
  viaEnvironmentId,
  environmentId,
  label,
}: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const { state, connect } = useConnectLinkedEnvironment(null, {
    id: `work:move:${environmentId}`,
    viaEnvironmentId,
    environmentId,
    label,
  });
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={state.phase === "connecting"}
      onClick={() => void connect()}
    >
      {state.phase === "connecting" ? gt`Connecting…` : gt`Connect to ${{ machine: label }}`}
    </Button>
  );
}

function MoveSourceDetails({
  threadRef,
  source,
  label,
  scratch,
  hasDraft,
  hasLocalDraftExtras,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly source: ThreadMoveSource | undefined;
  readonly label: string;
  readonly scratch: boolean;
  readonly hasDraft: boolean;
  readonly hasLocalDraftExtras: boolean;
}) {
  const gt = useGT();
  const terminals = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p className="font-medium">
        <T>Moves with the thread</T>
      </p>
      <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
        {hasDraft ? (
          <li>
            <T>Your unsent draft text</T>
          </li>
        ) : null}
        {scratch ? (
          <li>
            <T>Files in the thread’s folder, subject to its ignore rules</T>
          </li>
        ) : (
          <li>
            <T>
              The current worktree’s branch, unpushed commits, and staged, unstaged, and unignored
              files
            </T>
            {source ? <div className="break-all">{source.cwd}</div> : null}
            {source?.branch ? <div className="break-all">{source.branch}</div> : null}
            {source?.changedPaths.length ? (
              <ul className="list-disc ps-4">
                {source.changedPaths.map((path) => (
                  <li key={path} className="break-all">
                    {path}
                  </li>
                ))}
              </ul>
            ) : null}
            {source?.moreChangedPaths ? (
              <div>
                <T>More changed files in this worktree</T>
              </div>
            ) : null}
          </li>
        )}
      </ul>
      <p className="font-medium">{gt`Stays on ${{ machine: label }}`}</p>
      <ul className="list-disc space-y-1 ps-4 text-muted-foreground">
        {terminals === null ? (
          <li>
            <T>Terminal sessions stay here. The session list is unavailable.</T>
          </li>
        ) : terminals.length ? (
          terminals.map(({ target, state }) => (
            <li key={target.terminalId} className="break-all">
              {state.summary?.label ?? target.terminalId}
              {state.hasRunningSubprocess ? gt` / Process still running` : ""}
            </li>
          ))
        ) : (
          <li>
            <T>Terminal sessions stay here. This thread has none.</T>
          </li>
        )}
        <li>
          <T>Ignored files and files outside the thread’s folder</T>
          {source?.ignoredPaths.length ? (
            <ul className="list-disc ps-4">
              {source.ignoredPaths.map((path) => (
                <li key={path} className="break-all">
                  {path}
                </li>
              ))}
            </ul>
          ) : null}
          {source?.moreIgnoredPaths ? (
            <div>
              <T>More ignored paths</T>
            </div>
          ) : null}
        </li>
        {source?.otherCheckouts.map((cwd) => (
          <li key={cwd} className="break-all">
            {cwd}
          </li>
        ))}
      </ul>
      {hasLocalDraftExtras ? (
        <p className="text-muted-foreground">
          <T>
            Draft attachments and context chips travel in this client. On another client, the draft
            opens as text.
          </T>
        </p>
      ) : null}
      {source?.warning ? <p role="alert">{source.warning}</p> : null}
    </div>
  );
}
