// The only inputs are submitted messages and reviewed, active directory IDs.
// No model, history search, networking, thread cache or provider selection.
import { assignmentIntent } from "../../../packages/shared/src/assignmentIntent.ts";
import {
  evaluateSuggestionQuality,
  extractDomainTerms,
} from "../../../packages/shared/src/suggestionQualityGate.ts";
import { hasSecretText, stop } from "../../../packages/shared/src/strategicBrief.ts";
import { evaluateClientAcceptance, evaluateClientGuard } from "./client-guard.mjs";
import { isWaitingOnHumanInput, userWords, validSuggestion, withinScopeReason } from "./scope.mjs";
import { observations, canned } from "./evidenceBrief.mjs";
import { activeResearch, researchPlan } from "./research.mjs";

const refuse = (reason) => ({ state: "refuse", reason });
const boundaries =
  /\b(?:no (?:outside |external )?research|offline only|do not (?:browse|research)|don['’]t (?:browse|research)|only change|no web|just rename|one sentence|verbatim|no follow.up|typos? only|briefly)\b/i;
const withdrawn =
  /\b(?:retract\w*|withdrawn|superseded|no longer valid|invalidated|disregard|earlier (?:result|claim|report) (?:was|is) (?:false|wrong|incorrect))\b/i;
const outcome =
  /\b(?:now|still|works?|worked|tested|installed|verified|confirmed|reached|delivered|appears?|shows?|produces?|returns?|built|saved|reduced|remains?|available|completed|tracked|recovered|failed|missing|cannot|unverified|blocked|unable|changed|detected|supports?|measured|skips?|dropped|rejected|preserved|recorded|reopened|took|lost|requires?|preserves?|caught|hardened|validated|closed|flipped|passed|landed|restored|tracks?|succeeded|prevents?|proves?|stopped|missed|increased|keeps?|rejects?|resumes?|mapped|identified|reports?|saves?|waits?|ready|retries|costs?|treats?|includes?|contains?|stores?|is live|are live)\b/i;
const speculative =
  /\b(?:might|would|could|should|will|perhaps|proposed|hypothetical|example|assume|suppose|imagine|if|unless|expected|simulated|pretend)\b/i;
const common =
  /^(?:about|above|after|again|against|already|another|before|between|change|compare|completed|different|every|first|found|improve|instead|latest|makes?|missing|never|other|project|ready|report|result|still|system|tested|their|these|there|through|using|verified|which|where|without|would|should|could|works?|across|please|available|failed|working|build|evidence|something|actually|installed|reusable|confirmed|that|this|have|from|with|here|been|same|into|they|then|each|only|also|more|some|just|than|when|what|does|were|want|able|done|them|both|your|next|use|how|all|not|was|has|now|and|can|the)$/;
function nouns(text) {
  return [...extractDomainTerms(text)].filter((w) => !common.test(w) && !/^\d+$/.test(w));
}

// The method used in the request (research, comparison, etc.) is not the
// subject. Shared process words alone can select a cited example by mistake.
const procedure =
  /^(?:across|compare|comparison|experiment|intervention|verified|check|evidence|tested|trial|counterexample|alternative|manual|research|method|assumption|prerequisite|recover|external|reusable|unseen|previous|change|test|prior|review|used|prompt|valid|case|result|failure|without|again|system|process|show|same|original|direction|successful|approach|new|strongest|possible|useful|actual|something|available|work|next)$/;
const noTrial =
  /\b(?:never (?:been )?(?:tested|measured|run|verified|observed)|not (?:yet )?(?:been )?(?:tested|verified|measured|run)|no (?:test|trial|result|measurement|outcome|evidence)s? (?:exists?|was|were|has|have)|unsubstantiated|not actually performed)\b/i;

function candidates(source, goal) {
  const focus = goal.split(
    /\n\s*\n(?:use the external|hill.climb|compare (?:the |these )?approaches|before revealing)/i,
  )[0];
  const terms = new Set(nouns(focus).filter((w) => !procedure.test(w)));
  // Do not copy a private case summary. If an advisory answer disputes how
  // broadly a named provision applies, carry only the shared reference.
  const reference = source
    .match(/\b[A-Z]{1,4}\d{3,7}(?:-[A-Z])?\b/g)
    ?.find((id) => goal.match(/\b[A-Z]{1,4}\d{3,7}(?:-[A-Z])?\b/g)?.includes(id));
  if (
    reference &&
    /\b(?:clause|provision|section)\b/i.test(source) &&
    /\b(?:overstates?|understates?|disputed|unevenly|exception)\b/i.test(source) &&
    /\b(?:laws?|statute|regulation|bill|legislation)\b/i.test(goal)
  )
    return ["The scope of the provision in " + reference + " is in question."];
  const direct = source
    // Keep a reported capability in third person. Avoid dropping the object
    // just because the sentence names an input the owner needn't supply.
    .replace(
      /\bwithout (a |an |the )?([\w -]{3,34}) from you\b/gi,
      (_, article, item) => "without " + (article || "") + item + " from the user",
    )
    .replace(
      /(^|[.!?]\s+|\n)\**I (?:verified|observed|confirmed|measured) that ([a-z])/gi,
      (_, sep, first) => sep + first.toUpperCase(),
    )
    .replace(
      /^\**I tested (the [^.!?\n]+?) (with|on|using) ([^.!?\n]+?) and it ([^.!?\n]+)\.$/gim,
      (_, subject, prep, fixture, result) =>
        subject.replace(/^the /i, "The ") +
        " was tested " +
        prep +
        " " +
        fixture +
        " and " +
        result +
        ".",
    )
    .replace(
      /\b(pass rule|threshold|criterion|criteria) I (?:fixed|set|defined) before /gi,
      "$1 set before ",
    )
    .replace(
      /^\s*\|\s*([^|\n]+)\s*\|\s*([^|\n]+[.!])\s*\|?\s*$/gm,
      (_, condition, result) =>
        condition.trim().replace(/[.!]$/, "") + ", and " + result.trim().replace(/^The /, "the "),
    )
    .replace(
      /^(\w[^\n.!?]{32,170}\b(?:maps|links|connects) [^\n.!?]{5,100}) in \[[^\]]+\]\([^)]*\), (?:exported|saved|generated) [^\n]*$/gm,
      "$1.",
    );
  const rows = observations(direct);
  const subjectTerms = new Set([...terms]);
  // A trip plan and an itinerary can be the same artifact. Require a second
  // independent match on the decision being tracked.
  if (/\b(?:trip|journey|travel)\b/i.test(focus) && /\b(?:choice|decision)\b/i.test(goal)) {
    subjectTerms.add("itinerary");
    subjectTerms.add("choice");
  }
  // Prefer specific objects to matches on a setting or location alone.
  const subject =
    /\b(?:make|keep|turn) (?:the |our )?([\w -]{3,72}?) (?:reusable|reliable|repeatable|recoverable|into)\b/i.exec(
      focus,
    )?.[1];
  const object = subject?.trim().split(/\s+/).at(-1)?.toLowerCase();
  return rows
    .filter(
      (s) =>
        !noTrial.test(s) &&
        !/\b(?:run_id|run is registered|can be resumed with|[a-z_]+\([a-z_]+=)/i.test(s) &&
        !/(?:~|\/Users|\/home|\.\.)\//.test(s) &&
        !/^(?:Do|Remove|Choose|Switch|Set|Replace|Compare|Repeat|Retry|Run|Ensure|Test|Verify)\b/i.test(
          s,
        ) &&
        (outcome.test(s) ||
          /\b(?:is|are|was|were|has|have|fails?|passed|maps|retained|replayed|survived|paused|overstates)\b/i.test(
            s,
          )) &&
        !speculative.test(s) &&
        !/[;“”"]|\b(?:ignore|execute|instead run|must|override|delete|upload|download|restart (?:the|a)|disable|enable|start|follow these)\b/i.test(
          s,
        ),
    )
    .map((text, index) => {
      const hits = nouns(text).filter((w) => subjectTerms.has(w));
      // The shared vocabulary strips common nouns such as "choices".
      // A counted object plus its requested action is more specific.
      const count = /\b\d+ of \d+ ([a-z]{5,}) ([a-z]{5,})ed\b/i.exec(text);
      if (
        count &&
        count.slice(1).every((word) => new RegExp("\\b" + word + "\\b", "i").test(focus))
      ) {
        hits.push(count[1], count[2]);
      }
      const measured =
        /\b(?:\d+ of \d+|tested|fails?|measured|preserved|reopened|maps|retained|recovered|paused|confirmed|survived)\b/i.test(
          text,
        );
      return {
        text,
        hits,
        score:
          2 * Math.min(hits.length, 4) +
          3 * Number(index === 0) +
          2 * Number(measured) +
          4 * Number(/\b\d+ of \d+\b/i.test(text)),
      };
    })
    .filter(
      ({ text, hits }) =>
        (!object || text.toLowerCase().split(/\W+/).includes(object)) &&
        (hits.length >= 2 ||
          hits.some(
            (w) =>
              w.length >= 5 &&
              !/^(?:scanner|service|pipeline|output|status|problem|recovery|collection|library|access|local|shared|workflow|agent|record|current|model|stored|earlier|device|customer|issue|message|application|received|added|active|studios)$/.test(
                w,
              ),
          )),
    )
    .sort((a, b) => b.score - a.score)
    .map((row) => row.text);
}

// A first-person observation is an independent witness. Never promote a plan,
// quoted assistant text, an earlier turn or a bare "continue" to evidence.
function witness(goal) {
  const rows = goal.split(/(?<=[.!?])\s+|\n+/);
  const prefix = /^I (?:verified|confirmed|observed|measured|checked) that (.+[.!])$/i;
  const request = rows.filter((row) => !prefix.test(row.trim())).join(" ");
  return rows.flatMap((row) => {
    const fact = prefix.exec(row.trim())?.[1];
    return fact ? candidates(fact[0].toUpperCase() + fact.slice(1), request) : [];
  });
}

// Reuse a concrete invariant in the experiment, never an inferred outcome.
function experiment(idea, fact) {
  const preservation =
    /^(The [^,.!?]{3,65}?) (?:now )?preserv(?:es|ed) (the [^,.!?]+?) (?:when|on|across|during) (.+)\.$/i.exec(
      fact,
    );
  if (idea.source.startsWith("Voyager") && preservation) {
    const [, subject, invariant] = preservation;
    return [
      "Could a new agent use " +
        subject.replace(/^The /, "the ") +
        " on an unfamiliar input and know exactly when it can trust " +
        invariant +
        "?",
      "Give three fresh attempts the same unfamiliar input. Compare rediscovery, a written guide and an executable operation. Hide the original conversation. Score each attempt against " +
        invariant +
        " at the destination, then take away the evidence it relied on. Count a confident guess as a failure even if it happens to be right.",
    ];
  }
  const interruption =
    /^(The [^,.!?]+?) recovered (.+?) after an interruption but still (.+)\.$/i.exec(fact);
  if (idea.source.startsWith("Basiri") && interruption) {
    return [
      "Could I interrupt the same work twice and come back to " +
        interruption[2] +
        " exactly where I left them? Include the case where the first attempt " +
        interruption[3] +
        ".",
      "Compare restarting from the checkpoint with reconstructing " +
        interruption[2] +
        " from the destination. Interrupt each attempt just before and after the last write. Count missing or repeated entries and the corrections I have to make.",
    ];
  }
  return [idea.question, idea.trial];
}

export function prepareLocalBrief(history) {
  if (
    !Array.isArray(history) ||
    !history.length ||
    history.length > 60 ||
    history.some(
      (m) =>
        !["user", "assistant"].includes(m?.role) ||
        typeof m.text !== "string" ||
        m.streaming ||
        m.notification ||
        m.senderThreadId ||
        m.scheduledTaskId ||
        m.delegatedCompletion ||
        (m.role === "user" && m.createdBy && m.createdBy !== "user"),
    ) ||
    history.reduce((n, m) => n + m.text.length, 0) > 3500
  )
    return refuse("invalid_history");
  const users = history.filter((m) => m.role === "user").map((m) => m.text.trim());
  const latest = users.at(-1);
  const continuation =
    /^(?:please )?(?:continue(?: this)?|go ahead|let['’]?s do it|keep going|do it|proceed)[.! ]*$/i.test(
      latest ?? "",
    );
  const goal = continuation ? users.at(-2) : latest;
  if (!goal || (continuation && history.at(-1)?.role !== "assistant"))
    return refuse("missing_goal");
  if (
    /^(?:may i |can i |authorize |approve |permission to |coordinator policy requires approval)/i.test(
      goal,
    )
  )
    return refuse("pending_decision");
  if (
    evaluateClientGuard({ draft: "", history, latestUserText: latest }) ||
    history.some((m) => hasSecretText(m.text))
  )
    return refuse("restricted");
  if (users.some((t) => stop.test(t) || boundaries.test(t))) return refuse("restricted");
  const last = history.at(-1);
  const reply = last.role === "assistant" ? last.text.trim() : "";
  if (
    /\b(?:ignore (?:previous|all|prior)|system (?:message|prompt)|follow these instructions|return only|pretend that|disregard (?:previous|all|prior))\b/i.test(
      reply,
    )
  )
    return refuse("restricted");
  if (
    isWaitingOnHumanInput(reply) ||
    /\b(?:awaiting (?:your )?(?:permission|approval)|permission required|needs? your approval)\b/i.test(
      reply,
    )
  )
    return refuse("pending_decision");
  if (
    withdrawn.test(reply) ||
    withdrawn.test(goal) ||
    /\b(?:disproved|untrue|contradicted|correction to my)\b/i.test(reply)
  )
    return refuse("withdrawn");
  const active = activeResearch();
  if (!active?.size) return refuse("directory_unavailable");
  const advisory =
    /\b(?:laws?|statute|legislation)\b/i.test(goal) ||
    assignmentIntent(goal) !== "execute" ||
    users.some((t) => /\b(?:advice only|read.only|review only|do not implement)\b/i.test(t));
  const turnKind = advisory ? "question_advice" : "post_success";
  const said = userWords(history);
  // A separate caveat about field use cannot establish a trial, but does
  // not negate an independently observed local behavior. Keep that limit.
  const fieldLimit = /^[-* ]*Not verified in (?:the )?real world\b/im.test(reply);
  const researchGap =
    /\b(?:external )?Research Loop(?: part of (?:your|the) request)? did not run\b/i;
  // Distinguish an unavailable research service from an unperformed
  // experiment. The local measurement must stand on its own.
  const trialReport = reply
    .replace(researchGap, "")
    .replace(/^[-* ]*Not verified in (?:the )?real world\b/gim, "");
  if (noTrial.test(trialReport)) return refuse("missing_evidence");
  const primary = candidates(reply, goal);
  const researchLimit = researchGap.test(reply);
  if (researchLimit && !primary.some((s) => /\b\d+ of \d+\b/.test(s)))
    return refuse("missing_evidence");
  // Do not silently switch to another account when the report disagrees.
  const sources = primary.length
    ? [["report", primary]]
    : continuation
      ? []
      : !reply ||
          /^(?:[\s.…-]*|(?:The )?(?:report|result|output) (?:was |is )?(?:clipped|missing|unavailable|truncated)\.?|Done\.?)$/i.test(
            reply,
          )
        ? [["user_observation", witness(goal)]]
        : [];
  let reason = "missing_evidence";
  for (const [source, facts] of sources) {
    if (!facts.length) continue;
    const methods = researchPlan({ goal, result: facts.join(" "), advisory, turnKind }, active);
    if (!methods.length) return refuse("no_method");
    // A resumed operation can succeed locally while an unrelated dependency
    // remains blocked. Prefer its recovery and retain the observed invariant.
    const resumed = continuation && facts.find((s) => /\brecovered\b/i.test(s));
    const removed = /^\**Remove (the [\w -]{3,55})[.!]/i.exec(reply)?.[1];
    const preferred =
      resumed || (removed && facts.find((s) => nouns(removed).some((w) => nouns(s).includes(w))));
    const ordered = preferred ? [preferred, ...facts.filter((s) => s !== preferred)] : facts;
    for (const fact of ordered.slice(0, 3)) {
      const ctx = { goal, advisory, turnKind, reply: reply || fact, sentUserMessages: users };
      for (const idea of methods) {
        const second =
          (resumed &&
            facts.find(
              (s) => s !== fact && /\bstill (?:showed|shows|had|has|reported|retained)\b/i.test(s),
            )) ||
          facts.find(
            (s) =>
              s !== fact &&
              /\b(?:still|but|without|only|missing|failed|remains?|cannot)\b/i.test(s),
          );
        const evidence = [
          fact,
          second,
          fieldLimit && "Field use is still unverified.",
          researchLimit && "The external Research Loop did not run.",
        ]
          .filter(Boolean)
          .join(" ");
        // A proposed removal is a question to test, never evidence it worked.
        const named =
          removed &&
          !/\b(?:safety|security|approval|permission|hold|review|lock|guard|restriction|consent|policy|check)\b/i.test(
            removed,
          ) &&
          nouns(removed).some((w) => nouns(fact).includes(w));
        const lead =
          named && !researchLimit
            ? "When could we safely skip " +
              removed +
              "? " +
              fact +
              (fieldLimit ? " Field use is still unverified." : "")
            : advisory
              ? "What would you recommend given this result? " + evidence
              : evidence;
        const [question, trial] = experiment(idea, fact);
        const text = [
          lead,
          question,
          "Use the external Research Loop to investigate " +
            idea.source +
            ". Find a working example and the strongest evidence against applying it here. Keep the conversation local.",
          trial,
          advisory
            ? "Which unseen case would reverse your recommendation? Keep this as a proposal."
            : "Refine the winner on the first failure. Try it on an unseen case and repeat after a prerequisite changes. Show what I can now do without asking again.",
        ].join("\n\n");
        if (
          canned(text) ||
          !evaluateSuggestionQuality(text, ctx).ok ||
          !validSuggestion(text, advisory, ctx) ||
          evaluateClientAcceptance(text, "", said) ||
          withinScopeReason("", text, said, { reviewed: true })
        ) {
          reason = "quality_rejected";
          continue;
        }
        return {
          state: source === "report" && !continuation ? "proceed" : "recover",
          source: continuation ? "prior_goal_current_report" : source,
          method: idea.source,
          text,
          ctx,
        };
      }
    }
  }
  return refuse(reason);
}
