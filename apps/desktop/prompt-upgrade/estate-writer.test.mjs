import assert from "node:assert/strict";
import test from "node:test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRIEF_INSTRUCTIONS, ROUTES, buildContext, clean, complete, serialize } from "./estate-writer.mjs";

const answer = "I want every machine to pick up the next job on its own. ".repeat(8).trim();

test("the writer's introduction is not part of the message", () => {
  const wrapped = "Here's the draft for your composer. It's saved in the plan artifact. Nothing has been sent.\n\n---\n\n" + answer;
  assert.equal(clean(wrapped), answer);
  assert.equal(clean("```\n" + answer + "\n```"), answer);
  // A rule inside a real message stays.
  const ruled = answer + "\n\n---\n\nThen the second round.";
  assert.equal(clean(ruled), ruled);
});

test("only frontier models write unprompted, and an unanswered seat passes on", async () => {
  assert.ok(ROUTES.every((r) => /claude-opus|gemini-4/.test(r.model)), "no small or metered writer");
  const tried = [];
  const routes = ["a", "b"].map((name) => ({ name, model: name, call: async () => {
    tried.push(name);
    return name === "a" ? "Quota reached." : answer;
  } }));
  assert.deepEqual(await complete("x", { routes }), { text: answer, backend: "b" });
  assert.deepEqual(tried, ["a", "b"]);
  assert.match(BRIEF_INSTRUCTIONS, /Never a nudge/);
  // A plan file and a request for approval is not the message.
  const planned = 'I wrote a short plan in [idea.md](file:///tmp/brain/idea.md). ' + 'x'.repeat(220) + ' Reply "approve".';
  const agent = [{ name: "a", model: "a", call: async () => planned }, { name: "b", model: "b", call: async () => answer }];
  assert.equal((await complete("x", { routes: agent })).backend, "b");
});

test("the evidence spans other threads and carries no secrets or local-only threads", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "estate-writer-"));
  const db = new DatabaseSync(NodePath.join(root, "statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, payload_json TEXT);`);
  const at = new Date().toISOString();
  const thread = (id, title) => db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, ?, ?)")
    .run(id, at, JSON.stringify({ id, title }));
  const say = (id, text, role = "user") => db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 0, ?, ?)")
    .run(id, role, at, JSON.stringify({ role, createdBy: role === "user" ? "user" : "agent", text, runId: "r1" }));
  try {
    thread("here", "This thread");
    thread("there", "Landing speed");
    thread("private", "Kept here");
    say("here", "Make the queue pick up work by itself.\napi_key: sk-abcdefghijklmnopqrstuvwxyz");
    say("here", "The queue runs.\n\n```next-prompt\nCheck it.\n```", "assistant");
    say("there", "Landing still takes an hour and I keep waiting on it.");
    say("private", "Keep this conversation local. The numbers are in my notebook.");
    const context = buildContext(db, root, "here");
    const sent = serialize(context);
    assert.match(sent, /Landing speed/);
    assert.match(sent, /pick up work by itself/);
    assert.doesNotMatch(sent, /sk-abcdefghij/);
    assert.doesNotMatch(sent, /notebook/);
    assert.doesNotMatch(context.thisThread.latestAnswer, /next-prompt/);
  } finally {
    db.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
