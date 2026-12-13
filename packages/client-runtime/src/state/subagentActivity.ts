import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import { commandDisplayText, commandProgramName } from "../work-log/commandLabel.ts";
import { resolveWorkEntryToolPresentation } from "../work-log/presentation.ts";
import { fileDisplayName } from "@t3tools/shared/path";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";
import {
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivityCopy";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import { t3ToolResultIndicatesFailure } from "../t3ToolSummary.ts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { subagentCardDetail } from "./subagentDisplay.ts";
import { isActiveSubagentStatus } from "./subagentRuntime.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * An active worker with no progress or child turn-item update for this long
 * reads as `quiet` (stale, never failed) unless a tool call is currently in flight.
 */
export const SUBAGENT_QUIET_AFTER_MS = 60_000;

/** Minimum in-flight tool duration before the row renders a live tool elapsed badge. */
export const SUBAGENT_TOOL_ELAPSED_MIN_MS = 5_000;

// Historical projections carry the pool refusal in result, without a reason code.
// Duration alone cannot distinguish a refused launch from a fast provider crash.
export function isPoolRefusal(result: string | null | undefined): boolean {
  return /^(?:No eligible capacity for this turn — |The provider pool has no eligible capacity for this turn\.|This account is temporarily at its concurrent turn limit)/.test(
    result?.trim() ?? "",
  );
}

export type SubagentWorkerState =
  | "rejected"
  | "needs_input"
  | "failed"
  | "stopped"
  | "active"
  | "quiet"
  | "idle"
  | "completed";

export type SubagentActivityTone = "destructive" | "warning" | "active" | "muted";

export interface SubagentRecentStep {
  readonly id: string;
  readonly label: string;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly failed: boolean;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export interface LiveSubagentActivity {
  readonly workerState: SubagentWorkerState;
  /** 0 = needs attention (`needs_input`/`failed`/`stopped`), 1 = active/quiet, 2 = idle/completed. */
  readonly attentionGroup: 0 | 1 | 2;
  readonly activity: string | null;
  readonly activityTone: SubagentActivityTone;
  readonly currentToolStartedAtMs: number | null;
  readonly toolCount: number;
  readonly recentSteps: ReadonlyArray<SubagentRecentStep>;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly lastActivityAtMs: number | null;
}

export type SubagentChildProjectionInput = Pick<
  OrchestrationV2ThreadProjection,
  "turnItems" | "messages" | "runtimeRequests"
> & {
  readonly thread?: Pick<OrchestrationV2ThreadProjection["thread"], "pullRequests"> | undefined;
};

export type SubagentChildShellInput = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "pullRequests"
>;

export interface DeriveLiveSubagentActivityInput {
  readonly status: OrchestrationV2TurnItem["status"];
  readonly progress?: string | null | undefined;
  readonly result?: string | null | undefined;
  readonly startedAt?: DateTime.Utc | string | null | undefined;
  readonly completedAt?: DateTime.Utc | string | null | undefined;
  readonly updatedAt?: DateTime.Utc | string | null | undefined;
  readonly childProjection?: SubagentChildProjectionInput | null | undefined;
  readonly childShell?: SubagentChildShellInput | null | undefined;
  readonly nowMs?: number | undefined;
}

const TOOL_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "compaction",
]);

function toEpochMs(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return DateTime.toEpochMillis(value);
}

function cleanOneLine(text: string | null | undefined, maxChars = 180): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  let end = maxChars;
  const prev = cleaned.charCodeAt(end - 1);
  const next = cleaned.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${cleaned.slice(0, end).trimEnd()}…`;
}

function itemIndicatesFailure(item: OrchestrationV2TurnItem): boolean {
  if (item.status === "failed") return true;
  if (item.type === "error") return true;
  if (item.type === "command_execution") {
    if (item.exitCode !== undefined) return item.exitCode !== 0;
    return item.outputIndicatesFailure === true;
  }
  if (item.type === "dynamic_tool") {
    return t3ToolResultIndicatesFailure(compactDynamicToolOutput(item.output, item.toolName));
  }
  return false;
}

function formatCommandSummary(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
  running: boolean,
  failed: boolean,
  resolve: M,
): string {
  const display = cleanOneLine(commandDisplayText(item.input), 120);
  if (display) {
    if (running) return resolve(msg`Running ${{ command: display }}`);
    if (failed) return resolve(msg`Failed ${{ command: display }}`);
    return resolve(msg`Ran ${{ command: display }}`);
  }
  const program = commandProgramName(item.input);
  if (program) {
    if (running) return resolve(msg`Running ${{ program }}`);
    if (failed) return resolve(msg`Failed ${{ program }}`);
    return resolve(msg`Ran ${{ program }}`);
  }
  return running
    ? resolve(msg("Running command"))
    : failed
      ? resolve(msg("Failed command"))
      : resolve(msg("Ran command"));
}

function formatTurnItemLabel(
  item: OrchestrationV2TurnItem,
  resolve: M,
): { readonly label: string; readonly failed: boolean } | null {
  const running = isOrchestrationV2WorkActive(item.status);
  const failed = itemIndicatesFailure(item);
  const title = cleanOneLine(item.title, 120);

  switch (item.type) {
    case "command_execution":
      return { label: formatCommandSummary(item, running, failed, resolve), failed };
    case "file_change": {
      const target =
        item.changes && item.changes.length > 1
          ? resolve(
              msg`${{ file: fileDisplayName(item.fileName) }} +${{ count: item.changes.length - 1 }}`,
            )
          : fileDisplayName(item.fileName);
      return {
        label: running
          ? resolve(msg`Editing ${{ target }}`)
          : failed
            ? resolve(msg`Failed editing ${{ target }}`)
            : resolve(msg`Edited ${{ target }}`),
        failed,
      };
    }
    case "file_search": {
      const searchLabel =
        title ??
        formatSearchToolLabel({ pattern: item.pattern }, resolve) ??
        resolve(msg("Searched files"));
      return {
        label:
          running && item.pattern
            ? resolve(msg`Searching ${{ pattern: item.pattern }}`)
            : searchLabel,
        failed,
      };
    }
    case "web_search": {
      const pattern = item.patterns?.[0];
      return {
        label: running
          ? pattern
            ? resolve(msg`Searching web: ${{ pattern }}`)
            : resolve(msg("Searching web"))
          : (title ??
            (pattern ? resolve(msg`Searched web: ${{ pattern }}`) : resolve(msg("Searched web")))),
        failed,
      };
    }
    case "dynamic_tool": {
      const resolvedTitle = title ?? item.toolName ?? undefined;
      const t3Presentation = resolveWorkEntryToolPresentation(
        {
          label: resolvedTitle ?? "",
          ...(resolvedTitle ? { toolTitle: resolvedTitle } : {}),
          toolData: { input: item.input, output: item.output },
          toolLifecycleStatus: running ? "inProgress" : failed ? "failed" : "completed",
          structuredPayload: item,
        },
        undefined,
        resolve,
      );
      if (t3Presentation) {
        return { label: t3Presentation.displayName, failed };
      }
      const [readPath] = collectToolFilePaths({ input: item.input });
      const searchLabel = formatSearchToolLabel({ input: item.input }, resolve);
      const customTitle = dynamicToolTitle(item.toolName, item.input, title, resolve);
      const rawName =
        customTitle ??
        searchLabel ??
        (readPath ? formatReadToolLabel(fileDisplayName(readPath), 0, resolve) : null) ??
        title ??
        item.toolName;
      if (!rawName) return { label: resolve(msg("Tool call")), failed };
      return {
        label:
          running && !customTitle && !searchLabel && !readPath
            ? resolve(msg`Calling ${{ tool: rawName }}`)
            : rawName,
        failed,
      };
    }
    case "subagent": {
      const name = cleanOneLine(item.title, 80) ?? resolve(msg("Subagent"));
      const subProgress = subagentCardDetail(item.progress);
      return {
        label: subProgress
          ? `${name}: ${subProgress}`
          : running
            ? resolve(msg`Waiting on ${{ name }}`)
            : name,
        failed,
      };
    }
    case "compaction":
      return {
        label: running ? resolve(msg("Compacting context")) : resolve(msg("Compacted context")),
        failed,
      };
    case "error":
      return { label: cleanOneLine(item.failure.message) ?? resolve(msg("Error")), failed: true };
    default:
      return null;
  }
}

function pendingInputLabel(
  childProjection: SubagentChildProjectionInput | null | undefined,
  childShell: SubagentChildShellInput | null | undefined,
  resolve: M,
): string | null {
  const pendingRequests: ReadonlyArray<OrchestrationV2RuntimeRequest> =
    childProjection?.runtimeRequests?.filter((req) => req.status === "pending") ?? [];
  const activeInputItem = childProjection?.turnItems?.findLast(
    (item) =>
      (item.type === "user_input_request" || item.type === "approval_request") &&
      isOrchestrationV2WorkActive(item.status),
  );
  if (activeInputItem?.type === "user_input_request") {
    const question = cleanOneLine(activeInputItem.questions[0]?.question, 100);
    return question
      ? resolve(msg`Needs answer: ${{ question }}`)
      : resolve(msg("Waiting for your answer"));
  }
  if (activeInputItem?.type === "approval_request") {
    const prompt = cleanOneLine(activeInputItem.prompt ?? activeInputItem.requestKind, 100);
    return prompt
      ? resolve(msg`Needs approval: ${{ prompt }}`)
      : resolve(msg("Waiting for approval"));
  }
  const hasUserInputRequest =
    childShell?.hasPendingUserInput || pendingRequests.some((req) => req.kind === "user_input");
  if (hasUserInputRequest) return resolve(msg("Waiting for your answer"));
  if (childShell?.hasPendingApprovals || pendingRequests.length > 0) {
    return resolve(msg("Waiting for approval"));
  }
  return null;
}

function lastErrorLabel(
  result: string | null | undefined,
  progress: string | null | undefined,
  childProjection: SubagentChildProjectionInput | null | undefined,
  resolve: M,
): string | null {
  const errorItem = childProjection?.turnItems?.findLast(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
      item.type === "error",
  );
  if (errorItem) {
    const msgText = cleanOneLine(errorItem.failure.message);
    if (msgText) return msgText;
  }
  return subagentCardDetail(result) ?? subagentCardDetail(progress) ?? resolve(msg("Failed"));
}

function latestChildProseSnippet(
  childProjection: SubagentChildProjectionInput | null | undefined,
  resolve: M,
): string | null {
  if (!childProjection) return null;
  const turnItems = childProjection.turnItems ?? [];
  for (let i = turnItems.length - 1; i >= 0; i -= 1) {
    const item = turnItems[i]!;
    if (item.type === "todo_list") {
      const runningStep = item.steps.find((step) => step.status === "running");
      if (runningStep) {
        const text = cleanOneLine(runningStep.text, 120);
        if (text) return text;
      }
    }
    if (item.type === "assistant_message") {
      const text = cleanOneLine(item.text, 140);
      if (text) return text;
    }
    if (item.type === "reasoning") {
      const text = cleanOneLine(item.text, 120);
      if (text) return text;
      if (item.streaming) return resolve(msg("Thinking"));
    }
  }
  const latestMessage = childProjection.messages?.findLast(
    (message) => message.role === "assistant" && message.text.trim().length > 0,
  );
  return cleanOneLine(latestMessage?.text, 140);
}

export function deriveLiveSubagentActivity(
  input: DeriveLiveSubagentActivityInput,
  resolve: M = mFallback,
): LiveSubagentActivity {
  const { childProjection, childShell, nowMs } = input;
  const items = childProjection?.turnItems ?? [];

  let toolCount = 0;
  let lastItemUpdatedMs: number | null = null;
  let activeToolItem: OrchestrationV2TurnItem | null = null;
  let lastFinishedToolItem: OrchestrationV2TurnItem | null = null;
  const recentSteps: SubagentRecentStep[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const itemUpdated = toEpochMs(item.updatedAt) ?? toEpochMs(item.startedAt);
    if (itemUpdated !== null && (lastItemUpdatedMs === null || itemUpdated > lastItemUpdatedMs)) {
      lastItemUpdatedMs = itemUpdated;
    }
    if (!TOOL_ITEM_TYPES.has(item.type)) continue;
    toolCount += 1;
    if (isOrchestrationV2WorkActive(item.status)) {
      activeToolItem = item;
    } else {
      lastFinishedToolItem = item;
    }
  }

  for (let i = items.length - 1; i >= 0 && recentSteps.length < 4; i -= 1) {
    const item = items[i]!;
    if (!TOOL_ITEM_TYPES.has(item.type) && item.type !== "error") continue;
    const formatted = formatTurnItemLabel(item, resolve);
    if (!formatted) continue;
    recentSteps.push({
      id: item.id,
      label: formatted.label,
      status: item.status,
      failed: formatted.failed,
      startedAtMs: toEpochMs(item.startedAt),
      completedAtMs: toEpochMs(item.completedAt),
    });
  }

  const parentUpdatedMs = toEpochMs(input.updatedAt) ?? toEpochMs(input.startedAt);
  const lastActivityAtMs =
    lastItemUpdatedMs !== null && (parentUpdatedMs === null || lastItemUpdatedMs > parentUpdatedMs)
      ? lastItemUpdatedMs
      : parentUpdatedMs;

  const inputPrompt = pendingInputLabel(childProjection, childShell, resolve);
  const active = isActiveSubagentStatus(input.status);
  const currentToolStartedAtMs = activeToolItem ? toEpochMs(activeToolItem.startedAt) : null;

  let workerState: SubagentWorkerState;
  if (input.status === "failed") {
    workerState = isPoolRefusal(input.result) ? "rejected" : "failed";
  } else if (input.status === "cancelled" || input.status === "interrupted") {
    workerState = "stopped";
  } else if (input.status === "completed") {
    workerState = "completed";
  } else if (input.status === "idle") {
    workerState = "idle";
  } else if (inputPrompt !== null) {
    workerState = "needs_input";
  } else if (
    active &&
    activeToolItem === null &&
    nowMs !== undefined &&
    nowMs > 0 &&
    lastActivityAtMs !== null &&
    nowMs - lastActivityAtMs >= SUBAGENT_QUIET_AFTER_MS
  ) {
    workerState = "quiet";
  } else {
    workerState = "active";
  }

  const attentionGroup: 0 | 1 | 2 =
    workerState === "needs_input" || workerState === "failed" || workerState === "stopped"
      ? 0
      : workerState === "active" || workerState === "quiet"
        ? 1
        : 2;

  let activity: string | null = null;
  let activityTone: SubagentActivityTone = "muted";

  if (workerState === "needs_input") {
    activity = inputPrompt;
    activityTone = "warning";
  } else if (workerState === "rejected") {
    activity = subagentCardDetail(input.result);
  } else if (workerState === "failed") {
    activity = lastErrorLabel(input.result, input.progress, childProjection, resolve);
    activityTone = "destructive";
  } else if (workerState === "stopped") {
    activity =
      subagentCardDetail(input.result) ??
      subagentCardDetail(input.progress) ??
      resolve(msg("Stopped"));
    activityTone = "warning";
  } else if (workerState === "completed" || workerState === "idle") {
    activity = subagentCardDetail(input.result) ?? subagentCardDetail(input.progress);
    activityTone = "muted";
  } else if (activeToolItem !== null) {
    const formatted = formatTurnItemLabel(activeToolItem, resolve);
    activity = formatted?.label ?? null;
    activityTone = "active";
  } else {
    const nativeProgress = subagentCardDetail(input.progress);
    if (nativeProgress) {
      activity = nativeProgress;
      activityTone = "active";
    } else {
      const prose = latestChildProseSnippet(childProjection, resolve);
      if (prose) {
        activity = prose;
        activityTone = "muted";
      } else if (lastFinishedToolItem !== null) {
        const formatted = formatTurnItemLabel(lastFinishedToolItem, resolve);
        if (formatted) {
          activity = formatted.label;
          activityTone = formatted.failed ? "destructive" : "muted";
        }
      }
      if (activity === null) {
        activity = resolve(msg("Waiting for first progress"));
        activityTone = "muted";
      }
    }
  }

  const pullRequests =
    childShell?.pullRequests && childShell.pullRequests.length > 0
      ? childShell.pullRequests
      : (childProjection?.thread?.pullRequests ?? []);

  return {
    workerState,
    attentionGroup,
    activity,
    activityTone,
    currentToolStartedAtMs,
    toolCount,
    recentSteps,
    pullRequests,
    lastActivityAtMs,
  };
}

export function formatCompactSubagentAge(
  lastActivityAtMs: number | null,
  nowMs: number,
): string | null {
  if (lastActivityAtMs === null) return null;
  const elapsedSec = Math.max(0, Math.floor((nowMs - lastActivityAtMs) / 1000));
  if (elapsedSec < 5) return "now";
  if (elapsedSec < 60) return `${elapsedSec - (elapsedSec % 5)}s`;
  const minutes = Math.floor(elapsedSec / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
