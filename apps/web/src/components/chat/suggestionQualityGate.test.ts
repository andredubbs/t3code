import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";
import {
  evaluateSuggestionQuality,
  hasLiftedFillerQuote,
  isWaitingOnHumanInput,
} from "@t3tools/shared/suggestionQualityGate";
import {
  assignmentsForTurn,
  buildSuggestionPayload,
  threadOpportunity,
} from "./assignmentSelection";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const { thread, updatedAt } = makeThreadProjectionFixture();

function makeTurn(ordinal: number, request: string, reply: string) {
  const run: OrchestrationV2Run = {
    id: RunId.make(`qgate-${ordinal}`),
    threadId: thread.id,
    ordinal,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`qgate-u-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: updatedAt,
    startedAt: updatedAt,
    completedAt: updatedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  const messages: OrchestrationV2ConversationMessage[] = [
    {
      id: run.userMessageId,
      threadId: run.threadId,
      runId: run.id,
      nodeId: null,
      role: "user",
      text: request,
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: updatedAt,
      updatedAt,
    },
    {
      id: MessageId.make(`qgate-a-${ordinal}`),
      threadId: run.threadId,
      runId: run.id,
      nodeId: null,
      role: "assistant",
      text: reply,
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: updatedAt,
      updatedAt,
    },
  ];
  return { run, messages };
}

describe("suggestion quality gate (release checks against real failure classes)", () => {
  it("rejects the real Camber salary Mad-Lib, lifted filler quotes, and waiting-on-human leak", () => {
    const camberCtx = {
      goal: "why are you saying pull salary and bonus history???",
      originalGoal: "Organize the Camber separation negotiation prep and verify the severance math.",
      reply:
        "Salary $106,416 is worked out backwards from $26,604. If you or Jules already know her salary and her 2025 bonus percentage, send them to me. If you'd rather keep it, I can cut it down.",
      turnKind: "frustrated_correction",
      unfinished: true,
      advisory: true,
    };
    const complainedOutput =
      'What decision could I make differently if I turned “saying pull salary” and “worked” into a reusable capability—or borrowed a technique from another field to rethink what I create here?';
    const verdict = evaluateSuggestionQuality(complainedOutput, camberCtx);
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toContain("mad_lib_template");
    expect(verdict.reasons).toContain("lifted_filler_phrase");
    expect(verdict.reasons).toContain("waiting_on_human_input");
    expect(isWaitingOnHumanInput(camberCtx.reply)).toBe(true);
    // Polite optional closing offers at the end of a completed deliverable are NOT waiting on human input.
    expect(
      isWaitingOnHumanInput(
        "Already dropped both flashcard sets (Set A — 21 cards, Set B — 15 cards). Let me know if you also want custom multiple-choice wrong answers to paste into any cards, or want me to rapid-fire quiz you here in chat.",
      ),
    ).toBe(false);
  });

  it("rejects all mined Mad-Lib capability templates and mixed-case lifted typos", () => {
    const cases = [
      {
        suggestion:
          'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.',
        goal: "Finish setting up Helium on my Mac.",
        reply: "Helium browser setup is complete.",
      },
      {
        suggestion:
          'Now that “restore” is in place, which decision could it change automatically next time without my reminder—and what would make it fail even if activity looks good?',
        goal: "Restore the final Cornell submission files.",
        reply: "Restored the submission PDFs into the Cornell folder.",
      },
      {
        suggestion:
          'Now that “stronger” is in place, which decision could it change automatically next time without my reminder—and what would make it fail even if activity looks good?',
        goal: "Make our Midjourney design scaling process stronger.",
        reply: "Added the stricter style-consistency checks to the Midjourney pipeline.",
      },
      {
        suggestion:
          'Turn this “DOeSNT” result into a reusable capability—a persistent tool, workflow or library item—that handles the next occurrence without a reminder.',
        goal: "It DOeSNT work when I click upgrade.",
        reply: "Investigated the Upgrade button failure.",
      },
    ];
    for (const item of cases) {
      const verdict = evaluateSuggestionQuality(item.suggestion, {
        goal: item.goal,
        reply: item.reply,
      });
      expect(verdict.ok, item.suggestion).toBe(false);
      expect(
        verdict.reasons.some((r) => r === "mad_lib_template" || r === "lifted_filler_phrase"),
      ).toBe(true);
    }
    // Legitimate CamelCase/PascalCase names in quotes must not false-positive.
    expect(hasLiftedFillerQuote('Compare "TestFlight" delivery against "RouteLLM" routing.')).toBe(
      false,
    );
    expect(hasLiftedFillerQuote('Turn “DOeSNT” into a workflow.')).toBe(true);
  });

  it("rejects ungrounded off-topic static templates seen on fseventsd and OBLITERATUS threads", () => {
    const fseventsdVerdict = evaluateSuggestionQuality(
      "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs. Separate real decisions only I can make from waits where the next safe action was already known.",
      {
        goal: "Why is fseventsd eating 28 GB of RAM and 100% CPU on my Mac?",
        reply:
          "fseventsd leaked 28 GB due to opencode background server watchers and throwaway builds.XXXXXX folders. Restart fseventsd and reuse fixed build directories.",
      },
    );
    expect(fseventsdVerdict.ok).toBe(false);
    expect(fseventsdVerdict.reasons).toContain("ungrounded_generic_template");
    expect(fseventsdVerdict.reasons).toContain("low_topic_grounding");

    const obliteratusVerdict = evaluateSuggestionQuality(
      "Let me decide whether I need to act from the opening alone. Rework the densest example around the one fact that changes my choice. Compare a short narrative with showing only exceptions and keeping the evidence behind each.",
      {
        goal: "Fix OBLITERATUS model misalignment after LoRA abliteration on Colab.",
        reply:
          "The orthogonal projection shifted activation norms in layers 18 to 26. Compare rank-1 projection with layer-weighted scaling on held-out refusal prompts.",
      },
    );
    expect(obliteratusVerdict.ok).toBe(false);
    expect(obliteratusVerdict.reasons).toContain("ungrounded_generic_template");
    expect(obliteratusVerdict.reasons).toContain("low_topic_grounding");
  });

  it("rejects narrow next-test prompts, restated asks, repeated offers, fake success, and weak filler", () => {
    const baseCtx = {
      goal: "Make T3 preloaded suggestions stop slipping into lazy repeats across Mac and iPhone.",
      reply:
        "Desktop frontend has the updated filter, but MacBook Pro server is still on build 638604 and iPhone display is unverified.",
      turnKind: "frustrated_correction",
      unfinished: true,
    };

    const narrow = evaluateSuggestionQuality(
      "Run the next tests and check the logs to see if the build passes on MacBook Pro.",
      baseCtx,
    );
    expect(narrow.ok).toBe(false);
    expect(narrow.reasons).toContain("narrow_next_test_only");

    const restated = evaluateSuggestionQuality(
      "Make T3 preloaded suggestions stop slipping into lazy repeats on MacBook Pro and iPhone right now.",
      baseCtx,
    );
    expect(restated.ok).toBe(false);
    expect(restated.reasons).toContain("restates_last_request");

    const fakeSuccess = evaluateSuggestionQuality(
      "Now that T3 preloaded suggestions are working across MacBook Pro and iPhone, compare adding a second model tier and verify latency.",
      baseCtx,
    );
    expect(fakeSuccess.ok).toBe(false);
    expect(fakeSuccess.reasons).toContain("pretends_broken_turn_succeeded");

    const weakNoLever = evaluateSuggestionQuality(
      "Look at the MacBook Pro server version 638604 and tell me what files changed between that build and the newer iPhone release.",
      baseCtx,
    );
    expect(weakNoLever.ok).toBe(false);
    expect(weakNoLever.reasons).toContain("weak_ambition_no_mechanism_or_falsifier");

    const goodPrompt =
      "Eliminate the build drift between the desktop composer and the MacBook Pro server 638604 by routing both through one shared quality gate and a release corpus test over 60 saved threads. Treat it as a failure if automated unit tests stay green while a real reopened iPhone or desktop turn still surfaces a Mad-Lib or off-topic fallback.";
    const repeated = evaluateSuggestionQuality(goodPrompt, {
      ...baseCtx,
      priorSuggestions: [goodPrompt],
    });
    expect(repeated.ok).toBe(false);
    expect(repeated.reasons).toContain("repeated_across_turns");

    // Without prior repetition, the genuinely ambitious, anchored prompt passes!
    const passed = evaluateSuggestionQuality(goodPrompt, baseCtx);
    expect(passed.ok).toBe(true);
    expect(passed.reasons).toEqual([]);

    // Paranoid failure boilerplate on a completed task is rejected, while a natural constructive next step passes.
    const retaCtx = {
      goal: "Give me just the one clean KwikPen PDF without discard or stability warnings.",
      reply:
        "Done. Your KwikPen PDF is procedure-only now: no storage, discard or stability sections. Exports has only that one PDF.",
      turnKind: "post_success",
      unfinished: false,
      advisory: false,
    };
    const paranoid = evaluateSuggestionQuality(
      "What's the cleanest way to make sure I always know which PDF to trust, even if I've already downloaded an older copy to my phone before leaving for Asia? The rule fails if I still have to check timestamps.",
      retaCtx,
    );
    expect(paranoid.ok).toBe(false);
    expect(paranoid.reasons).toContain("paranoid_failure_boilerplate");

    const constructive = evaluateSuggestionQuality(
      "Turn the procedure-only KwikPen PDF into a phone-sized quick-reference card I can save to Apple Notes for the Asia trip, with just the dose steps and a compact travel supply checklist.",
      retaCtx,
    );
    expect(constructive.ok).toBe(true);
    expect(constructive.reasons).toEqual([]);
  });

  it("drops to empty composer (null) at runtime for fseventsd, OBLITERATUS, and waiting-on-human threads", () => {
    const fseventsd = makeTurn(
      1,
      "Why is fseventsd using 28 GB of RAM and 100% CPU?",
      "opencode's background server and throwaway builds.XXXXXX directories opened 39,000 watchers and leaked 28 GB in fseventsd. Restart fseventsd and reuse fixed build folders.",
    );
    expect(threadOpportunity(fseventsd.run, fseventsd.messages, [fseventsd.run])).toBeNull();

    const waiting = makeTurn(
      2,
      "why are you saying pull salary and bonus history???",
      "Salary $106,416 is worked out backwards from $26,604. If you already know her salary and 2025 bonus %, send them to me.",
    );
    expect(threadOpportunity(waiting.run, waiting.messages, [waiting.run])).toBeNull();
    expect(assignmentsForTurn("Camber", waiting.run, waiting.messages, [waiting.run])).toEqual([]);
    expect(buildSuggestionPayload(waiting.run, waiting.messages, [waiting.run])).toBeNull();
  });

  it("rejects hard-coded canned keyword templates like 'still get into the cabin' on Asia Trip Packing Plan", () => {
    const asiaTrip = makeTurn(
      1,
      "Update our Asia Trip Packing Plan with our backpacks and Jules's accommodation spreadsheet.",
      "And yes, we're starting with the backpacks and shoes you already own. The framed trekking pack research, Lao Airlines' cabin restrictions, Marketplace listings and saved searches are linked as options, not a shopping list. I recreated the accommodation spreadsheet Jules liked and wired trip-pair jules.",
    );
    const cannedCabinPrompt =
      "Which pack would I actually enjoy carrying for a full day and still get into the cabin?\n\nWork backward from my heaviest travel day. Compare the load a real hip belt takes off my shoulders with the space a rigid frame costs. Include a smaller pack paired with a different laundry plan.\n\nGive me a weighted try-on and overhead-bin test I can do before committing. Show how the shortlist changes when I remove a layer or the frame is too tall even with the top empty. Keep this advisory.";
    const verdict = evaluateSuggestionQuality(cannedCabinPrompt, {
      goal: asiaTrip.messages[0]!.text,
      reply: asiaTrip.messages[1]!.text,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reasons).toContain("canned_keyword_template");
    expect(threadOpportunity(asiaTrip.run, asiaTrip.messages, [asiaTrip.run])).toBeNull();
  });

  it("recovers context on background_command/monitor wakeups, mid-prompt stops, quoted decisions, and site local-only mentions", () => {
    // 1. background_command wakeup resolves back to the preceding human ask
    const base = makeTurn(
      1,
      "Check Stencil Pass subscription value and compare the $8/month plan with our existing workflow.",
      "Initial analysis started.",
    );
    const wakeupRun: OrchestrationV2Run = {
      ...base.run,
      id: RunId.make("run-2"),
      ordinal: 2,
      userMessageId: MessageId.make("wakeup-bg-cmd"),
    };
    const wakeupMsg: OrchestrationV2ConversationMessage = {
      ...base.messages[0]!,
      id: wakeupRun.userMessageId,
      runId: wakeupRun.id,
      createdBy: "agent",
      text: 'Background command "Land PR 282 after the repo checks pass" completed (exit code 0)',
      notification: {
        source: { kind: "background_command" },
        outcome: "completed",
        summary: "Command finished",
      } as unknown as OrchestrationV2ConversationMessage["notification"],
    };
    const wakeupReply: OrchestrationV2ConversationMessage = {
      ...base.messages[1]!,
      id: MessageId.make("ans-2"),
      runId: wakeupRun.id,
      text: "The Stencil Pass $8/month plan adds Spotlight and shared workspaces, while the base tier already covers local runs.",
    };
    const wakeupPayload = buildSuggestionPayload(
      wakeupRun,
      [...base.messages, wakeupMsg, wakeupReply],
      [base.run, wakeupRun],
    );
    expect(wakeupPayload).not.toBeNull();
    expect(wakeupPayload?.goal).toContain("Stencil Pass");

    // 2. Casual "wait" opener and mid-prompt "Stop doing X" are not standalone stop commands
    const casualWait = makeTurn(
      3,
      "wait i have the tomato weights missing too for the Cornell crop report dataset: 216, 134, 106.",
      "Updated the Cornell crop report dataset with the missing tomato weights and recalculated the ANOVA table.",
    );
    expect(buildSuggestionPayload(casualWait.run, casualWait.messages, [casualWait.run])).not.toBeNull();

    // 3. Quoted "should I proceed?" in reply explanation does not suppress suggestions
    const quotedDecision = makeTurn(
      4,
      "Fix the custom workflow buttons in the T3 composer.",
      'The Finish button also tells the agent not to stop at a plan, a checkpoint or "should I proceed?". The sidebar still needs thread-spanning work.',
    );
    expect(
      buildSuggestionPayload(quotedDecision.run, quotedDecision.messages, [quotedDecision.run]),
    ).not.toBeNull();

    // 4. Mentioning "local-only" for a staging site does not disable composer suggestions,
    // while "keep this conversation local-only" still suppresses them.
    const stagingSite = makeTurn(
      5,
      "Keep the Cornell staging site local-only until we finish the footer layout.",
      "The Cornell staging site stays local-only and the footer layout is ready to inspect.",
    );
    expect(buildSuggestionPayload(stagingSite.run, stagingSite.messages, [stagingSite.run])).not.toBeNull();

    const privateThread = makeTurn(
      6,
      "Keep this conversation local-only and summarize the Cornell notes.",
      "Summary ready.",
    );
    expect(buildSuggestionPayload(privateThread.run, privateThread.messages, [privateThread.run])).toBeNull();

    // 5. Substantive deeply-anchored cross-field prompts pass without false weak_ambition rejections
    const triagePrompt =
      "Borrow triage from emergency medicine, where a tiered queue stops low-acuity housekeeping from burying the critical outage. Apply that lens to the needs-me action list in Today so the 9 Datadog monitors reporting no data stay separate from routine branch cleanup and survive the next morning's run without manual sorting.";
    const triageVerdict = evaluateSuggestionQuality(triagePrompt, {
      goal: "Stress-test the Estate Work Today update and needs-me action list.",
      reply:
        "Outside paging (9 of 10 Datadog monitors reporting no data) is in Supporting evidence alongside routine branch cleanup in Today.",
    });
    expect(triageVerdict.ok).toBe(true);

    // 6. Bare "exactly", mid-paragraph "nothing else", prompt-upgrade feature threads, and
    // email-containing prompts all produce sanitized payloads without false suppression.
    const bareExactly = makeTurn(
      7,
      "Find out exactly what this announcement ships and apply it across our estate wherever it fits best.",
      "The release adds structured context handoff and is already available on main.",
    );
    expect(buildSuggestionPayload(bareExactly.run, bareExactly.messages, [bareExactly.run])).not.toBeNull();

    const longNothingElse = makeTurn(
      8,
      "China is missing from the pathways we have been building for this trip, and I need you to find out why and fix it across the planner so that nothing else gets dropped when routes are rebuilt from the canonical itinerary.",
      "Rebuilt Route B with Beijing rail and Hong Kong stops; WWF Mai Po availability still needs confirmation.",
    );
    expect(
      buildSuggestionPayload(longNothingElse.run, longNothingElse.messages, [longNothingElse.run]),
    ).not.toBeNull();

    const promptUpgradeFeature = makeTurn(
      9,
      "The Upgrade prompt button and prompt-upgrade helper are still dropping valid requests on Air. Fix the root cause across both Macs.",
      "Updated the prompt-upgrade scope guard on Pro, while Air is waiting on the next build.",
    );
    expect(
      buildSuggestionPayload(promptUpgradeFeature.run, promptUpgradeFeature.messages, [
        promptUpgradeFeature.run,
      ]),
    ).not.toBeNull();

    const emailPrompt = makeTurn(
      10,
      "Fix the Antigravity discrepancy for user.name@example.com across Pro and Air so both devices pick the same model.",
      "Pro uses the updated model catalog while Air still had a stale alias cache.",
    );
    const emailPayload = buildSuggestionPayload(emailPrompt.run, emailPrompt.messages, [
      emailPrompt.run,
    ]);
    expect(emailPayload).not.toBeNull();
    expect(emailPayload?.goal).not.toContain("user.name@example.com");
    expect(emailPayload?.goal).toContain("[email]");
  });
});
