import { MAX_SUGGESTION_CHARS } from "@t3tools/shared/promptUpgradeGuard";
import type {
  EnvironmentId, RunId, OrchestrationV2ConversationMessage, } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  assignmentsForTurn,
  buildSuggestionPayload,
  opportunityContext,
  threadOpportunity,
  type Assignment,
  type SuggestionMove,
} from "./assignmentSelection";
import {
  evaluateSuggestionQuality,
  type SuggestionQualityContext,
} from "@t3tools/shared/suggestionQualityGate";
import { useEffect, useRef, useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { echoes, generatorInstructions, hasPrivateText, pressure } from "./strategicBrief";
import {
  desktopEditor,
  isDesktopEditor,
  reportUpgradeEvent,
  requestSuggestion,
} from "./upgradeClient";
import { cleanLensId, suggestionTelemetry } from "./suggestionTelemetry";
import { announcedRun } from "@t3tools/client-runtime/state/thread-activity-announcement";

const readDocumentVisible = () =>
  typeof document === "undefined" || document.visibilityState !== "hidden";
const subscribeDocumentVisibility = (onChange: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};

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
const threadCacheKey = (environmentId: EnvironmentId, threadId: string) =>
  `${environmentId}\u0000${threadId}`;

type DesktopSuggestionEntry = {
  readonly text: string | null;
  readonly options: readonly Assignment[];
  readonly unavailable?: boolean;
};

// Desktop-generated multi-move suggestions keyed by environment and run.
// Kept in memory across thread switches and backed by the editor's disk cache on reopen.
let desktopSuggestions: ReadonlyMap<string, DesktopSuggestionEntry> = new Map();
const desktopInFlight = new Map<string, AbortController>();
const desktopFailures = new Map<string, { attempts: number; retryAfter: number }>();
const reportedRejections = new Set<string>();
// Track what earlier runs offered per thread so later turns never repeat an earlier offer.
const offeredByThread = new Map<string, Map<string, readonly string[]>>();
const suggestionListeners = new Set<() => void>();
const subscribeDesktopSuggestions = (listener: () => void) => {
  suggestionListeners.add(listener);
  return () => suggestionListeners.delete(listener);
};
const readDesktopSuggestions = () => desktopSuggestions;

function recordOfferedForRun(
  tKey: string,
  runId: string,
  texts: readonly string[],
) {
  const clean = texts.map((t) => t.trim()).filter(Boolean);
  if (!clean.length) return;
  let byRun = offeredByThread.get(tKey);
  if (!byRun) {
    if (offeredByThread.size >= 128) {
      const oldest = offeredByThread.keys().next().value;
      if (oldest !== undefined) offeredByThread.delete(oldest);
    }
    byRun = new Map();
    offeredByThread.set(tKey, byRun);
  }
  byRun.set(runId, clean);
  if (byRun.size > 12) {
    const oldestRun = byRun.keys().next().value;
    if (oldestRun !== undefined) byRun.delete(oldestRun);
  }
}

function priorOfferedForThread(tKey: string, currentRunId: string): string[] {
  const byRun = offeredByThread.get(tKey);
  if (!byRun) return [];
  const prior: string[] = [];
  for (const [rId, texts] of byRun) {
    if (rId === currentRunId) continue;
    for (const text of texts) prior.push(text);
  }
  return prior.slice(-10);
}

function recordDesktopSuggestion(cacheKey: string, value: DesktopSuggestionEntry) {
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
    trimmed.length <= MAX_SUGGESTION_CHARS &&
    !generatorInstructions.test(trimmed) &&
    !pressure.test(trimmed) &&
    !hasPrivateText(trimmed)
  );
}

function toMove(raw: unknown): SuggestionMove {
  switch (raw) {
    case "carry_goal":
    case "remove_recurrence":
      return raw;
    case "verify_cycle":
    case "verify_destination":
      return "verify_destination";
    case "parallel_leverage":
    case "separate_bottleneck":
      return "separate_bottleneck";
    default:
      return "reframe_decision";
  }
}

function parseDesktopResponse(raw: string): DesktopSuggestionEntry {
  const trimmed = raw.trim();
  if (!trimmed) return { text: null, options: [] };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        text?: unknown;
        options?: readonly {
          label?: unknown;
          reason?: unknown;
          text?: unknown;
          move?: unknown;
          lensId?: unknown;
          future?: unknown;
        }[];
      };
      const options: Assignment[] = [];
      if (Array.isArray(parsed.options)) {
        for (const [index, item] of parsed.options.entries()) {
          if (!item || typeof item.text !== "string" || !validProposal(item.text, 70)) continue;
          const text = item.text.trim();
          const label =
            typeof item.label === "string" && item.label.trim()
              ? item.label.trim().slice(0, 60)
              : `Option ${index + 1}`;
          const reason =
            typeof item.reason === "string" && item.reason.trim()
              ? item.reason.trim().slice(0, 240)
              : "Grounded in the current thread state.";
          const lensId = cleanLensId(item.lensId);
          const future =
            typeof item.future === "string" && item.future.trim() ? item.future.trim() : undefined;
          options.push({
            label,
            reason,
            text,
            move: toMove(item.move),
            ...(lensId ? { lensId } : {}),
            ...(future ? { future } : {}),
            score: 100 - index,
          });
          if (options.length >= 3) break;
        }
      }
      const primary =
        typeof parsed.text === "string" && validProposal(parsed.text, 70)
          ? parsed.text.trim()
          : (options[0]?.text ?? null);
      return { text: primary, options };
    } catch {
      /* Fall through to plain-text handling. */
    }
  }
  return validProposal(trimmed, 70)
    ? { text: trimmed, options: [] }
    : { text: null, options: [] };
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
  messages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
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
  if (skippedUnseenRun) return null;
  if (run?.status === "completed") return run.runId;
  // When a thread's latest run failed, prefer failed-run recovery on that run if it produced
  // a diagnosable context; otherwise (e.g., transient quota/network crash before answering)
  // fall back to the last completed run in the same context instead of leaving the composer empty.
  if (run?.status === "failed") {
    const failedRun = runs.findLast((candidate) => candidate.id === run.runId);
    if (failedRun && messages && opportunityContext(failedRun, messages, runs)) {
      return failedRun.id;
    }
    if (failedRun?.freshContext) return null;
    const priorCompleted = runs.findLast(
      (candidate) =>
        candidate.status === "completed" &&
        !candidate.delegatedTaskId &&
        (!failedRun || candidate.ordinal < failedRun.ordinal),
    );
    return priorCompleted?.id ?? null;
  }
  return null;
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
  visibleComposer: boolean,
) {
  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible);
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  const canRequest = enabled && visibleComposer && documentVisible;
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const cachedDesktop = useSyncExternalStore(subscribeDesktopSuggestions, readDesktopSuggestions);
  const runId = thread ? completedRunId(thread.latestRun, runs, messages) : null;
  const key = runId ? dismissKey(environmentId, runId) : null;
  const tKey = thread ? threadCacheKey(environmentId, thread.id) : null;
  // The curated Compare list never selects the automatic hint. Provider suggestions are untrusted
  // prose and can contain the generator instructions. Never insert them verbatim.

  const run = runs.findLast(
    (candidate) =>
      candidate.id === runId &&
      candidate.threadId === thread?.id &&
      (candidate.status === "completed" || candidate.status === "failed"),
  );
  const localOptions =
    run && thread && messages ? assignmentsForTurn(thread.title, run, messages, runs) : [];

  const { data } = useEnvironmentQuery(
    canRequest && run && thread && key && !dismissed.has(key)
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

  const oppCtx = run && messages ? opportunityContext(run, messages, runs) : null;
  const priorOffered = tKey && runId ? priorOfferedForThread(tKey, runId) : [];
  const desktopActive = typeof isDesktopEditor === "function" ? isDesktopEditor() : desktopEditor;
  const preliminaryPayload =
    canRequest &&
    run &&
    messages
      ? buildSuggestionPayload(run, messages, runs, priorOffered)
      : null;
  const qualityCtx: SuggestionQualityContext | null = oppCtx
    ? {
        goal: oppCtx.request,
        originalGoal: oppCtx.history.find((t) => t.length >= 24),
        reply: oppCtx.reply,
        turnKind: oppCtx.turnKind,
        unfinished: oppCtx.unfinished,
        advisory: oppCtx.advisory,
        produced: oppCtx.produced,
        priorProduced: preliminaryPayload?.priorProduced,
        priorSuggestions: priorOffered,
        sentUserMessages: oppCtx.history,
      }
    : null;

  const rejectedRules: string[] = [];
  const checkQuality = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null;
    if (!qualityCtx) {
      rejectedRules.push("no_opportunity_context");
      return null;
    }
    const verdict = evaluateSuggestionQuality(candidate, qualityCtx);
    if (!verdict.ok) {
      if (verdict.reasons[0]) rejectedRules.push(verdict.reasons[0]);
      return null;
    }
    return candidate;
  };

  // Gate the server-authored suggestion BEFORE deciding whether to call /suggest.
  // If an older server returns a stale or weak suggestion that fails the quality gate,
  // desktop must still request a fresh /suggest set rather than dropping to nothing.
  const gatedAuthored = checkQuality(authored);

  const payload =
    canRequest &&
    desktopActive &&
    typeof requestSuggestion === "function" &&
    !gatedAuthored &&
    key &&
    !dismissed.has(key)
      ? preliminaryPayload
      : null;

  // Keep payload in a ref and key the effect on the stable runKey string so
  // unrelated ChatComposer re-renders never abort an in-flight /suggest request.
  const latestPayloadRef = useRef(payload);
  latestPayloadRef.current = payload;
  const requestKey = key && payload ? `${key}\u0000${payload.runKey}` : null;
  const hasCached = key ? cachedDesktop.has(key) : false;

  useEffect(() => {
    const activePayload = latestPayloadRef.current;
    if (!key || !requestKey || !activePayload || hasCached || desktopInFlight.has(key)) return;
    const priorFailure = desktopFailures.get(key);

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();

    const runRequest = () => {
      if (cancelled || desktopInFlight.has(key)) return;
      desktopInFlight.set(key, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(245_000)]);
      void requestSuggestion(activePayload, signal)
        .then((raw) => {
          if (controller.signal.aborted) return;
          const parsed = parseDesktopResponse(raw);
          desktopFailures.delete(key);
          // An empty reply can be an abstention or an older helper at quota.
          // Do not pin either one to this run across subsequent visits.
          if (!parsed.text && !parsed.options.length) return;
          recordDesktopSuggestion(key, parsed);
          if (tKey && runId) {
            const texts = parsed.options.length
              ? parsed.options.map((o) => o.text)
              : parsed.text
                ? [parsed.text]
                : [];
            recordOfferedForRun(tKey, runId, texts);
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (code === "invalid_payload" || code === "invalid_config" ||
              code === "unrecognized_editor" || code === "desktop_required") return;
          // Do not permanently poison desktopSuggestions on transient 429/restart errors.
          const nextAttempts = (desktopFailures.get(key)?.attempts ?? 0) + 1;
          const retryIn = Math.min(120_000, 2500 * 2 ** Math.min(nextAttempts - 1, 6));
          desktopFailures.set(key, { attempts: nextAttempts, retryAfter: Date.now() + retryIn });
          if (!cancelled) retryTimer = setTimeout(runRequest, retryIn);
        })
        .finally(() => {
          if (desktopInFlight.get(key) === controller) desktopInFlight.delete(key);
        });
    };

    const delay =
      priorFailure && priorFailure.retryAfter > Date.now()
        ? Math.min(priorFailure.retryAfter - Date.now(), 5_000)
        : 0;
    if (delay > 0) {
      retryTimer = setTimeout(runRequest, delay);
    } else {
      runRequest();
    }
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (desktopInFlight.get(key) === controller) desktopInFlight.delete(key);
      controller.abort();
    };
  }, [key, requestKey, hasCached, tKey, runId]);

  const desktopEntry = key ? cachedDesktop.get(key) : undefined;
  const desktopOptions = (desktopEntry?.options ?? []).filter(
    (item) => checkQuality(item.text) !== null,
  );
  const desktopIdea = checkQuality(desktopEntry?.text) ?? desktopOptions[0]?.text ?? null;

  // On desktop (t3code://app), NEVER fall back to static keyword-triggered templates from
  // assignmentSelection.ts—not while /suggest is in-flight, not after abstention, and not on
  // transient /suggest errors or aborts. An empty composer beats a canned or off-topic prompt.
  const allowLocalFallback = !desktopActive;
  const gatedLocalOptions = allowLocalFallback
    ? localOptions.filter((item) => checkQuality(item.text) !== null)
    : [];
  const mergedOptions: Assignment[] = [...desktopOptions];
  for (const fallback of gatedLocalOptions) {
    if (mergedOptions.length >= 3) break;
    if (
      mergedOptions.some(
        (existing) =>
          (existing.move && fallback.move && existing.move === fallback.move) ||
          echoes(fallback.text, [existing.text]),
      )
    )
      continue;
    mergedOptions.push(fallback);
  }
  const fallbackSuggestion =
    allowLocalFallback && run && messages ? checkQuality(threadOpportunity(run, messages, runs)) : null;
  const suggestion =
    enabled && key && !dismissed.has(key)
      ? (gatedAuthored ?? desktopIdea ?? fallbackSuggestion)
      : null;

  const firstRejectedRule = rejectedRules[0] ?? null;
  useEffect(() => {
    if (!key || !firstRejectedRule || suggestion !== null) return;
    const dedupeKey = `${key}\u0000${firstRejectedRule}`;
    if (reportedRejections.has(dedupeKey)) return;
    if (reportedRejections.size >= 128) reportedRejections.clear();
    reportedRejections.add(dedupeKey);
    reportUpgradeEvent({ outcome: "quality_rejected", rule: firstRejectedRule });
  }, [key, firstRejectedRule, suggestion]);

  const suggestionOption =
    suggestion !== null
      ? (mergedOptions.find((o) => o.text === suggestion) ?? null)
      : null;

  useEffect(() => {
    if (tKey && runId && suggestion) {
      recordOfferedForRun(tKey, runId, [
        suggestion,
        ...mergedOptions.map((o) => o.text),
      ]);
      suggestionTelemetry.noteOffered(
        tKey,
        runId,
        { text: suggestion, lensId: suggestionOption?.lensId ?? null },
        mergedOptions.map((o) => ({ text: o.text, lensId: o.lensId ?? null })),
      );
    }
  }, [tKey, runId, suggestion, suggestionOption?.lensId, mergedOptions.length]);

  return {
    suggestion,
    suggestionOption,
    previewRunKey: desktopActive && suggestion ? preliminaryPayload?.runKey : undefined,
    options: mergedOptions,
    accept: (
      acceptedText: string,
      option?: Assignment | null,
      source: "tab" | "picker" = "tab",
    ) => {
      if (!tKey || !runId) return;
      const matched =
        option ??
        mergedOptions.find((o) => o.text === acceptedText) ??
        suggestionOption;
      suggestionTelemetry.noteAccepted(
        tKey,
        runId,
        acceptedText,
        matched?.lensId ?? null,
        source,
      );
    },
    submit: (sentText: string, offerWasVisible: boolean) => {
      if (!tKey) return;
      suggestionTelemetry.noteSubmitted(tKey, sentText, offerWasVisible, reportUpgradeEvent);
    },
    dismiss: () => {
      if (!key || !suggestion) return;
      if (tKey && runId) {
        suggestionTelemetry.noteDismissed(tKey, runId, reportUpgradeEvent);
      }
      dismissedKeys = new Set(dismissedKeys).add(key);
      for (const listener of listeners) listener();
    },
  };
}
