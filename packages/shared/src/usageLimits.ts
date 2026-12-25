import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitsReport,
  ProviderConsumeResetCreditInput,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { type FailedRoute, sharesFailure, upstreamFamily } from "./fallbackRoutes.ts";
import { isAboveModelFamily, type ModelFamily, modelFamilyOf } from "./modelFamilies.ts";
import {
  type ServerProviderSlashCommand,
  type ServerProvider,
  type ServerProviderModel,
  isProviderAvailable,
} from "@t3tools/contracts/server";
import {
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";

import * as DateTime from "effect/DateTime";

import { resolveProjectSettings } from "./projectSettings.ts";
import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

const MINUTE = 60_000;

// Seat-based Codex plans spend credits only after their plan windows. An empty
// credit balance is a hard limit only on plans without those windows.
export function planUsageWindows(
  driver: string | undefined,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
) {
  return driver === "codex" && windows.some(({ id }) => id === "primary" || id === "secondary")
    ? windows.filter(({ id }) => id !== "individual")
    : windows;
}

const SCOPED_WINDOW_PREFIX = "seven_day_";
const ANTIGRAVITY_POOL_PATTERN = /(?:^|-)(gemini|3p)-/i;
const ANTIGRAVITY_MODEL_FAMILY = /^(gemini|claude|gpt)-/i;
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

export function claudeScopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

export function antigravityWindowPool(id: string): "gemini" | "3p" | undefined {
  const pool = ANTIGRAVITY_POOL_PATTERN.exec(id)?.[1]?.toLowerCase();
  return pool === "gemini" || pool === "3p" ? pool : undefined;
}

export function antigravityModelPool(model: string): "gemini" | "3p" | undefined {
  const family = ANTIGRAVITY_MODEL_FAMILY.exec(model)?.[1]?.toLowerCase();
  if (family === "gemini") return "gemini";
  if (family === "claude" || family === "gpt") return "3p";
  return undefined;
}

/**
 * A model- or pool-scoped allowance blocks only matching models;
 * a null model asks whether the window blocks the whole account regardless of model.
 */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  if (window.id.startsWith(SCOPED_WINDOW_PREFIX)) {
    return (
      model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length))
    );
  }
  const pool = antigravityWindowPool(window.id);
  if (pool !== undefined) {
    if (model === null) return false;
    const modelPool = antigravityModelPool(model);
    return modelPool !== undefined && modelPool === pool;
  }
  return true;
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
) {
  const windows = planUsageWindows(provider?.driver, provider?.usageLimits?.windows ?? []);
  // Claude's monthly spend cap covers extra usage when the account has plan windows.
  const hasClaudePlanWindows =
    provider?.driver === "claudeAgent" &&
    windows.some((window) => window.id === "five_hour" || window.id === "seven_day");
  const exhausted = windows.filter(
    (window) =>
      !(hasClaudePlanWindows && window.id === "monthly_spend") &&
      window.overageAllowed !== true &&
      (window.usedPercent ?? 0) >= 100 &&
      (model == null || window.modelIds === undefined || window.modelIds.includes(model)) &&
      (model == null ||
        window.providerIds === undefined ||
        window.providerIds.includes(model.split("/")[0] ?? "")) &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (model === undefined) return exhausted[0];
  // A null model asks when the first usable pool reopens for the account.
  // Within a pool, every exhausted window must reset before it is usable.
  if (model === null) {
    const limits = exhausted
      .filter((window) => !window.modelIds && !window.providerIds)
      .sort((a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0));
    switch (provider?.driver) {
      case "claudeAgent": {
        // Extra spend is a fallback when the subscription includes rolling allowances.
        const rolling = windows.some(({ id }) => id === "five_hour" || id === "seven_day");
        return limits.find(
          ({ id }) => !id.startsWith("seven_day_") && !(rolling && id === "monthly_spend"),
        );
      }
      case "cursor":
        if (
          !windows.some(({ id }) => id === "apiPercentUsed") ||
          !windows.some(({ id }) => id === "autoPercentUsed")
        )
          return limits.find(({ id }) => id === "totalPercentUsed");
        return limits.filter(({ id }) => id === "apiPercentUsed" || id === "autoPercentUsed")[1];
      case "antigravity": {
        const requiredPools =
          windows.some(({ id }) => antigravityWindowPool(id) === "gemini") &&
          windows.some(({ id }) => antigravityWindowPool(id) === "3p")
            ? 2
            : 1;
        const pools = new Set<string>();
        return limits.find(({ id }) => {
          const pool = antigravityWindowPool(id);
          if (!pool) return true;
          pools.add(pool);
          return pools.size === requiredPools;
        });
      }
      default:
        return limits[0];
    }
  }
  switch (provider?.driver) {
    case "claudeAgent":
      return exhausted.find((window) => windowLimitsModel(window, model));
    case "cursor": {
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      const total =
        !windows.some(({ id }) => id === "apiPercentUsed") ||
        !windows.some(({ id }) => id === "autoPercentUsed")
          ? exhausted.find((window) => window.id === "totalPercentUsed")
          : undefined;
      return total ?? (/^(auto|default|grok|composer)/.test(model) ? auto && api : api);
    }
    case "antigravity": {
      // `agy usage` meters Gemini and Claude/GPT ("3p-") models in separate buckets.
      // A saved default is an alias of the model the instance advertises as its default.
      const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const modelPool = antigravityModelPool(slug);
      return exhausted.find((window) => {
        const pool = antigravityWindowPool(window.id);
        return pool === undefined || modelPool === undefined || pool === modelPool;
      });
    }
    case "opencode":
      return exhausted.find(
        (window) =>
          !window.id.startsWith("go_") || window.modelIds !== undefined || usesGoPlan(model),
      );
    default:
      return exhausted[0];
  }
}

/** One quota window the bridge reads for a bucket (session, weekly, monthly, ...). */
export interface BridgePoolWindowStatus {
  readonly id: string;
  readonly kind?: string | null | undefined;
  readonly remainingPercent?: number | null | undefined;
  readonly usedPercent?: number | null | undefined;
  readonly resetAt?: string | null | undefined;
  readonly resetsAt?: string | null | undefined;
}

/** One place in the pool's computed chain. `rank` orders routes within a tier. */
export interface BridgePoolRoute {
  readonly family: ModelFamily;
  readonly rank: number;
  readonly providerInstanceId: string;
  readonly model: string;
  readonly options?: ModelSelection["options"];
  /** Only a real try can settle it, so it comes after every proven route. */
  readonly unproven?: boolean | undefined;
}

/** One account's place when the leftover that disappears first is spent first. The pool ranks; nothing here re-ranks. */
export interface PoolSpendOrder {
  readonly pool: string;
  readonly providerInstanceId: string;
  /** Equal ranks mean there is no reason to prefer one. */
  readonly rank: number;
}

export interface BridgePoolBucketStatus {
  readonly id: string;
  readonly seat: string;
  readonly providerInstanceId?: string | null | undefined;
  readonly t3Instance?: string | null | undefined;
  readonly models?: readonly string[] | undefined;
  readonly funding?: string | null | undefined;
  readonly chargeType?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly privacy?: readonly string[] | undefined;
  readonly surfaces?: readonly string[] | undefined;
  readonly status?: string | null | undefined;
  readonly t3CooldownUntil?: string | null | undefined;
  readonly remainingPercent?: number | null | undefined;
  readonly resetAt?: string | null | undefined;
  /** Every window the bridge gates this bucket on; the binding one is `remainingPercent`. */
  readonly windows?: readonly BridgePoolWindowStatus[] | undefined;
  /** Headroom the bridge keeps for typed turns; batch admissions at or below it are refused. */
  readonly interactiveReservePct?: number | null | undefined;
  /** Active rollover credit balance (e.g. Codex Work+Codex credits spent past 0% weekly). */
  readonly creditOverflow?:
    | {
        readonly available: boolean;
        readonly unlimited?: boolean | undefined;
        readonly remaining?: number | null | undefined;
        readonly unit?: string | null | undefined;
      }
    | null
    | undefined;
  readonly blockers?:
    | readonly {
        readonly gate?: string | null | undefined;
        readonly summary?: string | null | undefined;
      }[]
    | undefined;
  /** This bucket's places in the chain the pool computed for the reading. */
  readonly routes?: readonly BridgePoolRoute[] | undefined;
  /** The whole pool's spending order, the same on every bucket of one reading. */
  readonly spendFirst?: readonly PoolSpendOrder[] | undefined;
}

export type PoolLane = "interactive" | "batch";

export type UsageLimitFallbackTier =
  | "free_opencode"
  | "sibling"
  | "chain"
  | "configured"
  | "bridge";

export interface UsageLimitFallbackTraceEntry {
  readonly instanceId: string;
  readonly model: string;
  readonly tier: UsageLimitFallbackTier;
  readonly reason: string;
}

export interface UsageLimitFallbackTrace {
  readonly origin: ModelSelection;
  readonly lane: PoolLane;
  readonly selectedTier: UsageLimitFallbackTier | null;
  readonly selected: ModelSelection | null;
  readonly skipped: readonly UsageLimitFallbackTraceEntry[];
}

export interface UsageLimitFallbackResolution {
  readonly selection: ModelSelection;
  readonly tier: UsageLimitFallbackTier;
  readonly provider: ServerProvider;
  readonly trace?: UsageLimitFallbackTrace | undefined;
}

const SUBSCRIPTION_FALLBACK_DRIVERS = new Set<string>([
  "antigravity",
  "codex",
  "claudeAgent",
  "muse",
  "opencode",
]);

const PREFERRED_FREE_OPENCODE_MODELS: readonly string[] = [
  "opencode/deepseek-v4.1-flash-free",
  "opencode/hy4-flash-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode-go/iceman-contributor-free",
  "opencode/iceman-free",
  "opencode/flint-40b-free",
];

// Contributor trials have a separate allocation from the paid Go plan. A
// model-specific stop or an account budget still applies to free requests.
export function isFreeOpenCodeModel(model: string): boolean {
  return (
    /^(opencode|opencode-go)\//i.test(model) &&
    !/nemotron/i.test(model) &&
    (/-free$/i.test(model) || model === "opencode-go/beam-contributor")
  );
}

function usesGoPlan(model: string): boolean {
  return model.startsWith("opencode-go/") && !isFreeOpenCodeModel(model);
}

function eligibleOpenCodeFallback(
  model: string,
  bucket: BridgePoolBucketStatus | undefined,
  now: number,
  configuredInteractive: boolean,
): boolean {
  if (!/^(opencode|opencode-go)\//i.test(model)) return true;
  // A typed turn can use its configured, included subscription only when the
  // bridge confirms this exact model. Discovery and background work stay free-only.
  const subscription =
    configuredInteractive &&
    usesGoPlan(model) &&
    bucket?.funding === "F1" &&
    bucket.chargeType === "fixed_subscription" &&
    bucket.status === "available";
  if (!subscription && !isFreeOpenCodeModel(model)) return false;
  // The bridge is optional. When present, a generic seat match cannot
  // certify a missing trial, even if another model on the seat is free.
  if (!bucket) return true;
  return (
    (subscription ||
      (bucket.funding === "F0" && (bucket.chargeType == null || bucket.chargeType === "free"))) &&
    bucket.models?.includes(model) === true &&
    (bucket.privacy == null || bucket.privacy.includes("estate")) &&
    (bucket.surfaces == null || bucket.surfaces.includes("t3")) &&
    (bucket.expiresAt == null || Date.parse(bucket.expiresAt) > now)
  );
}

function resolveFreeOpenCodeFallback(input: {
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly now: number;
  readonly lane?: PoolLane | undefined;
  readonly excluded: ReadonlySet<string>;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}): UsageLimitFallbackResolution | null {
  const openCodeProviders = input.providers
    .filter(
      (provider) => provider.driver === "opencode" && !input.excluded.has(provider.instanceId),
    )
    .sort((left, right) => left.instanceId.localeCompare(right.instanceId));
  if (openCodeProviders.length === 0) return null;

  // Prefer live F0 bridge buckets first (non-trial buckets ahead of trial buckets).
  if (input.bridgeBuckets && input.bridgeBuckets.length > 0) {
    const providerByInstanceId = new Map<string, ServerProvider>(
      openCodeProviders.map((provider) => [provider.instanceId, provider]),
    );
    const bridgeCandidates = input.bridgeBuckets
      .flatMap((bucket) => {
        if (!bucket.providerInstanceId || input.excluded.has(bucket.providerInstanceId)) return [];
        if (bucket.funding !== "F0") return [];
        if (isBridgeBucketUnavailable(bucket, input.now, input.lane)) return [];
        const provider = providerByInstanceId.get(bucket.providerInstanceId);
        if (!provider) return [];
        const model = concreteModelForBucket(provider, bucket);
        if (model === null || !isFreeOpenCodeModel(model)) return [];
        if (
          !isUsableFallbackCandidate({
            provider,
            model,
            now: input.now,
            settings: input.settings,
            projectId: input.projectId,
            bridgeBuckets: input.bridgeBuckets,
            lane: input.lane,
          })
        ) {
          return [];
        }
        const isTrial = bucket.id.startsWith("trial:");
        const preferredIdx = PREFERRED_FREE_OPENCODE_MODELS.indexOf(model);
        return [
          {
            provider,
            selection: { instanceId: provider.instanceId, model } satisfies ModelSelection,
            trialRank: isTrial ? 1 : 0,
            preferredRank: preferredIdx === -1 ? 999 : preferredIdx,
            remaining: remainingHeadroomPercent(provider, model, input.now, bucket),
          },
        ];
      })
      .sort(
        (left, right) =>
          left.trialRank - right.trialRank ||
          left.preferredRank - right.preferredRank ||
          right.remaining - left.remaining ||
          left.provider.instanceId.localeCompare(right.provider.instanceId),
      );
    const bestBridge = bridgeCandidates[0];
    if (bestBridge !== undefined) {
      return {
        selection: bestBridge.selection,
        tier: "free_opencode",
        provider: bestBridge.provider,
      };
    }
  }

  // Fallback to directly inspecting provider model catalog for free OpenCode slugs.
  for (const provider of openCodeProviders) {
    const catalogFreeSlugs = provider.models
      .map((entry) => entry.slug)
      .filter((slug) => isFreeOpenCodeModel(slug));
    const orderedSlugs = [
      ...PREFERRED_FREE_OPENCODE_MODELS.filter((slug) => catalogFreeSlugs.includes(slug)),
      ...catalogFreeSlugs.filter((slug) => !PREFERRED_FREE_OPENCODE_MODELS.includes(slug)),
    ];
    for (const model of orderedSlugs) {
      if (
        isUsableFallbackCandidate({
          provider,
          model,
          now: input.now,
          settings: input.settings,
          projectId: input.projectId,
          bridgeBuckets: input.bridgeBuckets,
          lane: input.lane,
        })
      ) {
        return {
          selection: { instanceId: provider.instanceId, model },
          tier: "free_opencode",
          provider,
        };
      }
    }
  }
  return null;
}

const NON_PAID_FUNDING_TIERS = new Set<string>(["F0", "F1", "F2"]);

export function isPaidBridgeBucket(bucket: BridgePoolBucketStatus): boolean {
  if (bucket.funding === "F3") return true;
  if (bucket.chargeType != null && /metered|payg|api_credit|usage_based/i.test(bucket.chargeType)) {
    return true;
  }
  return (bucket.blockers ?? []).some((blocker) => blocker.gate === "G3");
}

function hasActiveBridgeCreditOverflow(bucket: BridgePoolBucketStatus | undefined): boolean {
  return (
    bucket?.creditOverflow?.available === true &&
    (bucket.creditOverflow.unlimited === true ||
      (bucket.creditOverflow.remaining != null &&
        Number.isFinite(bucket.creditOverflow.remaining) &&
        bucket.creditOverflow.remaining > 0))
  );
}

function bridgeBucketRejectionReason(
  bucket: BridgePoolBucketStatus,
  now: number,
  lane: PoolLane = "interactive",
  options?: { readonly allowPaidBucket?: boolean | undefined },
): string | null {
  if (!options?.allowPaidBucket && isPaidBridgeBucket(bucket)) return "bridge_paid_bucket";
  const activeBlockers = (bucket.blockers ?? []).filter(
    (blocker) => !(options?.allowPaidBucket && blocker.gate === "G3"),
  );
  if (activeBlockers.length > 0) {
    const first = activeBlockers[0];
    return first?.summary ? `bridge_blocked:${first.summary}` : "bridge_blocked";
  }
  if (bucket.status != null && bucket.status !== "available") {
    return `bridge_status:${bucket.status}`;
  }
  if (bucket.t3CooldownUntil != null) {
    const untilMs = Date.parse(bucket.t3CooldownUntil);
    if (Number.isFinite(untilMs) && untilMs > now) return "bridge_cooldown";
  }
  if (hasActiveBridgeCreditOverflow(bucket)) return null;
  const bucketAgPool = bucket.id.endsWith(":gemini")
    ? "gemini"
    : bucket.id.endsWith(":3p")
      ? "3p"
      : null;
  for (const window of bucket.windows ?? []) {
    if (window.kind === "sub_cap") continue;
    if (bucketAgPool !== null) {
      const winPool = window.id.match(/(?:^|-)(gemini|3p)-/i)?.[1]?.toLowerCase();
      if (winPool !== undefined && winPool !== bucketAgPool) continue;
    }
    const resetIso = window.resetAt ?? window.resetsAt;
    if (resetIso && Number.isFinite(Date.parse(resetIso)) && Date.parse(resetIso) <= now) {
      continue;
    }
    const winRemaining =
      window.remainingPercent ??
      (window.usedPercent === null || window.usedPercent === undefined
        ? undefined
        : 100 - window.usedPercent);
    if (winRemaining !== undefined && Number.isFinite(winRemaining) && winRemaining <= 0) {
      return "bridge_exhausted";
    }
  }
  const remaining = bucket.remainingPercent;
  if (remaining == null || !Number.isFinite(remaining)) return null;
  if (remaining <= 0) return "bridge_exhausted";
  // Mirrors the bridge's G9 gate (ai-usage-tracker route-engine), which refuses batch work here.
  if (
    lane === "batch" &&
    bucket.chargeType !== "usage_metered" &&
    bucket.interactiveReservePct != null &&
    remaining <= bucket.interactiveReservePct
  ) {
    return "interactive_reserve";
  }
  return null;
}

export function isBridgeBucketUnavailable(
  bucket: BridgePoolBucketStatus,
  now: number,
  lane: PoolLane = "interactive",
): boolean {
  return bridgeBucketRejectionReason(bucket, now, lane) !== null;
}

function isMeteredModelForProvider(provider: ServerProvider, model: string): boolean {
  if (provider.driver === "opencode") {
    return model.startsWith("openrouter/") || model.startsWith("google/");
  }
  return false;
}

// Lane-watch trial buckets carry the seat ("opencode-go"), not the T3 instance ("opencode").
function seatBuckets(
  bridgeBuckets: readonly BridgePoolBucketStatus[],
  instanceId: string,
): readonly BridgePoolBucketStatus[] {
  const seats = new Set(
    bridgeBuckets
      .filter(
        (bucket) =>
          bucket.providerInstanceId === instanceId ||
          bucket.seat === instanceId ||
          bucket.t3Instance === instanceId,
      )
      .map((bucket) => bucket.seat),
  );
  return bridgeBuckets.filter((bucket) => seats.has(bucket.seat));
}

export function findMatchingBridgeBucket(
  bridgeBuckets: readonly BridgePoolBucketStatus[] | undefined,
  provider: ServerProvider,
  model: string,
): BridgePoolBucketStatus | undefined {
  if (!bridgeBuckets || bridgeBuckets.length === 0) return undefined;
  // Hosted provider prefixes (ClinePass on omp, Command Code and OpenRouter on opencode)
  // track quota on their own buckets rather than the host harness's generic bucket.
  if (/^cline-pass\//i.test(model)) {
    const clineBucket =
      bridgeBuckets.find((bucket) => bucket.models?.includes(model)) ??
      bridgeBuckets.find((bucket) => bucket.id.startsWith("clinepass"));
    if (clineBucket) return clineBucket;
  }
  if (/^commandcode\//i.test(model)) {
    const ccBucket =
      bridgeBuckets.find((bucket) => bucket.models?.includes(model)) ??
      bridgeBuckets.find((bucket) => bucket.id.startsWith("commandcode"));
    if (ccBucket) return ccBucket;
  }
  if (/^openrouter\//i.test(model)) {
    const orBucket =
      bridgeBuckets.find((bucket) => bucket.models?.includes(model)) ??
      bridgeBuckets.find((bucket) => bucket.id === "openrouter" || bucket.seat === "openrouter");
    if (orBucket) return orBucket;
  }
  const matching = bridgeBuckets.filter(
    (bucket) =>
      bucket.providerInstanceId === provider.instanceId ||
      bucket.seat === provider.instanceId ||
      bucket.t3Instance === provider.instanceId,
  );
  if (matching.length === 0) return undefined;
  const exact = seatBuckets(bridgeBuckets, provider.instanceId).find((bucket) =>
    bucket.models?.includes(model),
  );
  if (exact) return exact;
  // One harness can carry several accounts, each with its own bucket (Cline Pass on OMP).
  if (
    (provider.driver === "opencode" || /^omp(?:$|-)/.test(provider.instanceId)) &&
    model.includes("/")
  ) {
    const carried = bridgeBuckets.find((bucket) => bucket.models?.includes(model));
    if (carried) return carried;
  }
  if (matching.length === 1) return matching[0];
  switch (provider.driver) {
    case "antigravity": {
      const isGemini = /^gemini-/i.test(model);
      return (
        matching.find((bucket) =>
          isGemini ? bucket.id.endsWith(":gemini") : bucket.id.endsWith(":3p"),
        ) ?? matching[0]
      );
    }
    case "claudeAgent": {
      const isFable = /^claude-fable-/i.test(model);
      return (
        matching.find((bucket) =>
          isFable ? bucket.id.endsWith(":fable") : !bucket.id.endsWith(":fable"),
        ) ?? matching[0]
      );
    }
    case "opencode": {
      const isFree = isFreeOpenCodeModel(model);
      return (
        matching.find((bucket) =>
          isFree ? bucket.id.endsWith(":free") : !bucket.id.endsWith(":free"),
        ) ?? matching[0]
      );
    }
    default:
      return matching[0];
  }
}

/**
 * Headroom is the tightest applicable window, not the first one found: a seat with a free session
 * window and an empty weekly window has no headroom (Muse Code, 2026-12-08: 0% session used, 100%
 * weekly used). `known` is false when no window reading exists at all.
 */
function usageHeadroom(
  provider: ServerProvider,
  model: string,
  now: number,
  bucket: BridgePoolBucketStatus | undefined,
): { readonly percent: number; readonly known: boolean } {
  const readings: number[] = [];
  const clamp = (value: number) => Math.max(0, Math.min(100, value));
  if (
    bucket?.remainingPercent !== undefined &&
    bucket.remainingPercent !== null &&
    Number.isFinite(bucket.remainingPercent)
  ) {
    readings.push(clamp(bucket.remainingPercent));
  }
  for (const window of bucket?.windows ?? []) {
    // A sub-cap bounds one model family; the bucket's own remaining figure already carries it.
    if (window.kind === "sub_cap") continue;
    const resetIso = window.resetAt ?? window.resetsAt;
    if (resetIso && Number.isFinite(Date.parse(resetIso)) && Date.parse(resetIso) <= now) {
      continue;
    }
    if (provider.driver === "antigravity") {
      const family = model.match(/^(gemini|claude|gpt)-/i)?.[1]?.toLowerCase();
      const pool = window.id.match(/(?:^|-)(gemini|3p)-/i)?.[1]?.toLowerCase();
      if (
        pool !== undefined &&
        family !== undefined &&
        (pool === "gemini") !== (family === "gemini")
      ) {
        continue;
      }
    }
    if (provider.driver === "opencode" && window.id.startsWith("go_") && !usesGoPlan(model)) {
      continue;
    }
    const remaining =
      window.remainingPercent ??
      (window.usedPercent === null || window.usedPercent === undefined
        ? undefined
        : 100 - window.usedPercent);
    if (remaining !== undefined && Number.isFinite(remaining)) readings.push(clamp(remaining));
  }
  const windows = (provider.usageLimits?.windows ?? []).filter((window) => {
    if (
      window.resetsAt &&
      Number.isFinite(Date.parse(window.resetsAt)) &&
      Date.parse(window.resetsAt) <= now
    ) {
      return false;
    }
    if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
    if (
      window.providerIds !== undefined &&
      !window.providerIds.includes(model.split("/")[0] ?? "")
    ) {
      return false;
    }
    if (provider.driver === "antigravity") {
      const family = model.match(/^(gemini|claude|gpt)-/i)?.[1]?.toLowerCase();
      const pool = window.id.match(/(?:^|-)(gemini|3p)-/i)?.[1]?.toLowerCase();
      if (
        pool !== undefined &&
        family !== undefined &&
        (pool === "gemini") !== (family === "gemini")
      ) {
        return false;
      }
    }
    if (
      provider.driver === "opencode" &&
      window.id.startsWith("go_") &&
      window.modelIds === undefined &&
      !usesGoPlan(model)
    ) {
      return false;
    }
    return true;
  });
  for (const window of windows) readings.push(clamp(100 - (window.usedPercent ?? 0)));
  return readings.length === 0
    ? { percent: 50, known: false }
    : { percent: Math.min(...readings), known: true };
}

function remainingHeadroomPercent(
  provider: ServerProvider,
  model: string,
  now: number,
  bucket: BridgePoolBucketStatus | undefined,
): number {
  return usageHeadroom(provider, model, now, bucket).percent;
}

function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.length === 0 || provider.models.some((entry) => entry.slug === model);
}

function canRouteAutomatically(provider: ServerProvider): boolean {
  // An auth probe can fail before the driver identifies the account. A retained
  // model list does not make an errored provider a working route.
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status !== "unauthenticated" &&
    isProviderAvailable(provider)
  );
}

/** Undefined for an account the pool left out of the order: held, spent, or never read. */
function spendRank(
  bridgeBuckets: readonly BridgePoolBucketStatus[] | undefined,
  provider: ServerProvider,
  model: string,
): number | undefined {
  const pool =
    provider.driver === "antigravity"
      ? antigravityModelPool(model)
      : provider.driver === "claudeAgent"
        ? "claude"
        : provider.driver;
  return bridgeBuckets
    ?.find((bucket) => bucket.spendFirst !== undefined)
    ?.spendFirst?.find(
      (entry) => entry.pool === pool && entry.providerInstanceId === provider.instanceId,
    )?.rank;
}

/**
 * The account a thread should start on: the same model, on the account whose leftover disappears first.
 * For a thread with no turns yet. Later, moving would cost it the conversation its account holds.
 */
export function spendFirstSelection(input: {
  readonly selection: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly now: number;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly lane?: PoolLane | undefined;
}): ModelSelection {
  const { selection, providers, bridgeBuckets } = input;
  const own = providers.find((entry) => entry.instanceId === selection.instanceId);
  const ownRank = own && spendRank(bridgeBuckets, own, selection.model);
  if (own === undefined || ownRank === undefined) return selection;
  let best:
    | { readonly rank: number; readonly instanceId: ModelSelection["instanceId"] }
    | undefined;
  for (const provider of providers) {
    if (provider.driver !== own.driver) continue;
    const rank = spendRank(bridgeBuckets, provider, selection.model);
    if (rank === undefined || rank >= (best?.rank ?? ownRank)) continue;
    if (fallbackCandidateRejectionReason({ ...input, provider, model: selection.model }) === null) {
      best = { rank, instanceId: provider.instanceId };
    }
  }
  return best === undefined ? selection : { ...selection, instanceId: best.instanceId };
}

export function fallbackCandidateRejectionReason(input: {
  readonly configuredInteractive?: boolean;
  readonly provider: ServerProvider | undefined;
  readonly model: string;
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly disallowMetered?: boolean | undefined;
  readonly allowConfiguredLowCostOpenRouter?: boolean | undefined;
  readonly lane?: PoolLane | undefined;
}): string | null {
  const { provider, model, now, settings, projectId, bridgeBuckets } = input;
  if (!provider || !canRouteAutomatically(provider)) return "provider_unavailable";
  if (settings?.providerInstances?.[provider.instanceId]?.autoFallback === false) {
    return "auto_fallback_disabled";
  }
  if (
    settings &&
    !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
  ) {
    return "project_disabled";
  }
  if (!providerSupportsModel(provider, model)) return "model_unsupported";
  const bucket = findMatchingBridgeBucket(bridgeBuckets, provider, model);
  const codexCreditRollover = provider.driver === "codex" && hasActiveBridgeCreditOverflow(bucket);
  if (!codexCreditRollover && exhaustedUsageWindow(provider, now, model)) {
    return "quota_exhausted";
  }
  const allowLowCostOpenRouter =
    input.allowConfiguredLowCostOpenRouter === true &&
    provider.driver === "opencode" &&
    /^openrouter\/deepseek\//i.test(model);
  if (
    input.disallowMetered !== false &&
    !allowLowCostOpenRouter &&
    isMeteredModelForProvider(provider, model)
  ) {
    return "metered_disallowed";
  }
  if (provider.driver === "opencode") {
    if (!eligibleOpenCodeFallback(model, bucket, now, input.configuredInteractive === true)) {
      return "opencode_fallback_ineligible";
    }
    if (isFreeOpenCodeModel(model) && !bucket && provider.models.length === 0) {
      return "opencode_catalog_empty";
    }
  }
  if (bucket) {
    const bridgeReason = bridgeBucketRejectionReason(bucket, now, input.lane, {
      allowPaidBucket: allowLowCostOpenRouter,
    });
    if (bridgeReason !== null) return bridgeReason;
  }
  if (
    provider.driver === "antigravity" &&
    remainingHeadroomPercent(provider, model, now, bucket) <= 1
  ) {
    return "antigravity_low_headroom";
  }
  return null;
}

export function isUsableFallbackCandidate(input: {
  readonly configuredInteractive?: boolean;
  readonly provider: ServerProvider | undefined;
  readonly model: string;
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly disallowMetered?: boolean | undefined;
  readonly lane?: PoolLane | undefined;
}): boolean {
  return fallbackCandidateRejectionReason(input) === null;
}

function concreteModelForBucket(
  provider: ServerProvider,
  bucket: BridgePoolBucketStatus,
): string | null {
  const availableSlugs = provider.models.map((entry) => entry.slug);
  if (availableSlugs.length === 0) return null;
  for (const raw of bucket.models ?? []) {
    if (availableSlugs.includes(raw)) return raw;
    // Resolve family aliases like `gpt-sol-latest`, `claude-opus-latest`, `gemini-neon-latest`.
    const alias = raw.match(/^([a-z0-9]+)-([a-z0-9]+)-latest$/i);
    if (alias) {
      const [, vendor, family] = alias;
      const match = availableSlugs.find((slug) => {
        const lower = slug.toLowerCase();
        return (
          lower.startsWith(`${vendor!.toLowerCase()}-`) && lower.includes(family!.toLowerCase())
        );
      });
      if (match) return match;
    }
  }
  if (provider.driver === "antigravity") {
    const isGemini = bucket.id.endsWith(":gemini");
    const match = availableSlugs.find((slug) =>
      isGemini ? slug.startsWith("gemini-") : !slug.startsWith("gemini-"),
    );
    if (match) return match;
  }
  return availableSlugs[0] ?? null;
}

function fundingRank(funding: string | null | undefined): number {
  // Prefer already-paid flat-rate subscription tiers (F2 frontier, then F1 workhorse)
  // over F0 rotating free contributor trials (e.g. Iceman) during automatic failover.
  switch (funding) {
    case "F2":
      return 0;
    case "F1":
      return 1;
    case "F0":
      return 2;
    default:
      return 9;
  }
}

function antigravityPool(model: string): "gemini" | "3p" | null {
  if (/^gemini-/i.test(model)) return "gemini";
  if (/^(claude|gpt)-/i.test(model)) return "3p";
  return null;
}

// Zen's `opencode/` free models share one account cap; Go contributor models are funded apart.
const OPENCODE_FREE_FALLBACK_MODELS = [
  "opencode-go/iceman-contributor-free",
  "opencode-go/beam-contributor",
] as const;

/** For jobs that ask for them by name, never an ordinary thread's fallback. */
const NAMED_USE_ONLY = /subq|iceman/i;

function openCodeFreeModelFallback(input: {
  readonly current: ModelSelection;
  readonly provider: ServerProvider;
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly excludedModels?: ReadonlySet<string> | undefined;
  readonly lane?: PoolLane | undefined;
}): string | null {
  const zenCapped = input.current.model.startsWith("opencode/");
  const bridgeModels = seatBuckets(input.bridgeBuckets ?? [], input.provider.instanceId).flatMap(
    (bucket) =>
      bucket.funding === "F0" && !isBridgeBucketUnavailable(bucket, input.now, input.lane)
        ? (bucket.models ?? [])
        : [],
  );
  const preference = (model: string) => {
    const index = (OPENCODE_FREE_FALLBACK_MODELS as readonly string[]).indexOf(model);
    return index < 0 ? OPENCODE_FREE_FALLBACK_MODELS.length : index;
  };
  const candidates = [...new Set([...OPENCODE_FREE_FALLBACK_MODELS, ...bridgeModels])]
    .filter(
      (model) =>
        model !== input.current.model &&
        !NAMED_USE_ONLY.test(model) &&
        !input.excludedModels?.has(model) &&
        !(zenCapped && model.startsWith("opencode/")) &&
        isUsableFallbackCandidate({
          provider: input.provider,
          model,
          now: input.now,
          settings: input.settings,
          projectId: input.projectId,
          bridgeBuckets: input.bridgeBuckets,
          lane: input.lane,
        }),
    )
    .sort(
      (left, right) =>
        Number(left.startsWith("opencode/")) - Number(right.startsWith("opencode/")) ||
        preference(left) - preference(right) ||
        left.localeCompare(right),
    );
  return candidates[0] ?? null;
}

function isFreeOpenCodeBackstop(candidate: { readonly model: string }): boolean {
  return (
    candidate.model.startsWith("opencode/") ||
    (candidate.model.startsWith("opencode-go/") && /-(free|contributor)$/i.test(candidate.model))
  );
}

/**
 * What a turn costs the user, independent of model capability: 0 free, 1 a flat subscription
 * (Antigravity, Codex, Muse, ACP seats), 2 the Claude subscription, whose weekly meter is the
 * scarce one. Antigravity's Claude models bill Google's pool, so they stay class 1.
 */
export function fallbackCostClass(
  provider: Pick<ServerProvider, "driver" | "instanceId"> | undefined,
  selection: { readonly instanceId: string; readonly model: string },
): 0 | 1 | 2 {
  if (provider?.driver === "claudeAgent" || /^claude-/i.test(selection.instanceId)) return 2;
  // The built-in Claude instance, even before its provider has loaded.
  if (provider === undefined && selection.instanceId === "claudeAgent") return 2;
  if (provider?.driver === "acpRegistry" && /(^|[-_])claude([-_]|$)/i.test(selection.instanceId)) {
    return 2;
  }
  if (provider?.driver === "opencode" && isFreeOpenCodeBackstop(selection)) return 0;
  return 1;
}

/**
 * An automatic move never lands on a pricier cost class than the thread left. Claude is reachable
 * only from a thread the user put on Claude, or when the user chose a Claude model as their fallback
 * model; anything else waits or steps sideways/down.
 */
export function isPricierFallback(input: {
  readonly current: ModelSelection;
  readonly currentProvider: Pick<ServerProvider, "driver" | "instanceId"> | undefined;
  readonly candidate: ModelSelection;
  readonly candidateProvider: Pick<ServerProvider, "driver" | "instanceId"> | undefined;
}): boolean {
  return (
    fallbackCostClass(input.candidateProvider, input.candidate) >
    // A prepaid seat costs nothing more per turn than a free model, so free work may move to one.
    Math.max(1, fallbackCostClass(input.currentProvider, input.current))
  );
}

// Astra keeps its model while any account can serve it. After that it may change model, but never
// to a low-cost one such as Ember, whatever the fallback chain or the stall watchdog prefers.
function isAstra(model: string): boolean {
  return /(?:^|[/:_-])astra(?:$|[/:_-])/i.test(model);
}

function isBelowFallbackFloor(current: string, candidate: string): boolean {
  return isAstra(current) && modelFamilyOf(candidate) === "low-cost";
}

const REASONING_OPTION_IDS = new Set(["effort", "reasoningEffort", "thought_level"]);
const REASONING_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultrathink: 6,
};
const HIGH_RANK = 4;

function reasoningRank(value: unknown): number | undefined {
  return typeof value === "string" ? REASONING_RANK[value] : undefined;
}

function isReasoningOption(id: string): boolean {
  return REASONING_OPTION_IDS.has(id);
}

/** The thread's own reasoning level, or undefined when it never chose one. */
function chosenReasoningRank(selection: ModelSelection): number | undefined {
  let rank: number | undefined;
  for (const option of selection.options ?? []) {
    if (!isReasoningOption(option.id)) continue;
    const next = reasoningRank(option.value);
    if (next !== undefined) rank = Math.max(rank ?? 0, next);
  }
  return rank;
}

function reasoningDescriptors(provider: ServerProvider | undefined, model: string) {
  const entry = provider?.models.find((candidate) => candidate.slug === model);
  return (entry?.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
    descriptor.type === "select" &&
    (isReasoningOption(descriptor.id) || descriptor.role === "reasoning")
      ? [descriptor]
      : [],
  );
}

function highestSupportedAtOrBelow(
  supported: readonly string[] | undefined,
  ceiling: number,
): string | undefined {
  if (supported === undefined || supported.length === 0) {
    return Object.entries(REASONING_RANK).find(([, rank]) => rank === ceiling)?.[0];
  }
  let best: { id: string; rank: number } | undefined;
  for (const id of supported) {
    const rank = reasoningRank(id);
    if (rank === undefined || rank > ceiling) continue;
    if (best === undefined || rank > best.rank) best = { id, rank };
  }
  return best?.id;
}

/**
 * A fallback keeps the thread's reasoning level and never raises it: the chain entry's own level
 * (or the target's default) is only a cap. Extra High and Max stay reachable only when the thread
 * itself was already on them; with no recorded level the ceiling is High.
 */
export function boundFallbackReasoning(input: {
  readonly current: ModelSelection;
  readonly selection: ModelSelection;
  readonly provider: ServerProvider | undefined;
}): ModelSelection {
  const chosen = chosenReasoningRank(input.current);
  const descriptors = reasoningDescriptors(input.provider, input.selection.model);
  const supportedFor = (id: string) =>
    descriptors.find((descriptor) => descriptor.id === id)?.options.map((option) => option.id);
  const ceilingFor = (configured: number | undefined) =>
    Math.min(chosen ?? HIGH_RANK, configured ?? Number.MAX_SAFE_INTEGER);

  const reasoningIds = new Set([...REASONING_OPTION_IDS, ...descriptors.map(({ id }) => id)]);
  const options: { id: string; value: string | boolean }[] = [];
  const present = new Set<string>();
  for (const option of input.selection.options ?? []) {
    if (!reasoningIds.has(option.id)) {
      options.push(option);
      continue;
    }
    present.add(option.id);
    const configured = reasoningRank(option.value);
    const ceiling = ceilingFor(configured);
    if (configured !== undefined && configured <= ceiling && chosen === undefined) {
      options.push(option);
      continue;
    }
    // Carry the thread's own level onto the target, capped by the chain entry's level.
    const value = highestSupportedAtOrBelow(supportedFor(option.id), ceiling);
    if (value !== undefined) options.push({ id: option.id, value });
    else if (configured !== undefined && configured <= ceiling) options.push(option);
  }
  // A target with a reasoning control the chain entry left unset would otherwise run at its own
  // default, which can be Extra High.
  for (const descriptor of descriptors) {
    if (present.has(descriptor.id)) continue;
    const defaultId =
      descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
    const defaultRank = reasoningRank(defaultId);
    const ceiling = ceilingFor(undefined);
    if (chosen === undefined && (defaultRank === undefined || defaultRank <= ceiling)) continue;
    const value = highestSupportedAtOrBelow(
      descriptor.options.map((option) => option.id),
      ceiling,
    );
    if (value !== undefined && value !== defaultId) options.push({ id: descriptor.id, value });
  }

  return options.length === 0 && input.selection.options === undefined
    ? input.selection
    : { ...input.selection, options };
}

function boundResolution(
  current: ModelSelection,
  resolution: UsageLimitFallbackResolution | null,
): UsageLimitFallbackResolution | null {
  if (resolution === null) return null;
  return {
    ...resolution,
    selection: boundFallbackReasoning({
      current,
      selection: resolution.selection,
      provider: resolution.provider,
    }),
  };
}

export function resolveUsageLimitFallbackSelectionWithTrace(input: {
  readonly current: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly fallbackSelection?: ModelSelection | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly now: number;
  readonly excludedInstanceIds?: ReadonlySet<string> | undefined;
  /** Models on the current instance already tried in this failover chain. */
  readonly excludedModels?: ReadonlySet<string> | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  /** Lane the fallback dispatch will be admitted on; server-created switches run as batch. */
  readonly lane?: PoolLane | undefined;
  readonly allowSiblingSeats?: boolean | undefined;
  readonly allowBridgeDiscovery?: boolean | undefined;
  readonly preferFreeOpenCode?: boolean | undefined;
  /** The tier the thread was created with, when recorded (server tier intents). */
  readonly tierIntent?: "low-cost" | "workhorse" | "frontier" | undefined;
  /** What already failed in this turn and why. Without it every excluded seat counts as spent. */
  readonly failures?: readonly FailedRoute[] | undefined;
}): {
  readonly resolution: UsageLimitFallbackResolution | null;
  readonly trace: UsageLimitFallbackTrace;
} {
  const lane: PoolLane = input.lane ?? "interactive";
  const skipped: UsageLimitFallbackTraceEntry[] = [];
  const finish = (
    resolution: UsageLimitFallbackResolution | null,
  ): {
    readonly resolution: UsageLimitFallbackResolution | null;
    readonly trace: UsageLimitFallbackTrace;
  } => {
    let bounded = boundResolution(input.current, resolution);
    // Last line of defense for every tier: never a pricier cost class than the thread left.
    if (
      bounded !== null &&
      isPricierFallback({
        current: input.current,
        currentProvider,
        candidate: bounded.selection,
        candidateProvider: bounded.provider,
      })
    ) {
      skipped.push({
        instanceId: bounded.selection.instanceId,
        model: bounded.selection.model,
        tier: bounded.tier,
        reason: "pricier_tier",
      });
      bounded = null;
    }
    const trace: UsageLimitFallbackTrace = {
      origin: input.current,
      lane,
      selectedTier: bounded?.tier ?? null,
      selected: bounded?.selection ?? null,
      skipped,
    };
    return {
      resolution: bounded === null ? null : { ...bounded, trace },
      trace,
    };
  };
  const excluded = new Set<string>(input.excludedInstanceIds);
  excluded.add(input.current.instanceId);
  // The Zen free-model cap is shared by every `opencode/` model, so once one tripped (now or earlier
  // in this chain) the rest of that family is out and only the Go models remain worth trying.
  const zenCapped =
    input.current.model.startsWith("opencode/") ||
    [...(input.excludedModels ?? [])].some((model) => model.startsWith("opencode/"));
  const currentProvider = input.providers.find(
    (entry) => entry.instanceId === input.current.instanceId,
  );
  // A picked model is kept: only another account that lists it may take the turn.
  const picked = input.current.pinned === true;
  // A fallback never introduces frontier: a frontier thread may stay frontier (same-model seats)
  // or step down; every other thread is capped at workhorse. A T3 thread does not record the tier
  // it was assigned, and cheap children often run a workhorse-tier task on a free model, so a
  // low-cost origin may step up to workhorse but never past it.
  // A recorded tier wins: work created below frontier never falls back onto frontier, even if
  // its model was later switched up without a reason.
  const ceilingFamily: "workhorse" | "frontier" =
    input.tierIntent !== undefined
      ? input.tierIntent === "frontier"
        ? "frontier"
        : "workhorse"
      : modelFamilyOf(input.current.model) === "frontier"
        ? "frontier"
        : "workhorse";

  const failures: readonly FailedRoute[] =
    input.failures ??
    [...excluded].flatMap((instanceId): readonly FailedRoute[] =>
      instanceId === input.current.instanceId
        ? [input.current.model, ...(input.excludedModels ?? [])].map((model) => ({
            instanceId,
            model,
            scope: "quota",
          }))
        : [{ instanceId, model: input.current.model, scope: "route" }],
    );
  const alreadyFailed = (candidate: ServerProvider, model: string) =>
    failures.some((failed) =>
      sharesFailure(
        failed,
        input.providers.find((entry) => entry.instanceId === failed.instanceId),
        candidate,
        model,
      ),
    );

  /**
   * The chain the pool worked out from this reading, best route first. The checks below are floors:
   * they only ever drop a route, so no ranking can reach past them.
   */
  const pickFromChain = (): UsageLimitFallbackResolution | null => {
    const own = modelFamilyOf(input.current.model);
    // Its own tier, then the tiers below, then (for low-cost work only) one step up.
    const families: readonly ModelFamily[] =
      ceilingFamily === "frontier" && own === "frontier"
        ? ["frontier", "workhorse", "low-cost"]
        : own === "low-cost"
          ? ["low-cost", "workhorse"]
          : ["workhorse", "low-cost"];
    const routes = (input.bridgeBuckets ?? [])
      .flatMap((bucket) => (bucket.routes ?? []).map((route) => ({ bucket, route })))
      .filter(({ route }) => families.includes(route.family))
      .sort(
        (left, right) =>
          Number(left.route.unproven === true) - Number(right.route.unproven === true) ||
          // A model of the thread's own tier before a weaker one the pool happens to rank higher.
          families.indexOf(modelFamilyOf(left.route.model)) -
            families.indexOf(modelFamilyOf(right.route.model)) ||
          families.indexOf(left.route.family) - families.indexOf(right.route.family) ||
          left.route.rank - right.route.rank,
      );
    for (const { bucket, route } of routes) {
      const provider = input.providers.find(
        (entry) => entry.instanceId === route.providerInstanceId,
      );
      const model =
        provider !== undefined && /-latest$/i.test(route.model)
          ? concreteModelForBucket(provider, { ...bucket, models: [route.model] })
          : route.model;
      const skip = (reason: string) =>
        skipped.push({
          instanceId: route.providerInstanceId,
          model: model ?? route.model,
          tier: "chain",
          reason,
        });
      if (provider === undefined || model === null) {
        skip("provider_missing");
        continue;
      }
      const selection: ModelSelection = {
        instanceId: provider.instanceId,
        model,
        ...(route.options === undefined ? {} : { options: route.options }),
      };
      if (alreadyFailed(provider, model)) {
        skip("same_failure");
      } else if (isAboveModelFamily(model, ceilingFamily)) {
        skip("above_tier");
      } else if (isBelowFallbackFloor(input.current.model, model)) {
        skip("below_tier");
      } else if (
        upstreamFamily(model) === "claude" &&
        upstreamFamily(input.current.model) !== "claude"
      ) {
        // Whoever bills it: Antigravity carries Claude too, and only a Claude thread may reach it.
        skip("claude_only_from_claude");
      } else if (
        isPricierFallback({
          current: input.current,
          currentProvider,
          candidate: selection,
          candidateProvider: provider,
        })
      ) {
        skip("pricier_tier");
      } else if (/^cline-pass\//i.test(model) && modelFamilyOf(model) !== "low-cost") {
        skip("cline_pass_cheap_only");
      } else if (NAMED_USE_ONLY.test(model)) {
        skip("named_use_only");
      } else {
        const reason = fallbackCandidateRejectionReason({
          provider,
          model,
          now: input.now,
          settings: input.settings,
          projectId: input.projectId,
          // The pool names the bucket, which a harness carrying several accounts cannot be matched to.
          bridgeBuckets:
            route.unproven === true
              ? undefined
              : [{ ...bucket, providerInstanceId: provider.instanceId }],
          lane: input.lane,
        });
        if (reason === null) return { selection, tier: "chain", provider };
        skip(reason);
      }
    }
    return null;
  };

  // Build ordered configured candidates with non-free subscription entries ahead of auto-injected free OpenCode backstops.
  const rawConfigured: ModelSelection[] = [];
  const seenKeys = new Set<string>();
  for (const candidate of [
    ...(input.settings?.fallbackModelSelections ?? []),
    ...(input.fallbackSelection ? [input.fallbackSelection] : []),
    ...(input.settings?.fallbackModelSelection ? [input.settings.fallbackModelSelection] : []),
  ]) {
    const key = `${candidate.instanceId}\u0000${candidate.model}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    rawConfigured.push(candidate);
  }
  const paidConfigured = rawConfigured.filter((c) => !isFreeOpenCodeBackstop(c));
  const freeConfigured = rawConfigured.filter((c) => isFreeOpenCodeBackstop(c));

  const pickConfigured = (list: readonly ModelSelection[]): UsageLimitFallbackResolution | null => {
    const usable: Array<{
      readonly index: number;
      readonly selection: ModelSelection;
      readonly provider: ServerProvider;
      readonly paidTier: number;
      readonly remaining: number;
      readonly known: boolean;
    }> = [];
    for (const [index, candidate] of list.entries()) {
      const provider = input.providers.find((entry) => entry.instanceId === candidate.instanceId);
      if (provider === undefined) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: candidate.model,
          tier: "configured",
          reason: "provider_missing",
        });
        continue;
      }
      if (excluded.has(candidate.instanceId)) {
        // A Zen cap is model-scoped: the Go models on the capped instance stay eligible, each once.
        // Antigravity meters Gemini and 3P (Claude/GPT) in separate pools, so a 3P limit on an
        // account still leaves its Gemini pool (and vice versa) eligible once.
        // OpenCode routes distinct upstream providers by model prefix (opencode-go/, commandcode/,
        // openrouter/, opencode/), each with its own quota pool.
        // Any other refusal took the whole instance out for this incident.
        const goModelStillUntried =
          zenCapped &&
          provider.driver === "opencode" &&
          !candidate.model.startsWith("opencode/") &&
          candidate.model !== input.current.model &&
          input.excludedModels?.has(candidate.model) !== true;
        const candOcPrefix =
          provider.driver === "opencode" && candidate.model.includes("/")
            ? candidate.model.slice(0, candidate.model.indexOf("/")).toLowerCase()
            : null;
        const currOcPrefix =
          provider.driver === "opencode" &&
          candidate.instanceId === input.current.instanceId &&
          input.current.model.includes("/")
            ? input.current.model.slice(0, input.current.model.indexOf("/")).toLowerCase()
            : null;
        const openCodeOtherPrefixUntried =
          candOcPrefix !== null &&
          currOcPrefix !== null &&
          candOcPrefix !== currOcPrefix &&
          candidate.model !== input.current.model &&
          input.excludedModels?.has(candidate.model) !== true &&
          ![...(input.excludedModels ?? [])].some(
            (tried) =>
              tried.includes("/") &&
              tried.slice(0, tried.indexOf("/")).toLowerCase() === candOcPrefix,
          );
        const candidateAgPool =
          provider.driver === "antigravity" ? antigravityPool(candidate.model) : null;
        const currentAgPool =
          provider.driver === "antigravity" && candidate.instanceId === input.current.instanceId
            ? antigravityPool(input.current.model)
            : null;
        const antigravityOtherPoolUntried =
          candidateAgPool !== null &&
          currentAgPool !== null &&
          candidateAgPool !== currentAgPool &&
          candidate.model !== input.current.model &&
          input.excludedModels?.has(candidate.model) !== true &&
          ![...(input.excludedModels ?? [])].some(
            (tried) => antigravityPool(tried) === candidateAgPool,
          );
        if (!goModelStillUntried && !openCodeOtherPrefixUntried && !antigravityOtherPoolUntried) {
          skipped.push({
            instanceId: candidate.instanceId,
            model: candidate.model,
            tier: "configured",
            reason: "excluded_instance",
          });
          continue;
        }
      }
      // Cost ceiling: never onto a pricier cost class (Claude only from a Claude thread).
      if (
        isPricierFallback({
          current: input.current,
          currentProvider,
          candidate,
          candidateProvider: provider,
        })
      ) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: candidate.model,
          tier: "configured",
          reason: "pricier_tier",
        });
        continue;
      }
      // Tier ceiling: a fallback never climbs above the failing thread's model family.
      if (isAboveModelFamily(candidate.model, ceilingFamily)) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: candidate.model,
          tier: "configured",
          reason: "above_tier",
        });
        continue;
      }
      if (isBelowFallbackFloor(input.current.model, candidate.model)) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: candidate.model,
          tier: "configured",
          reason: "below_tier",
        });
        continue;
      }
      const allowConfiguredLowCostOpenRouter =
        provider.driver === "opencode" && /^openrouter\/deepseek\//i.test(candidate.model);
      const reason = fallbackCandidateRejectionReason({
        provider,
        model: candidate.model,
        configuredInteractive: input.lane === "interactive",
        now: input.now,
        settings: input.settings,
        projectId: input.projectId,
        bridgeBuckets: input.bridgeBuckets,
        allowConfiguredLowCostOpenRouter,
        lane: input.lane,
      });
      if (reason !== null) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: candidate.model,
          tier: "configured",
          reason,
        });
        continue;
      }
      const bucket = findMatchingBridgeBucket(input.bridgeBuckets, provider, candidate.model);
      const paidTier = bucket && isPaidBridgeBucket(bucket) ? 1 : 0;
      const headroom = usageHeadroom(provider, candidate.model, input.now, bucket);
      usable.push({
        index,
        selection: candidate,
        provider,
        paidTier,
        remaining: headroom.percent,
        known: headroom.known,
      });
    }
    if (usable.length === 0) return null;
    usable.sort((left, right) => {
      if (left.paidTier !== right.paidTier) return left.paidTier - right.paidTier;
      if (left.known && right.known && right.remaining !== left.remaining) {
        return right.remaining - left.remaining;
      }
      return left.index - right.index;
    });
    const best = usable[0]!;
    return { selection: best.selection, tier: "configured", provider: best.provider };
  };

  // The user's own choice: a Claude model picked as the fallback model (`fallbackModelSelection`)
  // is where limited work goes, ahead of sibling seats and with its configured options. Only that
  // field opts in. The chain list and bridge discovery stay behind the cost ceiling, so rewriting
  // the chain cannot move work onto Claude. Delegated stall reroutes keep their free lanes.
  const chosen = input.settings?.fallbackModelSelection ?? null;
  if (
    !picked &&
    chosen !== null &&
    input.preferFreeOpenCode !== true &&
    !excluded.has(chosen.instanceId)
  ) {
    const provider = input.providers.find((entry) => entry.instanceId === chosen.instanceId);
    if (
      provider !== undefined &&
      fallbackCostClass(provider, chosen) === 2 &&
      !isAboveModelFamily(chosen.model, ceilingFamily) &&
      fallbackCandidateRejectionReason({
        provider,
        model: chosen.model,
        configuredInteractive: input.lane === "interactive",
        now: input.now,
        settings: input.settings,
        projectId: input.projectId,
        bridgeBuckets: input.bridgeBuckets,
        lane: input.lane,
      }) === null
    ) {
      // Returned directly: `finish` would apply the cost ceiling and the inherited effort cap.
      const trace: UsageLimitFallbackTrace = {
        origin: input.current,
        lane,
        selectedTier: "configured",
        selected: chosen,
        skipped,
      };
      return { resolution: { selection: chosen, tier: "configured", provider, trace }, trace };
    }
  }

  // Tier 0 (opt-in): Prefer free OpenCode lanes with capacity first (e.g. delegated stall reroutes).
  if (!picked && !isAstra(input.current.model) && input.preferFreeOpenCode === true) {
    const freeOpenCode = resolveFreeOpenCodeFallback({
      providers: input.providers,
      settings: input.settings,
      projectId: input.projectId,
      now: input.now,
      excluded,
      bridgeBuckets: input.bridgeBuckets,
      lane: input.lane,
    });
    if (freeOpenCode !== null) {
      return finish(freeOpenCode);
    }
  }

  // Tier 1: Healthy sibling seats for the exact same driver & model (the leftover that disappears
  // first, as the pool ranks it, then highest headroom, breaking ties by the user's explicit fallbackModelSelections order before instanceId).
  // Staying on the same model across a healthy sibling seat beats cross-provider or free-model downgrades
  // while strictly respecting excludedInstanceIds so no seat is retried within the same incident.
  // A sibling seat keeps the current model, so it is only a fallback when that model is within
  // the tier ceiling (a thread created below frontier never keeps a frontier model this way).
  if (
    input.allowSiblingSeats !== false &&
    currentProvider !== undefined &&
    (picked || !isAboveModelFamily(input.current.model, ceilingFamily))
  ) {
    const siblingProviders = input.providers.filter(
      (candidate) =>
        candidate.driver === currentProvider.driver &&
        // Agents behind one protocol are different harnesses, so each must list the model itself.
        (candidate.driver !== "acpRegistry" ||
          candidate.models.some((entry) => entry.slug === input.current.model)),
    );
    const usableSiblings: Array<{
      readonly provider: ServerProvider;
      readonly remaining: number;
      readonly rank: number;
    }> = [];
    for (const candidate of siblingProviders) {
      if (excluded.has(candidate.instanceId)) {
        if (candidate.instanceId !== input.current.instanceId) {
          skipped.push({
            instanceId: candidate.instanceId,
            model: input.current.model,
            tier: "sibling",
            reason: "excluded_instance",
          });
        }
        continue;
      }
      if (alreadyFailed(candidate, input.current.model)) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: input.current.model,
          tier: "sibling",
          reason: "same_failure",
        });
        continue;
      }
      const reason = fallbackCandidateRejectionReason({
        provider: candidate,
        model: input.current.model,
        now: input.now,
        settings: input.settings,
        projectId: input.projectId,
        bridgeBuckets: input.bridgeBuckets,
        lane: input.lane,
      });
      if (reason !== null) {
        skipped.push({
          instanceId: candidate.instanceId,
          model: input.current.model,
          tier: "sibling",
          reason,
        });
        continue;
      }
      usableSiblings.push({
        provider: candidate,
        rank:
          spendRank(input.bridgeBuckets, candidate, input.current.model) ?? Number.MAX_SAFE_INTEGER,
        remaining: remainingHeadroomPercent(
          candidate,
          input.current.model,
          input.now,
          findMatchingBridgeBucket(input.bridgeBuckets, candidate, input.current.model),
        ),
      });
    }
    const configuredOrder = new Map<string, number>();
    for (const [idx, candidate] of rawConfigured.entries()) {
      if (candidate.model === input.current.model && !configuredOrder.has(candidate.instanceId)) {
        configuredOrder.set(candidate.instanceId, idx);
      }
    }
    usableSiblings.sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (right.remaining !== left.remaining) return right.remaining - left.remaining;
      const leftRank = configuredOrder.get(left.provider.instanceId) ?? Number.MAX_SAFE_INTEGER;
      const rightRank = configuredOrder.get(right.provider.instanceId) ?? Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return left.provider.instanceId.localeCompare(right.provider.instanceId);
    });
    const bestSibling = usableSiblings[0];
    if (bestSibling !== undefined) {
      return finish({
        selection: {
          instanceId: bestSibling.provider.instanceId,
          model: input.current.model,
          ...(input.current.options === undefined ? {} : { options: input.current.options }),
          ...(picked ? { pinned: true } : {}),
        },
        tier: "sibling",
        provider: bestSibling.provider,
      });
    }
  }

  if (picked) return finish(null);

  // Tier 2: The chain computed for this turn. With one, no stored list is read.
  if (
    input.allowBridgeDiscovery !== false &&
    input.bridgeBuckets?.some((bucket) => (bucket.routes?.length ?? 0) > 0)
  ) {
    return finish(pickFromChain());
  }

  // Tier 2a: An OpenCode Zen cap leaves other free models on the same instance usable. A refusal of the
  // whole account (the pool's own denial) does not, so only a Zen cap earns these extra tries.
  if (currentProvider?.driver === "opencode" && zenCapped) {
    const model = openCodeFreeModelFallback({
      current: input.current,
      provider: currentProvider,
      now: input.now,
      settings: input.settings,
      projectId: input.projectId,
      bridgeBuckets: input.bridgeBuckets,
      lane: input.lane,
      excludedModels: input.excludedModels,
    });
    if (model !== null) {
      return finish({
        selection: { instanceId: currentProvider.instanceId, model },
        tier: "sibling",
        provider: currentProvider,
      });
    }
  }

  // Tier 2b: Ordered configured subscription/non-free fallbacks.
  const paidConfiguredMatch = pickConfigured(paidConfigured);
  if (paidConfiguredMatch !== null) return finish(paidConfiguredMatch);

  // Tier 2c: Free OpenCode backstops from fallbackModelSelections (tried only after sibling & subscription tiers).
  const freeConfiguredMatch = pickConfigured(freeConfigured);
  if (freeConfiguredMatch !== null) return finish(freeConfiguredMatch);

  // Tier 3: Live bridge subscription-only backstop (F0/F1/F2 only, strictly zero F3 paid APIs).
  if (
    input.allowBridgeDiscovery !== false &&
    input.bridgeBuckets &&
    input.bridgeBuckets.length > 0
  ) {
    const discovered = input.bridgeBuckets
      .flatMap((bucket) => {
        if (!bucket.providerInstanceId || excluded.has(bucket.providerInstanceId)) return [];
        if (bucket.funding == null || !NON_PAID_FUNDING_TIERS.has(bucket.funding)) return [];
        const bridgeReason = bridgeBucketRejectionReason(bucket, input.now, input.lane);
        if (bridgeReason !== null) {
          skipped.push({
            instanceId: bucket.providerInstanceId,
            model: bucket.models?.[0] ?? bucket.id,
            tier: "bridge",
            reason: bridgeReason,
          });
          return [];
        }
        const provider = input.providers.find(
          (entry) => entry.instanceId === bucket.providerInstanceId,
        );
        if (!provider || !SUBSCRIPTION_FALLBACK_DRIVERS.has(provider.driver)) return [];
        const model = concreteModelForBucket(provider, bucket);
        if (model === null) return [];
        if (isAboveModelFamily(model, ceilingFamily)) {
          skipped.push({
            instanceId: provider.instanceId,
            model,
            tier: "bridge",
            reason: "above_tier",
          });
          return [];
        }
        if (isBelowFallbackFloor(input.current.model, model)) {
          skipped.push({
            instanceId: provider.instanceId,
            model,
            tier: "bridge",
            reason: "below_tier",
          });
          return [];
        }
        if (
          isPricierFallback({
            current: input.current,
            currentProvider,
            candidate: { instanceId: provider.instanceId, model },
            candidateProvider: provider,
          })
        ) {
          skipped.push({
            instanceId: provider.instanceId,
            model,
            tier: "bridge",
            reason: "pricier_tier",
          });
          return [];
        }
        const reason = fallbackCandidateRejectionReason({
          provider,
          model,
          now: input.now,
          settings: input.settings,
          projectId: input.projectId,
          bridgeBuckets: input.bridgeBuckets,
          lane: input.lane,
        });
        if (reason !== null) {
          skipped.push({
            instanceId: provider.instanceId,
            model,
            tier: "bridge",
            reason,
          });
          return [];
        }
        return [
          {
            provider,
            selection: { instanceId: provider.instanceId, model } satisfies ModelSelection,
            fundingOrder: fundingRank(bucket.funding),
            trialRank: bucket.id.startsWith("trial:") ? 1 : 0,
            remaining: remainingHeadroomPercent(provider, model, input.now, bucket),
          },
        ];
      })
      .sort(
        (left, right) =>
          left.fundingOrder - right.fundingOrder ||
          left.trialRank - right.trialRank ||
          right.remaining - left.remaining ||
          left.provider.instanceId.localeCompare(right.provider.instanceId),
      );
    const bestDiscovered = discovered[0];
    if (bestDiscovered !== undefined) {
      return finish({
        selection: bestDiscovered.selection,
        tier: "bridge",
        provider: bestDiscovered.provider,
      });
    }
  }

  return finish(null);
}

export function resolveUsageLimitFallbackSelection(input: {
  readonly current: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly fallbackSelection?: ModelSelection | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly now: number;
  readonly excludedInstanceIds?: ReadonlySet<string> | undefined;
  /** Models on the current instance already tried in this failover chain. */
  readonly excludedModels?: ReadonlySet<string> | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  /** Lane the fallback dispatch will be admitted on; server-created switches run as batch. */
  readonly lane?: PoolLane | undefined;
  readonly allowSiblingSeats?: boolean | undefined;
  readonly allowBridgeDiscovery?: boolean | undefined;
  readonly preferFreeOpenCode?: boolean | undefined;
}): UsageLimitFallbackResolution | null {
  return resolveUsageLimitFallbackSelectionWithTrace(input).resolution;
}

export function isPrimaryModelSelectionRecovered(input: {
  readonly selection: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly minHeadroomPercent?: number | undefined;
  /** Its key, sign-in or setup changed after it refused, which is the evidence an unmetered route gives. */
  readonly repaired?: boolean | undefined;
}): boolean {
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (
    provider === undefined ||
    !isUsableFallbackCandidate({
      provider,
      model: input.selection.model,
      now: input.now,
      settings: input.settings,
      projectId: input.projectId,
      bridgeBuckets: input.bridgeBuckets,
    })
  ) {
    return false;
  }
  const bucket = findMatchingBridgeBucket(input.bridgeBuckets, provider, input.selection.model);
  const headroom = usageHeadroom(provider, input.selection.model, input.now, bucket);
  // Returning is a bet that the next turn will run. With no window reading at all, only a bridge
  // bucket that is open and unblocked is evidence for it.
  if (!headroom.known && !(bucket !== undefined && bucket.status === "available")) {
    return input.repaired === true;
  }
  // Every applicable window must have room: a free session window does not make up for an empty
  // weekly or monthly one, and returning to such a seat fails the next turn and falls back again.
  return headroom.percent >= (input.minHeadroomPercent ?? 5);
}

/** True when the account behind `selection` is known to refuse a turn sent now. */
export function isSeatDown(input: {
  readonly selection: ModelSelection;
  readonly provider: ServerProvider | undefined;
  readonly now: number;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}): boolean {
  const { selection, provider, now } = input;
  if (provider === undefined) return false;
  if (!canRouteAutomatically(provider)) return true;
  const bucket = findMatchingBridgeBucket(input.bridgeBuckets, provider, selection.model);
  const rollover = provider.driver === "codex" && hasActiveBridgeCreditOverflow(bucket);
  if (!rollover && exhaustedUsageWindow(provider, now, selection.model) !== undefined) return true;
  // A wallet is the user's to spend; only a wall or a hold makes any other bucket unusable.
  return (
    bucket !== undefined && !isPaidBridgeBucket(bucket) && isBridgeBucketUnavailable(bucket, now)
  );
}

/** The account here that can run this exact model now, or null. What one machine tells another. */
export function liveSeatForModel(input: {
  readonly selection: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettings;
  readonly now: number;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  /** Nobody picked this model, so this machine's best route may stand in for it. */
  readonly orBest?: boolean | undefined;
}): ModelSelection | null {
  const { selection, providers, now, bridgeBuckets } = input;
  const own = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (
    own !== undefined &&
    own.models.some((entry) => entry.slug === selection.model) &&
    isUsableFallbackCandidate({
      provider: own,
      model: selection.model,
      now,
      settings: input.settings,
      bridgeBuckets,
    })
  ) {
    return { ...selection, pinned: true };
  }
  const resolve = (pinned: boolean) =>
    resolveUsageLimitFallbackSelection({
      current: {
        instanceId: selection.instanceId,
        model: selection.model,
        ...(pinned ? { pinned } : {}),
      },
      providers,
      settings: input.settings,
      now,
      bridgeBuckets,
    })?.selection ?? null;
  return resolve(true) ?? (input.orBest === true ? resolve(false) : null);
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null | undefined;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || selection.pinned === true) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const bridgeBucket = provider
    ? findMatchingBridgeBucket(input.bridgeBuckets, provider, selection.model)
    : undefined;
  const codexCreditRollover =
    provider?.driver === "codex" && hasActiveBridgeCreditOverflow(bridgeBucket);
  const window = codexCreditRollover
    ? undefined
    : exhaustedUsageWindow(provider, input.now, selection.model);
  const bridgeExhausted =
    bridgeBucket !== undefined && isBridgeBucketUnavailable(bridgeBucket, input.now);
  const antigravityNearEmpty =
    input.settings?.autoFallbackLimitedThreads === true &&
    provider?.driver === "antigravity" &&
    remainingHeadroomPercent(provider, selection.model, input.now, bridgeBucket) <= 1;
  if (
    !provider ||
    (canRouteAutomatically(provider) && !window && !bridgeExhausted && !antigravityNearEmpty)
  )
    return unchanged;
  // The server starts the turn on a live route and remembers this model as the thread's own.
  // Naming the stand-in here would make it the thread's own instead. A switched-off default has
  // nothing to come back to.
  if (
    input.settings?.autoFallbackLimitedThreads === true &&
    input.settings.quotaWaitQueue !== true &&
    provider.enabled
  )
    return unchanged;

  const hasChainOrAutoFallback =
    input.settings?.autoFallbackLimitedThreads === true ||
    (input.settings?.fallbackModelSelections?.length ?? 0) > 0;
  if (hasChainOrAutoFallback) {
    const resolved = resolveUsageLimitFallbackSelection({
      current: selection,
      providers: input.providers,
      settings: input.settings,
      fallbackSelection: input.fallbackSelection,
      projectId: input.projectId,
      now: input.now,
      bridgeBuckets: input.bridgeBuckets,
      allowSiblingSeats: true,
      allowBridgeDiscovery: input.settings?.autoFallbackLimitedThreads === true,
    });
    if (resolved !== null) {
      return {
        selection: resolved.selection,
        fallback: { provider, resetsAt: window?.resetsAt ?? bridgeBucket?.resetAt ?? null },
      };
    }
    return unchanged;
  }

  if (
    !input.fallbackSelection ||
    isBelowFallbackFloor(selection.model, input.fallbackSelection.model)
  ) {
    return unchanged;
  }
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !isUsableFallbackCandidate({
      provider: fallback,
      model: input.fallbackSelection.model,
      now: input.now,
      settings: input.settings,
      projectId: input.projectId,
      bridgeBuckets: input.bridgeBuckets,
    })
  )
    return unchanged;
  return {
    selection: boundFallbackReasoning({
      current: selection,
      selection: input.fallbackSelection,
      provider: fallback,
    }),
    fallback: { provider, resetsAt: window?.resetsAt ?? bridgeBucket?.resetAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T3 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function providersWithLimits(providers: readonly ServerProvider[]): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerProvider["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        const key = `${provider.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: provider.driver,
          message: existing?.message ?? provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  /** The instance `displayName` came from; merged reports can span several. Absent for hub names. */
  readonly namedBy?:
    | { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId }
    | undefined;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

const HTTP_QUOTA_STATUS_RANK: Readonly<Record<string, number>> = {
  live: 5,
  observed: 4,
  estimated: 3,
  stale: 2,
  unreachable: 1,
  unknown: 0,
};

type HttpQuotaAccountSnapshot = NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];
type HttpQuotaWindowSnapshot = HttpQuotaAccountSnapshot["windows"][number];

function canonicalHttpWindowKey(window: HttpQuotaWindowSnapshot): string {
  const rawId = window.id.trim().toLowerCase();
  const isGrant =
    rawId.includes("grant") ||
    rawId.includes("promo") ||
    (window.unit?.toLowerCase() === "usd" && Boolean(window.resetsAt));
  if (isGrant && window.resetsAt) {
    const expDay = /^\d{4}-\d{2}-\d{2}/.test(window.resetsAt)
      ? window.resetsAt.slice(0, 10)
      : "none";
    return `${rawId}@${expDay}`;
  }
  return rawId;
}

function httpWindowQualityRank(window: HttpQuotaWindowSnapshot): number {
  const statusRank = HTTP_QUOTA_STATUS_RANK[window.status ?? "live"] ?? 3;
  const measured = window.hasPercent !== false && Number.isFinite(window.usedPercent) ? 1 : 0;
  return statusRank * 2 + measured;
}

function mergeHttpQuotaWindow(
  previous: HttpQuotaWindowSnapshot,
  next: HttpQuotaWindowSnapshot,
): HttpQuotaWindowSnapshot {
  const prevRank = httpWindowQualityRank(previous);
  const nextRank = httpWindowQualityRank(next);
  let winner = previous;
  let fallback = next;
  if (nextRank > prevRank) {
    winner = next;
    fallback = previous;
  } else if (nextRank === prevRank) {
    // Compare genuine window observation timestamps so a duplicate copy on a second machine
    // with a newer wrapper checkedAt never makes an old reading appear current.
    const prevTs = previous.lastRefreshedAt ? Date.parse(previous.lastRefreshedAt) : Number.NaN;
    const nextTs = next.lastRefreshedAt ? Date.parse(next.lastRefreshedAt) : Number.NaN;
    const nextIsStrictlyFresher =
      Number.isFinite(nextTs) && (!Number.isFinite(prevTs) || nextTs > prevTs);
    if (nextIsStrictlyFresher) {
      winner = next;
      fallback = previous;
    }
  }
  return {
    ...fallback,
    ...winner,
    ...(winner.resetsAt !== undefined
      ? { resetsAt: winner.resetsAt }
      : fallback.resetsAt !== undefined
        ? { resetsAt: fallback.resetsAt }
        : {}),
    ...(winner.valueText !== undefined
      ? { valueText: winner.valueText }
      : fallback.valueText !== undefined
        ? { valueText: fallback.valueText }
        : {}),
    ...(winner.unit !== undefined
      ? { unit: winner.unit }
      : fallback.unit !== undefined
        ? { unit: fallback.unit }
        : {}),
    ...(winner.basis !== undefined
      ? { basis: winner.basis }
      : fallback.basis !== undefined
        ? { basis: fallback.basis }
        : {}),
    ...(winner.window !== undefined
      ? { window: winner.window }
      : fallback.window !== undefined
        ? { window: fallback.window }
        : {}),
    ...(winner.accountLabel !== undefined
      ? { accountLabel: winner.accountLabel }
      : fallback.accountLabel !== undefined
        ? { accountLabel: fallback.accountLabel }
        : {}),
    ...(winner.lastRefreshedAt !== undefined
      ? { lastRefreshedAt: winner.lastRefreshedAt }
      : fallback.lastRefreshedAt !== undefined
        ? { lastRefreshedAt: fallback.lastRefreshedAt }
        : {}),
  };
}

function mergeHttpQuotaAccounts(
  previousAccounts: readonly HttpQuotaAccountSnapshot[],
  nextAccounts: readonly HttpQuotaAccountSnapshot[],
): HttpQuotaAccountSnapshot[] {
  const byAccountId = new Map<string, HttpQuotaAccountSnapshot>();
  for (const account of [...previousAccounts, ...nextAccounts]) {
    const existing = byAccountId.get(account.id);
    if (!existing) {
      byAccountId.set(account.id, account);
      continue;
    }
    const windowsByKey = new Map<string, HttpQuotaWindowSnapshot>();
    for (const w of existing.windows) {
      windowsByKey.set(canonicalHttpWindowKey(w), w);
    }
    for (const w of account.windows) {
      const key = canonicalHttpWindowKey(w);
      const prevW = windowsByKey.get(key);
      windowsByKey.set(key, prevW ? mergeHttpQuotaWindow(prevW, w) : w);
    }
    byAccountId.set(account.id, {
      ...existing,
      ...account,
      label: account.label || existing.label,
      windows: [...windowsByKey.values()],
    });
  }
  return [...byAccountId.values()];
}

function mergePoolModelBreakdowns(
  previous: UsageLimitSourceSnapshot["poolModelBreakdown"],
  next: UsageLimitSourceSnapshot["poolModelBreakdown"],
): UsageLimitSourceSnapshot["poolModelBreakdown"] {
  if (!previous?.length) return next;
  if (!next?.length) return previous;
  const byDriver = new Map<
    string,
    NonNullable<UsageLimitSourceSnapshot["poolModelBreakdown"]>[number]
  >();
  for (const entry of [...previous, ...next]) {
    const seen = byDriver.get(entry.driver);
    if (!seen) {
      byDriver.set(entry.driver, entry);
      continue;
    }
    const prevMs = seen.lastRefreshedAt ? Date.parse(seen.lastRefreshedAt) : Number.NaN;
    const nextMs = entry.lastRefreshedAt ? Date.parse(entry.lastRefreshedAt) : Number.NaN;
    const nextHasMore = seen.models.length === 0 && entry.models.length > 0;
    const nextFresher =
      entry.models.length > 0 &&
      Number.isFinite(nextMs) &&
      (!Number.isFinite(prevMs) || nextMs > prevMs);
    if (nextHasMore || nextFresher) {
      byDriver.set(entry.driver, entry);
    }
  }
  return [...byDriver.values()];
}

function mergeInactiveAudits(
  previous: UsageLimitSourceSnapshot["inactiveAudit"],
  next: UsageLimitSourceSnapshot["inactiveAudit"],
): UsageLimitSourceSnapshot["inactiveAudit"] {
  if (!previous) return next;
  if (!next) return previous;
  const prevMs = previous.generatedAt ? Date.parse(previous.generatedAt) : Number.NaN;
  const nextMs = next.generatedAt ? Date.parse(next.generatedAt) : Number.NaN;
  if (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) return next;
  return previous;
}

function sharesQuotaAccounts(
  left: UsageLimitSourceSnapshot,
  right: UsageLimitSourceSnapshot,
): boolean {
  const leftIds = new Set((left.quotaAccounts ?? []).map((account) => account.id));
  if (leftIds.size === 0) return false;
  return (right.quotaAccounts ?? []).some((account) => leftIds.has(account.id));
}

function mergeHttpQuotaSource(
  previous: UsageLimitSourceSnapshot,
  next: UsageLimitSourceSnapshot,
): UsageLimitSourceSnapshot {
  const prevHasAccounts = (previous.quotaAccounts?.length ?? 0) > 0;
  const nextHasAccounts = (next.quotaAccounts?.length ?? 0) > 0;
  const poolModelBreakdown = mergePoolModelBreakdowns(
    previous.poolModelBreakdown,
    next.poolModelBreakdown,
  );
  const inactiveAudit = mergeInactiveAudits(previous.inactiveAudit, next.inactiveAudit);
  if (prevHasAccounts && !nextHasAccounts) {
    return {
      ...previous,
      ...(poolModelBreakdown?.length ? { poolModelBreakdown } : {}),
      ...(inactiveAudit ? { inactiveAudit } : {}),
    };
  }
  if (nextHasAccounts && !prevHasAccounts) {
    return {
      ...next,
      ...(poolModelBreakdown?.length ? { poolModelBreakdown } : {}),
      ...(inactiveAudit ? { inactiveAudit } : {}),
    };
  }
  const prevTs = Date.parse(previous.checkedAt);
  const nextTs = Date.parse(next.checkedAt);
  const nextIsFresher = Number.isFinite(nextTs) && (!Number.isFinite(prevTs) || nextTs > prevTs);
  const fresher = nextIsFresher ? next : previous;
  const older = nextIsFresher ? previous : next;
  if (!prevHasAccounts && !nextHasAccounts) return fresher;
  const mergedAccounts = mergeHttpQuotaAccounts(
    older.quotaAccounts ?? [],
    fresher.quotaAccounts ?? [],
  );
  return {
    ...fresher,
    quotaAccounts: mergedAccounts,
    ...(poolModelBreakdown?.length ? { poolModelBreakdown } : {}),
    ...(inactiveAudit ? { inactiveAudit } : {}),
  };
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    { source: UsageLimitSourceSnapshot; environmentLabels: Set<string> }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "http" || (!source.quotaAccounts?.length && !source.error)) continue;
      const candidateKey = hubIdentity(environmentId, source);
      let key = candidateKey;
      if (!sources.has(key) && candidateKey === `${environmentId}:${source.id}`) {
        // Multiple machines often run identical loopback quota bridges (e.g. 127.0.0.1:8790/quota)
        // exposing the same estate-wide accounts; unify them instead of repeating per machine.
        for (const [existingKey, existing] of sources) {
          if (existing.source.id !== source.id) continue;
          const eitherErrored =
            !existing.source.quotaAccounts?.length || !source.quotaAccounts?.length;
          if (
            sharesQuotaAccounts(existing.source, source) ||
            (eitherErrored && existing.source.label === source.label)
          ) {
            key = existingKey;
            break;
          }
        }
      }
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const merged = seen ? mergeHttpQuotaSource(seen.source, source) : source;
      sources.set(key, { source: merged, environmentLabels });
    }
  }
  return [...sources].map(([key, { source, environmentLabels }]) => ({
    ...source,
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const isDriverName = (name: string | null) =>
      name?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase();
    const { displayName, namedBy } =
      [previous, next].find(
        (account) => account.displayName && !isDriverName(account.displayName),
      ) ?? (previous.displayName === null ? next : previous);
    accounts.set(key, {
      ...previous,
      displayName: hubEmail && isDriverName(displayName) ? null : displayName,
      namedBy,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      merge(nativeRowKey(resolveKey, environmentId, provider), {
        key: `${environmentId}:${provider.instanceId}`,
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        namedBy: { environmentId, instanceId: provider.instanceId },
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  // Older servers separate the family with a dot. The primary family now omits its name.
  const label = window.label.trim().toLowerCase();
  const labelGroup = label.match(/^(.+?)(?: · .+| session| weekly)$/)?.[1]?.trim();
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase();
  const key =
    idPrefix ?? (labelGroup !== "antigravity" ? labelGroup : null) ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    label === "session" ||
    label === "weekly" ||
    label.startsWith("gemini ") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key: idPrefix ?? "gemini" };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    label.startsWith("claude and gpt ") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key: idPrefix ?? "3p" };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex primary/secondary ids name slots; its individual credit cap is a separate allowance.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" && window.id !== "individual"
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

const DEFAULT_LIMIT_NOTICE_COPY = {
  needsUsageAccess: () => "Allow usage access to show this agent's limits.",
  unsupported: () => "This account has no subscription limits.",
  probeFailed: () => "Could not read limits.",
  noLimitsReported: () => "No limits reported.",
  unreadProviders: (source: string, providers: string) =>
    `${source}: No Codex, Claude, or Grok accounts. Skipped ${providers}.`,
  noAccountsReported: (source: string) => `${source}: No accounts reported.`,
};

type LimitNoticeCopy = typeof DEFAULT_LIMIT_NOTICE_COPY;

export function limitsNotice(
  limits: ServerProviderUsageLimits,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): string | null {
  if (limits.needsUsageAccess) {
    return copy.needsUsageAccess();
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? copy.unsupported();
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? copy.probeFailed();
  }
  return limits.windows.length === 0 ? copy.noLimitsReported() : null;
}

export function collectLimitNotices(
  presentations: LimitPresentations,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
  shownInline?: ReadonlySet<ServerProvider>,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  const healthyHttpSources = collectHttpQuotaSources(presentations).filter(
    (source) => (source.quotaAccounts?.length ?? 0) > 0,
  );
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (shownInline?.has(provider)) continue;
      const limits = provider.usageLimits;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message || limits.externalUsage)
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, copy) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (
        source.kind === "http" &&
        healthyHttpSources.some(
          (healthy) => healthy.id === source.id && healthy.label.endsWith(source.label),
        ) &&
        (source.error || !(source.quotaAccounts?.length ?? 0))
      ) {
        continue;
      }
      if (source.error) {
        notices.add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        notices.add(
          copy.unreadProviders(
            label(environmentLabel, source.label),
            source.unreadProviders.join(", "),
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        notices.add(copy.noAccountsReported(label(environmentLabel, source.label)));
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, copy);
        notices.add(`${label(environmentLabel, source.label)} · ${name}: ${notice}`);
      }
    }
  }
  return [...notices];
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (!drivers.has(provider.driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { provider, limits: provider.usageLimits };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

/** Check only the selected model's binding bucket. Other models may have independent windows. */
export function intervalCapacity(input: {
  current: ModelSelection;
  providers: readonly ServerProvider[];
  settings: ServerSettings;
  projectId?: ProjectId;
  bridgeBuckets: readonly BridgePoolBucketStatus[];
  now: number;
}) {
  const provider = input.providers.find((entry) => entry.instanceId === input.current.instanceId);
  const bucket =
    provider && findMatchingBridgeBucket(input.bridgeBuckets, provider, input.current.model);
  if (bucket?.remainingPercent !== 0) return null;
  if (input.settings.autoFallbackLimitedThreads) {
    const alternate = resolveUsageLimitFallbackSelection({ ...input, lane: "batch" });
    if (alternate) return { selection: alternate.selection };
  }
  const reset = Date.parse(bucket.resetAt ?? "");
  return reset > input.now ? { resumeAt: new Date(reset).toISOString() } : null;
}

/**
 * Seats that can run exactly the chosen model and options inside the chosen budget: the same
 * driver on another account. Used by the quota wait queue; anything else would spend a different
 * subscription.
 */
export function compatibleQuotaRoutes(input: {
  readonly chosen: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly now: number;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}): ReadonlyArray<{
  readonly selection: ModelSelection;
  readonly bucketId: string | undefined;
  readonly headroomPercent: number | null;
}> {
  const origin = input.providers.find((entry) => entry.instanceId === input.chosen.instanceId);
  if (origin === undefined) return [];
  return input.providers.flatMap((provider) => {
    if (provider.instanceId === origin.instanceId || provider.driver !== origin.driver) return [];
    if (
      !isUsableFallbackCandidate({
        provider,
        model: input.chosen.model,
        now: input.now,
        settings: input.settings,
        projectId: input.projectId,
        bridgeBuckets: input.bridgeBuckets,
        lane: "batch",
      })
    ) {
      return [];
    }
    const bucket = findMatchingBridgeBucket(input.bridgeBuckets, provider, input.chosen.model);
    const usage = usageHeadroom(provider, input.chosen.model, input.now, bucket);
    return [
      {
        selection: { ...input.chosen, instanceId: provider.instanceId },
        bucketId: bucket?.id,
        headroomPercent: usage.known ? usage.percent : null,
      },
    ];
  });
}

/** The pool bucket a selection draws on, when the bridge knows it. */
export function quotaBucketIdFor(input: {
  readonly selection: ModelSelection;
  readonly providers: readonly ServerProvider[];
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}): string | undefined {
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  return provider === undefined
    ? undefined
    : findMatchingBridgeBucket(input.bridgeBuckets, provider, input.selection.model)?.id;
}

export function providerRouteLabel(
  provider: ServerProvider,
  model: ServerProviderModel | undefined,
) {
  const backend = model?.subProvider ?? model?.slug.split("/").slice(0, -1).join("/");
  const account = provider.auth.email ?? provider.auth.label;
  const providerName = provider.displayName ?? provider.instanceId;
  return [...new Set([providerName, backend, account].filter(Boolean))].join(" / ");
}

export function reviewedMoveModel(providers: readonly ServerProvider[], selection: ModelSelection) {
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  const model = provider?.models.find(({ slug }) => slug === selection.model);
  if (
    !provider?.enabled ||
    !provider.installed ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.auth.status === "unauthenticated" ||
    provider.availability === "unavailable" ||
    !model ||
    model.isLegacy ||
    provider.subProviders?.some(
      (backend) => backend.name === model.subProvider && backend.unavailableReason !== undefined,
    )
  )
    return null;
  const label = providerRouteLabel(provider, model);
  const account = JSON.stringify([
    label,
    provider.driver,
    provider.auth.email,
    provider.auth.label,
    provider.auth.profileId,
    provider.auth.workspaceId,
    provider.auth.endpoint,
  ]);
  return { account, label, model };
}

/** Use the host's configured DeepSeek route first, with the catalogued free route as a safe default. */
export function resolveDeepSeekRoute(
  providers: readonly ServerProvider[],
  settings: ServerSettings,
  projectId: ProjectId | null,
  now: number,
) {
  const defaults = resolveProjectSettings(settings, projectId).settings;
  const candidates = [
    defaults.defaultModelSelection,
    ...(defaults.fallbackModelSelections ?? []),
    defaults.fallbackModelSelection,
    defaults.textGenerationModelSelection,
  ];
  for (const selection of candidates) {
    if (!selection || !/(?:^|\/)deepseek-v[\w.-]+flash/i.test(selection.model)) continue;
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    if (
      !provider?.enabled ||
      !provider.installed ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.auth.status === "unauthenticated"
    )
      continue;
    const model = provider.models.find(
      (entry) => entry.slug === selection.model && !entry.isLegacy,
    );
    if (!model) continue;
    if (
      !isUsableFallbackCandidate({
        provider,
        model: model.slug,
        now,
        settings,
        projectId,
        configuredInteractive: true,
      })
    )
      continue;
    return { selection: { ...selection, pinned: true as const }, provider, model };
  }
  return null;
}
