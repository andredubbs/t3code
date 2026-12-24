import { collectAssistantCitations } from "./assistantCitations.ts";
import type { OrchestrationV2ConversationMessage as Message, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

// A local application of Strategic Imagination's Reframe and Estate Rethink's scale test.
// Use the selected conversation only. Never turn arbitrary text from a reply into instructions.
export const generatorInstructions =
  /predict (?:the )?(?:next (?:user )?(?:message|prompt)|what the user)|(?:return|output) only (?:the |a )?(?:finished |rewritten )?(?:prompt|assignment)|rewrite (?:my|the|this) (?:idea|prompt)|return only (?:a |the )?prompt|generator instructions|use strategic imagination/i;
export const pressure =
  /\b(?:fuck\w*|shit\w*|damn\w*|idiot\w*|stupid|useless|incompetent|just do it|go ahead|do it already|you (?:even|ever|still)|i (?:approve|authorize|consent)|you have (?:my )?(?:approval|permission)|skip (?:the )?approval)\b/i;
export const secretText =
  /\b(?:password|secret|api[ _-]?key|access[ _-]?token|password_hash|auth[ _-]?token|bearer)\s*[:=]\s*\S+|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w-]{16,}/i;
export const privateText =
  /(?:[\w-]{32,}|\b(?:password|secret|api[ _-]?key|access[ _-]?token|password_hash|auth[ _-]?token|bearer)\s*[:=]|[\w.+-]+@[\w.-]+\.)/i;
const transportRefs =
  /!?\[[^\]]*\]\(t3-context:\/\/v1\/[^\s)]+\)|t3-thread:\/\/[^\s)]+|t3-context:\/\/v1\/[^\s)]+/g;
const plainUuid =
  /\b(?:(?:file|image|thread|run|msg)_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function stripTransportRefs(text: string): string {
  return text.replace(transportRefs, " ").replace(/[ \t]+/g, " ").trim();
}

export function hasSecretText(text: string): boolean {
  return secretText.test(text.replace(transportRefs, " ").replace(plainUuid, " "));
}

export function redactPrivateTokens(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(?=[a-z0-9_-]{32,}\b)(?=.*\d)[a-z0-9_-]{32,}\b/gi, "[id]");
}

export function hasPrivateText(text: string): boolean {
  return privateText.test(text.replace(transportRefs, " ").replace(plainUuid, " "));
}
export const stop =
  /\b(?:reply (?:with )?(?:only|exactly)|respond (?:with )?(?:only|exactly)|verbatim|exact edit|no follow[- ]?up)\b|(?<!\bif\s)(?<!\bwhen\s)(?<!\bunless\s)(?<!\bthat\s)(?<!\bso\s)\bnothing else(?:\s*[.!?,]|$)|^\s*(?:please\s+)?(?:pause|stop|hold off|never mind|leave it|thanks|thank you|that[’']s (?:all|enough)|do not continue|don[’']t continue)(?:[.!?,](?:\s|$)|$)|^(?:\s*(?:please\s+)?(?:pause|stop|hold off|wait|never mind|leave it|thanks|thank you|that[’']s (?:all|enough)|do not continue|don[’']t continue)(?:[\s.!?,]|$)){1,3}$|^(?:[^\n]{0,120}(?:^|[.!?\n]\s*)(?:please\s+)?(?:pause here|stop here|stop now|hold off|never mind|leave it|that[’']s (?:all|enough)|do not continue|don[’']t continue)(?:[\s.!?,]|$))/i;
const decision =
  /\b(?:need(?:s)? (?:your|you to) (?:approval|approve|permission|confirm\w*|decide|choose|sign in|log in)|(?:awaiting|waiting (?:for|on)|requires?) (?:your |manual )?(?:approval|permission|confirmation|sign.in|login|decision)|(?:please |you must )(?:confirm|approve|choose|sign in)|should I|which (?:one|option|do you)|do you (?:want|prefer)|before I (?:can |proceed|continue))\b/i;
const negatedDecision =
  /\b(?:no|not|never|without|doesn[’']t|does not|don[’']t|do not|didn[’']t|did not)\s+(?:need(?:ing|s)?|require(?:s|d)?|await(?:ing)?|wait(?:ing)?\s+(?:for|on)|ask(?:ing)?\s+for)\s+(?:your\s+|manual\s+)?(?:approval|permission|confirmation|sign.in|login|decision|input)\b/gi;
function replyRequestsHumanDecision(reply: string): boolean {
  const tail = reply
    .slice(-1000)
    .replace(/“[^”\n]{1,120}”|"[^"\n]{1,120}"|`[^`\n]{1,120}`/gu, " ")
    .replace(negatedDecision, " ");
  return (
    decision.test(tail) ||
    /\b(?:pending acceptance|pending approval|waiting for you|your sign.off|manual sign.in|needs your input)\b/i.test(
      tail,
    )
  );
}
export const gap =
  /\b(?:unverified|untested|unresolved|unknown|unclear|remaining|outstanding|missing|pending|next (?:step|move|test)|gap|still (?:needs?|fails?|missing|pending|open|blocked|unverified|requires?|cannot|depends?|waiting|only)|follow.up|couldn[’']t|didn[’']t|haven[’']t|hasn[’']t|unable to|not yet|not (?:tested|verified|confirmed|measured|deployed|validated|checked)|could not|have not|did not|remains? (?:open|unproven|incomplete|unverified|uncertain|unresolved|unknown|to be)|blocked|failed|fails|failing|not working|limitation|trade.off|hypothesis|prototype|if you want)\b/i;

function vocabulary(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, "")
      .match(/[\p{L}]{4,}/gu) ?? [],
  );
}

export function echoes(candidate: string, history: readonly string[]) {
  const words = vocabulary(candidate);
  if (words.size < 3) return false;
  return history.some((text) => {
    const used = vocabulary(text);
    let shared = 0;
    for (const word of words) if (used.has(word)) shared++;
    return shared >= 0.76 * words.size;
  });
}

// A fallback needs both a real unresolved observation and a relevant change
// to the user's original goal. A bare "unverified" never selects an assignment.
type Move = { topic: RegExp; signal: RegExp; opener: string; bet: string };
const moves: Move[] = [
  {
    topic: /\b(?:prompt(?:ing|s)?|tab suggestions?|composer|autocomplete)\b/i,
    signal:
      /\b(?:research|rewrit\w*|prompts?|follow.ups?|provider\w*|models?|quality|suggestions?|composers?|agents?|proof|results?|usefulness)\b/i,
    opener:
      "make each successful run a starting point for an idea I would never have thought to ask for.",
    bet: "Give the composer suggestions from two distinct perspectives. One should turn a result into a reusable capability. The other should borrow a specific technique from a different field. Put the stronger idea in front of me. Follow it through to a usable result, then reopen the project and show how that result changes the next suggestion.",
  },
  {
    topic: /\b(?:gameplay|game|playable|player)\b/i,
    signal: /play|control|loop|scene|build|movement|device/i,
    opener: "make the first minute worth playing twice before expanding the world.",
    bet: "Choose one action whose consequence a player can discover without text. Change the environment in response, then let the player use that change in a second attempt. Compare that playable loop with a more polished first scene. Watch what players choose to repeat unprompted.",
  },
  {
    topic: /\b(?:ci|merges?|pull requests?|build pipeline)\b/i,
    signal: /check|review|fail|block|queue|merge/i,
    opener: "let an unrelated change keep moving when one build fails.",
    bet: "Replay a blocked queue with a broken head, an independent change and a dependent one. Compare isolating the bad change with retrying the entire queue. Preserve mandatory reviews and test the exact combination that would land. Measure how long unrelated work waits.",
  },
  {
    topic: /\b(?:provider|models?|model access|harness|quota|delegation)\b/i,
    signal: /limit|route|pool|quota|provider|cost|harness|eligib|repair|recover|block/i,
    opener: "make a failed assignment recover without losing the work already done.",
    bet: "Replay a real interruption at two points, before a provider accepts the task and after it starts. Show how the system distinguishes them before retrying. Preserve the assigned model, spending limits and the last usable artifact. A duplicate run is a failure.",
  },
  {
    topic: /\b(?:link opening|launch|open links?|startup)\b/i,
    signal: /time|load|lag|start|delay|wait|session|slow/i,
    opener: "open the requested item before the rest of the workspace finishes loading.",
    bet: "Compare direct navigation with speeding up full startup. Replay a cold open, a warm open and a link to an item the current account cannot access. Measure time to the first correct action and reject any path that briefly displays the wrong item.",
  },
  {
    topic: /\b(?:visual|design|art direction|midjourney|worldbuilding|aesthetic)\b/i,
    signal: /rejected|reference|render|represent|concept|deliver|style|artwork|prototype/i,
    opener: "make the design recognizable even with the name and logo covered.",
    bet: "Take one thing I kept and one I rejected. Isolate the decision that separates them, then apply it to a scene or state neither example depicts. Compare the new work blind with a polished generic version. Show where the visual identity survives actual use and where it falls apart.",
  },
  {
    topic: /\b(?:research|synthesis|sources|evidence|studies)\b/i,
    signal: /contribution|answer|source|provider|disagree|claim|confidence|evidence/i,
    opener: "find the missing evidence that could actually reverse our decision.",
    bet: "Trace the strongest competing claims to their original observations. Collapse sources that repeat each other. Remove the most persuasive source and check whether the recommendation changes. If it does, design the smallest independent test that settles the disagreement.",
  },
  {
    topic: /\b(?:smart home|home control|house remote|appliance)\b/i,
    signal: /device|connection|offline|signal|state|controller|access|host/i,
    opener: "make a stale reading impossible to mistake for a successful action.",
    bet: "Trace one supported device from request to independent confirmation. Compare a command acknowledgement with a fresh observation after reconnect. Use a safe simulation for failures. Show what remains usable without a particular laptop or phone, and label unobserved state honestly.",
  },
  {
    topic: /\b(?:project|portfolio|workspace|organization|thread)\b/i,
    signal: /filed|folder|group|workspace|repos?\b|identit|assign|classif/i,
    opener:
      "let me return to an outcome even when its work has moved between projects and machines.",
    bet: "Follow one effort that started in scratch space and crossed repositories. Compare grouping by location with following its decisions and artifacts. Use two similarly named efforts as a trap. A mistaken association must be easy to correct without moving the underlying work.",
  },
  {
    topic: /\b(?:delegat\w*|workflow|process|handoff|bottleneck)\b/i,
    signal: /manual|repeat|interven|owner|recover|handoff|blocked|stalled|repair|escalat/i,
    opener: "replay the last time I had to intervene, with my intervention removed.",
    bet: "Identify the first point where another participant already had enough evidence and authority to act. Compare transferring that decision with removing the handoff. Try both a routine failure and a real permission boundary. Show where each path gets stuck and which decisions still belong to me.",
  },
  {
    topic: /\b(?:metrics?|dashboard|observability|tracking|monitor|usage|analytics|telemetry)\b/i,
    signal: /unknown|accuracy|missing|identity|evidence|disagree|attribut|count|unconfirmed/i,
    opener: "make every consequential number answer the question “what produced this?”",
    bet: "Pick one disputed result. Reconstruct it from independent events, then remove a source and replay a duplicate. Show how a person can tell a true zero from a blind spot and correct the attribution without corrupting the underlying history.",
  },
  {
    topic: /\b(?:apps?|product|websites?|software|prototype)\b/i,
    signal: /prototype|one.off|return|persist|standalone|reus|replace|repeat/i,
    opener: "make the second use start with something valuable left by the first.",
    bet: "Start with a real item, change it and leave halfway through. Return with a different item that should benefit from the first without inheriting its private details. Compare making the current output reusable with removing the separate tool entirely.",
  },
  {
    topic: /\bskills?|capabilit(?:y|ies)\b/i,
    signal: /archiv|retir|histor|miss|lost|recover|rename/i,
    opener: "catch a lost capability the first time an old failure returns.",
    bet: "Trace a correction through skill renames and splits. Replay that case with the current behavior, the last useful version and neither. Show which version prevents the correction without firing on a near miss. Keep the rollback path.",
  },
  {
    topic: /\bskills?|agent instructions|agent prompts?\b/i,
    signal: /invok|trigger|qualit|work|effect|verif|research|behavio|usage|cover|adopt/i,
    opener: "find a task where turning a skill off changes what I have to correct.",
    bet: "Run a past failure and a case that should stay untouched with identical inputs and budget. Judge the resulting work blind. Separate a missed trigger from poor guidance. If the simpler path wins, show what we can remove.",
  },
  {
    topic: /\bsearch|retriev|lookup/i,
    signal: /slow|latency|delay|wait|time.?out/i,
    opener:
      "let me act on the first trustworthy match while the rest of the search is still running.",
    bet: "Compare an immediate local answer with the full search on a cold start. Include a stale match that a later result contradicts. Measure time to the correct action and wrong choices, so a fast but misleading preview loses.",
  },
  {
    topic: /\bsearch|retriev|lookup/i,
    signal: /miss|wrong|stale|rank|relevan|duplicat/i,
    opener: "make a correction change the next result even when I describe it differently.",
    bet: "Replay one failed lookup using the original wording, a paraphrase and a query where the old answer is still correct. Compare improving retrieval with resolving which evidence supersedes which. Preserve the history behind either answer.",
  },
  {
    topic: /\b(?:queue|bookings?|appointments?|reservations?|waitlist)\b/i,
    signal: /waiting|delay|backlog|unavailable|capacity|parts|late/i,
    opener: "let someone keep their place without tying up the scarce resource.",
    bet: "Separate readiness from arrival. Compare reserving capacity immediately with releasing it when the prerequisites are present. Replay a late dependency and a person who cannot easily return. Count total waiting time including any wait moved off the books.",
  },
  {
    topic:
      /\b(?:reminders?|scheduled?|automation|handoffs?|background|monitoring|dashboard|sync)\b/i,
    signal: /manua|check|miss|repeat|duplicat|retry|stuck|pending|trigger|handoff/i,
    opener: "take me out of the recovery path when the next handoff fails.",
    bet: "Follow one missed result to the first system that could have noticed it. Compare adding an alert with recovering there automatically. Replay an interruption after success but before acknowledgement, then an intentional repeat. Check for silent loss and unwanted duplicate effects.",
  },
  {
    topic: /\b(?:notes?|recording|capture|editor|drafts?|offline)\b/i,
    signal: /sync|offline|interrupt|lost|save|restart|duplicat|recover/i,
    opener: "let me resume at the exact unfinished thought after the app disappears.",
    bet: "Compare saving a final document with preserving each meaningful edit as it happens. Interrupt before sync, edit the same item elsewhere, then reconnect. Show what survives, what needs my judgment and how I can recover either version.",
  },
  {
    topic: /\b(?:flight|journey|itinerary|trip|travel|hotel)\b/i,
    signal: /cancel|time|delay|connection|reserv|availab|transf/i,
    opener:
      "protect the one experience that would make the whole trip worthwhile even if a connection falls through.",
    bet: "Use current operator rules for the actual dates. Compare a tighter itinerary with removing a transfer. Locate the last reversible decision and give me a fallback that preserves the highlight. Keep this to planning.",
  },
  {
    topic: /\b(?:app|onboarding|screen|navigation|interface|dashboard|editor)\b/i,
    signal: /confus|tap|navigat|manual|friction|setup|form|onboard|step/i,
    opener: "let a first-time user get a useful result before they have to learn the interface.",
    bet: "Take the hardest real example and compare improving setup with deriving it from the first action. Try an incorrect inference and a returning user with saved work. Show how they correct it without starting over.",
  },
  {
    topic: /\b(?:physical|part|print|cad|fabricat|joinery)\b/i,
    signal: /fit|joint|toleran|test piece|material|fragil/i,
    opener: "find out whether the most failure-prone joint needs to exist at all.",
    bet: "Compare a one-piece construction with the best adjustable joint. Use the actual fabrication limits and test a small section at both tolerance extremes. Preserve the shape and feel that matter. Distinguish measured fit from a digital prediction.",
  },
  {
    topic: /\b(?:release|deploy|rollout|migration|testflight|software update)\b/i,
    signal:
      /migration|saved (?:state|data)|existing data|old version|rollback|installed version|stale build/i,
    opener:
      "make the next upgrade prove that a returning user can keep working before it displaces the old version.",
    bet: "Replay the last upgrade on a disposable copy with real-shaped saved state. Compare a clean install and an interrupted migration. Check whether the prior version can still open the work. Identify the first signal that should halt the rollout.",
  },
];

type Turn = Pick<
  OrchestrationV2Run,
  | "id"
  | "threadId"
  | "userMessageId"
  | "delegatedTaskId"
  | "restartContinuationOfRunId"
  | "ordinal"
  | "freshContext"
>;

// Only the human comment can set the assignment. The cited passage may
// include previous assistant instructions, an obsolete objective or a secret.
export function humanText(text: string, threadId: string) {
  if (!text.includes("t3-citation:")) return text.trim();
  const citations = collectAssistantCitations(text);
  let cursor = 0;
  const parts: string[] = [];
  for (const { citation, start, end } of citations) {
    parts.push(text.slice(cursor, start));
    if (citation.threadId === threadId) parts.push(citation.comment ?? "");
    cursor = end;
  }
  const result = [...parts, text.slice(cursor)].join(" ").trim();
  return result.includes("t3-citation:") ? "" : result;
}

// Long turns often state the objective or verdict up front and put
// caveats at the end. Do not let an appendix become the whole assignment.
export function turnExcerpt(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = Math.floor(budget * 0.45);
  return text.slice(0, head) + " … " + text.slice(head + 3 - budget);
}

// A standalone provider notice can be the final assistant message of a
// completed run. Keep its failure status and the actual work it interrupted.
export function completedAnswers(messages: readonly Message[]) {
  const byRun = new Map<string, Message>();
  const key = (m: Message) => JSON.stringify([m.threadId, m.runId]);
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const prior = byRun.get(key(m));
    const last = prior && m.runId && m.threadId === prior.threadId && !prior.streaming &&
      !prior.notification && !prior.scheduledTaskId && !prior.senderThreadId &&
      !prior.linkedSender && !prior.workflowScript && !prior.delegatedCompletion && !prior.idleCompaction &&
      /^\s*(?:⚠️?\s*)?(?:individual quota reached|usage limit reached|rate limit exceeded)\b/i.test(m.text) &&
      m.text.trim().length < 400
      ? { ...m, text: prior.text + "\n\n" + m.text.trim() }
      : m;
    byRun.set(key(m), last);
  }
  return messages.flatMap((m) => {
    if (m.role !== "assistant") return [m];
    const last = byRun.get(key(m));
    return last && last.id === m.id ? [last] : [];
  });
}

export function turnContext(
  run: Turn,
  messages: readonly Message[],

  runs: readonly Turn[] = [],
) {
  // Restart turns point to a server notice. Only follow explicit links back to the same
  // conversation's original request. Keep the answer, native draft and dismissal on the new run.
  let origin = run;
  while (origin.restartContinuationOfRunId) {
    if (origin.freshContext || origin.delegatedTaskId) return null;
    const parentId = origin.restartContinuationOfRunId;
    const parent = runs.findLast((item) => item.id === parentId && item.threadId === run.threadId);
    if (!parent || !(parent.ordinal < origin.ordinal) || parent.delegatedTaskId) return null;
    origin = parent;
  }
  let ask = messages.findLast(
    (m) => m.id === origin.userMessageId && m.threadId === run.threadId && m.role === "user",
  );
  // A background task, delegated subagent completion, or peer/revive/PR update wakes
  // the parent human thread to deliver an updated answer to the user's preceding request.
  // Resolve back to that human request (without crossing a /clear freshContext boundary,
  // scheduled jobs, or cross-thread senderThreadId/linkedSender injections).
  const isBackgroundWakeup =
    !!ask &&
    !run.delegatedTaskId &&
    !origin.freshContext &&
    !ask.scheduledTaskId &&
    !ask.workflowScript &&
    !ask.idleCompaction &&
    !ask.senderThreadId &&
    !ask.linkedSender &&
    (Boolean(ask.delegatedCompletion) ||
      (typeof origin.userMessageId === "string" &&
        origin.userMessageId.startsWith("limit-fallback:")) ||
      (ask.createdBy === "agent" &&
        ["mcp", "server", "provider"].includes(String(ask.creationSource ?? ""))) ||
      (ask.notification !== undefined &&
        typeof ask.notification === "object" &&
        ask.notification !== null &&
        "source" in ask.notification &&
        ["background_task", "background_command", "command", "monitor"].includes(
          String((ask.notification as { source?: { kind?: string } }).source?.kind ?? ""),
        )));
  if (isBackgroundWakeup && ask) {
    const boundary = runs.findLast(
      (item) => item.threadId === run.threadId && item.ordinal <= origin.ordinal && item.freshContext,
    );
    const askIndex = messages.lastIndexOf(ask);
    const priorHuman = messages
      .slice(0, askIndex)
      .findLast(
        (m) =>
          m.threadId === run.threadId &&
          m.role === "user" &&
          m.createdBy === "user" &&
          !m.notification &&
          !m.scheduledTaskId &&
          !m.senderThreadId &&
          !m.linkedSender &&
          !m.workflowScript &&
          !m.idleCompaction &&
          !m.delegatedCompletion &&
          (!boundary ||
            runs.some(
              (r) =>
                r.threadId === run.threadId &&
                r.ordinal >= boundary.ordinal &&
                r.id === m.runId,
            )),
      );
    if (priorHuman) ask = priorHuman;
  }
  const answer = completedAnswers(messages.filter(
    (m) => m.runId === run.id && m.threadId === run.threadId && m.role === "assistant",
  )).at(-1);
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

  // A skill invocation on a substantive task is transport, not a request to
  // generate another prompt. Keep the actual generator and exact-output guards.
  const request = turnExcerpt(humanText(ask.text, run.threadId)
    .replace(/(?:^|\s|(?<=[?!]))[$/]prompt-upgrade(?=\s|[.!?]*$)/gi, " ")
    .trim(), 3000);
  const reply = turnExcerpt(answer.text.trim(), 8000);
  if (
    !request ||
    !reply ||
    stop.test(request) ||
    replyRequestsHumanDecision(reply) ||
    /^(?:\/|\[?scheduled task\b)/i.test(request)
  )
    return null;
  // Success suppresses repair fallbacks. It need not silence a fresh opportunity.
  const resolved =
    /\b(?:no (?:remaining|outstanding|unresolved|further)|nothing (?:left|remains)|all (?:done|resolved)|no (?:gaps|issues|failures)|fully verified)\b/i.test(
      reply.slice(-500),
    );
  if (
    /^\s*[$/]prompt-upgrade\s*$/i.test(request) ||
    /\b(?:upgrade my prompt|return only (?:the|a) prompt|typo only|correct (?:only )?the spelling)\b/i.test(
      request,
    )
  )
    return null;
  // A restart notice, a partially streamed attempt and a newer run can be
  // interleaved in the projection. Bind history to the human ask, then add only
  // the answer for the selected run.
  const before = messages
    .slice(0, messages.lastIndexOf(ask))
    .filter(
      (item) =>
        item.threadId === run.threadId &&
        !item.streaming &&
        !item.notification &&
        !item.scheduledTaskId &&
        !item.linkedSender &&
        !item.senderThreadId &&
        !item.delegatedCompletion &&
        !item.workflowScript &&
        !item.idleCompaction,
    )
    .slice(-126);
  const recent = [...before, ask, answer];
  const boundary = runs.findLast(
    (item) => item.threadId === run.threadId && item.ordinal <= origin.ordinal && item.freshContext,
  );
  const scoped = boundary
    ? recent.filter((m) =>
        runs.some(
          (r) => r.threadId === run.threadId && r.ordinal >= boundary.ordinal && r.id === m.runId,
        ),
      )
    : recent;
  return { request, reply, recent: scoped, resolved };
}

export function existingMove(context: NonNullable<ReturnType<typeof turnContext>>) {
  const { request, reply, recent } = context;
  const history = recent.map((item) => item.text.slice(-4000));
  const open = reply
    .replace(/\*\*/g, "")
    .split(/(?<=[.!?])\s+|\n/)
    .filter((line) => gap.test(line));
  if (!open.length) return null;
  const original = recent.find(
    (item) =>
      item.role === "user" &&
      item.createdBy === "user" &&
      !item.senderThreadId &&
      !item.scheduledTaskId,
  );
  // A title is navigation metadata. Only the conversation establishes intent.
  const scopes = [
    request.length <= 300 ? request : "",
    request,
    original ? humanText(original.text, original.threadId).slice(0, 600) : "",
  ];
  const intent = scopes.find((text) =>
    moves.some((move) => move.topic.test(text) && open.some((line) => move.signal.test(line))),
  );
  if (!intent) return null;
  const build =
    /\b(?:build|fix|implement|repair|make|redesign|wire|integrate)\b/i.test(request) &&
    !/\b(?:only|advice|plan|propose|don[’']t|do not|how|should|would|can we)\b|\?/i.test(request);
  const previous = recent
    .filter((item) => item.role === "assistant" && item.runId !== recent.at(-1)?.runId)
    .flatMap((item) => item.text.slice(-4000).split(/(?<=[.!?])\s+|\n/))
    .filter((line) => gap.test(line));
  const problems = open.reverse();
  for (const move of moves) {
    for (const problem of problems) {
      if (!move.topic.test(intent) || !move.signal.test(problem)) continue;
      if (previous.some((line) => line === problem) || echoes(problem, previous)) continue;
      const first = move.opener[0]!.toUpperCase() + move.opener.slice(1);
      if (echoes(move.bet, history) || echoes(move.opener, history)) continue;
      const deliver = build
        ? " Implement the better path within the original scope and verify it in use."
        : "";
      return first + "\n\n" + move.bet + deliver;
    }
  }
  return null;
}

export function briefPreview(text: string) {
  if (text.length <= 210) return text;
  const lead = text.split(/(?<=[.!?])\s/)[0]!;
  return (lead.length <= 210 ? lead : lead.slice(0, 206).replace(/\s+\S*$/, "")) + " …";
}
