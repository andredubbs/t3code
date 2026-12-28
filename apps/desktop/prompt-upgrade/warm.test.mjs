import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";

// A stand-in CLI: streaming mode waits for one message and answers "warm: …";
// one-shot mode answers "cold: …". FAKE_DIE makes streaming mode exit early.
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-warm-test-"));
NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
const fake = NodePath.join(home, ".local/bin/claude");
NodeFS.writeFileSync(
  fake,
  `#!${process.execPath}
const fs = require("node:fs");
const streaming = process.argv.includes("stream-json");
function response(input, prefix) {
  return JSON.stringify(input.parts ? [[true,false]] : [[input.draft,"fixed",prefix+" rewrite of "+input.draft,""]]);
}
const marker = process.env.HOME + "/die";
if (streaming && fs.existsSync(marker)) process.exit(1);
let input = "";
process.stdin.on("data", (d) => {
  input += d;
  if (streaming && input.includes("\\n")) {
    const text = JSON.parse(input.split("\\n")[0]).message.content;
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: response(JSON.parse(text), "Warm") }) + "\\n");
  }
});
process.stdin.on("end", () => {
  if (!streaming) process.stdout.write(JSON.stringify({ is_error: false, result: response(JSON.parse(input), "Cold") }));
});
`,
  { mode: 0o755 },
);
NodeFS.mkdirSync(NodePath.join(home, ".t3/userdata"), { recursive: true });
NodeFS.writeFileSync(NodePath.join(home, ".t3/userdata/settings.json"),
  JSON.stringify({textGenerationModelSelection:{instanceId:"claudeAgent",model:"claude-haiku-5-5"}}));
process.env.HOME = home;
process.env.T3_PROMPT_UPGRADE_ALLOW_CLAUDE = "1";
const { generate, keepWarm, stopWarm } = await import("./generate.mjs");
test.after(() => {
  stopWarm();
  NodeFS.rmSync(home, { recursive: true, force: true });
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

test("a click is answered by a process started before the request", async () => {
  keepWarm();
  await settle();
  const text = await generate({ draft: "Sort samples faster.", history: [] }, "rewrite");
  assert.equal(text, "Warm rewrite of Sort samples faster.");
  // The next click finds a fresh process again.
  await settle();
  assert.equal(
    await generate({ draft: "Label shelves.", history: [] }, "rewrite"),
    "Warm rewrite of Label shelves.",
  );
});

test("a retry after a rejected rewrite is also served warm", async () => {
  keepWarm();
  await settle();
  assert.equal(
    await generate({ draft: "Plan the trip.", history: [] }, "repair"),
    "Warm rewrite of Plan the trip.",
  );
});

test("a warm process that dies before answering falls back to a normal launch", async () => {
  stopWarm();
  NodeFS.writeFileSync(NodePath.join(home, "die"), "");
  keepWarm();
  assert.equal(
    await generate({ draft: "Check the seeds.", history: [] }, "rewrite"),
    "Cold rewrite of Check the seeds.",
  );
  NodeFS.rmSync(NodePath.join(home, "die"));
});

test("an aborted click stops the warm process and reports the abort", async () => {
  stopWarm();
  keepWarm();
  await settle();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    generate({ draft: "Count jars.", history: [] }, "rewrite", controller.signal),
    /Aborted/,
  );
});
