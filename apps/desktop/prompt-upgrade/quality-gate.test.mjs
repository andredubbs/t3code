import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { generateDetailed, stopWarm } from "./generate.mjs";
import { isWaitingOnHumanInput, suggestionQualityFailure, validSuggestion } from "./scope.mjs";

function selectClaude(home) {
  process.env.T3_PROMPT_UPGRADE_ALLOW_CLAUDE = "1";
  NodeFS.mkdirSync(NodePath.join(home, ".t3/userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, ".t3/userdata/settings.json"),
    JSON.stringify({textGenerationModelSelection:{instanceId:"claudeAgent",model:"claude-haiku-5-5"}}));
}

NodeTest.test("desktop suggestion quality gate catches every real complained-about failure class", () => {
  const camberContext = {
    goal: "why are you saying pull salary and bonus history???",
    originalGoal: "Organize the Camber separation negotiation prep and verify the severance math.",
    reply:
      "Salary $106,416 is worked out backwards from $26,604. If you or Jules already know her salary and her 2025 bonus percentage, send them to me.",
    turnKind: "frustrated_correction",
    unfinished: true,
    advisory: true,
  };
  const camberBad =
    'What decision could I make differently if I turned “saying pull salary” and “worked” into a reusable capability—or borrowed a technique from another field to rethink what I create here?';
  NodeAssert.equal(suggestionQualityFailure(camberBad, camberContext), "mad_lib_template");
  NodeAssert.equal(validSuggestion(camberBad, true, camberContext), false);
  NodeAssert.equal(isWaitingOnHumanInput(camberContext.reply), true);
  NodeAssert.equal(
    isWaitingOnHumanInput(
      "Already dropped both flashcard sets (Set A — 21 cards, Set B — 15 cards). Let me know if you also want custom multiple-choice wrong answers to paste into any cards, or want me to rapid-fire quiz you here in chat.",
    ),
    false,
  );

  const heliumBad =
    'Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand.';
  NodeAssert.equal(
    suggestionQualityFailure(heliumBad, {
      goal: "Finish Helium setup",
      reply: "Helium setup finished.",
    }),
    "mad_lib_template",
  );

  const fseventsdBad =
    "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs and compare resuming from a verified result with reorganizing independent steps.";
  NodeAssert.equal(
    suggestionQualityFailure(fseventsdBad, {
      goal: "Why is fseventsd eating 28 GB RAM?",
      reply: "opencode background watchers and throwaway builds.XXXXXX folders leaked 28 GB in fseventsd.",
    }),
    "ungrounded_generic_template",
  );

  const narrowBad =
    "Run the next unit tests and check the logs on MacBook Pro to verify the last fix worked.";
  NodeAssert.equal(
    suggestionQualityFailure(narrowBad, {
      goal: "Fix T3 preloaded suggestions across Mac and iPhone.",
      reply: "MacBook Pro server is still on 638604.",
    }),
    "narrow_next_test_only",
  );

  const weakNoLever =
    "Look at the MacBook Pro server build 638604 and list which specific files and configuration settings currently differ from the iPhone build 344 so I can read through the summary.";
  NodeAssert.equal(
    suggestionQualityFailure(weakNoLever, {
      goal: "Fix T3 preloaded suggestions across Mac and iPhone.",
      reply: "MacBook Pro server is still on 638604 and iPhone is on 344.",
    }),
    "weak_ambition_no_mechanism_or_falsifier",
  );

  const cabinCanned =
    "Which pack would I actually enjoy carrying for a full day and still get into the cabin? Work backward from my heaviest travel day. Compare the load a real hip belt takes off my shoulders with the space a rigid frame costs. Show how the shortlist changes when I remove a layer. Keep this advisory.";
  NodeAssert.equal(
    suggestionQualityFailure(cabinCanned, {
      goal: "Update our Asia Trip Packing Plan with our backpacks and Jules's accommodation spreadsheet.",
      reply:
        "Starting with the backpacks you already own. Framed trekking pack research and Lao Airlines' cabin restrictions are linked as options, not a shopping list.",
    }),
    "canned_keyword_template",
  );

  const strongPrompt =
    "Unify the MacBook Pro server 638604 and desktop composer behind one shared fail-closed quality gate and run a 60-thread saved-corpus check before any release ships. Treat it as a failure if unit tests pass while a real reopened iPhone or desktop turn still surfaces a Mad-Lib or ungrounded template.";
  NodeAssert.equal(
    suggestionQualityFailure(strongPrompt, {
      goal: "Fix T3 preloaded suggestions across Mac and iPhone.",
      reply: "MacBook Pro server is still on 638604 and iPhone is on 344.",
      turnKind: "frustrated_correction",
      unfinished: true,
    }),
    null,
  );
  NodeAssert.equal(validSuggestion(strongPrompt, false), true);
});

NodeTest.test("runtime generateDetailed drops to empty rather than returning a bad suggestion", async () => {
  // 1. Fast-path waiting_on_human_input drops to empty without even spawning Claude.
  const waitingResult = await generateDetailed(
    {
      goal: "why are you saying pull salary and bonus history???",
      result:
        "Salary $106,416 is worked out backwards from $26,604. If you already know her salary and 2025 bonus percentage, send them to me.",
      turnKind: "frustrated_correction",
      unfinished: true,
      advisory: true,
      threadArc: [],
      priorCapabilities: [],
      priorSuggestions: [],
    },
    "suggest",
  );
  NodeAssert.equal(waitingResult.text, "");
  NodeAssert.deepEqual(waitingResult.options, []);
  NodeAssert.equal(waitingResult.qualityRejection, "waiting_on_human_input");

  // 2. When the underlying model emits a Mad-Lib / off-topic / weak set, generateDetailed
  // rejects every bad candidate at runtime and drops to empty with an explicit qualityRejection rule.
  const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-qgate-home-"));
  const binDir = NodePath.join(fakeHome, ".local/bin");
  NodeFS.mkdirSync(binDir, { recursive: true });
  const fakeClaude = NodePath.join(binDir, "claude");
  NodeFS.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const payload = {
  type: "result",
  is_error: false,
  structured_output: {
    winner: 0,
    suggestions: [
      {
        move: "carry_goal",
        label: "Extend finish capability",
        reason: "Mad-Lib fallback",
        text: "Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand."
      },
      {
        move: "remove_recurrence",
        label: "Off-topic handoff",
        reason: "Generic fallback",
        text: "Find the moments where my only contribution was to tell the system to keep going. Reconstruct the last stalled handoffs and compare resuming from a verified result with reorganizing independent steps."
      },
      {
        move: "verify_cycle",
        label: "Narrow test check",
        reason: "Narrow check",
        text: "Run the next unit tests and check the logs for fseventsd to see if the restart worked."
      }
    ]
  }
};
process.stdout.write(JSON.stringify(payload) + "\\n");
`,
    { mode: 0o755 },
  );
  const origHome = process.env.HOME;
  selectClaude(fakeHome);
  process.env.HOME = fakeHome;
  try {
    const res = await generateDetailed(
      {
        goal: "Why is fseventsd eating 28 GB of RAM on my Mac?",
        result:
          "fseventsd leaked 28 GB because opencode background server opened 39,000 watchers on throwaway builds.XXXXXX folders. Restart fseventsd and reuse fixed build directories.",
        turnKind: "unfinished_implementation",
        unfinished: true,
        advisory: false,
        threadArc: [],
        priorCapabilities: [],
        priorSuggestions: [],
      },
      "suggest",
    );
    NodeAssert.equal(res.text, "");
    NodeAssert.deepEqual(res.options, []);
    NodeAssert.equal(res.qualityRejection, "mad_lib_template");
    NodeAssert.equal(res.modelNoChange, false);
  } finally {
    stopWarm();
    process.env.HOME = origHome;
    NodeFS.rmSync(fakeHome, { recursive: true, force: true });
  }
});

NodeTest.test("short sent user messages never trigger false repeatsSuggestion and advisory questions pass", async () => {
  const advisoryPrompt =
    "Who should own the install that carries commit cb262e85 to the Air and clears the duplicate reply sentence from the nine rulebooks, so I never have to ask again? Compare a hook that runs whenever main moves with a release gate, and tell me what observation would show the install drifted.";
  NodeAssert.equal(
    validSuggestion(advisoryPrompt, true, {
      goal: "Why is the duplicate reply sentence still on Air?",
      reply:
        "Commit cb262e85 landed on main, but the old reply sentence still sits in the nine rulebooks on Air until someone installs it.",
      advisory: true,
    }),
    true,
  );

  // A short 5-word user message in threadArc must NOT cause repeatsSuggestion to drop
  // a grounded 90-word suggestion that naturally shares 3-4 topic words.
  const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shortarc-home-"));
  const binDir = NodePath.join(fakeHome, ".local/bin");
  NodeFS.mkdirSync(binDir, { recursive: true });
  const fakeClaude = NodePath.join(binDir, "claude");
  NodeFS.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const payload = {
  type: "result",
  is_error: false,
  structured_output: {
    winner: 0,
    suggestions: [
      {
        move: "remove_recurrence",
        label: "Fix Air scheduler cause",
        reason: "Eliminates the recurring watch band-aid on Air.",
        text: "The watch is only covering for the Air scheduler, not fixing why it stopped self-starting while swap sits at 15.4 of 16.4 GB. Trace which processes hold the memory behind the 526 restarts, compare capping that memory with restarting the scheduler on a clean floor, and prove Air starts two scheduled jobs on its own after the watch is paused."
      }
    ]
  }
};
process.stdout.write(JSON.stringify(payload) + "\\n");
`,
    { mode: 0o755 },
  );
  const origHome = process.env.HOME;
  selectClaude(fakeHome);
  process.env.HOME = fakeHome;
  try {
    const res = await generateDetailed(
      {
        goal: "Fix the Air scheduler and swap restarts",
        result: "Air scheduler has 526 restarts while swap sits at 15.4 of 16.4 GB.",
        turnKind: "frustrated_correction",
        unfinished: true,
        advisory: false,
        threadArc: [{ role: "user", text: "Fix Air scheduler swap restarts" }],
        priorCapabilities: [],
        priorSuggestions: [],
      },
      "suggest",
    );
    NodeAssert.equal(res.options.length, 1);
    NodeAssert.match(res.text, /15\.4 of 16\.4 GB/);
    NodeAssert.equal(res.qualityRejection, null);
  } finally {
    stopWarm();
    process.env.HOME = origHome;
    NodeFS.rmSync(fakeHome, { recursive: true, force: true });
  }
});

NodeTest.test("failed_run rejects celebratory suggestions, Cycle 2 rejects ignoring new produced artifacts, and research_answer rejects unrequested advice-only", async () => {
  const { buildSuggestionPayload, extractProducedResult } = await import(
    "../../../packages/shared/src/assignmentSelection.ts"
  );
  const shipped = extractProducedResult(
    "Shipped `apps/finance/src/reconcile/nightlySync.ts` and mounted https://stinkers.town/finance/webhooks/stripe with `packages/reconcile-rules/src/matcher.ts`. Verified 288 transactions with zero duplicates.",
  );
  NodeAssert.equal(shipped.outcomeKind, "shipped_feature");
  NodeAssert.ok(shipped.routes.includes("stinkers.town/finance/webhooks/stripe"));
  NodeAssert.ok(shipped.artifacts.some((a) => a.includes("matcher.ts")));

  const failed = extractProducedResult(
    "Attempted staging failover and the drill failed: `failover.ts` exited with code 1 because `pg_promote()` returned permission denied for `ops_monitor`. Reverted pool config.",
  );
  NodeAssert.equal(failed.outcomeKind, "failed_run");
  NodeAssert.ok(failed.failureReason && /permission denied|failed/i.test(failed.failureReason));

  const run1 = {
    id: "r1",
    threadId: "t-outcomes",
    ordinal: 1,
    status: "completed",
    userMessageId: "u1",
    startedAt: "2026-12-18T12:00:00Z",
  };
  const researchPayload = buildSuggestionPayload(
    run1,
    [
      {
        id: "u1",
        threadId: "t-outcomes",
        runId: "r1",
        role: "user",
        createdBy: "user",
        text: "Research the best lightweight SQLite backup approach for our VPS. Compare Litestream, LiteFS, and periodic snapshots using primary docs.",
      },
      {
        id: "a1",
        threadId: "t-outcomes",
        runId: "r1",
        role: "assistant",
        createdBy: "agent",
        text: "Compared Litestream, LiteFS, and cron backups against primary documentation. Verified that Litestream streams WAL continuously to R2 with ~1s RPO and <30 MB RAM without FUSE, whereas LiteFS adds FUSE and lease overhead for single-node setups.",
      },
    ],
    [run1],
  );
  NodeAssert.equal(researchPayload?.turnKind, "research_answer");
  NodeAssert.equal(researchPayload?.advisory, false);
  NodeAssert.equal(researchPayload?.produced.outcomeKind, "research_answer");

  // Explicit advice-only research still stays strictly advisory.
  const strictAdvisoryPayload = buildSuggestionPayload(
    run1,
    [
      {
        id: "u1",
        threadId: "t-outcomes",
        runId: "r1",
        role: "user",
        createdBy: "user",
        text: "Research Litestream vs LiteFS. Advice only, do not change anything.",
      },
      {
        id: "a1",
        threadId: "t-outcomes",
        runId: "r1",
        role: "assistant",
        createdBy: "agent",
        text: "Compared Litestream and LiteFS against primary docs. Verified Litestream gives ~1s RPO with <30 MB RAM and no FUSE layer, while LiteFS requires FUSE and a lease server.",
      },
    ],
    [run1],
  );
  NodeAssert.equal(strictAdvisoryPayload?.advisory, true);
  NodeAssert.equal(strictAdvisoryPayload?.turnKind, "question_advice");

  // Gate checks:
  NodeAssert.equal(
    suggestionQualityFailure(
      "Now that failover.ts is working cleanly, turn this win into a weekly chaos drill across every database cluster and check whether alert counts stay quiet.",
      {
        goal: "Wire automatic failover in failover.ts and verify on staging",
        reply: "failover.ts exited with code 1 because pg_promote() returned permission denied.",
        turnKind: "failed_run",
        unfinished: true,
        advisory: false,
      },
    ),
    "pretends_broken_turn_succeeded",
  );

  NodeAssert.equal(
    suggestionQualityFailure(
      "Before trusting Litestream, what pass/fail thresholds should a restore drill check for WAL checkpoints and R2 snapshots? Advice only, no changes yet.",
      {
        goal: "Research Litestream vs LiteFS for single-node SQLite backup",
        reply: "Verified Litestream streams WAL to R2 with ~1s RPO and <30 MB RAM.",
        turnKind: "research_answer",
        unfinished: false,
        advisory: false,
      },
    ),
    "research_stuck_in_advice",
  );

  // Cycle 2 suggestion that ignores newly produced matcher/webhook/nightlySync artifacts fails ignores_new_result
  NodeAssert.equal(
    suggestionQualityFailure(
      "Compare the October and November Stripe CSV exports again with synthetic partial refunds and verify that stripeImporter keeps the 142 charges matched without hiding edited amounts behind stripe_charge_id.",
      {
        goal: "Build recurring reconciliation worker with matcher library and webhook ingestion",
        originalGoal: "Build Stripe CSV invoice importer",
        reply: "Implemented nightlySync.ts with com.finance.stripe-reconcile, webhook ingestion at stinkers.town/finance/webhooks/stripe, and matcher.ts catching 4 fee-drift anomalies.",
        turnKind: "post_success",
        unfinished: false,
        advisory: false,
        produced: shipped,
        priorProduced: [
          "apps/finance/src/reconcile/stripeImporter.ts",
          "stinkers.town/finance/reconcile",
          "142 charges matched automatically with stripe_charge_id unique keys",
        ],
      },
    ),
    "ignores_new_result",
  );
});

NodeTest.test("regenerates once with repairFeedback when Attempt 1 trips the quality gate", async () => {
  const regenHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-regen-home-"));
  const regenBin = NodePath.join(regenHome, ".local/bin");
  NodeFS.mkdirSync(regenBin, { recursive: true });
  const regenClaude = NodePath.join(regenBin, "claude");
  NodeFS.writeFileSync(
    regenClaude,
    `#!/usr/bin/env node
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const hasRepair = raw.includes("repairFeedback");
  const payload = hasRepair
    ? {
        type: "result",
        is_error: false,
        structured_output: {
          winner: 0,
          suggestions: [
            {
              move: "remove_recurrence",
              label: "Eliminate fseventsd watcher leak",
              reason: "Fixes the recurring throwaway directory leak permanently.",
              text: "Eliminate the 28 GB fseventsd watcher leak permanently by routing opencode build directories into one fixed workspace path instead of throwaway builds.XXXXXX folders. Compare watcher counts before and after a 20-build stress loop and treat any monotonic climb as a failure."
            }
          ]
        }
      }
    : {
        type: "result",
        is_error: false,
        structured_output: {
          winner: 0,
          suggestions: [
            {
              move: "carry_goal",
              label: "Extend finish capability",
              reason: "Mad-Lib fallback",
              text: "Extend the new “finish” capability into the next cycle so each real outcome automatically sharpens the next run without my intervention. Reject any shortcut where metrics look healthy while I still have to fix the output by hand."
            }
          ]
        }
      };
  process.stdout.write(JSON.stringify(payload) + "\\n");
});
`,
    { mode: 0o755 },
  );
  const origHome = process.env.HOME;
  selectClaude(regenHome);
  process.env.HOME = regenHome;
  try {
    const regenRes = await generateDetailed(
      {
        goal: "Why is fseventsd eating 28 GB of RAM on my Mac?",
        result:
          "fseventsd leaked 28 GB because opencode background server opened 39,000 watchers on throwaway builds.XXXXXX folders.",
        turnKind: "unfinished_implementation",
        unfinished: true,
        advisory: false,
        threadArc: [],
        priorCapabilities: [],
        priorSuggestions: [],
      },
      "suggest",
    );
    NodeAssert.equal(regenRes.regenerated, true);
    NodeAssert.equal(regenRes.firstAttemptRule, "mad_lib_template");
    NodeAssert.equal(regenRes.options.length, 1);
    NodeAssert.match(regenRes.text, /28 GB fseventsd watcher leak/);
    NodeAssert.equal(regenRes.qualityRejection, null);
  } finally {
    stopWarm();
    process.env.HOME = origHome;
    NodeFS.rmSync(regenHome, { recursive: true, force: true });
  }
});

NodeTest.test("falls back automatically to codex CLI when claude hits a weekly/usage rate limit", async () => {
  const fbHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-codex-fb-"));
  const fbBin = NodePath.join(fbHome, ".local/bin");
  NodeFS.mkdirSync(fbBin, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(fbHome, ".codex"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fbHome, ".codex/auth.json"), "{}", "utf8");
  NodeFS.writeFileSync(
    NodePath.join(fbBin, "claude"),
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: "result",
  is_error: true,
  api_error_status: 429,
  api_error: "usage_limit_reached",
  result: "You've hit your weekly limit · resets 3pm"
}) + "\\n");
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(fbBin, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const idx = process.argv.indexOf("-o");
const outFile = idx >= 0 ? process.argv[idx + 1] : null;
const payload = {
  winner: 0,
  suggestions: [
    {
      move: "remove_recurrence",
      future: "reusable_capability",
      builtFrom: "fseventsd watcher leak diagnosis",
      label: "Pin opencode build directory",
      reason: "Prevents throwaway directories from leaking watchers.",
      text: "Stop fseventsd from leaking 28 GB of RAM by pinning opencode build directories to one reusable workspace path instead of throwaway builds.XXXXXX folders. Compare watcher counts across a 20-build stress loop and treat any monotonic climb as a failure."
    }
  ]
};
if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload), "utf8");
`,
    { mode: 0o755 },
  );
  const origHome = process.env.HOME;
  process.env.HOME = fbHome;
  try {
    const res = await generateDetailed(
      {
        goal: "Why is fseventsd eating 28 GB of RAM on my Mac?",
        result:
          "fseventsd leaked 28 GB because opencode background server opened 39,000 watchers on throwaway builds.XXXXXX folders.",
        turnKind: "unfinished_implementation",
        unfinished: true,
        advisory: false,
        threadArc: [],
        priorCapabilities: [],
        priorSuggestions: [],
      },
      "suggest",
    );
    NodeAssert.match(res.backend, /^codex(?::|$)/);
    NodeAssert.equal(res.options.length, 1);
    NodeAssert.match(res.text, /28 GB of RAM/);
    NodeAssert.equal(res.qualityRejection, null);
  } finally {
    stopWarm();
    process.env.HOME = origHome;
    NodeFS.rmSync(fbHome, { recursive: true, force: true });
  }
});

NodeTest.test("rejects paranoid failure boilerplate on completed tasks and accepts natural constructive next steps", () => {
  const retaContext = {
    goal: "I don't need discard information or stability information. Give me just the one clean KwikPen PDF.",
    reply:
      "Done. Your KwikPen PDF is procedure-only now: no storage, discard or stability sections. The exports folder contains only that one PDF.",
    turnKind: "post_success",
    unfinished: false,
    advisory: false,
  };
  NodeAssert.equal(
    suggestionQualityFailure(
      "What's the cleanest way to make sure I always know which PDF to trust, even if I've already downloaded an older copy to my phone before leaving for Asia? The rule fails if I still have to check timestamps.",
      retaContext,
    ),
    "paranoid_failure_boilerplate",
  );
  NodeAssert.equal(
    suggestionQualityFailure(
      "Turn the procedure-only KwikPen PDF into a phone-sized quick-reference card I can save to Apple Notes for the Asia trip, with just the dose steps and a compact travel supply checklist.",
      retaContext,
    ),
    null,
  );
});
