import type {
  EnvironmentId, RunId, OrchestrationV2ConversationMessage, } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { strategicBrief, starterBrief } from "./strategicBrief";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import {
  announcedRun,
  offeredPromptSuggestion,
} from "@t3tools/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * A native brief or a locally composed follow-up, while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
  draftId?: string | null,
): { readonly suggestion: string | null; readonly dismiss: () => void } {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    enabled && thread?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const candidate = enabled ? announcedRun(thread?.latestRun ?? null, runs) : null;
  const runId = offeredPromptSuggestion(candidate, thread?.latestRun, runs)?.runId ?? null;
  const starter = enabled && draftId && !thread?.latestRun && !messages?.length ? draftId : null;
  const key = runId
    ? dismissKey(environmentId, runId)
    : starter
      ? environmentId + "\u0000draft:" + starter
      : null;
  const run =
    key && !dismissed.has(key)
      ? runs.findLast(
          (candidate) =>
            candidate.id === runId &&
            candidate.threadId === thread?.id &&
            candidate.status === "completed",
        )
      : undefined;
  const suggestion =
    starter && key && !dismissed.has(key)
      ? starterBrief(starter)
      : run && thread && messages
        ? strategicBrief(
            thread.title,
            run,
            messages,
            data?.runId === run.id ? data.text : null,
            runs,
          )
        : null;
  return {
    suggestion,
    dismiss: () => {
      if (!key || !suggestion) return;
      dismissedKeys = new Set(dismissedKeys).add(key);
      for (const listener of listeners) listener();
    },
  };
}
