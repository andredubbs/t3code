// Score a suggestion by what happened after it was sent, not by the click.
// Reads only the thread's own runs, tool activity and next human message.
// Returns numbers and labels, never text.

// Bump whenever a score changes meaning. Statistics learned under another
// version (including those from the other Mac) must not be mixed in.
export const SCORE_VERSION = 2;

const SENT_MAX_EDIT = 0.55;
const QUIET_MS = 24 * 3600_000;

const QUOTE_RE = /!?\[[^\]]*\]\(t3-(?:citation|context):\/\/[^)]*\)/g;
const CORRECTION_RE = new RegExp(
  [
    String.raw`^\W*(?:no|nope|wrong|wait|stop|undo|revert|roll ?back|wtf|huh)\b|^\W*what\?`,
    String.raw`\b(?:please |just |fucking |let['’]?s )?fix (?:it|this|that|these|them)\b`,
    String.raw`\b(?:start over|try again|redo (?:it|this|that)|back on track|going (?:around )?in circles|again, this is about)\b`,
    String.raw`\bstill (?:not|have (?:a lot|so many|the same)|broken|fail\w*|missing|empty|wrong|stuck|show\w*|see\w*|can['’]?t|does ?n['’]?t|do ?n['’]?t|is ?n['’]?t)\b`,
    String.raw`\b(?:did|does|do|is|are|was)(?: not|n['’]?t) (?:work\w*|what i (?:asked|meant|wanted)|getting (?:it|the))\b`,
    String.raw`\b(?:that|you|it) broke\b|\byou (?:missed|forgot|ignored|dropped|misunderstood|skipped)\b|\bmissed the (?:point|original|actual|real)\b`,
    String.raw`\bnot what i\b|\binstead of that\b|\b(?:missing the point|too narrow|not ambitious|lazy)\b`,
    String.raw`\bstop (?:ask|look|do|add|chang|wast|mak|try|us|tell|say|hold|run|creat)\w*\b`,
    String.raw`\b(?:i|we) (?:already (?:told|said|asked)|(?:really |fucking )?hate|do(?: not|n['’]?t) (?:\w+ )?(?:want|like|need) (?:this|that|it|any))\b`,
    String.raw`\bwhy (?:(?:are|did|do|would|have|is|does|did)(?:n['’]?t)?) (?:you|y['’]?all|it|this|that)\b`,
    String.raw`\bwhat (?:are|is|was) (?:you|it|this) (?:even )?(?:waiting|doing|working)\b|\bwhat do you mean\b|\bwhere is your\b`,
    String.raw`\bdoes not rely on me\b|\btalking about (?:it|this) for (?:days|weeks|hours)\b`,
    String.raw`\b(?:idiot|stupid|insane|obnoxious|annoying|at+rocious|terrible|awful|garbage|ridiculous|unacceptable|useless|makes? no sense)\b`,
  ].join("|"),
  "i",
);

export function isCorrection(text) {
  // Judge the person's own words, never the passage they quoted.
  const said = String(text ?? "").replace(QUOTE_RE, " ").replace(/\s+/g, " ").trim();
  return CORRECTION_RE.test(said);
}

// A saved record another person or system could see: a changed file, a commit
// or pull request, or a write in a connected app. Reading is not delivery.
const SHELL_DELIVERY = /\bgit (?:-C \S+ )?(?:commit|push|merge)\b|\bgh pr (?:create|merge)\b/;
const APP_WRITE =
  /(?:^|[_-])(?:create|update|post|save|add|write|edit|publish|upload|send|merge|insert|draft)|^(?:Create|Update|Post|Save|Add|Bulk|Upsert)[A-Z]/;
const OWN_BOOKKEEPING = /^t3_|todo|threads?$|link_(?:pull_request|issue)|schedule|memory|preview|session|agent_run/i;

export function openOutcomes(db) {
  const has = db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name='orchestration_v2_projection_turn_items'`,
  ).get();
  const items = has && db.prepare(
    `SELECT type,
       CASE type WHEN 'command_execution' THEN json_extract(payload_json,'$.input')
         WHEN 'dynamic_tool' THEN json_extract(payload_json,'$.toolName') END AS detail
     FROM orchestration_v2_projection_turn_items
     WHERE run_id=? AND status='completed'
       AND type IN ('file_change','command_execution','dynamic_tool')`,
  );
  return (runId) => Boolean(items) && items.all(runId).some(({ type, detail }) => {
    if (type === "file_change") return true;
    const value = String(detail ?? "");
    if (type === "command_execution") return SHELL_DELIVERY.test(value);
    const name = value.split(/__|\./).at(-1);
    return !OWN_BOOKKEEPING.test(name) && APP_WRITE.test(name);
  });
}

// Null means the evidence is not in yet, or the run never got the chance.
// Leave those out instead of guessing.
export function scoreSend({ editRatio, nextRun, humanMessages, runs, settledAt, advisory, isOffer, delivered, now = Date.now() }) {
  if (!(editRatio <= SENT_MAX_EDIT)) {
    return { sent: false, delivered: false, corrected: false, won: false, reward: 0 };
  }
  if (nextRun.status !== "completed") return null;
  const ordinals = new Map(runs.map((r) => [r.id, r.ordinal]));
  const steering = humanMessages.filter((m) => m.runId === nextRun.id && m.id !== nextRun.userMessageId);
  const reply = humanMessages.find((m) =>
    (ordinals.get(m.runId) ?? -1) > nextRun.ordinal && m.text?.trim() && !/^\/[a-z]/i.test(m.text.trim()));
  const quiet = settledAt || now - Date.parse(nextRun.completedAt ?? "") >= QUIET_MS;
  const corrected = [...steering, reply].some((m) => m?.text && !isOffer(m.text) && isCorrection(m.text));
  if (!reply && !quiet && !corrected) return null;
  // A question is delivered by its answer.
  const landed = Boolean(advisory) || delivered(nextRun.id);
  const won = landed && !corrected;
  return { sent: true, delivered: landed, corrected, won, reward: won ? 1 : corrected ? (landed ? 0.25 : 0) : 0.5 };
}
