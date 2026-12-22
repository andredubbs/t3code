import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";

import {
  enableWarmOpenCode,
  isConvergenceContext,
  openUpgrade,
  stopWarmOpenCode,
} from "./generate.mjs";
import { qualifiesLocalOffer } from "./local-offer.mjs";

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

test("a run without a saved offer stays empty, a saved one is returned as written, and pending decisions refuse", async () => {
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
    // Nothing is stitched together when no one has written an offer.
    const none = { text: "", options: [] };
    assert.equal(await cache.resolveStoredOffer("thread-repair", repairRk), null);
    assert.equal((await cache.brief({ threadId: "thread-repair", runKey: repairRk }, async () => none, qualifiesLocalOffer)).text, "");

    // The working agent's own offer: one plain paragraph, no research vocabulary.
    const offer = "Get the Air host reading the same preview cache as the Pro, then open the same thread on both and show me the upgrade button answering in a few seconds on each.";
    const { persistOpportunity } = await import("../../server/src/orchestration-v2/PhoneSuggestions.ts");
    await persistOpportunity(root, { id: "run:thread-repair:1", threadId: "thread-repair" }, offer);
    let calls = 0;
    const kept = await cache.brief({ threadId: "thread-repair", runKey: repairRk }, async () => { calls += 1; return none; }, qualifiesLocalOffer);
    assert.equal(kept.text, offer);
    assert.equal(kept.agentWritten, true);
    assert.equal(calls, 0, "a saved offer must not be rewritten by the generator");

    // The button names the run by id. The composer uses the full key.
    assert.equal(cache.identify("thread-repair", "run:thread-repair:1").runKey, repairRk);
    assert.equal(cache.identify("thread-repair", repairRk).runKey, repairRk);
    assert.equal(cache.identify("thread-repair", "run:thread-repair:0"), null);
    assert.deepEqual(await cache.resolveStoredOffer("thread-repair", repairRk), { kind: "stored", text: offer, agentWritten: true });
    assert.deepEqual(await cache.resolveStoredOffer("thread-pending", pendingRk), { kind: "refuse", reason: "pending_decision" });
  } finally {
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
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
    "Persist every newly completed Gemini, Claude, and Codex conversation's validated preloaded prompt into composer-opportunities within six seconds so iPhone subscriptions and Pro Desktop both populate without restarting the server.",
    "Make open threads on Pro Desktop, iPhone, and Air read those saved prompts in under 50 milliseconds with zero blank missing_evidence responses on the next cycle.",
  ].join("\n\n");
  const outcomes = [];
  const observer = observeLiveCompletions(
    root,
    async () => {
      calls += 1;
      return { text: generatedBrief, options: [] };
    },
    (outcome) => outcomes.push(outcome),
    qualifiesLocalOffer,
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
      style: "developed_brief", editRatio: i % 5 === 0 ? 0.9 : 0, exact: i % 5 !== 0, won: i % 5 !== 0, reward: i % 5 === 0 ? 0 : 1,
    });
    synthetic.push({
      at, provider: "gemini", surface: "web", askSurface: "web", turnClass: "open_strategic",
      style: "concise_convergence", editRatio: i % 3 === 0 ? 0 : 0.9, exact: i % 3 === 0, won: i % 3 === 0, reward: i % 3 === 0 ? 1 : 0,
    });
    if (i < 16) {
      synthetic.push({
        at, provider: "codex", surface: "mobile", askSurface: "mobile", turnClass: "open_strategic",
        style: "concise_convergence", editRatio: i % 8 === 0 ? 0.9 : 0, exact: i % 8 !== 0, won: i % 8 !== 0, reward: i % 8 === 0 ? 0 : 1,
      });
      synthetic.push({
        at, provider: "codex", surface: "mobile", askSurface: "mobile", turnClass: "open_strategic",
        style: "developed_brief", editRatio: i % 3 === 0 ? 0 : 0.9, exact: i % 3 === 0, won: i % 3 === 0, reward: i % 3 === 0 ? 1 : 0,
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
  assert.ok(cmp.banditPolicy.matchedWinRate >= cmp.staticPolicy.matchedWinRate);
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
      editRatio: 0, exact: true, won: true, reward: 1, failureTrace: null,
    });
    records.push({
      at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(i % 2 === 0 ? questionBrief : manualBrief, ctx),
      editRatio: 0.95, exact: false, won: false, reward: 0, failureTrace: i % 2 === 0 ? "question_opener_on_action" : "manual_human_handoff",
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

test("offer metadata attribution records privacy-safe angle/model/rubric fields and Tab+Upgrade containment is recognized as won", async () => {
  const { computeEditRatio, offerKeyDigest, recordOfferMeta, loadOfferMetaMap, summarizeAttribution } = await import("./evaluator.mjs");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-meta-attr-"));
  const metaPath = NodePath.join(root, "offer-meta.json");
  try {
    // Tab + Upgrade expansion: user keeps >=72% of offered tokens and expands the prompt
    const offered = "What would it take for me to trust that I can ignore T3 entirely until something actually needs me? You reopened 32 threads that still needed my attention and left the carryover queue unverified.";
    const expanded = "What would it take for me to trust that I can ignore T3 entirely until something actually needs me? You said you reopened 32 threads that still needed my attention and left the carryover queue unverified. Build the full reconciliation audit across Pro and Air, compare deterministic replay against shadow gating, and prove zero false reopens on an unseen second cycle.";
    assert.ok(computeEditRatio(offered, expanded) <= 0.3, "expected Tab+Upgrade expansion to score as won");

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
      { provider: "claude", won: true, exact: true, editRatio: 0, reward: 1, meta: loaded.get(d1) },
      { provider: "codex", won: false, exact: false, editRatio: 0.9, reward: 0, meta: loaded.get(d2) },
    ]);
    assert.equal(attr.attributedCount, 2);
    assert.equal(attr.byAngle.direct_execution.winRate, 1);
    assert.equal(attr.byModel["deepseek-v4.1-flash-fast"].winRate, 1);
    assert.equal(attr.byModel["hy4-flash"].winRate, 0);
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
      ctx, cand: extractCandidateFeatures(goodText, ctx), editRatio: 0, exact: true, won: true, reward: 1, failureTrace: null,
    });
    synth.push({
      host: "pro", at, provider: prov, surface: "web", askSurface: "web", turnClass: "open_strategic",
      ctx, cand: extractCandidateFeatures(metaQText, ctx), editRatio: 0.95, exact: false, won: false, reward: 0, failureTrace: "rhetorical_meta_question",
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

    // Numbers learned from clicks by a Mac on the old score are never mixed in.
    const { scoreVersion, ...oldScore } = proPayload;
    assert.ok(scoreVersion);
    NodeFS.writeFileSync(NodePath.join(peersDir, "pro.json"), JSON.stringify(oldScore));
    assert.equal(loadMergedPeerRecords(synth.slice(0, 10), { selfId: "air", peersDir }).records.length, 10);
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
      provider: "gemini", won: true, exact: true, editRatio: 0, reward: 1,
      meta: { angle: "direct_execution", modelRoute: "deepseek-v4.1-flash-fast", activeRubricIds: [] },
    })),
    {
      provider: "claude", won: false, exact: false, editRatio: 0.9, reward: 0,
      meta: { angle: "direct_execution", modelRoute: "deepseek-v4.1-flash-fast", activeRubricIds: [] },
    },
  ], { priorStrength: 6 });
  const claudeDirect = attr.byProviderAngle["claude|direct_execution"];
  assert.equal(claudeDirect.winRate, 0);
  assert.ok(claudeDirect.shrunkWinRate > 0.5, `expected empirical-Bayes shrinkage > 0.5, got ${claudeDirect.shrunkWinRate}`);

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
      editRatio: i % 3 === 0 ? 0.95 : 0, exact: i % 3 !== 0, won: i % 3 !== 0, reward: i % 3 === 0 ? 0 : 1,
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

test("assistant offline-only prose never trips restricted, peer wakeups resolve to prior human goal, failed runs fall back to prior completed run, and advisory 'With ...?' passes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { openOpportunityCache } = await import("./preload-entry.mjs");
  const { persistOpportunity } = await import("../../server/src/orchestration-v2/PhoneSuggestions.ts");
  const { turnContext } = await import("../../../packages/shared/src/strategicBrief.ts");
  const { validSuggestionReason } = await import("./scope.mjs");

  // 1. advisoryOpener accepts natural "With ...?" advisory questions
  const advisoryText =
    "With 97 published and 34 draft subfolders but only 95 published manifests, how much weight should we put on folder counts versus manifest parsing when auditing skill availability?";
  assert.equal(validSuggestionReason(advisoryText, true, { turnKind: "question_advice" }), null);

  // 2. turnContext resolves peer/revive/PR wakeups (createdBy=agent, creationSource=mcp/server) back to prior human request
  const humanAsk = {
    id: "m1", threadId: "t-wakeup", runId: "r1", role: "user", createdBy: "user", creationSource: "web",
    text: "Fix our release checks so every settled project gets verified automatically.",
  };
  const agentWakeup = {
    id: "m2", threadId: "t-wakeup", runId: "r2", role: "user", createdBy: "agent", creationSource: "mcp",
    text: "From the revive thread (agent): Andrew asked to revive settled systems work.",
  };
  const finalAns = {
    id: "m3", threadId: "t-wakeup", runId: "r2", role: "assistant", createdBy: "agent", creationSource: "provider",
    text: "Verified 4 of 5 release checks; the Air launch verifier is still pending.", streaming: false,
  };
  const r1 = { id: "r1", threadId: "t-wakeup", ordinal: 1, userMessageId: "m1" };
  const r2 = { id: "r2", threadId: "t-wakeup", ordinal: 2, userMessageId: "m2" };
  const resolvedCtx = turnContext(r2, [humanAsk, agentWakeup, finalAns], [r1, r2]);
  assert.ok(resolvedCtx, "expected peer/revive wakeup on human thread to resolve to prior human ask");
  assert.match(resolvedCtx.request, /release checks/);
  // Pure agent thread without any prior human message still returns null
  assert.equal(turnContext(r2, [agentWakeup, finalAns], [r2]), null);

  // 3. resolveEmptyUpgrade: assistant prose mentioning "offline-only" does NOT trip restricted,
  //    AND a failed latest run falls back cleanly to the prior completed run's stored offer!
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-blank-fixes-"));
  const db = new DatabaseSync(NodePath.join(root, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
  `);
  NodeFS.writeFileSync(
    NodePath.join(root, "settings.json"),
    JSON.stringify({ promptSuggestionsEnabled: true, textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" } }),
  );
  try {
    const tid = "thread-offline-prose-and-failed";
    const run1 = { id: "run-1", threadId: tid, ordinal: 1, providerInstanceId: "claudeAgent", status: "completed", userMessageId: "u1", completedAt: "2026-12-22T00:00:00Z" };
    const run2 = { id: "run-2", threadId: tid, ordinal: 2, providerInstanceId: "codex-gmail", status: "failed", userMessageId: "u2", completedAt: "2026-12-22T00:05:00Z" };
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, ?)").run(
      tid, "Policy Digest Rollout", JSON.stringify({ id: tid, title: "Policy Digest Rollout", createdBy: "user" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'completed', ?, ?)").run(tid, "run-1", run1.completedAt, JSON.stringify(run1));
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 2, 'failed', ?, ?)").run(tid, "run-2", run2.completedAt, JSON.stringify(run2));
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', '2026-12-22T00:00:00Z', ?)").run(
      tid, JSON.stringify({ id: "u1", threadId: tid, runId: "run-1", role: "user", createdBy: "user", creationSource: "web", text: "Fix the broken policy digest rollout so preloaded prompts stay live across Pro and Air.", createdAt: "2026-12-22T00:00:00Z" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'assistant', '2026-12-22T00:01:00Z', ?)").run(
      tid, JSON.stringify({ id: "a1", threadId: tid, runId: "run-1", role: "assistant", createdBy: "agent", text: "Rolled out digest 002fe70b4e89 across Pro and Air. Loop 3 caught 9/10 shifts vs 0/10 for offline-only Loop 1, while one open thread still waits for background backfill.", createdAt: "2026-12-22T00:01:00Z" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', '2026-12-22T00:05:00Z', ?)").run(
      tid, JSON.stringify({ id: "u2", threadId: tid, runId: "run-2", role: "user", createdBy: "user", creationSource: "web", text: "Verify the remaining open thread too.", createdAt: "2026-12-22T00:05:00Z" }),
    );
    const savedBrief =
      "Eliminate the remaining background backfill delay on open threads by expanding observer coverage and verifying policy digest 002fe70b4e89 across Pro and Air.\n\n" +
      "Verify live on the next cycle that every completed thread surfaces its stored preloaded prompt in under 50ms with zero blank composers.";
    await persistOpportunity(root, run1, savedBrief);

    const cache = openOpportunityCache(root);
    try {
      const rk2 = `${tid}:run-2:2`;
      assert.equal(cache.isCurrentRun({ threadId: tid, runKey: rk2, byRun: true }), true);
      const res = await cache.resolveStoredOffer(tid, rk2);
      assert.equal(res?.kind, "stored", `expected stored fallback from prior completed run, got ${JSON.stringify(res)}`);
      assert.equal(res?.text, savedBrief);
    } finally {
      cache.close();
    }
  } finally {
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("Broder 3-word shingling unblocks genuinely fresh domain-sharing follow-ups while blocking verbatim restatements", async () => {
  const { evaluateSuggestionQuality } = await import("../../../packages/shared/src/suggestionQualityGate.ts");
  const { repeatsSuggestion, validSuggestionReason } = await import("./scope.mjs");

  const priorSent =
    "Make the storage-space total traceable mention by mention, starting with the four material changes already measured: the macOS 15.7.5 installer, the iOS 26.4.1 simulator runtime, Xcode's DerivedData, and the shared asset cache. Compare direct citation parsing against structured JSON provenance; falsify the parser if any reported gigabyte fails to reconcile against live APFS container output while keeping the policy file untouched.";
  const replyText =
    "Left the policy file untouched and added a single Reopen-only-affected-choices line on the Notion write-up page without changing any storage quotas or live cleanup scripts.";

  // 1. Verbatim / clause-level restatement MUST still be blocked!
  const restatement =
    "Make the storage-space total traceable mention by mention, starting with the four material changes already measured: the macOS 15.7.5 installer, the iOS 26.4.1 simulator runtime, Xcode's DerivedData, and the shared asset cache.\n\n" +
    "Compare direct citation parsing against structured JSON provenance; falsify the parser if any reported gigabyte fails to reconcile against live APFS output while keeping the policy file untouched.";
  assert.equal(repeatsSuggestion(restatement, [priorSent]), true);
  assert.equal(
    evaluateSuggestionQuality(restatement, {
      goal: priorSent,
      reply: replyText,
      priorSuggestions: [priorSent],
      sentUserMessages: [priorSent],
    }).ok,
    false,
  );
  assert.equal(
    validSuggestionReason(restatement, false, { priorSuggestions: [priorSent], sentUserMessages: [priorSent] }),
    "repeated_across_turns",
  );

  // 2. Genuinely fresh angle sharing the same domain nouns (storage, Notion, policy file, simulator runtime) MUST pass!
  const freshMechanism =
    "Build a read-only audit script that reads the Notion write-up page and cross-checks every reported disk-savings number against live APFS container snapshots and Xcode simulator logs without editing the locked policy file.\n\n" +
    "Compare structured page-block parsing against raw markdown diffing using an external Research Loop on deterministic audit trails, specifying what mismatch would overturn structured parsing, and verify on a fresh unseen weekly cleanup report.";
  assert.equal(repeatsSuggestion(freshMechanism, [priorSent]), false);
  assert.equal(
    evaluateSuggestionQuality(freshMechanism, {
      goal: priorSent,
      reply: replyText,
      priorSuggestions: [priorSent],
      sentUserMessages: [priorSent],
    }).ok,
    true,
  );
  assert.equal(
    validSuggestionReason(freshMechanism, false, { priorSuggestions: [priorSent], sentUserMessages: [priorSent] }),
    null,
  );
});

test("Newman Bradley-Terry tournament beats marginal metadata synthesis on correlated decoys, computes Doubly-Robust OPE, and preserves DP accounting", async () => {
  const {
    solveNewmanBradleyTerry,
    runMetadataRuleSynthesis,
    runBradleyTerryTournament,
    evaluateDoublyRobustOPE,
    computeDpAccounting,
    compareRulePromotionMechanisms,
  } = await import("./compiler.mjs");
  const { extractContextFeatures, extractCandidateFeatures } = await import("./optimizer.mjs");

  // 1. Newman BT solver converges cleanly and orders true stronger competitor above weaker with positive LCB
  const W = [
    new Float64Array([0, 4, 20]),
    new Float64Array([24, 0, 18]),
    new Float64Array([5, 3, 0]),
  ];
  const solved = solveNewmanBradleyTerry(["__base__", "strong", "weak"], W, { gamma: 2.0 });
  assert.ok(solved.iterations <= 80);
  const strong = solved.rankings.find((r) => r.id === "strong");
  const weak = solved.rankings.find((r) => r.id === "weak");
  assert.ok(strong.theta > weak.theta);
  assert.ok(strong.lcb > 0);
  assert.ok(weak.theta < 0);

  // 2. Synthetic cross-provider corpus with side-by-side offerMeta comparing Mechanism A vs Mechanism B
  const goodText =
    "Close the remaining timeout gap across the 14 workers by wiring the shared job controller and verifying under 6s.\n\n" +
    "Compare shared pooling against isolated retries; pooling wins unless state leaks across turns.\n\n" +
    "Run an external Research Loop across primary implementations of singleflight deduplication.\n\n" +
    "Benchmark on 20 unseen runs, hill-climb failures, verify on a fresh thread, and roll out across Pro and Air.";
  const badText = "What would a reliability engineer need to establish before trusting these 14 workers?";
  const synth = [];
  for (let i = 0; i < 80; i++) {
    const prov = i % 8 === 0 ? "opencode" : i % 4 === 0 ? "claude" : i % 2 === 0 ? "codex" : "gemini";
    const ctx = extractContextFeatures({ provider: prov, surface: "web", goal: "Fix worker timeouts", result: "2 workers pending." });
    const at = new Date(Date.parse("2026-12-19T00:00:00Z") + i * 3600_000).toISOString();
    const isGood = i % 3 !== 0;
    synth.push({
      host: i % 10 === 0 ? "air" : "pro",
      at,
      provider: prov,
      surface: "web",
      askSurface: "web",
      turnClass: "open_strategic",
      ctx,
      cand: extractCandidateFeatures(isGood ? goodText : badText, ctx),
      meta: {
        angle: isGood ? "direct_execution" : "strategic_research",
        modelRoute: isGood ? "deepseek-v4.1-flash-fast" : "hy4-flash",
        candidateCount: 2,
        policyDigest: "abcdef123456",
      },
      editRatio: isGood ? 0 : 0.92,
      exact: isGood,
      accepted: isGood,
      reward: isGood ? 1 : 0,
      failureTrace: isGood ? null : "rhetorical_meta_question",
    });
  }

  const dp = computeDpAccounting(synth);
  assert.equal(dp.perRecordSensitivityL1, 1.0);
  assert.equal(dp.zeroRawText, true);
  assert.equal(dp.zeroThreadIds, true);

  const mechA = runMetadataRuleSynthesis(synth);
  const mechB = runBradleyTerryTournament(synth);
  assert.ok(mechA.promotedDirectives.length > 0);
  assert.ok(mechB.promotedDirectives.length > 0);
  const drB = evaluateDoublyRobustOPE(synth.slice(56), synth.slice(0, 56), mechB.scoreRecord);
  assert.ok(drB.drValue >= 0.7, `expected strong DR-OPE value, got ${drB.drValue}`);

  const cmp = compareRulePromotionMechanisms(synth, { stationaryNullTrials: 12, correlatedDecoyTrials: 10, shiftTrials: 6 });
  assert.equal(cmp.winner, "bradley_terry_tournament");
  assert.ok(
    cmp.mechanismB.errors.falseSuccessCorrelatedDecoy < cmp.mechanismA.errors.falseSuccessCorrelatedDecoy,
    "Newman BT tournament must reject correlated decoys far better than marginal metadata synthesis",
  );
  assert.ok(
    cmp.mechanismB.errors.falseSuccessRate < cmp.mechanismA.errors.falseSuccessRate,
    "Mechanism B must achieve strictly lower overall false success rate than Mechanism A",
  );
});

test("assistant offline-only prose never trips restricted, peer wakeups resolve to prior human goal, failed runs fall back to prior completed run, and advisory 'With ...?' passes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { openOpportunityCache } = await import("./preload-entry.mjs");
  const { persistOpportunity } = await import("../../server/src/orchestration-v2/PhoneSuggestions.ts");
  const { turnContext } = await import("../../../packages/shared/src/strategicBrief.ts");
  const { validSuggestionReason } = await import("./scope.mjs");

  // 1. advisoryOpener accepts natural "With ...?" advisory questions
  const advisoryText =
    "With 97 published and 34 draft subfolders but only 95 published manifests, how much weight should we put on folder counts versus manifest parsing when auditing skill availability?";
  assert.equal(validSuggestionReason(advisoryText, true, { turnKind: "question_advice" }), null);

  // 2. turnContext resolves peer/revive/PR wakeups (createdBy=agent, creationSource=mcp/server) back to prior human request
  const humanAsk = {
    id: "m1", threadId: "t-wakeup", runId: "r1", role: "user", createdBy: "user", creationSource: "web",
    text: "Fix our release checks so every settled project gets verified automatically.",
  };
  const agentWakeup = {
    id: "m2", threadId: "t-wakeup", runId: "r2", role: "user", createdBy: "agent", creationSource: "mcp",
    text: "From the revive thread (agent): Andrew asked to revive settled systems work.",
  };
  const finalAns = {
    id: "m3", threadId: "t-wakeup", runId: "r2", role: "assistant", createdBy: "agent", creationSource: "provider",
    text: "Verified 4 of 5 release checks; the Air launch verifier is still pending.", streaming: false,
  };
  const r1 = { id: "r1", threadId: "t-wakeup", ordinal: 1, userMessageId: "m1" };
  const r2 = { id: "r2", threadId: "t-wakeup", ordinal: 2, userMessageId: "m2" };
  const resolvedCtx = turnContext(r2, [humanAsk, agentWakeup, finalAns], [r1, r2]);
  assert.ok(resolvedCtx, "expected peer/revive wakeup on human thread to resolve to prior human ask");
  assert.match(resolvedCtx.request, /release checks/);
  // Pure agent thread without any prior human message still returns null
  assert.equal(turnContext(r2, [agentWakeup, finalAns], [r2]), null);

  // 3. resolveStoredOffer: assistant prose mentioning "offline-only" does NOT trip restricted,
  //    AND a failed latest run falls back cleanly to the prior completed run's stored offer!
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-blank-fixes-"));
  const db = new DatabaseSync(NodePath.join(root, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
  `);
  NodeFS.writeFileSync(
    NodePath.join(root, "settings.json"),
    JSON.stringify({ promptSuggestionsEnabled: true, textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" } }),
  );
  try {
    const tid = "thread-offline-prose-and-failed";
    const run1 = { id: "run-1", threadId: tid, ordinal: 1, providerInstanceId: "claudeAgent", status: "completed", userMessageId: "u1", completedAt: "2026-12-22T00:00:00Z" };
    const run2 = { id: "run-2", threadId: tid, ordinal: 2, providerInstanceId: "codex-gmail", status: "failed", userMessageId: "u2", completedAt: "2026-12-22T00:05:00Z" };
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, ?)").run(
      tid, "Policy Digest Rollout", JSON.stringify({ id: tid, title: "Policy Digest Rollout", createdBy: "user" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, 'completed', ?, ?)").run(tid, "run-1", run1.completedAt, JSON.stringify(run1));
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 2, 'failed', ?, ?)").run(tid, "run-2", run2.completedAt, JSON.stringify(run2));
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', '2026-12-22T00:00:00Z', ?)").run(
      tid, JSON.stringify({ id: "u1", threadId: tid, runId: "run-1", role: "user", createdBy: "user", creationSource: "web", text: "Fix the broken policy digest rollout so preloaded prompts stay live across Pro and Air.", createdAt: "2026-12-22T00:00:00Z" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'assistant', '2026-12-22T00:01:00Z', ?)").run(
      tid, JSON.stringify({ id: "a1", threadId: tid, runId: "run-1", role: "assistant", createdBy: "agent", text: "Rolled out digest 002fe70b4e89 across Pro and Air. Loop 3 caught 9/10 shifts vs 0/10 for offline-only Loop 1, while one open thread still waits for background backfill.", createdAt: "2026-12-22T00:01:00Z" }),
    );
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, 'user', '2026-12-22T00:05:00Z', ?)").run(
      tid, JSON.stringify({ id: "u2", threadId: tid, runId: "run-2", role: "user", createdBy: "user", creationSource: "web", text: "Verify the remaining open thread too.", createdAt: "2026-12-22T00:05:00Z" }),
    );
    const savedBrief =
      "Eliminate the remaining background backfill delay on open threads by expanding observer coverage and verifying policy digest 002fe70b4e89 across Pro and Air.\n\n" +
      "Verify live on the next cycle that every completed thread surfaces its stored preloaded prompt in under 50ms with zero blank composers.";
    await persistOpportunity(root, run1, savedBrief);

    const cache = openOpportunityCache(root);
    try {
      const rk2 = `${tid}:run-2:2`;
      assert.equal(cache.isCurrentRun({ threadId: tid, runKey: rk2, byRun: true }), true);
      const res = await cache.resolveStoredOffer(tid, rk2);
      assert.equal(res?.kind, "stored", `expected stored fallback from prior completed run, got ${JSON.stringify(res)}`);
      assert.equal(res?.text, savedBrief);
    } finally {
      cache.close();
    }
  } finally {
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("Broder 3-word shingling unblocks genuinely fresh domain-sharing follow-ups while blocking verbatim restatements", async () => {
  const { evaluateSuggestionQuality } = await import("../../../packages/shared/src/suggestionQualityGate.ts");
  const { repeatsSuggestion, validSuggestionReason } = await import("./scope.mjs");

  const priorSent =
    "Make the storage-space total traceable mention by mention, starting with the four material changes already measured: the macOS 15.7.5 installer, the iOS 26.4.1 simulator runtime, Xcode's DerivedData, and the shared asset cache. Compare direct citation parsing against structured JSON provenance; falsify the parser if any reported gigabyte fails to reconcile against live APFS container output while keeping the policy file untouched.";
  const replyText =
    "Left the policy file untouched and added a single Reopen-only-affected-choices line on the Notion write-up page without changing any storage quotas or live cleanup scripts.";

  // 1. Verbatim / clause-level restatement MUST still be blocked!
  const restatement =
    "Make the storage-space total traceable mention by mention, starting with the four material changes already measured: the macOS 15.7.5 installer, the iOS 26.4.1 simulator runtime, Xcode's DerivedData, and the shared asset cache.\n\n" +
    "Compare direct citation parsing against structured JSON provenance; falsify the parser if any reported gigabyte fails to reconcile against live APFS output while keeping the policy file untouched.";
  assert.equal(repeatsSuggestion(restatement, [priorSent]), true);
  assert.equal(
    evaluateSuggestionQuality(restatement, {
      goal: priorSent,
      reply: replyText,
      priorSuggestions: [priorSent],
      sentUserMessages: [priorSent],
    }).ok,
    false,
  );
  assert.equal(
    validSuggestionReason(restatement, false, { priorSuggestions: [priorSent], sentUserMessages: [priorSent] }),
    "repeated_across_turns",
  );

  // 2. Genuinely fresh angle sharing the same domain nouns (storage, Notion, policy file, simulator runtime) MUST pass!
  const freshMechanism =
    "Build a read-only audit script that reads the Notion write-up page and cross-checks every reported disk-savings number against live APFS container snapshots and Xcode simulator logs without editing the locked policy file.\n\n" +
    "Compare structured page-block parsing against raw markdown diffing using an external Research Loop on deterministic audit trails, specifying what mismatch would overturn structured parsing, and verify on a fresh unseen weekly cleanup report.";
  assert.equal(repeatsSuggestion(freshMechanism, [priorSent]), false);
  assert.equal(
    evaluateSuggestionQuality(freshMechanism, {
      goal: priorSent,
      reply: replyText,
      priorSuggestions: [priorSent],
      sentUserMessages: [priorSent],
    }).ok,
    true,
  );
  assert.equal(
    validSuggestionReason(freshMechanism, false, { priorSuggestions: [priorSent], sentUserMessages: [priorSent] }),
    null,
  );
});

test("Newman Bradley-Terry tournament beats marginal metadata synthesis on correlated decoys, computes Doubly-Robust OPE, and preserves DP accounting", async () => {
  const {
    solveNewmanBradleyTerry,
    runMetadataRuleSynthesis,
    runBradleyTerryTournament,
    evaluateDoublyRobustOPE,
    computeDpAccounting,
    compareRulePromotionMechanisms,
  } = await import("./compiler.mjs");
  const { extractContextFeatures, extractCandidateFeatures } = await import("./optimizer.mjs");

  // 1. Newman BT solver converges cleanly and orders true stronger competitor above weaker with positive LCB
  const W = [
    new Float64Array([0, 4, 20]),
    new Float64Array([24, 0, 18]),
    new Float64Array([5, 3, 0]),
  ];
  const solved = solveNewmanBradleyTerry(["__base__", "strong", "weak"], W, { gamma: 2.0 });
  assert.ok(solved.iterations <= 80);
  const strong = solved.rankings.find((r) => r.id === "strong");
  const weak = solved.rankings.find((r) => r.id === "weak");
  assert.ok(strong.theta > weak.theta);
  assert.ok(strong.lcb > 0);
  assert.ok(weak.theta < 0);

  // 2. Synthetic cross-provider corpus with side-by-side offerMeta comparing Mechanism A vs Mechanism B
  const goodText =
    "Close the remaining timeout gap across the 14 workers by wiring the shared job controller and verifying under 6s.\n\n" +
    "Compare shared pooling against isolated retries; pooling wins unless state leaks across turns.\n\n" +
    "Run an external Research Loop across primary implementations of singleflight deduplication.\n\n" +
    "Benchmark on 20 unseen runs, hill-climb failures, verify on a fresh thread, and roll out across Pro and Air.";
  const badText = "What would a reliability engineer need to establish before trusting these 14 workers?";
  const synth = [];
  for (let i = 0; i < 80; i++) {
    const prov = i % 8 === 0 ? "opencode" : i % 4 === 0 ? "claude" : i % 2 === 0 ? "codex" : "gemini";
    const ctx = extractContextFeatures({ provider: prov, surface: "web", goal: "Fix worker timeouts", result: "2 workers pending." });
    const at = new Date(Date.parse("2026-12-19T00:00:00Z") + i * 3600_000).toISOString();
    const isGood = i % 3 !== 0;
    synth.push({
      host: i % 10 === 0 ? "air" : "pro",
      at,
      provider: prov,
      surface: "web",
      askSurface: "web",
      turnClass: "open_strategic",
      ctx,
      cand: extractCandidateFeatures(isGood ? goodText : badText, ctx),
      meta: {
        angle: isGood ? "direct_execution" : "strategic_research",
        modelRoute: isGood ? "deepseek-v4.1-flash-fast" : "hy4-flash",
        candidateCount: 2,
        policyDigest: "abcdef123456",
      },
      editRatio: isGood ? 0 : 0.92,
      exact: isGood,
      accepted: isGood,
      reward: isGood ? 1 : 0,
      failureTrace: isGood ? null : "rhetorical_meta_question",
    });
  }

  const dp = computeDpAccounting(synth);
  assert.equal(dp.perRecordSensitivityL1, 1.0);
  assert.equal(dp.zeroRawText, true);
  assert.equal(dp.zeroThreadIds, true);

  const mechA = runMetadataRuleSynthesis(synth);
  const mechB = runBradleyTerryTournament(synth);
  assert.ok(mechA.promotedDirectives.length > 0);
  assert.ok(mechB.promotedDirectives.length > 0);
  const drB = evaluateDoublyRobustOPE(synth.slice(56), synth.slice(0, 56), mechB.scoreRecord);
  assert.ok(drB.drValue >= 0.7, `expected strong DR-OPE value, got ${drB.drValue}`);

  const cmp = compareRulePromotionMechanisms(synth, { stationaryNullTrials: 12, correlatedDecoyTrials: 10, shiftTrials: 6 });
  assert.equal(cmp.winner, "bradley_terry_tournament");
  assert.ok(
    cmp.mechanismB.errors.falseSuccessCorrelatedDecoy < cmp.mechanismA.errors.falseSuccessCorrelatedDecoy,
    "Newman BT tournament must reject correlated decoys far better than marginal metadata synthesis",
  );
  assert.ok(
    cmp.mechanismB.errors.falseSuccessRate < cmp.mechanismA.errors.falseSuccessRate,
    "Mechanism B must achieve strictly lower overall false success rate than Mechanism A",
  );
});
