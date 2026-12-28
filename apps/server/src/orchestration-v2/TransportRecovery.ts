import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command, OrchestrationV2Run, OrchestrationV2ThreadProjection, OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";

export const recoveryPrefix = "provider-reconnect:";
export const isLostTransport = (failure: OrchestrationV2ProviderFailure) =>
  failure.class === "transport_error" && failure.retryable !== false;

export function canResumeTransport(p: OrchestrationV2ThreadProjection, run: OrchestrationV2Run) {
  const failure = latestRootProviderFailure(run, p.turnItems);
  if (
    !failure ||
    !isLostTransport(failure) ||
    !run.startedAt ||
    run.manualContinuationOfRunId ||
    run.restartContinuationOfRunId ||
    run.usageLimitContinuationOfRunId ||
    run.delegatedTaskId ||
    run.delegatedCompletion ||
    !run.providerThreadId ||
    p.thread.activeProviderThreadId !== run.providerThreadId ||
    p.thread.archivedAt ||
    p.thread.deletedAt ||
    p.thread.settledOverride === "settled" ||
    p.runs.some(
      (other) =>
        other.ordinal > run.ordinal ||
        ["queued", "starting", "preparing", "running", "waiting"].includes(other.status),
    ) ||
    p.runtimeRequests.some((request) => request.status === "pending")
  )
    return false;
  const original = p.messages.find((message) => message.id === run.userMessageId);
  if (original?.createdBy !== "user" || original.scheduledTaskId || original.senderThreadId)
    return false;
  // A missing tool result cannot tell us whether a side effect happened.
  return p.turnItems.every(
    (item) =>
      item.runId !== run.id ||
      ["user_message", "assistant_message", "reasoning", "error"].includes(item.type) ||
      (item.status === "completed" &&
        [
          "command_execution",
          "dynamic_tool",
          "file_change",
          "checkpoint",
          "compaction",
          "todo_list",
          "system_notice",
          "notification",
          "thread_created",
        ].includes(item.type)),
  );
}

export function transportContinuation(
  run: OrchestrationV2Run,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> {
  const key = recoveryPrefix + run.id;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(key),
    messageId: MessageId.make(key),
    threadId: run.threadId,
    manualContinuationOfRunId: run.id,
    modelSelection: run.modelSelection,
    text: "",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Resuming after the provider connection closed",
    },
  };
}
