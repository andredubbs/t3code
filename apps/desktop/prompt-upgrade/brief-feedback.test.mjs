import test from "node:test";
import assert from "node:assert/strict";
import { quotedFeedback } from "./preload-entry.mjs";

const user = text => ({ role: "user", createdBy: "user", threadId: "here", text });
const quote = (comment, thread = "here") => user(
  "[Assistant quote](t3-citation://v1/env/" + thread +
  "/msg?text=Never%20include%20this&start=0&end=18&prefix=&suffix=&comment=" + encodeURIComponent(comment) + ")"
);

test("keep human critiques through terse turns without quoted text or other threads", () => {
  const first = quote("Find outside research that could reverse this.");
  const second = quote("Keep the reusable part.");
  assert.deepEqual(quotedFeedback([first, second, quote("Other project", "elsewhere"),
    { ...first, createdBy: "agent" }, user("continue"), user("hello?"), user("go on")], "here"),
    ["Find outside research that could reverse this.", "Keep the reusable part."]);
  assert.deepEqual(quotedFeedback([first, user("New topic"), second], "here"), ["Keep the reusable part."]);
  assert.equal(quotedFeedback([quote("password=example")], "here"), null);
  assert.deepEqual(quotedFeedback([quote("Contact someone@example.com")], "here"), []);
  assert.deepEqual(quotedFeedback([{ ...first, senderThreadId: "elsewhere" }], "here"), []);
  const many = Array.from({length: 40}, (_, n) => quote(("Example " + n + " ").repeat(19)));
  const chosen = quotedFeedback(many, "here");
  assert.ok(chosen.length <= 6 && chosen.join("").length <= 1200);
  assert.match(chosen.at(-1), /Example 39/);
});
