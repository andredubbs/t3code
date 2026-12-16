import assert from "node:assert/strict";
import test from "node:test";

import { withinScope } from "./scope.mjs";
import { selectUpgradeHistory } from "../../web/src/components/chat/upgradeAssignment.ts";

test("keep the relevant prior rejection and original objective, excluding unrelated work", () => {
  const goal = { role: "user", text: "Record seed counts in the field without a new account." };
  const failed = { role: "assistant", text: "I cached the seed list for reading." };
  const correction = {
    role: "user",
    text: "No, I meant recording seed counts without a connection.",
  };
  const unrelated = { role: "user", text: "Plan a station layout." };
  const history = selectUpgradeHistory("Improve the seed counts offline.", [
    goal,
    failed,
    correction,
    unrelated,
  ]);
  assert.deepEqual(history, [goal, failed, correction]);
  assert.deepEqual(selectUpgradeHistory("Improve the seed counts offline.", []), []);
});

test("a question cannot authorize raising a limit or stopping a live agent", () => {
  const draft = "Why is this limit so low?";
  assert.equal(withinScope(draft, "Raise the limit now."), false);
  assert.equal(withinScope(draft, "Measure where the limit comes from."), true);
  assert.equal(withinScope("Show live work", "Kill a running agent to test it."), false);
  assert.equal(withinScope("Help me plan", "I authorize deployment."), false);
  assert.equal(withinScope("Show the menu", "/reset"), false);
});

import { attachEditor } from "./frontend.mjs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("a private frontend rotation preserves editing and never writes to a web folder", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-test-")));
  try {
    const settings = join(home, ".t3/userdata");
    mkdirSync(settings, { recursive: true });
    for (const target of [
      ".local/share/t3-mods/frontends/first",
      ".local/share/t3-mods/frontends/replacement",
      "web",
    ]) {
      const dir = join(home, target);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "index.html"), "app");
      chmodSync(dir, 0o500);
      writeFileSync(
        join(settings, "desktop-settings.json"),
        JSON.stringify({ customFrontend: { directory: dir } }),
      );
      assert.equal(attachEditor(home, "probe"), target !== "web");
      if (target !== "web")
        assert.equal(readFileSync(join(dir, "upgrade-local.json"), "utf8"), "probe");
      chmodSync(dir, 0o700);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
