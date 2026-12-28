import { resumeRequest } from "../../../../../packages/shared/src/promptUpgradeGuard.js";

type UpgradeHistoryMessage = { role: "user" | "assistant"; text: string };

const HISTORY_BUDGET = 3_500;
const GOAL_BUDGET = 1_100;
const CORRECTION_BUDGET = 650;
const ATTEMPT_BUDGET = 475;
const MATCH_TEXT_LIMIT = 8_000;

const STOP_WORDS = new Set(
  `a about actually again all also am an and any are as at be been before better build but by can
  change could create design did do does done else fix for from get go good had has have how i if
  improve in instead is it its just know let make me more most my need no not now of on only or
  other our out plan please really same should so some still than that the their them then there
  these they thing this those to too try up update use very want was we well were what when where
  which who will with work would yes you your`.split(/\s+/),
);
const ACKNOWLEDGEMENT =
  /^(?:yes|no|ok(?:ay)?|sure|thanks|thank you|got it|go ahead|done|sounds good|great|proceed|agreed)[.!\s]*$/i;
// "Continue" in a prior turn or "here" in a progress update is not a topic.
const RESUME = resumeRequest;
// An action without a subject points to the proposal above it. A named
// object ("implement billing") still goes through normal topic matching.
function followUpAction(text: string) {
  const words =
    text
      .toLowerCase()
      .replace(/[’']/g, "")
      .match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (!words.length || words.length > 24 || /[?/<>$]/.test(text)) return false;
  return (
    words.some((word) => /^(?:implement|build|fix|apply|execute|go|proceed|do|make)$/.test(word)) &&
    words.every((word) =>
      /^(?:yes|ok|okay|please|lets|go|ahead|now|and|just|implement|build|fix|apply|execute|proceed|do|make|it|happen|this|that|these|those|them|everything|all|of|the|above|whole|plan|proposal|changes|recommendations|fully|ambitiously|aggressively|completely|end|to|end-to-end)$/.test(
        word,
      ),
    )
  );
}
const AUTO_RESUME = /^Continue where you left off\. Your last turn was cut short, so a command\b/i;
const CONTINUATION = /\b(?:it|that|this|same|again|above|earlier|previous|continue|retry)\b/i;
const CORRECTION =
  /^(?:(?:actually|no|instead|wait)[,\s:]|i (?:meant|said|asked|wanted)\b|(?:you|we) (?:missed|already|forgot)\b|(?:only|keep|preserve|don't|do not|rather than)\b)|\b(?:instead of|i meant|not what i|rather than)\b/i;
// Real task boundaries (not sending emails, not sharing externally, not
// uploading, local-only operation, unpushed branches) must survive into the
// selected history so rewrites never drop an active constraint.
const BOUNDARY_CONSTRAINT =
  /\b(?:do not|don['’]t|never)\s+(?:send|share|upload|push|publish|deploy|submit|email|message|post|delete|modify|change)\b|--local-only\b|\blocal[- ]only\b|\bunpushed\b|\bread[- ]only\b|\badvice\s+only\b|\breview\s+only\b/i;
const CORRECTION_WITHOUT_TOPIC =
  /^(?:(?:actually|no|instead|wait)[,\s:]+)*(?:i (?:meant|said|asked|wanted)\b|(?:only|keep|preserve|don't|do not)\b)/i;
const INJECTED_SENDER =
  /^\[T3 Code: (?:the agent in T3 thread |scheduled task |this message came through )/i;
const INJECTED_BLOCK =
  /<(environment_context|terminal_context|element_context|preview_annotation|system-reminder|system_reminder|ide_opened_file|ide_selection|injected_context|thread_context|tool_result)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const COMPOSER_CONTEXT_LINK = /!?\[[^[\]\n]*\]\(t3-context:\/\/v1\/[^\s)]+\)/g;

function plainHistoryText(text: string): string {
  const trimmed = text.trim().replace(/^Ultrathink:\s*/i, "");
  if (
    INJECTED_SENDER.test(trimmed) ||
    trimmed.startsWith("[User attached one or more files without additional text.")
  ) {
    return "";
  }
  return trimmed
    .replace(/^# AGENTS\.md instructions[^\n]*\s*<INSTRUCTIONS>[\s\S]*?(?:<\/INSTRUCTIONS>|$)/i, "")
    .replace(
      /={5,}\s*MEMORY_SUMMARY BEGINS\s*={5,}[\s\S]*?(?:={5,}\s*MEMORY_SUMMARY ENDS\s*={5,}|$)/gi,
      "",
    )
    .replace(INJECTED_BLOCK, " ")
    .replace(/<review_comment\b[^>]*>(?:[\s\S]*?<\/review_comment\s*>)?/gi, " ")
    .replace(COMPOSER_CONTEXT_LINK, " ")
    .trim();
}

function topicWords(text: string): Set<string> {
  const textToMatch =
    text.length > MATCH_TEXT_LIMIT
      ? `${text.slice(0, MATCH_TEXT_LIMIT / 2)} ${text.slice(-MATCH_TEXT_LIMIT / 2)}`
      : text;
  const words =
    textToMatch
      .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => !STOP_WORDS.has(word))
      .map((word) => word.replace(/([^aeiou])ies$/u, "$1y").replace(/([^suia])s$/u, "$1")),
  );
}

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const separator = "\n…\n";
  const tail = Math.floor(limit / 4);
  return (
    text
      .slice(0, limit - tail - separator.length)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() +
    separator +
    text
      .slice(-tail)
      .replace(/^[\uDC00-\uDFFF]/, "")
      .trimStart()
  );
}

// Preserve separate findings in source order. Clipping just the ends of a long
// report often kept the launch announcement and discarded the measured result.
function reportExcerpt(text: string, limit: number, proposal = false, focus?: Set<string>): string {
  if (text.length <= limit) return text;
  const parts = text
    .split(/\n+|(?<!#{1,3} \d+\.)(?<=[.!?])\s+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 3 || limit < 400) return excerpt(text, limit);
  const ranked = parts
    .map((part, index) => {
      const measured = /\d/.test(part.replace(/https?:\/\/\S+/g, ""));
      // A number or citation is a weak proxy for the finding the person
      // asked about. Only rescore the bounded report on an empty click.
      const matches = focus
        ? [...topicWords(part)].filter((w) => w.length >= 5 && focus.has(w)).length
        : 0;
      const unresolved =
        /\b(?:still|yet|but|however|despite|remain\w*|miss\w*|unproven|unverified|manual\w*|no|not|cannot|without|blocked|failed|shortfall|by hand)\b/i.test(
          part,
        );
      return {
        part,
        index,
        score:
          (index === 0 ? 9 : 0) +
          Math.min(2, matches) * 4 +
          (focus &&
          /\b(?:no longer|used up|now|still|never tested|not verified|withdrawn)\b/i.test(part)
            ? 7
            : 0) +
          (proposal && /^#{1,3}\s/.test(part) ? 10 : 0) +
          (proposal && /^\*\*[^*]+:\*\*/.test(part) ? 6 : 0) +
          (unresolved ? 4 : 0) +
          (measured ? 3 : 0) +
          (index === parts.length - 1 ? 2 : 0),
      };
    })
    .sort((a, b) => b.score - a.score || b.index - a.index);
  const selected = new Map<number, string>();
  const seen = new Set<string>();
  let left = limit;
  for (const { part, index } of ranked) {
    if (left < 65) break;
    if (seen.has(part)) continue;
    seen.add(part);
    const clipped = excerpt(part, Math.min(left, Math.max(125, Math.floor(limit / 4))));
    selected.set(index, clipped);
    left -= clipped.length + 3;
  }
  return [...selected]
    .sort(([a], [b]) => a - b)
    .map(
      ([index, part], i, all) =>
        (i === 0 ? "" : all[i - 1]![0] + 1 === index ? "\n" : "\n…\n") + part,
    )
    .join("");
}

export function selectUpgradeHistory(
  draft: string,
  messages: readonly { role: string; text: string }[],
  options?: { readonly anchorLatest?: boolean; readonly emptyBrief?: boolean },
): UpgradeHistoryMessage[] {
  const draftText = plainHistoryText(draft);
  if (
    !draftText ||
    /^(?:(?:please|only|just)\s+)*(?:rename|relabel|replace|change the (?:label|name|title|word))\b[^.!?\n]{1,160}\b(?:to|with)\b[^.!?\n]+[.!]?$/i.test(
      draftText,
    )
  )
    return [];

  const action = followUpAction(draftText);
  const resume = action || RESUME.test(draftText);
  const turns: {
    user: number;
    attempts: number[];
    correction: boolean;
    boundary: boolean;
    followsUser: boolean;
  }[] = [];
  const history: (UpgradeHistoryMessage & { words: Set<string> })[] = [];
  let turn: (typeof turns)[number] | undefined;
  for (const message of messages) {
    const { role } = message;
    if (role !== "user" && role !== "assistant") continue;
    const text = plainHistoryText(message.text);
    if (!text) {
      if (role === "user") turn = undefined;
      continue;
    }
    if (
      !(options?.emptyBrief && role === "user") &&
      ACKNOWLEDGEMENT.test(text) &&
      !(resume && /^no\b/i.test(text))
    )
      continue;
    if (role === "user" && AUTO_RESUME.test(text)) continue;
    // Keep the replies after a bare continuation attached to the actual request.
    if (!options?.emptyBrief && resume && turn && role === "user" && RESUME.test(text)) continue;
    const index = history.length;
    if (role === "user") {
      turn = {
        user: index,
        attempts: [],
        correction: CORRECTION.test(text),
        boundary: BOUNDARY_CONSTRAINT.test(text),
        followsUser: turn !== undefined,
      };
      turns.push(turn);
    } else {
      if (!turn) continue;
      turn.attempts.push(index);
    }
    history.push({ role, text, words: topicWords(text) });
  }
  if (turns.length === 0) return [];

  const query = topicWords(draftText);
  const namedContinuation = !resume && /\b(?:continue|resume)\b/i.test(draftText);
  if (namedContinuation) {
    for (const word of ["continue", "resume", "here", "let"]) query.delete(word);
  }
  const overlap = (words: Set<string>) => {
    let score = 0;
    for (const word of query) {
      if (words.has(word)) score += 1;
    }
    return score;
  };
  const turnScore = (candidate: (typeof turns)[number]) => {
    const userScore = overlap(history[candidate.user]!.words);
    const attemptScore = candidate.attempts.reduce(
      (best, index) => Math.max(best, overlap(history[index]!.words)),
      0,
    );
    return Math.max(userScore, attemptScore * 0.75);
  };

  const hasUserOverlap = turns.some((candidate) => overlap(history[candidate.user]!.words) > 0);
  const latestUserTurn = turns.at(-1)!;
  // "What else" asks for the next improvement after the most recent
  // attempt. Reserve that exchange before older keyword hits use the budget.
  const extendLatest =
    /^(?:what (?:else|other)\b|anything else\b|what about (?:the rest|other)\b)/i.test(draftText);
  const followLatest =
    !resume && !namedContinuation && !hasUserOverlap && CONTINUATION.test(draftText);
  if (followLatest) {
    // A continuation with no distinct topic can borrow the topic of the current exchange.
    const latestUser = history[latestUserTurn.user]!;
    const latestTopic =
      latestUserTurn.correction &&
      latestUserTurn.followsUser &&
      (CONTINUATION.test(latestUser.text) || CORRECTION_WITHOUT_TOPIC.test(latestUser.text))
        ? turns.at(-2)!
        : latestUserTurn;
    for (const word of history[latestTopic.user]!.words) query.add(word);
  }
  // For a bare follow-up, start at the latest human request, walking back
  // over its corrections. Lexical matches elsewhere cannot displace it.
  let anchor = turns.length - 1;
  if (resume) {
    while (anchor > 0 && turns[anchor]!.correction && turns[anchor]!.followsUser) anchor--;
  }
  const scores = turns.map((candidate, index) =>
    resume ? Number(index >= anchor) : turnScore(candidate),
  );
  const anchorLatest = options?.anchorLatest === true;
  const bestScore = scores.reduce((best, score) => Math.max(best, score), 0);
  if (bestScore === 0 && !extendLatest && !anchorLatest) return [];
  const relevant: boolean[] = [];
  for (const [index, candidate] of turns.entries()) {
    const user = history[candidate.user]!;
    relevant.push(
      ((followLatest || extendLatest || anchorLatest) && candidate === latestUserTurn) ||
        (anchorLatest && index === 0) ||
        (bestScore > 0 && scores[index]! >= bestScore * 0.5) ||
        (candidate.followsUser &&
          relevant[index - 1] === true &&
          candidate.correction &&
          (CONTINUATION.test(user.text) ||
            (user.words.size <= 4 && CORRECTION_WITHOUT_TOPIC.test(user.text)))),
    );
  }
  const goal =
    turns.find((candidate, index) => relevant[index] && !candidate.correction) ??
    turns.find((_, index) => relevant[index]);

  const continuation =
    options?.emptyBrief &&
    /^(?:please )?(?:continue(?: this)?|go ahead|let['’]?s do it|keep going|do it|proceed)[.! ]*$/i.test(
      history[latestUserTurn.user]!.text,
    );
  const request = continuation ? turns.at(-2) : latestUserTurn;
  const focus =
    options?.emptyBrief && request
      ? topicWords(
          history[request.user]!.text.split(
            /\n\s*\n(?:use the external|hill.climb|compare|before revealing)/i,
          )[0]!,
        )
      : undefined;
  const selected = new Map<number, UpgradeHistoryMessage>();
  const selectedText = new Set<string>();
  let remaining = HISTORY_BUDGET;
  const add = (index: number, limit: number) => {
    if (selected.has(index) || remaining < 100 || selected.size >= 60) return;
    const { role, text } = history[index]!;
    const key = `${role}: ${text}`;
    if (selectedText.has(key)) return;
    const room = Math.min(limit, remaining);
    const clipped =
      role === "assistant" ? reportExcerpt(text, room, action, focus) : excerpt(text, room);
    selected.set(index, { role, text: clipped });
    selectedText.add(key);
    remaining -= clipped.length;
  };
  if (extendLatest || anchorLatest) {
    add(latestUserTurn.user, options?.emptyBrief ? GOAL_BUDGET : CORRECTION_BUDGET);
    if (continuation && request) add(request.user, GOAL_BUDGET);
    const report = latestUserTurn.attempts.at(-1);
    if (report !== undefined) add(report, options?.emptyBrief ? 1_700 : anchorLatest ? 1_200 : 900);
  }
  if (goal) add(goal.user, GOAL_BUDGET);

  const newestFirst = Array.from(turns.entries()).reverse();
  const addAttempt = (candidate: (typeof turns)[number], limit = ATTEMPT_BUDGET) => {
    const attempt = resume
      ? candidate.attempts.at(-1)
      : (candidate.attempts.findLast((id) => overlap(history[id]!.words) > 0) ??
        candidate.attempts.at(-1));
    if (attempt !== undefined) add(attempt, limit);
  };
  const newestAttempt = newestFirst.find(
    ([index, candidate]) => relevant[index] && candidate.attempts.length > 0,
  );

  for (const [index, candidate] of newestFirst) {
    if (
      relevant[index] &&
      (candidate.correction || candidate.boundary) &&
      remaining > ATTEMPT_BUDGET + 100
    )
      add(candidate.user, Math.min(CORRECTION_BUDGET, remaining - ATTEMPT_BUDGET));
  }
  if (newestAttempt) addAttempt(newestAttempt[1], Math.min(action ? 3_000 : 1_700, remaining));
  for (const [index, candidate] of newestFirst) {
    if (!relevant[index]) continue;
    add(candidate.user, ATTEMPT_BUDGET);
    addAttempt(candidate);
  }
  return [...selected.entries()].sort(([a], [b]) => a - b).map(([, message]) => message);
}

// When an open-ended rewrite abstains, a clearly unfinished evaluation can
// still become a useful, bounded assignment. Never paste agent prose into it.
export function resumeEvaluation(draft: string, history: readonly UpgradeHistoryMessage[]) {
  if (!RESUME.test(draft.trim())) return "NO_CHANGE";
  const last = history.at(-1);
  if (last?.role !== "assistant") return "NO_CHANGE";
  const users = history.filter((m) => m.role === "user");
  const evaluation = /\b(?:compar(?:e|ing|isons?))\b/i;
  if (!users.some((m) => evaluation.test(m.text)) || !evaluation.test(last.text))
    return "NO_CHANGE";
  if (
    !/\b(?:remain(?:s)? (?:unfinished|incomplete|untested|unverified|open)|still (?:needs?|pending|untested|unverified)|not yet (?:tested|verified|compared|complete))\b/i.test(
      last.text,
    )
  )
    return "NO_CHANGE";
  if (
    users.some((m) => /\b(?:pause|hold|halt|not yet|no more|only if|before you)\b/i.test(m.text)) ||
    history.some(({ text }) =>
      /\b(?:stop(?:ped)?|hold off|on hold|pause here|pause until|wait(?:ing)?|blocked|approval|approve|consent|permission|authorization|cancel(?:led)?|do not|don['’]t|never|read[- ]only|review only|advice only)\b|^no\b/i.test(
        text,
      ),
    )
  )
    return "NO_CHANGE";
  const scope =
    /\b(?:scope|boundaries|limits?)\b/i.test(last.text) &&
    /\b(?:narrow|scope|boundaries|limits?)\b/i.test(users.map((m) => m.text).join(" "));
  return [
    "Resume the unfinished comparison. Check which cases actually ran and reuse those results.",
    scope
      ? "Use matched cases to test where each approach stops short of my goal or expands a deliberately narrow request. Which would have saved me a correction?"
      : "Compare the alternatives on the same cases, including one where the current approach might win. Which differences change the result I asked for?",
    "Explain which finding changes the decision and why.",
  ].join(" ");
}

// Rejected generations and assistant text are never pasted into the draft.
// Expand only an explicit action with a real antecedent. An acknowledgment
// on its own cannot authorize implementation.
export function recoverUpgrade(draft: string, history: readonly UpgradeHistoryMessage[]) {
  if (!followUpAction(draft) || !/\b(?:implement|build|fix|apply)\b/i.test(draft))
    return resumeEvaluation(draft, history);
  const last = history.at(-1);
  if (
    last?.role !== "assistant" ||
    !history.some((m) => m.role === "user") ||
    !/\b(?:propos(?:e|al)|recommend|should|could|needs?|would|plan|suggest|next step)\b/i.test(
      last.text,
    )
  )
    return "NO_CHANGE";
  if (
    history.some((m) =>
      /\b(?:approval|permission|hold off|do not implement|don['’]t implement|advice only|review only|read[- ]only)\b/i.test(
        m.text,
      ),
    )
  )
    return "NO_CHANGE";
  return [
    "Implement the proposed changes that directly address my last request. Solve the underlying problem across the affected workflow.",
    "Walk through the same task before and after, including where I had to repeat work or correct the result.",
    "Check that the change actually removes that effort without moving it to another step.",
  ].join(" ");
}
