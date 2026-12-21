import { researchPlan, projection } from "./research.mjs";
import { mkdtempSync, writeFileSync, renameSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";
import assert from "node:assert/strict";
import { emptyUpgrade } from "./preload-entry.mjs";
import { connection } from "./connection.mjs";
import { evidenceBrief } from "./evidenceBrief.mjs";

const now = Date.parse("2026-12-20T12:00:00Z");
const observed_at = new Date(now - 1000).toISOString();
const input = {
  goal: "Make T3 composer suggestions learn from my corrections across projects.",
  result: "The composer now shows three suggestions for each completed turn. Readers still have to give the same feedback twice.",
};
const baseline = "Make T3 composer suggestions reflect my corrections. Compare them with previously accepted messages in this conversation.";
const row = {
  stage: "in_use", raw_stage: "in_use", gate_reason: "verified_live", eligible_to_use_now: true,
  authority: "coordinator", consumers_live: 2, blocked_by: [], reopened_dependencies: [],
  observed_at, fingerprint: "v1", stale_after_hours: 12, id: "model-quality:canton-and-routing",
  track_id: "model-quality", required_tracks: ["shared-monorepo", "model-quality"],
  evidence: "PRIVATE_OTHER_PROJECT has matched review verdicts.",
};
const shared = { ...row, id: "shared-monorepo:guide-ui-150", track_id: "shared-monorepo",
  required_tracks: ["shared-monorepo"], evidence: "keyboard review" };
const catalog = {schema:"estate-work.capability-changes/v2", observed_at, items:[row,shared]};
const suggest = (changes = {}, data = catalog, text = baseline) =>
  connection({ ...input, ...changes }, text, data, now);

test("the option uses local evidence without copying donor content or repeating a baseline idea", () => {
  const first = suggest();
  assert.equal(first.label, "Learn across projects");
  assert.match(first.text, /shows three suggestions/);
  assert.match(first.text, /external Research Loop/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_OTHER_PROJECT|canton-and-routing/);
  assert.equal(suggest({}, catalog, "Hold out an entire project and measure this."), undefined);
  assert.equal(suggest({priorSuggestions: [first.text]}), undefined);
  assert.equal(suggest({}, catalog, ""), undefined);
});

test("a reopened dependency, stale evidence or withdrawn use removes the option", () => {
  for (const change of [
    {reopened_dependencies:["model-quality"]}, {eligible_to_use_now:false}, {consumers_live:0},
    {destination_check_result:{ok:false}}, {observed_at:"2026-12-19T18:00:00Z"},
    {blocked_by:["pause"]}, {needs_owner:true}, {stage:"pending"}, {evidence:"unrelated"},
  ]) assert.equal(suggest({}, {...catalog,items:[{...row,...change},shared]}), undefined);
  assert.equal(suggest({}, {...catalog,items:[row]}), undefined);
  assert.equal(suggest({}, {...catalog,observed_at:"2026-12-18T12:00:00Z"}), undefined);
  assert.equal(suggest().label, "Learn across projects");
});

test("a passing resemblance, narrowed scope or advisory turn stays local", () => {
  for (const change of [
    {goal:"Improve the research browser across projects. It also feeds T3 suggestions and feedback."},
    {goal:"Improve feedback on suggestions for this project only."},
    {goal:input.goal + " No cross-project comparisons."},
    {originalGoal:"Do not share material with other projects."},
    {goal:"Make our agents generate suggestions."},
    {result:"The composer is no longer available for suggestions."},
    {report:true},{advisory:true},{turnKind:"failed_run"},
  ]) assert.equal(suggest(change), undefined);
});
test("different constraints require different evidence", () => {
  const queue = { goal:"Help me triage the review queue across our apps without repetitive clicks.",
    result:"The review queue now has a stable ordering across devices." };
  assert.equal(suggest(queue).label,"Resume at the next decision");
  const search = { goal:"Make search across projects less expensive.",
    result:"Search now returns ranked candidates from every eligible source." };
  assert.equal(suggest(search),undefined);
  const retrieval = {...row, id:"idle-compute:receipt", evidence:"unseen-task replay"};
  assert.equal(suggest(search,{...catalog,items:[...catalog.items,retrieval]}).label,"Skip a repeated search");
});
test("local advisory drafts keep the actual evidence in the question", () => {
  const proposal = evidenceBrief({...input, report:true, advisory:true});
  assert.match(proposal,/^How .*shows three suggestions/);
  assert.match(proposal,/Keep this as a proposal/);
  assert.equal(evidenceBrief({...input, goal:"No research"}),"");
});

test("empty Upgrade works from the submitted pair only, with boundaries intact", () => {
  const request = {role:"user", text:input.goal};
  const report = {role:"assistant", text:input.result};
  const local = emptyUpgrade([request,report]);
  assert.match(local.text,/shows three suggestions/);
  assert.match(local.text,/Research Loop/);
  assert.equal(emptyUpgrade([request,report,request]),undefined);
  assert.equal(emptyUpgrade([report]),undefined);
  for (const text of ["Stop.", "No external research.", "Just rename the list."]) {
    assert.equal(emptyUpgrade([{role:"user", text}, report]), undefined);
  }
  const advisory = emptyUpgrade([{role:"user",text:"How should we improve the composer suggestions?"},report]);
  assert.match(advisory.text,/Keep this as a proposal/);
});

test("research needs a purpose and evidence, respects corrections and suppresses repetition", () => {
  const ids = new Set(["outside:hofmann-online-interleaving","outside:kittur-purpose-mechanism"]);
  const focused = {...input, quotedFeedback:["We need to discover overlooked ideas."]};
  assert.match(researchPlan(focused,ids)[0].source,/analogy mining/);
  const first = researchPlan(input,ids)[0];
  assert.match(first.source,/interleaved/);
  assert.deepEqual(researchPlan({...input,result:"The devices have been updated."},ids),[]);
  assert.deepEqual(researchPlan({...input,priorSuggestions:[first.question]},ids),[]);
  assert.deepEqual(researchPlan({...input,originalGoal:"No external research."},ids),[]);
  assert.deepEqual(researchPlan(focused,new Set()),[]);
  const draft = evidenceBrief(input,"",first);
  assert.match(draft,/actual|choice/);
  assert.ok(draft.includes(first.question) && draft.includes(first.trial));
  assert.equal(evidenceBrief({...input,quotedFeedback:["No web."]}),"");
});

test("a competitive conversation draft wins a tie and a tracking request does not become deployment", () => {
  const strong = "Compare suggestions blind across projects. Change a preference on an unseen case. Count corrections and eliminate repeat interventions.";
  assert.equal(suggest({},catalog,strong),undefined);
  const replay = {...shared,id:"shared-monorepo:rappel-auto-proof",evidence:"post-deploy action verified"};
  const data = {...catalog,items:[replay]};
  const request = {goal:"Make the rollout work across our apps despite stale clients.",
    result:"The installed client now shows the latest version in one workspace."};
  assert.equal(suggest(request,data).label,"Recover only the missed destinations");
  assert.equal(suggest({...request,goal:"Track every thread across our apps, including stale ones."},data),undefined);
  assert.equal(suggest({threadArc:[{role:"user",text:"No cross-project work."}]}),undefined);
});

test("warming reads no private directory fields into a prompt and invalidates on replacement", t => {
  const dir = mkdtempSync(join(tmpdir(),"opportunity-test-"));
  const file = join(dir,"directory");
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  writeFileSync(file,JSON.stringify([{id:"outside:hofmann-online-interleaving",text:"FOREIGN"}]));
  const feed = projection(file, rows => new Set(rows.map(r=>r.id)));
  const stop = feed.prime();
  t.after(stop);
  const plans = researchPlan(input,feed.read());
  assert.equal(plans.length,1);
  assert.doesNotMatch(JSON.stringify(plans),/FOREIGN/);
  writeFileSync(file+".next","[]");
  renameSync(file+".next",file);
  assert.deepEqual(researchPlan(input,feed.read()),[]);
  writeFileSync(file,"{");
  assert.equal(feed.read(),undefined);
  renameSync(file,file+".old");
  symlinkSync(file+".old",file);
  assert.equal(feed.read(),undefined);
});

test("a clipped report can support an upgrade when its one observation matches the request", () => {
  const result = "The composer suggestions now reflect corrections made to earlier drafts.";
  const idea = researchPlan({...input,result}, new Set(["outside:hofmann-online-interleaving"]))[0];
  assert.ok(idea);
  const brief = evidenceBrief({...input,result},"",idea);
  assert.ok(brief.startsWith(result));
  assert.equal(brief.split(result).length,2);
  assert.equal(evidenceBrief({...input,result}),"");
  assert.equal(evidenceBrief({...input,result:"The foreign material arrived at the regional depot."},"",idea),"");
});

test("old quoted recaps cannot come back through a comparison or upgrade", async () => {
  const {canned} = await import("./preload-entry.mjs");
  for (const s of ["How should we act on your finding that the job failed?", "You wrote a report", "You said it was working"]) assert.ok(canned(s));
  assert.equal(canned("When I shut the lid I want the next Mac to find the export."), false);
});

test("open draft upgrades preserve exact and narrow requests", async () => {
  const {openUpgrade} = await import("./generate.mjs");
  assert.ok(openUpgrade("Design a reusable way of handing off unfinished artwork."));
  assert.ok(openUpgrade("Help me improve this idea.", true));
  for (const draft of ["Just rename the project.", "Only fix the grammar.", "Build it exactly as written.", "No external research."]) assert.equal(openUpgrade(draft,true),false);
});

test("notification settings are evidence but automated notifications are not", async () => {
  const {observations} = await import("./evidenceBrief.mjs");
  const fact = "Notification Center and Banners are tracked separately for each app.";
  assert.deepEqual(observations(fact),[fact]);
  assert.deepEqual(observations("That notification is the previous job finishing after a timeout."),[]);
});
