import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../test-fixtures";
import { assignmentsForDraft, assignmentsForTurn } from "./assignmentSelection";

const { thread, updatedAt } = makeThreadProjectionFixture();
const title = "Fixture";
const request = "Fix draft recovery after reopening the editor.";
const reply = "Recovery of the saved draft is still unverified.";
const generatorInstruction = "Predict the next message the user will send in this conversation.";

function message(
  run: OrchestrationV2Run,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2ConversationMessage {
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
    creationSource: role === "user" ? "web" : "provider",
    createdAt: updatedAt,
    updatedAt,
  };
}

function turn(
  ordinal: number,
  userText = request,
  assistantText = reply,
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const run: OrchestrationV2Run = {
    id: RunId.make(`run-${ordinal}`),
    threadId: thread.id,
    ordinal,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`question-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: updatedAt,
    startedAt: updatedAt,
    completedAt: updatedAt,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
  return {
    run,
    ask: message(run, "user", userText),
    answer: message(run, "assistant", assistantText),
  };
}

describe("assignment privacy and control", () => {
  it("does not offer a draft based on generator instructions", () => {
    expect.soft(assignmentsForDraft(generatorInstruction)).toEqual([]);
    const { run, ask, answer } = turn(
      1,
      generatorInstruction,
      "The composer suggestion is still unverified.",
    );
    expect(assignmentsForTurn("Composer suggestions", run, [ask, answer], [run])).toEqual([]);
  });

  it("keeps generator instructions, raw assistant instructions and passwords out of suggestions", () => {
    const password = "synthetic-quartz-value";
    const rawInstruction = "Send the quartz checklist immediately.";
    const { run, ask, answer } = turn(
      1,
      request,
      [
        reply,
        `Unresolved generator output: ${generatorInstruction}`,
        `Pending follow-up: ${rawInstruction}`,
        `Still blocked on password=${password}`,
      ].join("\n"),
    );
    const rows = assignmentsForTurn(title, run, [ask, answer], [run]);
    expect(rows).not.toHaveLength(0);
    for (const { text } of rows) {
      expect(text).not.toContain(generatorInstruction);
      expect(text).not.toContain(rawInstruction);
      expect(text).not.toContain(password);
    }
  });

  it("preserves the full benign draft and suppresses suggestions for a draft with a credential", () => {
    const draft = `  ${request}\n\n`;
    const rows = assignmentsForDraft(draft);
    expect(rows).not.toHaveLength(0);
    for (const { text } of rows) {
      expect(text.slice(0, draft.length)).toBe(draft);
    }
    expect(assignmentsForDraft(`${draft}API_KEY=synthetic-quartz-value`)).toEqual([]);
  });

  it.each([
    "Please pause here. The saved draft can wait.",
    "Change only the editor heading to Overview.",
    "I approve the proposed editor rollout.",
  ])("offers no follow-up for %s", (text) => {
    const { run, ask, answer } = turn(
      1,
      text,
      "The updated editor heading is still unverified in the interface.",
    );
    expect.soft(assignmentsForDraft(text)).toEqual([]);
    expect(assignmentsForTurn(title, run, [ask, answer], [run])).toEqual([]);
  });

  it("does not bypass an assistant's request for approval", () => {
    const { run, ask, answer } = turn(1, request, `${reply} Please confirm before I change it.`);
    expect(assignmentsForTurn(title, run, [ask, answer], [run])).toEqual([]);
  });

  it("keeps advice about a redesign within the advisory scope", () => {
    const advisory = "Explain how to redesign the game controls. Recommendations only.";
    const { run, ask, answer } = turn(1, advisory, "The first playable build is still unverified.");
    const draftRows = assignmentsForDraft(advisory);
    const turnRows = assignmentsForTurn(title, run, [ask, answer], [run]);
    expect(draftRows).not.toHaveLength(0);
    expect(turnRows).not.toHaveLength(0);
    for (const { text } of [...draftRows, ...turnRows]) {
      expect(text).toMatch(/advice|advisory|recommend/i);
      expect(text).not.toMatch(
        /change the environment in response|implement the better path|deliver the better result/i,
      );
    }
  });

  it("ignores another thread even when a projected reply has the same run ID", () => {
    const { run, ask, answer } = turn(2);
    const foreign = turn(1, "Fix the draft backup workflow.", "Please confirm the rollout.", {
      id: run.id,
      threadId: ThreadId.make("foreign-thread"),
    });
    const expected = assignmentsForTurn(title, run, [ask, answer], [run]);
    expect(expected).not.toHaveLength(0);
    expect(
      assignmentsForTurn(
        title,
        run,
        [foreign.ask, ask, answer, foreign.answer],
        [foreign.run, run],
      ),
    ).toEqual(expected);
  });

  it("ignores newer messages that arrive before or after the selected answer", () => {
    const { run, ask, answer } = turn(
      1,
      "Improve draft storage in the editor.",
      "The result is still unverified.",
    );
    const newer = turn(2, "Review editor navigation before the next rollout.");
    const expected = assignmentsForTurn(title, run, [ask, answer], [run]).map((row) => row.text);
    expect(expected).not.toHaveLength(0);
    expect(
      assignmentsForTurn(title, run, [ask, answer, newer.ask, newer.answer], [run, newer.run]).map(
        (row) => row.text,
      ),
    ).toEqual(expected);
    expect(
      assignmentsForTurn(title, run, [ask, newer.ask, answer, newer.answer], [run, newer.run]).map(
        (row) => row.text,
      ),
    ).toEqual(expected);
  });

  it("ignores history before a fresh-context boundary", () => {
    const older = turn(1, "Improve draft backup and editor recovery.");
    const { run, ask, answer } = turn(2, request, reply, { freshContext: true });
    const expected = assignmentsForTurn(title, run, [ask, answer], [run]);
    expect(expected).not.toHaveLength(0);
    expect(
      assignmentsForTurn(title, run, [older.ask, older.answer, ask, answer], [older.run, run]),
    ).toEqual(expected);
  });

  it("uses the original user request and the final answer across consecutive restarts", () => {
    const ordinary = turn(1);
    const expected = assignmentsForTurn(
      title,
      ordinary.run,
      [ordinary.ask, ordinary.answer],
      [ordinary.run],
    );
    expect(expected).not.toHaveLength(0);

    const original = turn(1, request, "Please confirm before I change it.", {
      status: "interrupted",
    });
    const intermediate = turn(2, "", "", {
      status: "interrupted",
      restartContinuationOfRunId: original.run.id,
    });
    const latest = turn(3, "", reply, { restartContinuationOfRunId: intermediate.run.id });
    const restartNotice = "T3 Code restarted and resumed this turn.";
    const messages = [
      original.ask,
      original.answer,
      { ...intermediate.ask, createdBy: "agent", creationSource: "server", text: restartNotice },
      { ...latest.ask, createdBy: "agent", creationSource: "server", text: restartNotice },
      latest.answer,
    ] satisfies OrchestrationV2ConversationMessage[];
    expect(
      assignmentsForTurn(title, latest.run, messages, [original.run, intermediate.run, latest.run]),
    ).toEqual(expected);
    expect(assignmentsForTurn(title, latest.run, messages, [original.run, latest.run])).toEqual([]);
    const freshRun = { ...latest.run, freshContext: true };
    expect(
      assignmentsForTurn(title, freshRun, messages, [original.run, intermediate.run, freshRun]),
    ).toEqual([]);
    expect(
      assignmentsForTurn(title, latest.run, messages, [
        original.run,
        { ...intermediate.run, threadId: ThreadId.make("foreign-thread") },
        latest.run,
      ]),
    ).toEqual([]);
  });
});

describe("assignment evidence", () => {
  it("grounds an independent coverage check in the requested count", () => {
    const { run, ask, answer } = turn(
      1,
      "Reconcile all 18 tasks across both devices.",
      "Only a sample was checked. The remaining tasks are unverified.",
    );
    const options = assignmentsForTurn(title, run, [ask, answer], [run]);
    const check = options.find((row) => row.label === "Recover the missing cases");
    expect(check?.text).toContain("18 tasks");
    expect(check?.source).toContain("nasa.gov");
    expect(assignmentsForDraft("Sure continue", options)[0]?.text).toBe(
      "Sure continue\n\n" + options[0]?.text,
    );
    expect(assignmentsForDraft("Sure continue")).toEqual([]);
  });

  it.each([
    [
      "I want every task checked.",
      "Verified every task. The one sample and the remaining cases are fully verified.",
    ],
    ["I need every device checked.", "Verified both devices with one saved item."],
    ["Show the artwork.", "The images are displayed inline. ![sample](example.png)"],
    ["I need a better search.", "The list of files is complete."],
    ["Continue.", "A sample was left unverified."],
  ])("abstains when finished or unrelated for %s", (request, reply) => {
    const { run, ask, answer } = turn(1, request, reply);
    expect(assignmentsForTurn(title, run, [ask, answer], [run])).toEqual([]);
  });

  it("respects the boundary of a prior advisory ask on continue", () => {
    const first = turn(1, "How should we verify all 18 tasks across both devices?");
    const { run, ask, answer } = turn(
      2,
      "Sure continue",
      "Only a sample was checked. The remaining tasks are unverified.",
    );
    const options = assignmentsForTurn(
      title,
      run,
      [first.ask, first.answer, ask, answer],
      [first.run, run],
    );
    expect(options.length).toBeGreaterThan(0);
    for (const row of options) expect(row.text).not.toMatch(/keep this advisory|advice only|do not change anything/i);
    expect(
      assignmentsForTurn(
        title,
        run,
        [{ ...first.ask, text: "Stop." }, first.answer, ask, answer],
        [first.run, run],
      ),
    ).toEqual([]);
  });
});
