import test from "node:test";
import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  directoryDigest,
  directoryHealth,
  isBoundedExactDraft,
  selectDirectoryLenses,
} from "./directory.mjs";

const LIVE_DIR = NodePath.join(
  NodeOS.homedir(),
  ".local/share/ambition-directory/directory.json",
);

test("selectDirectoryLenses enforces outside-origin majority and <=1 estate_skill cap", () => {
  const prev = process.env.AMBITION_DIRECTORY_PATH;
  const prevUsage = process.env.AMBITION_DIRECTORY_USAGE_PATH;
  const tmpUsage = NodePath.join(NodeOS.tmpdir(), `ambition-usage-${process.pid}.json`);
  try {
    process.env.AMBITION_DIRECTORY_PATH = LIVE_DIR;
    process.env.AMBITION_DIRECTORY_USAGE_PATH = tmpUsage;
    const health = directoryHealth();
    assert.equal(health.ok, true, `Expected healthy installed directory: ${JSON.stringify(health)}`);
    assert.ok(health.outsideRatio >= 0.7);
    assert.ok(health.estateRatio <= 0.3);

    const { lenses } = selectDirectoryLenses(
      {
        goal: "Shipped Stripe invoice reconciler and nightly job; decide what unlocks real leverage next.",
        reply: "Extracted suspenseLedger.ts and nightlySync.ts with 4 fee-drift anomalies caught.",
        turnKind: "post_success",
      },
      { limit: 3, seed: "test-stripe-cycle2", recordUsage: false },
    );
    assert.equal(lenses.length, 3);
    assert.ok(lenses.filter((l) => l.origin !== "estate_skill").length >= 2);
    assert.ok(lenses.filter((l) => l.origin === "estate_skill").length <= 1);
    assert.equal(new Set(lenses.map((l) => l.domain)).size, 3);
  } finally {
    if (prev === undefined) delete process.env.AMBITION_DIRECTORY_PATH;
    else process.env.AMBITION_DIRECTORY_PATH = prev;
    if (prevUsage === undefined) delete process.env.AMBITION_DIRECTORY_USAGE_PATH;
    else process.env.AMBITION_DIRECTORY_USAGE_PATH = prevUsage;
    NodeFS.rmSync(tmpUsage, { force: true });
  }
});

test("directoryDigest hot-reloads when directory.json changes on disk", () => {
  const prev = process.env.AMBITION_DIRECTORY_PATH;
  const tmpFile = NodePath.join(NodeOS.tmpdir(), `ambition-hot-${process.pid}.json`);
  try {
    const raw = JSON.parse(NodeFS.readFileSync(LIVE_DIR, "utf8"));
    NodeFS.writeFileSync(tmpFile, JSON.stringify(raw, null, 2));
    process.env.AMBITION_DIRECTORY_PATH = tmpFile;
    const d1 = directoryDigest();
    assert.notEqual(d1, "none");

    raw.updated_at = "2026-12-20";
    NodeFS.writeFileSync(tmpFile, JSON.stringify(raw, null, 2) + "\n// changed\n".replace("// changed\n", "  "));
    const future = new Date(Date.now() + 5000);
    NodeFS.utimesSync(tmpFile, future, future);
    const d2 = directoryDigest();
    assert.notEqual(d2, d1, "Expected directoryDigest to update immediately when file changes");
  } finally {
    if (prev === undefined) delete process.env.AMBITION_DIRECTORY_PATH;
    else process.env.AMBITION_DIRECTORY_PATH = prev;
    NodeFS.rmSync(tmpFile, { force: true });
  }
});

test("missing directory fails open gracefully without throwing", () => {
  const prev = process.env.AMBITION_DIRECTORY_PATH;
  try {
    process.env.AMBITION_DIRECTORY_PATH = "/tmp/nonexistent-ambition-directory-test.json";
    const { digest, lenses } = selectDirectoryLenses({ goal: "anything" }, { recordUsage: false });
    assert.equal(digest, "none");
    assert.deepEqual(lenses, []);
  } finally {
    if (prev === undefined) delete process.env.AMBITION_DIRECTORY_PATH;
    else process.env.AMBITION_DIRECTORY_PATH = prev;
  }
});

test("isBoundedExactDraft skips tiny exact edits and allows open-ended drafts", () => {
  assert.equal(isBoundedExactDraft("fix the typo in the submit button"), true);
  assert.equal(isBoundedExactDraft("run this prompt verbatim please"), true);
  assert.equal(isBoundedExactDraft("short"), true);
  assert.equal(
    isBoundedExactDraft(
      "Redesign our onboarding and backlog prioritization across every project so overlooked opportunities surface automatically.",
    ),
    false,
  );
});
