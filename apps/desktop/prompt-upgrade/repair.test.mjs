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
