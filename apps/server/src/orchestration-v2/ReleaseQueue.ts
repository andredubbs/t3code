/**
 * One waiting turn tries a freed account first; each accepted turn lets one more start, and a refusal
 * shuts the account to the rest until its facts change. There is no cap by count: on Dec 17 to 24
 * crowded accounts refused 2.7% of turns, near-empty ones 7%. What ran out was the allowance.
 */
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { type HostPressure, severeHostPressureKinds } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type FailedRoute,
  failureScope,
  quotaKey,
  sharesFailure,
} from "@t3tools/shared/fallbackRoutes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import {
  type FailureKind,
  failureKind,
  isRecoveryMessageId,
  OUTCOME_RETRY_DELAYS_MS,
} from "./ThreadOutcome.ts";

/** Restarted turns that may wait on one account's first answer at once, as after a server restart. */
const MAX_UNPROVEN = 4;
/** A turn that never answers holds the others this long, then counts for nothing. */
const PROBE_MAX_MS = 2 * 60_000;
/** Ended runs are kept a while, since a turn can end before its error is recorded. */
const MAX_KEPT_RUNS = 500;

/** Work only a provider that took the turn can produce. A limit notice arrives as plain text. */
const ACCEPTED_ITEMS = new Set([
  "reasoning",
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);
const ENDED = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** Recovered runs wait for the first answer by what stopped them; a restart has its own. */
export type ReleaseKind = FailureKind | "restart";

export interface SeatRefusal {
  readonly route: FailedRoute;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly selection: ModelSelection;
  readonly endedAtMs: number;
}

interface Seat {
  accepted: number;
  acceptedAtMs: number;
  /** When each model last ran here. */
  readonly ran: Map<string, number>;
  refusals: ReadonlyArray<SeatRefusal>;
  crashes: number;
  crashedAtMs: number;
}

interface Probe {
  readonly selection: ModelSelection;
  readonly kind: ReleaseKind;
  readonly atMs: number;
}

interface LiveRun {
  readonly selection: ModelSelection;
  readonly threadId: ThreadId;
  /** A failed step inside a turn is not a failed turn. */
  readonly rootNodeId: string | null;
  answered: boolean;
}

export type ReleaseAnswer =
  | { readonly open: true }
  /** `atMs` when only time stands in the way; otherwise an event will. */
  | { readonly open: false; readonly why: "first" | "crash"; readonly atMs?: number };

export interface ReleaseQueueShape {
  readonly providers: (
    providers: ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId">>,
  ) => void;
  /** Learns from every turn, the user's own included: any accepted turn proves its account. */
  readonly learn: (event: OrchestrationV2DomainEvent, nowMs: number) => Effect.Effect<void>;
  readonly ask: (input: {
    readonly selection: ModelSelection;
    readonly kind: ReleaseKind;
    /** True when this account's facts moved after `atMs`, so an answer from then proves nothing. */
    readonly movedSince: (atMs: number) => boolean;
    readonly nowMs: number;
  }) => ReleaseAnswer;
  readonly started: (
    threadId: ThreadId,
    selection: ModelSelection,
    kind: ReleaseKind,
    nowMs: number,
  ) => void;
  readonly notStarted: (threadId: ThreadId) => void;
  /** Set once something feeds `learn`. Until then nothing here can hold a turn back. */
  readonly listen: () => void;
  readonly listening: () => boolean;
  /** Accounts that picked, phone or goal turns are in line for, so a content stand-in lets them pass. */
  readonly setWaitingFirst: (instanceIds: ReadonlySet<string>) => void;
  readonly hasWaitingFirst: (instanceId: string) => boolean;
  /** True when any turn got through on this account and model after `atMs`. */
  readonly ranSince: (selection: ModelSelection, atMs: number) => boolean;
  /** True when an account's last word on this model was no. */
  readonly isRefused: (selection: ModelSelection) => boolean;
  /** Refusals no accepted turn has answered since. */
  readonly refusals: () => ReadonlyArray<SeatRefusal>;
  readonly host: (pressure: HostPressure, nowMs: number) => Effect.Effect<void>;
  /** Since when the machine has been choking, or null while it has room. */
  readonly strainedSinceMs: () => number | null;
  /** True when the machine was choking at that moment, so the failure says nothing about the turn. */
  readonly wasStrainedAt: (ms: number) => boolean;
  readonly changes: Stream.Stream<void>;
}

export function makeReleaseQueue(): ReleaseQueueShape {
  const seats = new Map<string, Seat>();
  const probes = new Map<ThreadId, Probe>();
  const live = new Map<RunId, LiveRun>();
  const drivers = new Map<string, Pick<ServerProvider, "driver" | "instanceId">>();
  let strain: { readonly fromMs: number; readonly toMs: number | null } | null = null;
  let listening = false;
  let waitingFirst: ReadonlySet<string> = new Set();
  const moves = Effect.runSync(PubSub.unbounded<void>());
  const announce = PubSub.publish(moves, undefined).pipe(Effect.asVoid);

  const harness = (instanceId: string) =>
    drivers.get(instanceId) ??
    ({ driver: instanceId, instanceId } as unknown as Pick<
      ServerProvider,
      "driver" | "instanceId"
    >);
  const keyOf = ({ instanceId, model }: ModelSelection) => quotaKey(harness(instanceId), model);
  const seatOf = (selection: ModelSelection) => {
    const key = keyOf(selection);
    const seat = seats.get(key) ?? {
      accepted: 0,
      acceptedAtMs: 0,
      ran: new Map(),
      refusals: [],
      crashes: 0,
      crashedAtMs: 0,
    };
    seats.set(key, seat);
    return seat;
  };
  const accept = (run: LiveRun, nowMs: number) => {
    if (run.answered) return false;
    run.answered = true;
    probes.delete(run.threadId);
    const { instanceId, model } = run.selection;
    const seat = seatOf(run.selection);
    seat.accepted += 1;
    seat.acceptedAtMs = nowMs;
    seat.ran.set(model, nowMs);
    seat.crashes = 0;
    seat.refusals = seat.refusals.filter(
      ({ route }) => !sharesFailure(route, harness(route.instanceId), harness(instanceId), model),
    );
    return true;
  };
  const refuse = (run: LiveRun, failure: OrchestrationV2ProviderFailure, nowMs: number) => {
    const retried = probes.delete(run.threadId);
    const seat = seatOf(run.selection);
    seat.accepted = 0;
    if (failureKind(failure) === "other") {
      // Several turns dropping together is one failure. Only a retry that drops too is another.
      seat.crashes = retried ? seat.crashes + 1 : Math.max(1, seat.crashes);
      seat.crashedAtMs = nowMs;
      return;
    }
    const { instanceId, model } = run.selection;
    seat.refusals = [
      ...seat.refusals.filter(({ route }) => route.model !== model),
      {
        route: { instanceId, model, scope: failureScope(failure) },
        failure,
        selection: run.selection,
        endedAtMs: nowMs,
      },
    ];
  };

  return {
    providers: (providers) => {
      for (const { driver, instanceId } of providers)
        drivers.set(instanceId, { driver, instanceId });
    },
    learn: (event, nowMs) =>
      Effect.suspend(() => {
        if (event.type === "run.created" || event.type === "run.updated") {
          const { id, threadId, status, modelSelection, userMessageId } = event.payload;
          const known = live.get(id);
          const run = known ?? {
            selection: modelSelection,
            threadId,
            rootNodeId: event.payload.rootNodeId,
            answered: false,
          };
          live.set(id, run);
          if (live.size > MAX_KEPT_RUNS) live.delete(live.keys().next().value!);
          if (ENDED.has(status)) {
            const waited = probes.delete(threadId);
            return (status === "completed" && accept(run, nowMs)) || waited
              ? announce
              : Effect.void;
          }
          if (known === undefined && !probes.has(threadId)) {
            const restarted = event.payload.restartContinuationOfRunId !== undefined;
            if (restarted || isRecoveryMessageId(userMessageId)) {
              probes.set(threadId, {
                selection: modelSelection,
                kind: restarted ? "restart" : "other",
                atMs: nowMs,
              });
            }
          }
          return Effect.void;
        }
        if (event.type !== "turn-item.updated" || event.payload.runId == null) return Effect.void;
        const item = event.payload;
        const probe = probes.get(item.threadId);
        const run =
          live.get(item.runId!) ??
          // A restart can start turns before this is listening, so their first event was missed.
          (probe && {
            selection: probe.selection,
            threadId: item.threadId,
            rootNodeId: null,
            answered: false,
          });
        if (run === undefined) return Effect.void;
        if (item.type === "error" && item.status === "failed") {
          if (run.rootNodeId !== null && item.nodeId !== run.rootNodeId) return Effect.void;
          refuse(run, item.failure, nowMs);
          return announce;
        }
        return ACCEPTED_ITEMS.has(item.type) && accept(run, nowMs) ? announce : Effect.void;
      }),
    ask: ({ selection, kind, movedSince, nowMs }) => {
      const key = keyOf(selection);
      const seat = seatOf(selection);
      if (kind === "other" && seat.crashes > 0 && !movedSince(seat.crashedAtMs)) {
        const delay =
          OUTCOME_RETRY_DELAYS_MS[Math.min(seat.crashes, OUTCOME_RETRY_DELAYS_MS.length) - 1]!;
        // A failure the machine itself caused is over once the machine has room again.
        const atMs =
          strain !== null && wasStrained(seat.crashedAtMs) ? 0 : seat.crashedAtMs + delay;
        if (nowMs < atMs) return { open: false, why: "crash", atMs };
      }
      const waiting = [...probes.values()].filter(
        (probe) => keyOf(probe.selection) === key && nowMs - probe.atMs < PROBE_MAX_MS,
      );
      const proven = seat.accepted > 0 && !movedSince(seat.acceptedAtMs);
      const open = proven
        ? waiting.length < Math.min(seat.accepted, MAX_UNPROVEN)
        : !waiting.some((probe) => probe.kind === kind);
      if (open) return { open };
      const oldest = Math.min(...waiting.map((probe) => probe.atMs));
      return { open: false, why: "first", atMs: oldest + PROBE_MAX_MS };
    },
    started: (threadId, selection, kind, nowMs) =>
      void probes.set(threadId, { selection, kind, atMs: nowMs }),
    notStarted: (threadId) => void probes.delete(threadId),
    listen: () => {
      listening = true;
    },
    listening: () => listening,
    setWaitingFirst: (instanceIds) => {
      waitingFirst = instanceIds;
    },
    hasWaitingFirst: (instanceId) => waitingFirst.has(instanceId),
    ranSince: (selection, atMs) => (seatOf(selection).ran.get(selection.model) ?? 0) > atMs,
    isRefused: (selection) =>
      seatOf(selection).refusals.some(({ route }) => route.model === selection.model),
    refusals: () => [...seats.values()].flatMap((seat) => seat.refusals),
    host: (pressure, nowMs) =>
      Effect.suspend(() => {
        const severe = severeHostPressureKinds(pressure);
        const strained = strain !== null && strain.toMs === null;
        if (severe.length > 0 === strained) return Effect.void;
        const since = severe.map((kind) => pressure.severeSince?.[kind] ?? nowMs);
        strain =
          severe.length > 0
            ? { fromMs: Math.min(...since), toMs: null }
            : { fromMs: strain!.fromMs, toMs: nowMs };
        return announce;
      }),
    strainedSinceMs: () => (strain !== null && strain.toMs === null ? strain.fromMs : null),
    wasStrainedAt: (ms) => wasStrained(ms),
    changes: Stream.fromPubSub(moves),
  };

  function wasStrained(ms: number) {
    return (
      strain !== null && ms >= strain.fromMs && ms <= (strain.toMs ?? Number.POSITIVE_INFINITY)
    );
  }
}

/** Shared by the workers that restart waiting turns and the outbox that resumes interrupted ones. */
export const ReleaseQueue = Context.Reference<ReleaseQueueShape>(
  "t3/orchestration-v2/ReleaseQueue",
  { defaultValue: makeReleaseQueue },
);
