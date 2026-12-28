import {
  CommandId,
  MessageId,
  TurnItemId,
  EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isMovedThreadId,
  linkOriginIsFenced,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type ReviewedThreadMove,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import { ServerProvider } from "@t3tools/contracts/server";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { matchCredential } from "@t3tools/shared/promptUpgradeGuard";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { EnvironmentHandoffDrainResult } from "@t3tools/contracts/environmentHttp";
import type {
  ThreadHandoffOption,
  ThreadHandoffProjectChoice,
  ThreadMoveSource,
} from "@t3tools/contracts/rpc";
import { normalizeRepoRelativeText, threadLocalTieReason } from "@t3tools/shared/workPlacement";
import * as EstatePlacement from "../../placement/EstatePlacementService.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { upstreamFamily } from "@t3tools/shared/fallbackRoutes";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { TurnRouter, type TurnRouterParts } from "../../orchestration-v2/TurnRouter.ts";
import {
  cloudAccount,
  cloudRetryDelay,
  CLOUD_PROVIDER_WAIT_MESSAGE,
  CloudProviderUnverifiedError,
  makeCloudWake,
  OVERFLOW_PROMPT_LIMIT,
  overflowMustStayLocal,
} from "../../placement/CloudOverflow.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { UPLOAD_OWNER_REFUSAL } from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Follow the latest user instruction, verify the current files on disk, and ignore superseded earlier plans. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and files. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments that can accept the move. */
    readonly options: (
      threadId: ThreadId,
      inspectSource?: boolean | undefined,
    ) => Effect.Effect<
      {
        readonly options: ReadonlyArray<ThreadHandoffOption>;
        readonly scratch: boolean;
        readonly source?: ThreadMoveSource;
      },
      ThreadHandoffError
    >;
    /**
     * Shows a card in the calling agent's thread asking its user to move it. Nothing moves
     * until a client answers with `start`; `environmentId` is a suggestion the user may change.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly environmentId?: EnvironmentId; readonly label?: string },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and while the asking turn still runs the thread moves once it ends. Returns the
     * state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      readonly reviewedMove?: ReviewedThreadMove;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * clears a failed one, so its notice closes on every client.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Moves eligible between-turn threads off this host before an update restart.
     * Leaves mid-turn, pending-approval, subagent, terminal-bound, and local-file-tied threads put.
     */
    readonly drainEligible: () => Effect.Effect<EnvironmentHandoffDrainResult>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const stillFenced = (threadId: ThreadId) =>
  isMovedThreadId(threadId)
    ? "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."
    : "This thread was started over a limited link, so it cannot move to another machine.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group or pin, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

// Older peers returned invalid_request for conflicts that prove the thread already landed.
const ALREADY_IMPORTED_REFUSAL = /^This handoff was already imported /;
const NOT_PENDING = "The file must be a pending upload from t3_attachment_prepare_upload.";

const isLegacyWorkspaceRefusal = (message: string) =>
  message === "Only the caller that prepared a pending upload can import it." ||
  message === "The upload was not found. Upload it again." ||
  message === NOT_PENDING ||
  message === "The No project folder could not be unpacked safely." ||
  message ===
    "The destination cannot preserve all file names in this folder. Check for names that differ only by case." ||
  message ===
    "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again." ||
  message.endsWith(
    " is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.",
  ) ||
  message.endsWith(
    " here has commits the handed-off work lacks. Reconcile the branches, then hand off again.",
  );

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "scratch")
      ? "Update T3 Code on the other machine before moving a No project thread."
      : refusesArgument(cause, "subagentBranches")
        ? "Update T3 Code on the other machine before moving a thread with subagent branches."
        : cause.message,
    cause,
  });

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const crypto = yield* Digest.Digest;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const router = yield* TurnRouter;
  const placement = Option.getOrUndefined(
    yield* Effect.serviceOption(EstatePlacement.EstatePlacementService),
  );
  const terminals = Option.getOrUndefined(
    yield* Effect.serviceOption(TerminalManager.TerminalManager),
  );
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const wakeCloud = makeCloudWake((url) =>
    HttpClient.withScope(httpClient)
      .post(url)
      .pipe(
        Effect.map((response) => response.status >= 200 && response.status < 300),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.orElseSucceed(() => false),
        Effect.scoped,
      ),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const setHandoff = (
    threadId: ThreadId,
    expected: HandoffState | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    /** The move a clear ends, so clearing a later one is its own command. */
    clearing?: string,
    acceptRequestId?: TurnItemId,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
        ),
        threadId,
        expected,
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /**
   * Ends a move as failed. An agent whose request the user accepted ended its turn to wait for
   * the move, so it is woken with the reason, as a link request's answer wakes its agent.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
  ) {
    yield* setHandoff(threadId, expected, failed, "failed");
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const asked = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (!asked || records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `The user accepted moving this thread to ${failed.label}, but the move failed: ${failed.lastError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    includeProject = false,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey;
    if (key === undefined) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
      } as const;
    }
    const matchesById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<
          ThreadHandoffProjectChoice & {
            readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
          }
        >;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const { id, title, workspaceRoot, repositoryIdentity } of page.projects) {
        if (repositoryIdentity?.canonicalKey === key) {
          matchesById.set(id, { id, title, workspaceRoot });
        }
      }
      cursor = page.nextCursor;
    }
    const matches = [...matchesById.values()];
    const matchedProject = matches.length === 1 ? matches[0] : undefined;
    if (matchedProject !== undefined)
      return {
        projectId: matchedProject.id,
        ...(includeProject ? { matchedProject } : {}),
        reason: null,
      } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${key}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  /** Hydrate a missing repository on the destination read-only from its configured remote. */
  const hydrateRemoteProject = Effect.fn("ThreadHandoff.hydrateRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    project: { readonly title: string; readonly workspaceRoot: string },
    branch: string | null,
  ) {
    const remoteUrl = yield* git.readBaseRemoteUrl(project.workspaceRoot, branch);
    if (!remoteUrl || !/^(?:https?:\/\/|git@|ssh:\/\/)/.test(remoteUrl)) {
      return null;
    }
    const repoName =
      path.basename(project.workspaceRoot).replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";
    // Ask the destination for its home/base directory via existing project listing if available;
    // fall back to `~/Projects/<repoName>` resolved by the peer's clone handler.
    const existingPage = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 10, cursor: 0 })
      .pipe(Effect.orElseSucceed(() => null));
    const sampleRoot = existingPage?.projects.find(
      (p) => !p.workspaceRoot.endsWith("/.t3/scratch"),
    )?.workspaceRoot;
    const baseDir = sampleRoot ? path.dirname(sampleRoot) : "~/Projects";
    const destinationPath = `${baseDir.replace(/\/+$/, "")}/${repoName}`;
    const cloned = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_project_clone, environmentId, {
        remoteUrl,
        destinationPath,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!cloned) return null;
    const created = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_project_create, environmentId, {
        title: project.title,
        workspaceRoot: cloned.cwd,
      })
      .pipe(Effect.orElseSucceed(() => null));
    return created?.id ?? null;
  });

  /** A scratch folder that has become a Git checkout still moves with its history. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    thread: OrchestrationV2AppThread,
    requested: ProjectId | undefined,
  ) {
    if (
      thread.worktreePath !== null &&
      (yield* managedFolders.isScratchProject(thread.projectId)) &&
      !(yield* git.canPack(thread.worktreePath))
    )
      return undefined;
    if (requested !== undefined) return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, thread.projectId);
    if (match.projectId !== null) return match.projectId;
    // If no project on the destination matches yet, hydrate read-only from the repo's remote
    // so unfinished local commits and edits stay strictly inside the estate bundle.
    const here = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (here && (!("projectChoices" in match) || (match.projectChoices?.length ?? 0) === 0)) {
      const hydratedId = yield* hydrateRemoteProject(scope, environmentId, here, thread.branch);
      if (hydratedId !== null) return hydratedId;
    }
    return yield* new ThreadHandoffError({ reason: "project_required", message: match.reason });
  });

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, [...sections, ...missing, ...inventory]);
  };

  const conversation = (
    threadId: ThreadId,
    reports: ReadonlyArray<string>,
    reviewed: boolean,
    sourceCheckoutRoot?: string | null | undefined,
    excludedMessageId?: MessageId,
  ) =>
    threads
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 2_000,
      })
      .pipe(
        Effect.flatMap((records) =>
          DateTime.now.pipe(
            Effect.map((now) => {
              const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
                role: "assistant",
                text: normalizeRepoRelativeText(text, sourceCheckoutRoot),
                createdAt: DateTime.formatIso(now),
              }));
              const messages: Array<OrchestratorMcpImportedMessage> = [];
              let bytes = chunks.reduce(
                (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
                0,
              );
              for (const message of records.messages.toReversed()) {
                if (messages.length + chunks.length === 2_000) break;
                if (
                  message.id === excludedMessageId ||
                  message.streaming ||
                  message.notification !== undefined ||
                  message.delegatedCompletion !== undefined ||
                  message.text.trim() === ""
                )
                  continue;
                const records = reviewed
                  ? message.context?.records.filter(
                      ({ kind }) => kind !== "file" && kind !== "image",
                    )
                  : undefined;
                const imported = {
                  role: message.role === "user" ? ("user" as const) : ("assistant" as const),
                  ...(records?.length ? { context: { version: 1 as const, records } } : {}),
                  text: normalizeRepoRelativeText(message.text, sourceCheckoutRoot).slice(
                    0,
                    200_000,
                  ),
                  createdAt: DateTime.formatIso(message.createdAt),
                };
                bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
                if (bytes > 4 * 1024 * 1024) break;
                messages.push(imported);
              }
              if (chunks.length > 0) {
                // Both import budgets favor recent messages. Keep the last exchange after the reports.
                const user = messages.findIndex((message) => message.role === "user");
                const assistant = messages.findIndex((message) => message.role === "assistant");
                messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
              }
              return messages.reverse();
            }),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
              cause,
            }),
        ),
      );

  /** Uploads the bundle there through its signed upload route. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    packed: Pick<HandoffGit.HandoffPackage, "bundlePath" | "bundleBytes"> & {
      readonly snapshot?: string;
    },
    beforeSend?: (attachmentId: string) => Effect.Effect<void, ThreadHandoffError>,
  ) {
    const mimeType =
      packed.snapshot === undefined ? "application/x-tar" : "application/x-git-bundle";
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: {
          type: "file",
          name:
            packed.snapshot === undefined
              ? "scratch.tar"
              : `${packed.snapshot.slice(0, 12)}.bundle`,
          mimeType,
          sizeBytes: packed.bundleBytes,
        },
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const bytes = yield* fileSystem.readFile(packed.bundlePath).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The bundle could not be read.",
            cause,
          }),
      ),
    );
    if (beforeSend) yield* beforeSend(prepared.attachmentId);
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
        ),
      )
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return prepared.attachmentId;
  });

  const trackedFoldersForMove = Effect.fn("ThreadHandoff.trackedFoldersForMove")(function* (
    thread: OrchestrationV2AppThread,
    project:
      | {
          readonly workspaceRoot: string;
          readonly trackedFolders?:
            | Parameters<typeof projectFolders>[0]["trackedFolders"]
            | undefined;
        }
      | undefined,
    cwd: string | undefined,
  ) {
    const taskFolder =
      thread.worktreePath === null
        ? null
        : yield* taskFolders
            .find(thread.worktreePath)
            .pipe(
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
              ),
            );
    if (taskFolder !== null)
      return taskFolder.repositories.map(({ worktreePath, name }) => ({
        path: worktreePath,
        name,
      }));
    if (project === undefined || cwd !== project.workspaceRoot) return [];
    return yield* projectFolders({
      workspaceRoot: project.workspaceRoot,
      trackedFolders: project.trackedFolders ?? [],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;
  // Subagent snapshot commits belong to a particular upload. Repacking can change their ids.
  interface Recovery {
    readonly handoffId: string;
    upload?: {
      readonly bundle: NonNullable<Departing["sentBundle"]>;
      readonly extras: ReadonlyArray<HandoffGit.HandoffExtra>;
      readonly lfs: boolean;
    };
  }
  const recovering = new Map<ThreadId, Recovery>();
  const readOverflow = Effect.fn("ThreadHandoff.readOverflow")(function* (
    threadId: ThreadId,
    overflow: NonNullable<Departing["overflow"]>,
    review: ReviewedThreadMove | undefined,
  ) {
    const { runs, messages } = yield* threads
      .getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [overflow.runId],
        messageRunIds: [overflow.runId],
        messageRoles: ["user"],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The queued cloud turn could not be read.",
              cause,
            }),
        ),
      );
    const run = runs.find(
      (candidate) => candidate.id === overflow.runId && candidate.status === "queued",
    );
    const message = messages.find((candidate) => candidate.id === run?.userMessageId);
    if (
      run === undefined ||
      review === undefined ||
      run.providerInstanceId !== review.modelSelection.instanceId ||
      !modelSelectionsEqual(run.modelSelection, review.modelSelection) ||
      (run.cloudOverflowAccount !== undefined && run.cloudOverflowAccount !== review.account) ||
      message === undefined ||
      (message.creationSource !== "web" && message.creationSource !== "mobile")
    ) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "The queued cloud turn or its exact provider selection is unavailable.",
      });
    }
    return {
      commandId: overflow.commandId,
      messageId: message.id,
      repositoryIdentity: overflow.repositoryIdentity,
      text: message.text,
      creationSource: message.creationSource,
    } satisfies NonNullable<OrchestratorMcpThreadImportInput["overflow"]>;
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Departing,
  ) {
    const threadId = thread.id;
    const overflow =
      handoff.overflow === undefined
        ? undefined
        : yield* readOverflow(threadId, handoff.overflow, handoff.reviewedMove);
    const previous = recovering.get(threadId);
    const recovery: Recovery =
      previous?.handoffId === handoff.handoffId ? previous : { handoffId: handoff.handoffId };
    const stopRecovering = () => {
      if (recovering.get(threadId) === recovery) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    if (uncertain) recovering.set(threadId, recovery);
    const scope = scopeFor(thread);
    let replaceBundle = false;
    const attempt = Effect.gen(function* () {
      const projectId =
        handoff.sentScratch !== undefined
          ? undefined
          : (handoff.projectId ??
            (yield* remoteProject(scope, handoff.environmentId, thread, undefined)));
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const trackedFolders =
        projectId === undefined || handoff.confirmingImport === true
          ? []
          : yield* trackedFoldersForMove(thread, project, cwd);
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threadId);
      const checkouts = new Map<string, string>();
      for (const { child } of subagents.listed.toReversed()) {
        if (
          child?.worktreePath != null &&
          child.worktreePath !== cwd &&
          !checkouts.has(child.worktreePath)
        ) {
          checkouts.set(
            child.worktreePath,
            movedBranch(handoff.handoffId, checkouts.size, child.branch),
          );
        }
      }
      const requested = [
        ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
        ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
      ];
      // The saved bundle can outlive its checkout. Only extra branches need commit ids
      // missing from the saved state. Confirm those moves before rebuilding their bundle.
      const saved = replaceBundle || recovery.upload ? undefined : handoff.sentBundle;
      const confirmOnly = saved !== undefined && requested.length > 0;
      let scratch = handoff.sentScratch;
      const uploadScratch = Effect.gen(function* () {
        if (!project) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The No project folder is unavailable.",
          });
        }
        const archive = yield* HandoffScratch.pack(
          project.workspaceRoot,
          thread.worktreePath,
          tempDir,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Remember a replacement before POST. Shutdown can lose the reply to a stored archive.
        return yield* upload(
          scope,
          handoff.environmentId,
          archive,
          scratch === undefined
            ? undefined
            : (sentScratch) =>
                setHandoff(
                  threadId,
                  "departing",
                  { ...handoff, confirmingImport: true, sentScratch },
                  `replace-scratch:${sentScratch}`,
                ).pipe(Effect.uninterruptible),
        );
      });
      if (projectId === undefined && scratch === undefined) {
        scratch = yield* uploadScratch;
      }
      if (replaceBundle && cwd === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The checkout for this move is unavailable.",
        });
      }
      const packed =
        projectId === undefined || cwd === undefined || saved || recovery.upload
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: overflow === undefined ? requested : [],
                requireClean: overflow !== undefined,
              })
              .pipe(
                // A folder outside git is refused too: moving only the conversation leaves its files behind.
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      if (packed !== undefined) {
        if (
          overflow !== undefined &&
          handoff.sentBundle !== undefined &&
          packed.tip !== handoff.sentBundle.tip
        ) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The source checkout changed while confirming its cloud turn.",
          });
        }
        if (replaceBundle) uncertain = true;
        const attachmentId = yield* upload(scope, handoff.environmentId, packed);
        const { branch, tip, snapshot, extras, lfs } = packed;
        recovery.upload = { bundle: { attachmentId, branch, tip, snapshot }, extras, lfs };
      }
      // Save a reusable replacement before import, even on a retry of a failed state write.
      // Bundles with extra branches still need their in-memory snapshot ids.
      if (
        handoff.confirmingImport &&
        recovery.upload?.extras.length === 0 &&
        recovery.upload.bundle.attachmentId !== handoff.sentBundle?.attachmentId
      ) {
        yield* setHandoff(
          threadId,
          "departing",
          { ...handoff, sentBundle: recovery.upload.bundle },
          `replace-bundle:${recovery.upload.bundle.attachmentId}`,
        ).pipe(Effect.uninterruptible);
      }
      const bundle =
        recovery.upload?.bundle ??
        (confirmOnly ? { ...saved, attachmentId: "confirm-only" } : saved);
      const extras = recovery.upload?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        handoff.continuationPrompt ??
        (bundle === undefined && scratch === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const lfsNotice = saved
        ? ` If the moved checkout or its subagent branches contain Git LFS pointers, follow this guidance. ${LFS_DOWNLOAD_GUIDANCE}`
        : recovery.upload?.lfs
          ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : extras.some((extra) => extra.commit !== null && extra.lfs)
            ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
            : "";
      const importArgs = {
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        ...(scratch === undefined ? { projectId } : {}),
        title: thread.title,
        modelSelection: handoff.reviewedMove?.modelSelection ?? thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        messages: yield* conversation(
          threadId,
          [
            ...subagentReports(subagents, extras),
            ...(handoff.reviewedMove && lfsNotice ? [lfsNotice.trim()] : []),
          ],
          handoff.reviewedMove !== undefined,
          cwd,
          overflow?.messageId,
        ),
        ...(overflow === undefined ? {} : { overflow }),
        ...(handoff.reviewedMove === undefined
          ? { continuationPrompt: continuation.slice(0, 120_000 - lfsNotice.length) + lfsNotice }
          : {
              reviewedMove: {
                account: handoff.reviewedMove.account,
                ...(handoff.reviewedMove.draftText === undefined
                  ? {}
                  : { draftText: handoff.reviewedMove.draftText }),
              },
            }),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      };
      const placement: Pick<OrchestratorMcpThreadImportInput, "group" | "pin"> = {
        ...(thread.group ? { group: thread.group } : {}),
        ...(thread.pinnedAt
          ? { pin: { pinnedAt: thread.pinnedAt, orderKey: thread.pinOrderKey ?? null } }
          : {}),
      };
      const importWith = (args: typeof importArgs & typeof placement) =>
        Effect.suspend(() =>
          forwarding.call(
            scope,
            ProjectToolkit.tools.t3_thread_import,
            handoff.environmentId,
            scratch === undefined ? args : { ...args, scratch },
          ),
        );
      const sendImport = importWith({ ...importArgs, ...placement }).pipe(
        Effect.catchIf(
          (error) =>
            (refusesArgument(error, "group") || refusesArgument(error, "pin")) &&
            !refusesArgument(error, "subagentBranches"),
          (error) => {
            const { group, pin } = placement;
            return importWith({
              ...importArgs,
              ...(group && !refusesArgument(error, "group") ? { group } : {}),
              ...(pin && !refusesArgument(error, "pin") ? { pin } : {}),
            });
          },
        ),
      );
      // Older importers treated a failed shell lookup as absence. Their workspace
      // refusals need an independent read of this exact move before releasing the source.
      const importThere = sendImport.pipe(
        Effect.catchIf(
          (failure) =>
            overflow === undefined &&
            handoff.confirmingImport === true &&
            failure.code === "invalid_request" &&
            !ALREADY_IMPORTED_REFUSAL.test(failure.message),
          (failure) =>
            Effect.gen(function* () {
              // Git and submodule failures have variable messages. A non-pending id
              // can confirm an import but cannot prepare a new checkout.
              if (!isLegacyWorkspaceRefusal(failure.message)) {
                if (!bundle) return yield* failure;
                const probe = yield* Effect.result(
                  importWith({
                    ...importArgs,
                    bundle: { ...bundle, attachmentId: "confirm-only" },
                  }),
                );
                if (probe._tag === "Success") return probe.success;
                if (
                  probe.failure.code !== "invalid_request" ||
                  probe.failure.message !== NOT_PENDING
                )
                  return yield* failure;
              }
              const id = yield* importedThreadId(crypto, importArgs.source);
              const read = yield* Effect.result(
                forwarding.readThread(scope, handoff.environmentId, {
                  threadId: id,
                  limit: 1,
                  runLimit: 1,
                }),
              );
              const missing =
                read._tag === "Failure" &&
                read.failure.code === "thread_not_found" &&
                read.failure.message === `Thread ${id} is no longer available.`;
              return yield* new OrchestratorMcpFailure({
                code: missing ? "thread_not_found" : "orchestration_error",
                message: failure.message,
              });
            }),
        ),
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
            ...(scratch === undefined ? {} : { sentScratch: scratch }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, recovery))),
          Effect.uninterruptible,
        );
      }
      let reply = yield* Effect.result(importThere);
      // The receiver forgets pending upload owners on restart. A lost reply alone
      // must still confirm the saved upload, even when the source folder is gone.
      if (
        scratch !== undefined &&
        reply._tag === "Failure" &&
        (reply.failure.code === "invalid_request" || reply.failure.code === "thread_not_found") &&
        reply.failure.message === UPLOAD_OWNER_REFUSAL
      ) {
        // The replacement command is durable even if its import reply never arrived.
        const replaced = yield* receipts
          .getByCommandId(
            CommandId.make(
              `command:handoff:${threadId}:${handoff.handoffId}:replace-scratch:${scratch}`,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
            ),
          );
        const missing = reply.failure.code === "thread_not_found";
        if (Option.isSome(replaced)) {
          uncertain = !missing;
          return yield* fromRemote(reply.failure);
        }
        const replacement = yield* Effect.result(uploadScratch);
        if (replacement._tag === "Failure") {
          uncertain = handoff.confirmingImport === true && !missing;
          return yield* replacement.failure;
        }
        scratch = replacement.success;
        reply = yield* Effect.result(importThere);
      }
      if (reply._tag === "Success") return reply.success;
      if (overflow !== undefined && reply.failure.code === "provider_unavailable") {
        // The import may already be in flight. Keep the fence while reporting why it cannot finish.
        const current = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          current?.handoff?.state === "departing" &&
          current.handoff.handoffId === handoff.handoffId &&
          current.handoff.lastError !== CLOUD_PROVIDER_WAIT_MESSAGE
        ) {
          yield* setHandoff(
            threadId,
            "departing",
            { ...current.handoff, lastError: CLOUD_PROVIDER_WAIT_MESSAGE },
            "cloud-provider-unavailable",
          );
        }
      }
      if (
        bundle !== undefined &&
        (reply.failure.code === "thread_not_found" || reply.failure.code === "invalid_request") &&
        (confirmOnly
          ? reply.failure.message ===
            "The file must be a pending upload from t3_attachment_prepare_upload."
          : reply.failure.message === UPLOAD_OWNER_REFUSAL ||
            reply.failure.message === "The upload was not found. Upload it again.")
      ) {
        delete recovery.upload;
        // Only a confirmed miss lets a missing checkout end the move. A second
        // lost upload stays scheduled until the next sweep.
        uncertain =
          replaceBundle || !handoff.confirmingImport || reply.failure.code !== "thread_not_found";
        replaceBundle = true;
        return yield* fromRemote(reply.failure);
      }
      if (reply.failure.code !== "orchestration_error") {
        // On retry even a peer's invalid_request can precede the import lookup.
        uncertain =
          ALREADY_IMPORTED_REFUSAL.test(reply.failure.message) ||
          (handoff.confirmingImport === true && reply.failure.code !== "thread_not_found");
        return yield* fromRemote(reply.failure);
      }
      uncertain = true;
      return yield* importThere.pipe(Effect.mapError(() => fromRemote(reply.failure)));
    }).pipe(Effect.scoped, Effect.result);
    let result = yield* attempt;
    // Replace once per sweep. On the initial send the next sweep must read the persisted fence.
    if (replaceBundle && handoff.confirmingImport) {
      result = yield* attempt;
    }
    if (result._tag === "Failure") {
      if (uncertain || overflow !== undefined) return yield* result.failure;
      yield* failMove(threadId, "departing", {
        state: "failed",
        handoffId: handoff.handoffId,
        environmentId: handoff.environmentId,
        label: handoff.label,
        lastError: result.failure.message,
      });
      stopRecovering();
      return yield* result.failure;
    }
    if (
      overflow !== undefined &&
      (result.success.acceptedCommandId !== overflow.commandId ||
        result.success.runId === null ||
        result.success.projectId !== handoff.projectId ||
        result.success.threadId !==
          (yield* importedThreadId(crypto, {
            environmentId: hereId,
            threadId,
            handoffId: handoff.handoffId,
          })))
    ) {
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: "The cloud has not acknowledged this command ID.",
      });
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(threadId, "departing", departed, "departed");
    if (overflow !== undefined) {
      yield* Effect.logInfo("cloud-overflow.acknowledged", {
        commandId: overflow.commandId,
        environmentId: handoff.environmentId,
        threadId: departed.threadId,
        runId: result.success.runId,
      });
    }
    stopRecovering();
    // Retire the departed isolated linked worktree into the shared hygiene ledger so
    // retired checkouts stop consuming disk and round-trip moves never collide on the branch.
    // Never touch a primary/shared checkout (worktreePath === null or === workspaceRoot).
    const departedBundle = recovery.upload?.bundle ?? handoff.sentBundle;
    if (thread.worktreePath !== null && departedBundle !== undefined) {
      yield* projects.getById(thread.projectId).pipe(
        Effect.flatMap((maybeProject) => {
          const proj = Option.getOrUndefined(maybeProject);
          if (!proj || thread.worktreePath === null || thread.worktreePath === proj.workspaceRoot) {
            return Effect.void;
          }
          return git
            .retireWorktree({
              worktreePath: thread.worktreePath,
              primaryRepoRoot: proj.workspaceRoot,
              handoffId: handoff.handoffId,
              destinationEnvironmentId: handoff.environmentId,
              destinationThreadId: result.success.threadId,
              expectedTip: departedBundle.tip,
              branch: departedBundle.branch,
            })
            .pipe(Effect.asVoid);
        }),
        Effect.ignore,
      );
    }
    // Either upload may have landed before a reply was lost. Only now can we discard the other.
    const original = handoff.sentBundle?.attachmentId;
    const rebuilt = recovery.upload?.bundle.attachmentId;
    if (original && rebuilt && original !== rebuilt) {
      for (const attachmentId of result.success.created ? [original] : [original, rebuilt]) {
        yield* forwarding
          .call(scope, AttachmentToolkit.tools.t3_attachment_discard, handoff.environmentId, {
            attachmentId,
          })
          .pipe(Effect.ignore, Effect.forkIn(handoffs));
      }
    }
    return departed;
  });

  const overflowRetries = new Map<
    ThreadId,
    {
      readonly handoffId: string;
      readonly attempt: number;
      readonly retryAt: number;
      readonly inspected: boolean;
    }
  >();
  const isServerProvider = Schema.is(ServerProvider);

  const planOverflow: NonNullable<TurnRouterParts["planOverflow"]> = Effect.fn(
    "ThreadHandoff.planOverflow",
  )(
    function* (command) {
      if (placement === undefined || links.disabled !== undefined) return undefined;
      const fromClient = command.creationSource === "web" || command.creationSource === "mobile";
      const message = command.type === "thread.create" ? command.initialMessage : command;
      if (
        command.createdBy !== "user" ||
        !fromClient ||
        message === undefined ||
        message.text.trim() === "" ||
        message.text.length > OVERFLOW_PROMPT_LIMIT ||
        isSlashCommand(message) ||
        overflowMustStayLocal(message.text) ||
        message.attachments.length > 0 ||
        (message.context?.records.length ?? 0) > 0 ||
        message.context?.guest !== undefined ||
        message.scheduledTaskId !== undefined ||
        message.senderThreadId !== undefined ||
        message.linkedSender !== undefined ||
        message.outputSchema !== undefined
      )
        return undefined;
      if (command.type === "thread.create") {
        if (
          command.worktreePath != null ||
          command.linkOrigin !== undefined ||
          command.toolOverrides !== undefined ||
          command.delegatedFrom !== undefined ||
          command.importedNativeThread !== undefined ||
          (command.initialMessage?.workspaceStrategy !== undefined &&
            command.initialMessage.workspaceStrategy.type !== "root")
        )
          return undefined;
      } else if (
        command.dispatchMode.type === "steer_active" ||
        command.dispatchMode.type === "restart_active" ||
        (command.dispatchMode.type === "defer_start" &&
          command.dispatchMode.workspaceStrategy?.type !== "root") ||
        command.explicitQueue === true ||
        command.freshContext === true ||
        command.guestMessageId !== undefined ||
        command.sourcePlanRef !== undefined ||
        command.manualContinuationOfRunId !== undefined ||
        command.restartContinuationOfRunId !== undefined ||
        command.usageLimitContinuationOfRunId !== undefined
      )
        return undefined;

      const { cloudOverflow } = yield* placement.loadPolicy();
      if (
        cloudOverflow?.environmentId == null ||
        cloudOverflow.environmentId === hereId ||
        cloudOverflow.repositories.length === 0 ||
        !(yield* placement.localStarved())
      )
        return undefined;
      const environmentId = EnvironmentId.make(cloudOverflow.environmentId);
      const link = yield* links.get(environmentId).pipe(Effect.map(Option.getOrUndefined));
      if (
        link === undefined ||
        link.access === "read-only" ||
        DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)
      )
        return undefined;

      const thread =
        command.type === "thread.create" ? null : yield* threads.getThreadShell(command.threadId);
      if (
        command.type === "message.dispatch" &&
        (thread === null ||
          thread.activeRunId !== null ||
          thread.worktreePath !== null ||
          thread.linkOrigin !== undefined ||
          thread.delegatedFrom !== undefined ||
          thread.lineage.parentThreadId !== null ||
          thread.handoff?.state === "departing" ||
          thread.handoff?.state === "departed")
      )
        return undefined;
      const projectId = command.type === "thread.create" ? command.projectId : thread?.projectId;
      const mode = command.type === "thread.create" ? command.runtimeMode : thread?.runtimeMode;
      const selection = command.modelSelection ?? thread?.modelSelection;
      if (
        projectId === undefined ||
        selection === undefined ||
        mode === undefined ||
        runtimeModeRank(mode) > runtimeModeRank(link.access)
      ) {
        return undefined;
      }
      const project = yield* projects.getById(projectId).pipe(Effect.map(Option.getOrUndefined));
      if (
        project === undefined ||
        project.archivedAt != null ||
        (yield* managedFolders.isScratchProject(projectId))
      ) {
        return undefined;
      }
      const repository =
        project.repositoryIdentity ?? (yield* repositoryIdentities.resolve(project.workspaceRoot));
      if (repository === null || !cloudOverflow.repositories.includes(repository.canonicalKey)) {
        return undefined;
      }
      const account = yield* placement.overflowAccount(selection);
      if (account === null) {
        return yield* new CloudProviderUnverifiedError();
      }
      return {
        environmentId,
        label: link.label,
        repositoryIdentity: repository.canonicalKey,
        account,
        selection,
      };
    },
    Effect.catchIf(
      (error) => error._tag !== "CloudProviderUnverifiedError",
      () => Effect.undefined,
    ),
  );

  const probeOverflow = Effect.fn("ThreadHandoff.probeOverflow")(function* (
    environmentId: EnvironmentId,
  ) {
    const reply = yield* links
      .resolve(environmentId)
      .pipe(Effect.timeoutOption("6 seconds"), Effect.result);
    if (reply._tag === "Failure" && reply.failure.reason !== "unreachable") {
      return { state: "refused" } as const;
    }
    if (reply._tag === "Failure" || Option.isNone(reply.success)) {
      const url = yield* placement?.cloudWakeUrl(environmentId) ?? Effect.succeed(null);
      if (url !== null) yield* wakeCloud(environmentId, url);
      return { state: "offline" } as const;
    }
    return { state: "online", link: reply.success.value } as const;
  });

  const prepareOverflow = Effect.fn("ThreadHandoff.prepareOverflow")(
    function* (
      thread: OrchestrationV2AppThread,
      handoff: Departing & { readonly overflow: NonNullable<Departing["overflow"]> },
      inspected: boolean,
    ) {
      const refuse = (lastError: string) =>
        setHandoff(
          thread.id,
          "departing",
          {
            state: "failed",
            handoffId: handoff.handoffId,
            environmentId: handoff.environmentId,
            label: handoff.label,
            lastError,
          },
          "failed",
        ).pipe(
          Effect.tap(() =>
            Effect.logInfo("cloud-overflow.released-locally", {
              commandId: handoff.overflow.commandId,
              reason: lastError,
            }),
          ),
        );
      const now = yield* Clock.currentTimeMillis;
      const policy = yield* placement?.loadPolicy() ?? Effect.undefined;
      const configured = policy?.cloudOverflow;
      if (
        placement === undefined ||
        configured?.environmentId !== handoff.environmentId ||
        !configured.repositories.includes(handoff.overflow.repositoryIdentity) ||
        now >= handoff.overflow.deadline
      ) {
        yield* refuse(
          "Cloud overflow ended before the turn was handed over. The turn will run here.",
        );
        return null;
      }
      const link = yield* links.get(handoff.environmentId).pipe(Effect.map(Option.getOrUndefined));
      if (
        link === undefined ||
        link.access === "read-only" ||
        DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now) ||
        runtimeModeRank(thread.runtimeMode) > runtimeModeRank(link.access)
      ) {
        yield* refuse("The cloud link can no longer run this turn. The turn will run here.");
        return null;
      }
      const checkCheckout = Effect.gen(function* () {
        if (
          thread.worktreePath !== null ||
          thread.guestShare !== undefined ||
          (thread.movedSubagentBranches?.length ?? 0) > 0 ||
          thread.toolOverrides !== undefined ||
          (yield* subagentsStillWork(thread.id)) ||
          (terminals !== undefined &&
            (yield* terminals.hasActiveSubprocess({ threadId: thread.id })))
        )
          return false;
        const project = yield* projects
          .getById(thread.projectId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (project === undefined || project.archivedAt != null) return false;
        const cwd = project.workspaceRoot;
        const repository = yield* repositoryIdentities.resolve(cwd);
        if (repository?.canonicalKey !== handoff.overflow.repositoryIdentity) return false;
        const folders = yield* trackedFoldersForMove(thread, project, cwd);
        if (folders.length > 0 || !(yield* git.canPack(cwd))) return false;
        const inspection = yield* git.inspectSource(cwd, folders);
        const { messages } = yield* threads.getThreadRecords(thread.id, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: 2_000,
        });
        return (
          !messages.some(({ role, text }) =>
            role === "user" ? overflowMustStayLocal(text) : matchCredential(text) !== null,
          ) &&
          !inspection.moreChangedPaths &&
          !inspection.moreIgnoredPaths &&
          inspection.changedPaths.length === 0 &&
          (thread.branch === null || thread.branch === inspection.branch) &&
          threadLocalTieReason({
            isActiveTurn: false,
            sourceLabel: "this host",
            sourceInspection: { cwd, ...inspection },
          }) === null
        );
      });
      if (!inspected && !(yield* checkCheckout.pipe(Effect.orElseSucceed(() => false)))) {
        yield* refuse("This checkout must stay on the source host. The turn will run here.");
        return null;
      }

      const peer = yield* probeOverflow(handoff.environmentId);
      if (peer.state === "refused") {
        yield* refuse("The cloud link could not be used. The turn will run here.");
        return null;
      }
      if (peer.state === "offline") return { inspected: true } as const;
      const snapshot = yield* placement.fetchPeerHostSnapshot(handoff.environmentId, peer.link);
      if (snapshot === null || snapshot.draining || snapshot.cloudOverflow?.available === false) {
        return { inspected: true } as const;
      }
      const review = handoff.reviewedMove;
      if (
        snapshot.cloudOverflow?.available !== true ||
        review === undefined ||
        cloudAccount(snapshot.providers.filter(isServerProvider), review.modelSelection) !==
          review.account
      ) {
        yield* refuse(
          "The cloud cannot run the exact provider account for this turn. The turn will run here.",
        );
        return null;
      }
      const target = yield* inspectRemoteProject(
        scopeFor(thread),
        handoff.environmentId,
        thread.projectId,
      ).pipe(Effect.option);
      if (Option.isNone(target)) return { inspected: true } as const;
      if (
        target.value.projectId === null ||
        (inspected && !(yield* checkCheckout.pipe(Effect.orElseSucceed(() => false))))
      ) {
        yield* refuse(
          "The matching checkout is unavailable for cloud overflow. The turn will run here.",
        );
        return null;
      }
      return { inspected: true, projectId: target.value.projectId } as const;
    },
    Effect.orElseSucceed(() => ({ inspected: false }) as const),
  );

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      overflowRetries.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    return yield* Effect.gen(function* () {
      if (handoff.overflow === undefined) return yield* departOnce(thread, handoff);
      const now = yield* Clock.currentTimeMillis;
      const last = overflowRetries.get(threadId);
      if (last?.handoffId === handoffId && now < last.retryAt) return;
      const attempt = last?.handoffId === handoffId ? last.attempt + 1 : 0;
      overflowRetries.set(threadId, {
        handoffId,
        attempt,
        retryAt: now + cloudRetryDelay(attempt),
        inspected: last?.inspected ?? false,
      });
      if (handoff.confirmingImport === true) {
        const peer = yield* probeOverflow(handoff.environmentId);
        if (peer.state !== "online") return;
        const result = yield* departOnce(thread, handoff);
        overflowRetries.delete(threadId);
        return result;
      }
      const target = yield* prepareOverflow(
        thread,
        { ...handoff, overflow: handoff.overflow },
        last?.inspected ?? false,
      );
      if (target === null) {
        overflowRetries.delete(threadId);
        return;
      }
      const current = overflowRetries.get(threadId);
      if (current !== undefined)
        overflowRetries.set(threadId, { ...current, inspected: target.inspected });
      if (!("projectId" in target)) return;
      const result = yield* departOnce(thread, { ...handoff, projectId: target.projectId });
      overflowRetries.delete(threadId);
      return result;
    }).pipe(Effect.ensuring(Effect.sync(() => departing.delete(handoffId))));
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId, inspectSource) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "not_found",
              message: "The thread was not found.",
              cause,
            }),
        ),
      );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
      const project = yield* projects.getById(records.thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = records.thread.worktreePath ?? project?.workspaceRoot;
      // The move would refuse it once accepted, so no destination is offered.
      const notGit = cwd !== undefined && !(yield* git.canPack(cwd));
      const scratch =
        notGit &&
        records.thread.worktreePath !== null &&
        (yield* managedFolders.isScratchProject(records.thread.projectId));
      const options = yield* Effect.forEach(
        listed,
        (link) =>
          Effect.gen(function* () {
            const destination = { environmentId: link.environmentId, label: link.label };
            if (link.status !== "reachable" || link.access === "read-only") {
              return {
                ...destination,
                projectId: null,
                reason:
                  link.status === "expired"
                    ? "The link expired."
                    : link.status !== "reachable"
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (scratch) return { ...destination, projectId: null, reason: null };
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
              inspectSource,
            ).pipe(
              Effect.map((match) => ({ ...destination, ...match })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
      if (!inspectSource || cwd === undefined || notGit) return { options, scratch };
      const inspected = yield* trackedFoldersForMove(records.thread, project, cwd).pipe(
        Effect.flatMap((folders) => git.inspectSource(cwd, folders)),
        Effect.result,
      );
      const source =
        inspected._tag === "Success"
          ? { cwd, ...inspected.success }
          : {
              cwd,
              branch: null,
              changedPaths: [],
              moreChangedPaths: false,
              ignoredPaths: [],
              moreIgnoredPaths: false,
              otherCheckouts: [],
              warning: "Could not inspect source-only files and worktrees.",
            };
      return { options, scratch, source };
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      yield* closeOpenRequests(threadId);
      yield* recordRequest(
        {
          id: TurnItemId.make(
            `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
          ),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          ...suggestion,
          continuationPrompt: input.continuationPrompt,
        },
        "pending",
      );
      return suggestion;
    },
  );

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      if (input.reviewedMove !== undefined && input.turnItemId !== undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Confirm a reviewed move from Work.",
        });
      }
      const request =
        input.turnItemId === undefined
          ? undefined
          : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
      if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This request to move the thread was already answered.",
        });
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      // Resolved once and kept, so a restart mid-move lands in the same project.
      const projectId = yield* remoteProject(
        scopeFor(thread),
        input.environmentId,
        thread,
        projectHint,
      );
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some((run) =>
        ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
      );
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        projectId,
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (busy) {
          // The agent that asked is still in its turn; anything else the user stops first.
          if (request === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request.id);
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          if (settled.thread.handoff === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message sent in the meantime keeps this thread here.",
            });
          }
          return settled.thread.handoff;
        }
        if (yield* subagentsStillWork(input.threadId)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: SUBAGENTS_STILL_WORK,
          });
        }
        const moving: OrchestrationV2ThreadHandoff = {
          state: "departing",
          ...base,
          ...(input.reviewedMove === undefined
            ? {}
            : {
                reviewedMove: {
                  ...input.reviewedMove,
                  modelSelection: { ...input.reviewedMove.modelSelection, pinned: true },
                },
              }),
        };
        yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
    },
  );

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (
        (handoff?.state !== "pending" && handoff?.state !== "failed") ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(
        input.threadId,
        handoff.state,
        null,
        handoff.state === "failed" ? "dismiss" : "cancel",
        handoff.handoffId,
      );
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** For a refused thread: a machine whose own account runs its model, if the move can carry the whole folder. */
  const moveToLiveSeat = Effect.fn("ThreadHandoff.moveToLiveSeat")(function* (
    threadId: ThreadId,
    selection: ModelSelection,
  ) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    if (
      thread.archivedAt !== null ||
      thread.handoff !== undefined ||
      // One that just arrived is not passed on again, so two empty machines cannot trade it.
      (isMovedThreadId(threadId) &&
        DateTime.toEpochMillis(thread.createdAt) > (yield* Clock.currentTimeMillis) - 3_600_000) ||
      (yield* subagentsStillWork(threadId))
    ) {
      return false;
    }
    const { options: targets, source } = yield* options(threadId, true);
    if (source !== undefined && (source.warning !== null || source.otherCheckouts.length > 0)) {
      return false;
    }
    for (const target of targets) {
      if (target.reason !== null) continue;
      const answer = yield* forwarding
        .call(
          scopeFor(thread),
          OrchestratorToolkit.tools.orchestrator_capabilities,
          target.environmentId,
          {
            liveModel: {
              instanceId: selection.instanceId,
              model: selection.model,
              // A picked or Claude model moves for itself, never to be replaced on arrival.
              ...(selection.pinned === true || upstreamFamily(selection.model) === "claude"
                ? {}
                : { orBest: true }),
            },
          },
        )
        .pipe(Effect.option);
      if (Option.isNone(answer) || answer.value.live == null) continue;
      const moved = yield* start({
        threadId,
        environmentId: target.environmentId,
        ...(target.projectId === null ? {} : { projectId: target.projectId }),
      }).pipe(Effect.result);
      if (moved._tag === "Success" && moved.success.state !== "failed") {
        yield* Effect.logInfo("Moved a refused thread to a machine with a working account.", {
          threadId,
          environment: target.label,
          account: answer.value.live.instanceId,
        });
        return true;
      }
      // Nobody asked for this move, so a failed one leaves no card behind.
      if (moved._tag === "Success") {
        yield* cancel({ threadId, handoffId: moved.success.handoffId }).pipe(Effect.ignore);
      }
    }
    return false;
  });

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (
        shell.thread.handoff?.state !== "departing" ||
        shell.thread.handoff.overflow === undefined
      ) {
        overflowRetries.delete(threadId);
      }
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        if (live) return;
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        const writtenSince = records.messages.some(
          (message) => asked !== undefined && DateTime.isGreaterThan(message.createdAt, asked),
        );
        if (writtenSince || records.runs.some((run) => run.status === "queued")) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          return;
        }
        if (yield* subagentsStillWork(threadId)) {
          const { acceptedAt: _a, projectId: _p, continuationPrompt: _c, ...failed } = handoff;
          yield* failMove(threadId, "pending", {
            ...failed,
            state: "failed",
            lastError: SUBAGENTS_STILL_WORK,
          });
          return;
        }
        const { acceptedAt: _accepted, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    Effect.acquireRelease(
      Effect.sync(() => {
        router.planOverflow = planOverflow;
        router.moveHost = (threadId, selection) =>
          moveToLiveSeat(threadId, selection).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not move a refused thread.", { threadId, cause }).pipe(
                Effect.as(false),
              ),
            ),
          );
      }),
      () =>
        Effect.sync(() => {
          router.planOverflow = undefined;
          router.moveHost = undefined;
        }),
    ).pipe(
      Effect.andThen(
        forkParked(
          Effect.gen(function* () {
            const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
            // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
            yield* Effect.forEach(
              Option.getOrUndefined(snapshot)?.threadIds ?? [],
              (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
              { discard: true },
            );
            // Turns that ended from the snapshot on, during that sweep included, still settle.
            const ended = Option.match(snapshot, {
              onNone: () => threads.streamReactorEvents("lifecycle"),
              onSome: ({ snapshotSequence }) =>
                threads.streamReactorEvents("lifecycle", snapshotSequence),
            });
            yield* ended.pipe(
              Stream.filter(
                (event) =>
                  (event.type === "run.updated" &&
                    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                      event.payload.status,
                    )) ||
                  // The sweep above skips archived threads, so their moves resume once unarchived.
                  event.type === "thread.unarchived" ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.handoff?.state === "departing" &&
                    event.payload.handoff.overflow !== undefined &&
                    event.payload.handoff.confirmingImport !== true),
              ),
              Stream.map((event) => event.threadId),
              Stream.merge(
                Stream.tick("30 seconds").pipe(
                  Stream.flatMap(() =>
                    Stream.fromIterable(
                      [...recovering.keys()].filter((threadId) => !overflowRetries.has(threadId)),
                    ),
                  ),
                ),
              ),
              Stream.merge(
                Stream.tick("5 seconds").pipe(
                  Stream.flatMap(() => Stream.fromIterable([...overflowRetries.keys()])),
                ),
              ),
              // Each thread settles on its own fiber: one stalled move must not hold up the others.
              Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
            );
          }).pipe(Effect.ignoreCause({ log: true })),
        ),
      ),
    );

  const DRAIN_BUDGET_MS = 45_000;
  const DRAIN_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

  const drainEligible: ThreadHandoff["Service"]["drainEligible"] = Effect.fn(
    "ThreadHandoff.drainEligible",
  )(function* () {
    const moved: Array<{ threadId: string; to?: string; reason?: string }> = [];
    const tied: Array<{ threadId: string; to?: string; reason?: string }> = [];
    const waiting: Array<{ threadId: string; to?: string; reason?: string }> = [];
    const activeMidTurn: Array<{ threadId: string; to?: string; reason?: string }> = [];
    const placementSvc = yield* Effect.serviceOption(EstatePlacement.EstatePlacementService);
    const runDrain = Effect.gen(function* () {
      const nowMs = Date.now();
      const deadlineMs = nowMs + DRAIN_BUDGET_MS;
      const peerSnapshotCache = new Map<
        EnvironmentId,
        Effect.Success<
          ReturnType<EstatePlacement.EstatePlacementService["Service"]["fetchPeerHostSnapshot"]>
        >
      >();
      const getPeerSnapshot = Effect.fnUntraced(function* (envId: EnvironmentId) {
        if (Option.isNone(placementSvc)) return null;
        if (peerSnapshotCache.has(envId)) return peerSnapshotCache.get(envId) ?? null;
        const snap = yield* placementSvc.value.fetchPeerHostSnapshot(envId);
        peerSnapshotCache.set(envId, snap);
        return snap;
      });
      const listed = yield* projections.listActiveThreads().pipe(Effect.orElseSucceed(() => []));
      for (const entry of listed) {
        if (Date.now() >= deadlineMs) {
          waiting.push({ threadId: "drain-budget", reason: "drain time budget reached" });
          break;
        }
        // Skip settled or stale (>24h idle) unarchived threads before expensive per-thread probes.
        if (entry.settledOverride === "settled" || entry.settledAt !== null) continue;
        if (DateTime.toEpochMillis(entry.updatedAt) < nowMs - DRAIN_RECENT_WINDOW_MS) continue;
        const threadId = entry.id;
        // Keep child, subagent, and swarm-worker threads attached to their host board.
        if (
          entry.delegatedFrom !== undefined ||
          entry.lineage.parentThreadId !== null ||
          entry.lineage.relationshipToParent !== null
        ) {
          tied.push({ threadId, reason: "child or swarm worker stays with its host" });
          continue;
        }
        const records = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.option);
        if (Option.isNone(records)) continue;
        const { thread, runs } = records.value;
        if (thread.archivedAt !== null) continue;
        if (
          thread.handoff?.state === "pending" ||
          thread.handoff?.state === "departing" ||
          thread.handoff?.state === "departed"
        ) {
          continue;
        }
        const busy = runs.some((run) =>
          ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
        );
        if (busy) {
          activeMidTurn.push({ threadId, reason: "current turn is still running" });
          continue;
        }
        if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
          tied.push({ threadId, reason: "thread arrived over a limited link" });
          continue;
        }
        const hasPendingSubagent = yield* subagentsStillWork(threadId);
        if (hasPendingSubagent) {
          tied.push({ threadId, reason: "waiting on a running subagent" });
          continue;
        }
        const inspected = yield* options(threadId, true).pipe(Effect.option);
        if (Option.isNone(inspected)) {
          waiting.push({ threadId, reason: "could not inspect move options" });
          continue;
        }
        if (Option.isSome(placementSvc)) {
          const peerOptions = yield* Effect.forEach(inspected.value.options, (candidate) =>
            Effect.gen(function* () {
              const snap = yield* getPeerSnapshot(candidate.environmentId);
              return {
                environmentId: candidate.environmentId,
                label: candidate.label,
                projectId: candidate.projectId,
                reason: candidate.reason,
                projectSelectionRequired: candidate.projectSelectionRequired,
                ...(snap
                  ? {
                      connected: true,
                      draining: snap.draining,
                      health: snap.health,
                      providers: snap.providers as ReadonlyArray<never>,
                      settings: (snap.settings ?? undefined) as undefined,
                      bridgeBuckets: snap.bridgeBuckets as ReadonlyArray<never>,
                      connectorHubKey: snap.connectorHubKey,
                    }
                  : { providers: [] as ReadonlyArray<never> }),
              };
            }),
          );
          const decision = yield* placementSvc.value.evaluateMoveWithLivePool({
            sourceLabel: "this host",
            sourceBlockedReason: "restarting for an update",
            sourceHostBlocked: true,
            modelSelection: thread.modelSelection,
            isActiveTurn: false,
            sourceInspection: inspected.value.source,
            peerOptions,
          });
          if (decision.action === "tied") {
            tied.push({ threadId, reason: decision.reason });
            continue;
          }
          if (decision.action === "waiting" || decision.action === "stay") {
            waiting.push({ threadId, reason: decision.reason });
            continue;
          }
          if (decision.action === "move") {
            const started = yield* start({
              threadId,
              environmentId: decision.targetEnvironmentId,
              projectId: decision.targetProjectId,
              reviewedMove: decision.reviewedMove,
            }).pipe(Effect.result);
            if (started._tag === "Success") {
              moved.push({ threadId, to: decision.targetLabel });
            } else {
              waiting.push({ threadId, reason: started.failure.message });
            }
            continue;
          }
        }
        const tie = threadLocalTieReason({
          sourceLabel: "this host",
          isActiveTurn: false,
          sourceInspection: inspected.value.source,
        });
        if (tie) {
          tied.push({ threadId, reason: tie });
          continue;
        }
        const peer = inspected.value.options.find(
          (candidate) =>
            candidate.reason === null &&
            candidate.projectId !== null &&
            candidate.projectSelectionRequired !== true,
        );
        if (!peer || !peer.projectId) {
          waiting.push({ threadId, reason: "no reachable peer matches this checkout" });
          continue;
        }
        const started = yield* start({
          threadId,
          environmentId: peer.environmentId,
          projectId: peer.projectId,
        }).pipe(Effect.result);
        if (started._tag === "Success") {
          moved.push({ threadId, to: peer.label });
        } else {
          waiting.push({ threadId, reason: started.failure.message });
        }
      }
      return { moved, tied, waiting, activeMidTurn };
    });
    if (Option.isSome(placementSvc)) {
      yield* placementSvc.value.setDraining(true);
      return yield* runDrain.pipe(Effect.ensuring(placementSvc.value.setDraining(false)));
    }
    return yield* runDrain;
  });

  return ThreadHandoff.of({
    options,
    propose,
    start,
    cancel,
    adopt,
    start_,
    settle,
    drainEligible,
  });
});

export const layer = Layer.effect(ThreadHandoff, make);
