import assert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { collectSendOutcomes } from "./evaluator.mjs";
import { qualifiesLocalOffer } from "./local-offer.mjs";
import { collectDetailedSendOutcomes } from "./optimizer.mjs";
import { isCorrection, openOutcomes, scoreSend } from "./outcome.mjs";

test("a correction is the person's own words, not a quote, a continuation or a new idea", () => {
  for (const text of [
    "fix it", "So let's fix it and make it far better", "What are you waiting on?", "Stop asking me",
    "It still doesn't open on my phone", "why are you using the old logo", "I hate the big text", "wtf is this?",
    "No, you missed the point", "Start over", "Adding another label to fix the labels is insane", "This has gotten lazy",
  ]) assert.equal(isCorrection(text), true, text);
  for (const text of [
    "continue", "Let's do it, go go go", "Nice, now do the same for the south greenhouse",
    "Give me a handover for this work", "Leave no stone unturned", "What else should we set up for the trip?",
    "Where is the seed list saved?",
    "[Assistant quote](t3-citation://v1/a?text=it+still+fails+fix+it) add this one to the map too",
  ]) assert.equal(isCorrection(text), false, text);
});

const nextRun = { id: "r2", ordinal: 2, status: "completed", userMessageId: "m2", completedAt: "2026-12-01T10:00:00Z" };
const base = {
  editRatio: 0, nextRun, runs: [{ id: "r1", ordinal: 1 }, nextRun, { id: "r3", ordinal: 3 }],
  humanMessages: [{ id: "m2", runId: "r2", text: "the sent suggestion" }, { id: "m3", runId: "r3", text: "Great, next the map" }],
  settledAt: null, advisory: false, isOffer: () => false, delivered: () => true, now: Date.parse("2026-12-01T11:00:00Z"),
};
const reply = (text, runId = "r3") => ({ humanMessages: [base.humanMessages[0], { id: "m3", runId, text }] });

test("full marks need a delivered result that nobody had to correct", () => {
  const reward = (change) => scoreSend({ ...base, ...change })?.reward ?? null;
  assert.equal(reward({}), 1);
  assert.equal(reward({ delivered: () => false }), 0.5);
  assert.equal(reward(reply("That still doesn't work, fix it")), 0.25);
  assert.equal(reward({ ...reply("That still doesn't work, fix it"), delivered: () => false }), 0);
  assert.equal(reward(reply("Stop, wrong folder", "r2")), 0.25, "steering mid-run is a correction");
  assert.equal(reward({ ...reply("Fix the still broken import"), isOffer: () => true }), 1, "sending the next suggestion is not a complaint");
  assert.equal(reward({ delivered: () => false, advisory: true }), 1, "a question is delivered by its answer");
  assert.equal(reward({ editRatio: 0.9 }), 0);
  assert.equal(scoreSend({ ...base, editRatio: 0.9 }).sent, false);
});

test("missing evidence is left out instead of being counted as success or failure", () => {
  const open = { humanMessages: [base.humanMessages[0]] };
  assert.equal(scoreSend({ ...base, ...open }), null);
  assert.equal(scoreSend({ ...base, ...open, settledAt: "2026-12-01T10:30:00Z" }).won, true);
  assert.equal(scoreSend({ ...base, ...open, now: Date.parse("2026-12-03T10:00:00Z") }).won, true);
  for (const status of ["running", "failed", "cancelled", "interrupted"]) {
    assert.equal(scoreSend({ ...base, nextRun: { ...nextRun, status } }), null);
  }
});

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-outcome-"));
  const db = new DatabaseSync(NodePath.join(root, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, type TEXT, status TEXT, payload_json TEXT);
  `);
  return { root, db };
}
const item = (db, runId, type, payload = {}, status = "completed") =>
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?)").run(runId, type, status, JSON.stringify(payload));

test("delivery means something was saved, in a file, the repo or an app", () => {
  const { root, db } = fixture();
  try {
    item(db, "file", "file_change");
    item(db, "failed", "file_change", {}, "failed");
    item(db, "commit", "command_execution", { input: "cd app && git commit -m done" });
    item(db, "read", "command_execution", { input: "git status && cat notes" });
    item(db, "pr", "dynamic_tool", { toolName: "t3-code.pull_request_create" });
    item(db, "sheet", "dynamic_tool", { toolName: "codex_apps.google_drive.batch_update_spreadsheet" });
    item(db, "linear", "dynamic_tool", { toolName: "mcp__claude_ai_Linear__PostComment" });
    item(db, "lookup", "dynamic_tool", { toolName: "mcp__claude_ai_Notion__notion-fetch" });
    item(db, "own", "dynamic_tool", { toolName: "mcp__t3-code__t3_thread_update" });
    item(db, "own", "dynamic_tool", { toolName: "t3-code.t3_offer_assignment" });
    const delivered = openOutcomes(db);
    for (const id of ["file", "commit", "pr", "sheet", "linear"]) assert.equal(delivered(id), true, id);
    for (const id of ["failed", "read", "lookup", "own", "none"]) assert.equal(delivered(id), false, id);
  } finally { db.close(); NodeFS.rmSync(root, { recursive: true, force: true }); }
});

test("both collectors read the same outcome from a real thread", () => {
  const { root, db } = fixture();
  try {
    const tid = "t1";
    const offer = "Print the tray labels in the order the greenhouse benches are laid out and save the sheet.";
    const said = ["Label the seed trays", offer, "Those are still wrong, fix it", "Thanks"];
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,NULL,NULL,'{}')").run(tid);
    said.forEach((text, i) => {
      const n = i + 1;
      const at = `2026-12-01T1${n}:00:00Z`;
      db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?)").run(tid, n,
        JSON.stringify({ id: `r${n}`, ordinal: n, status: "completed", providerInstanceId: "codex", userMessageId: `m${n}`, completedAt: at }));
      db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?,'user',?,?)").run(tid, at,
        JSON.stringify({ id: `m${n}`, runId: `r${n}`, role: "user", createdBy: "user", creationSource: "web", text, createdAt: at }));
    });
    item(db, "r2", "file_change");
    const sha = (s) => NodeCrypto.createHash("sha256").update(s).digest("hex");
    NodeFS.mkdirSync(NodePath.join(root, "composer-opportunities"));
    NodeFS.writeFileSync(NodePath.join(root, "composer-opportunities", sha(tid)),
      JSON.stringify({ history: [{ key: sha(JSON.stringify([tid, "r1", "codex"])), text: offer }] }));
    for (const collect of [collectSendOutcomes, collectDetailedSendOutcomes]) {
      const [record, ...rest] = collect(root, { metaPath: NodePath.join(root, "none.json") });
      assert.equal(rest.length, 0);
      assert.deepEqual([record.sent, record.delivered, record.corrected, record.won, record.reward], [true, true, true, false, 0.25]);
      assert.ok(!JSON.stringify(record).includes("tray"), "no text in the record");
    }
  } finally { db.close(); NodeFS.rmSync(root, { recursive: true, force: true }); }
});

test("an offer is never judged on vocabulary or paragraphs, only on a dropped direction", () => {
  const input = { goal: "Redesign how our agents label trays across the estate." };
  assert.equal(qualifiesLocalOffer("Label tomorrow's trays from the bench map and show me the first printed sheet.", input), true);
  const dropped = { goal: "Drop it, no dashboard. I want the labels printed." };
  assert.equal(qualifiesLocalOffer("Add a dashboard for the tray labels.", dropped), false);
});
