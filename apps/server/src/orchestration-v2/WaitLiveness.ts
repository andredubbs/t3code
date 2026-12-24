/**
 * Whether something a thread waits on can still finish, and what to say while it waits.
 * Level-triggered: every verdict comes from current state, so a missed event costs one sweep.
 */
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";

/** A healthy provider reports a finished task within seconds; past this, nothing will. */
export const WAIT_SETTLE_GRACE_MS = 5 * 60 * 1000;
/** An awaited wait nothing can verify gets one check-in, as the stall watchdog does for a run. */
export const UNVERIFIABLE_WAIT_MS = 90 * 60 * 1000;

export interface WaitEvidence {
  readonly taskId: string;
  readonly kind: OrchestrationV2PendingBackgroundTask["kind"];
  readonly awaited: boolean;
  readonly description: string;
  /** When the provider recorded that the process ended. */
  readonly exitedAt: number | null;
  /** When the provider session that ran it ended. Its tasks end with it. */
  readonly sessionEndedAt: number | null;
  /** False when nothing can tell whether it still runs. */
  readonly verifiable: boolean;
  readonly startedAt: number | null;
  /** Why the wait ledger closed it, in place of the generic wording. */
  readonly note?: string | undefined;
}

/** Only forward the terminal marker, never arbitrary output from a command. */
export function commandExitNote(tail: string): string | undefined {
  return /\[(exited with code -?\d+|killed)\]\s*$/u.exec(tail)?.[1];
}

export type WaitVerdict = "live" | "exited" | "session-ended" | "unverifiable";

export function judgeWait(wait: WaitEvidence, now: number): WaitVerdict {
  if (wait.exitedAt !== null && now - wait.exitedAt >= WAIT_SETTLE_GRACE_MS) return "exited";
  // A child thread outlives its parent's session and reports through its own delivery.
  if (wait.kind === "subagent") return "live";
  if (wait.sessionEndedAt !== null && now - wait.sessionEndedAt >= WAIT_SETTLE_GRACE_MS) {
    return "session-ended";
  }
  if (
    !wait.verifiable &&
    wait.awaited &&
    wait.startedAt !== null &&
    now - wait.startedAt >= UNVERIFIABLE_WAIT_MS
  ) {
    return "unverifiable";
  }
  return "live";
}

export interface WaitPlan {
  /** Waits that can never report; they leave the pending list. */
  readonly close: ReadonlyArray<string>;
  /** A turn to start, once. The key is the same for the same facts, so a repeat is a no-op. */
  readonly wake: { readonly key: string; readonly text: string } | null;
}

export function planWaits(input: {
  readonly waits: ReadonlyArray<WaitEvidence>;
  readonly now: number;
  /** The agent ended its turn expecting to be woken: not failed, stopped or put away. */
  readonly expectsWake: boolean;
  /** A provider failure can strand a real command result, but never warrants a speculative retry. */
  readonly recoverFailedCommands?: boolean;
  /** When the thread's latest turn was requested. A turn since a wait ended already saw it. */
  readonly lastTurnAt: number | null;
}): WaitPlan {
  const judged = input.waits.map((wait) => ({ wait, verdict: judgeWait(wait, input.now) }));
  const dead = judged.filter(
    (entry) => entry.verdict === "exited" || entry.verdict === "session-ended",
  );
  const unverifiable = judged.filter((entry) => entry.verdict === "unverifiable");
  const hadTurnSince = (at: number | null) =>
    at !== null && input.lastTurnAt !== null && input.lastTurnAt > at;
  const stale = unverifiable.filter((entry) => hadTurnSince(entry.wait.startedAt));
  const gone = [...dead, ...stale].map((entry) => entry.wait.taskId);
  const checkIns = input.expectsWake
    ? unverifiable.filter((entry) => !hadTurnSince(entry.wait.startedAt))
    : [];
  const owed = [
    ...dead.filter(
      ({ wait, verdict }) =>
        wait.awaited &&
        (input.expectsWake || (input.recoverFailedCommands && wait.kind === "command")) &&
        !hadTurnSince(verdict === "exited" ? wait.exitedAt : wait.sessionEndedAt),
    ),
    ...checkIns,
  ];
  if (owed.length === 0) return { close: gone, wake: null };
  // The turn takes over an unverifiable wait; an agent that finds it running waits on it again.
  const close = [...gone, ...checkIns.map((entry) => entry.wait.taskId)];
  const lines = owed.map(({ wait, verdict }) => {
    const name = shortText(wait.description, 120);
    if (verdict === "exited") {
      return `- ${name}: ${wait.note ?? "it ended and its result never reached you"}.`;
    }
    if (verdict === "session-ended") {
      return `- ${name}: the provider session running it ended, so it will never report.`;
    }
    const minutes = Math.round((input.now - (wait.startedAt ?? input.now)) / 60_000);
    return `- ${name}: started ${minutes} minutes ago and T3 cannot tell whether it still runs.`;
  });
  return {
    close,
    wake: {
      key: owed
        .map(({ wait }) => wait.taskId)
        .sort()
        .join(","),
      text: [
        "T3 checked what this thread was waiting on.",
        ...lines,
        "Read the real state before assuming success or repeating anything with side effects, then carry on. If it is still running, wait for it again. If nothing is left to do, say so briefly.",
      ].join("\n"),
    },
  };
}

export interface LandingPlace {
  /** 0 while its checks run, else its place in line. */
  readonly position: number;
  readonly total: number;
}

/** One short line for a thread row, most useful reason first. */
export function waitReason(input: {
  readonly tasks: ReadonlyArray<
    Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited" | "needsUserAction"> & {
      readonly description?: string | undefined;
      readonly childTitle?: string | undefined;
    }
  >;
  readonly landing: LandingPlace | null;
  /** Name of a provider whose usage limit holds a queued turn. */
  readonly limitedProvider: string | null;
}): string | null {
  const needsUser = input.tasks.find((task) => task.needsUserAction === true);
  if (needsUser !== undefined) return `Needs you: ${shortText(needsUser.description ?? "", 20)}`;
  if (input.limitedProvider !== null) return `Held by ${input.limitedProvider} limit`;
  if (input.landing !== null) {
    return input.landing.position === 0
      ? "Landing checks running"
      : `Landing ${input.landing.position} of ${input.landing.total}`;
  }
  const agents = input.tasks.filter((task) => task.kind === "subagent");
  if (agents.length > 0) {
    const name = shortText(agents[0]!.childTitle ?? agents[0]!.description ?? "agent", 20);
    return agents.length === 1 ? `On agent ${name}` : `On ${agents.length} agents`;
  }
  const awaited =
    input.tasks.find((task) => task.awaited === true) ??
    input.tasks.find((task) => task.kind === "monitor") ??
    input.tasks[0];
  if (awaited === undefined) return null;
  const description = awaited.description ?? "Background work";
  // The row already says Waiting, and the thread's own name has to stay readable after this.
  const subject = RAW_COMMAND.test(description)
    ? commandName(description)
    : description.replace(WAITING_VERB, "");
  return shortText(subject.charAt(0).toUpperCase() + subject.slice(1), 28);
}

const WAITING_VERB = /^(?:wait|watch)(?:ing)?\s+(?:(?:for|until|on)\s+)?/iu;

/** Agents describe what they wait for; some harnesses only hand over the command line. */
const RAW_COMMAND =
  /&&|\|\||<<|^\s*(?:cd|python3?|node|bash|zsh|sh|sleep|git|ssh|until|while|for)\s|\n/u;

function commandName(command: string): string {
  // Only the first real step: past a leading `cd`, up to the next separator or heredoc.
  const words = command
    .replace(/^\s*cd\s+\S+\s*&&\s*/u, "")
    .split(/<<|;|&&|\||\n/u)[0]!
    .trim()
    .split(/\s+/u)
    .filter((word) => !/^[A-Z_][A-Z0-9_]*=/u.test(word));
  const [program = "a command", ...rest] = words;
  const target = rest.find((word) => /^[A-Za-z~/][\w./~-]*$/u.test(word));
  const base = (word: string) => word.split("/").findLast(Boolean) ?? word;
  if (target === undefined) return `Running ${base(program)}`;
  // For an interpreter the script says what is running; otherwise the program matters too.
  return /^(?:python3?|node|bash|zsh|sh)$/u.test(base(program))
    ? `Running ${base(target)}`
    : `Running ${base(program)} ${base(target)}`;
}

export function shortText(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
