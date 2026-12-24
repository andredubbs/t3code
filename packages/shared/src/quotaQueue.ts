import type { ModelSelection } from "@t3tools/contracts/modelSelection";

/**
 * One wait queue per quota seat. The first refusal closes a seat; a reported reset only schedules
 * a probe, and accepted turns set the pace. Each turn is recorded before an attempt and matched to
 * the thread's runs by its message id before any retry, so a lost acknowledgment cannot run twice.
 */

export type QuotaGateState = "open" | "closed" | "probing";

export interface QuotaGateEvent {
  readonly atMs: number;
  readonly event: "refused" | "accepted" | "probe" | "reset-hint";
  readonly detail?: string;
}

export interface QuotaSeatGate {
  readonly key: string;
  readonly state: QuotaGateState;
  /** Turns this seat may run at once while open. */
  readonly window: number;
  readonly closedAtMs?: number;
  /** The provider's reported reset. A reason to check, not proof of capacity. */
  readonly resetHintMs?: number;
  readonly nextCheckAtMs?: number;
  /** When the current drain began; work enqueued after it counts as fresh. */
  readonly reopenedAtMs?: number;
  readonly consecutiveRefusals: number;
  readonly lastAcceptedAtMs?: number;
  /** Which class the last slot went to, so backlog and fresh work alternate. */
  readonly lastPick?: "backlog" | "fresh";
  readonly history: ReadonlyArray<QuotaGateEvent>;
}

export type QuotaAttemptOutcome = "started" | "completed" | "refused" | "failed" | "cancelled";

export interface QuotaQueueAttempt {
  readonly n: number;
  readonly commandId: string;
  readonly messageId: string;
  readonly route: ModelSelection;
  readonly seatKey: string;
  readonly dispatchedAtMs: number;
  readonly runId?: string;
  readonly outcome?: QuotaAttemptOutcome;
}

export type QuotaIntentState = "waiting" | "dispatching" | "running" | "done" | "cancelled";

export interface QuotaQueueIntent {
  readonly id: string;
  readonly threadId: string;
  /** The failed run whose request still has to run. */
  readonly sourceRunId: string;
  /** The model and effort the thread chose. Routes never replace it. */
  readonly chosen: ModelSelection;
  readonly seatKey: string;
  readonly enqueuedAtMs: number;
  /** Tokens a cold switch would replay; null when no turn reported usage. */
  readonly contextTokens: number | null;
  readonly state: QuotaIntentState;
  readonly attempts: ReadonlyArray<QuotaQueueAttempt>;
  readonly doneReason?: string;
  /** Set once the thread is back on its chosen selection after a routed turn. */
  readonly restoredChosen?: boolean;
}

export interface QuotaQueueState {
  readonly version: 1;
  readonly gates: Readonly<Record<string, QuotaSeatGate>>;
  readonly intents: ReadonlyArray<QuotaQueueIntent>;
}

export const EMPTY_QUOTA_QUEUE: QuotaQueueState = { version: 1, gates: {}, intents: [] };

export const QUOTA_GATE_MAX_WINDOW = 6;
const MINUTE = 60_000;
/** Without a reset hint a closed seat is rechecked after 5, 10, 20, 40, then every 60 minutes. */
export function refusalBackoffMs(consecutiveRefusals: number): number {
  return Math.min(60, 5 * 2 ** Math.max(0, consecutiveRefusals - 1)) * MINUTE;
}
const HISTORY_LIMIT = 40;

function withHistory(gate: QuotaSeatGate, entry: QuotaGateEvent): ReadonlyArray<QuotaGateEvent> {
  return [...gate.history, entry].slice(-HISTORY_LIMIT);
}

export function newGate(key: string): QuotaSeatGate {
  return { key, state: "open", window: 1, consecutiveRefusals: 0, history: [] };
}

/** A refusal closes the seat once; later refusals from the same burst only extend nothing. */
export function gateRefused(
  gate: QuotaSeatGate,
  nowMs: number,
  resetHintMs: number | undefined,
  detail?: string,
  backoffScale = 1,
): QuotaSeatGate {
  // While closed nothing new is sent, so a refusal then came from a turn already in flight.
  const repeatOfSameClosure = gate.state === "closed";
  const consecutiveRefusals = repeatOfSameClosure
    ? gate.consecutiveRefusals
    : gate.consecutiveRefusals + 1;
  const hint = resetHintMs !== undefined && resetHintMs > nowMs ? resetHintMs : undefined;
  // A reset the seat reported earlier is still a reason to check then, even after a refusal.
  const knownReset =
    hint ??
    (gate.resetHintMs !== undefined && gate.resetHintMs > nowMs ? gate.resetHintMs : undefined);
  const backoffAt = nowMs + refusalBackoffMs(consecutiveRefusals) * backoffScale;
  const nextCheckAtMs =
    hint ?? (knownReset === undefined ? backoffAt : Math.min(backoffAt, knownReset));
  return {
    ...gate,
    state: "closed",
    window: Math.max(1, Math.floor(gate.window / 2)),
    closedAtMs: repeatOfSameClosure ? (gate.closedAtMs ?? nowMs) : nowMs,
    ...(hint === undefined ? {} : { resetHintMs: hint }),
    nextCheckAtMs: repeatOfSameClosure
      ? Math.max(gate.nextCheckAtMs ?? 0, nextCheckAtMs)
      : nextCheckAtMs,
    consecutiveRefusals,
    history: repeatOfSameClosure
      ? gate.history
      : withHistory(gate, {
          atMs: nowMs,
          event: "refused",
          ...(detail === undefined ? {} : { detail }),
        }),
  };
}

export function gateAccepted(gate: QuotaSeatGate, nowMs: number): QuotaSeatGate {
  const reopening = gate.state !== "open";
  return {
    ...gate,
    state: "open",
    window: reopening ? 1 : Math.min(QUOTA_GATE_MAX_WINDOW, gate.window + 1),
    consecutiveRefusals: 0,
    lastAcceptedAtMs: nowMs,
    ...(reopening ? { reopenedAtMs: nowMs } : {}),
    history: reopening ? withHistory(gate, { atMs: nowMs, event: "accepted" }) : gate.history,
  };
}

/** A closed seat whose check time came moves to probing: one turn tests it. */
export function gateTick(gate: QuotaSeatGate, nowMs: number): QuotaSeatGate {
  if (gate.state !== "closed" || gate.nextCheckAtMs === undefined || nowMs < gate.nextCheckAtMs) {
    return gate;
  }
  return {
    ...gate,
    state: "probing",
    history: withHistory(gate, { atMs: nowMs, event: "probe" }),
  };
}

export function gateCapacity(gate: QuotaSeatGate | undefined, inFlight: number): number {
  if (gate === undefined) return Math.max(0, 1 - inFlight);
  if (gate.state === "closed") return 0;
  if (gate.state === "probing") return Math.max(0, 1 - inFlight);
  return Math.max(0, gate.window - inFlight);
}

/** When a closed seat is expected back: its reported reset if it has one, else its next probe. */
export function gateRecoveryEstimateMs(gate: QuotaSeatGate | undefined, nowMs: number): number {
  if (gate === undefined || gate.state !== "closed") return nowMs;
  if (gate.resetHintMs !== undefined && gate.resetHintMs > nowMs) return gate.resetHintMs;
  return Math.max(nowMs, gate.nextCheckAtMs ?? nowMs + refusalBackoffMs(1));
}

/** The seat's own reset report: plans around it, and checks no later than it. */
export function gateWithResetHint(
  gate: QuotaSeatGate,
  hintMs: number,
  nowMs: number,
): QuotaSeatGate {
  if (gate.state !== "closed" || hintMs <= nowMs || gate.resetHintMs === hintMs) return gate;
  return {
    ...gate,
    resetHintMs: hintMs,
    nextCheckAtMs: Math.min(gate.nextCheckAtMs ?? hintMs, hintMs),
    history: withHistory(gate, {
      atMs: nowMs,
      event: "reset-hint",
      detail: `reset reported for ${hintMs}`,
    }),
  };
}

export interface WaitOrSwitchCosts {
  /** Waiting this long is always worth it to avoid a switch. */
  readonly baseWaitMs: number;
  /** Extra wait a thread is worth per replayed token: long threads wait longer. */
  readonly waitMsPerReplayToken: number;
  /** Replay size assumed when a thread never reported usage. */
  readonly unknownContextTokens: number;
}

/**
 * Calibrated on 2026-12-19: the 22 switched threads replayed 157k-658k tokens cold on their
 * first fallback turn (median ~240k) and their seats were back 70-130 minutes later. At these
 * rates a 240k thread waits up to ~50 minutes, a 650k one ~2.2 hours, a fresh 10k one 4 minutes.
 */
export const DEFAULT_WAIT_OR_SWITCH_COSTS: WaitOrSwitchCosts = {
  baseWaitMs: 2 * MINUTE,
  waitMsPerReplayToken: (12 * 1000) / 1000,
  unknownContextTokens: 100_000,
};

export function maxWorthwhileWaitMs(
  contextTokens: number | null,
  costs: WaitOrSwitchCosts = DEFAULT_WAIT_OR_SWITCH_COSTS,
): number {
  const tokens = contextTokens ?? costs.unknownContextTokens;
  return costs.baseWaitMs + tokens * costs.waitMsPerReplayToken;
}

export interface QuotaRouteCandidate {
  readonly selection: ModelSelection;
  readonly seatKey: string;
  /** Remaining quota on that seat, 0-100, when known. */
  readonly headroomPercent: number | null;
}

export type WaitOrSwitchDecision =
  | { readonly action: "wait"; readonly reason: string; readonly untilMs: number }
  | { readonly action: "switch"; readonly route: QuotaRouteCandidate; readonly reason: string };

/** Switching moves the thread's whole history onto another seat; waiting costs only time. */
export function decideWaitOrSwitch(input: {
  readonly intent: Pick<QuotaQueueIntent, "contextTokens">;
  readonly originRecoveryMs: number;
  readonly nowMs: number;
  /** Compatible seats with free capacity right now, best first. */
  readonly candidates: ReadonlyArray<QuotaRouteCandidate>;
  readonly costs?: WaitOrSwitchCosts;
}): WaitOrSwitchDecision {
  const waitMs = Math.max(0, input.originRecoveryMs - input.nowMs);
  const worth = maxWorthwhileWaitMs(input.intent.contextTokens, input.costs);
  const usable = input.candidates.filter(
    (candidate) => candidate.headroomPercent === null || candidate.headroomPercent >= 10,
  );
  if (usable.length === 0) {
    return {
      action: "wait",
      reason: "no compatible seat has capacity",
      untilMs: input.originRecoveryMs,
    };
  }
  if (waitMs <= worth) {
    return {
      action: "wait",
      reason: `origin back in ${Math.round(waitMs / MINUTE)}m, within the ${Math.round(worth / MINUTE)}m a ${
        input.intent.contextTokens ?? "unknown"
      }-token replay is worth`,
      untilMs: input.originRecoveryMs,
    };
  }
  return {
    action: "switch",
    route: usable[0]!,
    reason: `origin back in ${Math.round(waitMs / MINUTE)}m, beyond the ${Math.round(worth / MINUTE)}m wait this thread's replay is worth`,
  };
}

export interface ObservedRun {
  readonly id: string;
  readonly userMessageId: string | null;
  readonly status: string;
  readonly startedAt: boolean;
  /** usage_limit, or a capacity refusal before the turn started. */
  readonly capacityFailure: boolean;
  readonly ordinal: number;
  /** The run a restart cancelled that this one continues. */
  readonly continuationOf?: string | null;
  readonly endedAtMs?: number | null;
}

export interface ObservedThread {
  readonly exists: boolean;
  readonly archivedOrSettled: boolean;
  readonly selection: ModelSelection | null;
  readonly runs: ReadonlyArray<ObservedRun>;
  readonly sourceRunOrdinal: number | null;
}

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function sameSelection(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined) {
  if (!a || !b) return false;
  if (a.instanceId !== b.instanceId || a.model !== b.model) return false;
  const norm = (s: ModelSelection) =>
    JSON.stringify([...(s.options ?? [])].sort((x, y) => x.id.localeCompare(y.id)));
  return norm(a) === norm(b);
}
export { sameSelection as sameModelSelection };

export interface ReconcileResult {
  readonly intent: QuotaQueueIntent;
  /** Seat outcomes this reconciliation learned: refusals close a gate, starts open it. */
  readonly seatEvents: ReadonlyArray<{ seatKey: string; kind: "accepted" | "refused" }>;
}

/**
 * Brings an intent in line with what actually happened on the thread. Runs are matched by the
 * attempt's deterministic message id, so an attempt the seat accepted is found even when its
 * acknowledgment was lost.
 */
/** A restart cancels a run and T3 continues it in a new run; the work lives in the last one. */
function followContinuations(run: ObservedRun, runs: ReadonlyArray<ObservedRun>): ObservedRun {
  let current = run;
  const seen = new Set<string>([run.id]);
  for (;;) {
    const next = runs.find((candidate) => candidate.continuationOf === current.id);
    if (next === undefined || seen.has(next.id)) return current;
    seen.add(next.id);
    current = next;
  }
}

/** How long a restart-cancelled run may wait for T3 to continue it before the queue says so. */
export const RESTART_CONTINUATION_GRACE_MS = 3 * 60_000;

export function reconcileIntent(
  intent: QuotaQueueIntent,
  thread: ObservedThread,
  nowMs: number,
): ReconcileResult {
  if (intent.state === "done" || intent.state === "cancelled") return { intent, seatEvents: [] };
  if (!thread.exists || thread.archivedOrSettled) {
    return {
      intent: { ...intent, state: "cancelled", doneReason: "thread closed" },
      seatEvents: [],
    };
  }
  const seatEvents: Array<{ seatKey: string; kind: "accepted" | "refused" }> = [];
  let next = intent;
  const last = intent.attempts.at(-1);
  if (last !== undefined && last.outcome === undefined) {
    const sent = thread.runs.find((candidate) => candidate.userMessageId === last.messageId);
    const run = sent === undefined ? undefined : followContinuations(sent, thread.runs);
    if (run === undefined) {
      // Not accepted (yet). Dispatching again with the same command id cannot start a second run.
      next = { ...next, state: "dispatching" };
    } else if (ACTIVE.has(run.status)) {
      if (run.startedAt) seatEvents.push({ seatKey: last.seatKey, kind: "accepted" });
      next = {
        ...next,
        state: "running",
        attempts: replaceLast(next.attempts, {
          ...last,
          runId: run.id,
          ...(run.startedAt ? { outcome: "started" as const } : {}),
        }),
      };
      if (run.startedAt) return { intent: next, seatEvents };
    } else if (run.status === "completed") {
      seatEvents.push({ seatKey: last.seatKey, kind: "accepted" });
      next = {
        ...next,
        state: "done",
        doneReason: "completed",
        attempts: replaceLast(next.attempts, { ...last, runId: run.id, outcome: "completed" }),
      };
    } else if (run.status === "failed" && run.capacityFailure) {
      seatEvents.push({ seatKey: last.seatKey, kind: "refused" });
      next = {
        ...next,
        state: "waiting",
        sourceRunId: run.id,
        attempts: replaceLast(next.attempts, { ...last, runId: run.id, outcome: "refused" }),
      };
    } else if (run.status === "failed") {
      if (run.startedAt) seatEvents.push({ seatKey: last.seatKey, kind: "accepted" });
      next = {
        ...next,
        state: "done",
        doneReason: "failed for a reason other than quota",
        attempts: replaceLast(next.attempts, { ...last, runId: run.id, outcome: "failed" }),
      };
    } else if (
      run.status === "cancelled" &&
      (run.endedAtMs == null || nowMs - run.endedAtMs < RESTART_CONTINUATION_GRACE_MS)
    ) {
      // A restart cancels in-flight runs before T3 continues them; give that a moment.
      next = {
        ...next,
        state: "running",
        attempts: replaceLast(next.attempts, { ...last, runId: run.id }),
      };
    } else {
      // An interrupted run was stopped on purpose; that stop stands.
      next = {
        ...next,
        state: "cancelled",
        doneReason:
          run.status === "cancelled"
            ? "cancelled with no continuation after restart"
            : `run ${run.status}`,
        attempts: replaceLast(next.attempts, { ...last, runId: run.id, outcome: "cancelled" }),
      };
    }
  } else if (last?.outcome === "started") {
    const tracked = thread.runs.find((candidate) => candidate.id === last.runId);
    const run = tracked === undefined ? undefined : followContinuations(tracked, thread.runs);
    if (run !== undefined && !ACTIVE.has(run.status)) {
      const reopened: QuotaQueueAttempt = {
        n: last.n,
        commandId: last.commandId,
        messageId: last.messageId,
        route: last.route,
        seatKey: last.seatKey,
        dispatchedAtMs: last.dispatchedAtMs,
      };
      const settled = reconcileIntent(
        { ...next, attempts: replaceLast(next.attempts, reopened) },
        thread,
        nowMs,
      );
      // Its start already counted as an acceptance; only a later refusal is news.
      return {
        ...settled,
        seatEvents: settled.seatEvents.filter((seatEvent) => seatEvent.kind === "refused"),
      };
    }
  }
  if (next.state === "waiting" || next.state === "dispatching") {
    // Anything newer than the turn we owe that the queue did not send (a manual resend, another
    // recovery) already carries the work; sending ours too would run it twice.
    const ours = new Set(next.attempts.map((attempt) => attempt.messageId));
    const sourceOrdinal =
      thread.runs.find((run) => run.id === next.sourceRunId)?.ordinal ?? thread.sourceRunOrdinal;
    const superseding = thread.runs.find(
      (run) =>
        sourceOrdinal !== null &&
        run.ordinal > sourceOrdinal &&
        (run.userMessageId === null || !ours.has(run.userMessageId)) &&
        (ACTIVE.has(run.status) || run.status === "completed" || run.startedAt),
    );
    if (superseding !== undefined && next.state === "waiting") {
      return {
        intent: { ...next, state: "done", doneReason: `superseded by run ${superseding.id}` },
        seatEvents,
      };
    }
  }
  return { intent: next, seatEvents };
}

function replaceLast<T>(items: ReadonlyArray<T>, item: T): ReadonlyArray<T> {
  return [...items.slice(0, -1), item];
}

export interface PlannedDispatch {
  readonly intentId: string;
  readonly route: ModelSelection;
  readonly seatKey: string;
  readonly kind: "origin" | "switch";
  readonly reason: string;
}

export interface AllocationInput {
  readonly state: QuotaQueueState;
  readonly nowMs: number;
  /** Compatible routes for an intent other than its origin seat. */
  readonly candidatesFor: (intent: QuotaQueueIntent) => ReadonlyArray<QuotaRouteCandidate>;
  readonly costs?: WaitOrSwitchCosts;
}

export interface AllocationResult {
  readonly dispatches: ReadonlyArray<PlannedDispatch>;
  readonly gates: Readonly<Record<string, QuotaSeatGate>>;
  /** Earliest time something could change without new events. */
  readonly wakeAtMs: number;
  readonly waits: ReadonlyArray<{ intentId: string; reason: string; untilMs: number }>;
}

function inFlightBySeat(intents: ReadonlyArray<QuotaQueueIntent>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const intent of intents) {
    if (intent.state !== "running" && intent.state !== "dispatching") continue;
    const last = intent.attempts.at(-1);
    if (last === undefined) continue;
    counts.set(last.seatKey, (counts.get(last.seatKey) ?? 0) + 1);
  }
  return counts;
}

/**
 * Hands each seat's free slots to waiting work. Per seat, backlog (enqueued before the drain)
 * and fresh work alternate so new turns get a slot without pushing older ones back. Work whose
 * seat is closed moves to a compatible seat only when waiting would cost more than its replay.
 */
export function allocateQuotaQueue(input: AllocationInput): AllocationResult {
  const gates: Record<string, QuotaSeatGate> = {};
  for (const [key, gate] of Object.entries(input.state.gates))
    gates[key] = gateTick(gate, input.nowMs);
  const inFlight = inFlightBySeat(input.state.intents);
  const free = (seatKey: string) => gateCapacity(gates[seatKey], inFlight.get(seatKey) ?? 0);
  const take = (seatKey: string) => inFlight.set(seatKey, (inFlight.get(seatKey) ?? 0) + 1);

  const waiting = input.state.intents
    .filter((intent) => intent.state === "waiting")
    .sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs || a.id.localeCompare(b.id));
  const bySeat = new Map<string, QuotaQueueIntent[]>();
  for (const intent of waiting) {
    const list = bySeat.get(intent.seatKey) ?? [];
    list.push(intent);
    bySeat.set(intent.seatKey, list);
  }

  const dispatches: PlannedDispatch[] = [];
  const waits: Array<{ intentId: string; reason: string; untilMs: number }> = [];
  const assigned = new Set<string>();

  // 1. Origin seats with room, alternating backlog and fresh.
  for (const [seatKey, list] of bySeat) {
    const gate = gates[seatKey];
    const drainStart = gate?.reopenedAtMs ?? Number.POSITIVE_INFINITY;
    const backlog = list.filter((intent) => intent.enqueuedAtMs < drainStart);
    const fresh = list.filter((intent) => intent.enqueuedAtMs >= drainStart);
    let lastPick = gate?.lastPick;
    while (free(seatKey) > 0 && (backlog.length > 0 || fresh.length > 0)) {
      const pickFresh = fresh.length > 0 && (backlog.length === 0 || lastPick === "backlog");
      const intent = (pickFresh ? fresh : backlog).shift()!;
      lastPick = pickFresh ? "fresh" : "backlog";
      take(seatKey);
      assigned.add(intent.id);
      dispatches.push({
        intentId: intent.id,
        route: intent.chosen,
        seatKey,
        kind: "origin",
        reason: gate?.state === "probing" ? "probe after the seat's check time" : "seat has room",
      });
      if (gate?.state === "probing") break;
    }
    if (gate !== undefined && lastPick !== undefined && lastPick !== gate.lastPick) {
      gates[seatKey] = { ...gate, lastPick };
    }
  }

  // 2. The rest: wait for the origin, or move when waiting costs more than the replay.
  for (const intent of waiting) {
    if (assigned.has(intent.id)) continue;
    const originRecoveryMs = gateRecoveryEstimateMs(gates[intent.seatKey], input.nowMs);
    const candidates = input
      .candidatesFor(intent)
      // A probing seat takes one trial turn; nothing else would ever test a seat no thread calls home.
      .filter((candidate) => candidate.seatKey !== intent.seatKey && free(candidate.seatKey) > 0);
    const decision = decideWaitOrSwitch({
      intent,
      originRecoveryMs,
      nowMs: input.nowMs,
      candidates,
      ...(input.costs === undefined ? {} : { costs: input.costs }),
    });
    if (decision.action === "switch") {
      take(decision.route.seatKey);
      assigned.add(intent.id);
      dispatches.push({
        intentId: intent.id,
        route: decision.route.selection,
        seatKey: decision.route.seatKey,
        kind: "switch",
        reason: decision.reason,
      });
    } else {
      waits.push({ intentId: intent.id, reason: decision.reason, untilMs: decision.untilMs });
    }
  }

  // The remaining wait only shrinks, so a wait decision changes only on a seat event.
  const wakeAtMs = Math.min(
    Number.POSITIVE_INFINITY,
    ...Object.values(gates)
      .filter((gate) => gate.state === "closed" && gate.nextCheckAtMs !== undefined)
      .map((gate) => gate.nextCheckAtMs!),
  );
  return { dispatches, gates, wakeAtMs, waits };
}

export function attemptIdentity(intent: QuotaQueueIntent, n: number) {
  const base = `quota-queue:${intent.threadId}:${intent.sourceRunId}:${n}`;
  return { commandId: base, messageId: base };
}

/** The seat a selection draws on. Antigravity meters Gemini and third-party models separately. */
export function quotaSeatKey(
  selection: { readonly instanceId: string; readonly model: string },
  bucketId?: string,
) {
  if (bucketId !== undefined && bucketId.length > 0) return bucketId;
  const family = /^(gemini)-/.test(selection.model)
    ? "gemini"
    : /^(claude|gpt)-/.test(selection.model)
      ? "3p"
      : selection.model;
  return `${selection.instanceId}:${family}`;
}

/** Same model and options on another seat: the only route that keeps the chosen budget. */
export function isCompatibleRoute(chosen: ModelSelection, route: ModelSelection): boolean {
  if (route.model !== chosen.model) return false;
  return sameSelection({ ...route, instanceId: chosen.instanceId }, chosen);
}
