import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { editInstructions, methods } from "./generate.mjs";
import { asksForOptions, withinScope } from "./scope.mjs";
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
