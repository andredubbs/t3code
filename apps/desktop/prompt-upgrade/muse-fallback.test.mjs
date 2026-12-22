import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-muse-fallback-test-"));
const binDir = NodePath.join(home, ".local/bin");
const t3Dir = NodePath.join(home, ".t3");
NodeFS.mkdirSync(binDir, { recursive: true });
NodeFS.mkdirSync(NodePath.join(t3Dir, "userdata"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(t3Dir, "caches"), { recursive: true });
const logFile = NodePath.join(home, "calls.jsonl");
const stateFile = NodePath.join(home, "state.json");

const setState = (obj) => NodeFS.writeFileSync(stateFile, JSON.stringify(obj));
setState({ goEligible: false, museEligible: true, museAllowPaid: false, museFail: "" });

NodeFS.writeFileSync(
  NodePath.join(t3Dir, "userdata/settings.json"),
  JSON.stringify({
    autoFallbackLimitedThreads: true,
    textGenerationModelSelection: { instanceId: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast" },
    fallbackModelSelections: [
      {
        instanceId: "muse",
        model: "muse-ember-1.1",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    ],
    providerInstances: {
      opencode: { driver: "opencode", enabled: true, usageAccess: "allowed" },
      muse: { driver: "muse", enabled: true, usageAccess: "allowed" },
    },
  }),
);

NodeFS.writeFileSync(
  NodePath.join(t3Dir, "caches/opencode.json"),
  JSON.stringify({
    instanceId: "opencode",
    enabled: true,
    installed: true,
    status: "ready",
    models: [{ slug: "opencode-go/deepseek-v4.1-flash-fast" }, { slug: "opencode-go/hy4-flash" }],
  }),
);

NodeFS.writeFileSync(
  NodePath.join(t3Dir, "caches/muse.json"),
  JSON.stringify({
    instanceId: "muse",
    enabled: true,
    installed: true,
    status: "ready",
    models: [{ slug: "muse-ember-1.1" }],
  }),
);

// Fake route-pick CLI
NodeFS.writeFileSync(
  NodePath.join(binDir, "route-pick"),
  `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const bucket = val("--bucket");
const model = val("--model");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "route-pick", bucket, model }) + "\\n");
if (bucket === "muse") {
  console.log(JSON.stringify({
    eligible: st.museEligible === true,
    verified: true,
    requested: { allowPaid: st.museAllowPaid === true },
    selected: { bucket: "muse", model },
    reason: st.museEligible ? "eligible" : "exhausted",
  }));
  process.exit(st.museEligible ? 0 : 2);
}
console.log(JSON.stringify({
  eligible: st.goEligible === true,
  verified: true,
  requested: { allowPaid: false },
  selected: { bucket, model },
  reason: st.goEligible ? "eligible" : "exhausted",
}));
process.exit(st.goEligible ? 0 : 2);
`,
  { mode: 0o755 },
);

// Fake opencode CLI — should never be spawned when OpenCode Go is exhausted.
NodeFS.writeFileSync(
  NodePath.join(binDir, "opencode"),
  `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "opencode", args: process.argv.slice(2) }) + "\\n");
process.exit(1);
`,
  { mode: 0o755 },
);

// Fake muse CLI
NodeFS.writeFileSync(
  NodePath.join(binDir, "muse"),
  `#!${process.execPath}
const fs = require("node:fs");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ bin: "muse", args: process.argv.slice(2) }) + "\\n");
if (st.museFail) {
  process.stderr.write(st.museFail + "\\n");
  process.exit(1);
}
process.stdout.write("Build a reusable quota fallback check across every helper service so an exhausted monthly plan switches seamlessly to an unmetered verified route without dropping composer prompts or touching paid APIs.\\n");
`,
  { mode: 0o755 },
);

process.env.HOME = home;
const { canGenerateDemandSuggestion, developBrief, generateDetailed } = await import("./generate.mjs");

test.after(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const readCalls = () =>
  NodeFS.existsSync(logFile)
    ? NodeFS.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

const clearCalls = () => {
  if (NodeFS.existsSync(logFile)) NodeFS.unlinkSync(logFile);
};

test("developBrief falls back to unmetered Muse once when OpenCode Go is exhausted", async () => {
  clearCalls();
  setState({ goEligible: false, museEligible: true, museAllowPaid: false, museFail: "" });
  assert.equal(canGenerateDemandSuggestion(), true);
  const res = await developBrief(
    {
      goal: "Make sure prompt fallback works across all devices without new spend.",
      result: "OpenCode Go is exhausted until January 6. Verified muse-ember-1.1 is unmetered.",
      turnKind: "post_success",
      runKey: "run-muse-fallback-1",
    },
    AbortSignal.timeout(15_000),
    false,
    { lowPriority: false, optimizerMode: "pairwise_bt" },
  );
  assert.equal(res.backend, "muse:muse-ember-1.1");
  assert.match(res.text, /reusable quota fallback check/i);
  const calls = readCalls();
  const museCalls = calls.filter((c) => c.bin === "muse");
  const ocCalls = calls.filter((c) => c.bin === "opencode");
  assert.equal(museCalls.length, 1, "pairwise hedge must not double-invoke muse");
  assert.equal(ocCalls.length, 0, "must not spawn doomed opencode server when exhausted");
});

test("developBrief refuses Muse fallback when allowPaid is true or ineligible", async () => {
  clearCalls();
  setState({ goEligible: false, museEligible: true, museAllowPaid: true, museFail: "" });
  const paidRes = await developBrief(
    {
      goal: "Check fallback without paid spend.",
      result: "OpenCode Go is exhausted.",
      turnKind: "post_success",
      runKey: "run-muse-fallback-2",
    },
    AbortSignal.timeout(10_000),
    false,
    { lowPriority: false, optimizerMode: "baseline" },
  );
  assert.equal(paidRes.text, "");
  assert.equal(readCalls().filter((c) => c.bin === "muse").length, 0);

  clearCalls();
  setState({ goEligible: false, museEligible: false, museAllowPaid: false, museFail: "" });
  const heldRes = await developBrief(
    {
      goal: "Check fallback when held.",
      result: "OpenCode Go is exhausted.",
      turnKind: "post_success",
      runKey: "run-muse-fallback-3",
    },
    AbortSignal.timeout(10_000),
    false,
    { lowPriority: false, optimizerMode: "baseline" },
  );
  assert.equal(heldRes.text, "");
  assert.equal(readCalls().filter((c) => c.bin === "muse").length, 0);
});

test("wholeUpgrade falls back to Muse when OpenCode Go is exhausted", async () => {
  clearCalls();
  setState({ goEligible: false, museEligible: true, museAllowPaid: false, museFail: "" });
  const res = await generateDetailed(
    {
      draft: "Redesign the fallback routing across all helper services so exhausted plans stay seamless.",
      history: [{ role: "user", text: "Redesign the fallback routing across all helper services." }],
    },
    "rewrite",
    AbortSignal.timeout(15_000),
    null,
    true,
  );
  assert.equal(res.backend, "muse:muse-ember-1.1");
  assert.match(res.text, /reusable quota fallback check/i);
});

test("Muse keychain error cools down seat instead of spinning", async () => {
  clearCalls();
  setState({
    goEligible: false,
    museEligible: true,
    museAllowPaid: false,
    museFail: "missing meta credentials: macOS Keychain is locked",
  });
  const first = await developBrief(
    {
      goal: "Check locked keychain behavior.",
      result: "OpenCode Go is exhausted.",
      turnKind: "post_success",
      runKey: "run-muse-fallback-4",
    },
    AbortSignal.timeout(10_000),
    false,
    { lowPriority: false, optimizerMode: "baseline" },
  );
  assert.equal(first.text, "");
  assert.equal(readCalls().filter((c) => c.bin === "muse").length, 1);

  clearCalls();
  const second = await developBrief(
    {
      goal: "Check cooldown skips muse.",
      result: "OpenCode Go is exhausted.",
      turnKind: "post_success",
      runKey: "run-muse-fallback-5",
    },
    AbortSignal.timeout(10_000),
    false,
    { lowPriority: false, optimizerMode: "baseline" },
  );
  assert.equal(second.text, "");
  assert.equal(readCalls().filter((c) => c.bin === "muse").length, 0);
});
