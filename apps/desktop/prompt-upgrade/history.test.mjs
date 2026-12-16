import assert from "node:assert/strict";
import test from "node:test";
import { selectUpgradeHistory } from "../../web/src/components/chat/upgradeAssignment.ts";
const goal = { role: "user", text: "Make sorting packages faster across the depots." };
const correction = { role: "user", text: "No, I meant save the operators time sorting packages." };
const filler = "Routine logs were reviewed. ".repeat(80);
const report = {
  role: "assistant",
  text: [
    "Routing is installed across the depots.",
    filler,
    "Capacity still fell short at 45 of 93 packages.",
    filler,
    "Operators still sort by hand despite the speedup.",
    filler,
    "<tool_result>unrelated-private-record</tool_result>",
    "See records for more detail.",
  ].join("\n"),
};
test("empty composer keeps the middle findings, their order and the human correction", () => {
  const result = selectUpgradeHistory("continue this", [goal, report, correction]);
  assert.deepEqual(
    result.filter((x) => x.role === "user"),
    [goal, correction],
  );
  const text = result.map((x) => x.text).join("");
  assert.match(text, /installed.*45 of 93.*sort by hand/s);
  assert.doesNotMatch(text, /unrelated-private-record/);
  assert.ok(text.length <= 3500);
});
test("standalone rename does not borrow the previous topic", () => {
  assert.deepEqual(selectUpgradeHistory("Rename it to Oxide", [goal, report]), []);
});
test("long feedback keeps latest human limits and stays within the editor budget", () => {
  const last = { role: "user", text: "Keep the original sorting labels." };
  const result = selectUpgradeHistory("continue this", [
    goal,
    report,
    ...Array.from({ length: 8 }, (_, i) => ({
      role: "user",
      text: "No, sorting packages " + i + " " + filler,
    })),
    last,
  ]);
  assert.deepEqual(result.at(-1), last);
  assert.ok(result.reduce((n, m) => n + m.text.length, 0) <= 3500);
});
