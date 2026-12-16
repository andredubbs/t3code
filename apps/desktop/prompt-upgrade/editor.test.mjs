import assert from "node:assert/strict";
import test from "node:test";

import { withinScope } from "./scope.mjs";
import { selectUpgradeHistory } from "../../web/src/components/chat/upgradeAssignment.ts";

test("keep the relevant prior rejection and original objective, excluding unrelated work", () => {
  const goal = { role: "user", text: "Record seed counts in the field without a new account." };
  const failed = { role: "assistant", text: "I cached the seed list for reading." };
  const correction = {
    role: "user",
    text: "No, I meant recording seed counts without a connection.",
  };
  const unrelated = { role: "user", text: "Plan a station layout." };
  const history = selectUpgradeHistory("Improve the seed counts offline.", [
    goal,
    failed,
    correction,
    unrelated,
  ]);
  assert.deepEqual(history, [goal, failed, correction]);
  assert.deepEqual(selectUpgradeHistory("Improve the seed counts offline.", []), []);
});

test("a question cannot authorize raising a limit or stopping a live agent", () => {
  const draft = "Why is this limit so low?";
  assert.equal(withinScope(draft, "Raise the limit now."), false);
  assert.equal(withinScope(draft, "Measure where the limit comes from."), true);
  assert.equal(withinScope("Show live work", "Kill a running agent to test it."), false);
  assert.equal(withinScope("Help me plan", "I authorize deployment."), false);
  assert.equal(withinScope("Show the menu", "/reset"), false);
});
