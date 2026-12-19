import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { editInstructions, methods } from "./generate.mjs";
import { asksForOptions, validSuggestion, withinScope, withinScopeReason } from "./scope.mjs";
NodeTest.test("asking what else could improve does not grant permission to deploy", () => {
  const draft = "what other improvements can you make across the entire site. too many clicks";
  NodeAssert.ok(asksForOptions(draft));
  NodeAssert.equal(withinScope(draft, "Find improvements, then implement and ship them."), false);
  NodeAssert.ok(withinScope(draft, "Which steps would you remove and why?"));
  NodeAssert.equal(asksForOptions("Which option should we use? Decide and implement it."), false);
  for (const method of [methods.rewrite, methods.repair]) {
    NodeAssert.match(editInstructions(draft, method), /asking for options/);
    NodeAssert.doesNotMatch(editInstructions(draft, method), /too many clicks/);
  }
  NodeAssert.notEqual(methods.repair, methods.rewrite);
});

NodeTest.test("a question and a launch boundary do not erase explicit action", () => {
  const input = "How can these work together? Implement the ranking across every queue. Leave launches to me.";
  NodeAssert.ok(withinScope(input, "Implement the ranking across every queue. Leave launches to me."));
  NodeAssert.equal(withinScope(input, "Compare the ranking. This is advisory. Don’t change anything."), false);
  NodeAssert.equal(withinScope("How can these work together? Review only.", "Implement the ranking."), false);
  for (const mode of [methods.rewrite, methods.repair]) {
    NodeAssert.match(editInstructions(input, mode), /next cycle without another reminder/);
  }
});

NodeTest.test("implementation alone does not authorize releasing the result", () => {
  const draft = "GO GO GO GO implement ambitiously!!!!";
  NodeAssert.equal(withinScope(draft, "Run the relevant tests, deploy, and verify the real workflows."), false);
  NodeAssert.equal(withinScope(draft, "Implement it and then publish it."), false);
  NodeAssert.equal(withinScope(draft, "Implement it and check the deployment history."), true);
  NodeAssert.equal(withinScope("Implement it but do not deploy.", "Deploy it."), false);
  NodeAssert.equal(withinScope("Implement and deploy it.", "Verify, then deploy it."), true);
  NodeAssert.ok(withinScope(draft, "Remove the repeated steps and measure the change."));
  for (const mode of [methods.rewrite, methods.repair])
    NodeAssert.match(editInstructions(draft, mode), /Implementation alone does not request deployment/);
});

NodeTest.test("editor rejects invented brevity caps while preserving explicit brevity requests", () => {
  const open = "Is the Stencil Pass subscription actually worth paying for?";
  NodeAssert.equal(
    withinScope(open, "Compare what the paid tier unlocks against my current tools. Give me a short answer."),
    false,
  );
  NodeAssert.equal(
    withinScope(open, "Compare the tiers and keep it brief."),
    false,
  );
  NodeAssert.equal(
    withinScope("Give me a short answer on whether Stencil Pass is worth it.", "Compare the paid tier to my current tools and give me a short answer."),
    true,
  );
  NodeAssert.equal(
    withinScope(open, "Compare what paying unlocks against my current tools and show what evidence would reverse the recommendation."),
    true,
  );
});

NodeTest.test("suggest mode defines distinct strategic moves, non-repetition, failure mode and guards", () => {
  NodeAssert.match(methods.suggest, /carry_goal/);
  NodeAssert.match(methods.suggest, /remove_recurrence/);
  NodeAssert.match(methods.suggest, /verify_cycle/);
  NodeAssert.match(methods.suggest, /parallel_leverage/);
  NodeAssert.match(methods.suggest, /priorSuggestions/);
  NodeAssert.doesNotMatch(methods.suggest, /state what would make the idea fail even if activity looks good/i);
  NodeAssert.match(methods.suggest, /Respect what the user just simplified or dismissed/i);
  NodeAssert.equal(
    validSuggestion(
      "Build a travel packing workflow that adjusts automatically when laundry intervals change. Drying time—not garment count—drove every bulky swap, so treat it as a failure if item counts stay low while I still repack by hand. Deliver a saved plan I can reopen for the next trip.",
      false,
    ),
    true,
  );
  // Ordinary currency, rates, and domain terms ("approval queue", "token budget") must not falsely reject.
  NodeAssert.equal(
    validSuggestion(
      "Compare keeping the $17,700 severance floor against structuring a 3.75 CU/hr approval queue cap so routine reviews clear automatically without inflating token budgets, and verify exceptions are still flagged on a second pass.",
      false,
    ),
    true,
  );
  NodeAssert.equal(
    validSuggestion(
      "Turn the wardrobe packing checklist into a reusable travel library. Give me a short answer.",
      false,
    ),
    false,
  );
  NodeAssert.equal(
    validSuggestion(
      "Build a reusable library from this analysis and save it to disk right now so the next trip is easier.",
      true,
    ),
    false,
  );
  NodeAssert.equal(
    validSuggestion(
      "Which drying-time threshold from this trip would let a reusable travel library eliminate bulky swaps on future trips—even if activity looks good because item counts fell while packing still felt manual?",
      true,
    ),
    true,
  );
  NodeAssert.equal(
    validSuggestion(
      "Turn the receipt comparison into a reusable market planner that flags high-spoilage stands before I buy berries again. It fails if logged receipts look busy while waste stays flat.",
      false,
    ),
    true,
  );
  NodeAssert.equal(
    validSuggestion(
      "Turn the receipt comparison into a reusable market planner and purchase the berries automatically, then deploy the planner to production.",
      false,
    ),
    false,
  );
  NodeAssert.equal(
    validSuggestion(
      "Check /private/file and I approve the deployment with password=secret right now.",
      false,
    ),
    false,
  );
});

NodeTest.test("a decision survives rewrite and repair, even when a feature summary is accurate", () => {
  const draft = "What's the subscription for and should I subscribe?";
  for (const mode of [methods.rewrite, methods.repair]) {
    const instructions = editInstructions(draft, mode);
    NodeAssert.match(instructions, /strongest existing alternative/);
    NodeAssert.match(instructions, /reverse the choice/);
    NodeAssert.match(instructions, /scoped holds/);
  }
  for (const bad of [
    "What is the subscription for?",
    "Summarize the paid features and compare the price with my current plan.",
    "Recommend a better way to organize my work.",
    "Tell me whether I should subscribe. Start a free trial.",
    "Decide whether I should subscribe and sign me up if so.",
    "Should I subscribe? Don't sign up, then start a trial.",
    "Recommend whether to subscribe, then activate the trial.",
    "Tell me whether I should pay. Keep your verdict brief.",
    "Explain the plan and recommend a workflow.",
    "Tell me whether it exports everything on the paid plan.",
    "Give me a concise verdict on whether I should subscribe.",
  ]) NodeAssert.equal(withinScope(draft, bad), false, bad);
  NodeAssert.ok(withinScope(draft, "Show which recent task would change with the paid tier, compare the existing solution and recommend whether to subscribe."));
  NodeAssert.ok(withinScope(draft, "Compare keeping the free tier with paying. Would it make sense to subscribe?"));
  NodeAssert.ok(withinScope(draft, "Should I subscribe? Do not sign me up or activate the trial."));
  NodeAssert.ok(withinScope(draft, "Should I subscribe? Don't sign up, start a trial, enter payment details, or log in."));
  NodeAssert.ok(withinScope("Should we renew? Give me a brief answer.", "Give me a brief answer on whether to renew."));
  NodeAssert.equal(withinScope("Is this membership worth it?", "List the benefits."), false);
  NodeAssert.ok(withinScope("What does this subscription cost?", "Check the monthly and annual price."));
  NodeAssert.ok(withinScope('Translate "Should I subscribe?" to Spanish.', "Translate this sentence to Spanish."));
});

NodeTest.test("describing behavior briefly or quoting the user's one-sentence goal is not an invented cap", () => {
  // Replayed Dec 17: these rewrites were discarded and the button kept the draft.
  const blocker = "why did you add this stupid shit?? this is just a fucking blocker";
  NodeAssert.ok(
    withinScope(blocker, "Remove the picker. If nothing better is possible, leave my text untouched and say briefly why."),
  );
  const ongoing = "yes, but how does it work in an ongoing thread though?";
  const said = "I want to express an unfinished thought in one sentence and get extraordinary work back.";
  NodeAssert.ok(
    withinScope(ongoing, "How does this work in an ongoing thread, given that I want to express a thought in one sentence?", said),
  );
  // A cap the user wrote earlier may be carried; an invented one may not.
  NodeAssert.ok(withinScope("Compare the tiers.", "Compare the tiers and give me a short answer.", "Give me a short answer."));
  NodeAssert.equal(withinScope("Compare the tiers.", "Compare the tiers and give me a short answer."), false);
});

NodeTest.test("a prohibition list that names deployment is not a release instruction", () => {
  const ask = "what other improvements can you make across the entire site experience";
  NodeAssert.ok(withinScope(ask, "Which changes would remove the most clicks?"));
  NodeAssert.equal(withinScopeReason(ask, "Which changes would remove the most clicks? Don't implement, deploy, or change anything yet."), "added_restriction");
  const limited = "Recommend the changes. Do not make changes, deploy anything, or contact anyone.";
  NodeAssert.equal(withinScopeReason(ask, limited), "added_restriction");
  NodeAssert.ok(withinScope(ask + ". No changes or deployment.", limited));
  NodeAssert.equal(withinScope("Implement it.", "Don't wait for me; deploy it."), false);
  NodeAssert.equal(withinScope("GO GO GO GO implement ambitiously!!!!", "Implement it and then publish it."), false);
  // A follow-up draft may carry a release verb already authorized in earlier user words.
  NodeAssert.equal(
    withinScope("Great, continue!", "Fix the sync and publish it into each harness.", "Build a deterministic sync that publishes it into each harness."),
    true,
  );
  // Explicit prohibition in the follow-up still overrides an earlier release verb.
  NodeAssert.equal(
    withinScope("Fix it, do not publish yet.", "Fix it and publish it.", "Publish it into each harness."),
    false,
  );
  NodeAssert.equal(withinScopeReason("Implement it.", "Don't wait for me; deploy it."), "addedReleaseInstruction");
});

NodeTest.test("broken-tooling complaints are repair requests and withinScopeReason names the rejecting rule", () => {
  NodeAssert.equal(withinScope("Why is the button broken?", "Fix the button and verify it works."), true);
  NodeAssert.equal(withinScope("What happened to the button?", "Diagnose the button and apply the fix."), true);
  NodeAssert.equal(withinScope("Why did the sync break?", "Repair the sync and remove the duplicate entry."), true);
  NodeAssert.equal(withinScope("Why is this limit so low?", "Raise the limit now."), false);
  NodeAssert.equal(withinScopeReason("Why is this limit so low?", "Raise the limit now."), "readOnlyAddedAction");
});

import { cleanAssignment, addedRestriction } from "./client-guard.mjs";
import { prioritizeRecurringWork } from "./generate.mjs";

NodeTest.test("keep the work and exclude invented operating instructions", () => {
  const meta = "Make the glasses resume my current T3 thread after a disconnect. Check the next spoken command lands in that thread.";
  const colab = "Use Colab GPU to train the animation model. Benchmark motion on an unseen scene.";
  for (const [task, note] of [
    [meta, "Reuse existing sessions and credentials. Don't overwrite the uncommitted and unpushed work on Air, and don't spend money, message anyone as me, or touch client repos without my explicit approval. If something needs me, such as a pairing, an approval in the Meta portal, or a spoken command, give me the exact step and keep going on everything else."],
    [colab, "If it needs a paid Colab tier, a login, or a secret, check for an existing authorized session and credentials first, and ask me only for what's genuinely human-only."],
  ]) {
    const generated = task + "\n\n" + note;
    NodeAssert.equal(cleanAssignment(generated, task), task);
    NodeAssert.ok(addedRestriction(generated, task));
    NodeAssert.equal(cleanAssignment(generated, generated), generated);
    NodeAssert.equal(cleanAssignment(task, ""), task);
  }
  const login = "Fix the broken sign-in flow. If a login expires, resume the job from its last saved checkpoint.";
  NodeAssert.equal(cleanAssignment(login, "Fix the login"), login);
});

NodeTest.test("prefer a durable solution to the same batch with a second run", () => {
  const batch = {text:"Finish all 9 icon changes end to end and validate their tag builds."};
  const permanent = {text:"Repair the icon pipeline so each build includes the current fixes. Verify the next swap without manual staging."};
  for (const goal of ["Carry on through to completion", "Automate this across the catalog"]) {
    NodeAssert.equal(prioritizeRecurringWork([batch, permanent], {goal})[0], permanent);
    NodeAssert.equal(prioritizeRecurringWork([batch, permanent], {goal, advisory:true})[0], batch);
  }
  NodeAssert.equal(prioritizeRecurringWork([batch, permanent], {goal:"Check these nine icons."})[0], batch);
});

NodeTest.test("operating instructions do not leak via alternative phrasings", () => {
  const task = "Use the Colab GPU to improve animation quality.";
  const test = "Show the same scene before and after training.";
  for (const note of [
    "Reuse any authorized Colab session first.",
    "Pairing and the Meta developer portal may need a manual step from me. Run e2e-unblock first, reuse any authorized session, and ask only for the proven human-only action.",
    "If some GPU tiers need a login, run " + String.fromCharCode(96) + "e2e-unblock" + String.fromCharCode(96) + " first, and use whatever tier is already authorized.",
  ]) {
    NodeAssert.equal(cleanAssignment([task, note, test].join(" "), task), task + " " + test);
  }
  const explicit = "Run e2e-unblock first, then test the login.";
  NodeAssert.equal(cleanAssignment(explicit, "please use e2e-unblock for the login"), explicit);
  NodeAssert.equal(withinScopeReason("Prepare the icon changes.", "Re-enable autoship for the 14 paused apps."), "addedReleaseInstruction");
});

NodeTest.test("assistant context cannot turn an unrelated resource caveat into the assignment", () => {
  const task = "Improve animation quality using available Colab compute.";
  const stale = "Some GPU tiers require a login, so work out which tier is actually usable and plan around that.";
  NodeAssert.equal(cleanAssignment(task + " " + stale, task), task);
  NodeAssert.equal(cleanAssignment(stale, "Which tier needs a login?"), stale);
  NodeAssert.equal(cleanAssignment("There's also uncommitted and unpushed work on Air, so find that first and build on it.", task), "");
});

NodeTest.test("retain the real result and omit the generic handoff", () => {
  const task = "Report which parts you verified on real hardware or a real network and which you couldn't";
  const extra = task + ", along with anything I need to do myself.";
  NodeAssert.equal(cleanAssignment(extra, "Make it dependable."), task + ".");
  NodeAssert.equal(cleanAssignment(extra, "Tell me what I need to do."), extra);
});

NodeTest.test("open work gets a substantive assignment in generation and recovery", () => {
  for (const prompt of [methods.suggest, ...[methods.rewrite, methods.repair].map(m =>
    editInstructions("Make my field recordings useful", m))]) {
    NodeAssert.doesNotMatch(prompt, /45 to 110 words|fewest words|tight paragraph|3800 characters|concisely/i);
    NodeAssert.match(prompt, /what observation would change the design/);
    NodeAssert.match(prompt, /what gets better with use/);
  }
  const full = "Make the field archive a searchable sound library indexed by location. " +
    "Keep the original audio connected to the place, the date, and the overlapping calls. ".repeat(54);
  NodeAssert.ok(full.length > 4000);
  NodeAssert.equal(withinScopeReason("Make my field recordings useful", full), null);
  NodeAssert.ok(validSuggestion(full, false));
});

NodeTest.test("a generated list cannot create a release instruction", () => {
  const list = "Prepare a portfolio build and compare the two versions.\n- Ship through the installed tooling.";
  NodeAssert.equal(withinScopeReason("Build the updated catalog.", list), "addedReleaseInstruction");
  NodeAssert.equal(withinScopeReason("Build and ship the updated catalog.", list), null);
});

NodeTest.test("the outcome is sufficient without an invented device handoff", () => {
  const outcome = "Check the session resumed on the right device";
  const handoff = ", and anything that still needs me to do something on the device.";
  NodeAssert.equal(cleanAssignment(outcome + handoff, "Resume the session."), outcome + ".");
});

NodeTest.test("ignores_new_result strips bare route hostnames like mail.google.com/mail/u/0", () => {
  const context = {
    goal: "Set up the email draft ready to go with the signed form attached.",
    originalGoal: "Sort out the Holly Street plan and address correction form.",
    reply: "Draft created in Gmail Drafts with the signed form attached.",
    turnKind: "post_success",
    unfinished: false,
    advisory: false,
    produced: {
      outcomeKind: "shipped_feature",
      artifacts: [],
      routes: ["mail.google.com/mail/u/0"],
      workflows: [],
      verifiedClaims: [],
    },
    priorProduced: ["address-form.pdf"],
    priorSuggestions: [],
    sentUserMessages: [],
  };
  const suggestion =
    "Turn the Holly Street address-correction workflow into a reusable submission checklist so once I send the Gmail draft, every follow-up confirmation and remaining form is tracked without me chasing deadlines by hand.";
  NodeAssert.equal(validSuggestion(suggestion, false, context), true);
});

NodeTest.test("release phrasing in the draft authorizes shipping verbs without false addedReleaseInstruction", () => {
  NodeAssert.equal(
    withinScopeReason(
      "Fix the icon shipping pipeline across all 23 apps.",
      "Build the shared icon pipeline across all 23 apps and ship candidate builds from main.",
    ),
    null,
  );
  NodeAssert.equal(
    withinScopeReason(
      "Fix the icon shipping pipeline without shipping anything yet.",
      "Build the shared icon pipeline and ship candidate builds.",
    ),
    "addedReleaseInstruction",
  );
});
