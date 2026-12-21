// Directory prose may be private or unreviewed. Only active IDs can select
// these reviewed, public questions. Never pass through any catalog text.
import { lstatSync, openSync, fstatSync, readFileSync, closeSync, constants, watch } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename } from "node:path";

const methods = [
  ["outside:basiri-chaos-steady-state",
    /independen|offline|disconnect|unattended|standalone|idle/i,
    /paused|disconnected|offline|idle|unavailable|without/i,
    "Basiri’s steady-state experiments on dependencies",
    "Which result survives when the supporting machine disconnects? Separate what already works on its own from what still needs a live dependency.",
    "Compare a replay with every dependency present against the same work with one unavailable. Preserve existing holds. Which observed result would disprove independence?"],
  ["research:research-that-changes-decisions",
    /\b(?:laws?|statute|legislation|regulation|bill)\b/i,
    /scope of the provision/i,
    "how to determine the scope of a provision from the enacted text and official guidance",
    "Which clause changes the answer, for whom and on what dates? Keep the personal details local. Check the current official text and distinguish coverage from exceptions before drawing any conclusions.",
    "Compare the broad reading with the strongest narrower reading. What missing fact would change which one applies?"],
  ["outside:shingo-poka-yoke",
    /prevent|wrong|accidental|miss(?:ed|ing)|mismatch|duplicate|lost|error|mistake|confus/i,
    /skips?|missing|lost|wrong|rejected|duplicate|failed|mistake|error|mismatch|dropped/i,
    "Shingo’s mistake-proofing methods",
    "Where does the first wrong choice become possible? How could the right outcome become easier even when the warning goes unread?",
    "Compare preventing the mistake at entry with catching it at the destination. Replay the same error and a legitimate exception. Count wrong results and needless interruptions."],
  ["outside:nosek-preregistered-falsifier",
    /verify|evidence|reliable|works?|prove|validat|trust|test|confirm|compare|whether/i,
    /reported|verified|tested|trial|measured|evidence|passed|fails?|failed|confirmed|validation|proof|observed|result|checked|pass rule|\d+ of \d+/i,
    "Nosek’s work on preregistration and tests that can overturn a claim",
    "Which observation would make the apparent success disappear? Specify it before revealing the next result, including the evidence that would count against the preferred explanation.",
    "Compare the current check with an independent observation of the outcome. Hide the answer until both predictions are recorded. Count false successes as well as missed improvements."],
  ["outside:kittur-purpose-mechanism",
    /discover|overlook|ambiti|blind spot|tunnel vision|surpris|new ideas?|\bcross[- ]project|opportunit/i,
    /suggest|idea|candidate|proposal|find|discover|recommend|prompt|search/i,
    "Hope and Kittur’s analogy mining",
    "Describe the job in one sentence without naming any of our tools. Find a field that does that job by a different mechanism. What becomes possible if we borrow just that mechanism?",
    "Compare it blind with the strongest idea from this project alone. Discard the analogy if it only changes the vocabulary."],
  ["outside:hofmann-online-interleaving",
    /recommend|suggest|rank|feedback|prefer|personaliz/i,
    /correction|click|preference|accept|reject|rank|choice|feedback|pursu|suggestion/i,
    "Hofmann’s work on interleaved ranking evaluation",
    "Give competing approaches the same moment of choice. Hide their origins and switch their positions. Trace the choice through to the result I actually use.",
    "Compare that signal with clicks alone. Look for a case where position or convenience explains the apparent winner. Leave silence unscored."],
  ["outside:adams-subtractive-change",
    /manual|every time|keep having|repetit|interven|chasing|remind|latency|slow|redundan|overhead|friction/i,
    /step|wait|queue|manual|repeat|delay|second|minute|latency|time|request|again|additional release|repeated/i,
    "Adams and colleagues’ experiments on overlooked subtractive changes",
    "If we could remove one step completely, which part of the work would no longer need to exist? Trace who would inherit any hidden cost.",
    "Compare removal with making the step faster and doing it earlier. Measure the full time to a usable result, including recovery when assumptions change."],
  ["outside:elliott-living-systematic-review",
    /stale|fresh|research|evidence|up.to.date|outdated|keep.*current/i,
    /changed|decision|choice|source|fresh|outdated|evidence|revis|supersed/i,
    "Elliott’s work on living systematic reviews",
    "Which new piece of evidence would actually change the decision? Trace each consequential choice to the smallest set of findings that could overturn it.",
    "Compare a full review with reopening only affected choices. Consider a cosmetic revision followed by a material change. Count wasted reviews and missed reversals."],
  ["outside:wang-voyager-skill-library",
    /reus|repeatable|skill|systematic|next (?:agent|project)|across (?:our |the )?(?:estate|apps|projects)|every (?:agent|project)/i,
    /worked|completed|used|ready|available|installed|verified|tested|workflow|learned|built|recover|preserv|restored|validated|tracked|executed skill|reused/i,
    "Voyager’s reusable skill library",
    "What did this attempt teach us that another agent should be able to use without seeing this conversation? Capture the actual operation, its prerequisites and a case where it should be refused.",
    "Compare rediscovery, written guidance and a reusable operation on the same unfamiliar case. Then withdraw a prerequisite. Reward independent recovery and penalize confident misuse."],
  ["outside:basiri-chaos-steady-state",
    /recover|reliab|fail|interrup|resum|break|broken|outage|restart|all.or.nothing|partial (?:success|completion|rollback)/i,
    /fail|retry|resume|timeout|replay|recover|interrupt|tracked separately|tracked independently|validated recovery|restarted|unavailable|stuck|pending|blocked/i,
    "Basiri’s work on steady states in chaos engineering",
    "Which part of the experience must survive an interruption? Recreate the failure in isolation immediately before and immediately after the point where repeating the work would have consequences.",
    "Compare resuming from saved progress with reconstructing the truth from the destination. Count lost work, duplicates and interventions before the result is usable."],
  ["outside:mouret-map-elites",
    /design|artwork|creativ|variat|aesthetic|visual|style|different (?:ideas|directions)/i,
    /design|example|style|image|visual|render|variant|artwork|preview|prototype/i,
    "Mouret and Clune’s MAP-Elites",
    "Find two independent choices that change the experience. Keep the strongest example in each genuinely different region so an early favorite cannot crowd out a better direction.",
    "Compare the resulting range with refining one favorite for the same effort. Show where the differences change what I can make and discard cosmetic variations."],
  ["research:executor-readback-receipt",
    /rollout|deploy|install|adopt|deliver|actually work|live on|every (?:device|model|provider|thread)/i,
    /installed|destination|delivered|live|deployed|version|receipt|rollout|verified/i,
    "end-to-end verification and independent readback",
    "Could the entire delivery process report success while the person at the destination still sees the old behavior? Find the first point where those two stories can diverge.",
    "Compare trusting the producer with independent use at the destination. Where could a stale consumer hide a missing result?"],
  ["research:research-that-changes-decisions",
    /decid|recommend|best approach|trade.?off|compar|which|choose|research/i,
    /alternative|choice|risk|evidence|decision|recommend|option|uncertain/i,
    "value of information in decision analysis",
    "Which unanswered question could actually reverse the choice? Identify the observation that would make the strongest competing approach win before gathering more evidence.",
    "Compare acting on what we know with resolving that uncertainty first. Include the cost of waiting and where the decision would be hard to undo."],
];

export function researchPlan(input, active) {
  const goal = input.goal || input.draft || "";
  const report = input.result || input.history?.findLast(m => m.role === "assistant")?.text || "";
  const corrections = (input.quotedFeedback ?? []).join(" ");
  const scope = [input.originalGoal, goal, corrections].join(" ");
  if (!goal || !report || /\b(?:briefly|one sentence|typos? only|only change|just rename|no (?:outside |external )?research|offline only|do not browse|no web|don.t research|no follow.up|verbatim)\b/i.test(scope)) return [];
  const prior = [...(input.priorSuggestions ?? []), goal, report,
    ...(input.threadArc ?? []).filter(t => t.role === "user").map(t => t.text)].join(" ");
  return methods.flatMap(([id, purpose, signal, source, question, trial]) => {
    if (!active.has(id) || !purpose.test(scope) || !signal.test(report) || prior.includes(question)) return [];
    const score = 4 * Number(purpose.test(corrections)) + 2 * Number(purpose.test(goal)) +
      Number(purpose.test(input.originalGoal || "")) + Number(signal.test(goal));
    return [{source, question, trial, score}];
  }).sort((a,b) => b.score - a.score).slice(0,2).map(({score, ...idea}) => idea);
}

// Prime small projections when the resident starts or their publishers replace
// them. No transcript watcher, timer, inference, log or database write.
export function projection(path, build) {
  let signature, value;
  function read() {
    let fd;
    try {
      const meta = lstatSync(path);
      if (!meta.isFile() || meta.uid !== process.getuid() || meta.mode & 0o022 || meta.size > 512000) return;
      const key = [meta.dev, meta.ino, meta.ctimeMs, meta.size].join("/");
      if (key === signature) return value;
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = fstatSync(fd);
      if (opened.ino !== meta.ino || opened.dev !== meta.dev || opened.ctimeMs !== meta.ctimeMs) return;
      const next = build(JSON.parse(readFileSync(fd, "utf8")));
      signature = key;
      value = next;
      return value;
    } catch { return; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  function prime() {
    read();
    try {
      const watcher = watch(dirname(path), {persistent:false}, (_, file) => {
        if (!file || file === basename(path)) read();
      });
      watcher.on("error", () => watcher.close());
      return () => watcher.close();
    } catch { return () => {}; }
  }
  return { read, prime };
}

const directory = projection(join(homedir(), ".local/share/ambition-directory/directory.json"),
  data => new Set(data.entries.filter(e => e.status === "active" &&
    (e.source_origin === "outside_primary" || e.source_origin === "research_loop")).map(e => e.id)));
export const activeResearch = () => directory.read();
export const primeResearch = directory.prime;
export const researchFor = input => researchPlan(input, directory.read() ?? new Set());
