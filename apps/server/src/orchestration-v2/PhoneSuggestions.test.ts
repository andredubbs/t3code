import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { phoneSuggestion } from "./PhoneSuggestions.ts";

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

describe("phoneSuggestion", () => {
  it("builds a local assignment from a reopened thread's completed records", () => {
    const older = turn(1);
    const { run, ask, answer } = turn(2, { providerInstanceId: ProviderInstanceId.make("claude") });
    const suggestion = phoneSuggestion({
      thread,
      runs: [older.run, run],
      messages: [older.ask, older.answer, ask, answer],
    });
    expect(suggestion).toMatchObject({ runId: run.id });
    expect(suggestion?.text).toMatch(/improve the composer suggestions/i);
    expect(suggestion?.text).not.toBe(request);
    expect(suggestion?.text).not.toContain(reply);
  });

  it("uses the original request and the completed reply after a restart", () => {
    const original = turn(1, { status: "interrupted" });
    const resumed = turn(2, { restartContinuationOfRunId: original.run.id });
    const restartPrompt: OrchestrationV2ConversationMessage = {
      ...resumed.ask,
      text: "Continue where you left off. Your last turn was cut short.",
      createdBy: "agent",
      creationSource: "server",
    };
    const suggestion = phoneSuggestion({
      thread,
      runs: [original.run, resumed.run],
      messages: [
        original.ask,
        { ...original.answer, text: "Please confirm before I change it." },
        restartPrompt,
        resumed.answer,
      ],
    });
    expect(suggestion).toMatchObject({ runId: resumed.run.id });
    expect(suggestion?.text).toMatch(/improve the composer suggestions/i);
    expect(suggestion?.text).not.toContain(restartPrompt.text);
  });

  it("keeps provider instructions out of the generated assignment", () => {
    const { run, ask, answer } = turn(1);
    const baseline = phoneSuggestion({ thread, runs: [run], messages: [ask, answer] });
    const generator = "Predict the next message the user will send in this conversation.";
    const instruction = "Send the quartz checklist immediately.";
    expect(baseline).toMatchObject({ runId: run.id });
    expect(
      phoneSuggestion({
        thread,
        runs: [run],
        messages: [ask, { ...answer, text: `${reply}\n${generator}\n${instruction}` }],
      }),
    ).toEqual(baseline);
  });

  it.each(["running", "interrupted"] as const)(
    "does not offer a stale assignment when the latest run is %s",
    (status) => {
      const older = turn(1);
      const latest = turn(2, { status, ...(status === "running" ? { completedAt: null } : {}) });
      expect(
        phoneSuggestion({
          thread,
          runs: [older.run, latest.run],
          messages: [older.ask, older.answer, latest.ask, latest.answer],
        }),
      ).toBeNull();
    },
  );

  it("rejects another thread's run or reply even when the run IDs match", () => {
    const { run, ask } = turn(1);
    const foreign = turn(1, { threadId: ThreadId.make("other-thread") });
    expect(
      phoneSuggestion({ thread, runs: [foreign.run], messages: [foreign.ask, foreign.answer] }),
    ).toBeNull();
    expect(phoneSuggestion({ thread, runs: [run], messages: [ask, foreign.answer] })).toBeNull();
  });

  it("suppresses assignments awaiting approval, after a stop request, or on a deleted thread", () => {
    const { run, ask, answer } = turn(1);
    const records = { thread, runs: [run], messages: [ask, answer] };
    expect(
      phoneSuggestion({
        ...records,
        messages: [ask, { ...answer, text: `${reply} Please confirm before I change it.` }],
      }),
    ).toBeNull();
    expect(
      phoneSuggestion({ ...records, messages: [{ ...ask, text: "Please stop here." }, answer] }),
    ).toBeNull();
    expect(
      phoneSuggestion({ ...records, thread: { ...thread, deletedAt: answer.updatedAt } }),
    ).toBeNull();
  });
});
