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
const baseline = evidenceBrief(input);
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
