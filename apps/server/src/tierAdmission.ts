/**
 * One tier decision for every thread launch, whatever started it: the CLI (`t3 thread start`),
 * `t3_thread_launch`, delegate_task, create_threads, scheduled runs, workflow agents. Callers that
 * state a tier pass it; callers that do not are treated as outside the inventory and stepped down
 * rather than refused, with a receipt that names them.
 *
 * Andrew, 2026-12-20: "Put the model choice in the shared execution path so a newly added
 * automation gets the right smaller model on its first run, including when somebody launches it
 * from a frontier thread." Frontier needs a short written reason; nothing above the tier is
 * introduced by inheritance, defaults or fallbacks.
 */
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  checkFrontierReason,
  isAboveModelFamily,
  isModelFamily,
  type ModelFamily,
  modelFamilyOf,
  modelFamilyRank,
} from "@t3tools/shared/modelFamilies";

import {
  clientForDriver,
  familyMembers,
  readTierIntent,
  recordTierIntent,
  refreshModelFamilies,
  type TierReceipt,
  writeTierReceipt,
} from "./modelFamilyProjection.ts";

/** What a launching caller says about the tier of the work it is starting. */
export interface LaunchTier {
  /** Requested tier; defaults to workhorse (or the named model's own family). */
  readonly tier?: ModelFamily | undefined;
  /** Required for frontier: one short sentence on why a workhorse model can't do this. */
  readonly reason?: string | null | undefined;
  /** The caller named this exact model (not inherited from a parent or a default). */
  readonly explicitModel?: boolean | undefined;
  /**
   * Unattended callers (workflow steps, scheduled runs) step down instead of failing when they
   * name a frontier model without a reason; interactive callers get an error they can fix.
   */
  readonly stepDownExplicit?: boolean | undefined;
  /** Where the tier came from, for the receipt. */
  readonly source?: TierReceipt["tierSource"] | undefined;
}

export type TierAdmission =
  | {
      readonly ok: true;
      readonly selection: ModelSelection;
      readonly tier: ModelFamily;
      readonly reason: string | null;
      readonly changed: boolean;
      readonly why: string;
    }
  | { readonly ok: false; readonly error: string };

export function parseTier(value: string | undefined | null): ModelFamily | undefined {
  const lower = value?.trim().toLowerCase();
  if (lower === undefined || lower.length === 0) return undefined;
  if (isModelFamily(lower)) return lower;
  if (lower === "lowcost" || lower === "low") return "low-cost";
  return undefined;
}

function usable(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated"
  );
}

/** A provider's advertised models in `tier`, in model-families.json preference order, then cheaper. */
export function tierModelsFor(
  provider: { readonly driver: string; readonly models: ReadonlyArray<{ readonly slug: string }> },
  tier: ModelFamily,
): string[] {
  const client = clientForDriver(provider.driver);
  const order = familyMembers(tier).filter((member) => member.client === client);
  const rank = (slug: string): number => {
    const lower = slug.toLowerCase();
    const index = order.findIndex((member) =>
      [member.line, ...member.tokens].some((token) => lower.includes(token.toLowerCase())),
    );
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const slugs = provider.models.map((model) => model.slug);
  const exact = slugs
    .filter((slug) => modelFamilyOf(slug) === tier)
    .sort((left, right) => rank(left) - rank(right));
  const lower = slugs.filter(
    (slug) => modelFamilyRank(modelFamilyOf(slug)) < modelFamilyRank(tier),
  );
  return [...exact, ...lower];
}

/**
 * Decide the concrete model for one launch. Pure apart from reading the family projection.
 * `allowed(instanceId)` lets the caller veto providers (project enablement).
 */
export function admitLaunch(input: {
  readonly selection: ModelSelection;
  readonly launch: LaunchTier | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly allowed?: ((instanceId: string) => boolean) | undefined;
}): TierAdmission {
  refreshModelFamilies();
  const { selection } = input;
  const family = modelFamilyOf(selection.model);
  const launch = input.launch;
  const explicitModel = launch?.explicitModel === true;
  const reason = (launch?.reason ?? "").trim() || null;
  let tier: ModelFamily = launch?.tier ?? (explicitModel ? family : "workhorse");
  if (explicitModel && modelFamilyRank(family) > modelFamilyRank(tier)) {
    // A named model is its own tier; a lower stated tier does not silently swap it.
    tier = family;
  }
  const checked = checkFrontierReason(tier, reason);
  if (!checked.ok) {
    if (!explicitModel && launch?.tier === "frontier") {
      return {
        ok: false,
        error:
          "Tier frontier needs a short written reason (--tier-reason / tierReason), e.g. 'cross-repo architecture decision with no prior spec'. Omit the tier for the workhorse default.",
      };
    }
    if (explicitModel && launch?.stepDownExplicit !== true) {
      return {
        ok: false,
        error: `${selection.model} is a frontier model. Add a short reason (--tier-reason "<why a workhorse model can't do this>", or tierReason), or drop the model to get the workhorse default.`,
      };
    }
    tier = "workhorse";
  }
  if (!isAboveModelFamily(selection.model, tier)) {
    return {
      ok: true,
      selection,
      tier,
      reason: checked.ok ? checked.reason : null,
      changed: false,
      why: explicitModel ? "caller named the model; within its tier" : "within the tier",
    };
  }
  const allowed = input.allowed ?? (() => true);
  const ordered = [...input.providers]
    .filter((provider) => usable(provider) && allowed(provider.instanceId))
    .sort(
      (left, right) =>
        Number(right.instanceId === selection.instanceId) -
        Number(left.instanceId === selection.instanceId),
    );
  for (const provider of ordered) {
    const slug = tierModelsFor(provider, tier)[0];
    if (slug === undefined) continue;
    const sameInstance = provider.instanceId === selection.instanceId;
    return {
      ok: true,
      selection: {
        instanceId: provider.instanceId,
        model: slug,
        // Options such as effort carry over within one provider; another provider gets its defaults.
        ...(sameInstance && selection.options !== undefined ? { options: selection.options } : {}),
      } as ModelSelection,
      tier,
      reason: null,
      changed: true,
      why: `${selection.model} (${family}) is above the ${tier} tier; ${
        sameInstance ? "same provider" : `${provider.instanceId}`
      } ${slug} instead`,
    };
  }
  return {
    ok: false,
    error: `No ${tier} model is available right now for this launch (wanted ${selection.model}). Name a ${tier} model, or pass tier frontier with a short reason.`,
  };
}

/** Admission plus its durable record: the receipt and the thread's tier intent. */
export function admitAndRecord(input: {
  readonly selection: ModelSelection;
  readonly launch: LaunchTier | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly allowed?: ((instanceId: string) => boolean) | undefined;
  readonly threadId: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly scheduledTaskId?: string | undefined;
}): TierAdmission {
  const human = input.createdBy === "user" && input.launch === undefined;
  if (human) {
    // A person picking a model is the deliberate choice; record it so fallbacks stay within it.
    const tier = modelFamilyOf(input.selection.model);
    recordTierIntent(`thread:${input.threadId}`, { tier, reason: null, source: "human" });
    return {
      ok: true,
      selection: input.selection,
      tier,
      reason: null,
      changed: false,
      why: "person chose the model",
    };
  }
  const stored =
    input.launch === undefined && input.scheduledTaskId !== undefined
      ? readTierIntent(`schedule:${input.scheduledTaskId}`)
      : undefined;
  const launch: LaunchTier | undefined =
    input.launch ??
    (stored === undefined
      ? undefined
      : { tier: stored.tier, reason: stored.reason, stepDownExplicit: true, source: "stored" });
  const result = admitLaunch({ ...input, launch });
  const uninventoried = launch === undefined;
  writeTierReceipt({
    at: new Date().toISOString(),
    kind: "thread_launch",
    threadId: input.threadId,
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    tier: result.ok ? result.tier : (launch?.tier ?? "workhorse"),
    tierSource:
      launch?.source ??
      (uninventoried ? "unknown" : launch?.tier !== undefined ? "explicit" : "default"),
    reason: result.ok ? result.reason : (launch?.reason ?? null),
    requestedModel: input.selection.model,
    instanceId: result.ok ? result.selection.instanceId : input.selection.instanceId,
    model: result.ok ? result.selection.model : input.selection.model,
    modelFamily: modelFamilyOf(result.ok ? result.selection.model : input.selection.model),
    why: result.ok ? result.why : `refused: ${result.error}`,
    ...(uninventoried ? { uninventoried: true } : {}),
  });
  if (result.ok) {
    recordTierIntent(`thread:${input.threadId}`, {
      tier: result.tier,
      reason: result.reason,
      source: launch?.source ?? (uninventoried ? "unknown" : "explicit"),
    });
  }
  return result;
}

/** A run is about to start on a provider: read back what took it and compare with the intent. */
export function recordRunStart(input: {
  readonly threadId: string;
  readonly runId: string;
  readonly attemptId?: string | undefined;
  readonly selection: ModelSelection;
}): void {
  refreshModelFamilies();
  const intent = readTierIntent(`thread:${input.threadId}`);
  const family = modelFamilyOf(input.selection.model);
  const tier = intent?.tier ?? family;
  writeTierReceipt({
    at: new Date().toISOString(),
    kind: "run_start",
    threadId: input.threadId,
    runId: input.runId,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    tier,
    tierSource: intent === undefined ? "unknown" : "stored",
    reason: intent?.reason ?? null,
    instanceId: input.selection.instanceId,
    model: input.selection.model,
    modelFamily: family,
    why:
      intent === undefined ? "no recorded tier for this thread" : `recorded ${intent.source} tier`,
    ...(intent !== undefined &&
    modelFamilyRank(family) > modelFamilyRank(intent.tier) &&
    (intent.reason ?? "").length === 0
      ? { unexplained: true }
      : {}),
    ...(intent === undefined ? { uninventoried: true } : {}),
  });
}

/** The tier a thread's fallbacks must stay within, when one was recorded. */
export function threadTierCeiling(threadId: string): ModelFamily | undefined {
  return readTierIntent(`thread:${threadId}`)?.tier;
}
