import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

vi.mock("@t3tools/provider-testing/replayWorkspace", () => ({
  // This fixture only needs a project folder. Avoid the replay harness's Git fixture commits.
  checkpointWorkspace: () =>
    FileSystem.FileSystem.use((fs) =>
      fs.makeTempDirectoryScoped({ prefix: "draft-retry-cwd-" }),
    ).pipe(Effect.provide(NodeServices.layer)),
}));

const airProject = ProjectId.make("air-only-project");
const otherProject = ProjectId.make("another-air-project");
const proProject = ProjectId.make("pro-only-project");
const solHigh = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.2-sol",
  options: [{ id: "effort", value: "high" }],
};
const projectDefault = { ...solHigh, options: [{ id: "effort", value: "low" }] };
const savedDraft = {
  commandId: CommandId.make("draft-submit"),
  threadId: ThreadId.make("air-draft"),
  projectId: airProject,
  title: "Air draft retry fixture",
  modelSelection: solHigh,
  runtimeMode: "approval-required",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
  initialMessage: {
    messageId: MessageId.make("first-message"),
    text: "Saved draft text for the Air project.\nKeep this line, too.",
    attachments: [],
  },
  createdBy: "user",
  creationSource: "web",
} as const satisfies ThreadLaunch.ThreadLaunchInput;

const adapter = {
  instanceId: solHigh.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is outside this test"),
} as ProviderAdapter.ProviderAdapter["Service"];

function environmentLayer(directory: string) {
  const database = SqlitePersistence.layerFromPath(`${directory}/statev2.sqlite`).pipe(
    Layer.provide(NodeServices.layer),
  );
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "draft-submission-retry" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const projects = ProjectStore.layer.pipe(Layer.provide(database));
  const projectService = Layer.unwrap(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      return Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          store
            .getShell(id)
            .pipe(
              Effect.orDie,
              Effect.map(Option.map((project) => ({ ...project, deletedAt: null }))),
            ),
      });
    }),
  ).pipe(Layer.provide(projects));
  const settings = ServerSettings.layerTest();
  const threads = ThreadManagement.layer.pipe(
    Layer.provide(Layer.mergeAll(runtime, settings, receipts)),
  );
  const setupTracker = WorktreeSetupTracker.layer;
  const launch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        runtime,
        threads,
        receipts,
        projectService,
        setupTracker,
        settings,
        ProviderRegistryMock.layer(),
        ProjectionStore.layer.pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer))),
        NodeServices.layer,
        IdAllocator.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(GitWorkflow.GitWorkflowService)({ currentBranch: () => Effect.succeed(null) }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(false),
        }),
        Layer.mock(TerminalManager.TerminalManager)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: directory,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    launch,
    threads,
    setupTracker,
    receipts,
    projects,
    runtime,
    settings,
    Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.succeed(undefined) }),
    ServerConfig.layerTest(directory, directory).pipe(Layer.provide(NodeServices.layer)),
  ).pipe(Layer.fresh);
}

const seedProject = Effect.fnUntraced(function* (projectId: ProjectId, workspaceRoot: string) {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make(`seed:${projectId}`);
  const date = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
  const at = DateTime.formatIso(date);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: date,
    event: {
      aggregateKind: "project",
      aggregateId: projectId,
      eventId: EventId.make(`created:${projectId}`),
      commandId,
      occurredAt: at,
      causationEventId: null,
      correlationId: commandId,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        workspaceRoot,
        title: projectId,
        defaultModelSelection: projectDefault,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    },
  });
});

const submit = Effect.fnUntraced(function* (input: ThreadLaunch.ThreadLaunchInput) {
  const service = yield* ThreadLaunch.ThreadLaunchService;
  const workspaceStrategy = yield* service.resolveClientWorkspaceStrategy(input);
  yield* service.checkWorktreeBase({ ...input, workspaceStrategy });
  return yield* ThreadMessageIntake.launchThread({ ...input, workspaceStrategy });
});

function conversationContent(projection: ThreadLaunch.ThreadLaunchResult["projection"]) {
  return {
    projectId: projection.thread.projectId,
    modelSelection: projection.thread.modelSelection,
    messages: projection.messages.map(({ id, text }) => ({ id, text })),
    runs: projection.runs.map(({ id, userMessageId, modelSelection }) => ({
      id,
      userMessageId,
      modelSelection,
    })),
  };
}

it.live("a lost draft acknowledgement can be replayed after reopening the Air database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-draft-submission-retry-" });
    const air = path.join(temp, "air");
    const pro = path.join(temp, "pro");

    yield* Effect.gen(function* () {
      yield* seedProject(proProject, pro);
      const proThreads = yield* ThreadManagement.ThreadManagementService;
      const proProjects = yield* ProjectStore.ProjectStoreV2;
      const wrongEnvironment = yield* submit(savedDraft).pipe(Effect.flip);
      assert.propertyVal(wrongEnvironment, "operation", "resolve-project");
      assert.isNull(yield* proThreads.getThreadShell(savedDraft.threadId));

      const pendingId = ChatAttachmentId.make(createPendingAttachmentId("png")!);
      const pendingAttachment = {
        type: "image" as const,
        id: pendingId,
        name: "pixel.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      const attachmentDraft = {
        ...savedDraft,
        commandId: CommandId.make("draft:attachment-retry-1"),
        threadId: ThreadId.make("air-attachment-draft"),
        initialMessage: {
          messageId: MessageId.make("first:attachment-retry-1"),
          text: "Attach pixel and survive cross-session retry.",
          attachments: [pendingAttachment],
        },
      } as const satisfies ThreadLaunch.ThreadLaunchInput;

      const { accepted: committed, firstAttachment } = yield* Effect.gen(function* () {
        yield* seedProject(airProject, air);
        yield* seedProject(otherProject, path.join(air, "other"));
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        const pendingPath = path.join(config.attachmentsDir, `${pendingId}.png`);
        yield* fs.writeFile(pendingPath, new Uint8Array([137, 80, 78, 71]));
        const firstAttachment = yield* submit(attachmentDraft);
        assert.isFalse(firstAttachment.resumed);
        // Simulate pending-upload sweep before a cross-session client retry arrives.
        yield* fs.remove(pendingPath, { force: true });

        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const beforeReply = yield* Deferred.make<ThreadLaunch.ThreadLaunchResult>();
        const requester = yield* submit(savedDraft).pipe(
          Effect.tap((result) => Deferred.succeed(beforeReply, result)),
          Effect.andThen(Effect.never),
          Effect.forkChild,
        );
        const accepted = yield* Deferred.await(beforeReply);
        const receipt = Option.getOrThrow(yield* receipts.getByCommandId(savedDraft.commandId));
        assert.equal(receipt.status, "accepted");
        assert.equal(receipt.threadId, savedDraft.threadId);
        assert.equal(receipt.resultSequence, accepted.sequence);
        assert.isFalse(accepted.resumed);
        yield* Fiber.interrupt(requester);
        assert.isTrue(Option.isSome(yield* proProjects.get(proProject)));
        assert.isTrue(Option.isNone(yield* proProjects.get(airProject)));
        yield* threads.streamStoredEventsFrom({ threadId: savedDraft.threadId }).pipe(
          Stream.filter(
            (event) =>
              event.commandId === CommandId.make(`${savedDraft.commandId}:release`) &&
              event.event.type === "run.updated",
          ),
          Stream.runHead,
        );
        return { accepted, firstAttachment };
      }).pipe(Effect.provide(environmentLayer(air)));

      yield* Effect.gen(function* () {
        const replayedAttachment = yield* submit(attachmentDraft);
        assert.isTrue(replayedAttachment.resumed);
        assert.equal(replayedAttachment.threadId, firstAttachment.threadId);
        assert.equal(replayedAttachment.sequence, firstAttachment.sequence);
        assert.lengthOf(replayedAttachment.projection.runs, 1);
        assert.lengthOf(replayedAttachment.projection.messages[0]?.attachments ?? [], 1);

        const threads = yield* ThreadManagement.ThreadManagementService;
        const reopened = yield* threads.getThreadProjection(savedDraft.threadId);
        const original = conversationContent(reopened);
        assert.equal(original.projectId, airProject);
        assert.deepEqual(original.modelSelection, solHigh);
        assert.deepEqual(original.messages, [
          { id: savedDraft.initialMessage.messageId, text: savedDraft.initialMessage.text },
        ]);
        assert.lengthOf(original.runs, 1);
        assert.deepInclude(original.runs[0], {
          userMessageId: savedDraft.initialMessage.messageId,
          modelSelection: solHigh,
        });

        const replay = yield* submit(savedDraft);
        assert.isTrue(replay.resumed);
        assert.equal(replay.threadId, committed.threadId);
        assert.equal(replay.sequence, committed.sequence);
        assert.deepEqual(conversationContent(replay.projection), original);

        const changed = yield* submit({
          ...savedDraft,
          modelSelection: projectDefault,
          initialMessage: {
            messageId: MessageId.make("changed"),
            text: "Edited",
            attachments: [],
          },
        });
        assert.isTrue(changed.resumed);
        assert.equal(changed.sequence, committed.sequence);
        assert.deepEqual(conversationContent(changed.projection), original);

        const wrongProject = yield* submit({ ...savedDraft, projectId: otherProject }).pipe(
          Effect.flip,
        );
        assert.propertyVal(wrongProject, "operation", "resolve-project");
        const wrongThread = ThreadId.make("another-air-thread");
        const wrongTarget = yield* submit({ ...savedDraft, threadId: wrongThread }).pipe(
          Effect.flip,
        );
        assert.propertyVal(wrongTarget, "operation", "create-thread");
        assert.isNull(yield* threads.getThreadShell(wrongThread));
        assert.deepEqual(
          yield* threads.listProjectThreads({ projectId: otherProject, includeSubagents: false }),
          [],
        );

        const intentionalSend = {
          ...savedDraft.initialMessage,
          messageId: MessageId.make("intentional-second-message"),
          commandId: CommandId.make("intentional-second-submit"),
          type: "message.dispatch",
          threadId: savedDraft.threadId,
          createdBy: "user",
          creationSource: "web",
          modelSelection: solHigh,
          dispatchMode: { type: "queue_after_active" },
        } as const satisfies OrchestrationV2Command;
        const send = ThreadMessageIntake.dispatchCommand(intentionalSend, {
          managesProviders: true,
        });
        const accepted = yield* send;
        const resent = yield* send;
        assert.notEqual(accepted.replayed, true);
        assert.isTrue(resent.replayed);
        assert.equal(resent.sequence, accepted.sequence);
        assert.isAbove(accepted.sequence, replay.sequence!);
        const final = conversationContent(yield* threads.getThreadProjection(savedDraft.threadId));
        assert.deepEqual(final.messages, [
          ...original.messages,
          { id: intentionalSend.messageId, text: intentionalSend.text },
        ]);
        assert.deepEqual(
          final.runs.map((run) => run.userMessageId),
          [savedDraft.initialMessage.messageId, intentionalSend.messageId],
        );
        assert.notEqual(final.runs[0]?.id, final.runs[1]?.id);
        assert.lengthOf(
          yield* threads.listProjectThreads({ projectId: airProject, includeSubagents: false }),
          2,
        );
      }).pipe(Effect.provide(environmentLayer(air)));

      assert.isNull(yield* proThreads.getThreadShell(savedDraft.threadId));
      assert.deepEqual(
        yield* proThreads.listProjectThreads({ projectId: proProject, includeSubagents: false }),
        [],
      );
    }).pipe(Effect.provide(environmentLayer(pro)));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  60_000,
);
