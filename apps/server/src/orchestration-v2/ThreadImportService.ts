import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadMoveMessageId,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CloudTurnAccount } from "../placement/CloudOverflow.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
  /** Spends resources (such as a pending upload) only after the thread is durably written. */
  readonly commit?: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly findOverflowReceipt: (
      input: Pick<
        OrchestratorMcpThreadImportInput,
        "source" | "overflow" | "projectId" | "modelSelection" | "reviewedMove"
      > & {
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult | null, ThreadImportError>;
    readonly importThread: <E = never>(
      input: OrchestratorMcpThreadImportInput & {
        readonly projectId: ProjectId;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Validates the reviewed destination only before creation. Retries confirm an existing import. */
        readonly validate?: Effect.Effect<void, E>;
        readonly validateOverflow?: Effect.Effect<void, E>;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: (threadId: ThreadId) => Effect.Effect<ImportedWorkspace, E>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError | E>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

/** The thread an import of `source` creates here, the same on every retry. */
export const importedThreadId = (
  crypto: Digest.Digest["Service"],
  source: OrchestratorMcpThreadImportInput["source"],
) =>
  crypto
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${source.environmentId}\n${source.threadId}\n${source.handoffId}`),
    )
    .pipe(
      Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
      Effect.orDie,
    );

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const imports = yield* KeyedLock.make<ThreadId>();

  const findOverflowReceipt: ThreadImportService["Service"]["findOverflowReceipt"] = Effect.fn(
    "ThreadImportService.findOverflowReceipt",
  )(function* (input) {
    if (input.overflow === undefined) return null;
    const { commandId, messageId, text } = input.overflow;
    const threadId = yield* importedThreadId(crypto, input.source);
    const writeError = (cause: unknown) => new ThreadImportWriteError({ threadId, cause });
    const receipt = yield* threads.getCommandReceipt(commandId).pipe(Effect.mapError(writeError));
    if (Option.isNone(receipt)) return null;
    if (
      receipt.value.status !== "accepted" ||
      receipt.value.commandType !== "message.dispatch" ||
      receipt.value.threadId !== threadId
    )
      return yield* writeError("The overflow command ID belongs to another submission.");

    const { thread, messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
      })
      .pipe(Effect.mapError(writeError));
    const message = messages.find((entry) => entry.id === messageId && entry.role === "user");
    if (thread.projectId !== input.projectId) {
      return yield* new ThreadImportProjectMismatchError({
        threadId,
        existingProjectId: thread.projectId,
      });
    }
    if (thread.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
      return yield* new ThreadImportOtherLinkError({ threadId });
    }
    if (message?.runId == null || message.text !== text) {
      return yield* writeError("The receipt does not contain this cloud turn.");
    }
    const {
      runs: [run],
    } = yield* threads
      .getThreadRecords(threadId, ["runs"], { runIds: [message.runId] })
      .pipe(Effect.mapError(writeError));
    if (
      run === undefined ||
      run.providerInstanceId !== input.modelSelection.instanceId ||
      !modelSelectionsEqual(run.modelSelection, input.modelSelection) ||
      (run.cloudOverflowAccount !== undefined &&
        run.cloudOverflowAccount !== input.reviewedMove?.account)
    ) {
      return yield* writeError("The receipt belongs to a different cloud provider selection.");
    }
    return {
      threadId,
      projectId: thread.projectId,
      created: false,
      runId: message.runId,
      acceptedCommandId: commandId,
    };
  });

  const historyEvents = (
    threadId: ThreadId,
    messages: OrchestratorMcpThreadImportInput["messages"],
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(crypto, input.source);
    const cloudAccount = input.overflow === undefined ? undefined : input.reviewedMove?.account;
    if (input.overflow !== undefined && cloudAccount === undefined) {
      return yield* new ThreadImportWriteError({
        threadId,
        cause: "The cloud provider account was not verified.",
      });
    }
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
        let landed = existing;
        let workspace: ImportedWorkspace | undefined;
        if (existing === null) {
          if (input.validate !== undefined) yield* input.validate;
          workspace = input.workspace === undefined ? undefined : yield* input.workspace(threadId);
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            ...(input.group ? { group: input.group } : {}),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            ...(input.reviewedMove?.draftText === undefined
              ? {}
              : {
                  moveDraft: {
                    environmentId: input.source.environmentId,
                    threadId: input.source.threadId,
                    text: input.reviewedMove.draftText,
                  },
                }),
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: input.pin?.pinnedAt ?? null,
            pinOrderKey: input.pin?.orderKey ?? null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          landed = yield* sink
            .write({
              events: [
                {
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                  type: "thread.created",
                  threadId,
                  providerInstanceId: input.modelSelection.instanceId,
                  occurredAt: now,
                  payload: thread,
                },
                ...historyEvents(threadId, input.messages),
              ],
            })
            .pipe(
              Effect.as(null),
              // A concurrent retry may have written the same events first.
              Effect.catchCause((cause) =>
                threads.getThreadShell(threadId).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.filterOrElse(
                    (raced): raced is NonNullable<typeof raced> => raced !== null,
                    () => Effect.failCause(cause),
                  ),
                ),
              ),
              // The checkout was made for a thread that now does not exist.
              Effect.tapError(() => workspace?.undo ?? Effect.void),
              // An interrupt can land after the write committed; the thread then owns the checkout.
              Effect.onInterrupt(() =>
                threads.getThreadShell(threadId).pipe(
                  Effect.flatMap((written) =>
                    written === null
                      ? (workspace?.undo ?? Effect.void)
                      : (workspace?.commit ?? Effect.void),
                  ),
                  // A lookup that fails says nothing about the write: keep the checkout.
                  Effect.ignore,
                ),
              ),
              Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
            );
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        if (workspace?.commit !== undefined) {
          yield* workspace.commit;
        }
        return landed === null;
      }),
    );
    if (input.overflow !== undefined) {
      const previous = yield* findOverflowReceipt(input);
      if (previous !== null) return previous;
      if (input.validateOverflow !== undefined) yield* input.validateOverflow;
      const { commandId, messageId, text, creationSource } = input.overflow;
      const writeError = (cause: unknown) => new ThreadImportWriteError({ threadId, cause });
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId,
          text,
          attachments: [],
          modelSelection: { ...input.modelSelection, pinned: true },
          dispatchMode: { type: "start_immediately" },
          creationSource,
          createdBy: "user",
        })
        .pipe(
          Effect.provideService(CloudTurnAccount, cloudAccount),
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
          }),
          Effect.mapError(writeError),
        );
      const accepted = yield* findOverflowReceipt(input);
      if (accepted === null) return yield* writeError("The cloud turn receipt could not be read.");
      return { ...accepted, created };
    }
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created, runId };
  });

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined || input.reviewedMove !== undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread, findOverflowReceipt });
});

export const layer = Layer.effect(ThreadImportService, make);
