import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

import { checkSuggestion, SUGGESTION_STANDARD } from "./suggestionContract.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

// Offered to the person on 2026-12-22, all on the first day the answering agent wrote its own.
const CHORES = [
  "Once this lands, verify a real findings cycle runs cleanly from the installed release without missing modules.",
  "Once both landings finish, pull a before-and-after breakdown of queue wait, check wall time and cache hit rate, and flag whichever check is still causing waits.",
  "Check the rest of yesterday's delegated tasks and tell me which ones finished cleanly on main.",
  "Check why the latest simulator run missed reconnecting, and stay read-only while we decide what has to pass before any real-device test.",
  "Turn our findings into a short checklist of the exact pass criteria we need before moving forward.",
  "Rebase the remaining two small fixes onto main once the active entry lands, and verify the deleted-clone case passes on the installed tool.",
  "Run another pass now that the restart load has had time to settle, and tell me how many builders are working.",
  "Confirm the hourly transcript backup has run cleanly on both Macs since the worker moved it.",
  "Show me which tickets actually moved today because of these workers, with the proof for each.",
  "Find out what is driving the load so high, and whether it is real work or something stuck.",
  "Check that the balloon shows on threads in the phone app's list, and fix it if it doesn't.",
  "Spot-check twenty of the moved threads against what they were actually about, and fix the filing rule wherever one landed wrong.",
  "Once the helper fix is merged, install it on the other Mac.",
  "Once the shared rule has merged, give a fresh agent a small web change, and show me whether it checks its own work.",
  "When the routing is in place, send one test request from a new voice session and show me it landed.",
];
const IDEAS = [
  "Make every project I create in T3 get its icon automatically, in the style of my saved pictures, so I never have to ask.",
  "Figure out which little cabinet I should actually get by virtually moving my desk stuff into each one first.",
  "I want to open Pulse, do the one thing that needs my fingerprint, and have everything that was waiting on it finish without me.",
  "Now that the trace cache cuts runs from 7 minutes to seconds, extend it to every repository so small edits stop burning ten minutes anywhere.",
  "What would it take for a voice chat to hand work to an agent and speak the result back an hour later?",
  "Make 'No project' the rare case: when a thread starts there, move it into the real project it's about. The hard part is wrong guesses, so move only on clear evidence.",
  "Take the five drift classes the read-only audit surfaced and eliminate the gap that lets new tools drift after setup.",
];

describe("checkSuggestion", () => {
  it.each(CHORES)("rejects a chore: %s", (text) => {
    expect(checkSuggestion(text).ok).toBe(false);
    // A thread that asked for advice is no excuse.
    expect(checkSuggestion(text, { advisory: true }).ok).toBe(false);
  });
  it.each(IDEAS)("keeps an idea: %s", (text) => {
    expect(checkSuggestion(text).failures).toEqual([]);
  });
  it("rejects an exam question that recites the last report", () => {
    const text =
      "Given that one entry was placed after another in two files to resolve the merge conflicts, and the change is reported as submitted rather than landed, what risks remain around ordering and parity?";
    expect(checkSuggestion(text, { advisory: true }).failures).toContain("recap");
  });
  it("rejects claiming the person did something", () => {
    expect(
      checkSuggestion("I just tried a new voice chat on my phone. Look at what it did and fix it.").failures,
    ).toContain("invented");
  });
  it("rejects announcing what the person is about to do", () => {
    expect(
      checkSuggestion("I'm starting a new voice chat now. Afterwards, check how many calls it made.").failures,
    ).toContain("invented");
  });
  it("rejects a new auditor unless the person asked for one", () => {
    const text = "Build a read-only shadow auditor for every bench run that proves which model served each turn.";
    expect(checkSuggestion(text, { goal: "Compare the models." }).failures).toContain("guard");
    expect(checkSuggestion(text, { goal: "I want an audit of which model ran." }).ok).toBe(true);
  });
  it("never grades the person's own draft", () => {
    expect(checkSuggestion(CHORES[2]!, { ownDraft: true }).ok).toBe(true);
  });
});

// Suggestions went back to chores each time a new author brought its own wording. Any source
// that tells a model to write the person's next message must build on the shared standard.
describe("every suggestion author", () => {
  const AUTHOR =
    /\b(?:write|offer) (?:exactly )?one\b[^.\n]{0,60}\bnext (?:message|prompt|assignment)\b|their next message to you, already written/i;
  const SKIP = /^(?:node_modules|dist|dist-.*|_generated|\..*)$/;
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (SKIP.test(entry.name)) return [];
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path);
      return /\.(?:ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
    });
  const authors = [join(root, "packages"), join(root, "apps")]
    .flatMap(walk)
    .flatMap((path) => {
      const text = readFileSync(path, "utf8");
      return AUTHOR.test(text) ? [{ path: relative(root, path), text }] : [];
    });

  it("finds the authors we know about", () => {
    expect(authors.map((author) => author.path).sort()).toEqual(
      expect.arrayContaining([
        "apps/desktop/prompt-upgrade/generate.mjs",
        "apps/server/src/mcp/toolkits/thread/tools.ts",
        "apps/server/src/orchestration-v2/PhoneSuggestions.ts",
        "packages/provider-core/src/server/promptSuggestion.ts",
        "packages/provider-core/src/server/runtimeInstructions.ts",
      ]),
    );
  });
  it("builds on the shared standard", () => {
    const own = authors.filter((author) => !author.text.includes("${SUGGESTION_STANDARD}")).map((a) => a.path);
    expect(own).toEqual([]);
  });
  it("asks for something bigger and never caps the idea", () => {
    expect(SUGGESTION_STANDARD).toMatch(/already owed, so it is never the prompt/);
    for (const { text } of authors) {
      expect(text).not.toMatch(/under \d+ words|a check that proves this answer works|never add a deliverable/i);
    }
  });
});
