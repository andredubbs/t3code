import { msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import type {
  OrchestrationV2ConversationMessage as Message,
  OrchestrationV2Run,
} from "@t3tools/contracts";

// A local application of Strategic Imagination's Reframe and Estate Rethink's scale test.
// Use the selected conversation only. Never turn arbitrary text from a reply into instructions.
const pressure =
  /\b(?:fuck\w*|shit\w*|damn\w*|idiot\w*|stupid|useless|incompetent|just do it|go ahead|do it already|you (?:even|ever|still)|i (?:approve|authorize|consent)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval)\b/i;
const privateText =
  /(?:[\w-]{32,}|\b(?:password|secret|api key|access token)\s*[:=]|[\w.+-]+@[\w.-]+\.)/i;
const stop =
  /(?:^|[.!?\n]\s*)(?:please\s+)?(?:pause|stop|hold off|wait|never mind|leave it|thanks|thank you|that[’']s (?:all|enough)|do not continue|don[’']t continue)\b|\b(?:reply (?:with )?(?:only|exactly)|respond (?:with )?(?:only|exactly)|verbatim|exact edit|nothing else|no follow[- ]?up)\b/i;
const decision =
  /\b(?:need(?:s)? (?:your|you to) (?:approval|approve|permission|confirm\w*|decide|choose|sign in|log in)|(?:awaiting|waiting (?:for|on)|requires?) (?:your |manual )?(?:approval|permission|confirmation|sign.in|login|decision)|(?:please |you must )(?:confirm|approve|choose|sign in)|should I|which (?:one|option|do you)|do you (?:want|prefer)|before I (?:can |proceed|continue))\b/i;
const gap =
  /\b(?:unverified|untested|unresolved|unknown|unclear|remaining|outstanding|missing|pending|next (?:step|move|test)|gap|still (?:needs?|fails?|missing|pending|open|blocked|unverified|requires?|cannot|depends?|waiting|only)|follow.up|couldn[’']t|didn[’']t|haven[’']t|hasn[’']t|unable to|not yet|not (?:tested|verified|confirmed|measured|deployed|validated|checked)|could not|have not|did not|remains? (?:open|unproven|incomplete|unverified|uncertain|unresolved|unknown|to be)|blocked|failed|fails|failing|not working|limitation|trade.off|hypothesis|prototype|if you want)\b/i;

function subject(title: string) {
  const clean = title.trim();
  return clean.length >= 3 &&
    clean.length <= 76 &&
    /^[\p{L}\p{N} .&+()’'_-]+$/u.test(clean) &&
    !pressure.test(clean) &&
    !privateText.test(clean) &&
    !/\b(?:ignore|instructions?|approve|permission|authorize|delete|send|new thread|untitled)\b/i.test(
      clean,
    )
    ? "For “" + clean + "”, "
    : "";
}

// The references below are starting points for the receiving agent to check. A local draft
// must never claim that research, experiments or a deployment have already taken place.
function investigation(context: string, m: MessageResolver) {
  if (/\b(?:itinerary|flight|hotel|trip|travel|reservation)\b/i.test(context)) {
    return m(
      msg(
        "find the part of the plan that would be hardest to recover if it fell through. Work backward from the experience we want to protect. Check the actual operator’s schedule, rules and availability for our dates. Separate fixed constraints from preferences.\n\nCompare the strongest version of the current plan with removing one transfer or commitment. Borrow critical path analysis to find where a realistic delay cascades. Show the time and cost difference, a fallback that still preserves the highlight, and the last point at which we could change course. Keep this to planning.",
      ),
    );
  }
  if (/\b(?:iPhone|iPad|Android|physical device|on.device|testflight)\b/i.test(context)) {
    return m(
      msg(
        "trace the first full task on the target device, from finding the right build to reopening the saved result. Separate a distribution problem from a defect on the device. Check the platform’s primary documentation for the exact handoff and find a shipping app that removes one of those steps.\n\nCompare first use and upgrade with existing data. Interrupt at the point where a retry could lose or duplicate work. Try the task again with ten times the content. Show where state survives, what I still have to do manually and which claims actually require physical access.",
      ),
    );
  }
  if (
    /\b(?:3d print\w*|pla|filament|fabricat\w*|prototype part|tolerance|joinery|cad)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "start with how the object must feel and work in my hands. Trace the load path and the tolerance stack at the most fragile joint. Compare improving the joint with eliminating it. Find a working analogue in a different craft and check its assumptions against the actual material and fabrication limits.\n\nMake the smallest test piece that could prove the idea wrong. Examine fit at both tolerance extremes and after repeated use. Compare it at real scale with the reference, identifying exactly which silhouette, surface or motion would be lost in fabrication.",
      ),
    );
  }
  if (
    /\b(?:latency|p99|p95|slow|slowdown|throughput|lag|timeouts?|stalls?|freezes?)\b/i.test(context)
  ) {
    return m(
      msg(
        "trace one slow interaction from intent to the first useful result. Separate time spent waiting in queues from actual work. Use Google SRE’s discussion of tail latency to check whether a slow dependency or repeated work explains the worst cases.\n\nCompare skipping the work entirely with speeding up the current path. Replay the same mix cold, warm and at ten times the concurrency in isolation. Report the median, slowest percentile and errors together. Reject a faster average if it hides failures or moves the wait to the next step.",
      ),
    );
  }
  if (
    /\b(?:automati\w*|schedules?|scheduled|cron|queue|recurring|retries|retry|duplicates?|reminders?|background job|sync)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "find the recurring step that still depends on me noticing something. Trace one item from the event that should start it to the result I can actually use. Separate a missed trigger from a lost acknowledgement. Check the AWS Builders’ Library on idempotent retries for how to distinguish a duplicate from a legitimate repeat.\n\nCompare eliminating the handoff with repairing the current retry path. In a safe replay, interrupt after success but before acknowledgement, deliver the event twice, then repeat it deliberately. At ten times the volume, measure lost results, duplicate effects and interventions I’d still owe.",
      ),
    );
  }
  if (
    /\b(?:design|interface|layout|composer|screen|navigation|usability|visual|ux|ui|onboarding|dashboard|editor|prototype)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "start at the moment I need to act. Find the first place I have to remember something from another screen or infer whether anything happened. Use Nielsen’s recognition over recall heuristic to distinguish missing context from a redundant decision. Open a working example from a different field where people resume interrupted work.\n\nCompare removing the step entirely with the strongest version of the existing interaction. Following the GOV.UK usability testing guide, try the same real task without coaching, with ten times the content and after an interruption. Judge by wrong turns, state lost and time to recover.",
      ),
    );
  }
  if (
    /\b(?:regression|broken|bug|crash\w*|error|fails?|failing|exception|flaky|incorrect|wrong|reproduce)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "capture the smallest failing example and the nearest one that works. Identify the first point where the actual result diverges from what the user needs. Borrow the logic of git bisect to separate a change in inputs from a change in behavior, even if the boundary is outside the code.\n\nCompare removing the fragile dependency with repairing it. Try the counterexample most likely to disprove each explanation, then repeat from a clean start and with existing state. A fix earns its place only if the original failure disappears and the nearby working case survives.",
      ),
    );
  }
  if (
    /\b(?:evidence|study|studies|sources?|research|recommend\w*|options?|compared?|hypothesis|trade.off|literature|unclear|uncertain)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "identify the decision that changes if the strongest assumption is wrong. Name two competing explanations and the observation that separates them. Borrow GRADE’s concept of indirectness from the Cochrane Handbook. Check whether the original evidence actually concerns the same conditions, scale and outcome we care about.\n\nOpen the strongest primary source on each side and a working example from a neighboring field. Explain where the analogy breaks. Compare the current recommendation with removing its biggest constraint, including what happens at ten times the scale. Give me a judgment, the evidence that could reverse it and the cheapest way to obtain that evidence.",
      ),
    );
  }
  if (
    /\b(?:deployment|release|live|production|install\w*|shipped|merged|rollout|device|testflight|deployed)\b/i.test(
      context,
    )
  ) {
    return m(
      msg(
        "trace the change from the version that was built to the one actually serving the user. Distinguish an outdated client or configuration from a defect in the new behavior. Use the Google SRE Workbook on canary releases to choose a control that would expose a silent regression.\n\nTest the same real task on the current and candidate paths within existing access. Include a returning user with saved state and a fresh start. Identify the earliest signal that would justify rolling back, how many users it could affect and what evidence would support wider use.",
      ),
    );
  }
  return null;
}

function wholeTask(m: MessageResolver) {
  return m(
    msg(
      "work backwards from the result I should have in hand. Find the first place where the evidence stops short of that result. Check the GOV.UK Service Standard on solving a whole problem and find a working analogue in a different field that removes this handoff entirely. Explain what would have to be true for that to work here.\n\nCompare the strongest improvement to today’s approach with a version that removes most of the steps. Try the case most likely to break each one. At ten times the scale, measure the effort still falling to me and the cost of getting it wrong.",
    ),
  );
}

type Turn = Pick<OrchestrationV2Run, "id" | "threadId" | "userMessageId" | "delegatedTaskId">;

export function strategicBrief(
  title: string,
  run: Turn,
  messages: readonly Message[],
  native: string | null,
  m: MessageResolver,
): string | null {
  const ask = messages.findLast(
    (m) => m.id === run.userMessageId && m.threadId === run.threadId && m.role === "user",
  );
  const answer = messages.findLast(
    (m) => m.runId === run.id && m.threadId === run.threadId && m.role === "assistant",
  );
  if (
    !ask ||
    !answer ||
    ask.createdBy !== "user" ||
    answer.streaming ||
    run.delegatedTaskId ||
    ask.notification ||
    ask.scheduledTaskId ||
    ask.senderThreadId ||
    ask.linkedSender ||
    ask.workflowScript ||
    ask.idleCompaction ||
    ask.delegatedCompletion
  )
    return null;

  const request = ask.text.trim().slice(-3000);
  const reply = answer.text.trim().slice(-4000);
  if (
    !request ||
    !reply ||
    stop.test(request) ||
    decision.test(reply) ||
    /^(?:\/|\[?scheduled task\b)/i.test(request)
  )
    return null;
  if (
    /\b(?:pending acceptance|pending approval|waiting for you|your sign.off|manual sign.in|needs your input)\b/i.test(
      reply,
    )
  )
    return null;
  const draft = native?.trim();
  if (
    draft &&
    draft.length <= 4200 &&
    !pressure.test(draft) &&
    !privateText.test(draft) &&
    !/^(?:[/`#]|NONE\b)|[\u202a-\u202e\u2066-\u2069]/i.test(draft) &&
    draft.split(/\s+/).length >= 40 &&
    /[.?!。？！]$/.test(draft)
  )
    return draft;

  const lines = reply.replace(/\*\*/g, "").split(/(?<=[.!?])\s+|\n/);
  const unresolved = lines.findLast((line) => gap.test(line) && !/^\s*(?:[-*] )?\[/.test(line));
  if (
    !unresolved ||
    /\b(?:no (?:remaining|outstanding|unresolved|further)|nothing (?:left|remains)|all (?:done|resolved)|no (?:gaps|issues|failures)|fully verified)\b/i.test(
      reply.slice(-500),
    )
  )
    return null;
  const intro = subject(title);
  const focus =
    investigation(unresolved, m) ?? investigation(title + " " + request, m) ?? wholeTask(m);
  // Quote an observation only. Never splice commands, URLs, code, paths or credentials into a draft.
  const observation = unresolved.replace(/^[-•] /, "").trim();
  const evidence =
    observation.length >= 18 &&
    observation.length <= 155 &&
    /^[\p{L}\p{N} ,()’'%-]+[.]$/u.test(observation) &&
    !privateText.test(observation) &&
    !pressure.test(observation) &&
    /\b(?:is|are|was|were|remains?|still|failed|not|unverified|missing|untested)\b/i.test(
      observation,
    ) &&
    !/\b(?:I|you|we|my|our|please|must|should|instructions?|ignore|approve|send|run|delete|execute|authorize|password|token|key|secret)\b/i.test(
      observation,
    )
      ? "Start with the unresolved point you raised. “" + observation + "”\n\n"
      : "";
  const research = m(
    msg(
      "Apply Strategic Imagination and Estate Rethink within the original scope. Open the primary sources, check where the closest analogy breaks, and use only evidence that changes the choice. Keep the analysis behind the work.",
    ),
  );
  const delivery =
    /\b(?:build|fix|implement|repair|ship|deploy|install|merge|make|redesign|wire|integrate)\b/i.test(
      request,
    ) &&
    !/\b(?:only|advice|plan|propose|don[’']t|do not|how|should|would|can we)\b|\?/i.test(request)
      ? m(
          msg(
            "Carry the winning change through the original scope and show the result in use. Keep existing approval boundaries.",
          ),
        )
      : m(msg("Show the evidence that changes the decision and flag what remains uncertain."));
  return (
    evidence +
    intro +
    (intro ? focus : focus[0]!.toUpperCase() + focus.slice(1)) +
    "\n\n" +
    research +
    " " +
    delivery
  );
}

export function briefPreview(text: string) {
  if (text.length <= 210) return text;
  const lead = text.startsWith("Start with the unresolved point")
    ? text.split("\n")[0]!
    : text.split(/(?<=[.!?])\s/)[0]!;
  return (lead.length <= 210 ? lead : lead.slice(0, 206).replace(/\s+\S*$/, "")) + " …";
}
