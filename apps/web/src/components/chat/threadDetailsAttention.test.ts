import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  formatThreadDetailsAttentionSummary,
  isCrashedTerminalSummary,
  resolveThreadDetailsAttention,
  type ResolveThreadDetailsAttentionInput,
} from "./threadDetailsAttention";

const baseInput = (): ResolveThreadDetailsAttentionInput => ({
  terminals: [],
  pullRequests: [],
  fallbackPullRequest: null,
  worktreePath: null,
  gitStatus: null,
  isWorking: false,
});

const makePrLink = (overrides: Partial<ThreadPullRequestLink> = {}): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "andredubbs/t3code",
  number: 42,
  url: "https://github.com/andredubbs/t3code/pull/42",
  source: "created",
  linkedAt: "2026-12-19T12:00:00.000Z",
  snapshot: {
    state: "open",
    title: "Dark cockpit indicator",
    headBranch: "feat/dark-cockpit",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-12-19T12:00:00.000Z",
    syncedAt: "2026-12-19T12:00:00.000Z",
    checksState: "passing",
    mergeability: "mergeable",
  },
  stack: null,
  ...overrides,
});

const makePrSummary = (overrides: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project-1"),
  repository: "andredubbs/t3code",
  number: 42,
  title: "Dark cockpit indicator",
  url: "https://github.com/andredubbs/t3code/pull/42",
  state: "open",
  isDraft: false,
  headBranch: "feat/dark-cockpit",
  baseBranch: "main",
  updatedAt: "2026-12-19T12:05:00.000Z",
  author: null,
  checksState: "passing",
  mergeability: "mergeable",
  ...overrides,
});

const cleanGitStatus: NonNullable<ResolveThreadDetailsAttentionInput["gitStatus"]> = {
  isRepo: true,
  hasWorkingTreeChanges: false,
};

describe("threadDetailsAttention", () => {
  it("stays completely quiet on ordinary idle threads", () => {
    expect(resolveThreadDetailsAttention(baseInput())).toBeNull();

    // Clean running shell, healthy open PR, clean worktree, and clean ahead branch all stay quiet.
    expect(
      resolveThreadDetailsAttention({
        terminals: [
          { label: "Dev server", status: "running", exitCode: null, exitSignal: null },
          { label: "Build", status: "exited", exitCode: 0, exitSignal: null },
        ],
        pullRequests: [{ link: makePrLink(), summary: makePrSummary({ checksState: "pending" }) }],
        worktreePath: "/work/repo/.t3/worktrees/wt-1",
        gitStatus: cleanGitStatus,
        isWorking: false,
      }),
    ).toBeNull();
  });

  it("stays quiet when a shared project root is dirty (only flags isolated worktrees)", () => {
    expect(
      resolveThreadDetailsAttention({
        ...baseInput(),
        worktreePath: null,
        gitStatus: {
          ...cleanGitStatus,
          hasWorkingTreeChanges: true,
        },
        isWorking: false,
      }),
    ).toBeNull();
  });

  it("stays quiet on intentional Ctrl+C / SIGTERM terminal stops", () => {
    expect(isCrashedTerminalSummary({ status: "exited", exitCode: 0, exitSignal: null })).toBe(false);
    expect(isCrashedTerminalSummary({ status: "exited", exitCode: 130, exitSignal: null })).toBe(false);
    expect(isCrashedTerminalSummary({ status: "exited", exitCode: 143, exitSignal: null })).toBe(false);
    expect(isCrashedTerminalSummary({ status: "exited", exitCode: null, exitSignal: 2 })).toBe(false);
    expect(isCrashedTerminalSummary({ status: "exited", exitCode: null, exitSignal: 15 })).toBe(false);
  });

  it("lights up as error for crashed or errored dev server terminals", () => {
    const crashed = resolveThreadDetailsAttention({
      ...baseInput(),
      terminals: [{ label: "Dev server", status: "exited", exitCode: 1, exitSignal: null }],
    });
    expect(crashed?.severity).toBe("error");
    expect(formatThreadDetailsAttentionSummary(crashed!)).toBe("Dev server exited (1)");

    const errored = resolveThreadDetailsAttention({
      ...baseInput(),
      terminals: [{ label: "API", status: "error", exitCode: null, exitSignal: null }],
    });
    expect(errored?.severity).toBe("error");
    expect(formatThreadDetailsAttentionSummary(errored!)).toBe("API failed");
  });

  it("lights up as error for failing open PR checks or conflicts, and clears on recovery or merge", () => {
    const failing = resolveThreadDetailsAttention({
      ...baseInput(),
      pullRequests: [
        {
          link: makePrLink(),
          summary: makePrSummary({ checksState: "failing", mergeability: "conflicting" }),
        },
      ],
    });
    expect(failing?.severity).toBe("error");
    expect(formatThreadDetailsAttentionSummary(failing!)).toBe(
      "PR #42 checks failing, PR #42 has conflicts",
    );

    // Live passing summary clears a stale failing snapshot.
    expect(
      resolveThreadDetailsAttention({
        ...baseInput(),
        pullRequests: [
          {
            link: makePrLink({
              snapshot: {
                ...makePrLink().snapshot!,
                checksState: "failing",
                mergeability: "conflicting",
              },
            }),
            summary: makePrSummary({ checksState: "passing", mergeability: "mergeable" }),
          },
        ],
      }),
    ).toBeNull();

    // Closed or merged PRs stay quiet even with old failing checks.
    expect(
      resolveThreadDetailsAttention({
        ...baseInput(),
        pullRequests: [
          {
            link: makePrLink(),
            summary: makePrSummary({ state: "merged", checksState: "failing" }),
          },
        ],
      }),
    ).toBeNull();
  });

  it("lights up as warning for an idle unpushed dirty worktree and stays quiet while actively working", () => {
    const dirtyGitStatus = {
      ...cleanGitStatus,
      hasWorkingTreeChanges: true,
    };

    expect(
      resolveThreadDetailsAttention({
        ...baseInput(),
        worktreePath: "/work/repo/.t3/worktrees/wt-1",
        gitStatus: dirtyGitStatus,
        isWorking: true,
      }),
    ).toBeNull();

    const idleDirty = resolveThreadDetailsAttention({
      ...baseInput(),
      worktreePath: "/work/repo/.t3/worktrees/wt-1",
      gitStatus: dirtyGitStatus,
      isWorking: false,
    });
    expect(idleDirty?.severity).toBe("warning");
    expect(formatThreadDetailsAttentionSummary(idleDirty!)).toBe(
      "Unpushed changes in worktree",
    );
  });
});
