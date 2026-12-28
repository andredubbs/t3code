import { findProjectOnChangeRequestHost } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { KnownTerminalSession } from "@t3tools/client-runtime/state/terminal";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { PullRequestRef, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import { useProjects } from "../../state/entities";
import {
  linkedPullRequestDetailAtom,
  useSharedPullRequestSummary,
  useThreadPullRequestSummaries,
} from "../../state/pullRequests";
import { useEnvironmentQuery } from "../../state/query";

export type ThreadDetailsAttentionSeverity = "error" | "warning";

export type ThreadDetailsAttentionReason =
  | {
      readonly kind: "terminal-error";
      readonly severity: "error";
      readonly label: string;
      readonly exitCode: number | null;
      readonly exitSignal: number | null;
      readonly status: "error" | "exited";
    }
  | {
      readonly kind: "pr-checks-failing";
      readonly severity: "error";
      readonly number: number;
      readonly failedChecksCount: number;
    }
  | {
      readonly kind: "pr-conflicting";
      readonly severity: "error";
      readonly number: number;
    }
  | {
      readonly kind: "dirty-worktree";
      readonly severity: "warning";
    };

export interface ThreadDetailsAttention {
  readonly severity: ThreadDetailsAttentionSeverity;
  readonly reasons: ReadonlyArray<ThreadDetailsAttentionReason>;
}

export interface ThreadDetailsAttentionBadge {
  readonly severity: ThreadDetailsAttentionSeverity;
  readonly summary: string;
}

/**
 * Exit codes/signals that represent an intentional interactive stop (Ctrl+C / SIGINT, SIGTERM)
 * rather than a crash.
 */
const INTENTIONAL_STOP_EXIT_CODES = new Set([130, 143]);
const INTENTIONAL_STOP_SIGNALS = new Set([2, 15]);

export function isCrashedTerminalSummary(summary: Pick<TerminalSummary, "status" | "exitCode" | "exitSignal">): boolean {
  if (summary.status === "error") return true;
  if (summary.status !== "exited") return false;
  if (summary.exitSignal !== null && summary.exitSignal !== 0) {
    return !INTENTIONAL_STOP_SIGNALS.has(summary.exitSignal);
  }
  if (summary.exitCode !== null && summary.exitCode !== 0) {
    return !INTENTIONAL_STOP_EXIT_CODES.has(summary.exitCode);
  }
  return false;
}

export interface ResolveThreadDetailsAttentionInput {
  readonly terminals: ReadonlyArray<Pick<TerminalSummary, "label" | "status" | "exitCode" | "exitSignal">>;
  readonly pullRequests: ReadonlyArray<{
    readonly link: ThreadPullRequestLink;
    readonly summary: PullRequestSummary | null;
  }>;
  readonly fallbackPullRequest?: PullRequestSummary | null;
  readonly worktreePath: string | null;
  readonly gitStatus: Pick<VcsStatusResult, "isRepo" | "hasWorkingTreeChanges"> | null;
  readonly isWorking: boolean;
}

/**
 * Dark-cockpit attention resolver for the hidden Thread Details button.
 * Returns `null` on normal/idle threads and only surfaces actionable exceptions:
 * crashed/errored terminals or dev servers, failing open PR checks or conflicts,
 * or an idle isolated worktree left with uncommitted/unpushed changes.
 */
export function resolveThreadDetailsAttention(
  input: ResolveThreadDetailsAttentionInput,
): ThreadDetailsAttention | null {
  const reasons: ThreadDetailsAttentionReason[] = [];

  for (const terminal of input.terminals) {
    if (!isCrashedTerminalSummary(terminal)) continue;
    reasons.push({
      kind: "terminal-error",
      severity: "error",
      label: terminal.label.trim() || "Terminal",
      exitCode: terminal.exitCode,
      exitSignal: terminal.exitSignal,
      status: terminal.status === "error" ? "error" : "exited",
    });
  }

  const seenPrChecks = new Set<number>();
  const seenPrConflicts = new Set<number>();

  for (const { link, summary } of input.pullRequests) {
    const state = summary?.state ?? link.snapshot?.state;
    if (state === "closed" || state === "merged") continue;

    const failedWatchChecks = link.watch?.failedChecks.length ?? 0;
    const checksFailing =
      summary?.checksState !== undefined
        ? summary.checksState === "failing"
        : link.snapshot?.checksState === "failing" || failedWatchChecks > 0;
    if (checksFailing && !seenPrChecks.has(link.number)) {
      seenPrChecks.add(link.number);
      reasons.push({
        kind: "pr-checks-failing",
        severity: "error",
        number: link.number,
        failedChecksCount: failedWatchChecks,
      });
    }

    const conflicting =
      summary?.mergeability !== undefined && summary.mergeability !== "unknown"
        ? summary.mergeability === "conflicting"
        : link.snapshot?.mergeability === "conflicting" || link.watch?.conflicting === true;
    if (conflicting && !seenPrConflicts.has(link.number)) {
      seenPrConflicts.add(link.number);
      reasons.push({
        kind: "pr-conflicting",
        severity: "error",
        number: link.number,
      });
    }
  }

  const fallbackPr = input.fallbackPullRequest ?? null;
  if (fallbackPr !== null && fallbackPr.state === "open") {
    if (fallbackPr.checksState === "failing" && !seenPrChecks.has(fallbackPr.number)) {
      seenPrChecks.add(fallbackPr.number);
      reasons.push({
        kind: "pr-checks-failing",
        severity: "error",
        number: fallbackPr.number,
        failedChecksCount: 0,
      });
    }
    if (fallbackPr.mergeability === "conflicting" && !seenPrConflicts.has(fallbackPr.number)) {
      seenPrConflicts.add(fallbackPr.number);
      reasons.push({
        kind: "pr-conflicting",
        severity: "error",
        number: fallbackPr.number,
      });
    }
  }

  // Only flag dirty worktrees on isolated thread worktrees once the turn is idle so
  // shared project roots and active edits never create noisy badges.
  if (
    input.worktreePath !== null &&
    !input.isWorking &&
    input.gitStatus !== null &&
    input.gitStatus.isRepo &&
    input.gitStatus.hasWorkingTreeChanges
  ) {
    reasons.push({
      kind: "dirty-worktree",
      severity: "warning",
    });
  }

  if (reasons.length === 0) return null;
  const severity: ThreadDetailsAttentionSeverity = reasons.some((r) => r.severity === "error")
    ? "error"
    : "warning";
  return { severity, reasons };
}

export function formatThreadDetailsAttentionSummary(
  attention: ThreadDetailsAttention,
): string {
  return attention.reasons
    .map((reason) => {
      switch (reason.kind) {
        case "terminal-error":
          if (reason.status === "error") return `${reason.label} failed`;
          if (reason.exitCode !== null) return `${reason.label} exited (${reason.exitCode})`;
          return `${reason.label} crashed`;
        case "pr-checks-failing":
          return `PR #${reason.number} checks failing`;
        case "pr-conflicting":
          return `PR #${reason.number} has conflicts`;
        case "dirty-worktree":
          return "Unpushed changes in worktree";
      }
    })
    .join(", ");
}

function resolvePullRequestRefForLink(
  projects: ReturnType<typeof useProjects>,
  environmentId: EnvironmentId,
  threadProjectId: ProjectId | null,
  link: ThreadPullRequestLink,
): PullRequestRef | null {
  const candidates = projects.filter((project) => project.environmentId === environmentId);
  const own = candidates.find((project) => project.id === threadProjectId);
  const ordered =
    own === undefined ? candidates : [own, ...candidates.filter((project) => project.id !== threadProjectId)];
  const projectId = findProjectOnChangeRequestHost(ordered, link)?.id ?? threadProjectId;
  if (projectId === null) return null;
  return {
    projectId,
    host: link.host,
    repository: link.repository,
    number: link.number,
  };
}

function resolveFallbackPullRequestRef(
  fallback: ThreadLinkedPullRequest | null | undefined,
): PullRequestRef | null {
  if (fallback == null) return null;
  const host = sourceControlClients.parseChangeRequestUrl(fallback.url)?.link.host;
  return {
    projectId: fallback.projectId,
    repository: fallback.repository,
    number: fallback.number,
    ...(host === undefined ? {} : { host }),
  };
}

/**
 * Stays mounted in `ChatView` so dark-cockpit signals continue updating live even
 * while the inline `ThreadDetailsCard` is closed and unmounted.
 */
export function useThreadDetailsAttention(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly sessions: ReadonlyArray<KnownTerminalSession>;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly fallbackPullRequestLink: ThreadLinkedPullRequest | null | undefined;
  readonly worktreePath: string | null;
  readonly gitStatus: ResolveThreadDetailsAttentionInput["gitStatus"];
  readonly isWorking: boolean;
}): ThreadDetailsAttentionBadge | null {
  const projects = useProjects();
  const environmentId = input.enabled ? input.environmentId : null;
  const pullRequests = input.enabled ? input.pullRequests : [];
  const summaries = useThreadPullRequestSummaries(environmentId, input.projectId, pullRequests);

  const currentLink =
    environmentId === null ? null : resolveThreadCurrentPullRequestLink(pullRequests);
  const currentLinkIndex =
    currentLink === null ? -1 : pullRequests.findIndex((candidate) => candidate === currentLink);
  const currentLinkSummary = currentLinkIndex >= 0 ? (summaries[currentLinkIndex] ?? null) : null;
  const currentLinkState = currentLinkSummary?.state ?? currentLink?.snapshot?.state;
  const currentLinkIsOpen =
    currentLink !== null && currentLinkState !== "closed" && currentLinkState !== "merged";

  const livePrRef: PullRequestRef | null =
    environmentId === null
      ? null
      : currentLinkIsOpen
        ? resolvePullRequestRefForLink(projects, environmentId, input.projectId, currentLink)
        : currentLink === null
          ? resolveFallbackPullRequestRef(input.fallbackPullRequestLink)
          : null;

  // Keep the active open PR's summary subscribed even when ThreadDetailsPanel is unmounted
  // and sidebar PR indicators are hidden.
  useEnvironmentQuery(
    environmentId === null || livePrRef === null
      ? null
      : linkedPullRequestDetailAtom({ environmentId, input: livePrRef }),
  );

  const fallbackRef =
    environmentId !== null && currentLink === null
      ? resolveFallbackPullRequestRef(input.fallbackPullRequestLink)
      : null;
  const fallbackPullRequest = useSharedPullRequestSummary(environmentId, fallbackRef);

  if (!input.enabled) return null;

  const attention = resolveThreadDetailsAttention({
    terminals: input.sessions.flatMap((session) =>
      session.state.summary === null ? [] : [session.state.summary],
    ),
    pullRequests: pullRequests.map((link, index) => ({
      link,
      summary: summaries[index] ?? null,
    })),
    fallbackPullRequest,
    worktreePath: input.worktreePath,
    gitStatus: input.gitStatus,
    isWorking: input.isWorking,
  });

  if (attention === null) return null;
  return {
    severity: attention.severity,
    summary: formatThreadDetailsAttentionSummary(attention),
  };
}
