import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { editInstructions, methods } from "./generate.mjs";
import { asksForOptions, validSuggestion, withinScope } from "./scope.mjs";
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

NodeTest.test("suggest mode defines two competing futures, specific insight, failure mode and guards", () => {
  NodeAssert.match(methods.suggest, /reusable_capability/);
  NodeAssert.match(methods.suggest, /cross_field_technique/);
  NodeAssert.match(methods.suggest, /fail even if activity looks good/);
  NodeAssert.match(methods.suggest, /reopening the thread/);
  NodeAssert.equal(
    validSuggestion(
      "Turn the wardrobe packing checklist into a reusable travel library that adjusts automatically when laundry intervals change. The insight from this trip is that drying time—not garment count—drove every bulky swap, so treat it as a failure if item counts stay low while I still repack by hand. Deliver a saved plan I can reopen for the next trip.",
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
