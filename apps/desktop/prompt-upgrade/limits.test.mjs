import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unquotedLimit } from "./limits.mjs";
import { withinScopeReason } from "./scope.mjs";

function list(state, until = null) {
  const file = join(mkdtempSync(join(tmpdir(), "limits-")), "limits.json");
  writeFileSync(file, JSON.stringify({ limits: [{ id: "pause", state, until, match: ["harbor (pause|hold)"] }] }));
  process.env.LIMITS_FILE = file;
}

const restated = "Fix the queue, keeping the harbor pause on restoring held background jobs intact.";

test("a hold nobody listed or typed is rejected", () => {
  process.env.LIMITS_FILE = join(tmpdir(), "no-such-limits.json");
  assert.ok(unquotedLimit("Compare both queues. Preserve existing holds.", "compare the queues"));
  assert.ok(unquotedLimit("Read the logs while leaving the stale queue entry 65 untouched.", "read the logs"));
  assert.equal(withinScopeReason("compare the queues", "Compare the queues and preserve existing holds."), "unquoted_limit");
});

test("the current request may state its own hold", () => {
  process.env.LIMITS_FILE = join(tmpdir(), "no-such-limits.json");
  assert.equal(unquotedLimit("Fix it and keep the release job paused.", "fix it but don't resume the release job"), null);
});

test("one change in the list flips the rewriter", () => {
  list("on");
  assert.equal(unquotedLimit(restated, "fix the queue"), null);
  list("off");
  assert.ok(unquotedLimit(restated, "fix the queue"));
  list("on", "2026-01-01T00:00:00+00:00");
  assert.ok(unquotedLimit(restated, "fix the queue"));
});

test("ordinary wording is left alone", () => {
  list("on");
  for (const fine of [
    "Keep the layout readable on a phone and show which claim still holds up.",
    "Try the winner on an unseen case and keep whichever I can tell apart at a glance.",
    "Look at how image models hold a reference's look, then keep the best one.",
  ]) assert.equal(unquotedLimit(fine, "improve it"), null, fine);
});
