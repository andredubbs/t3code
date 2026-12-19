import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { generateDetailed, stopWarm } from "./generate.mjs";
import { isWaitingOnHumanInput, suggestionQualityFailure, validSuggestion } from "./scope.mjs";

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
