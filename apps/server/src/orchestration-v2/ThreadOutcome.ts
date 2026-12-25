import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { type FailedRoute, failureScope } from "@t3tools/shared/fallbackRoutes";
import * as DateTime from "effect/DateTime";

import { isRetryablePoolRefusal } from "./PoolDenialFailure.ts";
import type { SeatRefusal } from "./ReleaseQueue.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Faster recovery (account fallback, stall nudge) gets this long before this one steps in. */
export const OUTCOME_GRACE_MS = 2 * MINUTE;
/** Restart continuations start four at a time, so a cut-off run waits longer. */
export const OUTCOME_CUT_OFF_GRACE_MS = 10 * MINUTE;
/** Stops older than this when the worker first ran are listed, never restarted. */
export const OUTCOME_BACKLOG_MS = HOUR;
export const OUTCOME_BACKLOG_LISTED_MS = 7 * 24 * HOUR;
export const OUTCOME_RETRY_DELAYS_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
/** Automatic tries on one request before they slow to one a day. */
export const OUTCOME_MAX_RETRIES = 6;
/** Refusals before any model ran cost nothing, so each route in a long chain gets its try. */
export const OUTCOME_MAX_REFUSALS = 10;
export const OUTCOME_SLOW_RETRY_MS = 24 * HOUR;
/** A turn an agent filed away while it waited is still tried this long, and then is not wanted. */
export const OUTCOME_FILED_STALE_MS = 24 * HOUR;
/** A request still failing this long after it first did stays failed. */
export const OUTCOME_STOP_AFTER_MS = 7 * 24 * HOUR;
/** Retries that reached a model and still failed, before they slow to one a day. */
export const OUTCOME_PAID_LIMIT_HOPS = 4;
export const OUTCOME_PAID_RETRIES = 3;
/** Tries that cost usage, slow ones included, before the request stays failed. */
export const OUTCOME_PAID_MAX = 6;

export const isStallInterrupt = (message: string | undefined) =>
  message?.startsWith("Interrupted idle run") === true;

export const outcomeCommandPrefix = (runId: RunId) => `thread-outcome:${runId}:`;
export const outcomeMessageId = (runId: RunId) => `thread-outcome:${runId}`;

/** Runs started by recovery, not by a person or an agent asking for something. */
export const isRecoveryMessageId = (messageId: string) =>
  /^(thread-outcome:|limit-fallback:|limit-resume|message:restart-continuation|stall-|provider-reconnect:)/.test(
    messageId,
  );

export interface OutcomeRun {
  readonly id: RunId;
  readonly status: "failed" | "interrupted" | "cancelled";
  readonly endedAtMs: number;
  readonly selection: ModelSelection | null;
  readonly recovery: boolean;
  readonly reachedModel: boolean;
  readonly failure: OrchestrationV2ProviderFailure | null;
  /** `meant`: a person or an agent asked it to stop. */
  readonly stop: "meant" | "watchdog" | null;
}

export interface OutcomeThread {
  readonly id: ThreadId;
  readonly selection: ModelSelection;
  /** A person settled it after it stopped. */
  readonly dismissed: boolean;
  /** Out of the list now, whoever filed it: a person, an agent or the app. */
  readonly filedAway: boolean;
  readonly snoozedUntilMs: number | null;
  readonly waitingOnInput: boolean;
  readonly armedResumeAtMs: number | null;
  /** A delegated child whose parent already has the result. */
  readonly parentTold: boolean;
  /** Where its work went, when it moved, was carried on or was started again somewhere else. */
  readonly superseded: string | null;
  /** The unfinished runs since the last completed one, newest first. */
  readonly runs: ReadonlyArray<OutcomeRun>;
}

export type ThreadOutcomePlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "wait";
      readonly untilMs: number;
      readonly line: string | null;
      /** The shared record this wait is sitting out, when a refusal caused it. */
      readonly incident?: string;
    }
  | { readonly kind: "continue"; readonly selection: ModelSelection }
  /** `pin` names what is needed, so one pinned thread stands for every thread needing it. */
  | { readonly kind: "ask"; readonly line: string; readonly pin: string };

/** Leads every ask, and nothing else: the only line that may go in front of a title. */
export const ASK_PREFIX = "Needs you: ";

export type FailureKind = "limit" | "seat" | "key" | "signin" | "other";

/** The shared record of each kind of refusal. Closing one is a reason to look at its turns again. */
export const REFUSAL_INCIDENTS: Readonly<Record<Exclude<FailureKind, "other">, string>> = {
  limit: "t3-provider-routing-no-eligible-capacity",
  seat: "t3-pool-refused-turn",
  key: "t3-provider-authentication",
  signin: "t3-provider-authentication",
};

/** Keys belong to the machine's setup. No sign-in fixes one, so the account is passed over. */
const API_KEY = /api[ _-]?key/i;

const SIGN_IN =
  /\b(sign[- ]?in|signed out|log ?in|logged in|\/login|unauthenticated|unauthori[sz]ed|authentication credentials|oauth)\b/i;

export function failureKind(failure: OrchestrationV2ProviderFailure | null): FailureKind {
  if (failure === null) return "other";
  if (failure.class === "usage_limit") return "limit";
  if (
    isRetryablePoolRefusal(failure) ||
    failure.code === "model_unavailable" ||
    failure.code === "exact_target_not_configured"
  ) {
    return "seat";
  }
  if (API_KEY.test(failure.message)) return "key";
  // "Sign-in is in progress" clears by itself.
  if (SIGN_IN.test(failure.message) && !/in progress/i.test(failure.message)) return "signin";
  return "other";
}

const NONE: ThreadOutcomePlan = { kind: "none" };

function refusalLine(kind: FailureKind, account: string): string {
  if (kind === "limit") return `Waiting for ${account} to refill`;
  if (kind === "key") return `Waiting for a working key on ${account}`;
  return `Waiting for ${account} to open`;
}

const resetAtMs = (run: Pick<OutcomeRun, "failure">): number => {
  const value = run.failure?.resetAt;
  return value == null ? Number.NaN : Date.parse(value);
};

const format = (ms: number, options: Intl.DateTimeFormatOptions) =>
  DateTime.formatLocal(DateTime.makeUnsafe(ms), { locale: "en-US", ...options });

export function formatWhen(ms: number, nowMs: number): string {
  const day = { month: "short", day: "numeric" } as const;
  const time = format(ms, { hour: "numeric", minute: "2-digit" });
  return format(ms, day) === format(nowMs, day) ? time : `${format(ms, day)} ${time}`;
}

export function planThreadOutcome(input: {
  readonly thread: OutcomeThread;
  readonly nowMs: number;
  /** When this server first ran the worker. */
  readonly sinceMs: number;
  /** The best account outside `excluded` that can take work now, or null. */
  readonly pickAccount: (
    excluded: ReadonlySet<string>,
    /** What each excluded run ruled out: its allowance, its key, the model's provider or its route. */
    failures: ReadonlyArray<FailedRoute>,
  ) => ModelSelection | null;
  readonly accountName: (instanceId: string) => string;
  /** True when what a refusal on this account at `atMs` depended on is different now. */
  readonly routeMovedSince: (instanceId: string, atMs: number, incident: string) => boolean;
  readonly serverChangedAtMs: number;
  /** A live reading shows the window that refused this run has already reopened. */
  readonly reopenedEarly: (selection: ModelSelection, resetAtMs: number) => boolean;
  /** True when `selection` would meet the same failure. */
  readonly sharesFailure: (failed: FailedRoute, selection: ModelSelection) => boolean;
  /** What accounts last told other threads. One refusal is enough for everyone waiting on it. */
  readonly seatRefusals: ReadonlyArray<SeatRefusal>;
  /** True when any thread's turn got through on this account and model after `atMs`. */
  readonly ranSince: (selection: ModelSelection, atMs: number) => boolean;
  /** True when the machine was choking at that moment, which is no fault of the turn or its route. */
  readonly wasStrainedAt: (ms: number) => boolean;
}): ThreadOutcomePlan {
  const { thread, nowMs, sinceMs } = input;
  const latest = thread.runs[0];
  if (
    latest === undefined ||
    latest.stop === "meant" ||
    thread.dismissed ||
    thread.waitingOnInput ||
    thread.parentTold ||
    thread.superseded !== null ||
    (thread.snoozedUntilMs !== null && thread.snoozedUntilMs > nowMs)
  ) {
    return NONE;
  }
  if (thread.armedResumeAtMs !== null && thread.armedResumeAtMs > nowMs) {
    return {
      kind: "wait",
      untilMs: thread.armedResumeAtMs,
      line: `Retrying ${formatWhen(thread.armedResumeAtMs, nowMs)}`,
    };
  }
  const grace = latest.status === "failed" ? OUTCOME_GRACE_MS : OUTCOME_CUT_OFF_GRACE_MS;
  if (nowMs - latest.endedAtMs < grace) {
    return { kind: "wait", untilMs: latest.endedAtMs + grace, line: null };
  }

  const firstRequest = thread.runs.findIndex((run) => !run.recovery);
  const retries = firstRequest < 0 ? thread.runs : thread.runs.slice(0, firstRequest);
  const kind = latest.status === "failed" ? failureKind(latest.failure) : "other";
  const futureResets = thread.runs.map(resetAtMs).filter((reset) => reset > nowMs);
  const reset = futureResets.length === 0 ? null : Math.min(...futureResets);

  // Restarting old stops would spend limits on work that may be long dead. Nothing this worker
  // started can be older than itself, so earlier recoveries count as old too.
  const backlog = latest.endedAtMs < sinceMs - OUTCOME_BACKLOG_MS;
  // Old work already filed away (moved, duplicate, finished elsewhere) is not brought back.
  if (backlog && thread.filedAway) return NONE;
  if (backlog && reset === null) return NONE;

  // A refused key or sign-in also leaves its error as a message, but no model ever answered.
  const paid = retries.filter(
    (run) => run.reachedModel && ["limit", "other"].includes(failureKind(run.failure)),
  ).length;
  // Out of tries, the thread keeps its plain failed status. Nothing here is the user's to fix.
  if (paid >= OUTCOME_PAID_MAX || nowMs - thread.runs.at(-1)!.endedAtMs >= OUTCOME_STOP_AFTER_MS) {
    return NONE;
  }
  const seatBound = kind !== "other";
  // A new server version decides afresh, so tries the old one spent do not slow it down.
  const tries = retries.filter((run) => run.endedAtMs > input.serverChangedAtMs).length;
  const slow =
    tries >= (seatBound && !latest.reachedModel ? OUTCOME_MAX_REFUSALS : OUTCOME_MAX_RETRIES) ||
    paid >= (kind === "limit" ? OUTCOME_PAID_LIMIT_HOPS : OUTCOME_PAID_RETRIES);
  // Nothing says when a crash or a dropped stream is worth another try, so only those back off.
  const delay = slow
    ? OUTCOME_SLOW_RETRY_MS
    : seatBound ||
        retries.length === 0 ||
        input.serverChangedAtMs > latest.endedAtMs ||
        input.wasStrainedAt(latest.endedAtMs)
      ? 0
      : OUTCOME_RETRY_DELAYS_MS[Math.min(retries.length, OUTCOME_RETRY_DELAYS_MS.length - 1)]!;
  const due = latest.endedAtMs + delay;
  if (nowMs < due) {
    return { kind: "wait", untilMs: due, line: `Retrying ${formatWhen(due, nowMs)}` };
  }

  // A refusal stands until what it depended on changes, never for a set time.
  const stands = (
    run: Pick<OutcomeRun, "failure" | "endedAtMs">,
    refusal: Exclude<FailureKind, "other">,
    at: ModelSelection,
  ) => {
    if (input.ranSince(at, run.endedAtMs)) return false;
    const resetMs = resetAtMs(run);
    if (resetMs > nowMs) return !input.reopenedEarly(at, resetMs);
    if (resetMs > run.endedAtMs) return false;
    return (
      !input.routeMovedSince(at.instanceId, run.endedAtMs, REFUSAL_INCIDENTS[refusal]) &&
      // Facts can change where nobody can see them, so even a silent account is asked once a day.
      nowMs - run.endedAtMs < OUTCOME_SLOW_RETRY_MS
    );
  };
  const excluded = new Set<string>();
  const failures: Array<FailedRoute> = [];
  const exclude = (run: OutcomeRun, { instanceId, model }: ModelSelection) => {
    excluded.add(instanceId);
    failures.push({ instanceId, model, scope: failureScope(run.failure) });
  };
  for (const run of thread.runs) {
    const refusal = failureKind(run.failure);
    if (run.selection === null || run.status !== "failed" || refusal === "other") continue;
    if (stands(run, refusal, run.selection)) exclude(run, run.selection);
  }
  const told = input.seatRefusals.filter((refusal) => {
    const why = failureKind(refusal.failure);
    return why !== "other" && stands(refusal, why, refusal.selection);
  });
  /** Another thread was just refused there. A limit can be one model's, so only the same model counts. */
  const shutAt = (selection: ModelSelection) =>
    told.find(
      ({ route }) =>
        (route.model === selection.model || route.scope === "credential") &&
        input.sharesFailure(route, selection),
    );
  const changedByUser =
    latest.selection !== null &&
    (latest.selection.instanceId !== thread.selection.instanceId ||
      latest.selection.model !== thread.selection.model);
  // The thread's own route comes first whenever no standing refusal covers it.
  const wanted =
    seatBound || changedByUser
      ? !failures.some((failed) => input.sharesFailure(failed, thread.selection))
      : retries.length === 0 || input.wasStrainedAt(latest.endedAtMs);
  if (!wanted && !seatBound && latest.selection !== null) {
    exclude(latest, latest.selection);
  }
  let shutUntil = Number.POSITIVE_INFINITY;
  let selection = wanted ? thread.selection : input.pickAccount(excluded, failures);
  // Each pass rules out one more refused route, so this ends once none of them is left.
  for (const _ of told) {
    const shut = selection === null ? undefined : shutAt(selection);
    if (shut === undefined) break;
    excluded.add(shut.route.instanceId);
    failures.push(shut.route);
    const until = resetAtMs(shut);
    if (until > nowMs) shutUntil = Math.min(shutUntil, until);
    selection = input.pickAccount(excluded, failures);
  }
  if (selection !== null && shutAt(selection) === undefined) return { kind: "continue", selection };

  if (kind === "signin" && latest.selection !== null) {
    const instanceId = latest.selection.instanceId;
    return {
      kind: "ask",
      line: `${ASK_PREFIX}sign in to ${input.accountName(instanceId)}`,
      pin: `signin:${instanceId}`,
    };
  }
  const reopens = Math.min(reset ?? Number.POSITIVE_INFINITY, shutUntil);
  if (Number.isFinite(reopens)) {
    return {
      kind: "wait",
      untilMs: reopens,
      line: `Retrying ${formatWhen(reopens, nowMs)} when limits reset`,
      incident: REFUSAL_INCIDENTS.limit,
    };
  }
  return {
    kind: "wait",
    untilMs: latest.endedAtMs + OUTCOME_SLOW_RETRY_MS,
    line: refusalLine(kind, input.accountName(thread.selection.instanceId)),
    ...(kind === "other" ? {} : { incident: REFUSAL_INCIDENTS[kind] }),
  };
}
