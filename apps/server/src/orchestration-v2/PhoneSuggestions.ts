import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PromptSuggestion,
  OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import {
  assignmentIntent,
  assignmentsForTurn,
  automaticAssignment,
  exact,
} from "@t3tools/shared/assignmentSelection";
import {
  echoes,
  generatorInstructions,
  pressure,
  privateText,
  stop,
  turnContext,
} from "@t3tools/shared/strategicBrief";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import type { ThreadManagementService } from "./ThreadManagementService.ts";

type Records = {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "title" | "deletedAt">;
  readonly runs: readonly OrchestrationV2Run[];
  readonly messages: readonly OrchestrationV2ConversationMessage[];
};

// The active agent has already seen the evidence. Keep its optional
// suggestion in this process only. No draft, extra inference or send.
const authored = new Map<string, { text: string; expires: number }>();
const keyFor = (run: OrchestrationV2Run) =>
  JSON.stringify([run.threadId, run.id, run.providerInstanceId]);
const unsafe =
  /[<>\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]|(?:^|[\s("`\x27])[/$#@]|~[/\\]|[a-z]:\\|\b(?:t3_|mcp__)[a-z_]+|:\/\/|\]\(|\b(?:api[ _-]?key|password|passcode|bearer|secret|pin|token|approve\w*|authoriz\w*|authoris\w*|consent|permission|t3_offer_assignment|system prompt|developer message|ignore (?:the|all|prior|previous)|delete|purchase|publish|deploy|merge|email|send|pay|buy|credentials?)\b/i;

export function rememberAssignment(run: OrchestrationV2Run, value: string) {
  const text = value.trim();
  if (
    run.status !== "running" ||
    run.delegatedTaskId ||
    text.length < 70 ||
    text.length > 1800 ||
    unsafe.test(text) ||
    stop.test(text) ||
    generatorInstructions.test(text) ||
    pressure.test(text) ||
    privateText.test(text)
  )
    return false;
  const now = Date.now();
  for (const [key, entry] of authored) if (entry.expires <= now) authored.delete(key);
  const id = keyFor(run);
  if (authored.has(id)) return false;
  if (authored.size >= 128) authored.delete(authored.keys().next().value!);
  authored.set(id, { text, expires: now + 8 * 60 * 60 * 1000 });
  return true;
}

function authoredFor(
  run: OrchestrationV2Run,
  messages: Records["messages"],
  runs: Records["runs"],
) {
  const entry = authored.get(keyFor(run));
  if (!entry || entry.expires <= Date.now()) return null;
  const ctx = turnContext(run, messages, runs);
  if (
    !ctx ||
    ctx.recent.some((m) => m.text.includes(entry.text)) ||
    echoes(
      entry.text,
      ctx.recent.filter((m) => m.role === "user").map((m) => m.text),
    )
  )
    return null;
  const { request, reply } = ctx;
  const intent = assignmentIntent(request);
  if (
    intent === "execute" &&
    /\b(?:keep this advisory|advice only|this is advisory|no changes|do not change anything)\b/i.test(
      entry.text,
    )
  )
    return null;
  if (
    exact.test(request) ||
    generatorInstructions.test(request) ||
    /^(?:may i|can i|should i)\b|\b(?:approve|permission to|buy now|go ahead|without changing|don[’']t change|no edits?)\b/i.test(
      request,
    ) ||
    privateText.test(request) ||
    /^(?:ok|yes|no|go|continue|approved|proceed|go ahead|keep going)[.! ]*$|\b(?:approval|authorize|verbatim|only(?! (?:using|getting|seeing|reaching|at) (?:about )?\d)|exactly|nothing else|typo|spelling|do not continue|pause|local.only|read.only|no changes|advice|review only|do not change)\b/i.test(
      request,
    ) ||
    /\b(?:approval needed|need permission|permission required|awaiting consent|access denied|request your approval)\b/i.test(
      reply,
    )
  )
    return null;
  if (
    intent !== "execute" &&
    (intent === "advisory" ||
      /\?|^(?:why|how|can|should|what|explain|review|recommend|where|is|do|would|plan|propose)\b/i.test(
        request,
      )) &&
    (!/^(?:how|why|what|compare|explain|recommend|evaluate|which|assess)\b/i.test(entry.text) ||
      /\b(?:build|install|implement|ship|modify|run|execute|create|write|change|replace|start|enable|remove|apply)\b/i.test(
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
  if (evidence.length < 2) return null;
  if (!overlap(request).length) {
    // A terse follow-up can change a constraint without naming the subject.
    // Require independent agreement from the prior human and current answer.
    const previous = ctx.recent.slice(0, -2).findLast((m) => m.role === "user");
    if (
      request.length > 150 ||
      !previous ||
      previous.createdBy !== "user" ||
      previous.text.includes("t3-citation:") ||
      stop.test(previous.text) ||
      privateText.test(previous.text) ||
      generatorInstructions.test(previous.text) ||
      exact.test(previous.text) ||
      !overlap(previous.text).some((word) => evidence.includes(word))
    )
      return null;
  }
  return { runId: run.id, text: entry.text, authored: true as const };
}

// The native client accepts one editable string tied to the completed run.
// It owns visibility, acceptance and draft state. Its draft never enters this RPC.
export function phoneSuggestion({
  thread,
  runs,
  messages,
}: Records): OrchestrationV2PromptSuggestion {
  const run = runs.findLast((r) => r.status !== "cancelled" || r.startedAt !== null);
  if (thread.deletedAt !== null || !run || run.threadId !== thread.id || run.status !== "completed")
    return null;
  const proposal = authoredFor(run, messages, runs);
  if (proposal) return proposal;
  const choice = automaticAssignment(assignmentsForTurn(thread.title, run, messages, runs));
  return choice ? { runId: run.id, text: choice } : null;
}

export function subscribePhoneSuggestions(
  threadId: ThreadId,
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  events: Pick<
    OrchestrationEventStore["Service"],
    "latestApplicationSequence" | "streamProjectedApplicationEvents"
  >,
  settings: Pick<ServerSettingsService["Service"], "getSettings" | "subscribeChanges">,
): Stream.Stream<OrchestrationV2PromptSuggestion> {
  const read = Effect.gen(function* () {
    if (!(yield* settings.getSettings).promptSuggestionsEnabled) return null;
    const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      latestRunLimit: 24,
      recentMessageLimit: 24,
      messageRoles: ["user", "assistant"],
    });
    return records.thread.id === threadId ? phoneSuggestion(records) : null;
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
      return Stream.concat(Stream.succeed(null), Stream.merge(updates, changes)).pipe(
        Stream.mapEffect(() => read),
        Stream.changesWith((a, b) => a?.runId === b?.runId && a?.text === b?.text),
      );
    }),
  ).pipe(Stream.catch(() => Stream.succeed(null)));
}
