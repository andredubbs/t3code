import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bestSuggestion, checkSuggestion, MAX_READABLE_CHARS } from "./suggestion-contract.mjs";

describe("suggestionContract", () => {
  it("passes short, plain, ambitious ideas without grading length or vocabulary", () => {
    const res = checkSuggestion(
      "Make the sidebar rename threads from the first user ask automatically so I stop renaming them by hand.",
      { goal: "Fix the sidebar drift check." },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.failures, []);
  });

  it("catches leftover chores including capture comparisons", () => {
    const r1 = checkSuggestion(
      "Finish the remaining two open items in the PR #42 merge train.",
      { goal: "Update the release config." },
    );
    assert.equal(r1.ok, false);
    assert.ok(r1.failures.includes("leftover"));

    const r2 = checkSuggestion(
      "Once these candidates are installed, capture the Home Screen comparisons at actual icon size and pair Grow Lab's installed icon with its six retouch crops.",
      { goal: "Stage fresh main worktrees for the eight icon swaps." },
    );
    assert.equal(r2.ok, false);
    assert.ok(r2.failures.includes("leftover"));
  });

  it("catches unasked guards even when another sentence uses the word dropped", () => {
    const res = checkSuggestion(
      "Make DealHunter's hold verdict impossible to ship past by accident. Last night a main-branch deploy dropped eight commits that were live. Add a check to the shared web release step: before a direct deploy goes live, it compares the candidate with the build being served.",
      { goal: "Replay the last DealHunter case. This is advisory only: don't change anything." },
    );
    assert.equal(res.ok, false);
    assert.ok(res.failures.includes("guard"));
  });

  it("allows removing a guard or adding one when the user asked for it", () => {
    const removal = checkSuggestion(
      "Rip out the approval gate on local preview builds so threads land automatically.",
      { goal: "Stop asking me to click approve for previews." },
    );
    assert.equal(removal.ok, true);

    const asked = checkSuggestion(
      "Add a gate that blocks any deploy missing a smoke check.",
      { goal: "I want a gate that enforces smoke checks before deploys." },
    );
    assert.equal(asked.ok, true);
  });

  it("does not wrongly flag 'use ... comparison to catch' ideas", () => {
    const res = checkSuggestion(
      "Use the three-machine checker comparison to catch rules that come back after an update.",
      { goal: "Audit the three machines for drift." },
    );
    assert.equal(res.ok, true);
  });

  it("flags suggestions over MAX_READABLE_CHARS unless ownDraft with long input", () => {
    const long = "Build one unified scheduler across both Macs. ".repeat(60);
    assert.ok(long.length > MAX_READABLE_CHARS);
    const sug = checkSuggestion(long, { goal: "Fix the scheduler." });
    assert.equal(sug.ok, false);
    assert.ok(sug.failures.includes("too_long"));

    const own = checkSuggestion(long, { goal: "x".repeat(MAX_READABLE_CHARS), ownDraft: true });
    assert.equal(own.ok, true);
  });

  it("bestSuggestion returns the cleanest candidate and never drops the only option", () => {
    const bad = "Finish the remaining branch items now.";
    const good = "Replace the manual branch sweep with one owner that lands green work automatically.";
    const best = bestSuggestion([bad, good], { goal: "Fix branch drift." });
    assert.equal(best.text, good);
    assert.equal(best.ok, true);

    const onlyBad = bestSuggestion([bad], { goal: "Fix branch drift." });
    assert.equal(onlyBad.text, bad);
    assert.equal(onlyBad.ok, false);
  });
});
