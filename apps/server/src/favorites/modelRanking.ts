/**
 * Ranks models by how many turns they handled, with recent turns counting for more, and picks the
 * ones worth listing as favorites. Pure: the turn history and the models on offer come in as
 * arguments, so the same inputs always give the same lineup.
 */

const DAY_MS = 86_400_000;

/** Effort and speed suffixes some providers append to the model they report. */
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max|ultra)$/;
/** A promo or channel marker, not a different model. */
const CHANNEL_SUFFIX = /-(?:free|latest)$/;
/** A -MMDD stamp, such as the `-1214` on a dated preview build. */
const MONTH_DAY_SUFFIX = /-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const DATE_SUFFIX = /-20\d{6}$/;

/**
 * The one name every route to a model shares: `anthropic/claude-opus-5-5`,
 * `claude-opus-5-5-high` and `claude-opus-5-5` all count toward `claude-opus-5-5`, and
 * `meta/muse-ember-1.1:free` toward `muse-ember-1.1`. Explicit `aliases` win over the rules.
 */
export function canonicalModelId(
  raw: string,
  aliases: ReadonlyMap<string, string> = new Map(),
): string {
  const trimmed = raw.trim();
  const aliased = aliases.get(trimmed) ?? aliases.get(trimmed.toLowerCase());
  let model = (aliased ?? trimmed).toLowerCase();
  model = model.slice(model.lastIndexOf("/") + 1);
  model = model.replace(/\[[^\]]*\]$/, "");
  const colon = model.indexOf(":");
  if (colon > 0) model = model.slice(0, colon);
  // Stripping one suffix can expose another, such as `-free` after a date.
  for (let pass = 0; pass < 4; pass++) {
    const stripped = model
      .replace(EFFORT_SUFFIX, "")
      .replace(CHANNEL_SUFFIX, "")
      .replace(MONTH_DAY_SUFFIX, "")
      .replace(DATE_SUFFIX, "");
    if (stripped === model || stripped.length === 0) break;
    model = stripped;
  }
  return aliases.get(model) ?? model;
}

/** One turn a model handled to completion. */
export interface TurnObservation {
  readonly atMs: number;
  /** The model that answered, as the provider reported it. */
  readonly servedModel: string;
  /** What was picked to run the turn, when known; credits that route, not just the model. */
  readonly route: ModelRoute | null;
}

/** A model as one provider instance lists it. */
export interface ModelRoute {
  readonly instanceId: string;
  readonly slug: string;
}

export interface RankingOptions {
  readonly nowMs: number;
  /** Days until a turn counts half as much. */
  readonly halfLifeDays: number;
  /** The most models to keep. */
  readonly limit: number;
  readonly aliases?: ReadonlyMap<string, string>;
  /** Lowest share of all recent turns a model needs to be listed. */
  readonly minShare?: number;
  /** Fewest turns in the window a model needs to be listed, however they are weighted. */
  readonly minTurns?: number;
  /** The current lineup; a model on it keeps its place against a near-equal challenger. */
  readonly previous?: ReadonlyArray<ModelRoute>;
  /**
   * The driver behind each instance. A model is listed through a route that ran it, or through
   * another instance of a driver that ran it (a second account), never through a harness it was
   * not used with: the same model in another agent is not the one that was picked.
   */
  readonly driverByInstance?: ReadonlyMap<string, string>;
  /** How much better a challenger must score to push out a listed model. */
  readonly stickiness?: number;
}

export interface RankedModel {
  readonly model: string;
  readonly score: number;
  readonly share: number;
  readonly turns: number;
  readonly lastUsedMs: number;
  /** The route to list, or null when no available provider offers the model. */
  readonly route: ModelRoute | null;
}

export interface FavoriteRanking {
  /** The lineup to store, best first. */
  readonly favorites: ReadonlyArray<ModelRoute>;
  /** Every model seen, best first, including those that were left out and why. */
  readonly ranking: ReadonlyArray<RankedModel>;
}

const DEFAULT_MIN_SHARE = 0.01;
const DEFAULT_MIN_TURNS = 3;
const DEFAULT_STICKINESS = 1.15;

const routeKey = (route: ModelRoute) => `${route.instanceId}\u0000${route.slug}`;

/** The history worth reading: eight half-lives leave under half a percent of a turn's weight. */
export function historyWindowDays(halfLifeDays: number): number {
  return Math.min(120, Math.max(30, Math.ceil(halfLifeDays * 8)));
}

export function rankFavoriteModels(
  observations: ReadonlyArray<TurnObservation>,
  availableRoutes: ReadonlyArray<ModelRoute>,
  options: RankingOptions,
): FavoriteRanking {
  const aliases = options.aliases ?? new Map<string, string>();
  const minShare = options.minShare ?? DEFAULT_MIN_SHARE;
  const minTurns = options.minTurns ?? DEFAULT_MIN_TURNS;
  const stickiness = options.stickiness ?? DEFAULT_STICKINESS;
  const windowStartMs = options.nowMs - historyWindowDays(options.halfLifeDays) * DAY_MS;

  const routesByModel = new Map<string, ModelRoute[]>();
  for (const route of availableRoutes) {
    const model = canonicalModelId(route.slug, aliases);
    const routes = routesByModel.get(model);
    if (routes) routes.push(route);
    else routesByModel.set(model, [route]);
  }

  const driverByInstance = options.driverByInstance ?? new Map<string, string>();
  const models = new Map<
    string,
    {
      score: number;
      turns: number;
      lastUsedMs: number;
      routeScores: Map<string, number>;
      drivers: Set<string>;
    }
  >();
  for (const observation of observations) {
    if (observation.atMs < windowStartMs) continue;
    const model = canonicalModelId(observation.servedModel, aliases);
    if (model.length === 0) continue;
    // A turn stamped after now (clock skew) counts as just happened.
    const ageDays = Math.max(0, options.nowMs - observation.atMs) / DAY_MS;
    const weight = 0.5 ** (ageDays / options.halfLifeDays);
    let entry = models.get(model);
    if (!entry) {
      entry = { score: 0, turns: 0, lastUsedMs: 0, routeScores: new Map(), drivers: new Set() };
      models.set(model, entry);
    }
    entry.score += weight;
    entry.turns += 1;
    entry.lastUsedMs = Math.max(entry.lastUsedMs, observation.atMs);
    if (observation.route) {
      const driver = driverByInstance.get(observation.route.instanceId);
      if (driver !== undefined) entry.drivers.add(driver);
      // Credit the route only when it ran the model it was picked for.
      if (canonicalModelId(observation.route.slug, aliases) === model) {
        const key = routeKey(observation.route);
        entry.routeScores.set(key, (entry.routeScores.get(key) ?? 0) + weight);
      }
    }
  }

  const previousKeys = new Set((options.previous ?? []).map(routeKey));
  const totalScore = [...models.values()].reduce((sum, entry) => sum + entry.score, 0);
  const ranking: RankedModel[] = [...models.entries()]
    .map(([model, entry]) => {
      // With no record of how the turns ran, any route that offers the model will do.
      const knowsRoutes = entry.routeScores.size > 0 || entry.drivers.size > 0;
      const candidates = (routesByModel.get(model) ?? []).filter(
        (candidate) =>
          !knowsRoutes ||
          entry.routeScores.has(routeKey(candidate)) ||
          entry.drivers.has(driverByInstance.get(candidate.instanceId) ?? ""),
      );
      // Most-used route first, with the listed route holding on against a near-equal one; with no
      // history, the provider's own name for the model, then the order the providers were given in.
      const routeWeight = (candidate: ModelRoute) =>
        (entry.routeScores.get(routeKey(candidate)) ?? 0) *
        (previousKeys.has(routeKey(candidate)) ? stickiness : 1);
      const route =
        candidates
          .map((candidate, index) => ({ candidate, index }))
          .toSorted(
            (a, b) =>
              routeWeight(b.candidate) - routeWeight(a.candidate) ||
              Number(b.candidate.slug.toLowerCase() === model) -
                Number(a.candidate.slug.toLowerCase() === model) ||
              a.index - b.index,
          )[0]?.candidate ?? null;
      return {
        model,
        score: entry.score,
        share: totalScore === 0 ? 0 : entry.score / totalScore,
        turns: entry.turns,
        lastUsedMs: entry.lastUsedMs,
        route,
      } satisfies RankedModel;
    })
    .toSorted(
      (a, b) => b.score - a.score || b.lastUsedMs - a.lastUsedMs || a.model.localeCompare(b.model),
    );

  const eligible = ranking.filter(
    (entry) => entry.route !== null && entry.share >= minShare && entry.turns >= minTurns,
  );
  // A listed model needs a clear lead to lose its place; the lineup is still shown by score.
  const chosen = eligible
    .toSorted((a, b) => {
      const weigh = (entry: RankedModel) =>
        entry.score * (entry.route && previousKeys.has(routeKey(entry.route)) ? stickiness : 1);
      return weigh(b) - weigh(a);
    })
    .slice(0, options.limit)
    .toSorted((a, b) => ranking.indexOf(a) - ranking.indexOf(b));

  return {
    favorites: chosen.flatMap((entry) => (entry.route ? [entry.route] : [])),
    ranking,
  };
}
