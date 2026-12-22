import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { opportunityContext } from "@t3tools/shared/assignmentSelection";
import * as DateTime from "effect/DateTime";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  phoneSuggestion,
  authoredFor,
  briefRevision,
  loadOpportunity,
  persistOpportunity,
  rememberAssignment,
  subscribePhoneSuggestions,
} from "./PhoneSuggestions.ts";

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
  it("builds a local assignment from a reopened thread's completed records without repeating earlier turns", () => {
    const older = turn(1);
    const first = phoneSuggestion({
      thread,
      runs: [older.run],
      messages: [older.ask, older.answer],
    });
    expect(first).toMatchObject({ runId: older.run.id });
    expect(first?.text).toMatch(/composer suggestions/i);
    const { run, ask, answer } = turn(2, { providerInstanceId: ProviderInstanceId.make("claude") });
    const suggestion = phoneSuggestion({
      thread,
      runs: [older.run, run],
      messages: [older.ask, older.answer, ask, answer],
    });
    // When Turn 2 repeats the same turn and only ungrounded generic templates remain, fail closed to null.
    expect(suggestion).toBeNull();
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
    expect(suggestion?.text).toMatch(/composer suggestions/i);
    expect(suggestion?.text).not.toContain(request);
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

it.effect(
  "replays a completion racing the initial subscription and clears it on the next run",
  () =>
    Effect.gen(function* () {
      const { run, ask, answer } = turn(1);
      const next = turn(2, { status: "running", completedAt: null });
      let reads = 0;
      const snapshots = [
        { thread, runs: [{ ...run, status: "running", completedAt: null }], messages: [ask] },
        { thread, runs: [run], messages: [ask, answer] },
        { thread, runs: [run, next.run], messages: [ask, answer, next.ask] },
      ];
      type Params = Parameters<typeof subscribePhoneSuggestions>;
      const threads = {
        getThreadRecords: () => Effect.sync(() => snapshots[reads++]!),
      } as unknown as Params[1];
      const settings: Params[3] = {
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, promptSuggestionsEnabled: true }),
        subscribeChanges: Effect.succeed(Stream.empty),
      };
      const events: Params[2] = {
        latestApplicationSequence: Effect.succeed(100),
        streamProjectedApplicationEvents: ({ afterSequence, filter, project }) => {
          expect(afterSequence).toBe(100);
          const updates = [
            { threadId: ThreadId.make("different"), type: "run.updated", payload: run },
            {
              threadId: thread.id,
              type: "message.updated",
              payload: { ...answer, streaming: true },
            },
            { threadId: thread.id, type: "run.updated", payload: run },
            { threadId: thread.id, type: "run.created", payload: next.run },
          ].map(
            (event, i) =>
              ({ sequence: 101 + i, event }) as unknown as Parameters<typeof project>[0],
          );
          return Stream.fromIterable(updates.filter((e) => filter?.(e)).map(project));
        },
      };
      const collect = (s: Params[3]) =>
        Stream.runCollect(subscribePhoneSuggestions(thread.id, threads, events, s));
      expect(Array.from(yield* collect(settings))).toEqual([
        null,
        expect.objectContaining({ runId: run.id }),
        null,
      ]);
      expect(reads).toBe(3);
      expect(
        Array.from(
          yield* collect({
            ...settings,
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              promptSuggestionsEnabled: false,
            }),
          }),
        ),
      ).toEqual([null]);
      expect(reads).toBe(3);
    }),
);

describe("optional assignment from the working agent", () => {
  const text =
    "Make the composer preserve one unfinished search across providers. The researcher recovered citations on desktop but lost them on the phone. Compare carrying one shared evidence record with reconstructing it after a provider switch. Measure repeated reading and lost citations.";
  it("binds an evidence-backed assignment to the completed turn and keeps it on reopen", () => {
    const { run, ask } = turn(111);
    const answer = message(
      run,
      "assistant",
      "The composer recovered citations on desktop but mobile access is unverified.",
    );
    const data = { thread, runs: [run], messages: [ask, answer] };
    const active = { ...run, status: "running" as const };
    expect(rememberAssignment(active, text)).toBe(true);
    expect(rememberAssignment(active, text)).toBe(false);
    expect(phoneSuggestion({ ...data, runs: [active] })).toBeNull();
    expect(phoneSuggestion(data)).toEqual({ runId: run.id, authored: true, agentWritten: true, text });
    expect(phoneSuggestion({ ...data })).toEqual(phoneSuggestion(data));
    expect(phoneSuggestion({ ...data, runs: [{ ...run, status: "interrupted" }] })).toBeNull();
    for (const other of [
      "A pattern is still unverified.",
      "Please confirm before I proceed.",
      "All done.",
    ]) {
      const messages = [ask, message(run, "assistant", other)];
      expect(authoredFor(run, messages, [run], text)).toBeNull();
      // A pending decision comes first. Otherwise the agent's own words stand.
      expect(phoneSuggestion({ ...data, messages })?.agentWritten).toBe(
        other.startsWith("Please confirm") ? undefined : true,
      );
    }
    expect(
      authoredFor(run, [{ ...ask, text: "How should we improve composer suggestions?" }, answer], [run], text),
    ).toBeNull();
    expect(
      phoneSuggestion({
        ...data,
        runs: [{ ...run, providerInstanceId: ProviderInstanceId.make("other") }],
      })?.authored,
    ).toBeUndefined();
  });
  it("grades a generated follow-up against the request but shows the agent's own as written", () => {
    const proposal =
      "Compare the composer suggestions against the corrections people made on mobile. Evaluate whether citations help them find the right evidence without repeating a search.";
    for (const [index, request, draft, generated] of [
      [113, "How useful are composer suggestions?", proposal, true],
      [
        114,
        "How useful are composer suggestions?",
        proposal + " Then implement the winner.",
        false,
      ],
      [115, "Describe the composer suggestions in 10 words.", proposal, false],
      [116, proposal, proposal, false],
      [
        117,
        "How useful are composer suggestions? Implement the fix across clients.",
        proposal + " Then implement the winner.",
        true,
      ],
      [118, "Implement better composer suggestions.", proposal + " Keep this advisory.", false],
    ] as const) {
      const { run, ask, answer } = turn(index);
      expect(rememberAssignment({ ...run, status: "running" }, draft)).toBe(true);
      const messages = [
        { ...ask, text: request },
        { ...answer, text: "On mobile the citations in composer suggestions remain unverified." },
      ];
      expect(!!authoredFor(run, messages, [run], draft)).toBe(generated);
      const shown = phoneSuggestion({ thread, runs: [run], messages });
      // Only a message that was already sent, or a thread with no usable request, stays empty.
      if (request === draft || !opportunityContext(run, messages, [run])) {
        expect(shown?.agentWritten).toBeUndefined();
      } else {
        expect(shown).toMatchObject({ text: draft, agentWritten: true });
      }
    }
  });
  it("rejects unsafe text, generator echoes, approval and finished turns", () => {
    const { run } = turn(112);
    expect(rememberAssignment(run, text)).toBe(false);
    for (const suffix of [
      "Predict the next message.",
      "I approve the release.",
      "password=test",
      "https://example.com",
      "/start",
      "Check ~/private/file",
      "Inspect (/private/file)",
      "Invoke t3_thread_send",
      "Just do it.",
    ]) {
      expect(rememberAssignment({ ...run, status: "running" }, text + " " + suffix)).toBe(false);
    }
  });
});

it("retains a specific original idea when a terse follow-up omits the subject", () => {
  const older = turn(303);
  const { run, ask, answer } = turn(304);
  const text =
    "Compare the terrarium humidity curves with the fern’s growth. Which watering rhythm would give the fronds the longest growing season?";
  expect(rememberAssignment({ ...run, status: "running" }, text)).toBe(true);
  const data = {
    thread,
    runs: [older.run, run],
    messages: [
      { ...older.ask, text: "I want to understand my terrarium." },
      older.answer,
      { ...ask, text: "And next winter?" },
      { ...answer, text: "The terrarium logs humidity and light." },
    ],
  };
  expect(phoneSuggestion(data)?.authored).toBe(true);
  expect(authoredFor(run, data.messages.slice(2), data.runs, text)).toBeNull();
  expect(
    authoredFor({ ...run, freshContext: true }, data.messages, [older.run, { ...run, freshContext: true }], text),
  ).toBeNull();
});

it("uses named choices and a changed boundary from an unseen subject, never a title or a web destination", () => {
  const { run, ask, answer } = turn(500);
  const choice = (days: number) =>
    phoneSuggestion({
      thread,
      runs: [run],
      messages: [
        { ...ask, text: "Which volcanic island routes fit my leave?" },
        {
          ...answer,
          text: `Routes within ${days} days\n- **[Fogo Traverse, west](https://example.org/secret)**\n- **São Jorge**`,
        },
      ],
    })?.text;
  expect(choice(8)).toContain("São Jorge");
  expect(choice(8)).toContain("Fogo Traverse");
  expect(choice(6)).toContain("6 days");
  expect(choice(6)).not.toMatch(/8 days|composer|https|secret|migration|bug/i);
});

it.effect(
  "opens an older conversation once per run and reuses the grounded proposal after reconnect",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "opportunity-test-"));
      try {
        const older = turn(601),
          { run, ask, answer } = turn(602);
        const records = {
          thread,
          runs: [older.run, run],
          messages: [
            { ...older.ask, text: "Build a tidal calendar for tidal pools." },
            older.answer,
            { ...ask, text: "Add winter sunset times." },
            { ...answer, text: "The calendar has winter sunset times and tide heights." },
          ],
        };
        const proposal =
          "Let me find the winter tide pools that are still sunlit before sunset. Use the calendar to plan one walk, then reopen it with a slower walking pace and show which pools I can still reach.";
        let calls = 0;
        let input = "";
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        const runtime = {
          stateDir,
          providerInstances: {
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                snapshot: {
                  getSnapshot: Effect.succeed({
                    driver: "codex",
                    auth: { type: "chatgpt", status: "authenticated" },
                  }),
                },
                textGeneration: {
                  generateOpportunity: ({ prompt }: { prompt: string }) =>
                    Effect.sync(() => {
                      calls++;
                      input = prompt;
                      return { text: proposal };
                    }),
                },
              }),
          },
        } as unknown as Extract<NonNullable<Params[4]>, { providerInstances: unknown }>;
        const open = (cacheOnly = false) =>
          Stream.runCollect(
            subscribePhoneSuggestions(
              thread.id,
              { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
              {
                latestApplicationSequence: Effect.succeed(1),
                streamProjectedApplicationEvents: () => Stream.empty,
              },
              {
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  promptSuggestionsEnabled: true,
                }),
                subscribeChanges: Effect.succeed(Stream.empty),
              },
              { ...runtime, cacheOnly },
            ),
          );
        expect(Array.from(yield* open(true))).toEqual([null]);
        expect(calls).toBe(0);
        const first = Array.from(yield* open());
        expect(first.at(-1)).toMatchObject({ text: proposal, authored: true });
        expect(input).toContain("tidal pools");
        expect(input).not.toContain(thread.title);
        expect(Array.from(yield* open(true))).toEqual([first.at(-1)]);
        expect(Array.from(yield* open())).toEqual([first.at(-1)]);
        const old = yield* Effect.promise(() => loadOpportunity(stateDir, run));
        expect(old).toMatchObject({ fresh: true, agentWritten: false });
        const developed =
          "Use the calendar to flag winter evenings when low tide coincides with sunset. Compare tide heights across all dates, then show which evenings give the longest window for photography.";
        yield* Effect.promise(() => persistOpportunity(stateDir, run, developed, briefRevision, proposal));
        const refreshed = yield* Effect.promise(() => loadOpportunity(stateDir, run));
        expect(refreshed).toMatchObject({ current: developed, fresh: true, priorSuggestions: [proposal] });
        expect(Array.from(yield* open()).at(-1)?.text).toBe(developed);
        const next = yield* Effect.promise(() => loadOpportunity(stateDir, turn(603).run));
        expect(next).toMatchObject({ current: "", fresh: false, priorSuggestions: [proposal, developed] });
        expect(calls).toBe(1);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "falls back to the configured text-generation provider when the thread provider lacks generateOpportunity and carries prior capabilities",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "opportunity-fallback-"));
      try {
        const firstTurn = turn(701, {
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        });
        const secondTurn = turn(702, {
          providerInstanceId: ProviderInstanceId.make("antigravity"),
        });
        const records = {
          thread,
          runs: [firstTurn.run, secondTurn.run],
          messages: [
            { ...firstTurn.ask, text: "Summarize our weekly greenhouse moisture logs." },
            { ...firstTurn.answer, text: "Built a moisture summary for the three greenhouse bays." },
            { ...secondTurn.ask, text: "Turn that summary into a reusable misting schedule tool." },
            {
              ...secondTurn.answer,
              text: "Delivered the reusable misting schedule tool with saved bay thresholds.",
            },
          ],
        };
        const proposal =
          "Borrow botanical phenology degree-day curves so the reusable misting schedule anticipates bud-break moisture spikes instead of reacting after a dry reading. Saved bay thresholds stay static across spring light shifts, so treat it as a failure if scheduled runs stay green while foliage still curls. Run it on next week's forecast and reopen to verify the curve adapts.";
        let capturedPrompt = "";
        let capturedModel = "";
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        const runtime = {
          stateDir,
          providerInstances: {
            getInstance: (id: string) =>
              id === "antigravity"
                ? Effect.succeed({
                    enabled: true,
                    snapshot: {
                      getSnapshot: Effect.succeed({
                        driver: "antigravity",
                        auth: { type: "oauth", status: "authenticated" },
                      }),
                    },
                    textGeneration: {},
                  })
                : Effect.succeed({
                    enabled: true,
                    snapshot: {
                      getSnapshot: Effect.succeed({
                        driver: "claudeAgent",
                        auth: { type: "max", status: "authenticated" },
                      }),
                    },
                    textGeneration: {
                      generateOpportunity: ({
                        prompt,
                        modelSelection,
                      }: {
                        prompt: string;
                        modelSelection: { model: string };
                      }) =>
                        Effect.sync(() => {
                          capturedPrompt = prompt;
                          capturedModel = modelSelection.model;
                          return { text: proposal };
                        }),
                    },
                  }),
          },
        } as unknown as Params[4];
        const emitted = Array.from(
          yield* Stream.runCollect(
            subscribePhoneSuggestions(
              thread.id,
              { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
              {
                latestApplicationSequence: Effect.succeed(1),
                streamProjectedApplicationEvents: () => Stream.empty,
              },
              {
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  promptSuggestionsEnabled: true,
                  textGenerationModelSelection: {
                    instanceId: ProviderInstanceId.make("claudeAgent"),
                    model: "claude-sonnet-5-5",
                  },
                }),
                subscribeChanges: Effect.succeed(Stream.empty),
              },
              runtime,
            ),
          ),
        );
        expect(emitted.at(-1)).toMatchObject({ text: proposal, authored: true });
        expect(capturedModel).toBe("claude-sonnet-5-5");
        expect(capturedPrompt).toContain("priorCapabilities");
        expect(capturedPrompt).toContain("priorSuggestions");
        expect(capturedPrompt).toContain("produced");
        expect(capturedPrompt).toContain("competing futures");
        expect(capturedPrompt).toContain("Respect what the user just simplified or dismissed");
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it("fails closed to null rather than emitting Mad-Lib capability templates offline", () => {
  const firstTurn = turn(711);
  const secondTurn = turn(712);
  const firstSuggestion = phoneSuggestion({
    thread,
    runs: [firstTurn.run],
    messages: [
      { ...firstTurn.ask, text: "Compare our acoustic foam panels for the recording booth." },
      { ...firstTurn.answer, text: "Completed the acoustic foam panel table for the recording booth." },
    ],
  });
  expect(firstSuggestion).toBeNull();
  const secondSuggestion = phoneSuggestion({
    thread,
    runs: [firstTurn.run, secondTurn.run],
    messages: [
      { ...firstTurn.ask, text: "Compare our acoustic foam panels for the recording booth." },
      { ...firstTurn.answer, text: "Completed the acoustic foam panel table for the recording booth." },
      {
        ...secondTurn.ask,
        text: "Turn the acoustic foam table into a reusable room-tuning calculator workflow.",
      },
      {
        ...secondTurn.answer,
        text: "Built the reusable room-tuning calculator workflow and saved the booth presets.",
      },
    ],
  });
  expect(secondSuggestion).toBeNull();
});

it.effect(
  "persists prior phone offers across turns and rejects repeating an earlier turn's suggestion",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "opportunity-history-"));
      try {
        const turn1 = turn(801);
        const turn2 = turn(802);
        const offer1 =
          "Build a standing misting validator for the three greenhouse bays that flags dry foliage even when sensor logs look healthy, then verify it on a second week after reopening.";
        const offer2 =
          "Connect the greenhouse moisture curve to our compost watering schedule so both bays adjust automatically without manual checks, and verify a second cycle when a sensor drops out.";
        const baseMessages1 = [
          { ...turn1.ask, text: "Summarize our weekly greenhouse moisture logs for bay 1." },
          { ...turn1.answer, text: "Delivered the greenhouse moisture log summary for bay 1." },
        ];
        const baseMessages2 = [
          ...baseMessages1,
          { ...turn2.ask, text: "Check the greenhouse bay 2 moisture and compost watering logs." },
          {
            ...turn2.answer,
            text: "Delivered the greenhouse bay 2 moisture and compost watering log summary.",
          },
        ];
        let capturedTurn2Prompt = "";
        let attempt = 0;
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        const runtimeFor = (responseText: string) =>
          ({
            stateDir,
            providerInstances: {
              getInstance: () =>
                Effect.succeed({
                  enabled: true,
                  snapshot: {
                    getSnapshot: Effect.succeed({
                      driver: "codex",
                      auth: { type: "chatgpt", status: "authenticated" },
                    }),
                  },
                  textGeneration: {
                    generateOpportunity: ({ prompt }: { prompt: string }) =>
                      Effect.sync(() => {
                        attempt++;
                        if (attempt >= 2) capturedTurn2Prompt = prompt;
                        return { text: responseText };
                      }),
                  },
                }),
            },
          }) as unknown as Params[4];
        const runSub = (
          runs: OrchestrationV2Run[],
          messages: OrchestrationV2ConversationMessage[],
          responseText: string,
        ) =>
          Stream.runCollect(
            subscribePhoneSuggestions(
              thread.id,
              { getThreadRecords: () => Effect.succeed({ thread, runs, messages }) } as unknown as Params[1],
              {
                latestApplicationSequence: Effect.succeed(1),
                streamProjectedApplicationEvents: () => Stream.empty,
              },
              {
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  promptSuggestionsEnabled: true,
                }),
                subscribeChanges: Effect.succeed(Stream.empty),
              },
              runtimeFor(responseText),
            ),
          );
        const first = Array.from(yield* runSub([turn1.run], baseMessages1, offer1));
        expect(first.at(-1)).toMatchObject({ text: offer1, authored: true });
        // Turn 2: if the model tries to repeat offer1, authoredFor must reject it.
        const repeated = Array.from(
          yield* runSub([turn1.run, turn2.run], baseMessages2, offer1),
        );
        expect(capturedTurn2Prompt).toContain(offer1.slice(0, 60));
        expect(repeated.at(-1)?.text).not.toBe(offer1);
        // Turn 2 with a distinct offer2 succeeds and persists cleanly.
        const freshTurn3 = turn(803);
        const fresh = Array.from(
          yield* runSub(
            [turn1.run, turn2.run, freshTurn3.run],
            [
              ...baseMessages2,
              { ...freshTurn3.ask, text: "Update the greenhouse bay 3 compost watering schedule." },
              {
                ...freshTurn3.answer,
                text: "Updated the greenhouse bay 3 compost watering schedule.",
              },
            ],
            offer2,
          ),
        );
        expect(fresh.at(-1)).toMatchObject({ text: offer2, authored: true });
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "drops to empty (null) at runtime when the phone generator returns a lazy Mad-Lib or off-topic fallback",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "opportunity-drop-empty-"));
      try {
        const t1 = turn(901);
        const records = {
          thread,
          runs: [t1.run],
          messages: [
            { ...t1.ask, text: "Why is fseventsd eating 28 GB of RAM on my Mac?" },
            {
              ...t1.answer,
              text: "opencode background watchers and throwaway builds.XXXXXX folders leaked 28 GB in fseventsd.",
            },
          ],
        };
        const lazyOutputs = [
          'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.',
          "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs and separate real decisions only I can make from waits where the next safe action was already known.",
          "Run the next tests and check the logs on the Mac to see if fseventsd stopped growing.",
        ];
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        for (const bad of lazyOutputs) {
          const runtime = {
            stateDir: mkdtempSync(join(stateDir, "case-")),
            providerInstances: {
              getInstance: () =>
                Effect.succeed({
                  enabled: true,
                  snapshot: {
                    getSnapshot: Effect.succeed({
                      driver: "codex",
                      auth: { type: "chatgpt", status: "authenticated" },
                    }),
                  },
                  textGeneration: {
                    generateOpportunity: () => Effect.succeed({ text: bad }),
                  },
                }),
            },
          } as unknown as Params[4];
          const emitted = Array.from(
            yield* Stream.runCollect(
              subscribePhoneSuggestions(
                thread.id,
                { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
                {
                  latestApplicationSequence: Effect.succeed(1),
                  streamProjectedApplicationEvents: () => Stream.empty,
                },
                {
                  getSettings: Effect.succeed({
                    ...DEFAULT_SERVER_SETTINGS,
                    promptSuggestionsEnabled: true,
                  }),
                  subscribeChanges: Effect.succeed(Stream.empty),
                },
                runtime,
              ),
            ),
          );
          expect(emitted.at(-1), bad).toBeNull();
        }
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "regenerates once with repairFeedback when the first draft trips the quality gate, and recovers prior completed work after a failed latest run",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "t3-phone-regen-"));
      try {
        const completed = turn(701);
        const failed = turn(702);
        const records = {
          thread,
          runs: [completed.run, { ...failed.run, status: "failed" as const }],
          messages: [
            { ...completed.ask, text: "Fix fseventsd eating 28 GB of RAM on my Mac." },
            {
              ...completed.answer,
              text: "fseventsd leaked 28 GB due to opencode throwaway builds.XXXXXX watchers. Restarting fseventsd is only temporary.",
            },
            { ...failed.ask, text: "Keep going on that fix." },
          ],
        };
        const promptsSeen: string[] = [];
        const regeneratedIdea =
          "Eliminate the recurring 28 GB fseventsd watcher leak permanently by routing opencode builds into one fixed workspace path instead of throwaway builds.XXXXXX folders, then run a 20-build stress loop and treat any monotonic watcher climb as a failure.";
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        const runtime = {
          stateDir,
          providerInstances: {
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                snapshot: {
                  getSnapshot: Effect.succeed({
                    driver: "codex",
                    auth: { type: "chatgpt", status: "authenticated" },
                  }),
                },
                textGeneration: {
                  generateOpportunity: ({ prompt }: { prompt: string }) => {
                    promptsSeen.push(prompt);
                    return Effect.succeed({
                      text: prompt.includes("repairFeedback")
                        ? regeneratedIdea
                        : 'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.',
                    });
                  },
                },
              }),
          },
        } as unknown as Params[4];
        const emitted = Array.from(
          yield* Stream.runCollect(
            subscribePhoneSuggestions(
              thread.id,
              { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
              {
                latestApplicationSequence: Effect.succeed(1),
                streamProjectedApplicationEvents: () => Stream.empty,
              },
              {
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  promptSuggestionsEnabled: true,
                }),
                subscribeChanges: Effect.succeed(Stream.empty),
              },
              runtime,
            ),
          ),
        );
        expect(promptsSeen).toHaveLength(2);
        expect(promptsSeen[1]).toContain("repairFeedback");
        expect(emitted.at(-1)?.text).toBe(regeneratedIdea);
        expect(emitted.at(-1)?.runId).toBe(completed.run.id);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "fails over across runtime provider candidates when the primary text-generation model hits a weekly limit",
  () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "t3-phone-failover-"));
      try {
        const completed = turn(1);
        const records = {
          thread,
          runs: [{ ...completed.run, providerInstanceId: "opencode" as OrchestrationV2Run["providerInstanceId"] }],
          messages: [
            { ...completed.ask, text: "Audit Gerb's alert 4 routing fallback so missed deadlines auto-deliver." },
            {
              ...completed.answer,
              text: "Alert 4 remains queued for 7:00 AM ET — if Gerb sends it, the gate stays; if it declines or misses the 20-minute deadline, the verified direct fallback goes out automatically.",
            },
          ],
        };
        const failoverIdea =
          "Compare Gerb's actual 20-minute alert 4 handoff latency against a direct verified delivery pipeline across the last month of scheduled notifications, borrowing circuit-breaker telemetry from SRE paging so any silent deadline slip disables the discretionary gate automatically and proves zero missed alerts on the next cycle.";
        const attempted: string[] = [];
        type Params = Parameters<typeof subscribePhoneSuggestions>;
        const claudeCandidate = {
          enabled: true,
          snapshot: {
            getSnapshot: Effect.succeed({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              auth: { type: "max", status: "authenticated" },
              models: [{ slug: "claude-sonnet-5-5", isDefault: true }],
            }),
          },
          textGeneration: {
            generateOpportunity: () => {
              attempted.push("claudeAgent");
              return Effect.succeed({
                text: "You've hit your weekly limit · resets 3pm (America/New_York) · out of usage credits",
              });
            },
          },
        };
        const codexCandidate = {
          enabled: true,
          snapshot: {
            getSnapshot: Effect.succeed({
              instanceId: "codex-gmail",
              driver: "codex",
              auth: { type: "chatgpt", status: "authenticated" },
              models: [{ slug: "gpt-6.2-sol", isDefault: true }],
            }),
          },
          textGeneration: {
            generateOpportunity: () => {
              attempted.push("codex-gmail");
              return Effect.succeed({ text: failoverIdea });
            },
          },
        };
        const runtime = {
          stateDir,
          providerInstances: {
            getInstance: (id: string) =>
              Effect.succeed(id === "claudeAgent" ? claudeCandidate : id === "codex-gmail" ? codexCandidate : undefined),
            listInstances: Effect.succeed([claudeCandidate, codexCandidate]),
          },
        } as unknown as Params[4];
        const emitted = Array.from(
          yield* Stream.runCollect(
            subscribePhoneSuggestions(
              thread.id,
              { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
              {
                latestApplicationSequence: Effect.succeed(1),
                streamProjectedApplicationEvents: () => Stream.empty,
              },
              {
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  promptSuggestionsEnabled: true,
                  textGenerationModelSelection: {
                    instanceId: "claudeAgent" as OrchestrationV2Run["providerInstanceId"],
                    model: "claude-sonnet-5-5",
                  },
                }),
                subscribeChanges: Effect.succeed(Stream.empty),
              },
              runtime,
            ),
          ),
        );
        expect(attempted).toEqual(["claudeAgent", "codex-gmail"]);
        expect(emitted.at(-1)?.text).toBe(failoverIdea);
        expect(emitted.at(-1)?.authored).toBe(true);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
);

it.effect("keeps private turns and provider-native children off all suggestion routes", () =>
  Effect.gen(function* () {
    const stateDir = mkdtempSync(join(tmpdir(), "composer-boundaries-"));
    try {
      const { run, ask, answer } = turn(945, {
        providerInstanceId: ProviderInstanceId.make("antigravity"),
      });
      const proposal =
        "Compare composer suggestions across providers by tracking which research sources make each proposed follow-up concrete and relevant.";
      let requests = 0;
      type Params = Parameters<typeof subscribePhoneSuggestions>;
      const candidate = {
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed({
            driver: "claudeAgent",
            auth: { type: "max", status: "authenticated" },
          }),
        },
        textGeneration: {
          generateOpportunity: () => {
            requests++;
            return Effect.succeed({ text: proposal });
          },
        },
      };
      const attemptOrder: string[] = [];
      const exhaustedCandidate = (id: string) => ({
        ...candidate,
        snapshot: {
          getSnapshot: Effect.succeed({
            instanceId: id,
            driver: "claudeAgent",
            auth: { type: "max", status: "authenticated" },
            models: [{ slug: "claude-sonnet-5-5", isDefault: true }],
          }),
        },
        textGeneration: {
          generateOpportunity: () => {
            attemptOrder.push(id);
            return Effect.succeed({ text: "Usage limit reached" });
          },
        },
      });
      const runtime = {
        stateDir,
        providerInstances: {
          getInstance: (id: string) => Effect.succeed(id === "claudeAgent" ? candidate : undefined),
          listInstances: Effect.succeed(
            ["seat-one", "seat-two", "seat-three"].map(exhaustedCandidate),
          ),
        },
      } as unknown as Params[4];
      const providerChild = {
        ...thread,
        creationSource: "provider" as const,
        lineage: {
          relationshipToParent: "subagent" as const,
          parentThreadId: ThreadId.make("parent"),
          rootThreadId: ThreadId.make("parent"),
        },
      };
      const delegatedChild = { ...providerChild, creationSource: "mcp" as const };
      const read = (records: Parameters<typeof phoneSuggestion>[0], denyClaude = false) =>
        Stream.runCollect(
          subscribePhoneSuggestions(
            thread.id,
            { getThreadRecords: () => Effect.succeed(records) } as unknown as Params[1],
            {
              latestApplicationSequence: Effect.succeed(1),
              streamProjectedApplicationEvents: () => Stream.empty,
            },
            {
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                promptSuggestionsEnabled: true,
                ...(denyClaude
                  ? {
                      providerInstances: {
                        ...DEFAULT_SERVER_SETTINGS.providerInstances,
                        claudeAgent: { driver: "claudeAgent", usageAccess: "denied" },
                      },
                    }
                  : {}),
                textGenerationModelSelection: {
                  instanceId: ProviderInstanceId.make("claudeAgent"),
                  model: "claude-sonnet-5-5",
                },
              }),
              subscribeChanges: Effect.succeed(Stream.empty),
            } as unknown as Params[3],
            runtime,
          ),
        );
      // Even an otherwise valid saved proposal cannot clear a new privacy boundary.
      yield* Effect.promise(() => persistOpportunity(stateDir, run, proposal, briefRevision));
      const localOnly = { ...ask, text: ask.text + " Do not send this to any cloud service." };
      const privateLabel = { ...ask, text: ask.text + " This is local-only." };
      expect(opportunityContext(run, [localOnly, answer], [run])).toBeNull();
      expect(opportunityContext(run, [privateLabel, answer], [run])).toBeNull();
      for (const [target, messages] of [
        [thread, [localOnly, answer]],
        [providerChild, [ask, answer]],
      ] as const) {
        const records = { thread: target, runs: [run], messages };
        expect(phoneSuggestion(records)).toBeNull();
        expect(
          Array.from(yield* read(records)),
          target === thread ? "private" : "provider child",
        ).toEqual([null]);
      }
      expect(requests).toBe(0);

      // A T3-managed child that accepts a scoped human turn is different from a provider child.
      const writable = { thread: delegatedChild, runs: [run], messages: [ask, answer] };
      expect(Array.from(yield* read(writable)).at(-1)).toMatchObject({
        runId: run.id,
        text: proposal,
      });
      expect(requests).toBe(0);

      const fresh = turn(946, { providerInstanceId: ProviderInstanceId.make("muse") });
      expect(
        Array.from(
          yield* read(
            {
              thread,
              runs: [fresh.run],
              messages: [fresh.ask, fresh.answer],
            },
            true,
          ),
        ),
      ).toEqual([null]);
      expect(attemptOrder).toEqual(["seat-one", "seat-two"]);
      expect(requests).toBe(0);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }),
);

it("keeps automatic work with the agent across a short resume and a recovered failure", () => {
  const old = turn(810);
  const { run, ask, answer } = turn(811);
  const runs = [old.run, run];
  const goal = "Turn a phone photo into a finished studio animation. Isolate the subject automatically. Compare GPU use with the old route. " +
    "Preserve the lighting during revisions. ".repeat(52) + "A fresh agent should do it without coaching.";
  const messages = [
    { ...old.ask, text: goal }, old.answer, { ...ask, text: "continue the work here" },
    { ...answer, text: "I recovered the files and finished both studio animations. The workflow is installed. We recorded GPU time and photo credits. The original attempts had failed during inference. The wooden cups overlapped in the crowded phone photo." },
  ];
  const detour = "Let me tap the cup I mean in a crowded photo and see what the camera missed. Use the wooden cups to test whether one tap can isolate the whole product, and ask for a second angle only where another object hides the rim or base.";
  const next = "Give the agent a folder of product photos and have it turn them into a collection of matching studio animations. Use the vase and case as the first pair. Let me change the camera move once and see both shots side by side with their original lighting and materials intact.";
  const ctx = opportunityContext(run, messages, runs);
  expect(ctx?.request).toContain("Turn a phone photo");
  expect(ctx?.request).toContain("without coaching");
  expect(ctx?.turnKind).toBe("continuation");
  expect(ctx?.produced.outcomeKind).toBe("shipped_feature");
  expect(authoredFor(run, messages, runs, detour)).toBeNull();
  expect(authoredFor(run, messages, runs, next)?.text).toBe(next);
  expect(rememberAssignment({ ...run, status: "running" }, detour)).toBe(true);
  expect(phoneSuggestion({ thread, messages, runs })).toMatchObject({ text: detour, agentWritten: true });
  const current = [...messages.slice(0, -1), { ...answer, text: messages.at(-1)!.text + " The latest export job failed." }];
  expect(opportunityContext(run, current, runs)?.turnKind).toBe("failed_run");
  const fresh = { ...run, freshContext: true };
  expect(opportunityContext(fresh, messages, [old.run, fresh])).toBeNull();
  expect(opportunityContext(run, [{ ...old.ask, text: "Stop." }, ...messages.slice(1)], runs)).toBeNull();
});

it("applies word boundaries to unsafeAction so adjectives like published and deployable pass while publish and deploy stay blocked", () => {
  const { run, ask, answer } = turn(820);
  const runs = [run];
  const messages = [
    { ...ask, text: "Benchmark local MLX models and Colab GPU runtimes for our readiness matrix." },
    {
      ...answer,
      text: "Benchmarked local MLX models and Colab GPU runtimes, capturing memory footprint, tokens per second, and quantized accuracy across six models.",
    },
  ];
  const safeAdjectives =
    "Compare our local MLX readiness matrix against recent benchmarks and published model cards and deployable quantized weights, then test one unseen model family and verify warm startup latency across both runtimes.";
  const unsafePublish =
    "Compare our local MLX readiness matrix against recent benchmarks and publish the full readiness report publicly right away after running the quantization suite.";
  const unsafeDeploy =
    "Compare our local MLX readiness matrix against recent benchmarks and deploy the new quantized inference service to production immediately after the run.";
  expect(authoredFor(run, messages, runs, safeAdjectives)?.text).toBe(safeAdjectives);
  expect(authoredFor(run, messages, runs, unsafePublish)).toBeNull();
  expect(authoredFor(run, messages, runs, unsafeDeploy)).toBeNull();
});

it("persists and preserves sanitized side-by-side offerMeta next to the offer digest", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "offer-meta-side-by-side-"));
  try {
    const { run } = turn(821, { providerInstanceId: ProviderInstanceId.make("claudeAgent") });
    const text = "Close the remaining timeout gap across our composer threads and verify live delivery on Pro and Air.";
    const digestHex = "a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff";
    await persistOpportunity(stateDir, run, text, briefRevision, undefined, {
      angle: "direct_execution",
      candidateCount: 2,
      activeRubricIds: ["no_question_opener", "mut_claude_sweet_spot_bounded"],
      modelRoute: "deepseek-v4.1-flash-fast",
      btScore: 0.9123,
      rubricScore: 1,
      optimizerMode: "hybrid_selective",
      style: "developed_brief",
      provider: "claude",
      policyDigest: digestHex,
    });
    const first = await loadOpportunity(stateDir, run);
    expect(first.current).toBe(text);
    expect(first.offerMeta?.angle).toBe("direct_execution");
    expect(first.offerMeta?.modelRoute).toBe("deepseek-v4.1-flash-fast");
    expect(first.offerMeta?.policyDigest).toBe(digestHex);
    expect(first.offerMeta?.activeRubricIds).toEqual(["no_question_opener", "mut_claude_sweet_spot_bounded"]);

    // Subsequent server rewrite without meta must preserve existing side-by-side offerMeta for this run!
    await persistOpportunity(stateDir, run, text, briefRevision);
    const second = await loadOpportunity(stateDir, run);
    expect(second.offerMeta?.angle).toBe("direct_execution");
    expect(second.offerMeta?.policyDigest).toBe(digestHex);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

describe("the next prompt written with the answer", () => {
  const next = "Make the composer carry one search and its citations across every provider, so switching never costs me anything.";
  const written = `${reply}\n\n\`\`\`next-prompt\n${next}\n\`\`\``;
  const fromAnotherThread = { createdBy: "agent", creationSource: "mcp", senderThreadId: ThreadId.make("lead") } as const;
  const phone = <A>(records: unknown, stateDir: string) =>
    Stream.runCollect(
      subscribePhoneSuggestions(
        thread.id,
        { getThreadRecords: () => Effect.succeed(records) } as unknown as Parameters<typeof subscribePhoneSuggestions>[1],
        { latestApplicationSequence: Effect.succeed(1), streamProjectedApplicationEvents: () => Stream.empty },
        {
          getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, promptSuggestionsEnabled: true }),
          subscribeChanges: Effect.succeed(Stream.empty),
        },
        { stateDir, localOnly: true },
      ),
    );

  it.effect("reaches the phone with no cache or model, whoever asked last", () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "block-test-"));
      try {
        const { run, ask, answer } = turn(901);
        for (const asked of [ask, { ...ask, ...fromAnotherThread }]) {
          const records = { thread, runs: [run], messages: [asked, { ...answer, text: written }] };
          const offer = { runId: run.id, text: next, authored: true, agentWritten: true };
          expect(Array.from(yield* phone(records, stateDir)).at(-1)).toEqual(offer);
          expect(phoneSuggestion(records as never)).toEqual(offer);
        }
        // Anything the person says retires it, even before the next answer exists.
        const correction = { ...ask, id: MessageId.make("correction"), text: "No shared record." };
        const records = { thread, runs: [run], messages: [ask, { ...answer, text: written }, correction] };
        expect(Array.from(yield* phone(records, stateDir)).at(-1)).toBeNull();
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("still shows saved text when another thread had the last word", () =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "block-test-"));
      try {
        const { run, ask, answer } = turn(902);
        const saved = "Compare the composer search after a provider switch and measure how many citations survive.";
        yield* Effect.promise(() => persistOpportunity(stateDir, run, saved));
        const records = { thread, runs: [run], messages: [{ ...ask, ...fromAnotherThread }, answer] };
        expect(Array.from(yield* phone(records, stateDir)).at(-1)).toMatchObject({ text: saved, agentWritten: true });
        const stopped = { ...ask, id: MessageId.make("stop"), text: "stop" };
        expect(
          Array.from(yield* phone({ ...records, messages: [stopped, ...records.messages] }, stateDir)).at(-1),
        ).toBeNull();
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  );

  it("lets a correction replace a pending offer, and drops one it did not replace", () => {
    const { run, ask, answer } = turn(903);
    const active = { ...run, status: "running" as const };
    const first =
      "Carry one shared evidence record across providers so the composer keeps citations after a switch.";
    const second =
      "Keep composer citations on the phone only and show the researcher which ones a switch lost.";
    expect(rememberAssignment(active, first)).toBe(true);
    expect(rememberAssignment(active, first)).toBe(false);
    expect(rememberAssignment(active, second)).toBe(true);
    const data = { thread, runs: [run], messages: [ask, answer] };
    expect(phoneSuggestion(data)?.text).toBe(second);
    const steer = {
      ...ask,
      id: MessageId.make("steer-903"),
      text: "Only measure the loss, change nothing.",
      createdAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
    };
    expect(authoredFor(run, [ask, steer, answer], [run])).toBeNull();
  });

  it("drops an authored offer when a correction lands in the exact same millisecond", () => {
    const { run, ask, answer } = turn(904);
    const active = { ...run, status: "running" as const };
    const offer =
      "Keep composer citations on the phone only and show which ones a provider switch lost.";
    const frozen = Date.now();
    const realNow = Date.now;
    Date.now = () => frozen;
    try {
      expect(rememberAssignment(active, offer)).toBe(true);
      const steer = {
        ...ask,
        id: MessageId.make("steer-904-same-ms"),
        text: "Wait, stop changing it.",
        createdAt: DateTime.makeUnsafe(frozen),
      };
      expect(authoredFor(run, [ask, steer, answer], [run])).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });
});
