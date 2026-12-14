/* oxlint-disable t3code/no-wall-clock-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-test-timeout-or-unreasoned-skip -- Opt-in benchmark uses monotonic wall time to measure concurrent service latency at fixed arrival intervals. */
/**
 * Opt in with T3_LAUNCH_BENCH=1 and run this file with vp test run from apps/server.
 * T3_LAUNCH_BENCH_OUTPUT names the JSON receipt. T3_LAUNCH_BENCH_LOADS selects a subset.
 * T3_LAUNCH_BENCH_LIMITS sets agent admission levels (1–100), alternating order on successive loads.
 * The replay adapter, SQLite file, projects, repositories and agent sessions are isolated.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeCommandGate } from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
} from "../workspace/TaskFolders.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import { layerWithRegistry, makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";

const projectId = taskFoldersTestProjectId;
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const standardLoads = [0, 10, 25, 50, 100];
const requestedLimits = process.env.T3_LAUNCH_BENCH_LIMITS;
const requestedLoads = process.env.T3_LAUNCH_BENCH_LOADS;
const outputPath = process.env.T3_LAUNCH_BENCH_OUTPUT;
const launchProbeDelays = [100, 200, 300, 400, 500, 750, 1000, 1250, 1500, 2000];

function beginAt(origin: number, delayMs: number) {
  return Effect.suspend(() => Effect.sleep(Math.max(0, origin + delayMs - performance.now())));
}

function summarize(values: ReadonlyArray<number>) {
  assert.isNotEmpty(values);
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => Math.round(sorted[Math.ceil(sorted.length * p) - 1]! * 10) / 10;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

const runTrial = Effect.fn("launchResponsivenessTrial")(function* (
  backgroundLoad: number,
  intakeLimit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* makeReplayServerConfig(`launch-bench-${backgroundLoad}`);
  const scratchRoot = path.join(config.baseDir, "scratch");
  yield* fs.makeDirectory(scratchRoot);
  // Existing folders drive the same real discovery as a mature No Project workspace.
  yield* Effect.forEach(
    Array.from({ length: 210 }, (_, i) => path.join(scratchRoot, `previous-thread-${i}`)),
    (folder) => fs.makeDirectory(folder),
    { concurrency: 16, discard: true },
  );

  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const releaseProviderTurns = yield* Deferred.make<void>();
  yield* Effect.addFinalizer(() => Deferred.succeed(releaseProviderTurns, undefined));
  const controls = yield* Ref.make<ReadonlyArray<"steer" | "stop">>([]);
  const receivedAt = new Map<ThreadId, number>();
  const stalledAtCommit = yield* Deferred.make<void>();
  const releaseInterruptedCaller = yield* Deferred.make<void>();
  const pauseAfterCommit = yield* Ref.make(false);
  const retryThreadId = ThreadId.make("launch-bench:interrupted-caller");
  const baseAdapter = makeCapturingCodexAdapter(captured, {
    response: "Offline response",
    modelSelection,
    holdTurn: Deferred.await(releaseProviderTurns),
  });
  const adapter: typeof baseAdapter = {
    ...baseAdapter,
    openSession: (input) =>
      baseAdapter.openSession(input).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          startTurn: (turn) =>
            Effect.sync(() => receivedAt.set(turn.threadId, performance.now())).pipe(
              Effect.andThen(runtime.startTurn(turn)),
            ),
          steerTurn: () => Ref.update(controls, (seen) => [...seen, "steer" as const]),
          interruptTurn: () => Ref.update(controls, (seen) => [...seen, "stop" as const]),
        })),
      ),
  };

  const database = Sqlite.layerFromPath(config.dbPath).pipe(Layer.provide(NodeServices.layer));
  const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const replay = layerWithRegistry({ name: `launch-bench-${backgroundLoad}` }, registry, {
    databaseLayer: database,
  });
  const settings = ServerSettings.layerTest();
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const projections = ProjectionStore.layer.pipe(
    Layer.provideMerge(database),
    Layer.provide(NodeCrypto.layer),
  );
  const management = ThreadManagement.layer.pipe(
    Layer.provide(Layer.mergeAll(replay, settings, receipts)),
  );
  const managementWithDisconnect = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const service = yield* ThreadManagement.ThreadManagementService;
      return ThreadManagement.ThreadManagementService.of({
        ...service,
        dispatch: (command) =>
          service
            .dispatch(command)
            .pipe(
              Effect.tap((result) =>
                "threadId" in command &&
                command.threadId === retryThreadId &&
                result.storedEvents.some(({ event }) => event.type === "run.created")
                  ? Ref.getAndSet(pauseAfterCommit, false).pipe(
                      Effect.flatMap((pause) =>
                        pause
                          ? Deferred.succeed(stalledAtCommit, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseInterruptedCaller)),
                            )
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(management));

  const project = {
    id: projectId,
    title: "Bench Scratch",
    workspaceRoot: scratchRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  } as const;
  const projects = Layer.mock(ProjectService.ProjectService)({
    getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
    getByWorkspaceRoot: (root) =>
      Effect.succeed(root === scratchRoot ? Option.some(project) : Option.none()),
  });
  const layerConfig = Layer.succeed(ServerConfig.ServerConfig, config);
  const git = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const workflow = Layer.mock(GitWorkflow.GitWorkflowService)({
    // Both the temporary data dir and Scratch are plain directories.
    repositoryRoot: () => Effect.succeed(null),
    currentBranch: () => Effect.succeed(null),
  });
  const managedFolders = ManagedProjectFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(git, workflow, projects)),
  );
  const taskFolders = layerTaskFoldersWithGit({
    workspaceRoot: scratchRoot,
    trackedFolders: [],
    thread: null,
  }).pipe(Layer.provide(git), Layer.fresh);
  // The folder testkit has a memory database. Its migration layer must not memoize against the file DB.
  const launch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadLaunch.AgentLaunchConcurrency, intakeLimit),
        projects,
        managedFolders,
        workflow,
        taskFolders,
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(TerminalManager.TerminalManager)({}),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(false),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        ProviderRegistryMock.layer(),
        settings,
        receipts,
        IdAllocator.layer,
        managementWithDisconnect,
        replay,
        projections,
        NodeServices.layer,
      ),
    ),
  );
  let taskPlans = 0;
  const tracer = Tracer.make({
    span(options) {
      if (options.name === "TaskFolders.plan") taskPlans += 1;
      return new Tracer.NativeSpan(options);
    },
  });

  return yield* Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const intakeContext = yield* Effect.context<
      | DocumentText.DocumentText
      | FileSystem.FileSystem
      | ServerConfig.ServerConfig
      | ThreadLaunch.ThreadLaunchService
      | ThreadManagement.ThreadManagementService
    >();
    const sql = yield* SqlClient.SqlClient;
    const commandGate = yield* makeCommandGate;
    yield* commandGate.signalCommandReady;

    const inputFor = (threadId: ThreadId, background = false) => ({
      commandId: CommandId.make(`send:${threadId}`),
      threadId,
      projectId,
      title: "New thread",
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      workspaceStrategy: { type: "worktree" as const, baseRef: "main" },
      initialMessage: {
        messageId: MessageId.make(`prompt:${threadId}`),
        text: "Synthetic launch responsiveness workload.",
        attachments: [],
      },
      createdBy: background ? ("agent" as const) : ("user" as const),
      creationSource: background ? ("mcp" as const) : ("web" as const),
    });
    const launchMessage = (input: ReturnType<typeof inputFor>) =>
      commandGate.enqueueCommand(
        launches.resolveClientWorkspaceStrategy(input).pipe(
          Effect.tap((workspaceStrategy) =>
            launches.checkWorktreeBase({
              workspaceStrategy,
              projectId: input.projectId,
              commandId: input.commandId,
            }),
          ),
          Effect.flatMap((workspaceStrategy) =>
            ThreadMessageIntake.launchThread({ ...input, workspaceStrategy }),
          ),
          Effect.provide(intakeContext),
        ),
      );
    const dispatch = (command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0]) =>
      commandGate.enqueueCommand(
        ThreadMessageIntake.dispatchCommand(command, { managesProviders: true }).pipe(
          Effect.provide(intakeContext),
        ),
      );
    const controlThreadId = ThreadId.make("launch-bench:control");
    const control = yield* launchMessage(inputFor(controlThreadId));
    const controlRun = control.projection.runs[0]!;
    assert.isDefined(controlRun);
    // A held provider turn is a real steerable run. The measured actions then overlap the burst.
    yield* Effect.repeat(
      threads
        .getThreadProjection(controlThreadId)
        .pipe(
          Effect.map((projection) =>
            projection.providerTurns.some((turn) => turn.status === "running"),
          ),
        ),
      { until: (running) => running, schedule: Schedule.spaced("25 millis") },
    ).pipe(Effect.timeout("20 seconds"));
    taskPlans = 0;

    const use = Effect.fnUntraced(function* (threadId: ThreadId, scheduledAt: number) {
      const sentAt = performance.now();
      const result = yield* launchMessage(inputFor(threadId));
      const committedAt = performance.now();
      assert.equal(result.threadId, threadId);
      assert.deepEqual(
        result.projection.messages.filter((message) => message.role === "user").map((m) => m.id),
        [MessageId.make(`prompt:${threadId}`)],
      );
      assert.lengthOf(result.projection.runs, 1);
      return {
        threadId,
        sentAt,
        scheduledToCommitMs: committedAt - scheduledAt,
        sendToCommitMs: committedAt - sentAt,
      };
    });
    const launchedBackground = Array.from({ length: backgroundLoad }, (_, i) =>
      ThreadId.make(`launch-bench:background:${i}`),
    );
    const origin = performance.now() + 150;
    const background = yield* Effect.forkChild(
      Effect.forEach(
        launchedBackground,
        (threadId, i) =>
          beginAt(origin, i * 10).pipe(Effect.andThen(launchMessage(inputFor(threadId, true)))),
        { concurrency: "unbounded", discard: true },
      ),
    );
    const pressure = yield* Effect.forkChild(
      Effect.forEach(
        launchProbeDelays,
        (delay, i) =>
          beginAt(origin, delay).pipe(
            Effect.andThen(use(ThreadId.make(`launch-bench:probe:${i}`), origin + delay)),
          ),
        { concurrency: "unbounded" },
      ),
    );
    const controlLatency = yield* Effect.forkChild(
      Effect.gen(function* () {
        yield* beginAt(origin, 250);
        const steerAt = performance.now();
        yield* dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("benchmark-steer"),
          threadId: controlThreadId,
          messageId: MessageId.make("benchmark-steer-message"),
          text: "Benchmark steering.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "steer_active", targetRunId: controlRun.id },
        });
        const steerMs = performance.now() - steerAt;
        yield* beginAt(origin, 500);
        const stopAt = performance.now();
        yield* dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("benchmark-stop"),
          threadId: controlThreadId,
          runId: controlRun.id,
        });
        return { steerCommitMs: steerMs, stopCommitMs: performance.now() - stopAt };
      }),
    );
    const [samples, controlsMs] = yield* Effect.all([
      Fiber.join(pressure),
      Fiber.join(controlLatency),
    ]);
    const backgroundStartedDuringProbe = launchedBackground.filter((id) =>
      receivedAt.has(id),
    ).length;
    yield* Fiber.join(background);

    // Simulate a connection lost between commit and reply, and repeat its original command.
    const retryInput = inputFor(retryThreadId);
    yield* Ref.set(pauseAfterCommit, true);
    const interrupted = yield* Effect.forkChild(launchMessage(retryInput));
    yield* Deferred.await(stalledAtCommit);
    interrupted.interruptUnsafe();
    yield* Deferred.succeed(releaseInterruptedCaller, undefined);
    yield* Fiber.await(interrupted);
    const retried = yield* launchMessage(retryInput);
    assert.lengthOf(
      retried.projection.messages.filter((m) => m.role === "user"),
      1,
    );
    assert.lengthOf(retried.projection.runs, 1);

    const releasedAt = performance.now();
    yield* Deferred.succeed(releaseProviderTurns, undefined);
    const allSent = [...launchedBackground, ...samples.map((s) => s.threadId), retryThreadId];
    const allThreadIds = new Set(allSent);
    // One short read per tick avoids injecting a projection-read storm into the tail.
    const runStatuses = sql<{ readonly status: string; readonly count: number }>`
      SELECT status, count(*) as count FROM orchestration_v2_projection_runs
      WHERE thread_id IN ${sql.in(allSent)} GROUP BY status
    `;
    const providersDeadline = Math.max(90_000, backgroundLoad * 2200);
    const distinctStarts = (turns: ReadonlyArray<CapturedTurn>) =>
      new Set(turns.filter((turn) => allThreadIds.has(turn.threadId)).map((turn) => turn.threadId));
    const providerStarts = yield* Effect.repeat(Ref.get(captured), {
      until: (seen) => distinctStarts(seen).size === allSent.length,
      schedule: Schedule.spaced("100 millis"),
    }).pipe(
      Effect.timeoutOption(providersDeadline),
      Effect.flatMap((outcome) =>
        Option.isSome(outcome)
          ? Effect.succeed(outcome.value)
          : Effect.all([Ref.get(captured), runStatuses]).pipe(
              Effect.flatMap(([seen, statuses]) =>
                Effect.die(
                  new Error(
                    `Load ${backgroundLoad}: ${distinctStarts(seen).size} of ${allSent.length} planned provider starts observed. Run statuses ${JSON.stringify(statuses)}.`,
                  ),
                ),
              ),
            ),
      ),
    );
    assert.lengthOf(
      providerStarts.filter((turn) => allThreadIds.has(turn.threadId)),
      allSent.length,
    );
    assert.lengthOf(new Set(providerStarts.map((turn) => turn.threadId)), allSent.length + 1);
    const settled = yield* Effect.repeat(runStatuses, {
      until: (statuses) =>
        statuses
          .filter(({ status }) => status === "completed" || status === "interrupted")
          .reduce((count, current) => count + current.count, 0) === allSent.length,
      schedule: Schedule.spaced("250 millis"),
    }).pipe(Effect.timeoutOption(providersDeadline));
    if (Option.isNone(settled)) {
      const statuses = yield* runStatuses;
      return yield* Effect.die(
        new Error(
          `Load ${backgroundLoad}: failed to drain. Run statuses ${JSON.stringify(statuses)}.`,
        ),
      );
    }
    const drainedAt = performance.now();
    const recovery = yield* use(ThreadId.make("launch-bench:after-drain"), performance.now());
    const observedControl = yield* Ref.get(controls);
    assert.include(observedControl, "steer");
    assert.include(observedControl, "stop");
    return {
      backgroundLoad,
      intakeLimit,
      elapsedToDrainMs: drainedAt - origin,
      backgroundStartedDuringProbe,
      drainAfterReleaseMs: drainedAt - releasedAt,
      backgroundArrivalIntervalMs: 10,
      probeArrivalOffsetsMs: launchProbeDelays,
      measureTaskFolderPlanCalls: taskPlans,
      launchSendToCommitMs: summarize(samples.map((s) => s.sendToCommitMs)),
      launchScheduledToCommitMs: summarize(samples.map((s) => s.scheduledToCommitMs)),
      launchSendToProviderMs: summarize(samples.map((s) => receivedAt.get(s.threadId)! - s.sentAt)),
      rawLaunchTimingsMs: samples.map((s) => ({
        sendToCommit: s.sendToCommitMs,
        scheduledToCommit: s.scheduledToCommitMs,
        sendToProvider: receivedAt.get(s.threadId)! - s.sentAt,
      })),
      ...controlsMs,
      afterDrainSendToCommitMs: recovery.sendToCommitMs,
      sameCommandRetryPersistedOnce: true,
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        launch,
        management,
        layerConfig,
        database,
        Layer.mock(DocumentText.DocumentText)({}),
      ),
    ),
    Effect.withTracer(tracer),
    Effect.withTracerEnabled(true),
  );
});

it.live.skipIf(process.env.T3_LAUNCH_BENCH !== "1")(
  "records isolated launch responsiveness under fixed arrival rates",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const loads =
        requestedLoads === undefined ? standardLoads : requestedLoads.split(",").map(Number);
      assert.isNotEmpty(loads);
      assert.isTrue(loads.every((load) => standardLoads.includes(load)));
      const results: Effect.Success<ReturnType<typeof runTrial>>[] = [];
      // An optional limit models an intake change in the lab only. Alternate the order to
      // reduce warmup and load bias. Production admission is always used for the default run.
      const limits =
        requestedLimits === undefined
          ? [yield* ThreadLaunch.AgentLaunchConcurrency]
          : requestedLimits.split(",").map(Number);
      assert.isTrue(limits.every((n) => Number.isInteger(n) && n > 0 && n <= 100));
      for (const [index, load] of loads.entries()) {
        for (const limit of index % 2 === 0 ? limits : limits.toReversed()) {
          const result = yield* runTrial(load, limit).pipe(Effect.scoped);
          results.push(result);
          const receipt = JSON.stringify(
            {
              version: 1,
              generatedAt: DateTime.formatIso(yield* DateTime.now),
              scope:
                "Local server launch path with file SQLite, real Scratch folder discovery, and a synthetic Codex adapter",
              requestedLoads: loads,
              timing: {
                commit: "Server launch acknowledged durable creation and returned its projection",
                providerStart: "Synthetic adapter received the turn",
                controls: "Server acknowledged the steer and stop commands",
              },
              results,
            },
            null,
            2,
          );
          if (outputPath) yield* fs.writeFileString(outputPath, receipt + "\n");
          process.stdout.write(JSON.stringify(result) + "\n");
        }
      }
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  600_000,
);
