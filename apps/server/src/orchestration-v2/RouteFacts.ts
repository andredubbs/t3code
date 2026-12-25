/**
 * When the facts a refusal depended on last changed, per account. A turn a provider refused is not
 * told when to try again: its refusal stands until its account's facts move on, so a new key, a
 * sign-in, a refill or a new server version reaches the turns already waiting.
 */
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type BridgePoolBucketStatus,
  isBridgeBucketUnavailable,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const RouteFact = Schema.Struct({
  /** Hashed: an account's launch settings can hold a key. */
  setup: Schema.Number,
  /** Which of the pool's buckets were open, or null before the pool was first read. */
  pool: Schema.NullOr(Schema.String),
  /** Since when `setup` has held. */
  changedAtMs: Schema.Number,
  /** When one of its buckets last went from shut to open. */
  openedAtMs: Schema.optionalKey(Schema.Number),
  /** The setups before this one, newest first, to tell a repair from a check that failed once. */
  earlier: Schema.optionalKey(
    Schema.Array(Schema.Struct({ setup: Schema.Number, sinceMs: Schema.Number })),
  ),
});
const EARLIER_KEPT = 8;
export const RouteFactsFile = Schema.Struct({
  serverVersion: Schema.String,
  serverChangedAtMs: Schema.Number,
  routes: Schema.Record(Schema.String, RouteFact),
});
export type RouteFactsFile = typeof RouteFactsFile.Type;

export interface RouteReading {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly configs: Readonly<Record<string, ProviderInstanceConfig | undefined>>;
  /** Undefined when the pool did not answer, which says nothing about its accounts. */
  readonly buckets?: ReadonlyArray<BridgePoolBucketStatus> | undefined;
}

const setupOf = (provider: ServerProvider, config: ProviderInstanceConfig | undefined) =>
  Hash.string(
    JSON.stringify([
      provider.enabled && provider.installed && provider.status !== "disabled",
      provider.version,
      provider.auth.status,
      provider.auth.label ?? null,
      provider.models.map((model) => model.slug).sort(),
      config ?? null,
    ]),
  );

const poolOf = (
  instanceId: string,
  buckets: ReadonlyArray<BridgePoolBucketStatus>,
  nowMs: number,
) =>
  buckets
    .filter((bucket) => (bucket.providerInstanceId ?? bucket.seat) === instanceId)
    .map((bucket) => `${bucket.id}:${isBridgeBucketUnavailable(bucket, nowMs) ? "shut" : "open"}`)
    .sort()
    .join(" ");

const openBuckets = (pool: string | null) =>
  new Set((pool ?? "").split(" ").filter((bucket) => bucket.endsWith(":open")));

export interface RouteFactsShape {
  readonly load: (saved: RouteFactsFile | null, serverVersion: string, nowMs: number) => void;
  /** Takes in a reading. True when any account's facts moved. */
  readonly observe: (reading: RouteReading, nowMs: number) => boolean;
  /** A fix landed for one kind of failure, so refusals of that kind are worth one more try. */
  readonly incidentClosed: (key: string, atMs: number) => void;
  /** True when what a refusal at `atMs` depended on is different now. A blip and back is not. */
  readonly movedSince: (instanceId: string, atMs: number, incident?: string) => boolean;
  readonly serverChangedAtMs: () => number;
  readonly file: () => RouteFactsFile;
  readonly announce: Effect.Effect<void>;
  /** One item each time the facts moved, for the workers that act on them. */
  readonly changes: Stream.Stream<void>;
}

export function makeRouteFacts(): RouteFactsShape {
  let current: RouteFactsFile = { serverVersion: "", serverChangedAtMs: 0, routes: {} };
  const closed = new Map<string, number>();
  const moves = Effect.runSync(PubSub.unbounded<void>());
  return {
    load: (saved, serverVersion, nowMs) => {
      current =
        saved?.serverVersion === serverVersion
          ? saved
          : { serverVersion, serverChangedAtMs: nowMs, routes: saved?.routes ?? {} };
    },
    observe: ({ providers, configs, buckets }, nowMs) => {
      let moved = false;
      const routes: Record<string, typeof RouteFact.Type> = { ...current.routes };
      for (const provider of providers) {
        const known = routes[provider.instanceId];
        const setup = setupOf(provider, configs[provider.instanceId]);
        const read =
          buckets === undefined ? undefined : poolOf(provider.instanceId, buckets, nowMs);
        // A pool that forgets an account it knew is restarting, which says nothing about the account.
        const pool =
          read === undefined || (read === "" && known?.pool) ? (known?.pool ?? null) : read;
        if (known?.setup === setup && known.pool === pool) continue;
        // Learning the pool's state for the first time is not a change in it.
        const were = openBuckets(known?.pool ?? pool);
        const opened = [...openBuckets(pool)].some((bucket) => !were.has(bucket));
        const same = known?.setup === setup;
        routes[provider.instanceId] = {
          setup,
          pool,
          changedAtMs: same ? known.changedAtMs : nowMs,
          openedAtMs: opened ? nowMs : (known?.openedAtMs ?? 0),
          earlier:
            same || known === undefined
              ? (known?.earlier ?? [])
              : [
                  { setup: known.setup, sinceMs: known.changedAtMs },
                  ...(known.earlier ?? []),
                ].slice(0, EARLIER_KEPT),
        };
        moved = true;
      }
      if (moved) current = { ...current, routes };
      return moved;
    },
    incidentClosed: (key, atMs) => void closed.set(key, atMs),
    movedSince: (instanceId, atMs, incident) => {
      if (current.serverChangedAtMs > atMs) return true;
      if (incident !== undefined && (closed.get(incident) ?? 0) > atMs) return true;
      const route = current.routes[instanceId];
      if (route === undefined) return false;
      if ((route.openedAtMs ?? 0) > atMs) return true;
      if (route.changedAtMs <= atMs) return false;
      const then = route.earlier?.find(({ sinceMs }) => sinceMs <= atMs);
      return then?.setup !== route.setup;
    },
    serverChangedAtMs: () => current.serverChangedAtMs,
    file: () => current,
    announce: PubSub.publish(moves, undefined).pipe(Effect.asVoid),
    changes: Stream.fromPubSub(moves),
  };
}

/** Shared by the workers that park a turn and the one that returns it to its own model. */
export const RouteFacts = Context.Reference<RouteFactsShape>("t3/orchestration-v2/RouteFacts", {
  defaultValue: makeRouteFacts,
});
