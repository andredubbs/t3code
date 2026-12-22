// A rewritten prompt goes out in the owner's voice, so it may carry a hold or
// restriction only when their current request states it or their limit list
// (the `limits` command, ~/.config/estate/limits.json) shows it in force.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const registry = () => process.env.LIMITS_FILE || join(homedir(), ".config/estate/limits.json");

const HOLDS = "(?:the|all|any|these|those|other|existing|scoped|fleet|explicit|current|earlier) (?:[\\w-]+ ){0,2}?holds(?=\\s*(?:$|[.,;:)]|\\s(?:and|or|on|while|until|intact|in|stay|remain|constraints?)\\b))";
const HOLD = `(?:pauses?|paused|freeze|frozen|untouched|unpolled|${HOLDS}|(?:the|a|an|any|that|this|existing|scoped|fleet|explicit|current) (?:[\\w-]+ ){0,3}?hold)`;
const CARRIED = new RegExp(
  `\\b(?:keep(?:ing)?|preserv(?:e|es|ing)|respect(?:s|ing)?|maintain(?:ing)?|honou?r(?:ing)?|leav(?:e|es|ing)|within|under)\\b[^.!?\\n]{0,120}?\\b${HOLD}\\b` +
  `|\\b(?:hold|holds|pause|pauses|freeze)\\b[^.!?\\n]{0,40}?\\b(?:stays?|remains?) (?:in (?:place|force|effect)|intact)\\b` +
  `|\\bwithout (?:restoring|resuming|lifting|releasing|re-?enabling|restarting) (?:any |the )?(?:held|paused)\\b`, "i");
const STATED = /\b(?:holds?|paus\w*|freeze|frozen|untouched|unpolled|don['’]?t (?:touch|restart|resume|release|change|restore)|do not (?:touch|restart|resume|release|change|restore)|leave [\w ]{1,30} alone)\b/i;

function entries() {
  try {
    return JSON.parse(readFileSync(registry(), "utf8")).limits ?? [];
  } catch {
    return [];
  }
}

const live = entry => entry.state === "on" && (!entry.until || Date.now() <= Date.parse(entry.until));
const matches = (entry, value) => (entry.match ?? []).some(pattern => {
  try {
    return new RegExp(pattern, "i").test(value);
  } catch {
    return false;
  }
});

// Returns the first sentence that writes a limit nobody stated, or null.
export function unquotedLimit(text, draft = "") {
  if (typeof text !== "string" || text === "NO_CHANGE") return null;
  const listed = entries();
  const own = String(draft ?? "");
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const hits = listed.filter(entry => matches(entry, sentence));
    if (hits.some(live)) continue;
    // Bringing back something switched off or expired is as bad as inventing it.
    if (hits.length) {
      if (hits.some(entry => matches(entry, own))) continue;
      return sentence;
    }
    if (CARRIED.test(sentence) && !STATED.test(own)) return sentence;
  }
  return null;
}
