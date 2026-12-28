import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ModelFavorite } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveModelAliases } from "../usage/usageAggregation.ts";
import { readDirectTurns } from "./directTurns.ts";
import { availableModelRoutes } from "./modelAvailability.ts";
import { historyWindowDays, rankFavoriteModels, type FavoriteRanking } from "./modelRanking.ts";

const DAY_MS = 86_400_000;
/** How often the lineup is re-read when nothing else prompted it, so decay alone moves it. */
const REFRESH_INTERVAL = Duration.minutes(5);
/** Wait this long after the first change, so a provider still starting up has settled. */
const SETTLE_DELAY = Duration.seconds(20);

type ModelFavoriteEntry = typeof ModelFavorite.Type;

const sameLineup = (
  a: ReadonlyArray<ModelFavoriteEntry>,
  b: ReadonlyArray<ModelFavoriteEntry>,
): boolean =>
  a.length === b.length &&
  a.every(
    (entry, index) => entry.provider === b[index]?.provider && entry.model === b[index]?.model,
  );

/** The settings service hands out a fresh copy on every read, so the lists are compared by content. */
export const favoritesUnchanged = (
  before: ReadonlyArray<ModelFavoriteEntry> | null,
  after: ReadonlyArray<ModelFavoriteEntry> | null,
): boolean => (before === null || after === null ? before === after : sameLineup(before, after));

/**
 * Reads the usage history and the models on offer and, when the lineup changed, stores it as the
 * favorites. Leaves the favorites alone when auto favorites is off, when no provider has reported
 * yet, or when there is no usage to rank.
 */
export const refreshAutoFavorites = Effect.fn("AutoFavorites.refresh")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry;
  const current = yield* settings.getSettings;
  const auto = current.autoFavorites;
  if (!auto.enabled) return null;
  const providers = yield* registry.getProviders;
  if (providers.length === 0) return null;
  const nowMs = yield* Clock.currentTimeMillis;
  const turns = yield* readDirectTurns(nowMs - historyWindowDays(auto.halfLifeDays) * DAY_MS);
  if (turns.length === 0) return null;

  const previous = current.favorites ?? [];
  const ranking = rankFavoriteModels(turns, availableModelRoutes(providers, current), {
    nowMs,
    halfLifeDays: auto.halfLifeDays,
    limit: auto.limit,
    aliases: resolveModelAliases(current.usageModelAliases),
    previous: previous.map((favorite) => ({ instanceId: favorite.provider, slug: favorite.model })),
    driverByInstance: new Map(providers.map((provider) => [provider.instanceId, provider.driver])),
  });
  const favorites = ranking.favorites.map((route) => ({
    provider: ProviderInstanceId.make(route.instanceId),
    model: route.slug,
  }));
  if (current.favorites !== null && sameLineup(previous, favorites)) return ranking;
  // Turned off, or edited by hand, since this read: that change wins.
  const written = yield* settings.updateSettings(
    { favorites },
    (latest) =>
      latest.autoFavorites.enabled && favoritesUnchanged(current.favorites, latest.favorites),
  );
  if (sameLineup(written.favorites ?? [], favorites)) {
    yield* Effect.logInfo("auto favorites updated", {
      favorites: favorites.map((favorite) => `${favorite.provider}:${favorite.model}`),
    });
  }
  return ranking satisfies FavoriteRanking;
});

/**
 * Runs `refresh` once, at most `delay` after the first of a burst of triggers, however long the
 * burst lasts: a debounce would never fire while the providers keep reporting.
 */
export const coalesced = Effect.fn("AutoFavorites.coalesced")(function* <E, R>(
  triggers: Stream.Stream<unknown>,
  delay: Duration.Duration,
  refresh: Effect.Effect<unknown, E, R>,
) {
  const pending = yield* Queue.sliding<void>(1);
  yield* Stream.runForEach(triggers, () => Queue.offer(pending, undefined)).pipe(Effect.forkScoped);
  return yield* Effect.forever(
    Queue.take(pending).pipe(
      Effect.andThen(Effect.sleep(delay)),
      // What arrived while waiting is read by the refresh that follows.
      Effect.andThen(Queue.clear(pending)),
      Effect.andThen(refresh),
    ),
  );
});

/**
 * Keeps `favorites` current: once shortly after start, again whenever the providers or the
 * settings that decide availability change, and every few minutes so older turns fade.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const registry = yield* ProviderRegistry;
    const settingsChanges = yield* settings.subscribeChanges;
    const triggers = Stream.mergeAll(
      [
        Stream.make(undefined),
        Stream.tick(REFRESH_INTERVAL),
        registry.streamChanges.pipe(Stream.map(() => undefined)),
        settingsChanges.pipe(
          // The lineup itself is not an input: writing it must not wake the next read.
          Stream.map((changed) =>
            JSON.stringify([
              changed.autoFavorites,
              changed.providerInstances,
              changed.providerModelPreferences,
              changed.usageModelAliases,
            ]),
          ),
          Stream.changes,
          Stream.map(() => undefined),
        ),
      ],
      { concurrency: "unbounded" },
    );
    yield* forkParked(
      coalesced(
        triggers,
        SETTLE_DELAY,
        refreshAutoFavorites().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("auto favorites not refreshed", { cause }),
          ),
        ),
      ),
    );
  }),
);
