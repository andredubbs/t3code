import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EventStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "restart-queue-hygiene" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const setupThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId: ProjectId.make(`${threadId}:project`),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });

    const send = (
      key: string,
      opts: {
        createdBy?: "user" | "agent";
        start?: boolean;
        restartContinuationOfRunId?: RunId;
      } = {},
    ) => {
      const createdBy = opts.createdBy ?? "user";
      return orchestrator.dispatch({
        type: "message.dispatch",
        createdBy,
        creationSource: createdBy === "user" ? "web" : "server",
        commandId: CommandId.make(`${threadId}:message:${key}`),
        threadId,
        messageId: MessageId.make(`${threadId}:message:${key}`),
        text: key,
        attachments: [],
        modelSelection,
        dispatchMode: { type: opts.start ? "start_immediately" : "queue_after_active" },
        ...(opts.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: opts.restartContinuationOfRunId }),
      });
    };

    const runFor = (key: string) =>
      Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
        const run = runs.find(
          (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:message:${key}`),
        );
        assert.isDefined(run);
        return run;
      });

    const startedRunIds = yield* Queue.unbounded<RunId>();
    const runUpdates: Array<OrchestrationV2Run> = [];
    yield* eventSink
      .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
      .pipe(
        Stream.runForEach((stored) => {
          if (stored.event.type !== "run.updated") return Effect.void;
          runUpdates.push(stored.event.payload);
          return stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : Effect.void;
        }),
        Effect.forkScoped,
      );
    yield* Effect.yieldNow;

    const updateRun = (key: string, suffix: string, patch: Partial<OrchestrationV2Run>) =>
      Effect.gen(function* () {
        const run = yield* runFor(key);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:${key}:${suffix}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, ...patch },
            },
          ],
        });
      });

    const endRun = (key: string, status: "completed" | "failed" | "cancelled", suffix = status) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* updateRun(key, suffix, { status, startedAt: now, completedAt: now });
      });

    return { orchestrator, eventSink, send, runFor, startedRunIds, runUpdates, updateRun, endRun };
  });

it.effect("does not count idle time after a completed foreground answer on a restart wake", () =>
  Effect.gen(function* () {
    const { send, runFor, updateRun } = yield* setupThread(ThreadId.make("thread:restart-clock"));
    yield* send("answered", { start: true });
    const now = yield* DateTime.now;
    yield* updateRun("answered", "completed", {
      startedAt: now,
      completedAt: now,
      status: "completed",
      restartCancelledBackgroundWork: [{ kind: "monitor", label: "CI", awaited: true }],
    });
    const answered = yield* runFor("answered");
    assert.isNotNull(answered.startedAt);
    yield* send("background-wake", {
      start: true,
      createdBy: "agent",
      restartContinuationOfRunId: answered.id,
    });
    assert.isUndefined((yield* runFor("background-wake")).workStartedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "releases and drains pre-restart held user follow-ups after a restart continuation completes cleanly",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-queue-release");
      const { eventSink, send, runFor, startedRunIds, endRun } = yield* setupThread(threadId);

      yield* send("cut-turn", { createdBy: "user", start: true });
      yield* send("queued-followup", { createdBy: "user", start: false });
      const cutRun = yield* runFor("cut-turn");
      assert.equal(cutRun.status, "starting");

      // Simulate atomic shutdown recovery cancelling the in-flight run and holding queued follow-ups.
      const queuedFollowUp = yield* runFor("queued-followup");
      const recoveryAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:recovery:cut`),
            type: "run.updated",
            threadId,
            runId: cutRun.id,
            ...(cutRun.rootNodeId === null ? {} : { nodeId: cutRun.rootNodeId }),
            providerInstanceId: cutRun.providerInstanceId,
            occurredAt: recoveryAt,
            payload: {
              ...cutRun,
              status: "cancelled",
              startedAt: recoveryAt,
              completedAt: recoveryAt,
            },
          },
          {
            id: EventId.make(`${threadId}:recovery:hold`),
            type: "run.updated",
            threadId,
            runId: queuedFollowUp.id,
            ...(queuedFollowUp.rootNodeId === null ? {} : { nodeId: queuedFollowUp.rootNodeId }),
            providerInstanceId: queuedFollowUp.providerInstanceId,
            occurredAt: recoveryAt,
            payload: { ...queuedFollowUp, status: "queued", queueHeld: true },
          },
        ],
      });
      assert.isTrue((yield* runFor("queued-followup")).queueHeld);

      // Server dispatches a restart continuation; the follow-up stays held while it runs.
      yield* send("restart-cont-1", {
        createdBy: "agent",
        start: true,
        restartContinuationOfRunId: cutRun.id,
      });
      const cont1 = yield* runFor("restart-cont-1");
      assert.equal(cont1.status, "starting");
      assert.deepEqual(cont1.workStartedAt, recoveryAt);
      assert.isTrue((yield* runFor("queued-followup")).queueHeld);

      // Simulate a second restart cutting continuation 1, followed by continuation 2 completing cleanly.
      yield* endRun("restart-cont-1", "cancelled");
      yield* send("restart-cont-2", {
        createdBy: "agent",
        start: true,
        restartContinuationOfRunId: cont1.id,
      });
      const cont2 = yield* runFor("restart-cont-2");
      assert.equal(cont2.status, "starting");
      assert.isTrue((yield* runFor("queued-followup")).queueHeld);

      yield* endRun("restart-cont-2", "completed");

      const followUp = yield* runFor("queued-followup");
      assert.equal(yield* Queue.take(startedRunIds), followUp.id);
      const latestFollowUp = yield* runFor("queued-followup");
      assert.equal(latestFollowUp.queueHeld, false);
      assert.equal(latestFollowUp.status, "starting");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps pre-restart user follow-ups held if the restart continuation fails or was interrupted by Stop",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-queue-keep-held-on-stop-or-fail");
      const { eventSink, send, runFor, startedRunIds, endRun } = yield* setupThread(threadId);

      yield* send("cut-turn", { createdBy: "user", start: true });
      yield* send("queued-followup", { createdBy: "user", start: false });
      const cutRun = yield* runFor("cut-turn");
      assert.equal(cutRun.status, "starting");

      const queuedFollowUp = yield* runFor("queued-followup");
      const recoveryAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:recovery:cut`),
            type: "run.updated",
            threadId,
            runId: cutRun.id,
            ...(cutRun.rootNodeId === null ? {} : { nodeId: cutRun.rootNodeId }),
            providerInstanceId: cutRun.providerInstanceId,
            occurredAt: recoveryAt,
            payload: {
              ...cutRun,
              status: "cancelled",
              startedAt: recoveryAt,
              completedAt: recoveryAt,
            },
          },
          {
            id: EventId.make(`${threadId}:recovery:hold`),
            type: "run.updated",
            threadId,
            runId: queuedFollowUp.id,
            ...(queuedFollowUp.rootNodeId === null ? {} : { nodeId: queuedFollowUp.rootNodeId }),
            providerInstanceId: queuedFollowUp.providerInstanceId,
            occurredAt: recoveryAt,
            payload: { ...queuedFollowUp, status: "queued", queueHeld: true },
          },
        ],
      });

      // Continuation fails -> follow-up stays held.
      yield* send("restart-cont-failed", {
        createdBy: "agent",
        start: true,
        restartContinuationOfRunId: cutRun.id,
      });
      const failedCont = yield* runFor("restart-cont-failed");
      assert.equal(failedCont.status, "starting");
      yield* endRun("restart-cont-failed", "failed");

      // Continuation finishes after user clicked Stop -> follow-up still stays held.
      yield* send("restart-cont-stopped", {
        createdBy: "agent",
        start: true,
        restartContinuationOfRunId: failedCont.id,
      });
      const stoppedCont = yield* runFor("restart-cont-stopped");
      assert.equal(stoppedCont.status, "starting");
      assert.isNotNull(stoppedCont.rootNodeId);
      // Queue an agent canary while stoppedCont is active so it inherits the hold.
      yield* send("agent-canary", { createdBy: "agent", start: false });
      assert.isTrue((yield* runFor("agent-canary")).queueHeld);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:stopped-cont:interrupt`),
            type: "turn-item.updated",
            threadId,
            runId: stoppedCont.id,
            nodeId: stoppedCont.rootNodeId,
            providerInstanceId: stoppedCont.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:stopped-cont:interrupt`),
              type: "run_interrupt_request",
              threadId,
              runId: stoppedCont.id,
              nodeId: stoppedCont.rootNodeId,
              providerThreadId: stoppedCont.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: "Stopped by user",
            },
          },
        ],
      });
      yield* endRun("restart-cont-stopped", "completed");

      // Synchronize with the run-update listener via a later probe releasing agent-canary.
      yield* send("probe", { createdBy: "agent", start: true });
      assert.equal((yield* runFor("probe")).status, "starting");
      yield* endRun("probe", "completed");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("agent-canary")).id);

      const followUp = yield* runFor("queued-followup");
      assert.equal(followUp.status, "queued");
      assert.isTrue(followUp.queueHeld);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "does not release user follow-ups held by an earlier manual Stop when a later agent run restart-continues",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-preserves-earlier-stop-hold");
      const { orchestrator, send, runFor, startedRunIds, endRun } = yield* setupThread(threadId);

      yield* send("user-turn", { createdBy: "user", start: true });
      yield* send("held-by-stop", { createdBy: "user", start: false });
      assert.equal((yield* runFor("user-turn")).status, "starting");

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`${threadId}:stop`),
        threadId,
      });
      assert.isTrue((yield* runFor("held-by-stop")).queueHeld);

      // Later, an agent run starts, gets cut by a restart, and its restart continuation completes cleanly.
      yield* send("agent-work", { createdBy: "agent", start: true });
      const agentWork = yield* runFor("agent-work");
      assert.equal(agentWork.status, "starting");
      yield* endRun("agent-work", "cancelled");

      yield* send("agent-restart-cont", {
        createdBy: "agent",
        start: true,
        restartContinuationOfRunId: agentWork.id,
      });
      assert.equal((yield* runFor("agent-restart-cont")).status, "starting");
      // Queue an agent canary while held so we can deterministically await listener completion.
      yield* send("agent-canary", { createdBy: "agent", start: false });
      assert.isTrue((yield* runFor("agent-canary")).queueHeld);
      yield* endRun("agent-restart-cont", "completed");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("agent-canary")).id);

      const heldByStop = yield* runFor("held-by-stop");
      assert.equal(heldByStop.status, "queued");
      assert.isTrue(heldByStop.queueHeld);
    }).pipe(Effect.provide(layerTest)),
);
