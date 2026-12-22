import { threadNextPrompt } from "@t3tools/shared/nextPromptBlock";
import { MAX_SUGGESTION_CHARS } from "@t3tools/shared/promptUpgradeGuard";
import type {
  EnvironmentId, RunId, OrchestrationV2ConversationMessage, } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  assignmentsForTurn,
  opportunityContext,
  priorSuggestionResults,
  threadOpportunity,
  type Assignment,
  type SuggestionMove,
} from "./assignmentSelection";
import {
  evaluateSuggestionQuality,
  type SuggestionQualityContext,
} from "@t3tools/shared/suggestionQualityGate";
import { useEffect, useEffectEvent, useMemo, useRef, useSyncExternalStore } from "react";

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
  readonly report?: boolean;
  readonly agentWritten?: boolean;
  readonly pending?: boolean;
  readonly text: string | null;
  readonly options: readonly Assignment[];
  readonly unavailable?: boolean;
};

// Desktop-generated multi-move suggestions keyed by environment and run.
// Kept in memory across thread switches and backed by the editor's disk cache on reopen.
let desktopSuggestions: ReadonlyMap<string, DesktopSuggestionEntry> = new Map();
const desktopInFlight = new Map<string, AbortController>();
const reportedRejections = new Set<string>();
// Track what earlier runs offered per thread so later turns never repeat an earlier offer.
const offeredByThread = new Map<string, Map<string, readonly string[]>>();
const suggestionListeners = new Set<() => void>();
const subscribeDesktopSuggestions = (listener: () => void) => {
  suggestionListeners.add(listener);
  return () => suggestionListeners.delete(listener);
};
const readDesktopSuggestions = () => desktopSuggestions;

function recordOfferedForRun(tKey: string, runId: string, texts: readonly string[]) {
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
        report?: boolean;
        agentWritten?: boolean;
        pending?: boolean;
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
      return {
        text: primary,
        options,
        report: parsed.report === true,
        agentWritten: parsed.agentWritten === true,
        pending: parsed.pending === true,
      };
    } catch {
      /* Fall through to plain-text handling. */
    }
  }
  return validProposal(trimmed, 70) ? { text: trimmed, options: [] } : { text: null, options: [] };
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

export function rankPromptSuggestions(input: {
  active: boolean;
  authored: string | null;
  agentWritten: boolean;
  desktopEntry: DesktopSuggestionEntry | undefined;
  localFallback: string | null;
  localOptions: readonly Assignment[];
  qualityCtx: SuggestionQualityContext | null;
}) {
  const { active, authored, agentWritten, desktopEntry, localFallback, localOptions, qualityCtx } = input;
  let firstRejectedRule: string | null = null;
  const checkQuality = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null;
    if (!qualityCtx) {
      firstRejectedRule ??= "no_opportunity_context";
      return null;
    }
    const verdict = evaluateSuggestionQuality(candidate, qualityCtx);
    if (!verdict.ok) {
      firstRejectedRule ??= verdict.reasons[0] ?? null;
      return null;
    }
    return candidate;
  };

  // Weak server suggestions must not prevent desktop from requesting a fresh set.
  // The working agent's own offer passed the safety checks. Show it as written.
  const gatedAuthored = agentWritten ? authored : checkQuality(authored);
  const desktopOptions = (desktopEntry?.options ?? []).filter((item) => checkQuality(item.text));
  const desktopIdea = (desktopEntry?.agentWritten ? desktopEntry.text : checkQuality(desktopEntry?.text)) ?? desktopOptions[0]?.text ?? null;
  const localChoices = localOptions.filter((item) => checkQuality(item.text));
  const mergedOptions = [...desktopOptions];
  for (const fallback of localChoices) {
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
  const fallbackSuggestion = checkQuality(localFallback);
  const suggestion = active ? (gatedAuthored ?? desktopIdea ?? fallbackSuggestion) : null;
  const suggestionOption =
    suggestion === null
      ? null
      : (mergedOptions.find((option) => option.text === suggestion) ?? null);
  return { gatedAuthored, suggestion, suggestionOption, mergedOptions, firstRejectedRule };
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
  localEnvironment: boolean,
  hasDraft: boolean,
) {
  const documentVisible = useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible);
  const settings = useServerConfigs().get(environmentId)?.settings;
  const enabled = settings?.promptSuggestionsEnabled === true;
  // Suggestions are served on demand: only a visible composer in a visible window asks for one.
  const canRequest = enabled && visibleComposer && documentVisible;
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const cachedDesktop = useSyncExternalStore(subscribeDesktopSuggestions, readDesktopSuggestions);
  const latestRun = thread?.latestRun;
  const threadId = thread?.id;
  const threadTitle = thread?.title;
  const runId = useMemo(
    () => (canRequest ? completedRunId(latestRun, runs, messages) : null),
    [canRequest, latestRun, runs, messages],
  );
  const key = runId ? dismissKey(environmentId, runId) : null;
  const tKey = threadId ? threadCacheKey(environmentId, threadId) : null;
  const active = enabled && key !== null && !dismissed.has(key);
  const run = runs.findLast(
    (candidate) =>
      candidate.id === runId &&
      candidate.threadId === threadId &&
      (candidate.status === "completed" || candidate.status === "failed"),
  );

  // The answer's own next prompt is already in the loaded messages: no request, cache or model.
  // Keyed on the conversation only, so typing never recomputes it.
  const written = useMemo(
    () => (runId && messages ? threadNextPrompt(messages) : null),
    [runId, messages],
  );
  const desktopActive = typeof isDesktopEditor === "function" ? isDesktopEditor() : desktopEditor;
  // Completed local runs use the on-device offer regardless of provider settings.
  const localEditor = desktopActive && localEnvironment && run?.status === "completed";
  const { data } = useEnvironmentQuery(
    !written && canRequest && active && run && threadId
      ? orchestrationEnvironment.v2.promptSuggestion({ environmentId, input: { threadId } })
      : null,
  );
  // Older servers can return arbitrary native generator prose. Only the
  // guarded run-bound proposal can replace the immediate on-device choice.
  const proposal = data?.authored === true && data.runId === runId ? data.text : null;
  const authored = useMemo(
    () => (proposal && validProposal(proposal) ? proposal.trim() : null),
    [proposal],
  );

  const desktopEntry = key ? cachedDesktop.get(key) : undefined;
  // Memoize explicitly: React Compiler leaves these calls unmemoized around the
  // module-level desktop flag/cache reads, causing full-history tokenization on
  // every keystroke when ChatComposer re-renders.
  const {
    gatedAuthored,
    suggestion,
    suggestionOption,
    mergedOptions,
    firstRejectedRule,
  } = useMemo(() => {
    if (written) {
      const text = active && written.kind === "offer" ? written.text : null;
      return {
        gatedAuthored: text,
        suggestion: text,
        suggestionOption: null,
        mergedOptions: [] as Assignment[],
        firstRejectedRule: null,
      };
    }
    const needsValidation = active && (!desktopActive || authored !== null || !!desktopEntry);
    const priorOffered = needsValidation && tKey && runId ? priorOfferedForThread(tKey, runId) : [];
    const oppCtx = needsValidation && run && messages ? opportunityContext(run, messages, runs) : null;
    // For a completed worker report the signed local service uses the
    // thread title and final answer, never a peer message as the user's ask.
    const report = desktopEntry?.report && run && messages?.findLast(
      m => m.runId === run.id && m.role === "assistant" && !m.streaming,
    );
    const qualityCtx: SuggestionQualityContext | null = oppCtx
      ? {
          goal: oppCtx.request,
          originalGoal: oppCtx.history.find((t) => t.length >= 24),
          reply: oppCtx.reply,
          turnKind: oppCtx.turnKind,
          unfinished: oppCtx.unfinished,
          advisory: oppCtx.advisory,
          produced: oppCtx.produced,
          priorProduced: priorSuggestionResults(oppCtx),
          priorSuggestions: priorOffered,
          sentUserMessages: oppCtx.history,
        }
      : report && threadTitle ? {
          goal: threadTitle,
          reply: report.text,
          turnKind: "question_advice",
          advisory: true,
          priorSuggestions: priorOffered,
        } : null;

    // Desktop never offers the browser's local templates. Don't rank them against its history.
    const localOptions =
      !desktopActive && active && run && threadTitle !== undefined && messages
        ? assignmentsForTurn(threadTitle, run, messages, runs)
        : [];
    const localFallback =
      !desktopActive && active && run && messages ? threadOpportunity(run, messages, runs) : null;
    return rankPromptSuggestions({
      active,
      authored,
      agentWritten: data?.agentWritten === true,
      desktopEntry,
      localFallback,
      localOptions,
      qualityCtx,
    });
  }, [
    active,
    authored,
    canRequest,
    data?.agentWritten,
    desktopActive,
    desktopEntry,
    messages,
    run,
    runId,
    runs,
    tKey,
    threadTitle,
    written,
  ]);

  // The server checks the shared offer before the local editor can start. Only
  // a miss needs a generation payload. Remote threads stay on their own server.
  // If the daemon returned a quick local draft while a full brief is still
  // generating (pending=true), allow one follow-up fetch to pick up the ready brief.
  const waitingForFullBrief = desktopEntry?.pending === true;
  const fallbackKey =
    active && !written && localEditor && !gatedAuthored && (!desktopEntry || waitingForFullBrief)
      ? `${key}\u0000${waitingForFullBrief ? "refresh" : "initial"}`
      : null;
  const request = useRef<{ controller: AbortController; attempted: boolean; refreshCount: number } | null>(null);
  const startFallback = useEffectEvent((controller: AbortController) => {
    if (!key || !threadId || !run || !messages || hasDraft || desktopInFlight.has(key)) return;
    if (request.current?.attempted) return;
    if (controller.signal.aborted) return;
    const runKey = `${threadId}:${run.id}:${run.ordinal}`;
    if (request.current?.controller !== controller) return;
    request.current.attempted = true;
    desktopInFlight.set(key, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)]);
    void requestSuggestion({ byRun: true, runKey, threadId }, signal)
      .then((raw) => {
        if (controller.signal.aborted) return;
        const parsed = parseDesktopResponse(raw);
        if (!parsed.text && !parsed.options.length) {
          if (waitingForFullBrief) {
            recordDesktopSuggestion(key, {
              ...(desktopEntry ?? { text: null, options: [] }),
              pending: false,
            });
          }
          return;
        }
        recordDesktopSuggestion(key, parsed);
      })
      // Another attempt needs a newly opened eligible composer.
      .catch(() => {})
      .finally(() => {
        if (desktopInFlight.get(key) === controller) desktopInFlight.delete(key);
      });
  });

  // Keep an already dispatched request across edits. Typing before the quiet
  // period expires cancels the launch, and leaving the turn cancels either.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own a single cancellable request for this visible turn.
  useEffect(() => {
    if (!fallbackKey) return;
    const controller = new AbortController();
    request.current = { controller, attempted: false, refreshCount: 0 };
    return () => {
      request.current = null;
      if (key && desktopInFlight.get(key) === controller) desktopInFlight.delete(key);
      controller.abort();
    };
  }, [fallbackKey, key]);
  const ready = !!run && !!messages?.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the launch as soon as a draft, a newer answer or a cache hit arrives.
  useEffect(() => {
    if (!fallbackKey || hasDraft || !ready || request.current?.attempted) return;
    const delayMs = waitingForFullBrief ? 5_000 : 250;
    const timer = setTimeout(() => {
      const controller = request.current?.controller;
      if (controller && !controller.signal.aborted) startFallback(controller);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [fallbackKey, hasDraft, ready, messages, waitingForFullBrief]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- emit the quality-gate receipt once per rejected run.
  useEffect(() => {
    if (!key || !firstRejectedRule || suggestion !== null) return;
    const dedupeKey = `${key}\u0000${firstRejectedRule}`;
    if (reportedRejections.has(dedupeKey)) return;
    if (reportedRejections.size >= 128) reportedRejections.clear();
    reportedRejections.add(dedupeKey);
    reportUpgradeEvent({ outcome: "quality_rejected", rule: firstRejectedRule });
  }, [key, firstRejectedRule, suggestion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- record the actual visible run offer for telemetry and future non-repetition.
  useEffect(() => {
    if (tKey && runId && suggestion) {
      recordOfferedForRun(tKey, runId, [suggestion, ...mergedOptions.map((o) => o.text)]);
      suggestionTelemetry.noteOffered(
        tKey,
        runId,
        { text: suggestion, lensId: suggestionOption?.lensId ?? null },
        mergedOptions.map((o) => ({ text: o.text, lensId: o.lensId ?? null })),
      );
    }
  }, [tKey, runId, suggestion, suggestionOption?.lensId, mergedOptions]);

  return {
    suggestion,
    suggestionOption,
    /** True when the suggestion came with the answer, so Upgrade can insert it at once. */
    writtenByAnswer: written?.kind === "offer" && suggestion !== null,
    activeRunKey: run ? `${run.threadId}:${run.id}:${run.ordinal}` : undefined,
    previewRunKey: desktopActive && suggestion && run
      ? `${run.threadId}:${run.id}:${run.ordinal}`
      : undefined,
    options: mergedOptions,
    accept: (
      acceptedText: string,
      option?: Assignment | null,
      source: "tab" | "picker" = "tab",
    ) => {
      if (!tKey || !runId) return;
      const matched =
        option ?? mergedOptions.find((o) => o.text === acceptedText) ?? suggestionOption;
      suggestionTelemetry.noteAccepted(tKey, runId, acceptedText, matched?.lensId ?? null, source);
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
