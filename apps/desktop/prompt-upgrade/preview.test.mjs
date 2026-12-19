import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { previewRewrites } from "./generate.mjs";
import { previewInput, recentCompletions } from "./preload-entry.mjs";

const seat = { id: "subscription" };
const input = {
  draft: "Make it easy to resume my knitting after several weeks.",
  history: [{ role: "user", text: "I lose my row in the sweater pattern." }],
};
const edit = "Open the sweater pattern on the row I left unfinished and show the next stitch. Verify that the position survives closing the journal.";

test("an early click joins the full rewrite and Upgrade again gets a new perspective", async () => {
  let finish;
  let consumed = 0;
  const previews = previewRewrites(async (data, method) => {
    assert.deepEqual(data, input);
    assert.equal(method, "rewrite");
    await new Promise(resolve => { finish = resolve; });
    return { text: edit, consume: () => consumed++ };
  });
  const work = previews.offer(input, seat);
  assert.equal(previews.offer(input, seat), undefined);
  const click = previews.take(input, undefined, [seat]);
  finish();
  await work;
  assert.equal((await click).text, edit);
  assert.equal(consumed, 1);
  assert.equal(await previews.take(input, undefined, [seat]), null);
});

test("the cached brief cannot cross a history, edit, provider or expiry boundary", async () => {
  let now = 0;
  const previews = previewRewrites(async () => ({ text: edit, consume() {} }), () => now);
  await previews.offer(input, seat);
  for (const changed of [{ ...input, draft: input.draft + " Today." },
    { ...input, history: [] }, { ...input, history: [{ ...input.history[0], role: "assistant" }] }]) {
    assert.equal(await previews.take(changed, undefined, [seat]), null);
  }
  assert.equal(await previews.take(input, undefined, []), null);
  assert.equal((await previews.take(input, undefined, [seat])).text, edit);
  now += 610000;
  await previews.offer(input, seat);
  now += 610000;
  assert.equal(await previews.take(input, undefined, [seat]), null);
});

test("private conversations and rejected or failed edits leave normal Upgrade available", async () => {
  assert.equal(previewInput(input.draft, [
    { role: "user", createdBy: "user", text: "Keep this thread local only. No cloud models." }
  ]), undefined);
  for (const generate of [
    async () => { throw Error("unavailable"); },
    async () => ({ text: "NO_CHANGE", consume() { assert.fail(); } }),
    async () => ({ text: edit, scopeRejection: "scope", consume() { assert.fail(); } }),
  ]) {
    const previews = previewRewrites(generate);
    await previews.offer(input, seat);
    assert.equal(await previews.take(input, undefined, [seat]), null);
  }
});

test("restart recovery chooses the latest completed human turn even with an orphaned queue item", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads(thread_id,updated_at,deleted_at,archived_at,payload_json);
      CREATE TABLE orchestration_v2_projection_runs(thread_id,ordinal,run_id,status,completed_at);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('a','2026-12-19',null,null,'{"createdBy":"user"}'),
        ('b','2026-12-19',null,null,'{"createdBy":"user"}'),
        ('c','2026-12-19',null,null,'{"createdBy":"agent"}');
      INSERT INTO orchestration_v2_projection_runs VALUES
        ('a',5,'old','queued',null),('a',7,'recover','completed','2026-12-19'),
        ('b',1,'obsolete','completed','2026-12-19'),('b',2,'new','running',null),
        ('c',1,'agent','completed','2026-12-19');
    `);
    assert.deepEqual(recentCompletions(db, "2026-12-18").map(r => r.run_id), ["recover"]);
    assert.deepEqual(recentCompletions(db, "2026-12-20"), []);
  } finally { db.close(); }
});
