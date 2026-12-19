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
      emit({ type: "result", is_error: false, result: "Claude rewrite of " + JSON.parse(text).draft }, 0);
    }
  });
} else {
  let buf = "";
  process.stdin.on("data", (d) => (buf += d));
  process.stdin.on("end", () => {
    if (limited) {
      emit({ is_error: true, api_error_status: 429, api_error: "usage_limit_reached", api_error_type: "rate_limit_error", result: "You've hit your weekly limit" }, 1);
    } else {
      emit({ is_error: false, result: "Claude rewrite of " + JSON.parse(buf).draft }, 0);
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
    fs.writeFileSync(outPath, "Codex rewrite preserving user intent.");
  }
  process.exit(0);
});
`,
  { mode: 0o755 },
);

process.env.HOME = home;
const { backendStatus, generateDetailed, keepWarm, resolveCodexSeats, stopWarm } = await import(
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
  assert.equal(codexCalls.length, 1);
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
