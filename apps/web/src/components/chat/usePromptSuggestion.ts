import type {
  EnvironmentId, RunId, OrchestrationV2ConversationMessage, } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  assignmentsForTurn,
  buildSuggestionPayload,
  threadOpportunity,
} from "./assignmentSelection";
import { useEffect, useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { generatorInstructions, pressure, privateText } from "./strategicBrief";
import { desktopEditor, requestSuggestion } from "./upgradeClient";
import { announcedRun } from "@t3tools/client-runtime/state/thread-activity-announcement";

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

// Desktop-generated two-futures suggestions keyed by environment and run.
// Kept in memory across thread switches and backed by the editor's disk cache on reopen.
let desktopSuggestions: ReadonlyMap<string, string | null> = new Map();
const desktopInFlight = new Set<string>();
const suggestionListeners = new Set<() => void>();
const subscribeDesktopSuggestions = (listener: () => void) => {
  suggestionListeners.add(listener);
  return () => suggestionListeners.delete(listener);
};
const readDesktopSuggestions = () => desktopSuggestions;
function recordDesktopSuggestion(cacheKey: string, value: string | null) {
  const next = new Map(desktopSuggestions);
  if (next.size >= 128 && !next.has(cacheKey)) {
    const oldest = next.keys().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  next.set(cacheKey, value);
  desktopSuggestions = next;
  for (const listener of suggestionListeners) listener();
}

function validProposal(text: string | null | undefined, minLength = 1) {
  const trimmed = text?.trim() ?? "";
  return (
    trimmed.length >= minLength &&
    trimmed.length <= 1800 &&
    !generatorInstructions.test(trimmed) &&
    !pressure.test(trimmed) &&
    !privateText.test(trimmed)
  );
}

/**
 * The suggestion while the run that produced it is the thread's latest completed run. A message
 * promoted to Steer leaves its queued run cancelled before it started, still the latest run, so
 * the comparison skips to the last run that ran. Detail can lag the shell, so it skips only once
 * the runs include that cancelled run.
 */
function completedRunId(
  latestRun: Thread["latestRun"] | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): RunId | null {
  const run = announcedRun(latestRun ?? null, runs);
  const skippedUnseenRun =
    latestRun != null &&
    run?.runId !== latestRun.runId &&
    !runs.some(
      (candidate) =>
        candidate.id === latestRun.runId &&
        candidate.status === "cancelled" &&
        candidate.startedAt === null,
    );
  return !skippedUnseenRun && run?.status === "completed" ? run.runId : null;
}

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * A locally composed follow-up, while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
) {
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const cachedDesktop = useSyncExternalStore(subscribeDesktopSuggestions, readDesktopSuggestions);
  const runId = thread ? completedRunId(thread.latestRun, runs) : null;
  const key = runId ? dismissKey(environmentId, runId) : null;
  // The curated Compare list never selects the automatic hint. Provider suggestions are untrusted
  // prose and can contain the generator instructions. Never insert them verbatim.

  const run = runs.findLast(
    (candidate) =>
      candidate.id === runId &&
      candidate.threadId === thread?.id &&
      candidate.status === "completed",
  );
  const options =
    run && thread && messages ? assignmentsForTurn(thread.title, run, messages, runs) : [];

  const { data } = useEnvironmentQuery(
    enabled && run && thread && key && !dismissed.has(key)
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  // Older servers can return arbitrary native generator prose. Only the
  // guarded run-bound proposal can replace the immediate on-device choice.
  const authored =
    data &&
    "authored" in data &&
    data.authored === true &&
    data.runId === runId &&
    validProposal(data.text)
      ? data.text.trim()
      : null;

  const payload =
    enabled &&
    desktopEditor &&
    typeof requestSuggestion === "function" &&
    !authored &&
    key &&
    !dismissed.has(key) &&
    run &&
    messages
      ? buildSuggestionPayload(run, messages, runs)
      : null;

  useEffect(() => {
    if (!key || !payload || cachedDesktop.has(key) || desktopInFlight.has(key)) return;
    desktopInFlight.add(key);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(48000)]);
    void requestSuggestion(payload, signal)
      .then((text) => {
        if (controller.signal.aborted) return;
        recordDesktopSuggestion(key, validProposal(text, 70) ? text.trim() : null);
      })
      .catch(() => {
        /* Keep the immediate local opportunity when the desktop helper is unavailable. */
      })
      .finally(() => {
        desktopInFlight.delete(key);
      });
    return () => {
      controller.abort();
    };
  }, [key, payload, cachedDesktop]);

  const desktopIdea = key ? (cachedDesktop.get(key) ?? null) : null;
  const suggestion =
    enabled && key && !dismissed.has(key)
      ? (authored ?? desktopIdea ?? (run && messages ? threadOpportunity(run, messages, runs) : null))
      : null;
  return {
    suggestion,
    options,
    dismiss: () => {
      if (!key || !suggestion) return;
      dismissedKeys = new Set(dismissedKeys).add(key);
      for (const listener of listeners) listener();
    },
  };
}
