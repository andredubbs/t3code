import { assignmentIntent } from "./assignmentIntent.ts";
import { evidenceOptions, isContinuation } from "./assignmentEvidence.ts";
import { matchCloudBan } from "./promptUpgradeGuard.js";
import {
  evaluateSuggestionQuality,
  extractDomainTerms,
  isWaitingOnHumanInput,
} from "./suggestionQualityGate.ts";
import {
  echoes,
  existingMove,
  generatorInstructions as meta,
  gap,
  hasPrivateText,
  hasSecretText,
  pressure,
  privateText,
  redactPrivateTokens,
  stop,
  stripTransportRefs,
  humanText,
  turnContext,
  turnExcerpt,
} from "./strategicBrief.ts";

export type SuggestionMove =
  | "carry_goal"
  | "remove_recurrence"
  | "verify_destination"
  | "separate_bottleneck"
  | "reframe_decision";

export type Assignment = {
  readonly text: string;
  readonly label: string;
  readonly source?: string;
  readonly reason: string;
  readonly score: number;
  readonly move?: SuggestionMove;
  readonly lensId?: string;
  readonly future?: string;
  /** A plausible alternative can be useful in Compare without taking over Tab. */
  readonly compareOnly?: boolean;
};

const MOVE_FAMILIES: Readonly<Record<string, SuggestionMove>> = {
  "Continue the work": "carry_goal",
  "Cross the last gap": "carry_goal",
  "Make the assignment ready to use": "carry_goal",
  "Account for the whole request": "carry_goal",
  "Find the missing population": "carry_goal",
  "Eliminate the reminder": "remove_recurrence",
  "Remove the handoff": "remove_recurrence",
  "Remove the interruption": "remove_recurrence",
  "Change the default": "remove_recurrence",
  "Replace a one-off": "remove_recurrence",
  "Separate retries from repeats": "remove_recurrence",
  "Remove a step": "remove_recurrence",
  "Skip setup": "remove_recurrence",
  "Learn a shorter route": "remove_recurrence",
  "Recover the missing cases": "verify_destination",
  "Prove a counterexample": "verify_destination",
  "Follow the same item": "verify_destination",
  "Prove the missing step": "verify_destination",
  "Check the destination": "verify_destination",
  "Test the installed path": "verify_destination",
  "Test a false all-clear": "verify_destination",
  "Trace the failed action": "verify_destination",
  "Prove independence": "verify_destination",
  "Preserve both versions": "verify_destination",
  "Test the current path": "verify_destination",
  "Break the assumption": "verify_destination",
  "Change the workload": "separate_bottleneck",
  "Change the review decision": "separate_bottleneck",
  "Change which work wins": "separate_bottleneck",
  "Route by disagreement": "separate_bottleneck",
  "Check the real window": "separate_bottleneck",
  "Find the shared cause": "separate_bottleneck",
  "Replace a proxy": "separate_bottleneck",
  "Prevent a correction": "separate_bottleneck",
  "Recover a lost behavior": "separate_bottleneck",
};

export function moveFamilyFor(label: string): SuggestionMove {
  return MOVE_FAMILIES[label] ?? "reframe_decision";
}

const research = {
  symptom: [
    "https://sre.google/sre-book/monitoring-distributed-systems/",
    "Google SRE distinguishes demand, saturation and user-visible outcomes. They can move in opposite directions.",
  ],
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
    /\b(?:deploy(?:ment)?|rollout|install(?:ation)?|release|migration|software (?:update|upgrade))\b/i,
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

export { assignmentIntent };
export const exact =
  /\b(?:i (?:approve|consent|authorize)|(?:change|replace|fix|edit|update|rename) only|verbatim|typo|spelling|(?<!\b(?:i|we) (?:can|should|could|want to) )just (?:say|reply|change|rename))\b|(?<!\bif\s)(?<!\bwhen\s)(?<!\bunless\s)(?<!\bthat\s)(?<!\bso\s)\bnothing else(?:\s*[.!?,]|$)|^[^\n]{0,140}\b(?:in|under) \d{1,3} (?:words?|characters?|sentences?|lines?)\b|^\s*(?:please\s+)?(?:do|say|output|return) (?:this |that )?exactly\b/i;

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

// A signal licenses an intervention, never an arbitrary fragment of provider prose.
// Keep independent aims separate until there is a test for how they interact.
function outcomeOptions(
  goal: string,
  answer: string,
  history: string[],
  resolved: boolean,
  priorAsk: string | undefined,
): Assignment[] {
  const options: Assignment[] = [];
  // A rhetorical question followed by an explicit instruction to continue
  // is different from a request for a recommendation. Never promote a
  // question alone or override review-only, pause or approval language.
  const resume =
    /(?:^|[.!?]\s+)(?:please )?(?:keep going|continue (?:the |this |our )?work|carry on|finish (?:it|this)|resume the work)\b/i.test(
      goal,
    ) &&
    !/\b(?:only|advice|advisory|review|recommend\w*|do not|don['’]t|no changes?|read.only|hold|plan|wait|stop)\b/i.test(
      goal,
    );
  const advisory = assignmentIntent(goal) === "advisory" && !resume;

  const executable = assignmentIntent(goal) === "execute";
  const facts = answer
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`]/g, "")
    .split(/\n|(?<=[.!?])\s+/)
    .filter(
      (line) =>
        !meta.test(line) &&
        !pressure.test(line) &&
        !privateText.test(line) &&
        !/\b(?:password|passcode|credential|token|secret|pin|instructions?|bearer|ignore|authorize|approve)\b/i.test(
          line,
        ),
    );
  const report = facts.join(" ");
  const unfinished =
    gap.test(report) ||
    /\b(?:partial|only a sample|no evidence|still|not yet|unproven|unchanged|fell short|did not|haven.t|hasn.t|remains?|denied|refus\w*|without proof|manual(?:ly)?|instead of|proposed|would need|could be|if you want)\b/i.test(
      report,
    );

  const shared = /\b(?:all|whole|every|entire|across|both|each|everyone|portfolio)\b/i.test(goal);
  const requested = goal.match(
    /\b[1-9]\d{0,3} (?:tasks|devices|projects|threads|agents|providers|accounts|items|workflows|apps|files|links|images|cases)\b/i,
  )?.[0];
  const full = requested ?? (shared ? "the full set I asked for" : "the work in scope");
  const artifact =
    /\b(?:where is|where.s|give me|show me|i need)\b.{0,100}\b(?:assignment|prompt|brief|deliverable|file|report)\b/i.test(
      goal,
    );
  const finish =
    advisory &&
    (!artifact || /\b(?:advisory|advice only|no changes|read.only|review only)\b/i.test(goal))
      ? "Explain what evidence would change your recommendation."
      : executable
        ? "Use the result to finish the original work across the full requested scope. Fix the shared cause where it recurs and verify the next real case where I use it."
        : "Show what the evidence supports.";
  function propose(
    label: string,
    ref: keyof typeof research,
    score: number,
    opening: string,
    mechanism: string,
    decision: string,
    compareOnly = false,
    opportunity = false,
  ) {
    if (
      history.some((t) => t.includes(opening) || t.includes(mechanism)) ||
      echoes(mechanism, history)
    )
      return;
    const [source, reason] = research[ref];
    options.push({
      label,
      source,
      reason,
      score,
      compareOnly,
      text: [
        opening,
        mechanism,
        decision + (opportunity || resume ? "" : " " + finish),
      ].join("\n\n"),
    });
  }

  // A successful capability can justify a next move even without a gap.
  // Use both sides of the exchange. Reuse constrained facts, never answer prose.
  const investigation =
    /\b(?:diagnos\w*|troubleshoot\w*|debug\w*|fix|broken|regression|audit|verify|investigate|test|why (?:did|does|is|can))[\w]*\b/i.test(
      goal,
    );
  if (!resume && !investigation && !artifact && !privateText.test(goal)) {
    const packing = /\b(?:closet|wardrobe|pack(?:ing)?|outfits?|backpack|clothes|clothing)\b/i;
    const photos = /\b(?:phot\w*|inventory|captur\w*|scanner|import\w*)\b/i;
    const wardrobe = /\b(?:clothes|clothing|closet|outfits?|wardrobe|garments?)\b/i;
    if (
      packing.test(goal) &&
      (photos.test(goal) || wardrobe.test(goal)) &&
      wardrobe.test(report) &&
      photos.test(report) &&
      /\b(?:saved?|identified|added|imported|recognizes?|remembers?|remembered|captures?)\b/i.test(
        report,
      )
    ) {
      const bag = goal.match(/\b\d{1,2}(?:\s*[-–]\s*\d{1,2})?\s*(?:L|liters?|litres?)\b/i)?.[0];
      const limit = bag
        ? " in a " + bag + " backpack"
        : /backpack/i.test(goal)
          ? " in one backpack"
          : "";
      const transfer = /glasses/i.test(goal) && /glasses/i.test(report);
      propose(
        "Plan outfits from the wardrobe",
        "service",
        53,
        "Turn my wardrobe into a day-by-day outfit plan that fits" +
          (limit || " in my travel bag") +
          ".",
        "Use the photos to work backward from weather, walking days, laundry stops and drying time. Let me swap one bulky layer and see which days lose coverage. Compare the lightest workable bag with the version I would most enjoy wearing.",
        (advisory ? "Describe how to prove this" : "Prove this") +
          (transfer ? " from a glasses capture through phone import" : " from photo import") +
          " to a saved trip. Reopen it, move a wash day and show which outfits adapt while my choices survive. Let what I actually wore inform the next trip.",
        false,
        true,
      );
    }
    // Once the plan exists, a second cycle needs a different decision.
    // Distinguish hypothetical schedules from observations the user has made.
    if (
      wardrobe.test(goal) &&
      /\b(?:laundry|wash day|drying|rewear)\b/i.test(goal) &&
      /\b(?:tees?|shirts?|pants|trousers|shorts|socks|layers?|garments?|jackets?)\b/i.test(
        report,
      ) &&
      /\b(?:wear|outfits?|laundry|packing|wardrobe)\b/i.test(report)
    ) {
      propose(
        "Rehearse the trip at home",
        "study",
        60,
        "Could I live out of this bag for a week at home before I leave?",
        "Give me a rehearsal using the proposed clothes. Pick the days most likely to change what I pack, including a late wash and a long walk. Track what I actually reach for, what stays wet and what I miss.",
        "Show how I’d use those observations to drop one item without losing an outfit. Reopen the plan for a different forecast and show which choices I can trust from experience.",
        false,
        true,
      );
    }
    if (
      /\b(?:automations?|scheduled tasks?|background jobs?|recurring checks?)\b/i.test(goal) &&
      /\b(?:point|purpose|better way|why|rethink|worth)\b/i.test(goal) &&
      /\b(?:wakes?|scheduled|launchd|poll\w*|runs?|batch)\b/i.test(report) &&
      /\b(?:feedback|corrections?|learning|learns?|hints?|labels?)\b/i.test(report)
    ) {
      propose(
        "Learn from corrections at the moment of use",
        "initiative",
        58,
        "What if a correction could improve the very next decision without another scheduled review?",
        "Take a recurring correction and a similar case where the opposite choice was right. Describe the signal that separates them and the smallest useful hint to surface when that choice comes up again.",
        "Replay both cases and one later conversation. Compare changed decisions, unwanted interruptions and unnecessary background runs.",
        false,
        true,
      );
    }
    const prompting = /\b(?:preloads?|prompting|prompts?|composer|tab suggestions?|agent skills?|skill update|update the skill)\b/i;
    if (
      prompting.test(goal) &&
      (/\b(?:preload\w*|composer|tab suggestions?)\b/i.test(report) ||
        (/\bprompt[- ]upgrade\b/i.test(answer) && /\bskill\b/i.test(report))) &&
      /\b(?:installed|updated|available|inserts?|saved|reopen\w*|working|implemented|shipped|discovered)\b/i.test(
        report,
      )
    ) {
      const resumed =
        /\b(?:active|open|existing|resum\w*) (?:threads?|sessions?|conversations?)\b/i.test(goal);
      propose(
        "Grow a result into the next idea",
        "design",
        53,
        resumed
          ? "What if reopening a thread gave me the best new use for the work we just finished?"
          : "Make the composer suggest something I can do for the first time because the last assignment succeeded.",
        "Take a successful exchange and develop two futures for it. In one, a result I used once becomes a capability I can reuse. In the other, a technique from another field changes what I can create. Show the stronger assignment in my own words, with the specific insight that makes it worth pursuing.",
        "Follow it from preview to editable draft to the result I can use. Reopen the thread and show how that result changes the next idea. Preserve unfinished drafts and leave routine turns quiet.",
        false,
        true,
      );
    }
    // Shared choice, repeat observations and reusable work are different kinds of leverage.
    if (
      /\b(?:votes?|voting|preferences?|ballot)\b/i.test(goal) &&
      /\b(?:votes?|voting|preferences?|ballot)\b/i.test(report) &&
      /\b(?:both|each|shared|independent\w*)\b/i.test(report) &&
      /\b(?:itinerar\w*|trip|travel|places|neighborhoods)\b/i.test(goal + " " + report)
    ) {
      propose(
        "Design for two people",
        "design",
        51,
        "Use our separate votes to invent a day neither of us would have planned alone.",
        "Compare a day built from mutual favorites with one that connects a different passion from each person through a place neither picked. Make the travel time, pace and room for spontaneity real.",
        "Trace both ballots into the itinerary. Reopen it, change one vote and show how the day adapts without losing a stop we both kept.",
        false,
        true,
      );
    }
    if (
      /\b(?:journal|observations?|field notes?|notebook)\b/i.test(goal) &&
      /\b(?:photos?|photographs?|images?)\b/i.test(report) &&
      /\b(?:saved?|stores?|recorded|grouped|groups|organized)\b/i.test(report) &&
      /\b(?:dates?|time|days?|daily|visits?|timestamps?)\b/i.test(report)
    ) {
      propose(
        "See change over time",
        "study",
        51,
        "Let me step back into the same observation on my next visit and see what changed.",
        "Use the previous photo as a framing guide. Align repeated observations by subject and date so I can scrub through a season, flag a turning point and use it to decide what to capture next.",
        "Follow a photo from capture through reopening on another day. Keep the original and my notes intact, and show a missing interval as a gap instead of inventing a transition.",
        false,
        true,
      );
    }
    // A short correction often supplies the missing constraint. Recover only
    // a corroborated subject from the last human turn, never its instructions.
    const follow =
      goal.length <= 150 &&
      priorAsk &&
      !stop.test(priorAsk) &&
      !privateText.test(priorAsk) &&
      !meta.test(priorAsk) &&
      !exact.test(priorAsk)
        ? priorAsk
        : "";
    const carries = (topic: RegExp) =>
      topic.test(goal) || (topic.test(follow) && topic.test(report));
    const equipment = /\b(?:backpacks?|bags?|packs?|trekking|hiking|carry.on|luggage)\b/i;
    const price = /\b(?:retail|used|resale|price|expensive|worth|cheaper|deal|costs?)\b/i;
    const local = /\b(?:local|nearby|in.store|stores?|try on|pickup)\b/i;
    const catalog =
      /\b(?:listings?|marketplace|matches|hunts?|watchlist|inventory|offers?|shortlist)\b/i;
    if (
      /\b(?:too far|nearby|local|drive|driving|pick.?up|distance|miles?|can['’]t (?:go|travel|get)|cannot (?:go|travel|get))\b/i.test(
        goal,
      ) &&
      /\b(?:miles?|radius|distance|travel time|driving|drive time)\b/i.test(report) &&
      /\b(?:listed|listings?|marketplace|pickup|hunts?|sellers?)\b/i.test(report) &&
      /\b(?:price|value|cost|cheaper|compar\w*|offers?)\b/i.test(report)
    ) {
      propose(
        "Separate market evidence from reachable options",
        "service",
        59,
        "Which listings are worth a trip once I count the full round trip and the chance of coming home empty-handed?",
        "Keep distant listings as price evidence. Rank nearby options by the time and cost of getting there, what I can check before leaving and whether pickup fits a trip I already make.",
        "Compare a cheap detour with a more expensive local find. Show what would change if I were already heading that way, then use the same rule on the next listing.",
        false,
        true,
      );
    }
    if (
      price.test(goal) &&
      /\b(?:retail|new)\b/i.test(report) &&
      /\b(?:used|resale|second.hand|pre.owned)\b/i.test(report)
    ) {
      const amount = goal.match(/(?:^|\s)(\$\d{1,5}(?:\.\d{2})?)(?=[\s,.?!]|$)/)?.[1];
      const item = carries(equipment) && equipment.test(report) ? "pack" : "item";
      propose(
        "Set a walk-away price",
        "study",
        56,
        "What would make this used " +
          item +
          (amount ? " worth " + amount : " worth choosing over a new one") +
          "?",
        "Put the best new alternative, comparable used listings and the option of waiting side by side. Separate asking prices from actual sales. Account for age, condition, returns and " +
          (item === "pack"
            ? "whether the frame fits me under load."
            : "what I would spend getting it ready to use."),
        "Give me a walk-away price and the one detail worth checking in person. Reprice it with that detail changed, then apply the same rule to the next listing.",
        false,
        true,
      );
    } else if (
      equipment.test(goal) &&
      /\b(?:frame|framed|hip belt|shoulders?|support)\b/i.test(report) &&
      /\b(?:airlines?|carry.on|cabin|flight|luggage|height)\b/i.test(report)
    ) {
      propose(
        "Fit the load and the cabin",
        "design",
        56,
        "Which pack would I actually enjoy carrying for a full day and still get into the cabin?",
        "Work backward from my heaviest travel day. Compare the load a real hip belt takes off my shoulders with the space a rigid frame costs. Include a smaller pack paired with a different laundry plan.",
        "Give me a weighted try-on and overhead-bin test I can do before committing. Show how the shortlist changes when I remove a layer or the frame is too tall even with the top empty.",
        false,
        true,
      );
    } else if (
      local.test(goal) &&
      catalog.test(report) &&
      /\b(?:store|local|marketplace|pickup|stock)\b/i.test(report)
    ) {
      propose(
        "Use local stock to narrow the search",
        "service",
        54,
        "How could one store visit make the whole secondhand search smarter?",
        "Pick the smallest set of things to try in person that would separate the leading options. Map each observation to the listings it would rule in or out, including older versions with different specs.",
        "Walk through one poor fit, then a new listing the next day. Show which choices survive and what I can skip trying twice.",
        false,
        true,
      );
    }
    const discovery =
      /\b(?:jobs?|careers?|opportunit(?:y|ies)|openings?|feed|intake|discover\w*|recommendations?|shortlist|search|matches)\b/i;
    const feedback =
      /\b(?:rank\w*|feed|refresh\w*|scor\w*|matches|daily|intake|shortlist\w*|opportunit(?:y|ies)|discover\w*)\b/i;
    const map = /\b(?:graph\w*|mapping|maps?|semantic|relationships?|connections?)\b/i;
    if (
      map.test(goal) &&
      map.test(report) &&
      /\b(?:projects?|agents?|systems?|dependencies|teams?|workflows?)\b/i.test(report) &&
      /\b(?:knowledge|semantic|graph\w*|dependencies|relationships?)\b/i.test(goal)
    ) {
      propose(
        "Discover an unexpected collaborator",
        "initiative",
        57,
        "Use the map to find two projects that could make something together neither could deliver alone.",
        "Follow a real output from one to a decision the other makes. Look beyond shared vocabulary. Compare that bridge with the most obvious link and show the new experience each would enable.",
        "Walk one example from the source evidence to a changed project decision. Reopen the map after a refresh and show how a rejected connection stays out while new evidence can earn it another look.",
        false,
        true,
      );
    } else if (
      /\b(?:jobs?|careers?|employers?|hiring|vacancies|opportunity engine)\b/i.test(goal) &&
      feedback.test(report) &&
      /\b(?:careers?|employers?|job openings|job search|vacancies|hiring|recruiters?|applicants?|occupations?)\b/i.test(
        report,
      )
    ) {
      propose(
        "Explore beyond the obvious matches",
        "study",
        55,
        "Give me two ways into the next shortlist. One should reward a strong fit and the other should surprise me.",
        "Take a promising role and find an adjacent career that uses the same strengths under a different title. Show the concrete work behind the overlap and the easiest way to try a piece of it.",
        "Follow one saved role and one rejection into the next round. Show what moved and keep an unexpected option alive so yesterday’s preferences don’t narrow the whole search.",
        false,
        true,
      );
    } else if (
      (discovery.test(goal) ||
        /\b(?:research|experiment\w*|studies|hypothes\w*)\b/i.test(goal) ||
        (/^let['’]s do it[.! ]*$/i.test(goal) &&
          /\b(?:shortlisted|owner.launched)\b/i.test(report))) &&
      /\b(?:research|experiment\w*|studies|hypothes\w*)\b/i.test(report) &&
      /\b(?:opportunit(?:y|ies)|shortlist\w*|rankings?|ranked)\b/i.test(report) &&
      /\b(?:launched|ran|completed|tested|recorded|verified|experiment|history)\b/i.test(report) &&
      feedback.test(report)
    ) {
      propose(
        "Let discoveries shape the next round",
        "study",
        55,
        "Turn the latest research result into a choice we couldn’t have put on the shortlist yesterday.",
        "Follow one surprising observation back to its source. Use it to connect two ideas we had ranked separately and design the smallest experiment that makes the combination tangible.",
        "Compare it with spending the same effort on the current favorite. Carry both possible findings into the next ranking and show which follow-up becomes unnecessary when I reopen it.",
        false,
        true,
      );
    }
    if (options.length) return options;
  }
  if (resolved || !unfinished) return [];
  if (resume) {
    const dependency = [
      [/\b(?:storage|disk space|filesystem|disk full)\b/i, "storage capacity"],
      [/\b(?:queued|queue|workers?|dispatch|scheduler)\b/i, "worker scheduling"],
      [/\b(?:permission|sign.in|authentication|access)\b/i, "access"],
      [/\b(?:quota|rate.limit|allowance)\b/i, "the available quota"],
      [/\b(?:failed checks?|build failure|CI)\b/i, "the failed checks"],
    ] as const;
    const blocker = dependency.find(([re]) =>
      facts.some((line) => re.test(line) && gap.test(line)),
    )?.[1];
    propose(
      "Continue the work",
      "cost",
      50,
      blocker
        ? "Keep the independent work moving while you establish exactly what " +
            blocker +
            " blocks."
        : "Continue the unfinished work without waiting for another reminder from me.",
      "Recover the commitments from my original request and later corrections. Match each to evidence of a usable result. Resume from the last verified state, check for work already running before retrying and finish everything that can proceed independently.",
      (blocker ? "Check whether an existing authorized route removes that dependency. " : "") +
        "Where the same handoff keeps stalling, make the verified result trigger the next eligible step within the agreed scope. Respect stops and pending decisions. Return the completed work and isolate any decision only I can make.",
    );
  }

  // Select by the outcome. A cost aside in a prior suggestion and "before
  // it can finish" must never add up to a new account investigation.
  const primary = goal.split(/\bMy original request was\b/i)[0]!;
  const allocation = /\b(?:prioriti[sz]\w*|rank\w*|select\w*|decid\w*|deserves?|which|what to)\b/i;
  const portfolio =
    /\b(?:threads?|initiatives?|projects?|backlog|queue|opportunities|portfolio|workstreams?)\b/i;
  const launch =
    /\b(?:kick it off|kickoff|ready to (?:run|send|start)|launch|start it|start the work)\b/i;
  const deliverable = /\b(?:brief|prompt|assignment|plan|instructions?|handoff)\b/i;
  if (
    portfolio.test(primary) &&
    allocation.test(primary) &&
    /\b(?:prioriti\w*|rank\w*|deserves?|value|opportunity cost|backlog|impact)\b/i.test(primary) &&
    /\b(?:decisions?|priority|ranking|selected|outcomes?|adoption|results?|impact|backlog)\b/i.test(
      report,
    )
  ) {
    propose(
      "Change which work wins",
      "trial",
      44,
      "Find the high-value work our current ranking makes invisible and show which choices it should displace.",
      "Rebuild past choices using only what was knowable then. Include neglected candidates, work we could eliminate and dependencies that would release several projects at once. Compare the current ranking against choosing by downstream value unlocked per scarce hour. Find a choice they reverse and check later adoption, repeat failures and my intervention. Treat missing outcomes for skipped work as unknown.",
      "Show the revised order, the evidence behind each displacement and how the next completed outcome would change the following round." +
        (/\b(?:leave|preserve|my decision|my ability)\b.{0,80}\blaunch\w*/i.test(goal)
          ? " Leave launch decisions with me."
          : ""),
    );
  }
  if (
    launch.test(goal) &&
    deliverable.test(goal) &&
    /\b(?:tasks?|track\w*|launch|run|progress|prompt|priorit\w*|monitor\w*)\b/i.test(report)
  ) {
    propose(
      "Make the assignment ready to use",
      "service",
      46,
      /\bPersistent\b/i.test(goal)
        ? "Give me the complete assignment for the next Persistent run alongside live progress and outcome tracking."
        : "Put the complete assignment I can use to start the work and the way I’ll track it together.",
      "Reconcile the original goals and corrections with what is actually finished. Organize the remaining work by the outcomes each part unlocks. Identify what can run independently and where one result should change or eliminate later work. Give each outcome a visible completion signal tied to something I can use.",
      "Show how I can follow progress and distinguish a blocked dependency from a finished result without asking for updates. Test the handoff against a missed outcome and a restart." +
        (/\bI can (?:kick|start|launch)|leave .{0,20}to me/i.test(goal)
          ? " Leave the actual start to me."
          : ""),
    );
  }
  const timed =
    /\b(?:deadline|hours?|minutes?|resets?|expir\w*|rollover|rolling|(?:usage|quota|time|billing|rate) window|(?:time|hours?|credits?|quota|capacity) (?:left|remaining)|(?:before|by) (?:tonight|tomorrow|midnight|noon|\d))\b/i;
  const windowGoal = primary
    .split(/(?<=[.?!])\s+|\n/)
    .some(
      (sentence) =>
        timed.test(sentence) &&
        /\b(?:quota|credits?|allowance|usage|compute|capacity|budget|limits?)\b/i.test(sentence) &&
        /\b(?:quota|credits?|allowance|usage|compute|(?:rate|account|provider|weekly|daily) limits?|resets?|expir\w*)\b/i.test(
          sentence,
        ),
    );
  const prioritizing =
    /\b(?:prioriti\w*|highest|worth|what should|which work|best use|most important)\b/i.test(goal);

  if (
    windowGoal &&
    /\b(?:limits?|reset|window|quota|credits?|hours?|usage|balance|capacity|expires?|expiry)\b/i.test(
      report,
    )
  ) {
    const reset = /\b(?:reset|expiry|expir\w*|waste|rollover)\b/i.test(goal);
    propose(
      "Check the real window",
      "symptom",
      prioritizing || !executable ? 39 : 22,
      prioritizing
        ? "Which work would we regret leaving undone when the window closes?"
        : reset
          ? "Establish what would actually lapse, when and for whom before calling unused capacity waste."
          : "Find the most valuable outcomes we could finish under the real limit, including work that would unlock several others.",
      "Reconcile the current account reading with the provider’s primary terms and the last observed reset. Distinguish a refill from expiry, rolling limits from calendar windows and included capacity from paid credits. Quantify usable capacity under each unresolved interpretation and identify the observation that settles it.",
      prioritizing
        ? "Compare the highest-value ready work with unblocking several dependent tasks. Rank by the decisions each would change before the deadline, accounting for startup, review and interruption costs. Give the first choice and what would displace it."
        : "Compare rescheduling the backlog with eliminating repeated work and sharing expensive results. Price in verification, interruptions and the work displaced next window. Choose by usable outcomes over repeated cycles. Preserve spending limits and active work.",
    );
  }
  const taskLearning =
    /\b(?:traces?|tracing|telemetry|tool call\w*|computer use|workflows?)\b/i.test(goal) &&
    /\b(?:model|train\w*|learn\w*|predict\w*)\b/i.test(goal);
  if (
    taskLearning &&
    /\b(?:traces?|events?|models?|classif\w*|training|labels?|data|telemetry)\b/i.test(report)
  )
    propose(
      "Learn a shorter route",
      "trial",
      37,
      "Use the recorded work to discover whole sequences we could stop doing.",
      "Group traces by the outcome someone actually reached. Within each group compare a clean success, a retry and a shortcut. Look for an earlier observation that would have avoided the detour, or a direct operation that replaces several interactions. Compare a deterministic shortcut with adapting an existing model and training from scratch.",
      "Hold out entire projects and later sessions. Replay without acting on live data. Measure completed outcomes, time, errors and human interventions, including cases where the system should decline the shortcut. Keep private content out of training unless already authorized.",
    );
  // A unit alone is ambiguous. Require a rate or a compute context and
  // independent evidence in the report before suggesting a capacity change.
  const measuredCompute =
    /\b(?:CU|compute units?)\s*(?:\/|per |an? )\s*(?:hr|hour)s?\b/i.test(goal) &&
    /\b(?:GPU\w*|Colab|accelerators?|compute units?|CU)\b/i.test(report);
  const compute =
    measuredCompute ||
    /\b(?:gpu\w*|colab|compute|accelerators?|inference|training runs?|throughput|label(?:ing|ling))\b/i.test(
      goal,
    );
  const capacity =
    compute &&
    (measuredCompute ||
      /\b(?:scale|capacity|usage|utilization|throughput|faster|speed|concurrency|hours?|waste|credits?|gpu[s]?|budget|allocation)\b/i.test(
        goal,
      )) &&
    /\b(?:concurren\w*|gpu\w*|capacity|credits?|compute units?|cards?|accelerators?|allocation|throughput|CU|pools?|quota)\b/i.test(
      report,
    );
  const review =
    /\b(?:reviewers?|review time|review budget|time saved|savings|manual cleanup|rework|corrections?|interventions?)\b/i.test(
      report,
    ) &&
    /\b(?:labels?|models?|rank\w*|queue|reviewers?|errors?|forecasts?|inference|teacher|predictions?)\b/i.test(
      report,
    );
  const measures = [
    ...new Set(
      facts.flatMap(
        (line) =>
          line.match(
            /(?<![\d.,])\b\d{1,4}(?:\.\d{1,3})?\s*(?:(?:CU|units?)\s*(?:\/|per )\s*(?:hr|hour)|concurrent jobs|parallel sessions|GPU[- ]hours)\b/gi,
          ) ?? [],
      ),
    ),
  ].slice(0, 3);
  const scenario = measures.length
    ? " Reconcile the reported " +
      measures.join(" and ") +
      " against the underlying records. Keep planning scenarios separate from measured rates."
    : "";
  const scarce = /\b(?:credits?|expiry|expire\w*|balance|CU|compute units?)\b/i.test(report);
  const pool = scarce
    ? "Check which workloads can actually draw on each balance and the real expiry rules. Estimate what would be stranded even with perfect scheduling."
    : "Estimate how much of the backlog can finish with the concurrency actually available, including time lost between jobs.";
  const computeTest =
    pool +
    " " +
    (/\b(?:reuse|resident|recovery|already running)\b/i.test(report)
      ? "Keep the existing reuse path as the control. "
      : "") +
    (measuredCompute
      ? "Replay the same queue with unlimited eligible GPUs, then with instant job handoff on the existing GPUs. Count completed experiments that changed a decision in each case. "
      : "") +
    "Compare packing more work into each allocation with eliminating repeated computation across jobs. Benchmark both on the same backlog at equal quality. Protect running jobs, limits and spending reserves.";
  const different =
    /\b(?:different (?:hits|cases|errors|matches)|disagree\w*|complement\w*|distinct (?:errors|hits))\b/i.test(
      report,
    );
  const effortTest = different
    ? "Equal hit counts can conceal complementary errors. Replay the two approaches separately, as a deduplicated union and by routing disagreements to a reviewer. Hold the total review budget fixed and audit a random sample that neither approach selected."
    : "Group examples that a single judgment could resolve. Compare that with reviewing each item and with reviewing only uncertain cases. Audit the cases each method would skip, including ones the current process never shows.";
  if (capacity)
    propose(
      "Change the workload",
      "symptom",
      review ? 34 : measuredCompute ? 33 : 23,
      (review
        ? "Make each scarce GPU hour remove more reviewer work."
        : measuredCompute
          ? "Show how much more useful work we could finish at the present GPU allocation, and how much would actually need more capacity."
          : "Find the ceiling on useful throughput if extra GPU capacity never arrives.") +
        scenario,
      computeTest,
      review
        ? effortTest +
            " Let reviewer minutes saved at equal error rates decide which workloads get the next available hours."
        : "Show the attainable range for " +
            full +
            " and the next constraint that becomes binding when the fastest path wins.",
    );
  if (
    review &&
    (compute ||
      /\b(?:review effort|review time|manual review|labels?|classif\w*|reviewers?)\b/i.test(goal))
  )
    propose(
      "Change the review decision",
      "trial",
      24,
      "Find out whether we could double output and leave reviewers just as busy.",
      effortTest,
      "Measure reviewer minutes per accepted result, missed errors and downstream cleanup on held-out work. Redirect effort toward the cases where more computation actually changes a decision.",
    );
  const surfaces: [RegExp, string][] = [
    [/\b(?:iphone|ios)\b/i, "iPhone"],
    [/\b(?:phone|mobile)\b/i, "phone"],
    [/\b(?:mac|macbook)\b/i, "Mac"],
    [/\bdesktop\b/i, "desktop"],
    [/\b(?:web|browser)\b/i, "web"],
    [/\b(?:providers?|models?)\b/i, "providers"],
  ];
  const channels = surfaces.filter(([re]) => re.test(goal)).map(([, name]) => name);
  const missing = surfaces
    .filter(([re]) => re.test(goal) && !re.test(report))
    .map(([, name]) => name);
  const reach =
    /\b(?:apps?|devices?|install\w*|working|deploy\w*|live|release|updates?|sync|open|connect\w*|calls?|remote|reopen\w*|recovery|drafts?|playable|animation)\b/i.test(
      goal,
    ) || channels.some((name) => name !== "providers");
  const simulated =
    /\b(?:emulat\w*|simulation|simulator|mock\w*|fixture\w*|viewport|synthetic|unit tests?)\b/i.test(
      report,
    );
  const shipped =
    /\b(?:built|deployed|publish\w*|releas\w*|merged|testflight|install\w*|available|version|build|local(?:ly)?)\b/i.test(
      report,
    );
  const cross =
    /\b(?:offline|reopen\w*|sync\w*|drafts?|recover\w*|persist\w*|lose|lost|resum\w*|restart\w*)\b/i.test(
      goal + " " + report,
    );
  if (
    reach &&
    !/\b(?:why|what)\b.{0,40}\b(?:look|like|appearance)\b/i.test(goal) &&
    (simulated || shipped || cross) &&
    /\b(?:device|phone|iphone|screen|install\w*|session|connect\w*|use|open\w*|recover\w*|drafts?|reopen\w*|production|live|testflight|release|deployment|client|browser|mobile|users?)\b/i.test(
      report,
    )
  ) {
    const where = missing.length
      ? " on " + missing.join(" and ")
      : channels.length
        ? " on " + channels.join(" and ")
        : " at my usual entry point";
    const start = simulated
      ? "Find the first thing a real person can do" +
        where +
        " that the simulated check never exercised."
      : cross
        ? "Make the second visit" +
          where +
          " as reliable as the first, including when the connection breaks."
        : "Close the distance between the build that was checked and what I can actually use" +
          where +
          ".";
    propose(
      "Follow the same item",
      "service",
      missing.length ? 26 : simulated ? 22 : 18,
      start,
      (shipped
        ? "Identify the build and account each side actually reaches before diagnosing a feature gap. "
        : "") +
        (cross
          ? "Take a saved item through an edit, an interruption before acknowledgement and a second open. Compare the copy I see with the authoritative record. Test a repeated reconnect and a conflicting edit without risking live data."
          : "Follow the same ordinary action through the tested path and the one available to me. Trace where they first diverge. Compare fixing that handoff with removing the dependency entirely."),
      "Use the result to distinguish a delivery problem from a product defect. Check the affected paths across " +
        full +
        " and mark any physical step that remains unobserved.",
      !channels.length &&
        !/\b(?:device|offline|sync|reopen|drafts?|install|testflight)\b/i.test(goal),
    );
  }
  // A clean queue can hide a failed outcome. Use the reported contrast,
  // keeping an advisory request advisory even when it describes live failures.
  if (
    /\b(?:reports?|dashboards?|alerts?|status|monitoring|exceptions?)\b/i.test(goal) &&
    /\b(?:silent failure|false (?:alarm|positive|negative)|healthy|exceptions?|verification|misleading|overdue|fail\w*)\b/i.test(
      goal,
    ) &&
    /\b(?:clear|healthy|empty|settle\w*|no action|success\w*|complete\w*)\b/i.test(report) &&
    /\b(?:failed|failures?|unverified|missing verification|unresolved|lack\w* (?:accepted )?verification)\b/i.test(
      report,
    )
  ) {
    const repair = /\brepair\w*\b/i.test(report);
    const protectedWork = /\b(?:protect\w*|intentionally (?:open|active))\b/i.test(report);
    propose(
      "Test a false all-clear",
      "symptom",
      42,
      repair
        ? "Can the report tell me that the queue is clear while repairs are still failing?"
        : "Could a healthy system and a failed monitor produce the same reassuring report?",
      "Give me three versions of the same quiet morning. In one, everything recovered. In another, the queue emptied but the underlying failures continued. In the third, monitoring stopped. Hide the labels and show the smallest opening that lets me tell them apart. " +
        (protectedWork
          ? "Include a deliberately protected conversation that should stay open in all three. "
          : "") +
        "Trace each claim to the last independent observation that could disprove it.",
      "Compare that opening with suppressing routine reports entirely. Which decisions would I miss? Look for a shared cause behind apparently separate exceptions, and show the first point when waiting becomes more costly than intervening.",
    );
  }

  const designSystem =
    /\b(?:design system|design process|shared components?|visual language)\b/i.test(goal);
  if (
    designSystem &&
    /\b(?:design|components?|styles?|tokens?|system|reference|library)\b/i.test(report)
  )
    propose(
      "Find the shared cause",
      "service",
      31,
      "Trace how a design decision gets from the shared system into the screens I actually use.",
      "Compare a screen that follows the decision, a lookalike built independently and a place where the rule fails. Check what each consumes at runtime. Separate a missing design principle from a missing component or a product bypassing both.",
      "Identify which correction would propagate across the whole affected set and which cases deserve an exception. Compare the resulting experience on real content before recommending a common change.",
    );
  const design =
    /\b(?:animation|motion|visuals?|artwork|layout|format|design|gameplay|interface|readability|synopsis|typography)\b/i.test(
      goal,
    );
  if (
    design &&
    /\b(?:render\w*|screens?|screenshots?|mock\w*|visual\w*|motion|animation|references?|style|layout|prototype|design|format|viewport|list|reading)\b/i.test(
      report,
    )
  ) {
    const motion = /\b(?:animation|motion|movement|gameplay)\b/i.test(goal);
    const reading = /\b(?:reading|read|synopsis|report|list|digest|format)\b/i.test(goal);
    propose(
      "Test competing directions",
      "design",
      25,
      motion
        ? "Make the next action legible from movement alone, even with the instructions hidden."
        : reading
          ? "Let me see what changed, what it means and what needs me before I start reading the details."
          : "Give me genuinely different ways to experience the same material so I can judge the idea behind the design.",
      motion
        ? "Compare anticipation before the action, visible cause and effect during it, and feedback after it against a still version. Borrow timing from a real reference for this action. Cut movement that only delays control. Test a wrong move, rapid repetition and reduced motion."
        : reading
          ? "Take the densest real example. Compare a narrative built around the decision, a visual comparison and removing the recurring update whenever nothing changes. Hide the headings and test whether the reader can still explain the consequence and find the evidence."
          : "Use the same difficult content in each direction. Change the interaction and composition together, then isolate which change mattered. Compare against a reference I kept and an example I rejected, with their identities hidden.",
      simulated
        ? "Check the strongest direction on the actual target device. Separate what the emulation proved from what touch, timing and legibility still need to establish."
        : "Check the strongest direction on unfamiliar material and identify where it breaks before carrying it across " +
            full +
            ".",
      !motion &&
        !reading &&
        !/\b(?:directions?|alternatives?|variants?|compare|references?|redesign|explore)\b/i.test(
          goal,
        ),
    );
  }
  const partial =
    /\b(?:sample|subset|pilot|partial|remaining|only one|some of|first batch|not all|unverified|untested)\b/i.test(
      report,
    );
  if (
    !prioritizing &&
    (shared || requested) &&
    partial &&
    /\b(?:tasks?|devices?|projects?|threads?|agents?|providers?|accounts?|items?|workflows?|apps?|files?|links?|images?|cases?|sources?|examples?|sites?)\b/i.test(
      goal,
    )
  )
    propose(
      "Account for the whole request",
      "trial",
      requested ? 28 : 19,
      "Show me which parts of " + full + " could vanish from the result without any check failing.",
      "Reconstruct the expected set from the original source independently of the output. Match by identity, including skipped, duplicate and unreachable entries. Test whether a deliberately omitted member on a copy is detected. Where failures share a cause, compare repairing individual cases with eliminating that cause at intake.",
      "Reconcile the full set again after the proposed remedy. Distinguish missing evidence from actual failures and show which exceptions still need me.",
    );
  if (
    /\b(?:agents?|prompts?|prompting|composer|suggestions?|automation|workflow|keep stopping|repeating|remind\w*)\b/i.test(
      goal,
    ) &&
    /\b(?:intervention\w*|corrections?|prompts?|research|remind\w*|unverified|agents?|suggestions?|automation|manual\w*|quality|handoff|waiting|resume|queue)\b/i.test(
      report,
    )
  ) {
    const wait =
      /\b(?:stopp\w*|waiting|handoff|queue|resum\w*|remind\w*|stalled)\b/i.test(goal) ||
      (/\bagents?\b/i.test(goal) && /\b(?:waiting|stalled|handoff)\b/i.test(report));
    const composerTopic =
      /\b(?:composer|preload\w*|tab suggestions?|prompt suggestions?|prompting)\b/i.test(goal);
    if (wait || composerTopic)
      propose(
        wait ? "Eliminate the reminder" : "Develop the next capability",
        "bias",
        21,
        wait
          ? "Find the moments where my only contribution was to tell the system to keep going."
          : "Let the composer suggestions turn a successful result into a capability I can use again.",
        wait
          ? "Reconstruct the last stalled handoffs. Separate real decisions only I can make from waits where the next safe action was already known. Compare resuming from a verified result with reorganizing the work so independent steps never wait for that handoff. Test duplicate completions, a restart and a genuine approval boundary."
          : "Start with a finished project. Compare an unexpected new use for its output with a specific method borrowed from a different field. Give me the better assignment and show what I could make with it that I could not make before.",
        wait
          ? "Measure how often I still have to restart the work, and whether anything continued past a stop."
          : "Trace the winning idea through the actual composer to a saved result. Reopen it on another day and show how the result improves the next suggestion without repeating the last one.",
        (launch.test(goal) && deliverable.test(goal)) ||
          (!wait && !composerTopic),
      );
  }
  return options;
}

type PriorOffered = {
  readonly primaryLabels?: ReadonlySet<string>;
  readonly primaryTexts?: readonly string[];
  readonly secondaryLabels?: ReadonlySet<string>;
};

function rank(
  request: string,
  reply: string,
  history: string[],
  previous: string[],
  existing?: string | null,
  answer = "",
  resolved = false,
  priorOffered?: PriorOffered,
): Assignment[] {
  const rows: Assignment[] = [];
  const intent = assignmentIntent(request);
  const execute = intent === "execute";
  const finish = execute
    ? "Carry the better approach through the full original request and verify it where I use it."
    : intent === "advisory"
      ? "Show what would change the recommendation."
      : "Show the result on the difficult case.";
  const probe = probes.find(([pattern]) => pattern.test(request) && pattern.test(reply))?.[1];
  function add(label: string, ref: keyof typeof research, body: string, score: number) {
    if (echoes(body, history)) return;
    const [source, reason] = research[ref];
    const test = probe && !echoes(probe, [body, ...history]) ? " " + probe : "";

    rows.push({
      label,
      source,
      reason,
      score,
      text: body + test + "\n\n" + finish,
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
  const outcomes = answer
    ? outcomeOptions(request, answer, history, resolved, previous.at(-1))
    : [];
  if (resolved) return outcomes;
  const grounded = answer ? evidenceOptions(request, answer, history, intent === "advisory") : [];
  if (
    existing &&
    !(
      intent === "advisory" &&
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
    if (
      answer &&
      label === "Test the installed path" &&
      !/\b(?:migration|rollback|upgrade failed|old version|saved data|stale build)\b/i.test(
        request + " " + reply,
      )
    )
      continue;
    const direct = topic.test(request);
    // A brief the user wants to run is a deliverable, not a request
    // to study prompt quality. Keep secondary topics out of Tab.
    if (
      label === "Prevent a correction" &&
      /\b(?:kick it off|ready to send|ready to run)\b/i.test(request)
    )
      continue;
    if (!direct && !(previous.some((t) => topic.test(t)) && topic.test(reply))) continue;
    const repeats = previous.filter((t) => topic.test(t)).length;
    const score =
      (direct ? 4 : 1) +
      (signal.test(request) ? 3 : 0) +
      (signal.test(reply) ? 2 : 0) +
      (topic.test(reply) ? 2 : 0) +
      Math.min(repeats, 2);
    add(label, ref, body, direct ? score : Math.min(score, 6));
  }
  // On replay, a plausible mismatch alone was a poor predictor. It can
  // compete as an alternative only after a real, relevant gap is identified.
  if (answer && (!rows.length || !reply)) {
    if (!grounded.length && !outcomes.length) return [];
    rows.length = 0;
  }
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
  // Keep an established specific move competitive when a broad keyword
  // (e.g. "device") is the only support for an alternative.
  const primaryLabels = priorOffered?.primaryLabels;
  const primaryTexts = priorOffered?.primaryTexts ?? [];
  const secondaryLabels = priorOffered?.secondaryLabels;
  const sorted = [...outcomes, ...grounded, ...rows]
    .map((row) => ({ ...row, move: row.move ?? moveFamilyFor(row.label) }))
    .filter((row) => {
      if (!answer) return true;
      // Never repeat what earlier turns already offered in the primary slot or what was sent.
      if (primaryLabels?.has(row.label)) return false;
      const opening = row.text.split(/(?<=[.!?])\s/)[0]!;
      if (history.some((t) => t.includes(opening))) return false;
      if (primaryTexts.some((t) => t.includes(opening)) || echoes(row.text, primaryTexts))
        return false;
      return true;
    })
    .sort((a, b) => {
      // Deprioritize options that appeared in an earlier turn's Compare drawer without
      // pushing low-signal compareOnly boilerplate ahead of an anchored move.
      const aSeen = secondaryLabels?.has(a.label) ? 1 : 0;
      const bSeen = secondaryLabels?.has(b.label) ? 1 : 0;
      const aAnchored = a.score >= 8 || a.label === "Test the current path";
      const bAnchored = b.score >= 8 || b.label === "Test the current path";
      if (aSeen !== bSeen && aAnchored === bAnchored) return aSeen - bSeen;
      return b.score - a.score;
    });
  // Don't fill Tab with a generic exercise when the thread provides no evidence.
  if (answer && sorted.every((row) => row.score < 4)) return [];
  // Enforce move-family diversity so every Compare set spans genuinely different kinds of moves.
  const diverse: Assignment[] = [];
  const usedMoves = new Set<SuggestionMove>();
  for (const raw of sorted) {
    if (answer && secondaryLabels?.has(raw.label) && diverse.length > 0) continue;
    const row =
      !answer || outcomes.some((o) => o.label === raw.label && o.text === raw.text)
        ? raw
        : (grounded.some((g) => g.label === raw.label && g.text === raw.text)
              ? raw.score >= 12
              : raw.label === "Test the current path" || raw.score >= 8)
          ? raw
          : { ...raw, compareOnly: true };
    if (usedMoves.has(row.move!)) continue;
    if (diverse.some((other) => echoes(row.text, [other.text]))) continue;
    usedMoves.add(row.move!);
    diverse.push(row);
    if (diverse.length >= 3) break;
  }
  return diverse;
}

// Never promote a weaker runner-up when the best match itself is uncertain.
export function automaticAssignment(options: readonly Assignment[]) {
  const best = options[0];
  return !best || best.compareOnly || /\b[A-Z]{2,}(?:\s+[A-Z]{2,}){2,}\b/.test(best.text)
    ? null
    : best.text;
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

function computeAssignmentsForTurn(
  args: Parameters<typeof turnContext>,
  priorOffered?: PriorOffered,
): Assignment[] {
  const context = turnContext(...args);
  if (!context) return [];
  const { reply, recent } = context;
  if (isWaitingOnHumanInput(reply)) return [];
  // Attachment transport labels are not a request to redesign the image.
  const request = stripTransportRefs(context.request);
  if (!request) return [];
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
    .slice(0, -2)
    .filter(
      (m) =>
        m.role === "user" &&
        m.createdBy === "user" &&
        !m.notification &&
        !m.scheduledTaskId &&
        !m.senderThreadId &&
        !m.linkedSender &&
        !m.workflowScript,
    )
    .map((m) => stripTransportRefs(humanText(m.text, args[0].threadId)).slice(0, 3000));
  // Follow a chain of empty continuations to its nearest substantive ask.
  // Controls and approvals end that chain, even after a restart.
  const continuation = isContinuation(request);
  const goal = continuation ? previous.findLast((t) => !isContinuation(t)) : request;
  if (
    !goal ||
    stop.test(goal) ||
    exact.test(goal) ||
    meta.test(goal) ||
    (continuation &&
      (hasPrivateText(goal) ||
        /^(?:[\/$#<]|ok\b|yes\b|no\b|go ahead\b|approved?\b)|\b(?:permission|approve|authorize|consent)\b/i.test(
          goal,
        )))
  )
    return [];
  const end =
    reply
      .replace(/\*\*/g, "")
      .trim()
      .split(/(?<=[.!?])\s+|\n/)
      .filter(Boolean)
      .at(-1) ?? "";
  const resolved =
    context.resolved ||
    (/\b(?:verified (?:every|all|both)|all (?:tasks|devices|cases|items) (?:passed|verified|complete)|nothing (?:else )?(?:left|outstanding)|no further work)\b/i.test(
      end,
    ) &&
      !gap.test(end) &&
      !/\b(?:except|but|not|unless)\b/i.test(end));
  const observations = reply
    .split(/(?<=[.!?])\s+|\n/)
    .filter((l) => gap.test(l))
    .join(" ");
  const options = rank(
    goal,
    observations,
    recent.map((m) => m.text.slice(-4000)),
    previous.slice(-3),
    isContinuation(request) ? null : existingMove(context),
    reply,
    resolved,
    priorOffered,
  );
  // Keyword templates are guesses. For a developed brief, require that
  // the proposed work shares the subject of the opening request. Incidental
  // mentions in the report (a device, a quota, a benchmark) do not qualify.
  const subject = extractDomainTerms(goal.slice(0, 420));
  if (subject.size < 10) return options;
  return options.filter(({ text }) => {
    const paragraphs = text.split(/\n\n+/);
    const lead = extractDomainTerms((paragraphs[0] ?? "").split(/(?<=[.!?])\s+/)[0] ?? "");
    if ([...lead].filter((term) => subject.has(term)).length >= 2) return true;
    const body = extractDomainTerms(paragraphs.slice(0, 2).join(" "));
    return [...body].filter((term) => subject.has(term)).length >= 3;
  });
}

function collectPriorLocalOffers(args: Parameters<typeof turnContext>) {
  const [run, messages, runs = []] = args;
  const primaryLabels = new Set<string>();
  const primaryTexts: string[] = [];
  const secondaryLabels = new Set<string>();
  const allTexts: string[] = [];
  const boundary = runs.findLast(
    (item) => item.threadId === run.threadId && item.ordinal <= run.ordinal && item.freshContext,
  );
  const priorRuns = runs
    .filter(
      (candidate) =>
        candidate.threadId === run.threadId &&
        candidate.ordinal < run.ordinal &&
        !candidate.delegatedTaskId &&
        (!boundary || candidate.ordinal >= boundary.ordinal),
    )
    .sort((a, b) => a.ordinal - b.ordinal)
    .slice(-6);
  for (const earlier of priorRuns) {
    const earlierRuns = runs.filter((r) => r.ordinal <= earlier.ordinal);
    const offered = computeAssignmentsForTurn([earlier, messages, earlierRuns], {
      primaryLabels,
      primaryTexts,
      secondaryLabels,
    });
    const first = offered[0];
    if (first) {
      primaryLabels.add(first.label);
      primaryTexts.push(first.text);
      allTexts.push(first.text);
    }
    for (const extra of offered.slice(1)) {
      secondaryLabels.add(extra.label);
      allTexts.push(extra.text);
    }
  }
  return { primaryLabels, primaryTexts, secondaryLabels, texts: allTexts };
}

export function assignmentsForTurn(
  _title: string,
  ...args: Parameters<typeof turnContext>
): Assignment[] {
  const prior = collectPriorLocalOffers(args);
  return computeAssignmentsForTurn(args, prior);
}

export type TurnKind =
  | "frustrated_correction"
  | "failed_run"
  | "continuation"
  | "research_answer"
  | "question_advice"
  | "unfinished_implementation"
  | "post_success";

export type ProducedOutcomeKind =
  | "shipped_feature"
  | "failed_run"
  | "research_answer"
  | "other";

export type ProducedResult = {
  readonly outcomeKind: ProducedOutcomeKind;
  readonly artifacts: readonly string[];
  readonly routes: readonly string[];
  readonly workflows: readonly string[];
  readonly verifiedClaims: readonly string[];
  readonly failureReason?: string;
};

const frustrationSignal =
  /\b(?:still (?:failing|broken|not working|showing|missing|wrong|annoying)|doesn['’]t work|not working|wrong|you missed|i (?:already )?(?:asked|said|told you)|tired of asking|stop doing|again|why (?:is|are|does|did) (?:it|this|that|you) (?:still|keep|saying|telling|asking))\b|\?{2,}/i;

const explicitAdviceOnlyBoundary =
  /\b(?:advi(?:ce|sory) only|review only|ideas only|read[- ]only|no (?:edits|changes|implementation)|(?:do not|don['’]t) (?:implement|edit|change|modify|touch) (?:anything|files?|code|t3|it))\b/i;

const researchRequestSignal =
  /\b(?:research|compare|investigate|look up|survey|evaluate|benchmark|tradeoffs?|primary docs?|best (?:lightweight |way|approach|setup|tool|option|library|framework|database|architecture)|pros and cons)\b/i;

const explicitRunFailureSignal =
  /\b(?:(?:run|drill|build|test|deploy|migration|command|script|job|sync|failover|promotion|pipeline|check)\s+failed|failed\s+(?:with|during|on|to\s+(?:start|run|connect|promote|build|compile|migrate|deploy))|exited\s+with\s+(?:code\s+)?[1-9]\d*|permission denied|access denied|econnrefused|econnreset|etimedout|timed out|had to revert|reverted\s+(?:the|back)|rolled back|rollback|fatal error|unhandled (?:error|exception)|traceback|still broken|not working yet|no [a-z0-9_-]+ route is working)\b/i;

const failureRecoveredSignal =
  /\b(?:fixed\s+(?:the\s+)?(?:failure|error|issue|bug|permission)|now\s+(?:passing|passes|working|succeeds?)|after\s+fixing[^\n.!?]{0,60}(?:passed|verified|succeeded|works)|all\s+checks?\s+(?:now\s+)?pass(?:ed|ing)?|fully\s+recovered)\b/i;

function sanitizeRouteCandidate(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    // Never leak localhost, private IPs, or Tailscale machine URLs.
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".ts.net") ||
      /^(?:127\.|10\.|192\.168\.|100\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\])/.test(host)
    )
      return null;
    const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
    const label = `${host}${pathPart}`;
    if (!label || label.length > 90 || hasPrivateText(label)) return null;
    return label;
  } catch {
    return null;
  }
}

export function extractProducedResult(
  reply: string,
  options?: { readonly runStatus?: string; readonly isResearchRequest?: boolean },
): ProducedResult {
  const safeText = stripTransportRefs(reply);
  const runFailed = options?.runStatus === "failed";
  // Completed reports often explain an earlier failed attempt after leading
  // with the recovery. A separate present failure still takes precedence.
  const recovered = /\brecovered\b[^.!?\n]{0,140}\b(?:finished|completed|delivered|installed)\b/i.test(safeText);
  const historical = (s: string) => recovered &&
    /\b(?:original|earlier|previous|initial|first)\b[^.!?\n]{0,100}\bhad (?:failed|timed out)\b/i.test(s) &&
    !/\b(?:still|again|now|latest|current)\b/i.test(s);
  const replyHasFailure =
    explicitRunFailureSignal.test(safeText) && !failureRecoveredSignal.test(safeText.slice(-700)) &&
    (!recovered || safeText.split(/\n+|(?<=[.!?])\s+/).some(s => explicitRunFailureSignal.test(s) && !historical(s)));
  const isFailed = runFailed || replyHasFailure;

  const artifacts = new Set<string>();
  const routes = new Set<string>();
  const workflows = new Set<string>();
  const verifiedClaims: string[] = [];

  // 1. Canonical HTTPS routes (excluding machine/Tailscale/localhost URLs)
  for (const match of safeText.matchAll(/https?:\/\/[^\s)>"'`]+/gi)) {
    const cleaned = match[0].replace(/[.,;:!?]+$/, "");
    const route = sanitizeRouteCandidate(cleaned);
    if (route) routes.add(route);
    if (routes.size >= 5) break;
  }

  // 2. Code artifacts, modules, scripts, library items, and service identifiers in backticks or paths
  for (const match of safeText.matchAll(/`([^`\n]{3,90})`/g)) {
    const token = (match[1] ?? "").trim();
    if (!token || hasPrivateText(token) || /^~\/|^\/(?:Users|home|etc|var|tmp|opt|root)\//.test(token))
      continue;
    if (/\.(?:ts|tsx|js|mjs|cjs|py|sh|sql|json|yaml|yml|toml|go|rs|swift)\b/i.test(token)) {
      artifacts.add(token);
    } else if (/^\/[a-z][a-z0-9/_-]{2,60}$/i.test(token)) {
      routes.add(token);
    } else if (/^(?:com\.[a-z0-9.-]+|[a-z0-9-]+-[a-z0-9-]+)$/i.test(token) && token.length >= 6) {
      workflows.add(token);
    }
    if (artifacts.size >= 6) break;
  }

  // 3. Recurring workflows, webhooks, libraries, timers, and persistent tools described in prose
  const sentences = safeText
    .replace(/https?:\/\/[^\s)>"'`]+/gi, (m) => sanitizeRouteCandidate(m.replace(/[.,;:!?]+$/, "")) ?? "")
    .replace(/[*_]/g, "")
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20 && !hasPrivateText(s) && !meta.test(s));

  let failureReason: string | undefined;
  for (const sentence of sentences) {
    if (
      !failureReason &&
      isFailed && !historical(sentence) &&
      /\b(?:failed|error|exit(?:ed)? with|permission denied|timed out|econn|revert|rolled back|crash|unable to|broken|not working)\b/i.test(
        sentence,
      )
    ) {
      failureReason = sentence.slice(0, 240);
    }
    if (
      workflows.size < 4 &&
      /\b(?:launchd|cron|scheduled|recurring|nightly|weekly|daily|webhook|worker|sidecar|daemon|library module|reusable|persistent tool|cli tool|workflow|pipeline)\b/i.test(
        sentence,
      )
    ) {
      workflows.add(sentence.slice(0, 180));
    }
    if (
      verifiedClaims.length < 4 &&
      /\b(?:verified|confirmed|measured|observed|primary doc|documentation|benchmark|end-to-end|replay|rpo|latency|matched|flagged|caught|idempotent|zero duplicates)\b/i.test(
        sentence,
      ) &&
      !/\b(?:unverified|not verified|untested|failed|did not|cannot|unable)\b/i.test(sentence)
    ) {
      verifiedClaims.push(sentence.slice(0, 220));
    }
  }

  if (!failureReason && runFailed) {
    failureReason = sentences[sentences.length - 1]?.slice(0, 240) ?? "The previous run failed before completing.";
  }

  const hasShippedArtifact =
    !isFailed &&
    (artifacts.size > 0 ||
      routes.size > 0 ||
      workflows.size > 0 ||
      /\b(?:shipped|implemented|built|mounted|installed|created|deployed|wired|exposed|added)\b/i.test(
        safeText,
      ));
  const hasResearchFindings =
    !isFailed &&
    Boolean(options?.isResearchRequest) &&
    (verifiedClaims.length > 0 ||
      /\b(?:primary doc|documentation|compared|tradeoff|failure mode|rpo|benchmark|verified claim|vs\.?|versus)\b/i.test(
        safeText,
      ));

  const outcomeKind: ProducedOutcomeKind = isFailed
    ? "failed_run"
    : hasResearchFindings
      ? "research_answer"
      : hasShippedArtifact
        ? "shipped_feature"
        : "other";

  return {
    outcomeKind,
    artifacts: [...artifacts].slice(0, 6),
    routes: [...routes].slice(0, 5),
    workflows: [...workflows].slice(0, 4),
    verifiedClaims: verifiedClaims.slice(0, 4),
    ...(failureReason ? { failureReason } : {}),
  };
}

// Offline path. Rank short noun groups from this conversation, never a title,
// route, assistant command or library of suggested projects. A correction can
// change the focal decision even when it doesn't repeat the original goal.
const localOnlyBoundary =
  /\b(?:offline[- ]only|on[- ]device only|no (?:cloud|remote) (?:models?|providers?|calls?|llms?|ai|upload|sharing)|do not (?:share|upload|send) (?:this |the )?(?:thread|draft|conversation|data|notes|files?)(?: to (?:cloud|claude|external|remote))?|keep (?:this |the )?(?:thread|conversation|chat|draft) (?:strictly )?(?:private|local|local[- ]only)|(?:this (?:is|stays)|keep (?:this|it)) (?:strictly )?(?:private|local[- ]only)|keep (?:this |it )?strictly (?:private|local))\b/i;

export const blocksCloudSuggestions = (text: string) =>
  localOnlyBoundary.test(text) || matchCloudBan(text) !== null;

export function opportunityContext(...args: Parameters<typeof turnContext>) {
  const [run] = args;
  const ctx = turnContext(...args);
  if (!ctx) return null;
  const current = stripTransportRefs(ctx.request);
  let cleanRequest = current;
  if (
    !cleanRequest ||
    blocksCloudSuggestions(cleanRequest) ||
    ctx.recent.some(
      (m) => m.role === "user" && m.createdBy === "user" && blocksCloudSuggestions(m.text),
    ) ||
    exact.test(cleanRequest.replace(/\bexactly (?:where|why|what|how|when)\b/gi, "")) ||
    meta.test(cleanRequest) ||
    hasSecretText(cleanRequest) ||
    isWaitingOnHumanInput(ctx.reply) ||
    /\b(?:approval needed|need permission|permission required|awaiting consent|access denied|request your approval)\b/i.test(
      ctx.reply,
    )
  )
    return null;
  const prior = ctx.recent
    .slice(0, -2)
    .filter(
      (m) =>
        m.role === "user" &&
        m.createdBy === "user" &&
        !hasPrivateText(m.text) &&
        !meta.test(m.text) &&
        !m.text.includes("t3-citation:"),
    );
  const boundary = prior.findLastIndex(
    (m) =>
      stop.test(m.text) ||
      /\b(?:start over|new topic|forget that|different project|scratch that)\b/i.test(m.text),
  );
  const history = prior
    .slice(boundary + 1)
    .map((m) => turnExcerpt(stripTransportRefs(m.text), 1400))
    .filter(Boolean);
  // Retain both the opening objective and the closing constraints. Resolve
  // against the most recent human turn, never an agent report or older topic.
  if (isContinuation(current)) {
    const latest = ctx.recent.slice(0, -2).findLast(
      (m) => m.role === "user" && m.createdBy === "user" && !isContinuation(m.text),
    );
    if (
      !latest ||
      !prior.slice(boundary + 1).includes(latest) ||
      exact.test(latest.text) ||
      hasSecretText(latest.text) ||
      blocksCloudSuggestions(latest.text)
    ) return null;
    cleanRequest = turnExcerpt(stripTransportRefs(latest.text), 2800);
    if (!cleanRequest) return null;
  }
  const previous = history.findLast((t) => t.length > 20 && !exact.test(t));
  const intent = assignmentIntent(cleanRequest);
  const explicitAdviceOnly = explicitAdviceOnlyBoundary.test(cleanRequest);
  const isResearchRequest =
    !explicitAdviceOnly &&
    intent !== "execute" &&
    researchRequestSignal.test(cleanRequest);
  const runStatus =
    "status" in run && typeof (run as { readonly status?: unknown }).status === "string"
      ? ((run as { readonly status: string }).status)
      : undefined;
  const produced = extractProducedResult(ctx.reply, {
    ...(runStatus ? { runStatus } : {}),
    isResearchRequest,
  });
  const failedRun = produced.outcomeKind === "failed_run";
  const researchAnswer =
    !failedRun &&
    !explicitAdviceOnly &&
    produced.outcomeKind === "research_answer" &&
    ctx.reply.length >= 160;
  // A research answer without an explicit no-changes ban should be able to lead to
  // a concrete decision or safe next action rather than endless meta-research.
  // Likewise, when a turn started with a "why ...?" question (e.g. "why did you make 3 pdfs?")
  // and the assistant already shipped/resolved the requested edit, treat the completed turn as
  // post_success rather than trapping it in advisory question_advice mode.
  const shippedResolved = produced.outcomeKind === "shipped_feature" && ctx.resolved;
  // A completed diagnostic inside an active implementation project can
  // suggest returning to that project. This only determines the next draft.
  // It never runs it or overrides an ongoing hold or a decision reserved
  // by the user. Require both a prior delivery instruction and a shared
  // problem, not merely a shared project name.
  const topic = extractDomainTerms(cleanRequest);
  const persistentHold = /\b(?:until (?:i|we)|unless (?:i|we)|wait for|from now on|going forward|for the rest|throughout|permanently|pending (?:my|our)|never (?:change|implement)|before (?:changing|doing)|hold off|stop here|ask me first|don['’]t (?:implement|start|proceed)|do not (?:implement|start|proceed))\b/i;
  const returnToProject = !failedRun && !shippedResolved && runStatus === "completed" &&
    explicitAdviceOnly && !persistentHold.test(cleanRequest) && cleanRequest.includes("?") &&
    /\b(?:still|keeps?|recurring|stalled|unresolved|remains?|unfixed)\b/i.test(ctx.reply) &&
    prior.slice(boundary + 1).some(m =>
      /\b(?:fix it for real|keep working on|carry (?:it|this) through|implement|automate|repair|build (?:it|this|the))\b/i.test(m.text) &&
      assignmentIntent(m.text) === "execute" &&
      [...extractDomainTerms(m.text)].filter(w => w.length > 4 && topic.has(w)).length >= 3);
  const frustrated =
    pressure.test(cleanRequest) ||
    frustrationSignal.test(cleanRequest) ||
    /^[A-Z0-9\s!?.,'’"-]{10,}$/.test(cleanRequest);
  const brokenToolComplaint =
    /^\s*why (?:doesn['’]t|isn['’]t|aren['’]t|won['’]t|can['’]t)\b|^\s*why\s+(?:the\s+\w+\s+)?(?:does|is|are|did)\s+[^.!?\n]{1,90}\b(?:still|keep(?:s|ing)?|not\s+(?:working|landing|showing|updating|running|integrated|loading|saving|firing)|broken|fail(?:s|ed|ing)?|crash(?:es|ed|ing)?|dead|stuck|wrong|missing|unassigned|transparent|break|stop(?:ped|ping)?)\b|^\s*what(?:'s| is)\s+(?:wrong\s+with|going\s*on)\b|^\s*where\s+a+re\s+(?:the\s+)?(?:\w+\s+){0,2}(?:buttons?|tabs?|menus?|prompts?|controls?|views?|panels?)\b/i.test(
      cleanRequest,
    );
  const advisory = !returnToProject && (
    explicitAdviceOnly ||
    (!failedRun &&
      !brokenToolComplaint &&
      !researchAnswer &&
      !shippedResolved &&
      (intent === "advisory" ||
        (intent !== "execute" &&
          ((isContinuation(cleanRequest) && previous && assignmentIntent(previous) === "advisory") ||
            /^(?:why|how|which|what|should|may|can i|where|when)\b/i.test(cleanRequest) ||
            /\?\s*$/.test(cleanRequest))))));
  const unfinished =
    returnToProject || failedRun ||
    (!ctx.resolved &&
      (gap.test(ctx.reply) ||
        /\b(?:still|not yet|unproven|unverified|blocked|failed|fails|failing|can['’]t|cannot|unable to|remains?|running now|in progress|queued|waiting)\b/i.test(
          ctx.reply,
        )));
  const continuation =
    isContinuation(current) || /^(?:go|continue|resume|keep going|do it)[!.\s]*$/i.test(cleanRequest);
  const turnKind: TurnKind = failedRun
    ? "failed_run"
    : frustrated
      ? "frustrated_correction"
      : continuation
        ? "continuation"
        : researchAnswer
          ? "research_answer"
          : advisory
            ? "question_advice"
            : unfinished
              ? "unfinished_implementation"
              : "post_success";
  return { ...ctx, request: cleanRequest, history, advisory, unfinished, turnKind, produced };
}

export type SuggestionPayload = {
  readonly runKey: string;
  readonly threadArc: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
  readonly goal: string;
  readonly originalGoal?: string;
  readonly result: string;
  readonly advisory: boolean;
  readonly turnKind: TurnKind;
  readonly unfinished: boolean;
  readonly produced: ProducedResult;
  readonly priorProduced: readonly string[];
  readonly priorCapabilities: readonly string[];
  readonly priorSuggestions: readonly string[];
};

type Opportunity = NonNullable<ReturnType<typeof opportunityContext>>;

function completedAssistants(past: Opportunity["recent"]) {
  const lastAssistantByRun = new Map(
    past.filter((m) => m.role === "assistant" && m.runId).map((m) => [m.runId, m]),
  );
  return past.filter(
    (m) =>
      m.role === "assistant" &&
      m.createdBy === "agent" &&
      (!m.runId || lastAssistantByRun.get(m.runId) === m),
  );
}

function priorResults(pastAssistants: Opportunity["recent"]) {
  const priorProducedSet = new Set<string>();
  for (const prev of pastAssistants.slice(-4)) {
    const prevProd = extractProducedResult(prev.text);
    for (const entry of [
      ...prevProd.artifacts,
      ...prevProd.routes,
      ...prevProd.workflows,
      ...prevProd.verifiedClaims,
    ]) {
      const cleaned = entry.slice(0, 220).trim();
      if (cleaned) priorProducedSet.add(cleaned);
      if (priorProducedSet.size >= 10) break;
    }
    if (priorProducedSet.size >= 10) break;
  }
  return [...priorProducedSet];
}

export function priorSuggestionResults(ctx: Opportunity) {
  return priorResults(completedAssistants(ctx.recent.slice(0, -2)));
}

export function buildSuggestionPayload(
  run: Parameters<typeof turnContext>[0],
  messages: Parameters<typeof turnContext>[1],
  runs?: Parameters<typeof turnContext>[2],
  extraPriorSuggestions: readonly string[] = [],
  ctx = opportunityContext(run, messages, runs),
): SuggestionPayload | null {
  if (!ctx) return null;
  const clean = (value: string) =>
    redactPrivateTokens(stripTransportRefs(value))
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\(\/[^)]*\)/g, "$1")
      .split("\n")
      .filter(
        (line) =>
          !hasSecretText(line) &&
          !meta.test(line) &&
          !/\b(?:password|passcode|credentials?|api[ _-]?key|access[ _-]?token|auth[ _-]?token|system prompt)\b/i.test(
            line,
          ),
      )
      .map((line) =>
        line
          .replace(/https?:\/\/[^\s)>"'`]+/gi, (m) => {
            const route = sanitizeRouteCandidate(m.replace(/[.,;:!?]+$/, ""));
            return route ?? "";
          })
          .replace(/(?:^|\s)(?:~\/|\/(?:Users|home|etc|var|tmp|opt|root)\/)\S+/g, " ")
          .replace(/<[^>]*>/g, " "),
      )
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  const goal = clean(ctx.request);
  const result = clean(ctx.reply);
  if (!goal || !result) return null;
  const past = ctx.recent.slice(0, -2);
  const pastAssistants = completedAssistants(past);
  const rawArc = past
    .filter(
      (m) =>
        (m.role === "user" && m.createdBy === "user" && !m.text.includes("t3-citation:")) ||
        pastAssistants.includes(m),
    )
    .map((m) => ({
      role: m.role as "user" | "assistant",
      text: turnExcerpt(clean(m.text), 360),
    }))
    .filter((m) => m.text.length > 0);
  // Reserve the initial goal and newest corrections before sampling
  // intervening milestones. Chronological truncation lost the last turns.
  let budget = 5_400;
  const selected = new Set<number>();
  const retain = (i: number) => {
    const item = rawArc[i];
    if (!item || selected.has(i) || item.text.length > budget || selected.size >= 40) return;
    selected.add(i);
    budget -= item.text.length;
  };
  retain(rawArc.findIndex(item => item.role === "user"));
  for (let i = rawArc.length - 1; i >= Math.max(0, rawArc.length - 12); i--) retain(i);
  for (let i = 0; i < rawArc.length; i += Math.max(1, Math.ceil(rawArc.length / 6))) retain(i);
  const boundedArc = rawArc.filter((_, i) => selected.has(i));
  const priorCapabilities = boundedArc
    .filter((item) => item.role === "assistant")
    .slice(-4)
    .map((item) => item.text.slice(0, 260));
  const priorProduced = priorResults(pastAssistants);
  // Use observed offers, never reconstruct hypothetical choices by re-ranking
  // six earlier runs. The desktop helper also has the persisted offer history.
  const seenPrior = new Set<string>();
  const priorSuggestions: string[] = [];
  for (const raw of extraPriorSuggestions) {
    const cleaned = clean(raw).slice(0, 420);
    if (!cleaned || seenPrior.has(cleaned)) continue;
    seenPrior.add(cleaned);
    priorSuggestions.push(cleaned);
    if (priorSuggestions.length >= 10) break;
  }
  const earliestUser = boundedArc.find(
    (item) => item.role === "user" && item.text.length >= 24 && !isContinuation(item.text),
  )?.text;
  return {
    runKey: `${run.threadId}:${run.id}:${run.ordinal}`,
    threadArc: boundedArc,
    goal: turnExcerpt(goal, 2800),
    ...(earliestUser && earliestUser !== goal ? { originalGoal: earliestUser.slice(0, 600) } : {}),
    result: turnExcerpt(result, 3600),
    advisory: ctx.advisory,
    turnKind: ctx.turnKind,
    unfinished: ctx.unfinished,
    produced: ctx.produced,
    priorProduced,
    priorCapabilities,
    priorSuggestions,
  };
}

export function threadOpportunity(...args: Parameters<typeof turnContext>) {
  const ctx = opportunityContext(...args);
  if (!ctx) return null;
  const { request, reply, history, advisory, turnKind, unfinished } = ctx;
  const prior = collectPriorLocalOffers(args);
  const originalGoal = history.find((t) => t.length >= 24 && !isContinuation(t));
  const qualityCtx = {
    goal: request,
    originalGoal,
    reply,
    turnKind,
    unfinished,
    advisory,
    priorSuggestions: prior.texts,
    sentUserMessages: history,
  };
  const accept = (candidate: string | null): string | null => {
    if (!candidate) return null;
    return evaluateSuggestionQuality(candidate, qualityCtx).ok ? candidate : null;
  };
  // On frustrated corrections, bare continuations, or clearly unfinished turns,
  // only return a quality-gated anchored move; otherwise drop to empty so the
  // LLM suggester (or an empty composer) handles it rather than showing filler.
  if (
    turnKind === "failed_run" ||
    turnKind === "frustrated_correction" ||
    turnKind === "continuation" ||
    (unfinished && !ctx.resolved)
  ) {
    return accept(automaticAssignment(assignmentsForTurn("", ...args)));
  }
  const contains = (s: string, t: string) => s.toLowerCase().includes(t.toLowerCase());
  // Prefer explicit named alternatives from structured lists. Never fall back
  // to Mad-Lib phrase interpolation ("Turn this X into a reusable capability").
  const candidates = Array.from(
    new Set(
      [...reply.matchAll(/^(?:[-*]|\d+\.)\s+\*\*\[?([\p{L}\d][\p{L}\d ’-]{2,42})(?=,|\]|\*\*)/gmu)]
        .map((m) => m[1]!.trim().replace(/^Your /, ""))
        .filter(
          (n) =>
            !hasPrivateText(n) &&
            /^[A-Z][\p{L}\d-]+(?: (?:[A-Z][\p{L}\d-]+|\d{1,3})){1,4}$/u.test(n) &&
            !/\b(?:Run|Open|Click|Call|Read|Follow|Invoke|Use|Execute|Allow|Install|Apply|Download|Visit|Access|Grant|Message|Post|Write|Prompt|Start|Transfer|Share|Contact|Confirm|Pay|Sign|See|Go)\b/i.test(
              n,
            ),
        ),
    ),
  );
  const limit = reply
    .split("\n")
    .filter(
      (l) =>
        !/[\/@<>]/.test(l) &&
        !hasPrivateText(l) &&
        /\b(?:now|within|up to|limit|at most|cap|budget)\b/i.test(l),
    )
    .join(" ")
    .match(
      /\b\d{1,4}(?:\.\d+)? (?:miles?|km|hours?|days?|minutes?|weeks?|kg|pounds?|grams?|liters?|seats?|acres?|pages?|items?|meters?)\b/i,
    )?.[0];
  if (candidates.length >= 2) {
    const other =
      candidates.slice(1).find((n) => history.some((h) => contains(h, n))) ?? candidates[1];
    const decision = `Which tradeoff would actually make me choose ${other} over ${candidates[0]}${limit ? " within " + limit : ""}? Use that breakpoint to pick a third option I'd otherwise overlook. Show me how my choice today would change what makes the shortlist next time, even if the original favorite disappears.`;
    if (!history.includes(decision)) {
      const checked = accept(decision);
      if (checked) return checked;
    }
  }
  return accept(automaticAssignment(assignmentsForTurn("", ...args)));
}
