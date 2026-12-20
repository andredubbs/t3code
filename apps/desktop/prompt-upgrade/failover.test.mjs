import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-failover-test-"));
NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(home, ".t3/userdata"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(home, ".local/state/ai-usage-tracker/rate-limits"), {
  recursive: true,
});
NodeFS.mkdirSync(NodePath.join(home, ".codex"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(home, ".codex-cornell"), { recursive: true });
NodeFS.writeFileSync(NodePath.join(home, ".codex/auth.json"), "{}");
NodeFS.writeFileSync(NodePath.join(home, ".codex-cornell/auth.json"), "{}");
NodeFS.writeFileSync(
  NodePath.join(home, ".t3/userdata/settings.json"),
  JSON.stringify({
    textGenerationModelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    providerInstances: {
      "codex-gmail": {
        driver: "codex",
        enabled: true,
        config: { homePath: NodePath.join(home, ".codex") },
      },
      "codex-cornell": {
        driver: "codex",
        enabled: true,
        config: { homePath: NodePath.join(home, ".codex-cornell") },
      },
    },
  }),
);

const logFile = NodePath.join(home, "calls.jsonl");
const trackerFile = NodePath.join(home, ".local/state/ai-usage-tracker/rate-limits/latest.json");

function writeTracker(providers) {
  NodeFS.writeFileSync(
    trackerFile,
    JSON.stringify({ generatedAt: new Date().toISOString(), providers }),
  );
}

// Fake claude CLI: logs every invocation; returns rate_limit_error exit 1 when marker exists.
NodeFS.writeFileSync(
  NodePath.join(home, ".local/bin/claude"),
  `#!${process.execPath}
const fs = require("node:fs");
const streaming = process.argv.includes("stream-json");
function response(input, prefix) {
  return JSON.stringify(input.parts ? [[true,false]] : [[input.draft,"fixed",prefix+" rewrite of "+input.draft,""]]);
}
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "claude", streaming }) + "\\n");
const limited = fs.existsSync(process.env.HOME + "/claude-limited");
const emit = (obj, code) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
};
if (streaming) {
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d;
    if (!buf.includes("\\n")) return;
    if (limited) {
      emit({ type: "result", is_error: true, api_error_status: 429, api_error: "usage_limit_reached", api_error_type: "rate_limit_error", result: "You've hit your weekly limit" }, 0);
    } else {
      const text = JSON.parse(buf.split("\\n")[0]).message.content;
      emit({ type: "result", is_error: false, result: response(JSON.parse(text), "Claude") }, 0);
    }
  });
} else {
  let buf = "";
  process.stdin.on("data", (d) => (buf += d));
  process.stdin.on("end", () => {
    if (limited) {
      emit({ is_error: true, api_error_status: 429, api_error: "usage_limit_reached", api_error_type: "rate_limit_error", result: "You've hit your weekly limit" }, 1);
    } else {
      emit({ is_error: false, result: response(JSON.parse(buf), "Claude") }, 0);
    }
  });
}
`,
  { mode: 0o755 },
);

// Fake codex CLI: records CODEX_HOME and argv, writes response to -o path.
NodeFS.writeFileSync(
  NodePath.join(home, ".local/bin/codex"),
  `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const hasSchema = args.includes("--output-schema");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "codex", codexHome: process.env.CODEX_HOME, args }) + "\\n");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (!outPath) process.exit(2);
  const blocked = process.env.CODEX_HOME + "/test-failure";
  if (fs.existsSync(blocked)) {
    process.stderr.write(fs.readFileSync(blocked, "utf8"));
    process.exit(1);
  }
  if (hasSchema) {
    fs.writeFileSync(outPath, JSON.stringify({
      winner: 0,
      suggestions: [{
        move: "remove_recurrence",
        future: "reusable_capability",
        builtFrom: "Codex fallback",
        label: "Guard failover automatically",
        reason: "Keeps prompt upgrades working across weekly limit resets.",
        text: "Turn the Codex failover and quota guard into a reusable pre-flight check across all local helpers so hitting a weekly limit on Claude Main automatically switches to an eligible subscription seat without touching paid credits. Borrow circuit-breaker hysteresis from service meshes and verify on a simulated 429 and after reset—if a helper still falls back to an exhausted paid-credit seat or stays stuck off Claude after reset, treat the check as failed."
      }]
    }));
  } else {
    const data = JSON.parse(input.trim().split("\\n").at(-1));
    fs.writeFileSync(outPath, JSON.stringify(data.parts ? [[true,false]] :
      [[data.draft,"fixed","Codex rewrite preserving user intent.",""]]));
  }
  process.exit(0);
});
`,
  { mode: 0o755 },
);

process.env.HOME = home;
process.env.T3_PROMPT_UPGRADE_ALLOW_CLAUDE = "1";
const { backendStatus, generateDetailed, keepWarm, previewSeats, readGoEdit, resolveCodexSeats, stopWarm } = await import(
  "./generate.mjs"
);

function readCalls() {
  if (!NodeFS.existsSync(logFile)) return [];
  return NodeFS.readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function clearCalls() {
  NodeFS.rmSync(logFile, { force: true });
}

test.after(() => {
  stopWarm();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

test("spend guard excludes exhausted paid-credit codex-gmail and selects codex-cornell", () => {
  stopWarm();
  writeTracker([
    {
      id: "claude-main",
      windows: [{ id: "seven_day", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
    },
    {
      id: "codex-gmail",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
      balance: { unit: "credits", available: true, remaining: 10911.34 },
    },
    {
      id: "codex-cornell",
      windows: [
        { id: "codex:primary", kind: "pool", usedPercent: 2, remainingPercent: 98, state: "normal" },
        { id: "codex:secondary", kind: "pool", usedPercent: 0, remainingPercent: 100, state: "normal" },
      ],
      balance: { unit: "credits", available: false, remaining: 0 },
    },
  ]);

  const seats = resolveCodexSeats();
  assert.deepEqual(
    seats.map((s) => s.id),
    ["codex-cornell"],
  );
  assert.equal(backendStatus().claudeExhaustedInTracker, true);
});

test("exhausted tracker skips Claude completely, spawns zero warm Claude processes, and enforces zero-tool Codex flags", async () => {
  stopWarm();
  clearCalls();
  writeTracker([
    {
      id: "claude-main",
      windows: [{ id: "seven_day", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
    },
    {
      id: "codex-gmail",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
      balance: { unit: "credits", available: true, remaining: 10911.34 },
    },
    {
      id: "codex-cornell",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 2, remainingPercent: 98, state: "normal" }],
    },
  ]);

  keepWarm();
  const res = await generateDetailed({ draft: "Sort samples faster.", history: [] }, "rewrite");
  assert.equal(res.text, "Codex rewrite preserving user intent.");
  assert.equal(res.backend, "codex:codex-cornell");

  const calls = readCalls();
  assert.equal(
    calls.filter((c) => c.bin === "claude").length,
    0,
    "must not invoke or warm-spawn Claude when tracker reports exhaustion",
  );
  const codexCalls = calls.filter((c) => c.bin === "codex");
  assert.equal(codexCalls.length, 2);
  assert.equal(codexCalls[0].codexHome, NodePath.join(home, ".codex-cornell"));
  for (const required of [
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "--thread-source",
    "prompt_suggestion",
    "features.shell_tool=false",
    'web_search="disabled"',
    "features.connectors=false",
    "features.plugins=false",
    "features.apps=false",
    "features.codex_hooks=false",
    "features.hooks=false",
    "skills.include_instructions=false",
    "daybreak=false",
  ]) {
    assert.ok(codexCalls[0].args.includes(required), `missing required sandbox flag: ${required}`);
  }
});

test("cold Claude 429 exit-1 fails over on the same click and sets cooldown for the next click", async () => {
  stopWarm();
  clearCalls();
  NodeFS.rmSync(trackerFile, { force: true });
  NodeFS.writeFileSync(NodePath.join(home, "claude-limited"), "");
  writeTracker([
    {
      id: "claude-main",
      windows: [{ id: "five_hour", kind: "pool", usedPercent: 20, remainingPercent: 80, state: "normal" }],
    },
    {
      id: "codex-gmail",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
      balance: { unit: "credits", available: true, remaining: 500 },
    },
    {
      id: "codex-cornell",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 5, remainingPercent: 95, state: "normal" }],
    },
  ]);

  const first = await generateDetailed({ draft: "Check the logs.", history: [] }, "rewrite");
  assert.equal(first.backend, "codex:codex-cornell");
  assert.equal(first.text, "Codex rewrite preserving user intent.");
  assert.equal(backendStatus().claudeBlocked, true);

  clearCalls();
  const second = await generateDetailed({ draft: "Check the logs again.", history: [] }, "rewrite");
  assert.equal(second.backend, "codex:codex-cornell");
  const calls = readCalls();
  assert.equal(
    calls.filter((c) => c.bin === "claude").length,
    0,
    "second click during cooldown should skip Claude completely",
  );
  NodeFS.rmSync(NodePath.join(home, "claude-limited"), { force: true });
});

test("suggest failover uses --output-schema and returns valid structured options", async () => {
  stopWarm();
  clearCalls();
  writeTracker([
    {
      id: "claude-main",
      windows: [{ id: "seven_day", kind: "pool", usedPercent: 100, remainingPercent: 0, state: "exhausted" }],
    },
    {
      id: "codex-cornell",
      windows: [{ id: "codex:primary", kind: "pool", usedPercent: 2, remainingPercent: 98, state: "normal" }],
    },
  ]);

  const res = await generateDetailed(
    {
      threadArc: [
        { role: "user", text: "Fix the prompt upgrade button hitting weekly limits on Claude Main." },
        { role: "assistant", text: "Added quota-aware Codex failover on codex-cornell and excluded exhausted paid credits." },
      ],
      goal: "Fix the prompt upgrade button hitting weekly limits on Claude Main.",
      result: "Added quota-aware Codex failover on codex-cornell and excluded exhausted paid credits.",
      advisory: false,
      turnKind: "post_success",
      unfinished: false,
      priorCapabilities: [],
      priorSuggestions: [],
    },
    "suggest",
  );
  assert.equal(res.backend, "codex:codex-cornell");
  assert.equal(res.options.length, 1);
  assert.ok(res.text.includes("Codex failover"));
  const codexCall = readCalls().find((c) => c.bin === "codex");
  assert.ok(codexCall.args.includes("--output-schema"));
});

test("recovers to Claude automatically when tracker clears and cooldown ends", async () => {
  stopWarm();
  clearCalls();
  writeTracker([
    {
      id: "claude-main",
      windows: [{ id: "five_hour", kind: "pool", usedPercent: 10, remainingPercent: 90, state: "normal" }],
    },
  ]);
  const res = await generateDetailed({ draft: "Compare the two caches.", history: [] }, "rewrite");
  assert.equal(res.backend, "claude");
  assert.equal(res.text, "Claude rewrite of Compare the two caches.");
});

test("no eligible seat: never send a blocked request or substitute instructions for the draft", async () => {
  stopWarm();
  clearCalls();
  writeTracker(["claude-main", "codex-cornell", "codex-gmail"].map((id) => ({
    id, windows: [{ kind: "pool", remainingPercent: 0, state: "exhausted" }],
  })));
  const input = {
    draft: "let's continue!",
    history: [
      { role: "user", text: "Verify reports at their destination. Do not email the draft." },
      { role: "assistant", text: "The report refreshed. The background jobs still need coverage." },
    ],
  };
  for (const method of ["rewrite", "repair"]) {
    const output = await generateDetailed(input, method);
    assert.equal(output.fallbackReason, "quota");
    assert.equal(output.text, "NO_CHANGE");
  }
  const suggestion = await generateDetailed({
    goal: input.history[0].text, result: input.history[1].text, turnKind: "post_success",
  }, "suggest");
  assert.equal(suggestion.text, "");
  assert.deepEqual(suggestion.options, []);
  await assert.rejects(generateDetailed(input, "rewrite", AbortSignal.abort()), /Aborted/);
  assert.deepEqual(readCalls(), []);
});

test("exhausted Claude and Codex use configured text models, respecting pool, effort and privacy", async () => {
  stopWarm();
  clearCalls();
  writeTracker(["claude-main", "codex-cornell", "codex-gmail"].map((id) => ({
    id, windows: [{ kind: "pool", remainingPercent: 0, state: "exhausted" }],
  })));
  const settingsPath = NodePath.join(home, ".t3/userdata/settings.json");
  const orig = NodeFS.readFileSync(settingsPath, "utf8");
  const settings = JSON.parse(orig);
  const cache = NodePath.join(home, ".t3/caches");
  NodeFS.mkdirSync(cache);
  const profiles = [
    ["antigravity", "gemini-4-neon"],
    ["antigravity", "claude-opus-5-5"],
    ["muse", "muse-wonder-1.0"],
  ];
  settings.autoFallbackLimitedThreads = true;
  settings.fallbackModelSelections = profiles.map(([instanceId, model]) => ({
    instanceId, model, options: [instanceId === "muse"
      ? { id: "reasoningEffort", value: "max" } : { id: "thought_level", value: "high" }],
  }));
  for (const id of ["muse", "antigravity"]) {
    settings.providerInstances[id] = {
      enabled: true, usageAccess: "allowed", driver: id, config: { authMethod: "oauth-personal" },
    };
    NodeFS.writeFileSync(NodePath.join(cache, id + ".json"), JSON.stringify({
      instanceId: id, status: "ready", installed: true, enabled: true,
      models: profiles.filter(([name]) => id === name).map(([,slug]) => ({ slug })),
      usageLimits: { checkedAt: new Date().toISOString(), windows: [
        { id: "gemini-5h", usedPercent: 12 }, { id: "gemini-weekly", usedPercent: 85 },
        { id: "3p-5h", usedPercent: 0 }, { id: "3p-weekly", usedPercent: 100 },
      ] },
    }));
  }
  for (const bin of ["muse","route-pick","gemini-worker"]) {
    NodeFS.writeFileSync(NodePath.join(home, ".local/bin", bin), `#!${process.execPath}
const fs = require("node:fs");
const bin = ${JSON.stringify(bin)};
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin, args }) + "\\n");
if (bin === "route-pick") {
  console.log(JSON.stringify({ verified:true, eligible:true, selected:{bucket:"muse",model:arg("--model")},requested:{allowPaid:false} }));
} else if (bin === "muse") {
  console.error("quota exhausted");
  process.exit(1);
} else {
  const brief = fs.readFileSync(arg("--brief"), "utf8");
  if (!brief.includes("444 jobs") || !brief.includes("let's continue!") || (!brief.includes("For a continuation") && !brief.includes("Independently check"))) process.exit(5);
  console.error(JSON.stringify({ account:arg("--account"), model:arg("--model"), effort:arg("--effort"), lean:true, write:false, nudges:0, stop_reason:"end_turn" }));
  console.log(JSON.stringify(brief.includes("Independently check") ? [[true,false]] :
    [["let's continue!","fixed","Continue verifying the output of the 444 jobs.",""]]));
}`,{mode:0o755});
  }
  try {
    NodeFS.writeFileSync(settingsPath, JSON.stringify(settings));
    assert.deepEqual(backendStatus().profileSeats.map(s => s.model), ["muse-wonder-1.0", "gemini-4-neon"]);
    const input = {draft:"let's continue!",history:[{role:"user", text:"Verify the output of the 444 jobs."}]};
    await assert.rejects(generateDetailed({draft:"Keep this prompt local-only.", history:[]}, "rewrite"));
    assert.deepEqual(readCalls(), []);
    const out = await generateDetailed(input, "rewrite");
    assert.match(out.text, /444 jobs/);
    assert.equal(out.backend, "antigravity:gemini-4-neon");
    const calls = readCalls();
    assert.deepEqual(calls.map(c=>c.bin), ["route-pick","muse","gemini-worker","gemini-worker"]);
    assert.ok(calls[1].args.includes("--disable-shell") && calls[1].args.includes("max"));
    assert.ok(calls[2].args.includes("--lean") && !calls[2].args.includes("--write"));
    assert.equal(NodeFS.existsSync(calls[2].args[calls[2].args.indexOf("--brief")+1]),false);
    assert.deepEqual(backendStatus().profileSeats.map(s => s.model), ["gemini-4-neon"]);
    // Low weekly headroom excludes this otherwise usable model from speculation.
    assert.deepEqual(previewSeats({forRewrite:true}), []);
    const file = NodePath.join(cache, "antigravity.json");
    const healthy = JSON.parse(NodeFS.readFileSync(file));
    healthy.usageLimits.windows[1].usedPercent = 60;
    NodeFS.writeFileSync(file, JSON.stringify(healthy));
    const [seat] = previewSeats({forRewrite:true});
    assert.equal(seat.remainingPercent, 40);
    assert.equal(seat.model, "gemini-4-neon");
    assert.deepEqual(previewSeats(), []);
    const preview = await generateDetailed(input, "rewrite", undefined, seat);
    assert.equal(preview.backend, "antigravity:gemini-4-neon");
    settings.autoFallbackLimitedThreads = false;
    NodeFS.writeFileSync(settingsPath, JSON.stringify(settings));
    assert.equal((await generateDetailed(input, "rewrite")).backend, "none");
  } finally {
    NodeFS.writeFileSync(settingsPath, orig);
    stopWarm();
  }
});

test("continuations never acquire blanket restrictions or an approval step from a status report", async () => {
  const {withinScopeReason, validSuggestionReason} = await import("./scope.mjs");
  const draft = "let's continue!";
  const history = "Show me what we have never verified.";
  for (const phrase of ["Keep the earlier restrictions on this task in force.", "I want to agree the direction first."]) {
    const edit = "Continue verifying the results of the background jobs and repair their outputs. " + phrase;
    assert.equal(withinScopeReason(draft, edit, history), "inventedPause");
    assert.equal(validSuggestionReason(edit, false, {goal:draft, originalGoal:history}), "inventedPause");
  }
  const pause = "Wait for my approval before proceeding.";
  assert.equal(withinScopeReason(draft, pause, pause), null);
});

test("never use a partial, tool-using, or mixed OpenCode response", () => {
  const start = {type:"step_start",sessionID:"one"};
  const text = {type:"text",sessionID:"one",part:{text:"My brief"}};
  const end = {type:"step_finish",sessionID:"one",part:{reason:"stop"}};
  const parse = (...events) => readGoEdit(events.map(e => JSON.stringify(e)).join("\n"));
  assert.equal(parse(start,text,end), "My brief");
  assert.equal(parse(start,text), null);
  assert.equal(parse(start,{...text,sessionID:"two"},end), null);
  assert.equal(parse(start,{...text,type:"tool_use"},text,end), null);
  assert.equal(parse(start,text,{...end,part:{reason:"length"}}), null);
});

test("an interactive OpenCode edit requires an eligible subscription and isolated stdin", async () => {
  clearCalls();
  const file = NodePath.join(home, ".t3/userdata/settings.json");
  const original = NodeFS.readFileSync(file);
  const settings = JSON.parse(original);
  const model = "opencode-go/deepseek-v4.1-flash-fast";
  settings.textGenerationModelSelection = {instanceId:"opencode",model:"opencode/big-pickle"};
  settings.autoFallbackLimitedThreads = true;
  settings.providerInstances.opencode = {driver:"opencode", enabled:true, usageAccess:"allowed"};
  NodeFS.mkdirSync(NodePath.join(home,".t3/caches"),{recursive:true});
  NodeFS.writeFileSync(NodePath.join(home,".t3/caches/opencode.json"),JSON.stringify({
    instanceId:"opencode",enabled:true,installed:true,status:"ready",models:[{slug:model}],
  }));
  const input = {draft:"Fix storage growth across the fleet",history:[]};
  for (const bin of ["route-pick","opencode"]) {
    NodeFS.writeFileSync(NodePath.join(home,".local/bin",bin),`#!${process.execPath}
const fs = require("node:fs"), bin = ${JSON.stringify(bin)}, args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({bin,args})+"\\n");
if (bin === "route-pick") {
  console.log(JSON.stringify({eligible:true,verified:true,requested:{allowPaid:fs.existsSync(process.env.HOME+"/paid")},
    selected:{bucket:args[args.indexOf("--bucket")+1],model:args[args.indexOf("--model")+1]}}));
} else {
  const env = process.env;
  const body = fs.readFileSync(0,"utf8");
  if (JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission["*"] !== "deny" ||
      !body.includes("storage growth")) process.exit(2);
  for (const [type,part] of [["step_start",{}],["text",{text:JSON.stringify(body.includes("Independently check") ? [[true,false]] : [["Fix storage growth across the fleet","fixed","Resolve storage growth across the fleet.",""]])}],["step_finish",{reason:"stop"}]])
    console.log(JSON.stringify({type,part,sessionID:"one"}));
}`,{mode:0o755});
  }
  try {
    NodeFS.writeFileSync(file,JSON.stringify(settings));
    assert.equal(backendStatus().claudeBlocked, true);
    const result = await generateDetailed(input,"rewrite");
    assert.equal(result.backend, "opencode:"+model);
    assert.deepEqual(readCalls().map(c=>c.bin),["route-pick","opencode","route-pick","opencode"]);
    assert.ok(!JSON.stringify(readCalls()).includes(input.draft));
    clearCalls();
    NodeFS.writeFileSync(NodePath.join(home,"paid"),"");
    await generateDetailed(input,"rewrite").catch(()=>{});
    assert.deepEqual(readCalls().map(c=>c.bin),["route-pick"]);
  } finally {
    NodeFS.writeFileSync(file,original);
    stopWarm();
  }
});

test("an allowance in a draft is not evidence of a recurring payment", async () => {
  const {withinScopeReason} = await import("./scope.mjs");
  const draft = "Make the $500 in weekly credits useful across the estate.";
  for (const text of ["We pay $500 a week.", "It's costing us $500.", "It generates a bill."])
    assert.equal(withinScopeReason(draft,text),"inventedCharge");
  assert.equal(withinScopeReason(draft,"Find out how much of the $500 in credits is being used."),null);
  assert.equal(withinScopeReason("We pay $500 for credits.","We pay $500 for credits."),null);
});

test("demand upgrades use one explicitly allowed subscription and ignore the conversation's router", async () => {
  const settingsFile = NodePath.join(home, ".t3/userdata/settings.json");
  const authFile = NodePath.join(home, ".codex-cornell/auth.json");
  const originalSettings = NodeFS.readFileSync(settingsFile);
  const originalAuth = NodeFS.readFileSync(authFile);
  const settings = JSON.parse(originalSettings);
  const input = { draft: "Check storage growth across the fleet.", history: [] };
  const window = { kind: "pool", remainingPercent: 60 };
  const included = { unit: "credits", available: false, remaining: 0 };
  const funded = { unit: "credits", available: true, remaining: 100 };
  try {
    NodeFS.writeFileSync(authFile, JSON.stringify({ auth_mode: "chatgpt" }));
    settings.providerInstances["codex-gmail"].usageAccess = "allowed";
    writeTracker([
      { id: "codex-gmail", windows: [window], balance: funded },
      { id: "codex-cornell", windows: [window], balance: included },
    ]);

    for (const instanceId of ["claudeAgent", "opencode", "antigravity", "muse", "omp", "dsrun"]) {
      clearCalls();
      stopWarm();
      settings.textGenerationModelSelection = { instanceId, model: "fixture-model" };
      settings.providerInstances["codex-cornell"].usageAccess = "allowed";
      NodeFS.writeFileSync(settingsFile, JSON.stringify(settings));
      const output = await generateDetailed(input, "rewrite", undefined, null, true);
      assert.equal(output.backend, "codex:codex-cornell:gpt-6.2-sol");
      assert.ok(readCalls().length >= 1);
      assert.ok(
        readCalls().every(
          (call) =>
            call.bin === "codex" &&
            call.codexHome === NodePath.dirname(authFile) &&
            call.args.includes("gpt-6.2-sol"),
        ),
      );
    }

    for (const usageAccess of [undefined, "denied", "allowed"]) {
      clearCalls();
      stopWarm();
      settings.providerInstances["codex-cornell"].usageAccess = usageAccess;
      NodeFS.writeFileSync(settingsFile, JSON.stringify(settings));
      if (usageAccess === "allowed") {
        writeTracker([
          {
            id: "codex-cornell",
            windows: [{ ...window, remainingPercent: 10 }],
            balance: included,
          },
        ]);
      }
      const blocked = await generateDetailed(input, "rewrite", undefined, null, true);
      assert.equal(blocked.text, "NO_CHANGE");
      assert.deepEqual(readCalls(), []);
    }

    await assert.rejects(
      generateDetailed(
        {
          draft: "Check this document. Do not send this to any cloud service.",
          history: [],
        },
        "rewrite",
        undefined,
        null,
        true,
      ),
      /Private input/,
    );
    assert.deepEqual(readCalls(), []);
  } finally {
    NodeFS.writeFileSync(settingsFile, originalSettings);
    NodeFS.writeFileSync(authFile, originalAuth);
    stopWarm();
  }
});

test("a demand upgrade retries an explicit limit but leaves an uncertain failure alone", async () => {
  const settingsFile = NodePath.join(home, ".t3/userdata/settings.json");
  const original = NodeFS.readFileSync(settingsFile);
  const settings = JSON.parse(original);
  const seats = ["codex-gmail", "codex-cornell"].map(id => settings.providerInstances[id]);
  const originals = seats.map(seat => NodeFS.readFileSync(NodePath.join(seat.config.homePath, "auth.json")));
  const marker = NodePath.join(seats[0].config.homePath, "test-failure");
  try {
    for (const seat of seats) {
      seat.usageAccess = "allowed";
      NodeFS.writeFileSync(NodePath.join(seat.config.homePath, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
    }
    NodeFS.writeFileSync(settingsFile, JSON.stringify(settings));
    writeTracker(["codex-gmail", "codex-cornell"].map((id, index) => ({
      id,
      windows: [{ kind: "pool", remainingPercent: index === 0 ? 90 : 60 }],
      balance: { unit: "credits", available: false, remaining: 0 },
    })));
    const input = { draft: "Check storage growth across the fleet.", history: [] };
    clearCalls();
    NodeFS.writeFileSync(marker, "Connection closed");
    const uncertain = await generateDetailed(input, "rewrite", undefined, null, true);
    assert.equal(uncertain.text, "NO_CHANGE");
    assert.deepEqual(readCalls().map(call => call.codexHome), [seats[0].config.homePath]);

    clearCalls();
    NodeFS.writeFileSync(marker, "Usage limit reached");
    const recovered = await generateDetailed(input, "rewrite", undefined, null, true);
    assert.equal(recovered.backend, "codex:codex-cornell:gpt-6.2-sol");
    assert.deepEqual(readCalls().slice(0, 2).map(call => call.codexHome), seats.map(seat => seat.config.homePath));
  } finally {
    NodeFS.rmSync(marker, { force: true });
    NodeFS.writeFileSync(settingsFile, original);
    for (const [index, seat] of seats.entries()) {
      NodeFS.writeFileSync(NodePath.join(seat.config.homePath, "auth.json"), originals[index]);
    }
  }
});
