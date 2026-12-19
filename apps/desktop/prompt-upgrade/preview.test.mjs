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
    assert.equal(recentCompletions(db, "2026-12-20").length, 1);
    db.exec(`UPDATE orchestration_v2_projection_threads SET payload_json='{"createdBy":"user","settledAt":"2026-12-19"}' WHERE thread_id='a'`);
    assert.deepEqual(recentCompletions(db, "2026-12-20"), []);
  } finally { db.close(); }
});

import { addedRestriction, switchesObjective } from "./client-guard.mjs";
import { validSuggestionReason, withinScopeReason } from "./scope.mjs";
import { evaluateSuggestionQuality } from "../../../packages/shared/src/suggestionQualityGate.ts";

test("the storage goal outranks a role change even when the alternative cites exact figures", () => {
  const ctx = {
    goal: "Would I still have a storage problem on the Air without swap? I need room for a build.",
    originalGoal: "I need storage to stop being a constant emergency and stay comfortable without manual cleanup.",
    reply: "The Air still loses storage to recall. Swap takes 17 GiB. The Pro has 48 GB of memory.",
  };
  const detour = "Could I use the Air as my everyday laptop and let the 48 GB Pro do the heavy lifting? Estimate how much of the 17 GiB swap that saves.";
  const repair = "What keeps refilling storage on the Air after each cleanup? Separate swap from persistent recall growth and measure the free space after a real build.";
  for (const text of [detour, detour + " Advice only."]) {

    assert.ok(evaluateSuggestionQuality(text, ctx).reasons.includes("switches_objective"));
    assert.ok(validSuggestionReason(text, true, ctx));
  }
  assert.deepEqual(evaluateSuggestionQuality(repair, ctx).reasons, []);
  assert.equal(validSuggestionReason(repair, true, ctx), null);
  assert.equal(switchesObjective(detour, "Help me choose an everyday laptop.", ctx.originalGoal), false);
  assert.equal(switchesObjective("Should we switch roles between the teams? Walk through a typical day.",
    "How can we resolve the dispatch backlog?", "The dispatch backlog is growing."), true);
});

test("a prior report cannot turn a question or implementation into a blanket hold", () => {
  const restriction = "Advice only. Use the existing evidence and keep any checks read-only. Don’t delete, move, reconfigure or change anything.";
  const result = "What will keep the storage budget stable across builds? " + restriction;
  assert.equal(withinScopeReason("Fix the recurring storage issue.", result, restriction), "added_restriction");
  assert.equal(addedRestriction(result, "Why is storage running out?"), true);
  assert.equal(addedRestriction(result, restriction), false);
  assert.equal(addedRestriction("Find why the read-only filesystem rejects writes."), false);
});

test("a pre-build checklist for a batch cannot replace delivery of a recurring workflow", () => {
  const goal = "Continue the unfinished work through to completion.";
  const ctx = { goal, reply: "9 Yield-1218 icons are staged. Old tags can mask newer fixes on main." };
  const handoff = "Recommend which of the 9 Yield-1218 icons should replace the existing versions. Tell me whether to use old tags or main. Give a short pre-build check.";
  const better = "Make the release flow verify icons and current fixes together across all apps. Compare the 9 Yield-1218 icons with the builds and prove a stale tag cannot hide newer fixes on main in the next batch.";
  assert.equal(validSuggestionReason(handoff, false, ctx), "isolated_batch");
  assert.ok(evaluateSuggestionQuality(handoff, ctx).reasons.includes("isolated_batch"));
  assert.equal(validSuggestionReason(better, false, ctx), null);
  assert.deepEqual(evaluateSuggestionQuality(better, ctx).reasons, []);
});
