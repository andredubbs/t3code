import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, watch } from "node:fs";
import { mkdir, readFile, rename, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import type { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread, OrchestrationV2ConversationMessage, OrchestrationV2PromptSuggestion, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  assignmentIntent,
  exact,
  extractProducedResult,
  opportunityContext,
  threadOpportunity,
} from "@t3tools/shared/assignmentSelection";
import {
  hasUnsafeSafeguardAction,
  isPersonMessage,
  threadNextPrompt,
  unsafeSuggestionAction,
  unsafeSuggestionText,
  visibleAnswerText,
} from "@t3tools/shared/nextPromptBlock";
import {
  evaluateSuggestionQuality,
  isWaitingOnHumanInput,
} from "@t3tools/shared/suggestionQualityGate";
import { checkSuggestion, SUGGESTION_STANDARD } from "@t3tools/shared/suggestionContract";
import {
  completedAnswers,
  echoes,
  generatorInstructions,
  hasPrivateText,
  hasSecretText,
  pressure,
  redactPrivateTokens,
  stop,
  stripTransportRefs,
  turnExcerpt,
} from "@t3tools/shared/strategicBrief";
import {
  assignmentDepth,
  cleanAssignment,
  MAX_SUGGESTION_CHARS,
} from "@t3tools/shared/promptUpgradeGuard";
import { WRITER } from "../../../desktop/prompt-upgrade/estate-writer.mjs";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import type { ThreadManagementService } from "./ThreadManagementService.ts";

type Records = {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "title" | "deletedAt"> &
    Partial<Pick<OrchestrationV2AppThread, "creationSource" | "lineage">>;
  readonly runs: readonly OrchestrationV2Run[];
  readonly messages: readonly OrchestrationV2ConversationMessage[];
};

// The active agent has already seen the evidence. Keep its optional
// suggestion until the final reply exists and can ground it.
const authored = new Map<string, { text: string; expires: number; offeredAt: number }>();
const keyFor = (run: OrchestrationV2Run) =>
  JSON.stringify([run.threadId, run.id, run.providerInstanceId]);
const unsafe = unsafeSuggestionText;

const canSuggestInThread = (thread: Records["thread"]) =>
  thread.deletedAt === null &&
  !(
    thread.lineage &&
    thread.creationSource &&
    isProviderNativeSubagentThread({
      lineage: thread.lineage,
      creationSource: thread.creationSource,
    })
  );

const unsafeAction = unsafeSuggestionAction;

function validText(text: string) {
  return (
    text.length >= 70 &&
    text.length <= MAX_SUGGESTION_CHARS &&
    !unsafe.test(text) &&
    !unsafeAction.test(text) &&
    !hasUnsafeSafeguardAction(text) &&
    !stop.test(text) &&
    !generatorInstructions.test(text) &&
    !pressure.test(text) &&
    !hasPrivateText(text) &&
    !/^(?:run (?:the )?(?:next )?tests?|check (?:the )?(?:logs?|status)|verify (?:the )?last (?:answer|change)|audit (?:everything|the codebase)|for [“"])\b|\b(?:my original request was|predict (?:the )?next (?:user )?(?:message|prompt)|return only (?:the |a )?prompt)\b/i.test(
      text,
    )
  );
}

export function rememberAssignment(run: OrchestrationV2Run, value: string) {
  const text = value.trim();
  if (run.status !== "running" || run.delegatedTaskId || !validText(text)) return false;
  const now = Date.now();
  for (const [key, entry] of authored) if (entry.expires <= now) authored.delete(key);
  const id = keyFor(run);
  // A later offer for the same answer replaces the earlier one, so a correction can.
  if (authored.get(id)?.text === text) return false;
  authored.delete(id);
  if (authored.size >= 128) authored.delete(authored.keys().next().value!);
  authored.set(id, { text, expires: now + 8 * 60 * 60 * 1000, offeredAt: now });
  return true;
}

const epochMillis = (at: unknown) =>
  typeof at === "string"
    ? Date.parse(at)
    : Number((at as { epochMilliseconds?: number }).epochMilliseconds);

function correctedAfter(run: OrchestrationV2Run, messages: Records["messages"], offeredAt: number) {
  return messages.some(
    (m) => m.runId === run.id && isPersonMessage(m) && epochMillis(m.createdAt) >= offeredAt,
  );
}

export function authoredFor(
  run: OrchestrationV2Run,
  messages: Records["messages"],
  runs: Records["runs"],
  candidate?: string,
  priorSuggestions: readonly string[] = [],
  preparedContext?: NonNullable<ReturnType<typeof opportunityContext>>,
  agentWritten = candidate === undefined,
) {
  const held = candidate ? undefined : authored.get(keyFor(run));
  const entry = candidate ? { text: candidate, expires: Infinity } : held;
  if (!entry || entry.expires <= Date.now() || !validText(entry.text)) return null;
  // Offered before the person's latest correction to this answer: it no longer stands.
  if (held && correctedAfter(run, messages, held.offeredAt)) return null;
  const ctx = preparedContext ?? opportunityContext(run, messages, runs);
  // The agent that did the work offers its own next step as written. Safety and
  // privacy were checked above, and a stopped thread has no context. Its wording
  // is not ours to grade. Only skip what was already sent, offered or is waiting.
  if (agentWritten) {
    const contract = checkSuggestion(entry.text, {
      goal: ctx?.request,
      originalGoal: ctx?.history.find((t) => t.length >= 24),
      advisory: Boolean(ctx?.advisory),
    });
    return !ctx ||
      !contract.ok ||
      ctx.recent.some((m) => m.text.includes(entry.text)) ||
      priorSuggestions.includes(entry.text) ||
      isWaitingOnHumanInput(ctx.reply)
      ? null
      : { runId: run.id, text: entry.text, authored: true as const, agentWritten: true as const };
  }
  const opening = entry.text.split(/(?<=[.!?])\s/)[0]!;
  if (
    !ctx ||
    ctx.recent.some((m) => m.text.includes(entry.text)) ||
    priorSuggestions.some(
      (p) => p.includes(opening) || entry.text.includes(p.split(/(?<=[.!?])\s/)[0] ?? p),
    ) ||
    echoes(entry.text, priorSuggestions) ||
    echoes(
      entry.text,
      ctx.recent.filter((m) => m.role === "user").map((m) => m.text),
    )
  )
    return null;
  const { request, reply } = ctx;
  if (isWaitingOnHumanInput(reply)) return null;
  const contract = checkSuggestion(entry.text, {
    goal: request,
    originalGoal: ctx.history.find((t) => t.length >= 24),
    advisory: Boolean(ctx.advisory),
  });
  if (!contract.ok) return null;
  const quality = evaluateSuggestionQuality(entry.text, {
    goal: request,
    originalGoal: ctx.history.find((t) => t.length >= 24),
    reply,
    turnKind: ctx.turnKind,
    unfinished: ctx.unfinished,
    advisory: ctx.advisory,
    produced: ctx.produced,
    priorSuggestions,
    sentUserMessages: ctx.history,
  });
  if (!quality.ok) return null;
  const intent = assignmentIntent(request);
  if (
    intent === "execute" &&
    /\b(?:keep this advisory|advice only|this is advisory|no changes|do not change anything)\b/i.test(
      entry.text,
    )
  )
    return null;
  if (
    ctx.advisory &&
    ((ctx.turnKind === "question_advice" &&
      !/^(?:who|how|why|what|could|would|should|if|when|where|is|are|can|compare|explain|recommend|evaluate|which|assess|before|now that|based on|given|with|since|for|considering|between|looking at|across|after|as\b|tell me|walk me through|break down|map out|trace|diagnose|outline|focus on|separate|clarify|quantify|estimate|confirm|reconcile|verify|check|let['’]s (?:compare|evaluate|weigh|check|look)|show me|help me (?:decide|understand|compare)|give me (?:a |your )?(?:recommendation|comparison|estimate|analysis)|i want (?:to know|a recommendation|to understand))\b/i.test(
        entry.text,
      )) ||
      /(?:^|[.!?;]\s+)(?:please\s+)?(?:build|install|implement|ship|deploy|publish|modify|run|execute|create|write|change|replace|start|enable|remove|fix|patch|edit)\s+(?:the|a|an|this|that|it|our|my)\b|\b(?:then|and|please)\s+(?:build|install|implement|ship|deploy|publish|modify|execute|create|write|replace|enable|remove)\s+(?:the|a|an|this|that|it|our|my)\b/i.test(
        entry.text,
      ))
  )
    return null;
  // Require distinct anchors in the task and the final evidence. A generic
  // proposal or one from the wrong conversation should never win on authority.
  const terms = (text: string) =>
    new Set(
      (text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(
        (w) =>
          !/^(?:with|from|that|this|have|would|should|what|more|work|want|make|into|when|does|will|only|then|every|where|their|these|instead|about|than|your|which|could|before|after|same|still|help|just|please|first|test|show|build|compare|real|using|already|need|there|across|through|other|result)$/.test(
            w,
          ),
      ),
    );
  const words = terms(entry.text);
  const overlap = (text: string) => [...terms(text)].filter((w) => words.has(w));
  const evidence = overlap(reply);
  if (!evidence.length || new Set([...evidence, ...overlap(request)]).size < 2) return null;
  if (
    !overlap(request).length &&
    !(ctx.history.length && evidence.length >= 3 && request.length < 180)
  ) {
    // A terse follow-up can change a constraint without naming the subject.
    // Require independent agreement from the prior human and current answer.
    const previous = ctx.recent.slice(0, -2).findLast((m) => m.role === "user");
    if (
      request.length > 150 ||
      !previous ||
      previous.createdBy !== "user" ||
      previous.text.includes("t3-citation:") ||
      stop.test(previous.text) ||
      hasPrivateText(previous.text) ||
      generatorInstructions.test(previous.text) ||
      exact.test(previous.text) ||
      !overlap(previous.text).some((word) => evidence.includes(word))
    )
      return null;
  }
  return { runId: run.id, text: entry.text, authored: true as const };
}

function latestSuggestableRun(
  runs: Records["runs"],
  messages: Records["messages"],
  threadId: ThreadId,
): OrchestrationV2Run | null {
  const run = runs.findLast((r) => r.status !== "cancelled" || r.startedAt !== null);
  if (!run || run.threadId !== threadId) return null;
  if (run.status === "completed") return run;
  if (run.status === "failed") {
    // Prefer failed-run root-cause recovery when the failed run itself produced a diagnosable context.
    if (opportunityContext(run, messages, runs)) return run;
    // Otherwise (e.g., failed before producing a reply), fall back to the prior completed run
    // in the same context instead of leaving the composer permanently empty.
    if (!run.freshContext) {
      const prior = runs.findLast(
        (r) =>
          r.threadId === threadId &&
          r.status === "completed" &&
          !r.delegatedTaskId &&
          r.ordinal < run.ordinal,
      );
      return prior ?? null;
    }
  }
  return null;
}

/**
 * The estate writer is the only author. What it saved for this run is shown as written, on every
 * app: long, in the person's own voice and never regraded. A stop retires it.
 */
async function writtenBrief(
  stateDir: string,
  run: OrchestrationV2Run,
  messages: Records["messages"],
): Promise<OrchestrationV2PromptSuggestion> {
  const said = messages.filter(isPersonMessage);
  const last = said.at(-1);
  if (last && stop.test(last.text)) return null;
  const { current, writer } = await loadOpportunity(stateDir, run);
  return writer === WRITER && current && !said.some((m) => m.text.includes(current))
    ? { runId: run.id, text: current, authored: true as const, agentWritten: true as const }
    : null;
}

type Runtime = { readonly stateDir: string; readonly localOnly?: boolean };

function watchOpportunityFile(stateDir: string, threadId: ThreadId): Stream.Stream<null> {
  const dir = join(stateDir, "composer-opportunities");
  const target = digest(String(threadId));
  return Stream.callback<null>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          try {
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
          } catch {
            return null;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const watcher = watch(dir, { persistent: false }, (_event, filename) => {
              if (filename && String(filename) !== target) return;
              if (timer) clearTimeout(timer);
              timer = setTimeout(() => {
                timer = undefined;
                Queue.offerUnsafe(queue, null);
              }, 150);
              timer.unref?.();
            });
            watcher.on("error", () => {});
            return {
              close() {
                if (timer) clearTimeout(timer);
                watcher.close();
              },
            };
          } catch {
            return null;
          }
        }),
        (handle) => Effect.sync(() => handle?.close()),
      ).pipe(Effect.asVoid),
    { bufferSize: 1, strategy: "sliding" },
  );
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const cachePath = (root: string, run: OrchestrationV2Run) =>
  join(root, "composer-opportunities", digest(String(run.threadId)));
// A previously valid assignment stays available during a background
// refresh. Only a proposal authored under the current brief is a cache hit.
export const briefRevision = digest(assignmentDepth);
export type OfferMetaRecord = {
  readonly at?: string;
  readonly angle?: string;
  readonly candidateCount?: number;
  readonly activeRubricIds?: readonly string[];
  readonly modelRoute?: string;
  readonly btScore?: number | null;
  readonly rubricScore?: number | null;
  readonly optimizerMode?: string;
  readonly style?: string | null;
  readonly provider?: string;
  readonly policyDigest?: string | null;
};
type StoredOpportunity = {
  readonly writer?: string;
  readonly backend?: string;
  readonly asked?: string;
  readonly at?: number;
  readonly revision?: string;
  readonly key: string;
  readonly text: string;
  readonly history?: readonly { readonly key: string; readonly text: string }[];
  readonly offerMeta?: Readonly<Record<string, OfferMetaRecord>>;
};

function sanitizeOfferMeta(meta?: OfferMetaRecord | null): OfferMetaRecord | null {
  if (!meta || typeof meta !== "object") return null;
  const cleanId = (v: unknown, max = 64) =>
    typeof v === "string" && /^[a-z0-9_.:/-]{1,64}$/i.test(v.trim())
      ? v.trim().slice(0, max)
      : undefined;
  const cleanRubricIds = Array.isArray(meta.activeRubricIds)
    ? meta.activeRubricIds
        .filter((id): id is string => typeof id === "string" && /^[a-z0-9_:-]{2,64}$/i.test(id))
        .slice(0, 8)
    : undefined;
  const cleanDigest =
    typeof meta.policyDigest === "string" && /^[a-f0-9]{12,64}$/i.test(meta.policyDigest)
      ? meta.policyDigest
      : null;
  return {
    at:
      typeof meta.at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(meta.at)
        ? meta.at.slice(0, 40)
        : new Date().toISOString(),
    angle: cleanId(meta.angle) ?? "unknown",
    candidateCount:
      typeof meta.candidateCount === "number" && Number.isFinite(meta.candidateCount)
        ? meta.candidateCount
        : 1,
    activeRubricIds: cleanRubricIds ?? [],
    modelRoute: cleanId(meta.modelRoute) ?? "unknown",
    btScore:
      typeof meta.btScore === "number" && Number.isFinite(meta.btScore)
        ? Number(meta.btScore.toFixed(4))
        : null,
    rubricScore:
      typeof meta.rubricScore === "number" && Number.isFinite(meta.rubricScore)
        ? Number(meta.rubricScore.toFixed(4))
        : null,
    optimizerMode: cleanId(meta.optimizerMode) ?? "hybrid_selective",
    style: cleanId(meta.style) ?? null,
    provider: cleanId(meta.provider) ?? "other",
    policyDigest: cleanDigest,
  };
}

const readOpportunityRecord = async (
  root: string,
  run: OrchestrationV2Run,
): Promise<StoredOpportunity | null> => {
  try {
    const parsed = JSON.parse(await readFile(cachePath(root, run), "utf8")) as StoredOpportunity;
    if (typeof parsed?.key === "string" && typeof parsed?.text === "string") return parsed;
  } catch {
    /* No matching saved suggestion. */
  }
  return null;
};

export async function persistOpportunity(
  root: string,
  run: OrchestrationV2Run,
  text: string,
  revision?: string,
  superseded?: string,
  meta?: OfferMetaRecord | null,
) {
  const file = cachePath(root, run);
  const runDigest = digest(keyFor(run));
  const existing = await readOpportunityRecord(root, run);
  const priorHistory: { key: string; text: string }[] = Array.isArray(existing?.history)
    ? existing.history.filter((item): item is { key: string; text: string } =>
        Boolean(item && typeof item.key === "string" && typeof item.text === "string"),
      )
    : existing?.text
      ? [{ key: existing.key, text: existing.text }]
      : [];
  // Previously displayed suggestions belong in the repeat filter. Older
  // app versions can otherwise re-save their in-memory answer on each visit.
  const replaced =
    superseded && superseded !== text && existing?.key === runDigest && existing.text === superseded
      ? [{ key: digest(JSON.stringify([runDigest, superseded])), text: superseded }]
      : [];
  const nextHistory = [
    ...priorHistory.filter((item) => item.key !== runDigest && item.text !== text),
    ...replaced,
    { key: runDigest, text },
  ].slice(-8);
  const retainedKeys = new Set(nextHistory.map((item) => item.key));
  const nextOfferMeta: Record<string, OfferMetaRecord> = {};
  if (existing?.offerMeta && typeof existing.offerMeta === "object") {
    for (const [k, v] of Object.entries(existing.offerMeta)) {
      if (retainedKeys.has(k) && v && typeof v === "object") {
        const clean = sanitizeOfferMeta(v);
        if (clean) nextOfferMeta[k] = clean;
      }
    }
  }
  const cleanMeta = sanitizeOfferMeta(meta);
  if (cleanMeta) nextOfferMeta[runDigest] = cleanMeta;
  const tmp = file + "." + randomUUID();
  await mkdir(join(root, "composer-opportunities"), { mode: 0o700, recursive: true });
  try {
    await writeFile(
      tmp,
      JSON.stringify({
        key: runDigest,
        text,
        history: nextHistory,
        revision,
        ...(Object.keys(nextOfferMeta).length ? { offerMeta: nextOfferMeta } : {}),
      }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Save the estate writer's message. Apps show it as written, however long it is. */
export async function persistBrief(
  root: string,
  run: OrchestrationV2Run,
  text: string,
  backend: string,
  asked?: string,
  at = Date.now(),
) {
  const file = cachePath(root, run);
  const runDigest = digest(keyFor(run));
  const existing = await readOpportunityRecord(root, run);
  const history = [
    ...(Array.isArray(existing?.history) ? existing.history : []).filter(
      (item) => item && item.key !== runDigest && item.text !== text,
    ),
    { key: runDigest, text },
  ].slice(-8);
  const tmp = file + "." + randomUUID();
  await mkdir(join(root, "composer-opportunities"), { mode: 0o700, recursive: true });
  try {
    await writeFile(
      tmp,
      JSON.stringify({ key: runDigest, text, history, writer: WRITER, backend, asked, at }),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export const loadOpportunity = async (root: string, run: OrchestrationV2Run) => {
  const record = await readOpportunityRecord(root, run);
  const runDigest = digest(keyFor(run));
  if (!record)
    return {
      current: "",
      writer: undefined,
      last: undefined,
      fresh: false,
      agentWritten: false,
      priorSuggestions: [] as string[],
      offerMeta: null as OfferMetaRecord | null,
    };
  const history = Array.isArray(record.history)
    ? record.history
    : record.text
      ? [{ key: record.key, text: record.text }]
      : [];
  const priorSuggestions = history
    .filter((item) => item.key !== runDigest && typeof item.text === "string" && item.text.trim())
    .map((item) => item.text.trim())
    .slice(-8);
  return {
    current: record.key === runDigest ? record.text : "",
    writer: record.key === runDigest ? record.writer : undefined,
    // The writer's last message for this thread, whichever run it was written for.
    last:
      record.writer === WRITER
        ? { text: record.text, backend: record.backend, asked: record.asked, at: record.at }
        : undefined,
    fresh: record.key === runDigest && record.revision === briefRevision,
    // Every generated offer is saved with the brief revision that produced it.
    agentWritten: record.key === runDigest && !record.revision && !record.offerMeta?.[runDigest],
    priorSuggestions,
    offerMeta: record.offerMeta?.[runDigest] ?? null,
  };
};

const suggestions = (records: Records | null, runtime: Runtime) => {
  if (!records || !canSuggestInThread(records.thread)) return Stream.succeed(null);
  const run = latestSuggestableRun(records.runs, records.messages, records.thread.id);
  if (!run) return Stream.succeed(null);
  return Stream.fromEffect(
    Effect.promise(() => writtenBrief(runtime.stateDir, run, records.messages).catch(() => null)),
  );
};

export function subscribePhoneSuggestions(
  threadId: ThreadId,
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  events: Pick<
    OrchestrationEventStore["Service"],
    "latestApplicationSequence" | "streamProjectedApplicationEvents"
  >,
  settings: Pick<ServerSettingsService["Service"], "getSettings" | "subscribeChanges">,
  runtime?: Runtime,
): Stream.Stream<OrchestrationV2PromptSuggestion> {
  const read = Effect.gen(function* () {
    const currentSettings = yield* settings.getSettings;
    if (!currentSettings.promptSuggestionsEnabled) return null;
    const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      latestRunLimit: 8,
      recentMessageLimit: 500,
      messageRoles: ["user", "assistant"],
    });
    return records.thread.id === threadId ? records : null;
  }).pipe(Effect.orElseSucceed(() => null));
  return Stream.unwrap(
    Effect.gen(function* () {
      // Capture the cursor before the initial read. Completions during that read
      // are replayed, including runs whose adapters never emit a suggestion.
      const afterSequence = yield* events.latestApplicationSequence;
      const changes = yield* settings.subscribeChanges;
      const updates = events.streamProjectedApplicationEvents({
        afterSequence,
        project: ({ sequence }) => ({ sequence }),
        filter: (stored) => {
          if (!("event" in stored) || stored.event.threadId !== threadId) return false;
          const event = stored.event;
          return (
            event.type === "run.created" ||
            event.type === "run.updated" ||
            event.type === "thread.deleted" ||
            (event.type === "message.updated" && !event.payload.streaming)
          );
        },
      });
      const baseTriggers = Stream.merge(updates, changes);
      const triggers = runtime
        ? Stream.merge(baseTriggers, watchOpportunityFile(runtime.stateDir, threadId), {
            haltStrategy: "left",
          })
        : baseTriggers;
      const snapshots = Stream.concat(Stream.succeed(null), triggers).pipe(
        Stream.mapEffect(() => read),
      );
      const results = snapshots.pipe(
        Stream.switchMap((records) =>
          runtime ? suggestions(records, runtime) : Stream.succeed(null),
        ),
      );
      return results.pipe(
        Stream.changesWith((a, b) => a?.runId === b?.runId && a?.text === b?.text),
      );
    }),
  ).pipe(Stream.catch(() => Stream.succeed(null)));
}
