// oxlint-disable effecttsgo/node-builtin-import -- seeds the saved suggestion file the server reads
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  markSuggestedMessage,
  offeredPrompts,
  suggestionOrigin,
  withSuggestionOrigin,
} from "./SuggestedMessage.ts";

const SAVED =
  "Rebuild the trip planner around one shared map so every stop, booking and note lives on it, and drop the day list entirely.";
const OFFERED =
  "Replace the recipe box with a weekly cooking plan that writes the shopping list by itself and learns what we skip.";

it("tells a sent suggestion from the person's own words", () => {
  expect(suggestionOrigin(SAVED, [OFFERED, SAVED])).toEqual({ typed: "" });
  expect(suggestionOrigin(`  ${SAVED.replaceAll(" ", "\n")} `, [SAVED])).toEqual({ typed: "" });
  expect(suggestionOrigin(`First: ${SAVED} But keep the day list.`, [SAVED])).toEqual({
    typed: "First: But keep the day list.",
  });
  expect(suggestionOrigin("I want the day list gone.", [SAVED])).toBeNull();
  expect(suggestionOrigin(SAVED.replace("drop", "keep"), [SAVED])).toBeNull();
  // Short offers count only when the whole message is one.
  expect(suggestionOrigin("Yes, ship it.", ["Yes, ship it."])).toEqual({ typed: "" });
  expect(suggestionOrigin("Yes, ship it. Then stop.", ["Yes, ship it."])).toBeNull();
  expect(suggestionOrigin("", [""])).toBeNull();
});

it("reads the prompt an answer offered, never a declined one", () => {
  expect(offeredPrompts(`Done.\n\n\`\`\`next-prompt\n${OFFERED}\n\`\`\``)).toEqual([OFFERED]);
  expect(offeredPrompts("Which one?\n\n```next-prompt\nnone\n```")).toEqual([]);
  expect(offeredPrompts("```ts\nconst a = 1;\n```")).toEqual([]);
});

it("tells the agent, and leaves every other message alone", () => {
  const user = { createdBy: "user", creationSource: "mobile" } as const;
  const sent = withMessageSenderNote({ ...user, context: { suggestion: { typed: "" } } }, SAVED);
  expect(sent.endsWith(`\n\n${SAVED}`)).toBe(true);
  expect(sent).toContain("the user sent it unchanged");
  expect(sent).toContain("the suggested wording is not theirs");
  expect(sent).not.toContain("first tell them");
  expect(
    withMessageSenderNote({ ...user, context: { suggestion: { typed: "Keep the list." } } }, SAVED),
  ).toContain('The user typed only this part: "Keep the list."');
  expect(withMessageSenderNote(user, SAVED)).toBe(SAVED);
  expect(withMessageSenderNote({ ...user, context: {} }, SAVED)).toBe(SAVED);
});

it("keeps the rest of a message's context when the origin changes", () => {
  const records = [] as const;
  const marked = withSuggestionOrigin({ version: 1, records }, { typed: "" });
  expect(marked).toEqual({ version: 1, records, suggestion: { typed: "" } });
  expect(withSuggestionOrigin(marked, null)).toEqual({ version: 1, records });
  expect(withSuggestionOrigin(undefined, null)).toBeUndefined();
});

const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "suggested-message" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-suggested-message-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

it.effect("marks what the server saved or an answer offered, from either app", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-suggested");
    const runId = RunId.make("queued");
    const messageId = MessageId.make("queued");
    const config = yield* ServerConfig.ServerConfig;
    const directory = NodePath.join(config.stateDir, "composer-opportunities");
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(directory, NodeCrypto.createHash("sha256").update(threadId).digest("hex")),
      JSON.stringify({ text: "Something newer that was never sent.", history: [{ text: SAVED }] }),
    );
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        threadCreatedEvent("suggested:thread", makeThread(threadId, now), now),
        messageUpdatedEvent(
          "suggested:answer",
          makeMessage(threadId, MessageId.make("answer"), now, {
            role: "assistant",
            text: `Done.\n\n\`\`\`next-prompt\n${OFFERED}\n\`\`\``,
          }),
          now,
        ),
        messageUpdatedEvent(
          "suggested:queued",
          makeMessage(threadId, messageId, now, {
            runId,
            role: "user",
            text: SAVED,
            context: { version: 1, records: [], suggestion: { typed: "" } },
          }),
          now,
        ),
        runEvent(
          "suggested:run",
          "run.created",
          makeRun(threadId, runId, now, { status: "queued", userMessageId: messageId }),
        ),
      ],
    });
    const send = (
      text: string,
      extra: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
    ) =>
      markSuggestedMessage({
        type: "message.dispatch",
        commandId: CommandId.make("send"),
        threadId,
        messageId: MessageId.make("send"),
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "mobile",
        dispatchMode: { type: "start_immediately" },
        ...extra,
      });
    expect((yield* send(SAVED)).context?.suggestion).toEqual({ typed: "" });
    expect((yield* send(OFFERED, { creationSource: "web" })).context?.suggestion).toEqual({
      typed: "",
    });
    expect((yield* send("Leave my trip planner alone.")).context).toBeUndefined();
    // Another agent's message already names its sender, and a client cannot make the claim itself.
    expect((yield* send(SAVED, { createdBy: "agent" })).context).toBeUndefined();
    const forged = { version: 1 as const, records: [], suggestion: { typed: "" } };
    expect((yield* send("My own words.", { context: forged })).context).toEqual({
      version: 1,
      records: [],
    });
    const edit = (text: string) =>
      markSuggestedMessage<Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>>({
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId,
        runId,
        text,
      });
    expect((yield* edit("I rewrote this myself.")).context).toEqual({ version: 1, records: [] });
    expect((yield* edit(`${SAVED} Not the bookings.`)).context?.suggestion).toEqual({
      typed: "Not the bookings.",
    });
  }).pipe(Effect.provide(layerTest)),
);
