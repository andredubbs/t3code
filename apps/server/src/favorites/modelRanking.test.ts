import { describe, expect, it } from "@effect/vitest";

import {
  canonicalModelId,
  rankFavoriteModels,
  type ModelRoute,
  type TurnObservation,
} from "./modelRanking.ts";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 16, 0, 0);

const route = (instanceId: string, slug: string): ModelRoute => ({ instanceId, slug });

/** `perDay` turns on each of the `days` days ending `endedDaysAgo` days ago. */
const usage = (
  model: string,
  perDay: number,
  days: number,
  endedDaysAgo = 0,
  via: ModelRoute | null = null,
): TurnObservation[] =>
  Array.from({ length: days }, (_, day) =>
    Array.from({ length: perDay }, (_, turn) => ({
      atMs: NOW - (endedDaysAgo + day) * DAY_MS - turn * 60_000,
      servedModel: model,
      route: via,
    })),
  ).flat();

const options = { nowMs: NOW, halfLifeDays: 3.5, limit: 5 } as const;
const models = (observations: TurnObservation[], routes: ModelRoute[], extra = {}) =>
  rankFavoriteModels(observations, routes, { ...options, ...extra }).favorites.map(
    (favorite) => favorite.slug,
  );

describe("canonicalModelId", () => {
  it.each([
    ["claude-opus-5-5", "claude-opus-5-5"],
    ["anthropic/claude-opus-5-5", "claude-opus-5-5"],
    ["claude-opus-5-5-high", "claude-opus-5-5"],
    ["claude-opus-5-5[1m]", "claude-opus-5-5"],
    ["gemini-4-neon-xhigh", "gemini-4-neon"],
    ["google-ai-ultra/gemini-4-neon", "gemini-4-neon"],
    ["openai-codex/gpt-6.3-astra", "gpt-6.3-astra"],
    ["opencode-go/deepseek-v4.1-flash", "deepseek-v4.1-flash"],
    ["openrouter/deepseek/deepseek-v4.1-flash-1214", "deepseek-v4.1-flash"],
    ["openrouter/meta/muse-ember-1.1:free", "muse-ember-1.1"],
    ["opencode/deepseek-v4.1-flash-free", "deepseek-v4.1-flash"],
    ["claude-sonnet-5-5-20261110", "claude-sonnet-5-5"],
    ["  GPT-6.2-SOL ", "gpt-6.2-sol"],
  ])("maps %s to %s", (raw, expected) => {
    expect(canonicalModelId(raw)).toBe(expected);
  });

  it("keeps different models different", () => {
    expect(canonicalModelId("gpt-6.2-sol")).not.toBe(canonicalModelId("gpt-6.2-sol-pro"));
    expect(canonicalModelId("claude-opus-4-8")).not.toBe(canonicalModelId("claude-opus-5-5"));
    expect(canonicalModelId("deepseek-v4.1-flash-fast")).not.toBe(
      canonicalModelId("deepseek-v4.1-flash"),
    );
  });

  it("applies explicit aliases to the name as reported and to what is left after the rules", () => {
    const aliases = new Map([["gemini-4-neon-preview", "gemini-4-neon"]]);
    expect(canonicalModelId("gemini-4-neon-preview", aliases)).toBe("gemini-4-neon");
    expect(canonicalModelId("google/gemini-4-neon-preview-high", aliases)).toBe("gemini-4-neon");
  });
});

describe("rankFavoriteModels", () => {
  const routes = [
    route("codex", "gpt-6.3-astra"),
    route("claude", "claude-opus-5-5"),
    route("agy", "gemini-4-neon"),
    route("muse", "muse-ember-1.1"),
  ];

  it("lists the models used most, most used first", () => {
    const observations = [
      ...usage("claude-opus-5-5", 5, 6),
      ...usage("gpt-6.3-astra", 20, 6),
      ...usage("gemini-4-neon", 10, 6),
    ];
    expect(models(observations, routes)).toEqual([
      "gpt-6.3-astra",
      "gemini-4-neon",
      "claude-opus-5-5",
    ]);
  });

  it("counts one model once however its name is spelled", () => {
    // Three spellings of one model outrank a model with more turns under a single spelling.
    const observations = [
      ...usage("gemini-4-neon-high", 6, 4),
      ...usage("google/gemini-4-neon", 6, 4),
      ...usage("gemini-4-neon-xhigh", 6, 4),
      ...usage("gpt-6.3-astra", 14, 4),
    ];
    const ranked = rankFavoriteModels(observations, routes, options);
    expect(ranked.favorites.map((favorite) => favorite.slug)).toEqual([
      "gemini-4-neon",
      "gpt-6.3-astra",
    ]);
    expect(ranked.ranking.find((entry) => entry.model === "gemini-4-neon")?.turns).toBe(72);
  });

  it("lets a new model that is used heavily overtake months of history within days", () => {
    const history = [...usage("gpt-6.3-astra", 25, 90), ...usage("claude-opus-5-5", 8, 90)];
    const justStarted = (days: number) => [...history, ...usage("muse-ember-1.1", 80, days)];
    // One day in, the ramp has not displaced the established favorite.
    expect(models(justStarted(1), routes)[0]).toBe("gpt-6.3-astra");
    // Within a week it is on top, ahead of 90 days of steady use.
    expect(models(justStarted(6), routes)[0]).toBe("muse-ember-1.1");
    expect(models(justStarted(6), routes)).toContain("gpt-6.3-astra");
  });

  it("lets a model fall back down once it stops being used, and out as the weeks pass", () => {
    const steady = usage("claude-opus-5-5", 6, 40);
    const promo = (endedDaysAgo: number) => [
      ...steady,
      ...usage("muse-ember-1.1", 60, 5, endedDaysAgo),
    ];
    expect(models(promo(0), routes)[0]).toBe("muse-ember-1.1");
    // A burst ten times the usual rate is still ahead a week on, then falls behind...
    expect(models(promo(7), routes)[0]).toBe("muse-ember-1.1");
    expect(models(promo(14), routes).indexOf("muse-ember-1.1")).toBeGreaterThan(0);
    // ...and is gone once it is a negligible part of recent use.
    expect(models(promo(30), routes)).toEqual(["claude-opus-5-5"]);
  });

  it("does not demote a model because its promo ended while it is still used", () => {
    // The price is not an input: a model's rank follows its turns alone.
    const observations = [...usage("muse-ember-1.1", 30, 10), ...usage("claude-opus-5-5", 10, 10)];
    expect(models(observations, routes)).toEqual(["muse-ember-1.1", "claude-opus-5-5"]);
  });

  it("drops a model right away when no provider offers it, and the next one takes its place", () => {
    const observations = [
      ...usage("gpt-6.3-astra", 30, 5),
      ...usage("muse-ember-1.1", 20, 5),
      ...usage("claude-opus-5-5", 10, 5),
    ];
    expect(models(observations, routes)).toEqual([
      "gpt-6.3-astra",
      "muse-ember-1.1",
      "claude-opus-5-5",
    ]);
    const withoutMuse = routes.filter((candidate) => candidate.instanceId !== "muse");
    expect(models(observations, withoutMuse)).toEqual(["gpt-6.3-astra", "claude-opus-5-5"]);
    expect(models(observations, [])).toEqual([]);
  });

  it("lists the route that handled the most turns, among those still on offer", () => {
    const all = [route("agy-a", "gemini-4-neon"), route("agy-b", "gemini-4-neon")];
    const observations = [
      ...usage("gemini-4-neon-high", 9, 4, 0, route("agy-a", "gemini-4-neon")),
      ...usage("gemini-4-neon-high", 3, 4, 0, route("agy-b", "gemini-4-neon")),
    ];
    const pick = (available: ModelRoute[]) =>
      rankFavoriteModels(observations, available, options).favorites;
    expect(pick(all)).toEqual([route("agy-a", "gemini-4-neon")]);
    // The busiest account is gone, so the same model is listed through the other.
    expect(pick(all.slice(1))).toEqual([route("agy-b", "gemini-4-neon")]);
  });

  it("lists a model through another instance of the driver it ran on when its own is gone", () => {
    const observations = usage("muse-ember-1.1", 10, 5, 0, route("muse-api", "muse-ember-1.1"));
    const driverByInstance = new Map([
      ["muse-api", "muse"],
      ["muse", "muse"],
      ["opencode", "opencode"],
      ["cline", "acpRegistry"],
    ]);
    const pick = (offered: ModelRoute[]) =>
      rankFavoriteModels(observations, offered, { ...options, driverByInstance }).favorites;
    // The disabled instance is not offered; the same driver's other instance takes over.
    expect(pick([route("muse", "muse-ember-1.1")])).toEqual([route("muse", "muse-ember-1.1")]);
    // The model is also on offer through harnesses it was never used with: not the same pick.
    expect(
      pick([
        route("opencode", "opencode-go/muse-ember-1.1"),
        route("cline", "meta/muse-ember-1.1"),
      ]),
    ).toEqual([]);
  });

  it("lists a model whose history has no route through any route that offers it", () => {
    const offered = [route("opencode", "opencode-go/muse-ember-1.1")];
    expect(rankFavoriteModels(usage("muse-ember-1.1", 10, 5), offered, options).favorites).toEqual(
      offered,
    );
  });

  it("does not credit a route for turns another model answered", () => {
    const rerouted = usage("claude-opus-4-8", 10, 4, 0, route("claude", "claude-opus-5-5"));
    const ranked = rankFavoriteModels(
      rerouted,
      [route("claude", "claude-opus-5-5"), route("claude", "claude-opus-4-8")],
      options,
    );
    expect(ranked.favorites).toEqual([route("claude", "claude-opus-4-8")]);
  });

  it("leaves out a model with too few turns or too small a share", () => {
    const observations = [
      ...usage("gpt-6.3-astra", 200, 5),
      ...usage("claude-opus-5-5", 2, 1), // two turns: not enough to call a habit
      ...usage("gemini-4-neon", 1, 5), // five turns, but under 1% of recent use
    ];
    expect(models(observations, routes)).toEqual(["gpt-6.3-astra"]);
  });

  it("caps the list at the limit", () => {
    const many = Array.from({ length: 8 }, (_, index) => route("p", `model-${index}`));
    const observations = many.flatMap((candidate, index) => usage(candidate.slug, 40 - index, 3));
    expect(models(observations, many, { limit: 3 })).toEqual(["model-0", "model-1", "model-2"]);
  });

  it("keeps a listed model against a challenger that is only slightly ahead", () => {
    const pair = [route("p", "model-a"), route("p", "model-b"), route("p", "model-c")];
    const observations = [
      ...usage("model-a", 30, 3),
      ...usage("model-b", 20, 3), // listed
      ...usage("model-c", 21, 3), // a hair ahead of the listed model
    ];
    const previous = [route("p", "model-a"), route("p", "model-b")];
    expect(models(observations, pair, { limit: 2, previous })).toEqual(["model-a", "model-b"]);
    // A clear lead takes the place.
    const decisive = [
      ...usage("model-a", 30, 3),
      ...usage("model-b", 20, 3),
      ...usage("model-c", 30, 3),
    ];
    expect(models(decisive, pair, { limit: 2, previous })).toEqual(["model-a", "model-c"]);
  });

  it("ignores turns older than the window and treats future stamps as now", () => {
    const observations = [
      ...usage("claude-opus-5-5", 50, 3, 200),
      { atMs: NOW + DAY_MS, servedModel: "gpt-6.3-astra", route: null },
      ...usage("gpt-6.3-astra", 5, 1),
    ];
    const ranked = rankFavoriteModels(observations, routes, options);
    expect(ranked.favorites.map((favorite) => favorite.slug)).toEqual(["gpt-6.3-astra"]);
    expect(ranked.ranking.map((entry) => entry.model)).toEqual(["gpt-6.3-astra"]);
  });

  it("returns the same lineup for the same inputs", () => {
    const observations = [...usage("gpt-6.3-astra", 12, 6), ...usage("claude-opus-5-5", 12, 6)];
    const first = rankFavoriteModels(observations, routes, options);
    expect(rankFavoriteModels([...observations].reverse(), routes, options)).toEqual(first);
  });
});
