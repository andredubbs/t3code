/**
 * Sweeps idle threads that are waiting on something: says why, and when a wait can no longer
 * finish, drops it and starts one turn. Child results and held queued turns go through the same
 * delivery paths startup recovery uses, so a missed event is repaired within a sweep.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PendingBackgroundTask, OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  orchestrationV2WorktreePending,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as NodeOS from "node:os";

import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  commandExitNote,
  type LandingPlace,
  planWaits,
  WAIT_SETTLE_GRACE_MS,
  type WaitEvidence,
  waitReason,
} from "./WaitLiveness.ts";
import { WaitReasonBoard } from "./WaitReasonBoard.ts";

const SWEEP_EVERY = "1 minute";
/** Child results settle themselves; recovery is only for the ones that did not. */
const DELEGATED_RECOVERY_EVERY_SWEEPS = 5;
const RESTART_SWEEPS = 12;
/** A restart strands many threads at once; their turns start a few per minute. */
const WAKES_PER_SWEEP = 4;
/** A wake for work a restart ended is pointless once the thread has sat this long. */
const RESTART_WAKE_WINDOW_MS = 24 * 60 * 60 * 1000;
const PROVIDER_NAMES: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Gemini",
};

const LandQueue = Schema.fromJsonString(
  Schema.Struct({
    holders: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ pid: Schema.Int }))),
    tickets: Schema.optional(
      Schema.Array(Schema.Struct({ pid: Schema.Int, order: Schema.Number })),
    ),
  }),
);
const decodeLandQueue = Schema.decodeEffect(LandQueue);
/** These adapters set `backgroundTasksEndWithProcess`: an ended session took its tasks along. */
const TASKS_END_WITH_SESSION = new Set(["claudeAgent", "antigravity", "codex"]);
/** Shorter command text matches unrelated processes. */
const PROBE_MIN_LENGTH = 12;

/**
 * The wait ledger (agent-tools `wait-ledger`) checks each wait against its own job and
 * publishes what it found. This view obeys it: a live wait is never dropped, a settled one
 * is closed whichever provider thread lists it. A board it stopped refreshing is ignored.
 */
const LEDGER_STALE_MS = 5 * 60 * 1000;
const LedgerBoard = Schema.fromJsonString(
  Schema.Struct({
    generatedAt: Schema.Number,
    threads: Schema.Record(
      Schema.String,
      Schema.Record(
        Schema.String,
        Schema.Struct({
          state: Schema.Literals(["live", "done", "failed", "reaped"]),
          at: Schema.Number,
          reason: Schema.NullOr(Schema.String),
        }),
      ),
    ),
  }),
);
const decodeLedgerBoard = Schema.decodeEffect(LedgerBoard);
type LedgerThread = (typeof LedgerBoard.Type)["threads"][string];

type Projection = OrchestrationV2ThreadProjection;
type ProviderThread = Projection["providerThreads"][number];

interface OpenWait {
  readonly task: OrchestrationV2PendingBackgroundTask;
  readonly owner: ProviderThread | undefined;
  readonly quietSince: number | null;
  /** The shell command, when the turn item records it. */
  readonly command: string | undefined;
}

/** Every provider thread's waits, including ones a model switch left behind. */
function openWaits(
  projection: Pick<Projection, "runs" | "providerThreads" | "turnItems">,
): ReadonlyArray<OpenWait> {
  const waits = new Map<string, OpenWait>();
  const runEndedAt = new Map(
    projection.runs.map((run) => [
      String(run.id),
      run.completedAt === null ? null : DateTime.toEpochMillis(run.completedAt),
    ]),
  );
  for (const owner of projection.providerThreads) {
    for (const task of owner.pendingBackgroundTasks ?? []) {
      waits.set(task.taskId, {
        task,
        owner,
        quietSince: task.runId === undefined ? null : (runEndedAt.get(String(task.runId)) ?? null),
        command: undefined,
      });
    }
  }
  for (const item of pendingBackgroundTurnItems({
    turnItems: projection.turnItems,
    runs: projection.runs,
  })) {
    const taskId =
      item.type === "subagent" && item.origin === "app_owned" && item.subagentId
        ? item.subagentId
        : item.nativeItemRef?.nativeId || String(item.id);
    if (waits.has(taskId)) continue;
    // Antigravity titles every command "Ran command"; the command itself says more.
    const title = item.title?.trim();
    const description =
      (title === "Ran command" ? "" : title) ||
      (item.type === "command_execution" && typeof item.input === "string" ? item.input : "") ||
      (item.type === "subagent" ? item.prompt : "") ||
      "Background work";
    waits.set(taskId, {
      task: {
        taskId,
        kind:
          item.type === "subagent"
            ? "subagent"
            : item.type === "command_execution"
              ? "command"
              : "background_task",
        description,
        awaited: true,
        ...(item.type === "subagent" && item.childThreadId != null
          ? { childThreadId: item.childThreadId }
          : {}),
      },
      owner: projection.providerThreads.find((thread) => thread.id === item.providerThreadId),
      quietSince: DateTime.toEpochMillis(item.updatedAt),
      command:
        item.type === "command_execution" && typeof item.input === "string"
          ? item.input
          : undefined,
    });
  }
  return [...waits.values()];
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const processes = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const board = yield* WaitReasonBoard;

  const home = NodeOS.homedir();
  const enabled = yield* Config.String("T3CODE_WAIT_LIVENESS").pipe(Config.withDefault("on"));
  const claudeTmp = path.join(
    yield* Config.String("CLAUDE_CODE_TMPDIR").pipe(Config.withDefault("/tmp")),
    `claude-${process.getuid?.() ?? 0}`,
  );
  const landQueuePath = path.join(home, ".local/state/land/validation-slots/queue.json");
  const sessionDirs = new Map<string, string>();
  const landThreads = new Map<number, ThreadId | null>();
  /** Probed commands seen running, and when each was first found gone. */
  const seenRunning = new Set<string>();
  const goneSince = new Map<string, number>();

  /** Command lines running right now. */
  const runningCommands = processes
    .run({
      command: "ps",
      args: ["-axo", "command="],
      timeout: "20 seconds",
      outputMode: "truncate",
    })
    .pipe(Effect.map((result) => result.stdout.split("\n")));

  /** When Claude Code wrote a task's exit marker, else null. */
  const claudeExit = Effect.fnUntraced(function* (sessionId: string, taskId: string) {
    let directory = sessionDirs.get(sessionId);
    if (directory === undefined) {
      for (const project of yield* fileSystem.readDirectory(claudeTmp)) {
        const candidate = path.join(claudeTmp, project, sessionId);
        if (yield* fileSystem.exists(candidate)) {
          directory = candidate;
          sessionDirs.set(sessionId, candidate);
          break;
        }
      }
    }
    if (directory === undefined) return null;
    const output = path.join(directory, "tasks", `${taskId}.output`);
    const info = yield* fileSystem.stat(output);
    const tail = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(output);
        yield* file.seek(BigInt(Math.max(0, Number(info.size) - 64)), "start");
        const bytes = yield* file.readAlloc(64);
        return bytes._tag === "Some" ? new TextDecoder().decode(bytes.value) : "";
      }),
    );
    const note = commandExitNote(tail);
    return note !== undefined && info.mtime._tag === "Some"
      ? { at: info.mtime.value.getTime(), note }
      : null;
  });

  /** Each thread's best place in the landing line. Absent wherever `land` is not used. */
  const landingPlaces = Effect.gen(function* () {
    const places = new Map<ThreadId, LandingPlace>();
    if (!(yield* fileSystem.exists(landQueuePath))) return places;
    const queue = yield* decodeLandQueue(yield* fileSystem.readFileString(landQueuePath));
    const line = [...(queue.tickets ?? [])].sort((a, b) => a.order - b.order);
    const entries = [
      ...Object.values(queue.holders ?? {}).map((holder) => ({ pid: holder.pid, position: 0 })),
      ...line.map((ticket, index) => ({ pid: ticket.pid, position: index + 1 })),
    ];
    const unknown = entries.map((entry) => entry.pid).filter((pid) => !landThreads.has(pid));
    if (unknown.length > 0) {
      // Agent shells carry their thread id, and every process they start inherits it.
      const result = yield* processes.run({
        command: "ps",
        args: ["eww", "-o", "pid=,command=", "-p", unknown.join(",")],
        timeout: "20 seconds",
        outputMode: "truncate",
      });
      for (const pid of unknown) landThreads.set(pid, null);
      for (const row of result.stdout.split("\n")) {
        const pid = Number.parseInt(row, 10);
        const threadId = /(?:^|\s)T3CODE_THREAD_ID=(\S+)/u.exec(row)?.[1];
        if (threadId !== undefined) landThreads.set(pid, ThreadId.make(threadId));
      }
    }
    for (const { pid, position } of entries) {
      const threadId = landThreads.get(pid);
      if (threadId == null) continue;
      const known = places.get(threadId);
      if (known === undefined || position < known.position) {
        places.set(threadId, { position, total: line.length });
      }
    }
    return places;
  });

  const childTitle = (childThreadId: ThreadId) =>
    projections.getThreadShell(childThreadId).pipe(
      Effect.map((shell) => shell?.title),
      Effect.orElseSucceed(() => undefined),
    );

  const wake = Effect.fnUntraced(function* (
    threadId: ThreadId,
    key: string,
    text: string,
    summary: string,
  ) {
    const id = `wait-wake:${threadId}:${key}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text,
      notification: { source: { kind: "background_task" }, outcome: "updated", summary },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const ledgerPath = yield* Config.String("T3CODE_WAIT_LEDGER").pipe(
    Config.withDefault(path.join(home, ".local/state/wait-ledger/verdicts.json")),
  );
  const ledgerThreads = (now: number) =>
    fileSystem.readFileString(ledgerPath).pipe(
      Effect.flatMap(decodeLedgerBoard),
      Effect.map((board) => (now - board.generatedAt <= LEDGER_STALE_MS ? board.threads : {})),
      Effect.orElseSucceed((): Record<string, LedgerThread> => ({})),
    );

  const sweepThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    now: number,
    landing: LandingPlace | null,
    commandLines: ReadonlyArray<string> | null,
    budget: { wakes: number },
    ledger: LedgerThread | undefined,
  ) {
    const projection = yield* projections.getThreadRecords(
      threadId,
      ["runs", "providerThreads", "providerSessions", "turnItems"],
      {
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: ["pending", "running", "waiting"],
      },
    );
    const { thread, runs } = projection;
    if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
    if (
      runs.some(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      )
    ) {
      return null;
    }
    const latest = latestExecutedRun(runs.filter((run) => run.status !== "queued"));
    const queued = runs.find((run) => run.status === "queued" && run.queueHeld !== true);
    const settled = thread.settledAt !== null || thread.settledOverride === "settled";
    const canWake =
      queued === undefined &&
      !settled &&
      (thread.snoozedUntil == null || DateTime.toEpochMillis(thread.snoozedUntil) <= now);

    const expectsWake = canWake && (latest?.status === "completed" || latest?.status === "waiting");
    // A failed provider may have left a result behind. Never resume a held queue or a
    // failed worktree setup, and don't extend restart or age-based retries to failed turns.
    const recoverFailedCommands =
      canWake &&
      latest?.status === "failed" &&
      !runs.some((run) => run.status === "queued") &&
      !orchestrationV2WorktreePending(thread.worktreePath, [latest]);

    const waits = openWaits(projection);
    const evidence = yield* Effect.forEach(waits, (wait) =>
      Effect.gen(function* () {
        const session = projection.providerSessions.find(
          (candidate) => candidate.id === wait.owner?.providerSessionId,
        );
        const driver = wait.owner?.driver;
        const sessionEndedAt =
          TASKS_END_WITH_SESSION.has(String(driver)) &&
          (session?.status === "stopped" || session?.status === "error")
            ? DateTime.toEpochMillis(session.updatedAt)
            : null;
        const nativeId = driver === "claudeAgent" ? wait.owner?.nativeThreadRef?.nativeId : null;
        const exit =
          nativeId && wait.task.kind !== "subagent"
            ? yield* claudeExit(nativeId, wait.task.taskId).pipe(Effect.orElseSucceed(() => null))
            : null;
        let exitedAt = exit?.at ?? null;
        let probed = false;
        // `ps` shows only up to a newline reliably, so the first line identifies the command.
        const head = wait.command?.split("\n")[0]!.slice(0, 120) ?? "";
        if (
          driver !== "claudeAgent" &&
          driver !== "codex" &&
          head.length >= PROBE_MIN_LENGTH &&
          commandLines !== null
        ) {
          // A shell may replace itself with a single command, or `ps` may rewrite its
          // interpreter, so only a command seen running can later be called gone.
          if (commandLines.some((line) => line.includes(head))) {
            probed = true;
            seenRunning.add(wait.task.taskId);
            goneSince.delete(wait.task.taskId);
          } else if (seenRunning.has(wait.task.taskId)) {
            probed = true;
            exitedAt = goneSince.get(wait.task.taskId) ?? now;
            goneSince.set(wait.task.taskId, exitedAt);
          }
        }
        return {
          taskId: wait.task.taskId,
          kind: wait.task.kind,
          awaited: wait.task.awaited === true,
          description: wait.task.description?.trim() || "Background work",
          exitedAt,
          note: exit?.note,
          sessionEndedAt,
          // Codex reports its own command ends; other harnesses may never say.
          verifiable:
            wait.task.kind === "subagent" || Boolean(nativeId) || probed || driver === "codex",
          startedAt: wait.quietSince,
        } satisfies WaitEvidence;
      }),
    );
    const lastTurnAt = latest ? DateTime.toEpochMillis(latest.requestedAt) : null;
    // The ledger outranks what was inferred above.
    const ruled = evidence.map((wait): WaitEvidence => {
      const verdict = ledger?.[wait.taskId];
      if (verdict === undefined) return wait;
      if (verdict.state === "live") {
        return { ...wait, exitedAt: null, sessionEndedAt: null, verifiable: true };
      }
      return { ...wait, exitedAt: verdict.at, note: verdict.reason ?? wait.note };
    });
    let plan = planWaits({ waits: ruled, now, expectsWake, recoverFailedCommands, lastTurnAt });
    // Out of turns for this sweep: keep the waits listed so the next one still sees them.
    if (plan.wake !== null && budget.wakes <= 0) plan = { close: [], wake: null };
    if (plan.wake !== null) {
      budget.wakes -= 1;
      yield* wake(threadId, plan.wake.key, plan.wake.text, "A wait could no longer finish");
      yield* Effect.logInfo("orchestration-v2.wait-liveness.woke", {
        threadId,
        waits: plan.wake.key,
      });
    }
    if (plan.close.length > 0) {
      yield* orchestrator.dispatch({
        type: "thread.background-work.close",
        commandId: CommandId.make(`wait-close:${threadId}:${now}`),
        threadId,
        taskIds: [...plan.close],
        outcomes: Object.fromEntries(
          plan.close.flatMap((taskId) => {
            const state = ledger?.[taskId]?.state;
            return state === "done" || state === "failed"
              ? [[taskId, state === "done" ? ("completed" as const) : ("failed" as const)]]
              : [];
          }),
        ),
      });
    }

    // A restart already cleared these waits and noted them; only the turn is missing.
    const lost = latest?.restartCancelledBackgroundWork?.filter((work) => work.awaited) ?? [];
    if (
      plan.wake === null &&
      budget.wakes > 0 &&
      expectsWake &&
      latest &&
      lost.length > 0 &&
      now - DateTime.toEpochMillis(latest.requestedAt) < RESTART_WAKE_WINDOW_MS &&
      latest.completedAt !== null &&
      now - DateTime.toEpochMillis(latest.completedAt) >= WAIT_SETTLE_GRACE_MS
    ) {
      budget.wakes -= 1;
      yield* wake(
        threadId,
        `restart:${latest.id}`,
        "A server restart ended work this thread was waiting on. Read the real state before repeating anything with side effects, then carry on.",
        "A restart ended work this thread was waiting on",
      );
    }

    const open = waits.filter((wait) => !plan.close.includes(wait.task.taskId));
    const limited =
      queued !== undefined && latest?.status === "failed"
        ? (PROVIDER_NAMES[String(queued.providerInstanceId).split(/[-_]/u)[0]!] ?? null)
        : null;
    if (settled || (open.length === 0 && landing === null && limited === null)) return null;
    const tasks = yield* Effect.forEach(open, (wait) =>
      Effect.gen(function* () {
        const childThreadId = wait.task.kind === "subagent" ? wait.task.childThreadId : undefined;
        const title = childThreadId == null ? undefined : yield* childTitle(childThreadId);
        return {
          kind: wait.task.kind,
          awaited: wait.task.awaited,
          needsUserAction: wait.task.needsUserAction,
          description: wait.task.description,
          childTitle: title,
        };
      }),
    );
    return waitReason({ tasks, landing, limitedProvider: limited });
  });

  let sweeps = 0;
  const sweep = Effect.gen(function* () {
    const attempt = <A, E, R>(name: string, work: Effect.Effect<A, E, R>) =>
      work.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.wait-liveness.step-failed", {
            step: name,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    // Turns queued behind nothing, such as one whose provider the thread has since left.
    yield* attempt("queued-runs", orchestrator.resumeQueuedRuns);
    if (sweeps % DELEGATED_RECOVERY_EVERY_SWEEPS === DELEGATED_RECOVERY_EVERY_SWEEPS - 1) {
      yield* attempt("delegated-tasks", orchestrator.recoverDelegatedTasks);
    }
    sweeps += 1;

    const landing = yield* landingPlaces.pipe(
      Effect.orElseSucceed(() => new Map<ThreadId, LandingPlace>()),
    );
    const candidates = new Set<ThreadId>([
      ...(yield* projections.getRecoveryThreadIds("open-waits")),
      // Recovery runs once at startup, so only the first sweeps can owe one of these a turn.
      ...(sweeps <= RESTART_SWEEPS ? yield* projections.getRecoveryThreadIds("restart-waits") : []),
      ...landing.keys(),
    ]);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const commandLines = yield* runningCommands.pipe(Effect.orElseSucceed(() => null));
    const reasons = new Map<ThreadId, string>();
    const budget = { wakes: WAKES_PER_SWEEP };
    const ledger = yield* ledgerThreads(now);
    for (const threadId of candidates) {
      const reason = yield* sweepThread(
        threadId,
        now,
        landing.get(threadId) ?? null,
        commandLines,
        budget,
        ledger[threadId],
      ).pipe(
        // The landing queue is shared by every T3 on this machine, so it can name a stranger.
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.wait-liveness.thread-failed", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null)),
        ),
      );
      if (reason !== null) reasons.set(threadId, reason);
    }
    yield* board.replace(reasons);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.wait-liveness.sweep-failed", {
        cause: Cause.pretty(cause),
      }),
    ),
    Effect.withSpan("WaitLivenessService.sweep"),
  );

  const start: () => Effect.Effect<void, never, Scope.Scope> = Effect.fn(
    "WaitLivenessService.start",
  )(function* () {
    if (enabled === "off") return;
    yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_EVERY)), Effect.asVoid));
  });

  return { sweep, start };
});
