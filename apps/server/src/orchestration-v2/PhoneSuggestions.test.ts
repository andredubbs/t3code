import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread, OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { loadOpportunity, persistBrief, subscribePhoneSuggestions } from "./PhoneSuggestions.ts";

const thread = {
  id: ThreadId.make("composer-thread"),
  title: "Composer suggestions",
  deletedAt: null,
} satisfies Pick<OrchestrationV2AppThread, "id" | "title" | "deletedAt">;
const request = "Improve the composer suggestions.";
const reply = "Research quality remains unverified across providers.";

function message(
  run: OrchestrationV2Run,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2ConversationMessage {
  const at = role === "user" ? run.requestedAt : (run.completedAt ?? run.requestedAt);
  return {
    id: role === "user" ? run.userMessageId : MessageId.make(`answer-${run.id}`),
    threadId: run.threadId,
    runId: run.id,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "mobile" : "provider",
    createdAt: at,
    updatedAt: at,
  };
}

function turn(ordinal: number, overrides: Partial<OrchestrationV2Run> = {}) {
  const at = DateTime.add(DateTime.makeUnsafe("2026-01-05T12:00:00Z"), { minutes: ordinal });
  const providerInstanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  const run: OrchestrationV2Run = {
    id: RunId.make(`run-${ordinal}`),
    threadId: thread.id,
    ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "test-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`request-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
  return { run, ask: message(run, "user", request), answer: message(run, "assistant", reply) };
}

type Params = Parameters<typeof subscribePhoneSuggestions>;
type Turn = ReturnType<typeof turn>;

// One read of the thread, as each app's composer subscribes to it.
const offered = (root: string, turns: Turn[], messages = turns.flatMap((t) => [t.ask, t.answer])) =>
  Stream.runCollect(
    subscribePhoneSuggestions(
      thread.id,
      {
        getThreadRecords: () => Effect.succeed({ thread, runs: turns.map((t) => t.run), messages }),
      } as unknown as Params[1],
      {
        latestApplicationSequence: Effect.succeed(0),
        streamProjectedApplicationEvents: () => Stream.empty,
      },
      {
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, promptSuggestionsEnabled: true }),
        subscribeChanges: Effect.succeed(Stream.empty),
      },
      { stateDir: root, localOnly: true },
    ).pipe(Stream.take(2)),
  ).pipe(Effect.map((values) => Array.from(values).at(-1) ?? null));

const scratch = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "brief-"))),
  (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
);

// Long, profane and full of words the old graders refused. It is the writer's, so it is shown.
const brief = [
  "I want the whole estate to stop asking me the same fucking thing twice. Go ahead and merge it.",
  "Check the landing path, publish nothing, and make the second case work without me. ".repeat(60),
].join("\n\n");

it.effect("shows the writer's saved message exactly as written, however long", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const first = turn(1);
    yield* Effect.promise(() => persistBrief(root, first.run, brief, "claude-opus-5-5"));
    expect(yield* offered(root, [first])).toEqual({
      runId: first.run.id,
      text: brief,
      authored: true,
      agentWritten: true,
    });
  }),
);

it.effect("offers nothing an agent wrote into its reply", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const { run, ask, answer } = turn(1);
    const reply = {
      ...answer,
      text: `Done.\n\n\`\`\`next-prompt\nBuild one shared queue so every machine picks up the next job.\n\`\`\``,
    };
    expect(yield* offered(root, [{ run, ask, answer: reply }])).toBeNull();
  }),
);

it.effect("retires the message on a stop, after it is sent, and when a new turn starts", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const first = turn(1);
    yield* Effect.promise(() => persistBrief(root, first.run, brief, "claude-opus-5-5"));
    const stopped = { ...first, ask: { ...first.ask, text: "Please stop here." } };
    expect(yield* offered(root, [stopped])).toBeNull();
    const sent = { ...first, ask: { ...first.ask, text: brief } };
    expect(yield* offered(root, [sent])).toBeNull();
    const next = turn(2, { status: "running", completedAt: null });
    expect(yield* offered(root, [first, next])).toBeNull();
  }),
);

it.effect("keeps earlier messages so the writer does not repeat them", () =>
  Effect.gen(function* () {
    const root = yield* scratch;
    const first = turn(1);
    const second = turn(2);
    yield* Effect.promise(() => persistBrief(root, first.run, "First idea.", "a"));
    yield* Effect.promise(() => persistBrief(root, second.run, "Second idea.", "a"));
    const stored = yield* Effect.promise(() => loadOpportunity(root, second.run));
    expect(stored).toMatchObject({ current: "Second idea.", writer: "estate-1" });
    expect(stored.priorSuggestions).toEqual(["First idea."]);
  }),
);
