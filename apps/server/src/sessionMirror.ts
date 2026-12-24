// oxlint-disable effecttsgo/node-builtin-import -- Small synchronous files shared with the machine's mirror, read the way RestartPlan reads its plan.
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { authenticateRawRouteWithScope } from "./http.ts";
import { readRestartPlan } from "./orchestration-v2/RestartPlan.ts";
import * as ThreadImportService from "./orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectService from "./project/ProjectService.ts";

/**
 * T3's part of the two-Mac tandem. The machine's mirror carries these files between the Macs:
 * t3-out.json (unsent text, open thread), t3-in.json (the other Mac's, at a move), t3-done.json (what each thread became).
 */
const MAX_THREADS = 12;
const RECENT_MS = 2 * 60 * 60_000;

export const SESSION_MIRROR_ROUTE = "/api/session-mirror";

export const UnsentMessage = Schema.Struct({
  /** Null for a new chat that has no thread yet. */
  environmentId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  text: Schema.String.check(Schema.isMaxLength(200_000)),
});
export type UnsentMessage = typeof UnsentMessage.Type;

const ThreadPlace = Schema.Struct({ environmentId: Schema.String, threadId: Schema.String });

const Report = Schema.Struct({
  drafts: Schema.Array(UnsentMessage).check(Schema.isMaxLength(200)),
  open: Schema.NullOr(ThreadPlace),
  applied: Schema.optional(Schema.Number),
});

const MovedThread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  root: Schema.optional(Schema.NullOr(Schema.String)),
  model: ModelSelection,
  mode: Schema.optional(Schema.NullOr(RuntimeMode)),
  visited: Schema.optional(Schema.NullOr(Schema.String)),
  live: Schema.Boolean,
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["user", "assistant"]),
      at: IsoDateTime,
      text: Schema.String,
    }),
  ),
});
export type MovedThread = typeof MovedThread.Type;

const MovedSession = Schema.Struct({
  version: Schema.Literal(1),
  epoch: Schema.Number,
  from: Schema.String,
  environmentId: Schema.String,
  threads: Schema.Array(Schema.Unknown),
  drafts: Schema.optional(
    Schema.Struct({
      drafts: Schema.optional(Schema.Array(UnsentMessage)),
      open: Schema.optional(Schema.NullOr(ThreadPlace)),
    }),
  ),
});
const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(MovedSession));
const decodeThread = Schema.decodeUnknownOption(MovedThread);

const Done = Schema.Struct({
  epoch: Schema.Number,
  threads: Schema.Record(Schema.String, Schema.String),
  move: Schema.Struct({
    epoch: Schema.Number,
    drafts: Schema.Array(
      Schema.Struct({ environmentId: Schema.String, threadId: Schema.String, text: Schema.String }),
    ),
    open: Schema.NullOr(ThreadPlace),
  }),
  applied: Schema.Boolean,
});
export type Done = typeof Done.Type;
const decodeDone = Schema.decodeUnknownOption(Schema.fromJsonString(Done));

export interface Moved {
  readonly epoch: number;
  readonly from: string;
  readonly environmentId: string;
  readonly threads: ReadonlyArray<MovedThread>;
  readonly drafts: ReadonlyArray<UnsentMessage>;
  readonly open: { readonly environmentId: string; readonly threadId: string } | null;
}

/** One unreadable thread is left out; it must not cost the others. */
export function parseMoved(text: string): Moved | undefined {
  const session = Option.getOrUndefined(decodeSession(text));
  if (session === undefined) return undefined;
  return {
    epoch: session.epoch,
    from: session.from,
    environmentId: session.environmentId,
    threads: session.threads.flatMap((thread) => Option.toArray(decodeThread(thread))),
    drafts: session.drafts?.drafts ?? [],
    open: session.drafts?.open ?? null,
  };
}

/** What Andrew was in the middle of, not everything: a move must not fill the sidebar with old threads. */
export function chooseThreads(moved: Moved, nowMs: number): ReadonlyArray<MovedThread> {
  const there = (place: { environmentId: string | null; threadId: string | null } | null) =>
    place?.environmentId === moved.environmentId ? place.threadId : null;
  const unsent = new Set(moved.drafts.map(there));
  const weigh = (thread: MovedThread) =>
    there(moved.open) === thread.id
      ? 4
      : unsent.has(thread.id)
        ? 3
        : thread.live
          ? 2
          : thread.visited && nowMs - Date.parse(thread.visited) < RECENT_MS
            ? 1
            : 0;
  return moved.threads
    .map((thread) => ({ thread, weight: weigh(thread) }))
    .filter(({ thread, weight }) => weight > 0 && thread.messages.length > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_THREADS)
    .map(({ thread }) => thread);
}

/** Names this exact state of the conversation: an unchanged one that moves twice stays one thread. */
export function handoffName(thread: Pick<MovedThread, "messages">): string {
  const last = thread.messages.at(-1);
  return `tandem-${NodeCrypto.createHash("sha256")
    .update(`${thread.messages.length}\n${last?.at ?? ""}\n${last?.text ?? ""}`)
    .digest("hex")
    .slice(0, 24)}`;
}

/** Where each unsent message belongs on this Mac. */
export function placeUnsent(
  moved: Moved,
  threads: Readonly<Record<string, string>>,
  here: string,
): Done["move"] {
  const place = (at: { environmentId: string | null; threadId: string | null } | null) => {
    if (!at?.environmentId || !at.threadId) return null;
    if (at.environmentId !== moved.environmentId)
      return { environmentId: at.environmentId, threadId: at.threadId };
    const threadId = threads[at.threadId];
    return threadId === undefined ? null : { environmentId: here, threadId };
  };
  return {
    epoch: moved.epoch,
    drafts: moved.drafts.flatMap((draft) => {
      const target = place(draft);
      return target === null || draft.text.trim() === "" ? [] : [{ ...target, text: draft.text }];
    }),
    open: place(moved.open),
  };
}

function folder(): string | undefined {
  // Tests on a Mac that runs the mirror must not touch its files.
  const chosen = process.env.T3CODE_SESSION_MIRROR_DIR;
  if (process.env.VITEST && !chosen) return undefined;
  const dir =
    chosen ?? NodePath.join(NodeOS.homedir(), ".local/state/estate-continuity/recovery/mirror");
  return NodeFS.existsSync(dir) ? dir : undefined;
}

function read(name: string): string | undefined {
  const dir = folder();
  if (dir === undefined) return undefined;
  try {
    return NodeFS.readFileSync(NodePath.join(dir, name), "utf8");
  } catch {
    return undefined;
  }
}

function write(name: string, value: unknown): void {
  const dir = folder();
  if (dir === undefined) return;
  const temporary = NodePath.join(dir, `.${name}.${process.pid}`);
  NodeFS.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  NodeFS.renameSync(temporary, NodePath.join(dir, name));
}

class NoFolderError extends Schema.TaggedError<NoFolderError>()("NoFolderError", {
  threadId: Schema.String,
}) {}

const readDone = (): Done | undefined => {
  const text = read("t3-done.json");
  return text === undefined ? undefined : Option.getOrUndefined(decodeDone(text));
};

/** Brings one move in. Every step names its result by content, so a restart halfway repeats nothing. */
export const bringIn = Effect.fn("sessionMirror.bringIn")(function* (moved: Moved, nowMs: number) {
  const imports = yield* ThreadImportService.ThreadImportService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const here = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
  const byRoot = new Map(shells.map((project) => [project.workspaceRoot, project.id] as const));
  const threads: Record<string, string> = {};

  const bring = Effect.fn("sessionMirror.bring")(
    function* (
      thread: Pick<MovedThread, "id" | "title" | "model" | "mode" | "messages">,
      projectId: ProjectId | undefined,
      handoffId: string,
    ) {
      const target = projectId ?? (yield* folders.ensureScratchProject).projectId;
      const result = yield* imports.importThread({
        source: {
          environmentId: EnvironmentId.make(moved.environmentId),
          threadId: ThreadId.make(thread.id),
          handoffId,
        },
        projectId: target,
        title: thread.title.trim().slice(0, 512) || "Untitled",
        modelSelection: thread.model,
        runtimeMode: thread.mode ?? "full-access",
        interactionMode: "default",
        linkOrigin: undefined,
        messages: thread.messages.slice(-2_000).map((message) => ({
          role: message.role,
          text: message.text.slice(0, 200_000),
          createdAt: message.at,
        })),
        // No folder of the other Mac exists here, so a thread without a shared project gets its own.
        ...(projectId === undefined
          ? {
              workspace: (threadId: ThreadId) =>
                folders.folderForThread({ projectId: target, threadId, text: thread.title }).pipe(
                  Effect.flatMap(
                    Option.match({
                      onNone: () => Effect.fail(new NoFolderError({ threadId })),
                      onSome: (worktreePath) =>
                        Effect.succeed({ worktreePath, branch: null, undo: Effect.void }),
                    }),
                  ),
                ),
            }
          : {}),
      });
      threads[thread.id] = result.threadId;
    },
    (effect, thread) =>
      Effect.catchCause(effect, (cause) =>
        Effect.logWarning("session-mirror.thread-not-moved", { threadId: thread.id, cause }),
      ),
  );

  for (const thread of chooseThreads(moved, nowMs)) {
    yield* bring(thread, thread.root ? byRoot.get(thread.root) : undefined, handoffName(thread));
  }
  // A message for a chat that did not exist yet gets a thread to wait in.
  const model = moved.threads[0]?.model;
  const drafts: Array<UnsentMessage> = [];
  for (const draft of moved.drafts) {
    if (draft.threadId !== null || draft.text.trim() === "" || model === undefined) {
      drafts.push(draft);
      continue;
    }
    const name = `unsent-${NodeCrypto.createHash("sha256").update(draft.text).digest("hex").slice(0, 24)}`;
    yield* bring(
      { id: name, title: "Unsent message", model, mode: null, messages: [] },
      undefined,
      name,
    );
    drafts.push({ environmentId: moved.environmentId, threadId: name, text: draft.text });
  }
  return {
    epoch: moved.epoch,
    threads,
    move: placeUnsent({ ...moved, drafts }, threads, here),
    applied: false,
  } satisfies Done;
});

/** A thread the other Mac picked up while this one was away must not run in both places. */
export const standDown = Effect.fn("sessionMirror.standDown")(function* (
  held: ReadonlyArray<string>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  for (const id of held) {
    const threadId = ThreadId.make(id);
    yield* Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return;
      yield* threads.interruptThread({
        projectId: shell.projectId,
        threadId,
        commandId: CommandId.make(`command:session-mirror:${NodeCrypto.randomUUID()}`),
        reason: "The other Mac picked this up while this one was away, and is carrying on there.",
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("session-mirror.stand-down-failed", { threadId, cause }),
      ),
    );
  }
});

const watch = Effect.gen(function* () {
  const text = read("t3-in.json");
  const moved = text === undefined ? undefined : parseMoved(text);
  if (moved !== undefined && moved.epoch > (readDone()?.epoch ?? 0)) {
    const done = yield* bringIn(moved, yield* Clock.currentTimeMillis);
    yield* Effect.sync(() => write("t3-done.json", done));
  }
  yield* standDown(readRestartPlan()?.held ?? []);
}).pipe(
  Effect.catchCause((cause) => Effect.logWarning("session-mirror.failed", { cause })),
  Effect.repeat(Schedule.spaced("2 seconds")),
);

export const layerWatch = Layer.effectDiscard(Effect.forkScoped(watch));

export const layerRoute = HttpRouter.add(
  "POST",
  SESSION_MIRROR_ROUTE,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const report = yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Report)),
      Effect.option,
    );
    if (Option.isNone(report)) return HttpServerResponse.text("Bad Request", { status: 400 });
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.sync(() => {
      const { applied, ...unsent } = report.value;
      write("t3-out.json", { at: now / 1_000, ...unsent });
      const done = readDone();
      if (done !== undefined && !done.applied && applied === done.epoch)
        write("t3-done.json", { ...done, applied: true });
      const waiting = done !== undefined && !done.applied && applied !== done.epoch;
      return HttpServerResponse.jsonUnsafe(
        { move: waiting ? done.move : null },
        { headers: { "cache-control": "no-store" } },
      );
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);
