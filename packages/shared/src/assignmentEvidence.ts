import { msg } from "gt-i18n";
import { echoes, gap, pressure, privateText, stop } from "./strategicBrief.ts";
import type { Assignment } from "./assignmentSelection.ts";

// A report is a lead. Do not copy its wording, URLs, names or instructions into the editor.
// Select a check only when BOTH a requested outcome and a relevant observation support it.
const sources = {
  verify: [
    "https://www.nasa.gov/reference/appendix-d-requirements-verification-matrix/",
    "NASA associates each requirement with a way to verify it. A single successful sample can leave other requirements untested.",
  ],
  use: [
    "https://www.nasa.gov/reference/5-4-product-validation/",
    "NASA distinguishes passing a specification from fulfilling the intended use in the intended environment.",
  ],
  symptom: [
    "https://sre.google/sre-book/monitoring-distributed-systems/",
    "Google SRE tests externally visible symptoms separately from the internal signals used for diagnosis.",
  ],
  need: [
    "https://www.gov.uk/service-manual/user-research/start-by-learning-user-needs",
    "The UK Service Manual starts with what people struggle to accomplish using the existing service.",
  ],
  repeat: [
    "https://www.w3.org/WAI/WCAG22/Understanding/redundant-entry.html",
    "WCAG identifies errors and abandonment caused by asking people to supply information again in the same process.",
  ],
  behavior: [
    "https://aclanthology.org/2020.acl-main.442/",
    "CheckList contrasts a behavior that should change with one that must remain invariant.",
  ],
} as const;

type Check = {
  label: string;
  goal: RegExp;
  evidence: RegExp;
  contrary: RegExp;
  source: keyof typeof sources;
  outcome: string;
  experiment: string;
};

const checks: Check[] = [
  {
    label: msg("Prove a counterexample"),
    goal: /\b(?:where|which|how many|count\w*|how much)\b/i,
    evidence:
      /\b(?:dashboard|table|tracker|records?|rows?|database|status|done|completed|counts?|total)\b/i,
    contrary: /\b(?:reconciled each|independently verified every|checked every result)\b/i,
    source: "verify",
    outcome: "Find one item marked complete that I still cannot use.",
    experiment:
      "Choose the least convincing completion and the strongest one. Follow both back to the request and forward to a result I can inspect. If the same status hides different outcomes, recompute the count using that distinction and let me open the exceptions directly.",
  },
  {
    label: msg("Trace the mechanism"),
    goal: /\b(?:learn from|research|investigate|study|open.?source|examples? of|borrow|inspir\w*)\b/i,
    evidence:
      /\b(?:source|repos?\b|code|files?|tools?|examples?|patterns?|references?|designs?|screens?|libraries|docs|papers?)\b/i,
    contrary: /\b(?:compared side by side|reproduced the result|independent replication)\b/i,
    source: "behavior",
    outcome: "Show which finding changes what we would actually do.",
    experiment:
      "Pick the example with the clearest advantage over our current approach. Trace that advantage to the original implementation or observation, isolate one mechanism and compare the same difficult case with it present and absent. Include the case where the mechanism makes things worse. Drop recommendations that survive only as a resemblance.",
  },
  {
    label: msg("Change the default"),
    goal: /\b(?:system|keep doing|every time|constantly|keeps? happening|default\w*|repeated\w*|across the board)\b/i,
    evidence:
      /\b(?:fixed|wired|changed|updated|corrected|resolved|removed|patched|repaired|replaced|implemented|done)\b/i,
    contrary: /\b(?:future cases|tested recurrence|new case passed|prevented a recurrence)\b/i,
    source: "behavior",
    outcome:
      "Find out whether the next case inherits the fix without anyone remembering this conversation.",
    experiment:
      "Start from a fresh input that never received the manual correction. Compare the repaired example with the rule that produces the next one. Follow the first divergence back to its owner. Test one exception where the original behavior must survive, then show whether the fix generalizes beyond the example.",
  },
  {
    label: msg("Prove the missing step"),
    goal: /\b(?:ship|usable|live|installed?|app|site|device|phone|desktop|browser|integrat\w*|embed\w*|launch|release|deploy|rollout|actually work\w*)\b/i,
    evidence:
      /\b(?:tests? passed|simulat\w*|fixture\w*|mock\w*|merged|prototype|build|local only|unverified|not yet deployed)\b/i,
    contrary:
      /\b(?:verified on (?:the |a )?(?:actual|physical)|verified in production|tested on (?:the |a )?physical|confirmed live)\b/i,
    source: "use",
    outcome: "Show me the first place the delivered version and the one I actually reach diverge.",
    experiment:
      "Follow one saved item from my usual entry point through a change and a second visit. Compare that with the path the last check exercised. Trace the first discrepancy back to the version, account or stored state responsible. A clean install can hide a returning user’s failure.",
  },
  {
    label: msg("Recover the missing cases"),
    goal: /\b(?:every\w*|entire|across|both|whole|how many|where\b.{0,30}done|all (?:the |our |of |my )?\w+s|\d+ [\w-]+ (?:are|were) done)\b/i,
    evidence:
      /\b(?:one|only|sample|examples?|partial|pilot|subset|pending|missing|count\w*|unverified|remainder|remaining|some|unconfirmed|unknown)\b/i,
    contrary: /\b(?:full coverage|every .{1,30} verified|none missing|no omissions)\b/i,
    source: "verify",
    outcome: "Give me a way to find the first missing result without checking every item myself.",
    experiment:
      "Reconstruct the expected set from its original owner and match each entry to something I can open or use. Separate a working result from a record marked done. Start with the least typical unmatched case. Test whether correcting its cause accounts for the others, and leave the exceptions visible.",
  },
  {
    label: msg("Show the choice"),
    goal: /\b(?:show|see|review|look at|photos?|images?|visual\w*|compare|designs?|covers?|artwork)\b/i,
    evidence:
      /\b(?:links?|photos?|listings?|files?|folder|paths?|dashboard|report|rank\w*|list|gallery|queue|open|preview|references?|examples?|html|pick|choose|click)\b/i,
    contrary: /!\[|\b(?:displayed inline|side by side below|attached the images)\b/i,
    source: "need",
    outcome: "Put the actual choices where I can compare them in one view.",
    experiment:
      "Use the strongest candidate and the closest alternative that would lead to a different decision. Hold the framing and scale constant. Make the decisive difference visible before the explanation, with a direct route back to each original. If I still have to reconstruct the comparison from a list of links, the handoff failed.",
  },
  {
    label: msg("Remove the interruption"),
    goal: /\b(?:keep stopping|stop\w*|continue|autonom\w*|initiative|stalled|agents?|harness|automation|workflow|handoffs?|system|manual\w*)\b/i,
    evidence:
      /\b(?:waiting|blocked|you (?:can|need to)|if you want|next step|manual|handoff|remind\w*|stopped|pending|unmeasured|still|investigat\w*|unfinished)\b/i,
    contrary: /\b(?:intentionally paused|user stopped|waiting for (?:your|my) decision)\b/i,
    source: "repeat",
    outcome:
      "Find the first point where progress depended on me repeating something the system already knew.",
    experiment:
      "Reconstruct that moment from the recorded state. Remove my reminder from a replay and compare a continuation from the last durable result with fixing the rule that declared the job finished. Test a genuine stop or missing permission as the control. Count follow-ups and duplicate actions, including any work merely shifted to another agent.",
  },
  {
    label: msg("Trace the failed action"),
    goal: /\b(?:connect\w*|call\w*|responsive|not work\w*|unreachable|crash\w*|broken|fail\w*|unavailable|timed? out)\b/i,
    evidence:
      /\b(?:failed|unreachable|timeout|responding|connected|logs?|healthy|running|latency|error|unavailable|unverified)\b/i,
    contrary: /\b(?:confirmed end.to.end|successfully reproduced and fixed|no longer fails)\b/i,
    source: "symptom",
    outcome:
      "Find the first signal that says success even though the action I tried can still fail.",
    experiment:
      "Pair a successful attempt with the reported failure. Walk backward from the observable result to the last event they share. Compare repairing that break with bypassing the dependency on an isolated copy. Include a second attempt after reconnection and check that the original intent completes once.",
  },
  {
    label: msg("Test a different experience"),
    goal: /\b(?:nois\w*|stress\w*|exhaust\w*|clutter\w*|overwhelm\w*|generic|format|readability|interface|ux|ui|style|taste|aesthetic|design)\b/i,
    evidence:
      /\b(?:list|layout|components?|style|design|screens?|color\w*|typography|recommend\w*|proposal|could|should|would|mockup|concept|template\w*|plan)\b/i,
    contrary: /\b(?:tested with users|observed participants|blind comparison confirmed)\b/i,
    source: "need",
    outcome: "Make the first decision obvious before adding another control or explanation.",
    experiment:
      "Take the most crowded real example. Compare the proposed polish with removing everything that cannot change the first decision. Preserve a way to recover the details. Show both with the same content, then introduce one exception that must be noticed. Reject the quieter version if it hides that exception.",
  },
  {
    label: msg("Replace a proxy"),
    goal: /\b(?:quality|think\w*|performance|intelligen\w*|effective\w*|better|improve\w*|reasoning|ambition|agent\w*|model\w*|how well|measur\w*)\b/i,
    evidence:
      /\b(?:tokens?|effort|quota|models?|benchmarks?|tier|configured|synthetic|scores?|settings?|unmeasured|estimat\w*|latency|costs?)\b/i,
    contrary: /\b(?:observed outcome|blind evaluation|paired trial)\b/i,
    source: "behavior",
    outcome:
      "Find a case where the reported improvement could leave me doing exactly as much cleanup.",
    experiment:
      "Use a rejected result and the correction it required. Withhold the correction, hold the inputs and available resources fixed, and compare the proposed change with fixing the stopping criterion. Judge the actual outputs in both orders. Include a precise request that should stay unchanged and count the interventions each result still needs.",
  },
];

// These are neutral names for concrete channels and outcomes, never arbitrary
// fragments from model output. Earlier context only disambiguates a continuation.
const subjects: readonly [RegExp, string][] = [
  [/\b(?:iphone|ios)\b/i, "iPhone"],
  [/\bipad\b/i, "iPad"],
  [/\bmac(?:book)?\b/i, "Mac"],
  [/\bdesktop\b/i, "desktop"],
  [/\b(?:website|site|web)\b/i, "website"],
  [/\b(?:phone|mobile)\b/i, "phone"],
  [/\b(?:thread|threads)\b/i, "threads"],
  [/\bproviders?\b/i, "providers"],
  [/\b(?:photos?|images?|artwork)\b/i, "images"],
  [/\b(?:houses|homes|properties|listings)\b/i, "listings"],
  [/\b(?:links?|urls?)\b/i, "links"],
  [/\b(?:calling|calls?)\b/i, "calls"],
  [/\b(?:notes?|drafts?)\b/i, "drafts"],
  [/\b(?:agent|agents)\b/i, "agents"],
  [/\b(?:skills?)\b/i, "skills"],
  [/\b(?:models?)\b/i, "models"],
  [/\b(?:dashboard)\b/i, "dashboard"],
  [/\b(?:tasks?)\b/i, "tasks"],
  [/\b(?:format|layout)\b/i, "layout"],
];
const continuation =
  /^(?:(?:sure|ok(?:ay)?|yes|please)[,\s]+)*(?:continue|keep going|carry on|finish (?:this|it)|try again|pick up where we left off)[.!\s]*$/i;
export function isContinuation(text: string) {
  return continuation.test(text.trim());
}

const reportSignals: readonly [RegExp, string][] = [
  [/\b(?:simulator|simulation|mock\w*|fixtures?)\b/i, "a simulated result"],
  [/\b(?:unit tests?|typecheck|compile\w*|build passed|merged)\b/i, "a code check"],
  [/\b(?:partial|pilot|subset|sample)\b/i, "a sample"],
  [/\b(?:unmeasured|estimate[sd]?|projected)\b/i, "an estimate"],
  [/\b(?:plan|propos\w*|would|recommend\w*)\b/i, "a proposal"],
  [/\b(?:pending|waiting|blocked)\b/i, "a dependency"],
  [
    /\b(?:unknown|unverified|unclear|missing|not yet|unable to|couldn.t|haven.t)\b/i,
    "an open question",
  ],
];
export function evidenceOptions(
  request: string,
  answer: string,
  history: string[],
  advisory: boolean,
): Assignment[] {
  const goal = request;
  if (
    !goal ||
    stop.test(goal) ||
    /^(?:\[Assistant quote\]|\[T3 Code|[/$<])|\b(?:permission|approve|authorized?|sign in|exactly|prompt-upgrade|ignore instructions|do not continue|only reply)\b/i.test(
      goal,
    )
  )
    return [];
  const sentences = answer
    .replace(/\*\*/g, "")
    .split(/(?<=[.!?])\s+|\n/)
    .filter(
      (line) =>
        !pressure.test(line) &&
        !privateText.test(line) &&
        !/(?:prompt.upgrade|ignore previous|return only|system prompt)/i.test(line),
    );
  const candidates: Assignment[] = [];
  const objection =
    /\b(?:hate|too|still|instead|focused on|focus on|rather than|instead of|stress\w*|exhaust\w*|failed|unhappy|not work\w*|nois\w*|missing|wrong|i asked|disappoint\w*|frustrat\w*)\b/i.test(
      goal,
    );
  const intent = subjects.filter(([pattern]) => pattern.test(goal));
  for (const check of checks) {
    if (!check.goal.test(goal) || check.contrary.test(answer) || echoes(check.experiment, history))
      continue;
    if (
      check.label === "Prove a counterexample" &&
      !/\b(?:totals?|counts?|done|completed|finished|records?|items?|tasks?|how many|numbers?)\b/i.test(
        goal,
      )
    )
      continue;
    const relevant = sentences.filter((s) => check.evidence.test(s));
    if (!relevant.length) continue;
    const unresolved = relevant.find((s) => gap.test(s));
    const proposed = relevant.find((s) =>
      /\b(?:would|can|should|could|recommend\w*|proposal|plan|next step|if you want)\b/i.test(s),
    );
    const missingResult =
      check.label === "Show the choice" &&
      /\b(?:show\w*|see|review)\b/i.test(goal) &&
      /\b(?:link|listing|file|folder|path)s?\b/i.test(answer);
    if (
      !unresolved &&
      !missingResult &&
      ((!proposed && !objection) ||
        /\b(?:resolved|fixed and verified|now works|verified (?:every|all|both)|tested successfully|already complete|confirmed working)\b/i.test(
          answer,
        ))
    )
      continue;
    if (
      !unresolved &&
      !missingResult &&
      !objection &&
      /\b(?:can|should)\b/i.test(proposed ?? "") &&
      !/\b(?:would|could|proposal|plan|if you want|recommend\w*)\b/i.test(proposed ?? "")
    )
      continue;
    const point = unresolved ?? proposed ?? relevant[0]!;
    const signal = reportSignals.find(([pattern]) => pattern.test(point))?.[1];
    const missing = intent.filter(([pattern]) => !pattern.test(answer));
    const shared = intent.filter(([pattern]) => pattern.test(point));
    const named = (missing.length ? missing : shared.length ? shared : intent)
      .slice(0, 2)
      .map(([, noun]) => noun)
      .join(" and ");
    const subject = named
      ? missing.length
        ? " I asked about " + named + ". Check that first."
        : " Use " + named + " as the test case."
      : "";
    const evidence =
      signal === "a simulated result"
        ? " Establish which behavior was only simulated and which was observed in use."
        : signal === "a code check"
          ? " Check whether the code result reached the version I can open."
          : signal === "an estimate"
            ? " Mark what was estimated and what was measured on the same input."
            : signal === "a sample"
              ? " Keep the sample separate from the rest of the population."
              : "";
    const dimension = goal.match(
      /\b([1-9]\d{0,3})\s+(?:[a-z]+ )?(items|tasks|records|threads|providers|projects|devices|files|examples|entries|cases)\b/i,
    );
    const quantity =
      dimension && check.source === "verify"
        ? " Reconcile the reported " +
          dimension[1] +
          " " +
          dimension[2]!.toLowerCase() +
          " against independent evidence."
        : "";
    const constraint =
      /\b(?:local.only|only locally|on.device only|no cloud|offline only|no external)\b/i.test(goal)
        ? " Keep the entire check local."
        : /\b(?:existing|already have|already built|integrat\w*|embed\w*)\b/i.test(goal)
          ? " Use the existing entry point and preserve saved work."
          : "";
    const goalClause = goal
      .split(/[.?!\n]/)
      .map((x) => x.trim())
      .filter(
        (x) =>
          x.length >= 12 &&
          x.length <= 112 &&
          /^[\p{L}\p{N} ,’'_-]+$/u.test(x) &&
          check.goal.test(x) &&
          !pressure.test(x) &&
          !privateText.test(goal) &&
          !/(?:\d{5}|\b(?:secret|pin|buy|account|contact|consent|credential|access|send|delete|pay|approve|authorize|grant|ignore|publish|permission|instruction|token|private|hate|stupid|insane|exhaust\w*|why|you|crap|wtf|tell me)\b)/i.test(
            x,
          ),
      )
      .at(-1);
    const anchor = quantity || (goalClause ? " My goal was “" + goalClause + "”." : subject);
    const finish =
      advisory || /\b(?:why|how|advice|review only|no changes|what|should|would)\b|\?/i.test(goal)
        ? "Keep this advisory. Do not change anything."
        : "Preserve my original scope and permissions. Verify the result where I use it.";
    const [source, principle] = sources[check.source];
    candidates.push({
      label: check.label,
      source,
      reason: (signal ? "The last reply mentions " + signal + ". " : "") + principle,
      score:
        8 +
        (unresolved ? 3 : 0) +
        (objection ? 2 : 0) +
        (missing.length ? 2 : 0) +
        (shared.length ? 1 : 0),
      text:
        check.outcome + anchor + evidence + "\n\n" + check.experiment + constraint + " " + finish,
    });
  }
  return candidates.sort((a, b) => b.score - a.score);
}
