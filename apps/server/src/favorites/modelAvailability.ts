import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { ModelRoute } from "./modelRanking.ts";

/**
 * Whether the model picker would offer this instance's models. Mirrors `isProviderInstancePickerReady`
 * in the web app, so a favorite never lists a model the picker could not show.
 */
function isProviderOfferingModels(provider: ServerProvider): boolean {
  if (!provider.enabled || provider.availability === "unavailable") return false;
  if (provider.status === "ready") return true;
  if (provider.status === "warning") {
    const usable = new Set(
      provider.subProviders?.flatMap((subProvider) =>
        subProvider.unavailableReason === undefined ? [subProvider.name] : [],
      ),
    );
    if (
      provider.models.some(
        (model) => model.subProvider !== undefined && usable.has(model.subProvider),
      )
    ) {
      return true;
    }
  }
  if (provider.subProviders !== undefined) return false;
  // A check that only failed or ran late keeps offering the models an earlier check found.
  if (provider.modelsRetained === true) return true;
  return (
    provider.status === "warning" &&
    provider.installed &&
    provider.auth.status === "authenticated" &&
    provider.models.length > 0
  );
}

/**
 * Every model the picker offers right now, in provider order: the instance is on and healthy, the
 * model is listed by it, and it is not hidden. A model missing from this list cannot be a favorite.
 */
export function availableModelRoutes(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerModelPreferences">,
): ModelRoute[] {
  const routes: ModelRoute[] = [];
  for (const provider of providers) {
    if (!isProviderOfferingModels(provider)) continue;
    const hidden = new Set(
      (Object.hasOwn(settings.providerModelPreferences ?? {}, provider.instanceId)
        ? settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels
        : undefined) ?? [],
    );
    const seen = new Set<string>();
    for (const model of provider.models) {
      if (seen.has(model.slug)) continue;
      seen.add(model.slug);
      if (provider.driver === "antigravity" && model.slug === ANTIGRAVITY_DEFAULT_MODEL) continue;
      // The picker keeps a custom model whether or not it was hidden.
      if (!model.isCustom && hidden.has(model.slug)) continue;
      routes.push({ instanceId: provider.instanceId, slug: model.slug });
    }
  }
  return routes;
}
