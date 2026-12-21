import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";

import {
  developed,
  enableWarmOpenCode,
  isConvergenceContext,
  openUpgrade,
  stopWarmOpenCode,
} from "./generate.mjs";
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

test("warm OpenCode resolves configured binaryPath and never crashes on missing binaries", async () => {
  const prevHome = process.env.HOME;
  const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-oc-path-test-"));
  const binDir = NodePath.join(fakeHome, "custom-bin");
  NodeFS.mkdirSync(binDir, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(fakeHome, ".local/bin"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(fakeHome, ".local/share/opencode"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(fakeHome, ".t3/userdata"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(fakeHome, ".t3/caches"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fakeHome, ".local/share/opencode/auth.json"), "{}");
  const envLog = NodePath.join(fakeHome, "env.json");
  const customOc = NodePath.join(binDir, "opencode");
  NodeFS.writeFileSync(
    customOc,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "serve") {
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({ gate: process.env.STRATA_LAUNCH_GATE, args }));
for (const [type, part] of [
  ["step_start", {}],
  ["text", { text: JSON.stringify(fs.readFileSync(0, "utf8").includes("Independently check") ? [[true, false]] : [["Fix timeout", "fixed", "Fix the timeout.", ""]]) }],
  ["step_finish", { reason: "stop" }],
]) console.log(JSON.stringify({ type, part, sessionID: "s1" }));
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(fakeHome, ".local/bin/route-pick"),
    `#!${process.execPath}
const args = process.argv.slice(2);
const bucket = args[args.indexOf("--bucket") + 1];
const model = args[args.indexOf("--model") + 1];
if (bucket !== "opencode-go") {
  console.log(JSON.stringify({
    eligible: false,
    verified: true,
    reason: "exact_target_not_configured",
    requested: { allowPaid: false },
    selected: null,
  }));
  process.exit(2);
} else {
  console.log(JSON.stringify({
    eligible: true,
    verified: true,
    requested: { allowPaid: false },
    selected: { bucket, model },
  }));
}
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(fakeHome, ".t3/userdata/settings.json"),
    JSON.stringify({
      textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" },
      providerInstances: {
        opencode: {
          driver: "opencode",
          enabled: true,
          usageAccess: "allowed",
          config: { binaryPath: customOc },
        },
      },
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(fakeHome, ".t3/caches/opencode.json"),
    JSON.stringify({
      instanceId: "opencode",
      enabled: true,
      installed: true,
      status: "ready",
      models: [{ slug: "opencode-go/deepseek-v4.1-flash-fast" }],
    }),
  );
  try {
    process.env.HOME = fakeHome;
    enableWarmOpenCode();
    const { generateDetailed } = await import("./generate.mjs");
    const res = await generateDetailed({ draft: "Fix timeout", history: [] }, "rewrite", undefined, null, true);
    assert.equal(res.backend, "opencode:opencode-go/deepseek-v4.1-flash-fast");
    const captured = JSON.parse(NodeFS.readFileSync(envLog, "utf8"));
    assert.equal(captured.gate, "off");
  } finally {
    stopWarmOpenCode();
    process.env.HOME = prevHome;
    NodeFS.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("resolveEmptyUpgrade returns exact local /suggest preview and still refuses pending decisions", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { openOpportunityCache } = await import("./preload-entry.mjs");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-empty-parity-"));
  const dbPath = NodePath.join(root, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
  `);
  NodeFS.writeFileSync(
    NodePath.join(root, "settings.json"),
    JSON.stringify({
      promptSuggestionsEnabled: true,
      textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" },
    }),
  );
  const insertThread = (tid, userText, assistantText) => {
    const runId = `run:${tid}:1`;
    const run = {
      id: runId,
      threadId: tid,
      ordinal: 1,
      status: "completed",
      userMessageId: "m1",
      completedAt: "2026-12-21T16:00:00.000Z",
    };
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, NULL, ?)").run(
      tid,
      JSON.stringify({ id: tid, title: "Test", createdBy: "user" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'completed', ?)").run(
      tid,
      runId,
      JSON.stringify(run),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', '2026-12-21T15:59:00.000Z', ?)").run(
      tid,
      JSON.stringify({
        id: "m1",
        threadId: tid,
        runId,
        role: "user",
        createdBy: "user",
        creationSource: "web",
        text: userText,
        createdAt: "2026-12-21T15:59:00.000Z",
      }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'assistant', '2026-12-21T16:00:00.000Z', ?)").run(
      tid,
      JSON.stringify({
        id: "m2",
        threadId: tid,
        runId,
        role: "assistant",
        text: assistantText,
        createdAt: "2026-12-21T16:00:00.000Z",
      }),
    );
    return `${tid}:${runId}:1`;
  };
  try {
    const repairRk = insertThread(
      "thread-repair",
      "The prompt upgrade button is still broken and timing out with 503 Aborted, fix it and make it live.",
      "The warm daemon was restarted on Pro and now serves requests in 4 seconds. The Air host still failed with missing_evidence because the preview cache was bypassed.",
    );
    const pendingRk = insertThread(
      "thread-pending",
      "May I proceed with deploying the staging package now?",
      "Waiting for your confirmation before pushing.",
    );
    const cache = openOpportunityCache(root);
    const qualifies = (text, input) => developed(text, input);
    const suggested = await cache.brief(
      { threadId: "thread-repair", runKey: repairRk },
      async () => ({ text: "", options: [] }),
      qualifies,
      false,
    );
    assert.ok(suggested.text.length > 100, "expected local preview from /suggest");
    const emptyRes = await cache.resolveEmptyUpgrade("thread-repair", repairRk, qualifies);
    assert.equal(emptyRes?.kind, "local_preview");
    assert.equal(emptyRes?.text, suggested.text);
    const pendingRes = await cache.resolveEmptyUpgrade("thread-pending", pendingRk, qualifies);
    assert.deepEqual(pendingRes, { kind: "refuse", reason: "pending_decision" });
  } finally {
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("underdevelopedBrief exempts convergence repairs while keeping open strategic estate scaling developed", async () => {
  const { underdevelopedBrief } = await import("../../../packages/shared/src/promptUpgradeGuard.js");
  const repairCtx = {
    goal: "Fix the broken upgrade prompt process and make these two features live across the estate now",
    turnKind: "frustrated_correction",
  };
  const crispFix = [
    "Eliminate the 68s cold CLI bottleneck by running interactive upgrades on the warm OpenCode server and persisting completed turns into composer-opportunities.",
    "Verify live on Pro Desktop, iPhone, and Air that preloaded prompts appear in under 50ms once cached and within 6s on cold misses.",
  ].join("\n\n");
  assert.equal(underdevelopedBrief(crispFix, repairCtx), false);

  const scaleCtx = {
    goal: "Let's fucking scale this to the moon across the estate!!!!!",
    turnKind: "frustrated_correction",
  };
  assert.equal(isConvergenceContext(scaleCtx), false);
  assert.equal(underdevelopedBrief(crispFix, scaleCtx), true);
});

test("observeLiveCompletions persists validated briefs into composer-opportunities and yields while busy", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { observeLiveCompletions } = await import("./preload-entry.mjs");
  const { loadOpportunity, authoredFor } = await import("../../server/src/orchestration-v2/PhoneSuggestions.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-live-observer-"));
  const dbPath = NodePath.join(root, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
  `);
  NodeFS.writeFileSync(
    NodePath.join(root, "settings.json"),
    JSON.stringify({
      promptSuggestionsEnabled: true,
      textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" },
    }),
  );
  const tid = "thread-observer-live";
  const runId = `run:${tid}:1`;
  const completedAt = new Date().toISOString();
  const run = {
    id: runId,
    threadId: tid,
    ordinal: 1,
    providerInstanceId: "antigravity-stunkcandy",
    status: "completed",
    userMessageId: "m1",
    completedAt,
  };
  const userMsg = {
    id: "m1",
    threadId: tid,
    runId,
    role: "user",
    createdBy: "user",
    creationSource: "mobile",
    text: "The preloaded prompts are still not showing on my iPhone or Pro Desktop!",
    createdAt: completedAt,
  };
  const assistantMsg = {
    id: "m2",
    threadId: tid,
    runId,
    role: "assistant",
    text: "The daemon was not writing completed Gemini runs into composer-opportunities, so iPhone subscriptions returned empty on 14 of 15 open threads while Pro Desktop refused missing_evidence.",
    createdAt: completedAt,
  };
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, NULL, ?)").run(
    tid,
    JSON.stringify({ id: tid, title: "Preloaded Prompts", createdBy: "user" }),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'completed', ?, ?)").run(
    tid,
    runId,
    completedAt,
    JSON.stringify(run),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', ?, ?)").run(
    tid,
    completedAt,
    JSON.stringify(userMsg),
  );
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'assistant', ?, ?)").run(
    tid,
    completedAt,
    JSON.stringify(assistantMsg),
  );
  let busy = true;
  let calls = 0;
  const generatedBrief = [
    "Verify that every newly completed Gemini, Claude, and Codex conversation automatically persists its validated preloaded prompt into composer-opportunities within six seconds so iPhone subscriptions and Pro Desktop both populate without restarting the server.",
    "Run a live end-to-end check across the newest open threads on Pro Desktop, iPhone, and Air confirming cache hits return in under 50 milliseconds and zero threads fall back to blank missing_evidence responses on the next cycle.",
  ].join("\n\n");
  const outcomes = [];
  const observer = observeLiveCompletions(
    root,
    async () => {
      calls += 1;
      return { text: generatedBrief, options: [] };
    },
    (outcome) => outcomes.push(outcome),
    (text, input) => developed(text, input),
    () => !busy,
  );
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(calls, 0, "observer must yield while busy");
    busy = false;
    const deadline = Date.now() + 5000;
    while (!outcomes.includes("prepared") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(calls, 1);
    assert.ok(outcomes.includes("prepared"), `expected prepared outcome, got ${JSON.stringify(outcomes)}`);
    const stored = await loadOpportunity(root, run);
    assert.equal(stored.current, generatedBrief);
    assert.ok(authoredFor(run, [userMsg, assistantMsg], [run], stored.current));
  } finally {
    observer.stop();
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneStaleCustomFrontend clears older managed build pins and leaves matching builds intact", async () => {
  const { pruneStaleCustomFrontend } = await import("./frontend.mjs");
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stale-pin-"));
  const userdata = NodePath.join(home, ".t3/userdata");
  const frontends = NodePath.join(home, ".local/share/t3-mods/frontends");
  const stale = NodePath.join(frontends, "upgrade-d27e-654601");
  NodeFS.mkdirSync(userdata, { recursive: true });
  NodeFS.mkdirSync(stale, { recursive: true });
  const settingsPath = NodePath.join(userdata, "desktop-settings.json");
  NodeFS.writeFileSync(
    settingsPath,
    JSON.stringify({ customFrontend: { directory: stale }, serverExposureMode: "network-accessible" }),
  );
  try {
    // Matching build stays pinned.
    assert.equal(pruneStaleCustomFrontend(home, "0.1.18-nightly.20261220.654601"), false);
    assert.equal(JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")).customFrontend.directory, stale);
    // Newer packaged build clears the stale pin while preserving other settings.
    assert.equal(pruneStaleCustomFrontend(home, "0.1.18-nightly.20261221.657402"), true);
    const updated = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
    assert.equal(updated.customFrontend, undefined);
    assert.equal(updated.serverExposureMode, "network-accessible");
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

test("unsafeAction word boundaries allow 'and published' / 'and deployable' while blocking real publish/deploy commands", async () => {
  const { validSuggestion } = await import("./scope.mjs");
  const good =
    "Use the external Research Loop to study primary sources and published case studies on local quantization, and turn the fine-tuned checkpoint into a repeatable and deployable pipeline across Pro and Air without hand-editing scripts.";
  assert.equal(validSuggestion(good, false), true);
  const bad =
    "Rebuild the export script and publish the release to everyone right now without asking.";
  assert.equal(validSuggestion(bad, false), false);
});

test("contextual bandit learns surface-aware style rewards and respects hard guardrails", async () => {
  const { computeEditRatio, fitContextualBandit, selectBanditStyle, evaluatePoliciesOffline } = await import("./evaluator.mjs");
  assert.equal(computeEditRatio("Fix the cache timeout now", "Fix the cache timeout now $prompt-upgrade"), 0);
  assert.ok(computeEditRatio("Fix the cache timeout now", "Unrelated dinner plan") > 0.8);

  const synthetic = [];
  for (let i = 0; i < 40; i++) {
    const at = `2026-12-20T10:${String(i).padStart(2, "0")}:00Z`;
    // On desktop web, developed_brief wins strongly; on mobile, concise_convergence wins strongly.
    synthetic.push({
      at, provider: "gemini", surface: "web", askSurface: "web", turnClass: "open_strategic",
      style: "developed_brief", editRatio: i % 5 === 0 ? 0.9 : 0, exact: i % 5 !== 0, accepted: i % 5 !== 0, reward: i % 5 === 0 ? 0 : 1,
    });
    synthetic.push({
      at, provider: "gemini", surface: "web", askSurface: "web", turnClass: "open_strategic",
      style: "concise_convergence", editRatio: i % 3 === 0 ? 0 : 0.9, exact: i % 3 === 0, accepted: i % 3 === 0, reward: i % 3 === 0 ? 1 : 0,
    });
    if (i < 16) {
      synthetic.push({
        at, provider: "codex", surface: "mobile", askSurface: "mobile", turnClass: "open_strategic",
        style: "concise_convergence", editRatio: i % 8 === 0 ? 0.9 : 0, exact: i % 8 !== 0, accepted: i % 8 !== 0, reward: i % 8 === 0 ? 0 : 1,
      });
      synthetic.push({
        at, provider: "codex", surface: "mobile", askSurface: "mobile", turnClass: "open_strategic",
        style: "developed_brief", editRatio: i % 3 === 0 ? 0 : 0.9, exact: i % 3 === 0, accepted: i % 3 === 0, reward: i % 3 === 0 ? 1 : 0,
      });
    }
  }
  const state = fitContextualBandit(synthetic);
  const webPick = selectBanditStyle({ goal: "Follow up on the export check", surface: "web", provider: "antigravity" }, state);
  const mobilePick = selectBanditStyle({ goal: "Follow up on the export check", surface: "mobile", provider: "codex-freed" }, state);
  assert.equal(webPick.style, "developed_brief");
  assert.equal(mobilePick.style, "concise_convergence");

  // Hard guardrail: needsDevelopedBrief always overrides to developed_brief.
  const guardPick = selectBanditStyle({ goal: "Redesign the repeatable process across the estate", surface: "mobile", provider: "codex-freed" }, state);
  assert.equal(guardPick.style, "developed_brief");
  assert.equal(guardPick.source, "guard");

  const cmp = evaluatePoliciesOffline(synthetic);
  assert.ok(cmp.banditPolicy.matchedAcceptRate >= cmp.staticPolicy.matchedAcceptRate);
});

test("createSharedBriefJob decouples joined callers from an early caller disconnect and aborts only when all callers leave", async () => {
  const { createSharedBriefJob } = await import("./local-offer.mjs");
  let jobSignalAborted = false;
  let release;
  const started = new Promise((r) => { release = r; });

  const job = createSharedBriefJob("thread-x:run-1:1", (jobSignal) => {
    jobSignal.addEventListener("abort", () => { jobSignalAborted = true; });
    return new Promise((resolve) => {
      started.then(() => resolve({ text: "Full developed brief delivered safely.", options: [] }));
    });
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = job.attach(c1.signal);
  const p2 = job.attach(c2.signal);
  assert.equal(job.waiterCount, 2);

  // Caller 1 disconnects early: Caller 1 receives empty, but the shared generator stays alive for Caller 2.
  c1.abort();
  const r1 = await p1;
  assert.equal(r1.text, "");
  assert.equal(jobSignalAborted, false);
  assert.equal(job.waiterCount, 1);

  release();
  const r2 = await p2;
  assert.equal(r2.text, "Full developed brief delivered safely.");
  assert.equal(jobSignalAborted, false);

  // When every caller disconnects, the shared generator aborts cleanly.
  let allAborted = false;
  const job2 = createSharedBriefJob("thread-x:run-2:2", (jobSignal) => new Promise((resolve) => {
    jobSignal.addEventListener("abort", () => {
      allAborted = true;
      resolve({ text: "", options: [] });
    });
  }));
  const c3 = new AbortController();
  const p3 = job2.attach(c3.signal);
  c3.abort();
  await p3;
  assert.equal(allAborted, true);
  assert.equal(job2.aborted, true);
});

test("isSlashHousekeepingCommand excludes /compact and /clear from false ignored-prompt outcomes", async () => {
  const { isSlashHousekeepingCommand } = await import("./evaluator.mjs");
  assert.equal(isSlashHousekeepingCommand("/compact"), true);
  assert.equal(isSlashHousekeepingCommand("/compact $prompt-upgrade"), true);
  assert.equal(isSlashHousekeepingCommand("/clear"), true);
  assert.equal(isSlashHousekeepingCommand("/model claude-opus"), true);
  assert.equal(isSlashHousekeepingCommand("Close the acceptance gap on Claude threads"), false);
});

test("reflective rubric enforces Pareto non-regression and Bradley-Terry prefers clean imperative briefs over question openers and manual handoffs", async () => {
  const {
    extractContextFeatures,
    extractCandidateFeatures,
    fitReflectiveRubric,
    fitBradleyTerryReranker,
    buildRubricGuidance,
    scoreCandidateBradleyTerry,
    evaluateOptimizersOffline,
  } = await import("./optimizer.mjs");

  const goodBrief =
    "Close the remaining timeout gap across the 14 staging workers by wiring the shared job controller and verifying warm failover under 6s.\n\n" +
    "Compare reference-counted job pooling against per-request isolation; the pooling route wins unless concurrent sessions leak state.\n\n" +
    "Run a targeted Research Loop across primary implementations of singleflight deduplication and state what evidence would overturn pooling.\n\n" +
    "Benchmark both on the same 30 production threads, hill-climb any failure, verify on an unseen second cycle, and make the pool reusable across Pro and Air.";
  const questionBrief =
    "How would we know whether the 14 staging workers are still timing out after the latest patch?\n\n" +
    "What would let us compare pooling versus isolation without changing our existing worker scripts?\n\n" +
    "Should we run an external Research Loop across primary implementations before deciding?\n\n" +
    "Could we check the next 30 threads to see if anything else slows down?";
  const manualBrief =
    "I will click through Settings and finish the Air sign-in myself, and once I confirm that works you can verify the remaining 14 workers.\n\n" +
    "Compare pooling against isolation and check the logs afterward.\n\n" +
    "Run a Research Loop on primary sources.\n\n" +
    "Verify across Pro and Air.";

  const records = [];
  for (let i = 0; i < 60; i++) {
    const prov = i % 3 === 0 ? "claude" : i % 3 === 1 ? "codex" : "gemini";
    const ctx = extractContextFeatures({ provider: prov, surface: "web", goal: "Fix staging timeouts", result: "Fixed 12 workers; 2 still pending." });
    const at = `2026-12-20T10:${String(i).padStart(2, "0")}:00Z`;
    records.push({
      at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(goodBrief, ctx),
      editRatio: 0, exact: true, accepted: true, reward: 1, failureTrace: null,
    });
    records.push({
      at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(i % 2 === 0 ? questionBrief : manualBrief, ctx),
      editRatio: 0.95, exact: false, accepted: false, reward: 0, failureTrace: i % 2 === 0 ? "question_opener_on_action" : "manual_human_handoff",
    });
  }

  const rubric = fitReflectiveRubric(records);
  assert.ok(rubric.admittedRules.some((r) => r.id === "no_question_opener"));
  assert.ok(rubric.admittedRules.some((r) => r.id === "no_manual_handoff"));
  const guidance = buildRubricGuidance({ provider: "claudeAgent", goal: "Fix staging timeouts", result: "2 still pending." }, rubric);
  assert.ok(guidance.includes("NEVER open with a reflective question"));
  assert.ok(guidance.includes("manual device steps"));

  const bt = fitBradleyTerryReranker(records);
  const claudeCtx = extractContextFeatures({ provider: "claudeAgent", goal: "Fix staging timeouts", result: "2 still pending." });
  const sGood = scoreCandidateBradleyTerry(claudeCtx, extractCandidateFeatures(goodBrief, claudeCtx), bt);
  const sQ = scoreCandidateBradleyTerry(claudeCtx, extractCandidateFeatures(questionBrief, claudeCtx), bt);
  const sMan = scoreCandidateBradleyTerry(claudeCtx, extractCandidateFeatures(manualBrief, claudeCtx), bt);
  assert.ok(sGood > sQ, `expected good (${sGood}) > question (${sQ})`);
  assert.ok(sGood > sMan, `expected good (${sGood}) > manual (${sMan})`);

  const offline = evaluateOptimizersOffline(records);
  assert.ok(offline.approachA.slices.claude.auc >= 0.9);
  assert.ok(offline.approachB.slices.claude.auc >= 0.9);
});

test("readGoEdit rejects leaked DSML and tool_call XML markup so failover triggers cleanly", async () => {
  const { readGoEdit } = await import("./generate.mjs");
  const mkOut = (txt) => [
    JSON.stringify({ type: "step_start", sessionID: "s1" }),
    JSON.stringify({ type: "text", sessionID: "s1", part: { text: txt } }),
    JSON.stringify({ type: "step_finish", sessionID: "s1", part: { reason: "stop" } }),
  ].join("\n");
  assert.equal(readGoEdit(mkOut("<｜DSML｜ calls><｜DSML｜ invoke name=\"bash\">")), null);
  assert.equal(readGoEdit(mkOut("<tool_call>{\"name\":\"read\"}</tool_call>")), null);
  assert.equal(readGoEdit(mkOut("Close the remaining rollout gap cleanly.")), "Close the remaining rollout gap cleanly.");
});

test("developed() accepts grounded advisory questions without demanding 4-paragraph execution loops", async () => {
  const advisoryCtx = { goal: "Should we change the prompt rubric or keep static gates? Advice only.", advisory: true, turnKind: "question_advice" };
  const advisoryQ =
    "Which of the two prompt-scoring options gives us cleaner Claude acceptance without regressing Codex or Gemini on our recent threads?\n\n" +
    "Compare the maintenance cost and overfitting risk of reflective failure-trace rules against Bradley-Terry reranking, and recommend which one we should trial first.";
  assert.equal(developed(advisoryQ, advisoryCtx), true);
  assert.equal(developed("Fix it now.", advisoryCtx), false);
});

test("offer metadata attribution records privacy-safe angle/model/rubric fields and Tab+Upgrade containment is recognized as accepted", async () => {
  const { computeEditRatio, offerKeyDigest, recordOfferMeta, loadOfferMetaMap, summarizeAttribution } = await import("./evaluator.mjs");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-meta-attr-"));
  const metaPath = NodePath.join(root, "offer-meta.json");
  try {
    // Tab + Upgrade expansion: user keeps >=72% of offered tokens and expands the prompt
    const offered = "What would it take for me to trust that I can ignore T3 entirely until something actually needs me? You reopened 32 threads that still needed my attention and left the carryover queue unverified.";
    const expanded = "What would it take for me to trust that I can ignore T3 entirely until something actually needs me? You said you reopened 32 threads that still needed my attention and left the carryover queue unverified. Build the full reconciliation audit across Pro and Air, compare deterministic replay against shadow gating, and prove zero false reopens on an unseen second cycle.";
    assert.ok(computeEditRatio(offered, expanded) <= 0.3, "expected Tab+Upgrade expansion to score as accepted");

    const d1 = offerKeyDigest("thread-1", "run-1", "claudeAgent");
    const d2 = offerKeyDigest("thread-2", "run-2", "codex-freed");
    assert.equal(recordOfferMeta(d1, {
      selectedAngle: "direct_execution",
      candidateCount: 2,
      activeRubricIds: ["no_question_opener", "mut_opencode_no_question_opener"],
      modelRoute: "opencode:opencode-go/deepseek-v4.1-flash-fast",
      btScore: 0.91,
      rubricScore: 1.0,
      provider: "claudeAgent",
    }, metaPath), true);
    assert.equal(recordOfferMeta(d2, {
      selectedAngle: "strategic_research",
      candidateCount: 2,
      activeRubricIds: ["research_loop_imperative"],
      modelRoute: "opencode:opencode-go/hy4-flash",
      btScore: 0.88,
      rubricScore: 1.0,
      provider: "codex-freed",
    }, metaPath), true);

    const rawFile = NodeFS.readFileSync(metaPath, "utf8");
    assert.ok(!rawFile.includes("thread-1"), "raw thread ID must never be written to offer-meta.json");
    const loaded = loadOfferMetaMap(metaPath);
    assert.equal(loaded.get(d1).modelRoute, "deepseek-v4.1-flash-fast");
    assert.equal(loaded.get(d2).modelRoute, "hy4-flash");

    const attr = summarizeAttribution([
      { provider: "claude", accepted: true, exact: true, editRatio: 0, reward: 1, meta: loaded.get(d1) },
      { provider: "codex", accepted: false, exact: false, editRatio: 0.9, reward: 0, meta: loaded.get(d2) },
    ]);
    assert.equal(attr.attributedCount, 2);
    assert.equal(attr.byAngle.direct_execution.acceptRate, 1);
    assert.equal(attr.byModel["deepseek-v4.1-flash-fast"].acceptRate, 1);
    assert.equal(attr.byModel["hy4-flash"].acceptRate, 0);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("compiler mSPRT rollback guard, GEPA dynamic mutation, and federated peer stats merge work cleanly without raw text", async () => {
  const {
    computeMsprt,
    estimateDaysToPower,
    sampleThompsonArm,
    exportLocalStats,
    loadMergedPeerRecords,
    runOfflineGepaPareto,
  } = await import("./compiler.mjs");
  const { extractContextFeatures, extractCandidateFeatures } = await import("./optimizer.mjs");

  // Always-valid mSPRT: tiny sample continues, strong regression rolls back, strong lift promotes
  assert.equal(computeMsprt(3, 2, 3, 2).decision, "continue");
  assert.equal(computeMsprt(80, 68, 80, 32).decision, "rollback");
  assert.ok(computeMsprt(80, 68, 80, 32).pAlwaysValid < 0.01);
  assert.equal(computeMsprt(80, 36, 80, 68).decision, "promote");

  // Days-to-power reflects small-slice OpenCode drag vs high-volume Gemini
  const openDays = estimateDaysToPower(0.3, 0.1, 6.0);
  const gemDays = estimateDaysToPower(0.65, 0.1, 97.0);
  assert.ok(openDays.daysAtTraffic > gemDays.daysAtTraffic * 10);

  // Thompson sampler strongly prefers the higher-posterior arm
  let wins = 0;
  for (let i = 0; i < 40; i++) {
    const pick = sampleThompsonArm([{ id: "good", alpha: 30, beta: 3 }, { id: "bad", alpha: 3, beta: 30 }]);
    if (pick.arm.id === "good") wins += 1;
  }
  assert.ok(wins >= 38);

  // Dynamic GEPA mutation promotes OpenCode anti-question directive without regressing Codex/Gemini
  const synth = [];
  const goodText = "Fix the quota admission bug across the 3 active seats and verify clean recovery.\n\nCompare direct admission caching against lock-free polling; caching wins unless stale seats linger.\n\nRun an external Research Loop across primary implementations of token-bucket admission.\n\nBenchmark both on 20 unseen runs, hill-climb failures, and roll out across Pro and Air.";
  const metaQText = "What would a medical device engineer need to establish before trusting this pen for 4 doses?";
  for (let i = 0; i < 48; i++) {
    const prov = i % 4 === 0 ? "opencode" : i % 4 === 1 ? "claude" : i % 4 === 2 ? "codex" : "gemini";
    const ctx = extractContextFeatures({ provider: prov, surface: "web", goal: "Fix quota bug", result: "3 seats still pending." });
    const at = `2026-12-20T12:${String(i).padStart(2, "0")}:00Z`;
    synth.push({
      host: "pro", at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(goodText, ctx), editRatio: 0, exact: true, accepted: true, reward: 1, failureTrace: null,
    });
    synth.push({
      host: "pro", at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(metaQText, ctx), editRatio: 0.95, exact: false, accepted: false, reward: 0, failureTrace: "rhetorical_meta_question",
    });
  }
  const gepa = runOfflineGepaPareto(synth);
  assert.ok(gepa.promotedDirectives.some((d) => d.id === "mut_no_rhetorical_meta_question"));

  // Federated peer stats export & merge never persists raw prompt text
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peer-sync-"));
  try {
    const localPath = NodePath.join(tmpDir, "local-stats.json");
    const peersDir = NodePath.join(tmpDir, "peers");
    NodeFS.mkdirSync(peersDir, { recursive: true });
    exportLocalStats(synth.slice(0, 10), { selfId: "air", localStatsPath: localPath });
    const proPayload = exportLocalStats(synth.slice(10, 30), { selfId: "pro", localStatsPath: NodePath.join(peersDir, "pro.json") });
    assert.equal(proPayload.count, 20);
    const raw = NodeFS.readFileSync(localPath, "utf8");
    assert.ok(!raw.includes("medical device"), "exported peer stats must never contain raw prompt text");
    const merged = loadMergedPeerRecords(synth.slice(0, 10), { selfId: "air", peersDir });
    assert.equal(merged.records.length, 30);
    assert.equal(merged.peerCounts.air, 10);
    assert.equal(merged.peerCounts.pro, 20);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("canonical server-side policyDigest is identical across Pro and Air, hierarchical partial pooling shrinks sparse slices, and side-by-side comparison tracks false successes and missed improvements", async () => {
  const {
    canonicalJson,
    computePolicyDigest,
    comparePromotionLoopsSideBySide,
  } = await import("./compiler.mjs");
  const { summarizeAttribution } = await import("./evaluator.mjs");
  const { extractContextFeatures, extractCandidateFeatures } = await import("./optimizer.mjs");

  // Deterministic canonical SHA-256 across key orderings (Pro vs Air convergence guarantee)
  const dA = computePolicyDigest({ b: 2, a: { y: 1, x: [3, 4] } });
  const dB = computePolicyDigest({ a: { x: [3, 4], y: 1 }, b: 2 });
  assert.equal(dA, dB);
  assert.equal(dA.length, 64);
  assert.equal(canonicalJson({ z: 1, a: 2 }), '{"a":2,"z":1}');

  // Hierarchical empirical-Bayes partial pooling shrinks sparse 1-sample Claude slice toward parent global arm
  const attr = summarizeAttribution([
    ...Array.from({ length: 12 }, () => ({
      provider: "gemini", accepted: true, exact: true, editRatio: 0, reward: 1,
      meta: { angle: "direct_execution", modelRoute: "deepseek-v4.1-flash-fast", activeRubricIds: [] },
    })),
    {
      provider: "claude", accepted: false, exact: false, editRatio: 0.9, reward: 0,
      meta: { angle: "direct_execution", modelRoute: "deepseek-v4.1-flash-fast", activeRubricIds: [] },
    },
  ], { priorStrength: 6 });
  const claudeDirect = attr.byProviderAngle["claude|direct_execution"];
  assert.equal(claudeDirect.acceptRate, 0);
  assert.ok(claudeDirect.shrunkAcceptRate > 0.5, `expected empirical-Bayes shrinkage > 0.5, got ${claudeDirect.shrunkAcceptRate}`);

  // Side-by-side false successes (Type I) & missed improvements (Type II) comparison
  const goodText = "Close the remaining timeout gap across the 14 workers and verify under 6s.\n\nCompare shared pooling against isolated retries; pooling wins unless state leaks.\n\nRun an external Research Loop across primary implementations of singleflight.\n\nBenchmark on 20 unseen runs, hill-climb failures, and roll out across Pro and Air.";
  const badText = "What would a reliability engineer need to establish before trusting these 14 workers?";
  const synth = [];
  for (let i = 0; i < 64; i++) {
    const prov = i % 8 === 0 ? "opencode" : i % 4 === 0 ? "claude" : i % 2 === 0 ? "codex" : "gemini";
    const ctx = extractContextFeatures({ provider: prov, surface: "web", goal: "Fix worker timeouts", result: "2 workers pending." });
    const at = new Date(Date.parse("2026-12-19T00:00:00Z") + i * 3600_000).toISOString();
    synth.push({
      host: "pro", at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(i % 3 === 0 ? badText : goodText, ctx),
      editRatio: i % 3 === 0 ? 0.95 : 0, exact: i % 3 !== 0, accepted: i % 3 !== 0, reward: i % 3 === 0 ? 0 : 1,
      failureTrace: i % 3 === 0 ? "rhetorical_meta_question" : null,
    });
  }
  const cmp = comparePromotionLoopsSideBySide(synth, { stationaryNullTrials: 10, shiftTrials: 6 });
  assert.equal(cmp.winner, "loop3_two_stage_gepa_plus_msprt");
  assert.equal(cmp.loops.loop1_offline_gepa_pareto.falseSuccessesUnderShift, 6);
  assert.ok(
    cmp.loops.loop3_two_stage_gepa_plus_msprt.falseSuccessesUnderShift <
      cmp.loops.loop1_offline_gepa_pareto.falseSuccessesUnderShift,
    "Stage 2 mSPRT rollback guard must slash distribution-shift false successes vs offline-only Loop 1",
  );
  assert.ok(
    cmp.loops.loop3_two_stage_gepa_plus_msprt.missedImprovements14d <=
      cmp.loops.loop2_online_msprt_thompson.missedImprovements14d,
    "Two-stage loop must not miss more true lifts than online-only mSPRT",
  );
});
