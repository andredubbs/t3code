import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PromptSuggestion,
  OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import { assignmentsForTurn } from "@t3tools/shared/assignmentSelection";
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
  const choice = assignmentsForTurn(thread.title, run, messages, runs)[0];
  return choice ? { runId: run.id, text: choice.text } : null;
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
