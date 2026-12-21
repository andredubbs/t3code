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
      CREATE TABLE orchestration_v2_projection_messages(thread_id,role,payload_json);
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
    assert.deepEqual(recentCompletions(db).map(r => r.run_id), ["recover"]);
    db.exec(`
      UPDATE orchestration_v2_projection_threads SET payload_json='{"createdBy":"agent","creationSource":"mcp"}' WHERE thread_id='c';
      INSERT INTO orchestration_v2_projection_messages VALUES
        ('c','user','{"createdBy":"user","creationSource":"mobile","runId":"agent"}');
    `);
    assert.deepEqual(recentCompletions(db).map(r => r.run_id), ["agent", "recover"]);
    db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('c',2,'worker','completed','2026-12-20')");
    assert.deepEqual(recentCompletions(db).map(r => r.run_id), ["recover"]);
    db.exec(`INSERT INTO orchestration_v2_projection_messages VALUES
        ('c','user','{"createdBy":"user","creationSource":"web","runId":"worker","senderThreadId":"peer"}')`);
    assert.deepEqual(recentCompletions(db).map(r => r.run_id), ["recover"]);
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

import { feedbackFor } from "./preload-entry.mjs";
import { preference, learnFromFollowups, prioritizeRecurringWork } from "./generate.mjs";

test("preloaded offers learn only from a matching human submission and a clear follow-up", () => {
  const sent = "Eliminate the manual review step from the pipeline.";
  const turn = (text, createdAt) => ({ role:"user", createdBy:"user", creationSource:"web", text, createdAt });
  const first = turn(sent, "2026-12-10");
  assert.deepEqual(feedbackFor([first], [sent]), []);
  assert.deepEqual(feedbackFor([first, turn("What time is it?", "2")], [sent]), []);
  assert.deepEqual(feedbackFor([first, turn("Nice!", "2")], ["another thread"]), []);
  assert.deepEqual(feedbackFor([first, {...turn("Nice!", "2"),scheduledTaskId:"job"}], [sent]), []);
  assert.equal(feedbackFor([first, turn("No, you missed the point", "2")], [sent])[0].corrected, true);
  assert.equal(feedbackFor([first, turn("That worked", "2")], [sent])[0].corrected, false);
});

test("prefer a validated strategy only on ties and back off on contrary recent outcomes", () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({
    at: String(100+i), kind: i%2 ? "eliminate" : "reuse", corrected: i%2 === 0,
    prompt: i%2 ? "Eliminate handoffs" : "Build a pipeline",
  }));
  assert.equal(preference(rows.slice(0,-1), "eliminate"), 0);
  assert.equal(preference(rows, "eliminate"), 1);
  assert.equal(preference(rows.map((r,i) => i<12 ? r : {...r, corrected:!r.corrected}), "eliminate"), 0);
  const a = {text:"Build the shared pipeline."}, b = {text:"Eliminate handoffs in the shared pipeline."};
  const input = {goal:"Let's continue!", originalGoal:"Fix the recurring faults across every site",turnKind:"continuation"};
  for(let i=0;i<15;i++) learnFromFollowups(rows.slice(0,2));
  assert.equal(prioritizeRecurringWork([a,b],input)[0],a);
  learnFromFollowups(rows);
  assert.equal(prioritizeRecurringWork([a,b],input)[0],b);
  const c = {text:"Build the shared pipeline across every project and demonstrate the next batch."};
  assert.equal(prioritizeRecurringWork([b,c],input)[0],c);
});

test("the shape of a probe is not a limit on the agent's response", () => {
  const probe = "Trace the cost of the one-line checks in the Claude probes. Strip the tool context and compare fresh requests.";
  assert.equal(validSuggestionReason(probe, false), null);
  assert.equal(validSuggestionReason(probe + " Give me a one-line reply.", false), "asksForBrevity");
});

import { exact } from "../../../packages/shared/src/assignmentSelection.ts";
test("voice interaction descriptions are not literal-output orders", () => {
  assert.equal(exact.test("I should just say what I want done and have the glasses route it."), false);
  assert.equal(exact.test("Just say yes."), true);
  assert.equal(exact.test("Please just reply with two words."), true);
});

import { completedAnswers } from "../../../packages/shared/src/strategicBrief.ts";
test("a quota notice preserves only the work interrupted on its own run", () => {
  const proof = { role: "assistant", id: "a", threadId: "t", runId: "r", text: "Repaired the timeline." };
  const notice = { ...proof, id: "b", text: "⚠ Individual quota reached. Resets in 2h." };
  const combined = completedAnswers([proof, notice]);
  assert.equal(combined.length, 1);
  assert.equal(combined[0].id, "b");
  assert.match(combined[0].text, /Repaired the timeline.*quota reached/s);
  assert.deepEqual(completedAnswers([proof, {...notice, runId:"new"}]).at(-1).text, notice.text);
  assert.deepEqual(completedAnswers([proof, {...notice, text:"Finished."}])[0].text, "Finished.");
});

test("slow or unusable work cannot win over a valid rewrite or stall the backup", async () => {
  const {firstUsableRewrite} = await import("./generate.mjs");
  const valid = {result:{result:edit}};
  let cancelled = false;
  const slow = signal => new Promise(resolve =>
    signal.addEventListener("abort", () => { cancelled = true; resolve(null); }));
  assert.equal(await firstUsableRewrite(input,slow,async()=>valid,undefined,1),valid);
  assert.ok(cancelled);
  assert.equal(await firstUsableRewrite(input,async()=>valid,async()=>assert.fail()),valid);
  assert.equal(await firstUsableRewrite(input,async()=>null,async()=>valid),valid);
  const late = async () => {
    await new Promise(resolve=>setTimeout(resolve,15));
    return valid;
  };
  assert.equal(await firstUsableRewrite(input,late,async()=>({result:{result:"NO_CHANGE"}}),undefined,1),valid);
  assert.equal(await firstUsableRewrite(input,late,async()=>{throw Error("quota");},undefined,1),valid);
});

test("busy preloading keeps recent offers, promotes visible and drops stale or already clicked work", async () => {
  const seen = [];
  const cache = previewRewrites(async data => {
    seen.push(data.draft);
    return {text:edit,consume(){}};
  });
  const item = draft => ({...input,draft});
  cache.enqueue(item("first"),()=>true);
  const started = cache.next(seat);
  cache.enqueue(item("stale"),()=>false);
  cache.enqueue(item("clicked"),()=>true);
  cache.enqueue(item("second"),()=>true);
  cache.enqueue(item("visible"),()=>true);
  cache.enqueue(item("visible"),()=>true,true);
  assert.equal(cache.next(seat),undefined);
  await started.work;
  assert.equal(await cache.take(item("clicked"), undefined,[seat]),null);
  await cache.next(seat).work;
  await cache.next(seat).work;
  assert.equal(cache.next(seat), undefined);
  assert.deepEqual(seen,["first","visible","second"]);
});

test("a failed preview can recover when the same offer becomes visible", async () => {
  let attempts = 0;
  const cache = previewRewrites(async () => {
    if (++attempts === 1) throw Error("Timeout");
    return { text: edit, consume() {} };
  });
  await cache.offer(input, seat);
  cache.enqueue(input, () => true, true);
  const retry = cache.next(seat);
  assert.ok(retry, "a timeout should not reserve the offer for ten minutes");
  await retry.work;
  assert.equal((await cache.take(input, undefined, [seat])).text, edit);
});

test("an expired preview can be prepared again through the normal queue", async () => {
  let now = 0;
  const cache = previewRewrites(async () => ({text: edit, consume() {}}), () => now);
  await cache.offer(input, seat);
  now += 610_000;
  cache.enqueue(input, () => true);
  assert.ok(cache.next(seat));
});

import { developed, developBrief } from "./generate.mjs";

test("a short server offer cannot satisfy a full desktop brief, including ordinary follow-ups", () => {
  const input = { goal: "Group the open reviews by issue and recover the missing outcomes." };
  const short = "Take the uncertain cases and check what actually reached each destination.";
  const paragraphs = [
    short, "Use external research to challenge our assumptions.",
    "Compare consumer observations against producer records.",
    "Refine the winner on an unseen case and carry the lesson into the next project.",
  ];
  assert.equal(developed(short, input), false);
  assert.equal(developed(paragraphs.join(" "), input), false);
  assert.equal(developed(paragraphs.join("\n\n"), input), true);
  assert.equal(developed(paragraphs.join("\n\n").replace("research", "reports"), input), false);
  assert.equal(developed(short, { goal: "Keep this to one sentence." }), true);
});

test("an aborted composer cannot start a new generation", async () => {
  const answer = await developBrief({ goal: "Improve my workflow" }, AbortSignal.abort());
  assert.deepEqual(answer, { text: "", options: [] });
});

import { evidenceBrief } from "./evidenceBrief.mjs";

test("cold report uses the actual effects, without guessing a topic or borrowing a peer's authority", () => {
  const input = {
    goal: "Trip sheet automation", advisory: true, report: true,
    result: "The edit triggered a recalculation on the Mac. The API write changed the same cell but did not recalculate the total.",
  };
  const brief = evidenceBrief(input);
  assert.match(brief, /recalculation on the Mac/);
  assert.match(brief, /did not recalculate the total/);
  assert.doesNotMatch(brief, /itinerary|flights|bookings|authorized/i);
  assert.equal(developed(brief, input), true);
  assert.equal(evidenceBrief({ ...input, result: "No evidence." }), "");
});

import { isWaitingOnHumanInput as awaitingChoice } from "./scope.mjs";
test("optional advice is different from a pending choice", () => {
  assert.equal(awaitingChoice("If you'd rather it never restart, turn the setting off. The checks are complete."), false);
  assert.equal(awaitingChoice("If you'd rather wait, let me know."), true);
  assert.equal(awaitingChoice("Which option do you prefer?"), true);
});
