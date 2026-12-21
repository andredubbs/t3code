import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  MessageId,
  PlanId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  contextUsageForHandoff,
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
  handoffByteCap,
  handoffCoverage,
  historyCost,
  historyResponseItems,
  limitCommandOutput,
  selectHistory,
  historicalMessage,
} from "@t3tools/provider-core/server/handoffBudget";
import { projectContextHandoffForWire } from "./WireProjection.ts";
import { deliverContextHandoffs, HANDOFF_CONTINUITY_GUIDANCE } from "./ContextHandoffDelivery.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHandoff = Schema.decodeUnknownSync(OrchestrationV2ContextHandoff);

const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const providerThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:target"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: RunId.make("run:source"),
  providerThreadId: ProviderThreadId.make("provider-thread:source"),
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages,
    coverage: "Historical context; retrieve thread:handoff with t3_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget", () => {
  it("keeps old preview handoffs readable and delivery history off the wire", () => {
    const projected = projectContextHandoffForWire({
      ...handoff,
      summaryText: "private transcript and command output",
      delivery: {
        nativeThreadId: "native:target",
        status: "injected",
        itemIds: [messages[0]!.itemId],
      },
    });
    assert.equal(projected.summaryText, "");
    assert.isUndefined(projected.history);
    assert.deepEqual(projected.delivery, {
      nativeThreadId: "native:target",
      status: "injected",
      itemIds: [],
    });
    assert.equal(decodeHandoff(projected).id, handoff.id);
    assert.deepEqual(handoff.history?.messages, messages);
  });
  it("carries command outcomes as attributed activity and excludes reasoning", () => {
    const base = {
      id: TurnItemId.make("item:command"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const plan = historicalMessage({
      ...base,
      type: "todo_list",
      planId: PlanId.make("plan:handoff"),
      steps: [
        { id: "1", status: "completed", text: "Inspect" },
        { id: "2", status: "running", text: "Build" },
        { id: "3", status: "pending", text: "Verify" },
      ],
    })!;
    assert.equal(plan.role, "assistant");
    assert.include(plan.text, "[completed] Inspect\n[running] Build\n[pending] Verify");
    const command = historicalMessage({
      ...base,
      type: "command_execution",
      input: "vp test",
      output: "Failure near the end: " + "界".repeat(300),
      exitCode: 1,
    });
    assert.equal(command?.role, "assistant");
    assert.equal(command?.kind, "command_execution");
    assert.include(command!.text, "Exit code: 1");
    assert.include(command!.text, "界".repeat(300));
    assert.equal(
      historicalMessage({
        ...base,
        type: "file_change",
        fileName: "src/a.ts",
        changes: [
          { operation: "update", path: "src/a.ts" },
          { operation: "add", path: "src/b.ts" },
          { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
        ],
      })?.text,
      "File change: src/a.ts, src/b.ts, src/new.ts",
    );
    assert.equal(
      historicalMessage({ ...base, type: "file_change", fileName: "src/a.ts", changes: [] })?.text,
      "File change: src/a.ts",
    );
    assert.isNull(
      historicalMessage({
        ...base,
        type: "reasoning",
        text: "private reasoning",
        streaming: false,
      }),
    );
    assert.equal(historyResponseItems([command!], "Activity")[1]?.type, "message");
  });

  it("carries only the latest checklist through both budgets without displacing human steering", () => {
    const first = { ...message("old", "assistant", "Previous scope"), kind: "todo_list" };
    const plan = { ...first, itemId: TurnItemId.make("plan"), text: "Build and verify" };
    const stop = { ...message("stop", "user", "Review only"), createdBy: "user" as const };
    const noise = { ...message("log", "assistant", "x".repeat(3500)), kind: "command_execution" };
    const select = (items: OrchestrationV2HistoricalMessage[], budget = 6000) =>
      selectHistory({ messages: items, coverage: "History", budget }).messages;
    const prepared = select([first, plan, noise, stop]);
    assert.deepEqual(prepared, [plan, noise, stop]);
    assert.deepEqual(select(prepared, 1900), [plan, stop]);
    const older = message("scope", "user", "Only use the local files");
    const largePlan = { ...plan, text: "x".repeat(2400) };
    const instructions = [message("start", "user", "Research"), older, stop];
    assert.deepEqual(select([...instructions, largePlan], 3400), instructions);
    assert.deepEqual(select([first, { ...plan, text: "x".repeat(8000) }, stop]), [stop]);
  });

  it("keeps dynamic tool calls such as Read and MCP calls in the handoff history", () => {
    const read = historicalMessage({
      id: TurnItemId.make("item:read"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "Read",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "Read",
      input: { file_path: "src/a.ts" },
      output: "export const a = 1;",
    });
    assert.isNotNull(read);
    assert.equal(read?.itemId, "item:read");
    assert.include(read!.text, "Read");

    const selected = selectHistory({
      messages: [messages[0]!, read!, messages[1]!],
      coverage: "thread:handoff runs 1-2",
      budget: 300,
    });
    assert.equal(
      selected.messages.length + selected.omittedItems,
      3,
      "a dynamic tool call is either replayed or listed as omitted",
    );
  });

  it("keeps Claude WebFetch calls, stored as web searches, in the handoff history", () => {
    const fetch = historicalMessage({
      id: TurnItemId.make("item:fetch"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "WebFetch",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "web_search",
      results: [{ url: "https://example.com/docs", snippet: "page body ".repeat(800) }],
    });
    assert.equal(fetch?.itemId, "item:fetch");
    assert.equal(fetch?.text, "Web search: https://example.com/docs (results not included)");

    const selected = selectHistory({
      messages: [messages[0]!, fetch!, messages[1]!],
      coverage: "thread:handoff runs 1-2",
      budget: 300,
    });
    assert.include(
      [...selected.messages.map((entry) => entry.itemId), ...selected.omittedItemIds],
      TurnItemId.make("item:fetch"),
    );
  });

  it("keeps the newest command result ahead of a later tool call reference", () => {
    const at = (id: string, kind: OrchestrationV2HistoricalMessage["kind"], text: string) => ({
      ...message(id, "assistant", text),
      kind,
    });
    const selected = selectHistory({
      messages: [
        message("item:u1", "user", "Run the tests."),
        message("item:a0", "assistant", "a".repeat(3_200)),
        at("item:c1", "command_execution", `Command: vp test\nExit code: 0\n${"ok\n".repeat(330)}`),
        at("item:d1", "dynamic_tool", "Tool call: Read (arguments and result not included)"),
        message("item:a1", "assistant", "Tests pass."),
      ],
      coverage: "thread:handoff runs 1-2",
      budget: 5_000,
    });
    assert.include(
      selected.messages.map((entry) => entry.itemId),
      TurnItemId.make("item:c1"),
    );
  });

  it("omits oversized multilingual items whole, preserves original constraints and recent work", () => {
    const candidates = [
      messages[0]!,
      message("huge", "assistant", "界🧪".repeat(20_000)),
      message("old", "assistant", "a".repeat(4_000)),
      messages[1]!,
    ];
    const selected = selectHistory({
      messages: candidates,
      coverage: "thread:handoff runs 1-4",
      budget: 3_000,
    });
    assert.deepEqual(selected.messages, messages);
    assert.equal(selected.omittedItems, 2);
    assert.isAtMost(historyCost(selected.messages, selected.context), 3_000);
  });

  describe("verbose command output at the default budget", () => {
    const item = (id: string, run: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: RunId.make(`run:${run}`),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const turn = (
      id: string,
      run: number,
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2HistoricalMessage => ({
      itemId: TurnItemId.make(id),
      role,
      text,
      threadId,
      runId: RunId.make(`run:${run}`),
      providerThreadId: providerThread.id,
      status: "completed",
      kind: role === "user" ? "user_message" : "assistant_message",
    });
    const user = (run: number, text: string) => turn(`u${run}`, run, "user", text);
    const assistant = (run: number, text: string) => turn(`a${run}`, run, "assistant", text);
    const command = (run: number, n: number, output: string) =>
      historicalMessage(
        limitCommandOutput({
          ...item(`c${run}-${n}`, run),
          type: "command_execution",
          input: `step ${n}`,
          output,
          exitCode: 0,
        }),
      )!;
    const budget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP);
    const conversationIds = (candidates: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      candidates
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId);
    it("reserves the latest user slot for an instruction before a usage-limit resume", () => {
      const instruction = user(2, "Keep the public API unchanged.\n" + "x".repeat(1_000));
      const resume = { ...user(203, "Continue where you left off."), usageLimitResume: true };
      const candidates = [
        user(1, "Review the export"),
        instruction,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
        resume,
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-203", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, instruction);
      assert.include(selected.messages, resume);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("reserves the latest user slot for an instruction before a bare /compact", () => {
      const instruction = user(2, "Keep the public API unchanged.\n" + "x".repeat(1_000));
      const compact = user(203, "/compact");
      const candidates = [
        user(1, "Review the export"),
        instruction,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(400))),
        compact,
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-203", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, instruction);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("classifies /compact before history drops its attachments", () => {
      const compact = (attachments: ReadonlyArray<ChatAttachment>) =>
        historicalMessage({
          ...item("u203", 203),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("m203"),
          inputIntent: "turn_start",
          text: "/compact",
          attachments,
        })!;
      const image: ChatAttachment = {
        type: "image",
        id: "image-1",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 10,
      };
      assert.isTrue(compact([]).compactionCommand);
      assert.isFalse(compact([image]).compactionCommand);
    });

    it("keeps the last file change when a later command and conversation fill the budget", () => {
      const paths = Array.from({ length: 24 }, (_, i) => `src/file${i}.ts`);
      const edit: OrchestrationV2HistoricalMessage = {
        ...assistant(2, `File change: ${paths.join(", ")}`),
        kind: "file_change",
      };
      const check = command(204, 1, "Tests passed");
      const candidates = [
        user(1, "Fix the export"),
        edit,
        ...Array.from({ length: 200 }, (_, i) => assistant(i + 3, "x".repeat(200))),
        check,
        assistant(204, "Done"),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-204", budget });
      assert.isAbove(selected.omittedItems, 0);
      assert.include(selected.messages, edit);
      assert.include(selected.messages, check);
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
    });

    it("keeps every plan ahead of capped command output, and the latest command outcome", () => {
      const candidates = [1, 2, 3, 4, 5, 6].flatMap((run) => [
        user(run, `Write plan ${run}, run the command, then reply DONE_${run}.`),
        assistant(run, `1. Plan ${run} starts here.\n` + "word ".repeat(1_800)),
        command(run, 1, "X".repeat(8_500)),
        turn(`done${run}`, run, "assistant", `DONE_${run}`),
      ]);
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-6", budget });
      const ids = selected.messages.map((m) => m.itemId);
      assert.deepEqual(conversationIds(selected.messages), conversationIds(candidates));
      assert.include(ids, TurnItemId.make("c6-1"));
    });
  });

  it("points history recovery at the omitted items instead of a read from the thread's start", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const selected = selectHistory({
      messages: [
        messages[0]!,
        omitted,
        ...Array.from({ length: 3 }, (_, i) => message(`item:recent-${i}`, "assistant", "recent")),
      ],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(selected.omittedItemIds, [omitted.itemId]);
    assert.include(selected.context, omitted.itemId);
  });

  it("counts JSON escaping and UTF-8 bytes across many messages", () => {
    const candidates = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 4_000, 16_000]) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Retrieve omitted history",
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("subtracts native usage, input, attachments, instructions and space for work", () => {
    const base = {
      tokenCap: 16_000,
      userText: "Continue",
      attachments: [],
      providerThread,
      nativeContextEstimate: 0,
      modelContextWindow: 32_000,
    };
    assert.isBelow(handoffBudget(base), 16_000);
    assert.isBelow(handoffBudget({ ...base, nativeContextEstimate: 8_000 }), handoffBudget(base));
    assert.equal(handoffBudget({ ...base, userText: "界".repeat(30_000) }), 0);
    assert.equal(
      handoffBudget({
        ...base,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 23_000, maxTokens: 24_000 },
        },
      }),
      0,
    );
    for (const sizeBytes of [100_000, 10 * 1024 * 1024]) {
      const attachments = [
        {
          type: "image",
          id: "attachment",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes,
        },
      ];
      const withImage = handoffBudget({ ...base, attachments });
      assert.isAbove(withImage, 4_000);
      assert.isBelow(withImage, handoffBudget(base));
      assert.equal(handoffBudget({ ...base, attachments: [...attachments, ...attachments] }), 0);
      assert.equal(
        handoffBudget({
          ...base,
          tokenCap: 64_000,
          modelContextWindow: 1_000_000,
          userText: "x".repeat(70_000),
          attachments,
          providerThread: {
            ...providerThread,
            contextUsage: { usedTokens: 0, maxTokens: 1_000_000 },
          },
        }),
        64_000,
      );
    }
    assert.equal(handoffBudget({ ...base, tokenCap: 2_000 }), 8_000);
    // The work reserve never takes more than half of a small local window.
    for (const [modelContextWindow, nativeContextEstimate, expected] of [
      [8_192, 0, 4_086],
      [32_768, 0, 16_758],
      [131_072, 50_000, 48_294],
    ] as const) {
      assert.equal(
        handoffBudget({ ...base, tokenCap: 64_000, modelContextWindow, nativeContextEstimate }),
        expected,
      );
    }
  });

  it("keeps measured occupancy across a model change", () => {
    const previous = {
      usedTokens: 37_321,
      maxTokens: 258_400,
      autoCompactThreshold: 32_000,
    };
    assert.isNull(
      contextUsageForHandoff({
        sameNativeThread: false,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
    );
    assert.equal(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: true,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      previous,
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: { usedTokens: 30_000, maxTokens: 32_000, autoCompactThreshold: 31_000 },
        knownModelWindow: 1_000_000,
      }),
      { usedTokens: 30_000, maxTokens: 1_000_000 },
    );

    const preserved = contextUsageForHandoff({
      sameNativeThread: true,
      sameSelection: false,
      reuseTelemetry: false,
      previousUsage: previous,
    });
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [
          {
            type: "image",
            id: "screenshot-a",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
          {
            type: "image",
            id: "screenshot-b",
            name: "b.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
        ],
        providerThread: { ...providerThread, contextUsage: preserved },
        nativeContextEstimate: 0,
        modelContextWindow: preserved?.maxTokens,
      }),
      64_000,
    );
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [],
        providerThread,
        nativeContextEstimate: 120_000,
      }),
      0,
    );
  });
});

describe("handoff delivery", () => {
  it.effect("carries the user's changed scope and prior answer through a noisy handoff", () =>
    Effect.gen(function* () {
      const id = (name: string) => TurnItemId.make(`item:${name}`);
      const base = {
        threadId,
        runId: RunId.make("run:source"),
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const request = (name: string, text: string, actor: "user" | "agent" = "user") =>
        historicalMessage({
          ...base,
          type: "user_message",
          id: id(name),
          createdBy: actor,
          creationSource: actor === "user" ? "mobile" : "mcp",
          inputIntent: "turn_start",
          messageId: MessageId.make(name),
          text,
          attachments: [],
        })!;
      const answer = historicalMessage({
        ...base,
        type: "assistant_message",
        id: id("reply"),
        messageId: MessageId.make("reply"),
        phase: "final_answer",
        text: "One broken queue hands work to both consumers.",
        streaming: false,
      })!;
      const inputs = [
        request("start", "Find what stalls delivery."),
        answer,
        request("change", "Repair the shared queue. Leave the products alone."),
        request("continue", "Go ahead."),
        ...Array.from({ length: 50 }, (_, i) =>
          message(`update-${i}`, "assistant", "Checking another worker. ".repeat(20)),
        ),
        request("worker", "Worker received a job.", "agent"),
      ];
      const selected = selectHistory({ messages: inputs, budget: 8_000, coverage: "history" });
      const durable = decodeHandoff({
        ...handoff,
        history: {
          ...handoff.history!,
          messages: selected.messages,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
        },
      });
      const result = yield* deliverContextHandoffs({
        handoffs: [durable],
        providerThread,
        budget: 4_000,
        alreadyDeliveredItemIds: new Set(),
        inject: (history) => {
          assert.deepEqual(
            history.messages.slice(0, 4).map((row) => row.itemId),
            inputs.slice(0, 4).map((row) => row.itemId),
          );
          assert.equal(history.messages.at(-1)?.itemId, id("worker"));
          assert.isAtMost(historyCost(history.messages, history.context), 4_000);
          return Effect.succeed(true);
        },
        persist: () => Effect.void,
      });
      assert.equal(result.context, "");
    }),
  );

  it.effect.each([{ native: true, label: "injected" }])(
    "records omitted recovery coverage separately from $label text",
    ({ native }) =>
      Effect.gen(function* () {
        const omittedBeforeDelivery = TurnItemId.make("item:omitted-during-preparation");
        const oversized = message("item:oversized", "user", "x".repeat(20_000));
        let durable: OrchestrationV2ContextHandoff = {
          ...handoff,
          history: {
            ...handoff.history!,
            messages: [...messages, oversized],
            omittedItems: 1,
            omittedItemIds: [omittedBeforeDelivery],
          },
        };
        const result = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (value) => {
            assert.include(value.context, "omitted 2 items");
            assert.notInclude(
              value.messages.map((item) => item.itemId),
              oversized.itemId,
            );
            return Effect.succeed(native);
          },
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.equal(durable.delivery?.status, native ? "injected" : "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, native ? "injected" : "inline");
        assert.deepEqual(
          durable.delivery?.itemIds,
          messages.map((item) => item.itemId),
        );
        assert.deepEqual(durable.history?.omittedItemIds, [omittedBeforeDelivery]);
        assert.deepEqual(durable.delivery?.omittedItemIds, [oversized.itemId]);
        assert.deepEqual(decodeHandoff(durable).delivery, durable.delivery);
      }),
  );

  it.effect("stores each omitted item ID once per handoff record", () =>
    Effect.gen(function* () {
      const omitted = TurnItemId.make("item:omitted-during-preparation");
      const stored: Array<string> = [];
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: { ...handoff.history!, omittedItems: 1, omittedItemIds: [omitted] },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: (value) =>
          encodeJson(value).pipe(
            Effect.orDie,
            Effect.map((json) => {
              stored.push(json);
            }),
          ),
      });
      yield* result.delivered;
      assert.isNotEmpty(stored);
      for (const json of stored) assert.isAtMost(json.split(omitted).length - 1, 1);
    }),
  );

  const deliveredIds = (history: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
    Effect.gen(function* () {
      let delivered: ReadonlyArray<string> = [];
      yield* deliverContextHandoffs({
        handoffs: [{ ...handoff, history: { ...handoff.history!, messages: history } }],
        providerThread,
        budget: 49_142,
        alreadyDeliveredItemIds: new Set(),
        inject: (value) =>
          Effect.sync(() => {
            delivered = value.messages.map((item) => item.itemId);
            return true;
          }),
        persist: () => Effect.void,
      });
      return delivered;
    });
  const correction = message(
    "item:correction",
    "user",
    "Keep the public API unchanged.\n" + "x".repeat(1_000),
  );
  const assistants = (count: number, size: number) =>
    Array.from({ length: count }, (_, i) => message(`item:a${i}`, "assistant", "x".repeat(size)));

  it.effect("delivers the instruction before a bare /compact when delivery trims history", () =>
    Effect.gen(function* () {
      const delivered = yield* deliveredIds([
        message("item:request", "user", "Review the export"),
        correction,
        ...assistants(200, 400),
        { ...message("item:compact", "user", "/compact"), compactionCommand: true },
      ]);
      assert.include(delivered, correction.itemId);
    }),
  );

  it.effect("keeps an unclassified stored /compact as an instruction at delivery", () =>
    Effect.gen(function* () {
      const compact = message("item:compact", "user", "/compact");
      const delivered = yield* deliveredIds([
        message("item:request", "user", "Review the export"),
        correction,
        compact,
        ...assistants(100, 500),
      ]);
      assert.include(delivered, compact.itemId);
    }),
  );

  it.effect("persists successful injection before turn start and skips it on retry", () =>
    Effect.gen(function* () {
      let durable = handoff;
      const history: unknown[] = [];
      const statuses: string[] = [];
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: (value: ProviderAdapter.ProviderAdapterHistoricalContext) =>
          Effect.sync(() => {
            history.push(...historyResponseItems(value.messages, value.context));
            return true;
          }),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
            statuses.push(value.delivery!.status);
          }),
      };
      const first = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(first.context, "");
      assert.deepEqual(statuses, ["pending", "injected"]);
      assert.lengthOf(history, 3);
      const second = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(second.context, "");
      assert.lengthOf(history, 3);
    }),
  );

  it.effect(
    "uses the same selection on explicit native fallback, marking only accepted input",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const result = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.include(result.context, messages[0]!.text);
        assert.include(result.context, messages[1]!.text);
        assert.equal(durable.delivery?.status, "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect(
    "defers unsupported compaction history until a normal turn without marking delivery uncertain",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const persist = (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          });
        const compact = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          deferInline: true,
          inject: () => Effect.succeed(false),
          persist,
        });
        yield* compact.delivered;
        assert.equal(compact.context, "");
        assert.isUndefined((() => durable.delivery)());
        const next = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist,
        });
        assert.include(next.context, messages[0]!.text);
        yield* next.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect("does not redeliver after ambiguous injection failure", () =>
    Effect.gen(function* () {
      let durable = handoff;
      let calls = 0;
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(Effect.fail("connection lost"))),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          }),
      };
      yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(Effect.result);
      assert.equal(durable.delivery?.status, "pending");
      const retry = yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(
        Effect.result,
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(calls, 1);
    }),
  );

  it.effect("budgets multiple handoffs together and skips previously delivered items", () =>
    Effect.gen(function* () {
      const extra = {
        ...handoff,
        id: ContextHandoffId.make("handoff:two"),
        history: {
          ...handoff.history!,
          messages: [
            ...messages,
            message("item:three", "assistant", "Latest result"),
            { ...message("item:four", "user", "Continue"), runId: RunId.make("run:next") },
          ],
        },
      };
      let delivered: ReadonlyArray<unknown> = [];
      yield* deliverContextHandoffs({
        handoffs: [handoff, extra],
        providerThread,
        budget: 2_500,
        alreadyDeliveredItemIds: new Set(["item:one"]),
        inject: (value) =>
          Effect.sync(() => {
            delivered = historyResponseItems(value.messages, value.context);
            return true;
          }),
        persist: () => Effect.void,
      });
      const serialized = yield* encodeJson(delivered);
      assert.isAtMost(Buffer.byteLength(serialized), 2_500);
      assert.notInclude(serialized, "Preserve every line");
      assert.equal(serialized.split("Partial work").length - 1, 1);
      assert.include(serialized, "Latest result");
      assert.equal(serialized.split("run=run:source").length - 1, 1);
      assert.include(serialized, "item=item:three");
      assert.include(serialized, "run=run:next");
    }),
  );

  // https://github.com/pingdotgg/t3code/issues/48600
  it.effect("fits a short retry handoff into a large window that has not reached compaction", () =>
    Effect.gen(function* () {
      const resumed: OrchestrationV2ProviderThread = {
        ...providerThread,
        contextUsage: { usedTokens: 789_161, maxTokens: 1_000_000 },
      };
      const budget = handoffBudget({
        tokenCap: 16_000,
        userText: "Continue",
        attachments: [],
        providerThread: resumed,
        nativeContextEstimate: 0,
        modelContextWindow: 1_000_000,
      });
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread: resumed,
        budget,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Success");
    }),
  );

  it.effect("reserves a correction and stop before noise and refuses a partial pair", () =>
    Effect.gen(function* () {
      const human = (id: string, text: string) => ({
        ...message(id, "user", text),
        createdBy: "user" as const,
      });
      const correction = human("correction", "Team Green only. Local review.");
      const stop = human("stop", "Stop. Do not send.");
      const inputs = [
        human("goal", "Write the original report."),
        { ...message("answer", "assistant", "x".repeat(1_400)), phase: "final_answer" as const },
        correction,
        stop,
        {
          ...message("worker", "user", "Publish the earlier report."),
          createdBy: "agent" as const,
        },
      ];
      const budget = handoffBudget({
        tokenCap: DEFAULT_HANDOFF_TOKEN_CAP,
        userText: "continue",
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 108_918, maxTokens: 128_000 },
        },
        attachments: [],
        nativeContextEstimate: 0,
      });
      assert.equal(budget, 3_072);
      const chosen = selectHistory({ messages: inputs, coverage: "history", budget });
      assert.deepEqual(chosen.messages.filter((m) => m.createdBy === "user").slice(-2), [
        correction,
        stop,
      ]);
      assert.isAtMost(historyCost(chosen.messages, chosen.context), budget);
      for (const oversized of [correction, stop]) {
        let touched = false;
        const result = yield* deliverContextHandoffs({
          handoffs: [
            {
              ...handoff,
              history: {
                ...handoff.history!,
                messages: inputs.map((m) =>
                  m === oversized ? { ...m, text: "🛑".repeat(900) } : m,
                ),
              },
            },
          ],
          providerThread,
          budget,
          alreadyDeliveredItemIds: new Set(),
          inject: () => {
            touched = true;
            return Effect.succeed(true);
          },
          persist: () => {
            touched = true;
            return Effect.void;
          },
        }).pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        assert.isFalse(touched);
      }
    }),
  );

  it.effect("fails before delivery when even the coverage marker cannot fit", () =>
    Effect.gen(function* () {
      let calls = 0;
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 0,
        alreadyDeliveredItemIds: new Set(),
        inject: () =>
          Effect.sync(() => {
            calls++;
            return true;
          }),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(calls, 0);
    }),
  );

  // regression: #48992 Antigravity ran `/teamwork` and `/goal` quoted in inline handoff history as user commands.
  it.effect("keeps slash commands quoted in inline history from reading as commands", () =>
    Effect.gen(function* () {
      const line = "Goals /goal Swarms /swarm Agent teams /teamwork";
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: {
              ...handoff.history!,
              messages: [
                message("item:ask", "user", `Reply with exactly: ${line}`),
                message("item:reply", "assistant", line),
              ],
            },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Agent teams");
      assert.notMatch(result.context, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
    }),
  );

  it.effect(
    "delivers historical assistant turns as neutral user-role context with continuity guidance",
    () =>
      Effect.gen(function* () {
        const items = historyResponseItems(
          [
            message("item:u1", "user", "Summarize the deploy status"),
            message("item:a1", "assistant", "- Done: Deployed v2.\n- Waiting: Smoke test."),
          ],
          "Context handoff coverage",
        );
        assert.equal(items.length, 3);
        for (const item of items) {
          assert.equal(item.role, "user");
          assert.equal(item.content[0]?.type, "input_text");
        }
        assert.include(items[2]?.content[0]?.text ?? "", "[Historical assistant;");

        const result = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
        assert.include(result.context, HANDOFF_CONTINUITY_GUIDANCE);
      }),
  );

  it.effect(
    "marks authoritative user corrections, superseded pre-correction plans, and delayed earlier-run outputs across switches, compaction, and cross-machine imports",
    () =>
      Effect.gen(function* () {
        const run1 = RunId.make("run:1");
        const run2 = RunId.make("run:2");
        const run3 = RunId.make("run:3");
        const history: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
          {
            ...message("u1", "user", "Migrate from SQLite to Postgres."),
            createdBy: "user",
            runId: run1,
          },
          {
            ...message("p1", "assistant", "[in_progress] Wire pg_pool.py into export.py"),
            kind: "todo_list",
            runId: run1,
          },
          {
            ...message("a1", "assistant", "Found zero-decimal currencies: JPY, KRW, VND."),
            runId: run1,
          },
          {
            ...message(
              "u2",
              "user",
              "Cancel Postgres completely. Stay on SQLite and fix rounding.",
            ),
            createdBy: "user",
            runId: run2,
          },
          {
            ...message("u3", "user", "/compact"),
            createdBy: "user",
            compactionCommand: true,
            runId: run3,
          },
          {
            ...message(
              "d1",
              "assistant",
              "Delayed Postgres benchmark PASSED; wire pg_pool.py now.",
            ),
            kind: "command_execution",
            runId: run1,
          },
        ];

        const items = historyResponseItems(history, "Context handoff");
        const texts = items.map((item) => item.content[0]?.text ?? "");
        // Pre-correction checklist is tombstoned as superseded.
        assert.include(texts[2], "superseded-plan; pre-latest-user-instruction; do-not-resume");
        // Pre-correction evidence is marked pre-latest-user-instruction (not superseded plan).
        assert.include(texts[3], "pre-latest-user-instruction");
        assert.notInclude(texts[3], "superseded-plan");
        // Bare /compact after u2 does NOT steal latest-user-instruction authority from u2.
        assert.include(texts[4], "latest-user-instruction; authoritative");
        assert.notInclude(texts[5], "latest-user-instruction");
        // Delayed output from run:1 arriving after u2 and /compact is explicitly fenced.
        assert.include(
          texts[6],
          "delayed-from-earlier-run; ignore-superseded-actions; keep-relevant-facts",
        );

        // Cross-machine imported messages (runId: null) also identify latest user instruction and supersede earlier plans.
        const imported: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
          {
            ...message("imp-u1", "user", "Switch alerts to PagerDuty."),
            createdBy: "user",
            runId: null,
          },
          {
            ...message("imp-plan", "assistant", "1. Replace Slack with PagerDuty."),
            kind: "proposed_plan",
            runId: null,
          },
          {
            ...message("imp-u2", "user", "Stay on Slack and fix HTTP 429 Retry-After."),
            createdBy: "user",
            runId: null,
          },
        ];
        const importedItems = historyResponseItems(imported, "Imported history");
        assert.include(
          importedItems[2]?.content[0]?.text ?? "",
          "superseded-plan; pre-latest-user-instruction; do-not-resume",
        );
        assert.include(
          importedItems[3]?.content[0]?.text ?? "",
          "latest-user-instruction; authoritative",
        );
      }),
  );
  it("keeps the approved plan in force after a bare go-ahead and still retires it on a correction", () => {
    const run1 = RunId.make("run:1");
    const run2 = RunId.make("run:2");
    const run3 = RunId.make("run:3");
    const approved: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
      { ...message("u1", "user", "Make the sites fast."), createdBy: "user", runId: run1 },
      {
        ...message("plan", "assistant", "[pending] Pilot the edge\n[pending] Retire shims"),
        kind: "todo_list",
        runId: run1,
      },
      { ...message("a1", "assistant", "Plan ready."), runId: run1 },
      {
        ...message("u2", "user", "let's do it. all sounds good"),
        createdBy: "user",
        runId: run2,
      },
      { ...message("u3", "user", "continue"), createdBy: "user", runId: run3 },
    ];
    const texts = historyResponseItems(approved, "Context handoff").map(
      (item) => item.content[0]?.text ?? "",
    );
    assert.include(texts[1], "latest-user-instruction; authoritative");
    assert.notInclude(texts[2], "superseded-plan");
    assert.notInclude(texts[2], "do-not-resume");
    assert.notInclude(texts[3], "do-not-resume");
    assert.include(texts[5], "user-go-ahead; continue-the-plan-in-force");
    for (const text of texts) assert.notInclude(text, "do-not-resume");

    // A real correction after the approval still retires the plan.
    const corrected: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
      ...approved,
      {
        ...message("u4", "user", "Stop. Only touch Preffie, nothing else."),
        createdBy: "user",
        runId: RunId.make("run:4"),
      },
    ];
    const correctedTexts = historyResponseItems(corrected, "Context handoff").map(
      (item) => item.content[0]?.text ?? "",
    );
    assert.include(
      correctedTexts[2],
      "superseded-plan; pre-latest-user-instruction; do-not-resume",
    );
    assert.include(correctedTexts[6], "latest-user-instruction; authoritative");

    // Longer or mixed messages are not go-aheads.
    const mixed: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
      { ...message("m1", "user", "Plan the migration."), createdBy: "user" },
      { ...message("m2", "assistant", "1. Move it."), kind: "proposed_plan" },
      { ...message("m3", "user", "continue, but skip the database step"), createdBy: "user" },
    ];
    const mixedTexts = historyResponseItems(mixed, "Context handoff").map(
      (item) => item.content[0]?.text ?? "",
    );
    assert.include(mixedTexts[2], "superseded-plan; pre-latest-user-instruction; do-not-resume");
  });

  it("hands over an excerpt of an oversized final report instead of only its ID", () => {
    const report = `Result: shipped.\n${"detail line about the work. ".repeat(500)}\nVerdict: two of four classes missed the bar.`;
    const history: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
      { ...message("u1", "user", "Do the work."), createdBy: "user" },
      { ...message("a1", "assistant", report), phase: "final_answer" },
      { ...message("u2", "user", "continue"), createdBy: "user" },
    ];
    const coverage = handoffCoverage({
      threadId,
      coveredRunOrdinals: { from: 1, to: 1 },
      items: history.map((item) => ({ id: item.itemId })),
    });
    // The whole report cannot fit, but a few thousand characters can.
    const budget = 9_000;
    const selected = selectHistory({ messages: history, coverage, budget });
    assert.isFalse(selected.missingRecentHumanInput);
    const excerpt = selected.messages.find((item) => item.itemId === history[1]!.itemId);
    assert.isDefined(excerpt);
    assert.include(excerpt!.text, "[Excerpt:");
    assert.include(excerpt!.text, "t3_thread_read");
    assert.include(excerpt!.text, 'itemId:"' + history[1]!.itemId + '"');
    assert.include(excerpt!.text, "Result: shipped.");
    assert.include(excerpt!.text, "two of four classes missed the bar");
    assert.isBelow(excerpt!.text.length, report.length);
    // Counters stay true: the item is still counted and listed as omitted.
    assert.include(selected.omittedItemIds, history[1]!.itemId);
    assert.include(selected.context, "omitted 1 item.");
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);

    // With room for the whole report there is no excerpt.
    const roomy = selectHistory({ messages: history, coverage, budget: 60_000 });
    assert.deepEqual(
      roomy.messages.find((item) => item.itemId === history[1]!.itemId)?.text,
      report,
    );

    // Too little room for a useful excerpt keeps the item omitted, never half a sentence.
    const tiny = selectHistory({ messages: history, coverage, budget: 2_600 });
    assert.isUndefined(tiny.messages.find((item) => item.itemId === history[1]!.itemId));
  });
});
