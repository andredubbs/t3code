import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { coalesced, favoritesUnchanged, refreshAutoFavorites } from "./AutoFavorites.ts";
import { insertRun, NOW, type TestRun } from "./directTurns.testFixtures.ts";

const model = (slug: string): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
});

const provider = (
  instanceId: string,
  driver: string,
  slugs: ReadonlyArray<string>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
  slashCommands: [],
  skills: [],
  models: slugs.map(model),
  ...overrides,
});

const providers = {
  current: [] as ReadonlyArray<ServerProvider>,
};
const layerRegistry = Layer.succeed(ProviderRegistry, {
  getProviders: Effect.sync(() => providers.current),
  streamChanges: Stream.empty,
} as unknown as (typeof ProviderRegistry)["Service"]);

/** `count` finished turns a person typed to `model` through `instance`. */
const turns = (id: string, instance: string, model: string, count: number, daysAgo: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) =>
      insertRun({
        id: `${id}-${index}`,
        instance,
        model,
        served: model,
        daysAgo,
      } satisfies TestRun),
  );

const layer = (favorites: ReadonlyArray<{ provider: string; model: string }>, enabled = true) =>
  Layer.mergeAll(
    ServerSettings.ServerSettingsService.layerTest({
      favorites: favorites.map((favorite) => ({
        provider: ProviderInstanceId.make(favorite.provider),
        model: favorite.model,
      })),
      autoFavorites: { enabled },
    }),
    layerRegistry,
  ).pipe(Layer.provideMerge(Sqlite.layerMemory));

const stored = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  return (yield* settings.getSettings).favorites?.map((favorite) => favorite.model);
});

const stock = [
  provider("codex", "codex", ["gpt-6.3-astra", "gpt-6.2-sol"]),
  provider("claude", "claudeAgent", ["claude-opus-5-5", "claude-haiku-5-5"]),
  provider("muse", "muse", ["muse-ember-1.1"]),
];

it.effect("replaces a hand-kept list with the models used most, most used first", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* turns("astra", "codex", "gpt-6.3-astra", 12, 1);
    yield* turns("opus", "claude", "claude-opus-5-5", 5, 1);
    yield* turns("sol", "codex", "gpt-6.2-sol", 3, 1);
    // Background lanes ran a model nobody opened.
    yield* Effect.forEach(
      Array.from({ length: 40 }, (_, index) => index),
      (index) =>
        insertRun({
          id: `haiku-${index}`,
          instance: "claude",
          model: "claude-haiku-5-5",
          served: "claude-haiku-5-5",
          daysAgo: 1,
          message: { createdBy: "agent", creationSource: "mcp" },
        }),
    );
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra", "claude-opus-5-5", "gpt-6.2-sol"]);
  }).pipe(Effect.provide(layer([{ provider: "claude", model: "claude-haiku-5-5" }]))),
);

it.effect("lets a model used heavily rise to the top and fall back as the use stops", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* turns("opus", "claude", "claude-opus-5-5", 20, 6);
    yield* turns("opus-new", "claude", "claude-opus-5-5", 5, 1);
    yield* turns("ember", "muse", "muse-ember-1.1", 40, 0.5);
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["muse-ember-1.1", "claude-opus-5-5"]);

    // Two weeks on, with the promo over and no more turns to it, the older favorite leads.
    yield* TestClock.setTime(NOW + 14 * 86_400_000);
    yield* turns("opus-later", "claude", "claude-opus-5-5", 10, -13);
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["claude-opus-5-5", "muse-ember-1.1"]);

    // A month on it is no longer a part of recent use at all.
    yield* TestClock.setTime(NOW + 40 * 86_400_000);
    yield* turns("opus-latest", "claude", "claude-opus-5-5", 10, -39);
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["claude-opus-5-5"]);
  }).pipe(Effect.provide(layer([]))),
);

it.effect("drops a model the moment it is no longer on offer, and brings it back with it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* turns("astra", "codex", "gpt-6.3-astra", 12, 1);
    yield* turns("ember", "muse", "muse-ember-1.1", 8, 1);
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra", "muse-ember-1.1"]);

    // The promo ends and the provider stops offering the model: it leaves the list, the rest stay.
    providers.current = [stock[0]!, stock[1]!, provider("muse", "muse", [], { status: "ready" })];
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra"]);

    // The whole instance going down has the same effect.
    providers.current = [
      stock[0]!,
      stock[1]!,
      provider("muse", "muse", ["muse-ember-1.1"], { enabled: false }),
    ];
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra"]);

    // Offered again, it returns to the place its use earns.
    providers.current = stock;
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra", "muse-ember-1.1"]);
  }).pipe(Effect.provide(layer([]))),
);

it.effect("leaves the favorites alone when it is off or there is nothing to rank", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* turns("astra", "codex", "gpt-6.3-astra", 12, 1);
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["claude-haiku-5-5"]);
  }).pipe(Effect.provide(layer([{ provider: "claude", model: "claude-haiku-5-5" }], false))),
);

it.effect("keeps the list it has while no turns have been recorded", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["claude-haiku-5-5"]);
  }).pipe(Effect.provide(layer([{ provider: "claude", model: "claude-haiku-5-5" }]))),
);

it.effect("leaves a hidden model out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    providers.current = stock;
    yield* turns("astra", "codex", "gpt-6.3-astra", 12, 1);
    yield* turns("sol", "codex", "gpt-6.2-sol", 12, 1);
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      setModelsHidden: [
        { provider: ProviderInstanceId.make("codex"), model: "gpt-6.2-sol", hidden: true },
      ],
    });
    yield* refreshAutoFavorites();
    assert.deepStrictEqual(yield* stored, ["gpt-6.3-astra"]);
  }).pipe(Effect.provide(layer([]))),
);

it.effect("refreshes within the delay even when events never stop arriving", () =>
  Effect.gen(function* () {
    const runs = yield* Ref.make(0);
    // An event every second for ever: a debounce of five seconds would never fire.
    yield* coalesced(
      Stream.tick(Duration.seconds(1)),
      Duration.seconds(5),
      Ref.update(runs, (count) => count + 1),
    ).pipe(Effect.forkScoped);
    yield* TestClock.adjust(Duration.seconds(6));
    assert.strictEqual(yield* Ref.get(runs), 1);
    // The next event after that starts the next wait, not before.
    yield* TestClock.adjust(Duration.seconds(12));
    assert.isAtLeast(yield* Ref.get(runs), 2);
    assert.isAtMost(yield* Ref.get(runs), 3);
  }).pipe(Effect.scoped),
);

it("compares the favorites it read with the latest by content, not by reference", () => {
  const read = [{ provider: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" }];
  assert.isTrue(favoritesUnchanged(read, [{ ...read[0]! }]));
  assert.isTrue(favoritesUnchanged(null, null));
  assert.isFalse(favoritesUnchanged(null, []));
  assert.isFalse(favoritesUnchanged(read, [{ ...read[0]!, model: "gpt-6.2-sol" }]));
  assert.isFalse(favoritesUnchanged(read, []));
});
