import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ReviewedThreadMove } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadMoveSource } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { resolveProjectSettings } from "./projectSettings.ts";

/** Regenerable build, dependency, and cache directories skipped on move and never treated as local ties. */
export const REGENERABLE_IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  ".expo",
  "Pods",
  ".cache",
  ".vite-plus",
  "DerivedData",
  ".turbo",
  "__pycache__",
  ".DS_Store",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
  "coverage",
  ".parcel-cache",
  ".nuxt",
  ".svelte-kit",
]);

/** Return true when an ignored path is regenerable build/cache state rather than real local config. */
export function isRegenerableIgnoredPath(relPath: string): boolean {
  const cleaned = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (cleaned === "") return true;
  return cleaned.split("/").some((segment) => REGENERABLE_IGNORED_SEGMENTS.has(segment));
}

/** Rewrite absolute checkout paths from a source host (e.g. macOS) to repo-relative paths. */
export function normalizeRepoRelativeText(
  text: string,
  sourceRoot: string | null | undefined,
): string {
  if (!sourceRoot || !text) return text;
  const trimmed = sourceRoot.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") return text;
  // Replace exact `<sourceRoot>/` occurrences first, leaving bare references repo-relative (".").
  return text.split(`${trimmed}/`).join("");
}
import {
  type BridgePoolBucketStatus,
  fallbackCandidateRejectionReason,
  findMatchingBridgeBucket,
  isPaidBridgeBucket,
  providerRouteLabel,
  resolveDeepSeekRoute,
  reviewedMoveModel,
} from "./usageLimits.ts";

export type WorkModelPreference = "default" | "deepseek" | "opus-low";

export interface PlacementPressureThresholds {
  readonly starvedLoadPerCpu: number;
  readonly starvedCommitP95Ms: number;
  readonly starvedConsecutiveWindows: number;
  readonly starvedDiskFreeBytes: number;
  readonly starvedDiskFreePct: number;
  readonly recoverLoadPerCpu: number;
  readonly recoverCommitP95Ms: number;
  readonly recoverConsecutiveWindows: number;
  readonly recoverDiskFreeBytes: number;
  readonly recoverDiskFreePct: number;
}

export interface PlacementPolicy {
  readonly schema: string;
  readonly authority: {
    readonly role: string;
    readonly environmentId: string | null;
    readonly url: string | null;
    readonly timeoutMs: number;
    readonly decisionTtlMs: number;
  };
  readonly preferredHome: {
    readonly environmentId: string | null;
    readonly label: string;
    readonly projectKind: "scratch" | "project";
    readonly modelPreference: WorkModelPreference;
    readonly effort: string;
  };
  readonly heldPatterns: ReadonlyArray<string>;
  readonly billingBoundaries: {
    readonly denyFreeDowngradePrefixes: ReadonlyArray<string>;
    readonly freeModelSuffix: string;
    readonly denyApiCreditModels: ReadonlyArray<string>;
    readonly denyApiCreditInstancePatterns: ReadonlyArray<string>;
    readonly connectorParityDrivers: ReadonlyArray<string>;
  };
  readonly cloudOverflow?: {
    readonly environmentId: string | null;
    readonly repositories: ReadonlyArray<string>;
    readonly maxActiveTurns: number | null;
  };
  readonly pressureThresholds: PlacementPressureThresholds;
}

/**
 * Neutral empty schema defaults used only when no policy file is present on disk.
 * Personal preferences, holds, and calibrated thresholds live in
 * ~/.config/estate/placement-policy.json and ~/.config/estate/limits.json.
 */
export const DEFAULT_EMPTY_POLICY: PlacementPolicy = {
  schema: "estate-placement-policy/v1",
  authority: {
    role: "local",
    environmentId: null,
    url: null,
    timeoutMs: 3000,
    decisionTtlMs: 30_000,
  },
  preferredHome: {
    environmentId: null,
    label: "local",
    projectKind: "project",
    modelPreference: "default",
    effort: "low",
  },
  heldPatterns: [],
  billingBoundaries: {
    denyFreeDowngradePrefixes: [],
    freeModelSuffix: "-free",
    denyApiCreditModels: [],
    denyApiCreditInstancePatterns: [],
    connectorParityDrivers: [],
  },
  pressureThresholds: {
    starvedLoadPerCpu: Number.POSITIVE_INFINITY,
    starvedCommitP95Ms: Number.POSITIVE_INFINITY,
    starvedConsecutiveWindows: Number.MAX_SAFE_INTEGER,
    starvedDiskFreeBytes: 0,
    starvedDiskFreePct: 0,
    recoverLoadPerCpu: Number.POSITIVE_INFINITY,
    recoverCommitP95Ms: Number.POSITIVE_INFINITY,
    recoverConsecutiveWindows: 1,
    recoverDiskFreeBytes: 0,
    recoverDiskFreePct: 0,
  },
};

function asStringArray(value: unknown): ReadonlyArray<string> {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Combine ~/.config/estate/placement-policy.json with active holds from
 * ~/.config/estate/limits.json so holds and preferences stay in one data record.
 */
export function mergePolicyWithLimits(rawPolicy: unknown, rawLimits: unknown): PlacementPolicy {
  const p =
    rawPolicy && typeof rawPolicy === "object" ? (rawPolicy as Record<string, unknown>) : {};
  const auth =
    p.authority && typeof p.authority === "object" ? (p.authority as Record<string, unknown>) : {};
  const home =
    p.preferredHome && typeof p.preferredHome === "object"
      ? (p.preferredHome as Record<string, unknown>)
      : {};
  const bb =
    p.billingBoundaries && typeof p.billingBoundaries === "object"
      ? (p.billingBoundaries as Record<string, unknown>)
      : {};
  const pt =
    p.pressureThresholds && typeof p.pressureThresholds === "object"
      ? (p.pressureThresholds as Record<string, unknown>)
      : {};

  const heldLimitIds = new Set(asStringArray(p.heldLimitIds));
  const apiLimitIds = new Set(asStringArray(bb.denyApiCreditLimitIds));
  const heldPatterns = [...asStringArray(p.heldPatterns)];
  const denyApiCreditModels = [...asStringArray(bb.denyApiCreditModels)];

  const limitsList =
    rawLimits &&
    typeof rawLimits === "object" &&
    Array.isArray((rawLimits as Record<string, unknown>).limits)
      ? ((rawLimits as Record<string, unknown>).limits as ReadonlyArray<unknown>)
      : [];
  for (const item of limitsList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : "";
    if (entry.status === "retired" || entry.active === false) continue;
    const matchPatterns = Array.isArray(entry.match)
      ? entry.match
      : Array.isArray(entry.patterns)
        ? entry.patterns
        : [];
    if (heldLimitIds.has(id) && matchPatterns.length > 0) {
      for (const pat of matchPatterns) {
        if (typeof pat === "string" && pat.trim() && !heldPatterns.includes(pat)) {
          heldPatterns.push(pat);
        }
      }
    }
    if (apiLimitIds.has(id) && denyApiCreditModels.length === 0) {
      denyApiCreditModels.push("opus", "fable");
    }
  }

  const rawPref = home.modelPreference;
  const modelPreference: WorkModelPreference =
    rawPref === "deepseek" || rawPref === "opus-low" ? rawPref : "default";

  const overflow =
    p.cloudOverflow && typeof p.cloudOverflow === "object"
      ? (p.cloudOverflow as Record<string, unknown>)
      : null;
  const maxActiveTurns = overflow?.maxActiveTurns;
  return {
    ...(overflow === null
      ? {}
      : {
          cloudOverflow: {
            environmentId:
              typeof overflow.environmentId === "string" ? overflow.environmentId : null,
            repositories: asStringArray(overflow.repositories),
            maxActiveTurns:
              typeof maxActiveTurns === "number" &&
              Number.isSafeInteger(maxActiveTurns) &&
              maxActiveTurns > 0
                ? maxActiveTurns
                : null,
          },
        }),
    schema: typeof p.schema === "string" ? p.schema : DEFAULT_EMPTY_POLICY.schema,
    authority: {
      role: typeof auth.role === "string" ? auth.role : DEFAULT_EMPTY_POLICY.authority.role,
      environmentId: typeof auth.environmentId === "string" ? auth.environmentId : null,
      url: typeof auth.url === "string" ? auth.url : null,
      timeoutMs: asNumber(auth.timeoutMs, DEFAULT_EMPTY_POLICY.authority.timeoutMs),
      decisionTtlMs: asNumber(auth.decisionTtlMs, DEFAULT_EMPTY_POLICY.authority.decisionTtlMs),
    },
    preferredHome: {
      environmentId: typeof home.environmentId === "string" ? home.environmentId : null,
      label: typeof home.label === "string" ? home.label : DEFAULT_EMPTY_POLICY.preferredHome.label,
      projectKind: home.projectKind === "scratch" ? "scratch" : "project",
      modelPreference,
      effort: typeof home.effort === "string" ? home.effort : "low",
    },
    heldPatterns,
    billingBoundaries: {
      denyFreeDowngradePrefixes: asStringArray(bb.denyFreeDowngradePrefixes),
      freeModelSuffix: typeof bb.freeModelSuffix === "string" ? bb.freeModelSuffix : "-free",
      denyApiCreditModels,
      denyApiCreditInstancePatterns: asStringArray(bb.denyApiCreditInstancePatterns),
      connectorParityDrivers: asStringArray(bb.connectorParityDrivers),
    },
    pressureThresholds: {
      starvedLoadPerCpu: asNumber(
        pt.starvedLoadPerCpu,
        DEFAULT_EMPTY_POLICY.pressureThresholds.starvedLoadPerCpu,
      ),
      starvedCommitP95Ms: asNumber(
        pt.starvedCommitP95Ms,
        DEFAULT_EMPTY_POLICY.pressureThresholds.starvedCommitP95Ms,
      ),
      starvedConsecutiveWindows: asNumber(
        pt.starvedConsecutiveWindows,
        DEFAULT_EMPTY_POLICY.pressureThresholds.starvedConsecutiveWindows,
      ),
      starvedDiskFreeBytes: asNumber(
        pt.starvedDiskFreeBytes,
        DEFAULT_EMPTY_POLICY.pressureThresholds.starvedDiskFreeBytes,
      ),
      starvedDiskFreePct: asNumber(
        pt.starvedDiskFreePct,
        DEFAULT_EMPTY_POLICY.pressureThresholds.starvedDiskFreePct,
      ),
      recoverLoadPerCpu: asNumber(
        pt.recoverLoadPerCpu,
        DEFAULT_EMPTY_POLICY.pressureThresholds.recoverLoadPerCpu,
      ),
      recoverCommitP95Ms: asNumber(
        pt.recoverCommitP95Ms,
        DEFAULT_EMPTY_POLICY.pressureThresholds.recoverCommitP95Ms,
      ),
      recoverConsecutiveWindows: asNumber(
        pt.recoverConsecutiveWindows,
        DEFAULT_EMPTY_POLICY.pressureThresholds.recoverConsecutiveWindows,
      ),
      recoverDiskFreeBytes: asNumber(
        pt.recoverDiskFreeBytes,
        DEFAULT_EMPTY_POLICY.pressureThresholds.recoverDiskFreeBytes,
      ),
      recoverDiskFreePct: asNumber(
        pt.recoverDiskFreePct,
        DEFAULT_EMPTY_POLICY.pressureThresholds.recoverDiskFreePct,
      ),
    },
  };
}

export interface HostHealthSample {
  readonly loadPerCpu?: number | null | undefined;
  readonly load5PerCpu?: number | null | undefined;
  readonly commitP95Ms?: number | null | undefined;
  readonly diskFreeBytes?: number | null | undefined;
  readonly diskFreePct?: number | null | undefined;
  readonly consecutiveHotWindows?: number | undefined;
  readonly consecutiveHealthyWindows?: number | undefined;
  readonly wasStarved?: boolean | undefined;
}

export interface HostPressureAssessment {
  readonly starved: boolean;
  readonly reason: string | null;
}

/**
 * Evaluate sustained host pressure with hysteresis using thresholds from PlacementPolicy.
 */
export function evaluateHostPressure(
  health: HostHealthSample | null | undefined,
  policy: PlacementPolicy = DEFAULT_EMPTY_POLICY,
): HostPressureAssessment {
  if (!health) return { starved: false, reason: null };
  const t = policy.pressureThresholds;
  const diskBytesLow =
    health.diskFreeBytes != null && health.diskFreeBytes < t.starvedDiskFreeBytes;
  const diskPctLow = health.diskFreePct != null && health.diskFreePct < t.starvedDiskFreePct;
  const cpuSqlHot =
    health.loadPerCpu != null &&
    health.commitP95Ms != null &&
    health.loadPerCpu >= t.starvedLoadPerCpu &&
    health.commitP95Ms >= t.starvedCommitP95Ms;
  const hotStreak = health.consecutiveHotWindows ?? (cpuSqlHot ? 1 : 0);
  const sustainedCpuHot =
    health.loadPerCpu != null &&
    health.load5PerCpu != null &&
    Math.min(health.loadPerCpu, health.load5PerCpu) >= t.starvedLoadPerCpu &&
    t.starvedConsecutiveWindows <= 2;

  if (diskBytesLow || diskPctLow) {
    const gib =
      health.diskFreeBytes != null ? `${(health.diskFreeBytes / 1024 ** 3).toFixed(1)} GiB` : null;
    const pct = health.diskFreePct != null ? `${health.diskFreePct.toFixed(1)}%` : null;
    const detail = [gib, pct].filter(Boolean).join(" / ");
    return { starved: true, reason: `low disk space (${detail} free)` };
  }
  if (cpuSqlHot && hotStreak >= t.starvedConsecutiveWindows) {
    return {
      starved: true,
      reason: `sustained CPU and database pressure (load/cpu ${health.loadPerCpu!.toFixed(1)}, commit p95 ${Math.round(health.commitP95Ms!)}ms)`,
    };
  }
  if (sustainedCpuHot) {
    return { starved: true, reason: "sustained CPU pressure over 1 and 5 minutes" };
  }
  if (health.wasStarved) {
    const diskRecovered =
      (health.diskFreeBytes == null || health.diskFreeBytes >= t.recoverDiskFreeBytes) &&
      (health.diskFreePct == null || health.diskFreePct >= t.recoverDiskFreePct);
    const cpuRecovered =
      health.loadPerCpu != null &&
      health.loadPerCpu < t.recoverLoadPerCpu &&
      (health.load5PerCpu == null || health.load5PerCpu < t.recoverLoadPerCpu) &&
      (health.commitP95Ms == null || health.commitP95Ms < t.recoverCommitP95Ms);
    const healthyStreak = health.consecutiveHealthyWindows ?? (health.load5PerCpu != null ? 2 : 0);
    if (diskRecovered && cpuRecovered && healthyStreak >= t.recoverConsecutiveWindows) {
      return { starved: false, reason: null };
    }
    return { starved: true, reason: "recovering from sustained pressure" };
  }
  return { starved: false, reason: null };
}

export interface WorkPlacementHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly draining?: boolean | undefined;
  readonly health?: HostHealthSample | null | undefined;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettings | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly connectorHubKey?: string | null | undefined;
}

export interface WorkPlacementProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: string | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly archived?: boolean | undefined;
}

export interface WorkLaunchRoute {
  readonly selection: ModelSelection;
  readonly provider: ServerProvider;
  readonly modelName: string;
  readonly label: string;
  readonly account: string;
}

export type WorkLaunchDecision =
  | {
      readonly ok: true;
      readonly host: WorkPlacementHost;
      readonly project: WorkPlacementProject;
      readonly route: WorkLaunchRoute;
      readonly reason: string;
      readonly hydrateRepo?: boolean | undefined;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface WorkMovePeerOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projectId: ProjectId | null;
  readonly reason: string | null;
  readonly projectSelectionRequired?: boolean | undefined;
  readonly connected?: boolean | undefined;
  readonly draining?: boolean | undefined;
  readonly health?: HostHealthSample | null | undefined;
  readonly providers: readonly ServerProvider[];
  readonly settings?: ServerSettings | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly connectorHubKey?: string | null | undefined;
}

export type WorkAutomaticMoveDecision =
  | {
      readonly action: "stay";
      readonly reason: string;
    }
  | {
      readonly action: "switch_seat";
      readonly providerInstanceId: ProviderInstanceId;
      readonly modelSelection: ModelSelection;
      readonly label: string;
      readonly startCleanSession: true;
      readonly reason: string;
    }
  | {
      readonly action: "tied";
      readonly reason: string;
    }
  | {
      readonly action: "waiting";
      readonly reason: string;
    }
  | {
      readonly action: "move";
      readonly targetEnvironmentId: EnvironmentId;
      readonly targetLabel: string;
      readonly targetProjectId: ProjectId;
      readonly reviewedMove: ReviewedThreadMove;
      readonly reason: string;
    };

function matchesAnyPattern(value: string, patterns: ReadonlyArray<string>): boolean {
  for (const raw of patterns) {
    try {
      if (new RegExp(raw, "i").test(value)) return true;
    } catch {
      if (value.toLowerCase().includes(raw.toLowerCase())) return true;
    }
  }
  return false;
}

/** Explicit holds come from PlacementPolicy (loaded from ~/.config/estate/limits.json). */
export function isHeldProviderInstance(
  provider: Pick<ServerProvider, "instanceId" | "displayName" | "auth">,
  policy: PlacementPolicy = DEFAULT_EMPTY_POLICY,
): boolean {
  if (policy.heldPatterns.length === 0) return false;
  const candidates = [
    provider.instanceId,
    provider.displayName ?? "",
    provider.auth.email ?? "",
    provider.auth.label ?? "",
  ];
  return candidates.some((value) => matchesAnyPattern(value, policy.heldPatterns));
}

function isClaudeModelOrDriver(provider: Pick<ServerProvider, "driver">, model: string): boolean {
  return provider.driver === "claudeAgent" || /(?:^|\/)claude[-/]/i.test(model);
}

function isPaidApiCreditSeat(
  provider: ServerProvider,
  model: string,
  bridgeBuckets: readonly BridgePoolBucketStatus[] | undefined,
  policy: PlacementPolicy,
): boolean {
  const bucket = findMatchingBridgeBucket(bridgeBuckets, provider, model);
  if (bucket && isPaidBridgeBucket(bucket)) return true;
  if (
    matchesAnyPattern(provider.instanceId, policy.billingBoundaries.denyApiCreditInstancePatterns)
  ) {
    return true;
  }
  return false;
}

/**
 * Policy-driven hard billing-tier boundaries.
 */
export function preservesBillingTier(input: {
  readonly sourceProvider: ServerProvider | undefined;
  readonly sourceModel: string;
  readonly candidateProvider: ServerProvider;
  readonly candidateModel: string;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly policy?: PlacementPolicy | undefined;
}): boolean {
  const { sourceProvider, sourceModel, candidateProvider, candidateModel, bridgeBuckets } = input;
  const policy = input.policy ?? DEFAULT_EMPTY_POLICY;
  if (isHeldProviderInstance(candidateProvider, policy)) return false;

  const lowerSource = sourceModel.toLowerCase();
  const lowerCand = candidateModel.toLowerCase();
  const sourceWasRestrictedPaid = policy.billingBoundaries.denyFreeDowngradePrefixes.some((p) =>
    lowerSource.startsWith(p.toLowerCase()),
  );
  if (
    sourceWasRestrictedPaid &&
    policy.billingBoundaries.freeModelSuffix &&
    lowerCand.endsWith(policy.billingBoundaries.freeModelSuffix.toLowerCase())
  ) {
    return false;
  }

  const candidateIsClaude = isClaudeModelOrDriver(candidateProvider, candidateModel);
  const sourceIsClaude =
    (sourceProvider ? isClaudeModelOrDriver(sourceProvider, sourceModel) : false) ||
    /(?:^|\/)claude[-/]/i.test(sourceModel);
  if (sourceIsClaude && !candidateIsClaude) return false;

  const modelDeniesApi = policy.billingBoundaries.denyApiCreditModels.some((token) =>
    lowerCand.includes(token.toLowerCase()),
  );
  if (
    candidateIsClaude &&
    (modelDeniesApi || sourceIsClaude) &&
    isPaidApiCreditSeat(candidateProvider, candidateModel, bridgeBuckets, policy)
  ) {
    return false;
  }
  return true;
}

/**
 * Connector parity check: drivers listed in policy.billingBoundaries.connectorParityDrivers
 * require matching hub keys when either host reports one.
 */
export function hasConnectorParity(
  sourceHubKey: string | null | undefined,
  candidateHubKey: string | null | undefined,
  requiresParity: boolean,
): boolean {
  if (!requiresParity) return true;
  if (!sourceHubKey && !candidateHubKey) return true;
  return Boolean(sourceHubKey && candidateHubKey && sourceHubKey === candidateHubKey);
}

function projectIdentityKey(project: WorkPlacementProject): string {
  if (project.isScratch) return "scratch";
  if (project.repositoryIdentity?.trim()) {
    return `repo:${project.repositoryIdentity.trim().toLowerCase()}`;
  }
  return `title:${project.title.trim().toLowerCase()}`;
}

function isUsableRouteOnHost(input: {
  readonly provider: ServerProvider;
  readonly selection: ModelSelection;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly policy: PlacementPolicy;
  readonly now: number;
}): WorkLaunchRoute | null {
  const { provider, selection, settings, projectId, bridgeBuckets, policy, now } = input;
  if (isHeldProviderInstance(provider, policy)) return null;
  if (isPaidApiCreditSeat(provider, selection.model, bridgeBuckets, policy)) return null;
  const reviewed = reviewedMoveModel([provider], selection);
  if (!reviewed) return null;
  const rejection = fallbackCandidateRejectionReason({
    provider,
    model: reviewed.model.slug,
    now,
    settings,
    projectId,
    bridgeBuckets,
    configuredInteractive: true,
    disallowMetered: true,
  });
  if (rejection !== null) return null;
  return {
    selection: { ...selection, pinned: true },
    provider,
    modelName: reviewed.model.name,
    label: reviewed.label,
    account: reviewed.account,
  };
}

function resolveOpusLowOnHost(input: {
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly policy: PlacementPolicy;
  readonly now: number;
}): WorkLaunchRoute | null {
  const { providers, settings, projectId, bridgeBuckets, policy, now } = input;
  const byInstance = new Map(providers.map((p) => [p.instanceId, p]));
  const orderedIds: string[] = [];
  for (const bucket of bridgeBuckets ?? []) {
    for (const route of bucket.routes ?? []) {
      if (
        route.family === "frontier" &&
        /opus/i.test(route.model) &&
        !orderedIds.includes(route.providerInstanceId)
      ) {
        orderedIds.push(route.providerInstanceId);
      }
    }
  }
  const defaultId = resolveProjectSettings(settings, projectId).settings.defaultModelSelection
    ?.instanceId;
  if (defaultId && !orderedIds.includes(defaultId)) orderedIds.unshift(defaultId);
  for (const provider of providers) {
    if (provider.driver === "claudeAgent" && !orderedIds.includes(provider.instanceId)) {
      orderedIds.push(provider.instanceId);
    }
  }
  for (const instanceId of orderedIds) {
    const provider = byInstance.get(instanceId as ProviderInstanceId);
    if (!provider || provider.driver !== "claudeAgent") continue;
    const opus = provider.models.find(
      (model) => !model.isLegacy && /claude-opus/i.test(model.slug),
    );
    if (!opus) continue;
    const route = isUsableRouteOnHost({
      provider,
      selection: {
        instanceId: provider.instanceId,
        model: opus.slug,
        options: [{ id: "effort", value: policy.preferredHome.effort }],
        pinned: false,
      },
      settings,
      projectId,
      bridgeBuckets,
      policy,
      now,
    });
    if (route) {
      return {
        ...route,
        selection: { ...route.selection, pinned: false },
      };
    }
  }
  return null;
}

function routeForPreference(input: {
  readonly preference: WorkModelPreference;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly policy: PlacementPolicy;
  readonly now: number;
}): WorkLaunchRoute | null {
  const { preference, providers, settings, projectId, bridgeBuckets, policy, now } = input;
  const eligibleProviders = providers.filter(
    (provider) => !isHeldProviderInstance(provider, policy),
  );
  if (preference === "opus-low") {
    return resolveOpusLowOnHost({
      providers: eligibleProviders,
      settings,
      projectId,
      bridgeBuckets,
      policy,
      now,
    });
  }
  if (preference === "deepseek") {
    const resolved = resolveDeepSeekRoute(eligibleProviders, settings, projectId, now);
    if (!resolved) return null;
    return isUsableRouteOnHost({
      provider: resolved.provider,
      selection: resolved.selection,
      settings,
      projectId,
      bridgeBuckets,
      policy,
      now,
    });
  }
  const defaults = resolveProjectSettings(settings, projectId).settings;
  const selection = defaults.defaultModelSelection;
  if (!selection) return null;
  const provider = eligibleProviders.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return null;
  return isUsableRouteOnHost({
    provider,
    selection,
    settings,
    projectId,
    bridgeBuckets,
    policy,
    now,
  });
}

/**
 * Single policy-driven launch placement decision used by EstatePlacementService.
 */
export function pickWorkLaunchHost(input: {
  readonly anchorProject: WorkPlacementProject;
  readonly projects: readonly WorkPlacementProject[];
  readonly hosts: readonly WorkPlacementHost[];
  readonly preference: WorkModelPreference;
  readonly preferredHostId?: EnvironmentId | null | undefined;
  readonly policy?: PlacementPolicy | undefined;
  readonly now: number;
}): WorkLaunchDecision {
  const { anchorProject, projects, hosts, preference, preferredHostId, now } = input;
  const policy = input.policy ?? DEFAULT_EMPTY_POLICY;
  const anchorKey = projectIdentityKey(anchorProject);
  const matchingProjects = projects.filter(
    (project) =>
      project.archived !== true &&
      (projectIdentityKey(project) === anchorKey ||
        (project.environmentId === anchorProject.environmentId &&
          project.projectId === anchorProject.projectId)),
  );
  const hostById = new Map(hosts.map((host) => [host.environmentId, host]));
  const eligible: Array<{
    readonly host: WorkPlacementHost;
    readonly project: WorkPlacementProject;
    readonly route: WorkLaunchRoute;
  }> = [];
  const skipReasons: string[] = [];

  for (const project of matchingProjects) {
    const host = hostById.get(project.environmentId);
    if (!host) continue;
    if (!host.connected) {
      skipReasons.push(`${host.label}: offline`);
      continue;
    }
    if (host.draining) {
      skipReasons.push(`${host.label}: restarting for an update`);
      continue;
    }
    const pressure = evaluateHostPressure(host.health, policy);
    if (pressure.starved) {
      skipReasons.push(`${host.label}: ${pressure.reason}`);
      continue;
    }
    if (!host.settings) {
      skipReasons.push(`${host.label}: settings unavailable`);
      continue;
    }
    const route = routeForPreference({
      preference,
      providers: host.providers,
      settings: host.settings,
      projectId: project.projectId,
      bridgeBuckets: host.bridgeBuckets,
      policy,
      now,
    });
    if (!route) {
      const label =
        preference === "deepseek"
          ? "DeepSeek"
          : preference === "opus-low"
            ? `Opus (${policy.preferredHome.effort})`
            : "the default model";
      skipReasons.push(`${host.label}: ${label} unavailable or out of headroom`);
      continue;
    }
    eligible.push({ host, project, route });
  }

  if (eligible.length === 0 && anchorProject.repositoryIdentity?.trim()) {
    // Allow new project threads to land on a healthy host without the repo yet (read-only hydrate).
    const matchedEnvIds = new Set(matchingProjects.map((project) => project.environmentId));
    for (const host of hosts) {
      if (matchedEnvIds.has(host.environmentId)) continue;
      if (!host.connected || host.draining) continue;
      if (evaluateHostPressure(host.health, policy).starved) continue;
      if (!host.settings) continue;
      const route = routeForPreference({
        preference,
        providers: host.providers,
        settings: host.settings,
        projectId: anchorProject.projectId,
        bridgeBuckets: host.bridgeBuckets,
        policy,
        now,
      });
      if (!route) continue;
      const effortSuffix = preference === "opus-low" ? ` (${policy.preferredHome.effort})` : "";
      return {
        ok: true,
        host,
        project: { ...anchorProject, environmentId: host.environmentId },
        route,
        hydrateRepo: true,
        reason: `Lands on ${host.label} / ${providerRouteLabel(route.provider, { name: route.modelName, slug: route.selection.model } as never)} / ${route.modelName}${effortSuffix} (will hydrate repo)`,
      };
    }
  }

  if (eligible.length === 0) {
    const modelLabel =
      preference === "deepseek"
        ? "DeepSeek"
        : preference === "opus-low"
          ? `Opus (${policy.preferredHome.effort})`
          : "the default model";
    const detail = skipReasons.length > 0 ? ` (${skipReasons.join("; ")})` : "";
    return {
      ok: false,
      reason: `No healthy host has ${anchorProject.title} with ${modelLabel} ready${detail}.`,
    };
  }

  const chosen =
    eligible.find((entry) => entry.host.environmentId === preferredHostId) ??
    eligible.find((entry) => entry.host.environmentId === anchorProject.environmentId) ??
    eligible[0]!;

  const fallbackNote =
    preferredHostId && chosen.host.environmentId !== preferredHostId
      ? ` (preferred host unavailable)`
      : "";
  const effortSuffix = preference === "opus-low" ? ` (${policy.preferredHome.effort})` : "";
  return {
    ok: true,
    host: chosen.host,
    project: chosen.project,
    route: chosen.route,
    reason: `Lands on ${chosen.host.label} / ${providerRouteLabel(chosen.route.provider, { name: chosen.route.modelName, slug: chosen.route.selection.model } as never)} / ${chosen.route.modelName}${effortSuffix}${fallbackNote}`,
  };
}

export function findEligibleSiblingSeat(input: {
  readonly sourceProvider: ServerProvider | undefined;
  readonly selection: ModelSelection;
  readonly candidateProviders: readonly ServerProvider[];
  readonly candidateSettings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly sourceConnectorHubKey?: string | null | undefined;
  readonly candidateConnectorHubKey?: string | null | undefined;
  readonly excludeInstanceId?: ProviderInstanceId | undefined;
  readonly policy?: PlacementPolicy | undefined;
  readonly now: number;
}): {
  readonly provider: ServerProvider;
  readonly selection: ModelSelection;
  readonly label: string;
} | null {
  const {
    sourceProvider,
    selection,
    candidateProviders,
    candidateSettings,
    projectId,
    bridgeBuckets,
    sourceConnectorHubKey,
    candidateConnectorHubKey,
    excludeInstanceId,
    now,
  } = input;
  const policy = input.policy ?? DEFAULT_EMPTY_POLICY;

  const requiresParity =
    sourceProvider !== undefined &&
    policy.billingBoundaries.connectorParityDrivers.includes(sourceProvider.driver);
  if (!hasConnectorParity(sourceConnectorHubKey, candidateConnectorHubKey, requiresParity)) {
    return null;
  }

  for (const candidate of candidateProviders) {
    if (excludeInstanceId && candidate.instanceId === excludeInstanceId) continue;
    if (sourceProvider && candidate.driver !== sourceProvider.driver) continue;
    const model = candidate.models.find(
      (entry) => !entry.isLegacy && entry.slug === selection.model,
    );
    if (!model) continue;
    if (
      !preservesBillingTier({
        sourceProvider,
        sourceModel: selection.model,
        candidateProvider: candidate,
        candidateModel: model.slug,
        bridgeBuckets,
        policy,
      })
    ) {
      continue;
    }
    const candidateSelection: ModelSelection = {
      ...selection,
      instanceId: candidate.instanceId,
      model: model.slug,
    };
    const rejection = fallbackCandidateRejectionReason({
      provider: candidate,
      model: model.slug,
      now,
      settings: candidateSettings,
      projectId: projectId ?? null,
      bridgeBuckets,
      configuredInteractive: true,
      disallowMetered: true,
    });
    if (rejection !== null) continue;
    return {
      provider: candidate,
      selection: candidateSelection,
      label: providerRouteLabel(candidate, model),
    };
  }
  return null;
}

export function exactRouteMatches(
  sourceProviders: readonly ServerProvider[],
  destinationProviders: readonly ServerProvider[],
  selection: ModelSelection,
  policy: PlacementPolicy = DEFAULT_EMPTY_POLICY,
): { readonly account: string; readonly label: string; readonly provider: ServerProvider } | null {
  const source = reviewedMoveModel(sourceProviders, selection);
  const destination = reviewedMoveModel(destinationProviders, selection);
  if (!source || !destination) return null;
  if (source.account !== destination.account) return null;
  const provider = destinationProviders.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider || isHeldProviderInstance(provider, policy)) return null;
  return { account: destination.account, label: destination.label, provider };
}

export function threadLocalTieReason(input: {
  readonly sourceLabel: string;
  readonly isActiveTurn: boolean;
  readonly hasPendingApproval?: boolean | undefined;
  readonly hasPendingSubagent?: boolean | undefined;
  readonly hasActiveTerminal?: boolean | undefined;
  readonly hasQueuedMessages?: boolean | undefined;
  readonly handoffBlocked?: boolean | undefined;
  readonly sourceInspection?: ThreadMoveSource | null | undefined;
}): string | null {
  const { sourceLabel, sourceInspection } = input;
  if (input.isActiveTurn) return `Waiting on ${sourceLabel}: current turn is still running.`;
  if (input.hasPendingApproval) {
    return `Tied to ${sourceLabel}: waiting on an approval or question.`;
  }
  if (input.hasPendingSubagent) {
    return `Tied to ${sourceLabel}: waiting on a running subagent.`;
  }
  if (input.hasQueuedMessages) {
    return `Tied to ${sourceLabel}: queued messages are waiting on this host.`;
  }
  if (input.hasActiveTerminal) {
    return `Tied to ${sourceLabel}: active terminal session lives on this machine.`;
  }
  if (input.handoffBlocked) {
    return `Tied to ${sourceLabel}: this thread is blocked from moving.`;
  }
  if (sourceInspection) {
    if (sourceInspection.warning) {
      return `Tied to ${sourceLabel}: ${sourceInspection.warning}`;
    }
    const realIgnored = sourceInspection.ignoredPaths.filter(
      (entry) => !isRegenerableIgnoredPath(entry),
    );
    if (realIgnored.length > 0) {
      // Non-regenerable local files (e.g. .env.local) stay on the source; report clearly
      // only when they are not merely build/dependency caches.
      return `Tied to ${sourceLabel}: local config files (${realIgnored.slice(0, 3).join(", ")}) stay on this machine.`;
    }
  }
  return null;
}

export function evaluateAutomaticMove(input: {
  readonly sourceLabel: string;
  readonly sourceBlockedReason: string | null;
  readonly sourceHostBlocked?: boolean | undefined;
  readonly sourceHealth?: HostHealthSample | null | undefined;
  readonly sourceSettings?: ServerSettings | undefined;
  readonly sourceProjectId?: ProjectId | null | undefined;
  readonly sourceBridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
  readonly sourceConnectorHubKey?: string | null | undefined;
  readonly modelSelection: ModelSelection;
  readonly sourceProviders: readonly ServerProvider[];
  readonly peerOptions: readonly WorkMovePeerOption[];
  readonly isActiveTurn: boolean;
  readonly hasPendingApproval?: boolean | undefined;
  readonly hasPendingSubagent?: boolean | undefined;
  readonly hasActiveTerminal?: boolean | undefined;
  readonly hasQueuedMessages?: boolean | undefined;
  readonly handoffBlocked?: boolean | undefined;
  readonly sourceInspection?: ThreadMoveSource | null | undefined;
  readonly draftText?: string | undefined;
  readonly requireExactAccount?: boolean | undefined;
  readonly policy?: PlacementPolicy | undefined;
  readonly now: number;
}): WorkAutomaticMoveDecision {
  const { sourceLabel, modelSelection, sourceProviders, peerOptions, now } = input;
  const policy = input.policy ?? DEFAULT_EMPTY_POLICY;
  const pressure = evaluateHostPressure(input.sourceHealth, policy);
  const hostBlockedReason = input.sourceHostBlocked
    ? (input.sourceBlockedReason ?? `${sourceLabel} is unavailable`)
    : pressure.starved
      ? pressure.reason
      : null;
  const blockedReason = input.sourceBlockedReason ?? hostBlockedReason;
  if (!blockedReason) {
    return { action: "stay", reason: `${sourceLabel} is healthy.` };
  }
  if (input.isActiveTurn) {
    return {
      action: "tied",
      reason: `Waiting on ${sourceLabel}: current turn is still running.`,
    };
  }

  const sourceProvider = sourceProviders.find(
    (entry) => entry.instanceId === modelSelection.instanceId,
  );
  const sourceReviewed = reviewedMoveModel(sourceProviders, modelSelection);
  const routeLabel =
    sourceReviewed?.label ?? `${modelSelection.instanceId} / ${modelSelection.model}`;

  if (!hostBlockedReason && !input.requireExactAccount) {
    const sibling = findEligibleSiblingSeat({
      sourceProvider,
      selection: modelSelection,
      candidateProviders: sourceProviders,
      candidateSettings: input.sourceSettings,
      projectId: input.sourceProjectId,
      bridgeBuckets: input.sourceBridgeBuckets,
      sourceConnectorHubKey: input.sourceConnectorHubKey,
      candidateConnectorHubKey: input.sourceConnectorHubKey,
      excludeInstanceId: modelSelection.instanceId,
      policy,
      now,
    });
    if (sibling) {
      return {
        action: "switch_seat",
        providerInstanceId: sibling.provider.instanceId,
        modelSelection: sibling.selection,
        label: sibling.label,
        startCleanSession: true,
        reason: `Switching seat on ${sourceLabel} from ${routeLabel} to ${sibling.label} with a clean session.`,
      };
    }
  }

  const tie = threadLocalTieReason({
    sourceLabel,
    isActiveTurn: input.isActiveTurn,
    hasPendingApproval: input.hasPendingApproval,
    hasPendingSubagent: input.hasPendingSubagent,
    hasActiveTerminal: input.hasActiveTerminal,
    hasQueuedMessages: input.hasQueuedMessages,
    handoffBlocked: input.handoffBlocked,
    sourceInspection: input.sourceInspection,
  });
  if (tie) {
    return { action: "tied", reason: tie };
  }

  const rejectNotes: string[] = [];
  for (const peer of peerOptions) {
    if (peer.connected === false) {
      rejectNotes.push(`${peer.label}: offline`);
      continue;
    }
    if (peer.draining) {
      rejectNotes.push(`${peer.label}: restarting`);
      continue;
    }
    const peerPressure = evaluateHostPressure(peer.health, policy);
    if (peerPressure.starved) {
      rejectNotes.push(`${peer.label}: ${peerPressure.reason}`);
      continue;
    }
    if (peer.reason !== null) {
      rejectNotes.push(`${peer.label}: ${peer.reason}`);
      continue;
    }
    if (!peer.projectId || peer.projectSelectionRequired) {
      rejectNotes.push(`${peer.label}: project checkout not matched`);
      continue;
    }
    if (input.requireExactAccount) {
      const matched = exactRouteMatches(
        sourceProviders,
        peer.providers,
        { ...modelSelection, pinned: true },
        policy,
      );
      if (!matched) {
        rejectNotes.push(`${peer.label}: missing exact route ${routeLabel}`);
        continue;
      }
      const rejection = fallbackCandidateRejectionReason({
        provider: matched.provider,
        model: modelSelection.model,
        now,
        settings: peer.settings,
        projectId: peer.projectId,
        bridgeBuckets: peer.bridgeBuckets,
        configuredInteractive: true,
        disallowMetered: true,
      });
      if (rejection !== null) {
        rejectNotes.push(`${peer.label}: ${rejection}`);
        continue;
      }
      return {
        action: "move",
        targetEnvironmentId: peer.environmentId,
        targetLabel: peer.label,
        targetProjectId: peer.projectId,
        reviewedMove: {
          modelSelection: { ...modelSelection, pinned: true },
          account: matched.account,
          ...(input.draftText ? { draftText: input.draftText } : {}),
        },
        reason: `Moving from ${sourceLabel} (${blockedReason}) to ${peer.label} on ${routeLabel}.`,
      };
    }

    const peerSeat = findEligibleSiblingSeat({
      sourceProvider,
      selection: modelSelection,
      candidateProviders: peer.providers,
      candidateSettings: peer.settings,
      projectId: peer.projectId,
      bridgeBuckets: peer.bridgeBuckets,
      sourceConnectorHubKey: input.sourceConnectorHubKey,
      candidateConnectorHubKey: peer.connectorHubKey,
      policy,
      now,
    });
    if (!peerSeat) {
      rejectNotes.push(`${peer.label}: no eligible equivalent seat for ${modelSelection.model}`);
      continue;
    }
    const reviewed = reviewedMoveModel(peer.providers, peerSeat.selection);
    if (!reviewed) {
      rejectNotes.push(`${peer.label}: ${peerSeat.label} unavailable`);
      continue;
    }
    return {
      action: "move",
      targetEnvironmentId: peer.environmentId,
      targetLabel: peer.label,
      targetProjectId: peer.projectId,
      reviewedMove: {
        modelSelection: { ...peerSeat.selection, pinned: true },
        account: reviewed.account,
        ...(input.draftText ? { draftText: input.draftText } : {}),
      },
      reason: `Moving from ${sourceLabel} (${blockedReason}) to ${peer.label} on ${peerSeat.label}.`,
    };
  }

  const detail = rejectNotes.length > 0 ? ` (${rejectNotes.join("; ")})` : "";
  return {
    action: "waiting",
    reason: `Waiting on ${sourceLabel} (${blockedReason}): no eligible seat or healthy peer for ${routeLabel}${detail}.`,
  };
}
