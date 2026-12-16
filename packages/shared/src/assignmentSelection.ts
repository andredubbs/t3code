import { evidenceOptions, isContinuation } from "./assignmentEvidence.ts";
import {
  echoes,
  existingMove,
  generatorInstructions as meta,
  gap,
  pressure,
  privateText,
  stop,
  turnContext,
} from "./strategicBrief.ts";

export type Assignment = {
  readonly text: string;
  readonly label: string;
  readonly source: string;
  readonly reason: string;
  readonly score: number;
};

const research = {
  trial: [
    "https://aclanthology.org/2020.acl-main.442/",
    "CheckList separates a target behavior from cases where changing the input should leave the result alone.",
  ],
  cost: [
    "https://sre.google/sre-book/eliminating-toil/",
    "Google SRE treats manual effort that grows with demand as a reason to redesign the process.",
  ],
  service: [
    "https://www.gov.uk/service-manual/service-standard/point-2-solve-a-whole-problem",
    "The UK Service Manual follows the whole task across organizational boundaries.",
  ],
  initiative: [
    "https://www.microsoft.com/en-us/research/wp-content/uploads/2016/11/chi99horvitz.pdf",
    "Horvitz weighs the benefit of help against the cost of acting on a mistaken guess.",
  ],
  local: [
    "https://www.inkandswitch.com/essay/local-first/",
    "Local-first software keeps work usable offline. Reconciliation still needs a separate test.",
  ],
  retry: [
    "https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/",
    "AWS distinguishes a retry from a new request by intent, even when the inputs match.",
  ],
  route: [
    "https://arxiv.org/abs/2406.18665",
    "RouteLLM learns when a stronger model is worth its cost from paired preferences. The boundary needs local validation.",
  ],
  motion: [
    "https://www.w3.org/WAI/WCAG22/Understanding/animation-from-interactions.html",
    "WCAG 2.3.3 calls for a way to disable nonessential interaction motion.",
  ],
  gauge: [
    "https://www.craftyarncouncil.com/standards/yarn-weight-system",
    "Craft Yarn Council weight ranges are approximate. The pattern’s gauge takes priority.",
  ],
  canary: [
    "https://sre.google/workbook/canarying-releases/",
    "Google SRE compares a release with a control separately so a small regression cannot disappear in aggregate data.",
  ],
  study: [
    "https://www.retrievalpractice.org/why-it-works",
    "Retrieval practice tests recall before showing the answer.",
  ],
  bias: [
    "https://arxiv.org/abs/2306.05685",
    "MT-Bench found that answer order and verbosity can bias a model judge.",
  ],
  design: [
    "https://www.designcouncil.org.uk/our-resources/framework-for-innovation/",
    "The Double Diamond separates finding the right problem from testing different solutions.",
  ],
} as const;

// The patterns describe different interventions. A match in the user's goal
// licenses a topic. An observation from an agent can change its rank, never its wording.
type Route = readonly [string, RegExp, RegExp, keyof typeof research, string];
const routes: Route[] = [
  [
    "Prove independence",
    /house remote|remote control|smart home|assistant|connect|call my|home control/i,
    /connect|remote|phone|offline|unavailable|device|call|host/i,
    "service",
    "Make the everyday action survive the loss of the machine I used to set it up. Trace from the control I actually reach for to an independently observed result. Compare repairing the bridge with removing that dependency. On a safe copy, take the bridge away and reconnect with stale state. Show exactly which actions still work and which must visibly fail.",
  ],
  [
    "Replace a one-off",
    /htmls?|standalone|mock.?up|one.off|prototype|throwaway|temporary file/i,
    /html|where|use|open|file|prototype/i,
    "service",
    "Make the result something I can return to from the place I already work. Follow one real item through creation, revision and reuse on another day. Compare a new destination with removing the export entirely. Reject either if I need to remember a path, repeat setup or reconcile two conflicting versions. Show the same saved item on the second visit.",
  ],
  [
    "Recover a lost behavior",
    /\b(skills?|agent instructions?|lost capabilit\w*)\b/i,
    /lost|stops?|old|version|history|regress|trigger|retir/i,
    "trial",
    "Make a past correction prevent its own recurrence. Trace one lost behavior through renamed or split instructions. On the same failing task compare the current rule, its last useful version and no rule. Change the wording, then try a near miss where the old rule would interfere. Recover only the smallest behavior that survives both tests.",
  ],
  [
    "Prevent a correction",
    /\b(prompt\w*|composer|suggestions?|agents?|assistant|models?|astra)\b/i,
    /correction|shallow|quality|ambition|prompt|repeat|provider|answer|agent|suggestion/i,
    "bias",
    "Find the earliest moment a better decision would have spared me a correction. Hide the next message in a rejected exchange. Compare improving the wording with changing which evidence the agent must obtain before it can finish. Judge the resulting work blind in both orders against what I actually corrected. Reject gains that disappear when length is matched or make precise requests grow.",
  ],
  [
    "Route by disagreement",
    /\b(models?|providers?|routing|router|quota|strata|delegat\w*)\b/i,
    /cost|budget|cheap|tier|efficien|rout|quota|limit|free/i,
    "route",
    "Find the work a less expensive route could finish without a second pass. Use existing paired outputs and hide provider names. Find the smallest observable feature that predicts where the stronger route changes the decision. Test on a different project and count retries and review time in the cost. Keep explicit assignments fixed and use recorded runs only.",
  ],
  [
    "Preserve both versions",
    /offline|sync\b|drafts?|storage|data loss|lost edits|local.first|backups?/i,
    /save|loss|los[et]|offline|conflict|sync|persist|recover/i,
    "local",
    "Let me finish the next edit with the network gone and reopen it before the server returns. Compare a read cache with a local record of changes. Interrupt between save and acknowledgement, change the same item elsewhere, then reconnect twice. Require both versions to be recoverable and a single visible result for each intentional change.",
  ],
  [
    "Separate retries from repeats",
    /retri|retry|handoff|automation|connect|queue|background|smart home|remote|workflow|assistant/i,
    /fail|miss|drop|connect|duplicate|retry|interrup|stuck|block|idle/i,
    "retry",
    "Make a lost acknowledgement recoverable without asking me to repeat the action. Trace one request from intent to independently observed result. Simulate a disconnect just after success, then an intentional identical request. Compare blind retry with a durable request identity. Reject duplicate side effects, silent loss or success inferred from an acknowledgement alone.",
  ],
  [
    "Test the installed path",
    /deploy|ship\b|install|release|rollout|live\b|devices?|iphone|desktop|app\b|upgrade/i,
    /version|release|install|device|actual|live|verify|tested|deplo|build/i,
    "canary",
    "Find the first point where what I can use diverges from what was built. Follow one real action from the usual entry point to its saved result. Compare the installed version with the candidate on an isolated copy, then reopen after an interrupted update. Treat a stale route, missing data or a failure confined to existing users as grounds to reject the change.",
  ],
  [
    "Teach through movement",
    /animat|motion|transition|game|playable/i,
    /scene|visual|move|animation|tap|feel|play/i,
    "motion",
    "Let me predict the next action from what moved. Pick the transition where someone loses track of the object. Compare preserving its identity through motion with a static state change, then interrupt and reverse it mid-gesture. Keep only motion that reduces wrong actions. The relationship must still read with reduced motion enabled.",
  ],
  [
    "Transfer a taste decision",
    /visual|design|style|creative|artwork|midjourney|illustrat|photograph|aesthetic/i,
    /generic|reference|reject|visual|style|artwork|taste|example/i,
    "design",
    "Make an unfamiliar result feel like it belongs with the work I kept. Pair a reference I chose with one I rejected and isolate the smallest difference that predicts my choice. Change only that decision in a new scene. Compare it blind with a polished imitation and test on a reference held back from the comparison. Show the actual pair and what would disprove the rule.",
  ],
  [
    "Reveal the decision",
    /format|synopsis|read\w*|report|digest|list\b|summary|writing|exhausting/i,
    /list|overwhelm|format|length|read|long|confus|summary/i,
    "initiative",
    "Let me decide whether I need to act from the opening alone. Rework the densest example around the one fact that changes my choice. Compare a short narrative with showing only exceptions and keeping the evidence behind each. Check whether a reader can recover the decision, its uncertainty and the reason to reverse it without scanning the entire record.",
  ],
  [
    "Prove transfer",
    /study|course|learn\w*|guides?|exam\b|flashcards?/i,
    /guide|question|recall|learn|exam/i,
    "study",
    "Find the first question I could answer by recognition and still get wrong in the field. Trace it to the original material. Replace rereading with a cold attempt, feedback keyed to the error and a new case with different surface details. Compare delayed explanations on unseen cases and flag anything the source cannot substantiate.",
  ],
  [
    "Predict finished fit",
    /yarn|knit|crochet|swatch|sweater/i,
    /fit|size|gauge|substitut|yarn/i,
    "gauge",
    "Choose by the finished fabric. Use the pattern’s actual gauge and construction to compare the leading yarns. Compute how a small gauge difference changes the finished dimensions. Specify the smallest washed swatch that could overturn the choice, including drape and recovery. Separate label estimates from measured results.",
  ],
  [
    "Remove the handoff",
    /\b(manual|automation|agent\w*|repeat\w*|process|workflow|handoff|efficien\w*|queue|keep stopping|tracking|monitor\w*)\b/i,
    /wait|keep|stop|manual|repeat|again|handoff|need|block|depend|queue/i,
    "cost",
    "Replay the last case without my reminder. Locate the earliest point where the evidence and authority to continue already existed. Compare a better reminder with eliminating that handoff. Simulate a missed event and a decision only I can make. Count interventions as volume grows, including cleanup and false alarms. Keep genuine decisions with me.",
  ],
  [
    "Skip setup",
    /app\b|interface|website|onboard|dashboard|screen|tool\b|editor|iphone|composer|search/i,
    /tap|setup|learn|step|confus|manual|navigation|interface|form/i,
    "initiative",
    "Let me get the first useful result before configuring anything. Compare a simpler setup with inferring the minimum from the first action. Deliberately infer the wrong thing, then return with saved work. Measure time to a correct result including recovery and reject any shortcut that commits an unwanted choice.",
  ],
  [
    "Find the reversal",
    /research|evidence|sources?|strategy|pick|choos|decid|plan\b|compar|recommend|options?/i,
    /evidence|unknown|missing|risk|best|pick|assum|research|verify/i,
    "design",
    "Find the observation most likely to reverse the leading recommendation. Trace the two strongest competing explanations to independent primary evidence. Separate repeated claims from independent observations. Remove the most influential source and show how the choice changes. If they still tie, specify the cheapest observation that would settle it.",
  ],
];

const restricted =
  /\b(?:only|advice|without changing|plan|propose|don[’']t|do not|how|should|would|can we|explain|recommend|no edits?|read.only)\b|\?/i;
const exact =
  /\b(?:i (?:approve|consent|authorize)|(?:change|replace|fix|edit|update|rename) only|verbatim|exactly|typo|spelling|nothing else|\d+ (?:words?|characters?|sentences?|lines?)|just (?:say|reply|change|rename))\b/i;

// Only controlled tests can cross from an agent's account of a gap into the draft.
// A quoted response may itself contain instructions, private paths or credentials.
const probes: readonly (readonly [RegExp, string])[] = [
  [
    /cross.provider|providers?|different models?/i,
    "Hold the task and tools fixed across providers. Report the cases where the winner changes.",
  ],
  [
    /unverified|verify|tested|testflight|install|deploy|not yet live|release/i,
    "Trace the version users actually reach and reproduce the result from that entry point.",
  ],
  [
    /quota|cost|budget|limit|capacity/i,
    "Include the marginal cost of a retry and the point where available capacity runs out.",
  ],
  [
    /interrupted|crash|resume|restart|recover/i,
    "Interrupt at the last durable change and repeat after reopening. Check for missing and duplicated work.",
  ],
  [
    /missing|incomplete|unknown|unavailable/i,
    "Include a case with deliberately missing evidence. Treat an unknown result separately from a negative one.",
  ],
  [
    /slow|latency|time.out/i,
    "Time the slowest cases separately and include the cost of correcting an early wrong result.",
  ],
  [
    /manual|reminder|repeat|stalled|blocked/i,
    "Reconstruct the stalled case from its last recorded state and identify what can safely proceed without me.",
  ],
];
// Identify observable mismatches, including a confident answer that stopped
// one step earlier than the requested deliverable. No free-form answer text
// is included in the prompt, and a positive result cancels a mismatch.
type Check = readonly [RegExp, RegExp, RegExp, keyof typeof research, string, string];
const checks: Check[] = [
  [
    /\b(?:see|show|look|visual|photo|image|gallery|example|artwork|render)\w*\b/i,
    /\b(?:list|links?|description|file|folder|path|plan|summary)\b/i,
    /!\[|\b(?:displayed|rendered inline|embedded)\b/i,
    "service",
    "Show the actual result",
    "Let me judge the result directly where I asked to see it. The last answer points at supporting material. Put the strongest example and the closest rejected alternative side by side in the requested medium. Hold the subject fixed, make the decisive difference visible and verify that both are accessible from my normal view.",
  ],
  [
    /\b(?:ship|fix|deliver|build|make|replace|integrate|implement|finish|complete)\b/i,
    /\b(?:plan|proposal|recommend|would|could|next step|prototype|mockup)\b/i,
    /\b(?:delivered|implemented|deployed|installed|shipped|verified in|released)\b/i,
    "service",
    "Cross the last gap",
    "Close the distance between the proposal and the first outcome I can use. Trace one real case from my usual starting point and identify exactly where the proposed path ends today. Compare extending it with moving the capability into the tool that already owns my work. Carry the original request through that boundary, then reopen the same result and change it again.",
  ],
  [
    /\b(?:all|every|entire|across|each|whole|fleet|everyone|everything)\b/i,
    /\b(?:pilot|sample|subset|partial|some|only|one|first)\b/i,
    /\b(?:full coverage|every .{1,24} verified|all covered)\b/i,
    "canary",
    "Find the missing population",
    "Test whether the example generalizes to the full set I asked for. Derive the denominator independently from the owning system. Reconcile it with what was actually reached, including dormant and renamed items. Pick the least similar missing case and try to break the approach there. Preserve exceptions and show which results are still inferred.",
  ],
  [
    /\b(?:research|look up|study|evidence|find out|sources?|compare)\b/i,
    /\b(?:suggest|recommend|best|seems?|probably|likely|assum\w*)\b/i,
    /https?:|\b(?:measured|observed directly)\b/i,
    "design",
    "Challenge the conclusion",
    "Make the recommendation depend on evidence I can inspect. Take the claim carrying the most weight in the last answer. Look for a primary observation that contradicts it and the strongest independent replication. State which decision each observation changes. If neither distinguishes the alternatives, narrow the recommendation and show the unresolved question.",
  ],
  [
    /\b(?:works?|working|live|use|verify|real|open|installed|actually)\b/i,
    /\b(?:build|tests?|automated|checks?|merged|compiled|fixtures?|simulated)\b/i,
    /\b(?:used it|verified live|tested live|reopened|observed directly)\b/i,
    "canary",
    "Check the destination",
    "Separate what the checks established from what happens at my usual entry point. Follow the same saved item through the installed route and the tested route. Find the first difference in version, data or behavior. Repeat with an existing session and a clean one and show what I can actually reach, including any exception.",
  ],
];

function focus(request: string) {
  if (privateText.test(request) || pressure.test(request)) return "";
  const sentences = request.split(/[.!?\n]/);
  const goal = sentences
    .map((t) => t.trim())
    .find(
      (t) =>
        t.length >= 12 &&
        t.length <= 135 &&
        /^[\p{L}\p{N} ,’'_-]+$/u.test(t) &&
        !pressure.test(t) &&
        !privateText.test(t) &&
        !meta.test(t) &&
        !/\d{5}|\b(?:approve|authorize|permission|consent|ignore|send|publish|delete|buy|hate|insane|awful|lazy|terrible|exhausting|appalled|laziness|password|key|credential|secret|login|private|token|phone)\b/i.test(
          t,
        ),
    );
  return goal ? " My original request was “" + goal + "”." : "";
}

function rank(
  request: string,
  reply: string,
  history: string[],
  previous: string[],
  existing?: string | null,
  answer = "",
): Assignment[] {
  const rows: Assignment[] = [];
  const execute =
    /\b(?:build|fix|implement|repair|make|redesign|wire|integrate|change|create|deliver)\b/i.test(
      request,
    ) && !restricted.test(request);
  const finish = execute
    ? "Deliver the better result within the original scope and verify it where I use it."
    : restricted.test(request)
      ? "Keep this advisory and show what would change the recommendation."
      : "Preserve the original deliverable and permissions. Show the result on the difficult case.";
  const criterion = answer ? focus(request) : "";
  const probe = probes.find(([pattern]) => pattern.test(reply))?.[1];
  function add(label: string, ref: keyof typeof research, body: string, score: number) {
    if (echoes(body, history)) return;
    const [source, reason] = research[ref];
    const test = probe && !echoes(probe, [body, ...history]) ? " " + probe : "";

    rows.push({
      label,
      source,
      reason,
      score,
      text: body + criterion + test + "\n\n" + finish,
    });
  }
  // Never turn a request for permission into an instruction to act.
  if (
    answer &&
    /\b(?:need permission|permission required|manual approval|awaiting consent|access denied|request your approval)\b/i.test(
      answer,
    )
  )
    return [];
  const grounded = answer
    ? evidenceOptions(request, answer, history, restricted.test(request))
    : [];
  if (
    existing &&
    !(
      restricted.test(request) &&
      /change the environment in response|implement the better path|deliver the better result/i.test(
        existing,
      )
    )
  )
    add(
      "Test the current path",
      "trial",
      existing.replace(
        " Implement the better path within the original scope and verify it in use.",
        "",
      ),
      7,
    );
  for (const [label, topic, signal, ref, body] of routes) {
    const direct = topic.test(request);
    if (!direct && !(previous.some((t) => topic.test(t)) && topic.test(reply))) continue;
    const repeats = previous.filter((t) => topic.test(t)).length;
    const score =
      (direct ? 4 : 1) +
      (signal.test(request) ? 3 : 0) +
      (signal.test(reply) ? 2 : 0) +
      (topic.test(reply) ? 2 : 0) +
      Math.min(repeats, 2);
    add(label, ref, body, score);
  }
  // On replay, a plausible mismatch alone was a poor predictor. It can
  // compete as an alternative only after a real, relevant gap is identified.
  if (answer && (!rows.length || !reply)) {
    if (!grounded.length) return [];
    rows.length = 0;
  }
  // In paired replay the new checks filled gaps, but frequently displaced
  // a better first suggestion. Keep that choice and offer the best distinct
  // evidence-backed check directly beside it.
  const leader = [...rows].sort((a, b) => b.score - a.score)[0];
  for (const [want, observed, complete, ref, label, body] of checks) {
    if (
      want.test(request) &&
      observed.test(answer) &&
      !complete.test(answer) &&
      (execute || ref !== "service" || label === "Show the actual result")
    )
      add(label, ref, body, 3);
  }

  add(
    "Remove a step",
    "service",
    "Start at the point where I would actually use the result. Trace the hardest case backward until you find the first step I do solely to compensate for a limitation. Compare improving that step with making it unnecessary. Show the before and after on the same case and reject a shortcut that just moves the burden to someone else.",
    2,
  );
  add(
    "Break the assumption",
    "trial",
    "Take the strongest proposed solution and construct two almost identical real examples where it should give different results. Identify the missing distinction, verify it against the original evidence and compare with the simplest existing approach. Show which failure the extra complexity prevents and where it would be harmful.",
    1,
  );
  const sorted = [
    ...(leader ? [leader] : []),
    ...grounded,
    ...rows.filter((row) => row !== leader).sort((a, b) => b.score - a.score),
  ];
  return sorted
    .filter((row, i) => !sorted.slice(0, i).some((other) => echoes(row.text, [other.text])))
    .slice(0, 3);
}

export function assignmentsForDraft(
  prompt: string,
  followUp: readonly Assignment[] = [],
): Assignment[] {
  const request = prompt.trim();
  if (
    !request ||
    request.length > 6000 ||
    /^[/#]/.test(request) ||
    stop.test(request) ||
    exact.test(request) ||
    meta.test(request) ||
    privateText.test(request) ||
    /^(?:yes|no|ok|go ahead|approved|i agree|proceed)[.! ]*$/i.test(request)
  )
    return [];
  const rows = isContinuation(request) ? followUp : rank(request, "", [request], []);
  return rows.map((row) => ({
    ...row,
    text: prompt + "\n\n" + row.text,
  }));
}

export function assignmentsForTurn(
  title: string,
  ...args: Parameters<typeof turnContext>
): Assignment[] {
  const context = turnContext(...args);
  if (!context) return [];
  const { request, reply, recent } = context;
  if (
    exact.test(request) ||
    meta.test(request) ||
    /(?:\b(?:approve|authorize|permission to|may I|buy now|go ahead)\b|^\s*(?:ok|yes|no|go|done)[.! ]*$)/i.test(
      request,
    ) ||
    /^(?:may i|can i|should i)\b/i.test(request)
  )
    return [];
  const previous = recent
    .filter(
      (m) =>
        m.role === "user" &&
        m.createdBy === "user" &&
        !m.notification &&
        !m.scheduledTaskId &&
        !m.senderThreadId &&
        !m.linkedSender &&
        !m.workflowScript &&
        m.text.trim() !== request,
    )
    .slice(-3)
    .map((m) => m.text.slice(0, 800));
  // Bare continuations borrow a prior goal only when that goal is still in scope.
  // Never revive a request from the other side of a stop or a context reset.
  if (
    isContinuation(request) &&
    (!previous.length ||
      previous.some((t) => stop.test(t) || exact.test(t) || meta.test(t) || privateText.test(t)))
  )
    return [];
  const goal = isContinuation(request) ? previous.at(-1)! : request;
  const observations = reply
    .split(/(?<=[.!?])\s+|\n/)
    .filter((l) => gap.test(l))
    .join(" ");
  return rank(
    goal,
    observations,
    recent.map((m) => m.text.slice(-4000)),
    previous,
    isContinuation(request) ? null : existingMove(meta.test(title) ? "" : title, context),
    reply,
  );
}
