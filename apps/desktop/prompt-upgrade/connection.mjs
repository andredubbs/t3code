// Only reviewed, transferable methods have public wording. No foreign title,
// message, URL or catalog prose goes into a draft, model input or event log.
import { open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { observations } from "./evidenceBrief.mjs";

const methods = [
  {
    id: "model-quality:canton-and-routing",
    proof: /matched .*verdicts|privacy.stripped eval receipts/i,
    outcome: /suggestions?|suggested prompts?|preloaded prompts?|recommendations?|project ideas|propose an assignment/i,
    barrier: /correct\w*|feedback|clicks?|accept\w*|ignore\w*|rejected|learn\w*|pursue|ambiti\w*/i,
    evidence: /suggestions?|prompts?|recommend\w*|commission\w*|feedback|composer/i,
    already: /leave.one.(?:product|project).out|hold (?:out|back) (?:an? |one )?(?:entire |whole )?(?:product|project)|withhold (?:an? |one )?(?:entire |whole )?(?:product|project)/i,
    label: "Learn across projects",
    reason: "A shared review process can now compare outcomes across products without pooling their content.",
    opening: "I want a correction I make in one project to spare me the same intervention in another, without making every project sound alike.",
    idea: "Borrow the way model reviews pair an initial verdict with what happened after the repair. Pair each proposed assignment with what I eventually used, redirected or abandoned. Keep the words in their original project. Compare only approved, anonymous counts of which kinds of decisions held up.",
    research: "Use the external Research Loop to study how recommender teams handle delayed rewards and how statisticians decide when evidence can be pooled. Look for the conditions where pooling quietly makes the smallest group worse.",
    trial: "Hold out one entire project. Compare the best suggestion from its conversation alone with one informed by the other projects. Hide the source and my next reply. Give the second version credit only when it removes a correction or makes something possible I actually pursue. Silence is unknown.",
    repeat: "Hill-climb on the cases where the transfer hurt. Reverse a preference and rerun the comparison. Keep the improvement only where it still helps, and let the next suggestion in that project show what changed.",
  },
  {
    id: "idle-compute:receipt",
    proof: /adapter live|ranking|unseen.task replay/i,
    outcome: /\b(?:search(?:ing|es)?|retriev\w*|ranking|find\w* (?:the |a )?(?:right|best|relevant|overlooked))\b/i,
    barrier: /frontier|expensive|waste\w*|repeated|costly|latency|too slow|unnecessary calls/i,
    evidence: /rank\w*|retriev\w*|candidate\w*|routing|search|expensive|frontier/i,
    already: /learned shortlist|rank fusion|hybrid retriev\w*|reciprocal rank/i,
    label: "Skip a repeated search",
    reason: "A learned ranking method has been exercised on unseen tasks. Whether it can remove expensive work here is open.",
    opening: "I want the next agent to recognize when we already have the ingredients for a good answer before it starts another expensive search.",
    idea: "Borrow the learned shortlist from our routing work. On the next real request, have it rank only the material already available to that project. Keep the expensive search as a blind challenger. Find the earliest point where we could skip it without losing the one result that would change the decision.",
    research: "Use the external Research Loop to investigate two-stage retrieval and selective prediction. Look for primary evaluations where a fast shortlist threw away the best answer before a stronger model ever saw it.",
    trial: "Compare the current search, a learned shortlist and an independent route for unfamiliar requests on the same cases. Count expensive calls actually avoided, useful discoveries lost and minutes until I can use the answer. Include the cost of preparing the shortlist.",
    repeat: "Hill-climb on the misses, then try an unseen project. Withdraw the top source on a second cycle. The agent should widen the search on its own when the remaining evidence no longer supports the decision.",
  },
  {
    id: "shared-monorepo:guide-ui-150",
    proof: /live browser checks|keyboard review/i,
    outcome: /review (?:queue|flow|screen|workflow)|triage|work through|reviewing/i,
    barrier: /reopen|repetitive|click\w*|one by one|lost my place|manual\w*|back and forth/i,
    evidence: /review|queue|triage|keyboard|rows|items/i,
    already: /keyboard review|resume at the first|next undecided/i,
    label: "Resume at the next decision",
    reason: "Shared keyboard review is in use across products, so we can test whether returning to a queue can take less work.",
    opening: "I want to come back to a crowded review queue after a week away and make my next meaningful decision without rereading everything I already settled.",
    idea: "Borrow the keyboard review flow that already works across our apps. Separate what changed since my last decision from what merely moved in the list. Let me handle a whole run of equivalent cases together, with an immediate way to undo a bad grouping.",
    research: "Use the external Research Loop to study how editors resume interrupted work and how review tools surface exceptions. Find the strongest evidence that grouping similar decisions leads people to miss an important difference.",
    trial: "Compare resuming at the last row, returning to the next undecided item and reopening only decisions whose evidence changed. Give each the same interrupted session and count rereading, errors and time to the first useful decision.",
    repeat: "Hill-climb on the exceptions. Try the winner on an unseen queue, then change one dependency and return again. Only the affected decisions should need my attention. Keep every existing approval boundary.",
  },
];

const narrow = /\b(?:just rename|briefly|one sentence|only change|no (?:external )?research|offline only|do not browse|no web|this project only|no cross.project|do not (?:share|combine)|keep (?:it|this) short|stay within|separate projects)\b/i;
const estate = /\b(?:our estate|across (?:the )?estate|estate.work|T3 (?:Code|composer|threads?)|our (?:agents|apps|projects)|cross.project|across (?:our |all |multiple )?(?:products|projects|apps|threads))\b/i;
function candidates(input, baseline) {
  if (!baseline || input.advisory || input.report || input.turnKind === "failed_run") return [];
  // Explicit human scope and a current barrier are both necessary.
  const goal = input.goal ?? "";
  if (!estate.test(goal) || narrow.test(goal) || narrow.test(input.originalGoal ?? "") || /\b(?:isolated|exclude other|only this|no outside|do not use other)\b/i.test(goal)) return [];
  const objective = goal.split(/(?<=[.!?])\s+|\n/)[0].slice(0, 300);
  const seen = [baseline, goal, ...(input.threadArc ?? []).map(m => m.text), ...(input.priorSuggestions ?? []), input.result].join("\n");
  return methods.filter(m => m.outcome.test(objective) && m.barrier.test(goal) &&
    m.evidence.test(input.result) && !m.already.test(seen) && !seen.includes(m.opening));
}

function live(row, now) {
  const age = now - Date.parse(row?.observed_at);
  return row?.stage === "in_use" && row.raw_stage === "in_use" &&
    row.gate_reason === "verified_live" && row.eligible_to_use_now === true &&
    row.authority === "coordinator" && !row.needs_owner && row.consumers_live > 0 &&
    row.blocked_by?.length === 0 && row.reopened_dependencies?.length === 0 &&
    row.destination_check_result?.ok !== false && row.fingerprint &&
    age >= 0 && age < Math.min(24, row.stale_after_hours) * 3600000;
}

export function connection(input, baseline, catalog, now = Date.now()) {
  if (catalog?.schema !== "estate-work.capability-changes/v2" || !Array.isArray(catalog.items)) return;
  const age = now - Date.parse(catalog.observed_at);
  if (!(age >= 0 && age < 86400000)) return;
  const fresh = catalog.items.filter(r => live(r, now));
  for (const m of candidates(input, baseline)) {
    const row = fresh.find(r => r.id === m.id);
    if (!row || typeof row.evidence !== "string" || !m.proof.test(row.evidence) || !Array.isArray(row.required_tracks) ||
        !row.required_tracks.length || !row.required_tracks.every(id => fresh.some(r => r.track_id === id))) continue;
    const fact = observations(input.result).find(s => m.evidence.test(s) && /\d|now|found|verified|available|ready|used|works|learned|built|installed/i.test(s));
    if (!fact || /\b(?:no longer|failed|unavailable|unverified|not yet|doesn.t|cannot|couldn.t)\b/i.test(fact)) continue;
    const text = [m.opening, "Your report says “" + fact.replace(/[“”]/g, "'") + "” " + m.idea,
      m.research, m.trial, m.repeat + " Keep private material local and respect all existing holds."].join("\n\n");
    return { text, label: m.label, reason: m.reason, move: "reframe_decision" };
  }
}

// Read the small local projection only on a qualifying visible turn. Recheck
// on each request. No polling, rollout changes, database scan or new job.
export async function compareConnection(input, baseline) {
  if (!candidates(input, baseline).length) return;
  const path = join(homedir(), ".local/state/estate-work/capability-changes.json");
  let file;
  try {
    const meta = await lstat(path);
    if (!meta.isFile() || meta.uid !== process.getuid() || meta.mode & 0o022 || meta.size > 512000) return;
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (info.ino !== meta.ino || info.dev !== meta.dev || info.size !== meta.size) return;
    return connection(input, baseline, JSON.parse(await file.readFile("utf8")));
  } catch { return; }
  finally { await file?.close().catch(() => {}); }
}
