import assert from "node:assert/strict";
import test from "node:test";

import { developed, isConvergenceContext, openUpgrade } from "./generate.mjs";
import { evidenceBrief } from "./evidenceBrief.mjs";

test("openUpgrade treats systemic engineering fixes as whole upgrades instead of copyedits", () => {
  assert.equal(
    openUpgrade("the prompt upgrade button still times out at 68s, fix the root cause and make sure it works live on both Pro and Air"),
    true,
  );
  assert.equal(openUpgrade("Change only 'reciept' to 'receipt'."), false);
});

test("convergence lock engages for active outage/repair asks without research requests", () => {
  assert.equal(
    isConvergenceContext({
      draft: "The upgrade button is still timing out with 503 Aborted, fix it and make it live now",
      history: [],
    }),
    true,
  );
  assert.equal(
    isConvergenceContext({
      goal: "Update the frozen frontend",
      turnKind: "frustrated_correction",
      threadArc: [{ role: "user", text: "what are you waiting on, ship it" }],
    }),
    true,
  );
  assert.equal(
    isConvergenceContext({
      draft: "Design a new cross-project discovery system for our creative tools",
      history: [],
    }),
    false,
  );
  // Explicit user ask for research overrides convergence lock.
  assert.equal(
    isConvergenceContext({
      draft: "This is still broken; use the external Research Loop to compare queuing papers first.",
      history: [],
    }),
    false,
  );
});

test("developed() accepts concise engineering convergence briefs without academic research buzzwords", () => {
  const convergenceInput = {
    goal: "Fix the 68s 503 timeout on the prompt upgrade button and make it live on Pro and Air",
    turnKind: "frustrated_correction",
  };
  const crispFix = [
    "Eliminate the cold CLI startup bottleneck by routing interactive upgrade requests through a warm local OpenCode server and a direct loopback proxy from Electron instead of spawning per-click Node processes.",
    "Verify the fix live against real Gemini, Claude, and Codex threads on both Pro and Air, confirming end-to-end latency drops under 8 seconds with zero 503 Aborted events on the next cycle.",
  ].join("\n\n");
  assert.equal(developed(crispFix, convergenceInput), true);
  // Open exploratory work still requires research + comparison + hill-climbing.
  assert.equal(
    developed(crispFix, {
      goal: "Design a reusable spatial planning workflow for organizing my workshop",
      turnKind: "post_success",
    }),
    false,
  );
});

test("evidenceBrief stays in repair mode without injecting Research Loop detours on failed/frustrated turns", () => {
  const text = evidenceBrief({
    goal: "Fix the broken upgrade prompt service that keeps timing out and make it live now",
    result:
      "The local daemon was restarted on Pro with the updated handler. The Air daemon remains stopped and the frozen desktop app still clips history.",
    advisory: false,
    turnKind: "frustrated_correction",
  });
  assert.ok(text.length > 100, text);
  assert.doesNotMatch(text, /external Research Loop/i);
  assert.match(text, /root cause|destination/i);
});
