import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ReviewedThreadMove } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadMoveSource } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { resolveProjectSettings } from "./projectSettings.ts";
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

/**
 * Calibrated from 1,703 T3 performance.json windows and disk-guard/estate-host-probe
 * records (Dec 2026):
 * - Normal load/cpu median 0.96, p75 2.57; single heavy build spikes hit load 3.16-4.60
 *   with commit p95 29-55ms (1 commit > 1s).
 * - Dec 24 starvation episode ran load 4.60 -> 17.86 -> 37.62 -> 4.01 with commit p95
 *   258.8 -> 2427.9 -> 506.8 -> 355.5ms (10-57 commits > 1s).
 * - load >= 4.0 && commit p95 >= 250ms for >= 2 consecutive windows isolates 15 sustained
 *   episodes (47/1,703 windows) while ignoring single-window build spikes.
 * - Disk floor matches estate-host-probe disk_low (15 GiB / 2%); hysteresis recovers at
 *   18 GiB / 2%, load < 3.0, commit p95 < 150ms for >= 2 consecutive windows.
 */
export const HOST_PRESSURE_THRESHOLDS = {
  starvedLoadPerCpu: 4.0,
  starvedCommitP95Ms: 250,
  starvedConsecutiveWindows: 2,
  starvedDiskFreeBytes: 15 * 1024 ** 3,
  starvedDiskFreePct: 2.0,
  recoverLoadPerCpu: 3.0,
  recoverCommitP95Ms: 150,
  recoverConsecutiveWindows: 2,
  recoverDiskFreeBytes: 18 * 1024 ** 3,
  recoverDiskFreePct: 2.0,
} as const;

export interface HostHealthSample {
  readonly loadPerCpu?: number | null | undefined;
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
 * Evaluate sustained host pressure with hysteresis from existing host health signals.
 * Single-window build spikes stay healthy; sustained CPU/SQL contention or low disk marks
 * the host starved until it clears two consecutive healthy windows.
 */
export function evaluateHostPressure(
  health: HostHealthSample | null | undefined,
): HostPressureAssessment {
  if (!health) return { starved: false, reason: null };
  const t = HOST_PRESSURE_THRESHOLDS;
  const diskBytesLow =
    health.diskFreeBytes != null && health.diskFreeBytes < t.starvedDiskFreeBytes;
  const diskPctLow = health.diskFreePct != null && health.diskFreePct < t.starvedDiskFreePct;
  const cpuSqlHot =
    health.loadPerCpu != null &&
    health.commitP95Ms != null &&
    health.loadPerCpu >= t.starvedLoadPerCpu &&
    health.commitP95Ms >= t.starvedCommitP95Ms;
  const hotStreak = health.consecutiveHotWindows ?? (cpuSqlHot ? 1 : 0);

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
  if (health.wasStarved) {
    const diskRecovered =
      (health.diskFreeBytes == null || health.diskFreeBytes >= t.recoverDiskFreeBytes) &&
      (health.diskFreePct == null || health.diskFreePct >= t.recoverDiskFreePct);
    const cpuRecovered =
      (health.loadPerCpu == null || health.loadPerCpu < t.recoverLoadPerCpu) &&
      (health.commitP95Ms == null || health.commitP95Ms < t.recoverCommitP95Ms);
    const healthyStreak = health.consecutiveHealthyWindows ?? 0;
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
  /** Connector hub identity or parity key when verified for Claude seats on this host. */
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

const HELD_ACCOUNT_PATTERNS = [/cornell/i];

/** Explicit holds remain off regardless of local enabled flags or catalog presence. */
export function isHeldProviderInstance(
  provider: Pick<ServerProvider, "instanceId" | "displayName" | "auth">,
): boolean {
  const candidates = [
    provider.instanceId,
    provider.displayName ?? "",
    provider.auth.email ?? "",
    provider.auth.label ?? "",
  ];
  return candidates.some((value) => HELD_ACCOUNT_PATTERNS.some((pattern) => pattern.test(value)));
}

function isClaudeModelOrDriver(provider: Pick<ServerProvider, "driver">, model: string): boolean {
  return provider.driver === "claudeAgent" || /(?:^|\/)claude[-/]/i.test(model);
}

function isFreeDeepSeekModel(model: string): boolean {
  return /^opencode\/deepseek-.*-free$/i.test(model);
}

function isClinePassDeepSeekModel(model: string): boolean {
  return /^cline-pass\/deepseek-/i.test(model);
}

function isPaidApiCreditSeat(
  provider: ServerProvider,
  model: string,
  bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined,
): boolean {
  const bucket = findMatchingBridgeBucket(bridgeBuckets, provider, model);
  if (bucket && isPaidBridgeBucket(bucket)) return true;
  if (/api[_-]?credit|anthropic-credits/i.test(provider.instanceId)) return true;
  return false;
}

/**
 * Hard billing-tier boundaries:
 * - Never downgrade paid Cline Pass DeepSeek onto free OpenCode.
 * - Never let Claude Opus/Fable or subscription Claude seats touch paid API credits.
 * - Never move a Claude thread onto a non-Claude driver.
 * - Never touch held accounts (Cornell).
 */
export function preservesBillingTier(input: {
  readonly sourceProvider: ServerProvider | undefined;
  readonly sourceModel: string;
  readonly candidateProvider: ServerProvider;
  readonly candidateModel: string;
  readonly bridgeBuckets?: readonly BridgePoolBucketStatus[] | undefined;
}): boolean {
  const { sourceProvider, sourceModel, candidateProvider, candidateModel, bridgeBuckets } = input;
  if (isHeldProviderInstance(candidateProvider)) return false;
  if (isClinePassDeepSeekModel(sourceModel) && isFreeDeepSeekModel(candidateModel)) {
    return false;
  }
  const candidateIsClaude = isClaudeModelOrDriver(candidateProvider, candidateModel);
  const sourceIsClaude =
    (sourceProvider ? isClaudeModelOrDriver(sourceProvider, sourceModel) : false) ||
    /(?:^|\/)claude[-/]/i.test(sourceModel);
  if (sourceIsClaude && !candidateIsClaude) return false;
  if (
    candidateIsClaude &&
    (/(?:opus|fable)/i.test(candidateModel) || sourceIsClaude) &&
    isPaidApiCreditSeat(candidateProvider, candidateModel, bridgeBuckets)
  ) {
    return false;
  }
  return true;
}

/**
 * Connector parity check: when either host advertises a verified connector hub key for
 * Claude seats, only match hosts/seats sharing that hub so switching never drops tools.
 */
export function hasConnectorParity(
  sourceHubKey: string | null | undefined,
  candidateHubKey: string | null | undefined,
  isClaude: boolean,
): boolean {
  if (!isClaude) return true;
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
  readonly now: number;
}): WorkLaunchRoute | null {
  const { provider, selection, settings, projectId, bridgeBuckets, now } = input;
  if (isHeldProviderInstance(provider)) return null;
  if (isPaidApiCreditSeat(provider, selection.model, bridgeBuckets)) return null;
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
  readonly now: number;
}): WorkLaunchRoute | null {
  const { providers, settings, projectId, bridgeBuckets, now } = input;
  const byInstance = new Map(providers.map((p) => [p.instanceId, p]));
  // Prefer the computed live pool chain for frontier Claude seats when available.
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
        options: [{ id: "effort", value: "low" }],
        pinned: false,
      },
      settings,
      projectId,
      bridgeBuckets,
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
  readonly now: number;
}): WorkLaunchRoute | null {
  const { preference, providers, settings, projectId, bridgeBuckets, now } = input;
  const eligibleProviders = providers.filter((provider) => !isHeldProviderInstance(provider));
  if (preference === "opus-low") {
    return resolveOpusLowOnHost({
      providers: eligibleProviders,
      settings,
      projectId,
      bridgeBuckets,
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
    now,
  });
}

/**
 * Shared placement path behind Work and Earshot new threads.
 * Prefers `preferredHostId` whenever it is connected, not draining, not under sustained
 * pressure, and carries an eligible seat for the requested model/billing tier.
 */
export function pickWorkLaunchHost(input: {
  readonly anchorProject: WorkPlacementProject;
  readonly projects: readonly WorkPlacementProject[];
  readonly hosts: readonly WorkPlacementHost[];
  readonly preference: WorkModelPreference;
  readonly preferredHostId?: EnvironmentId | null | undefined;
  readonly now: number;
}): WorkLaunchDecision {
  const { anchorProject, projects, hosts, preference, preferredHostId, now } = input;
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
    const pressure = evaluateHostPressure(host.health);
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
      now,
    });
    if (!route) {
      const label =
        preference === "deepseek"
          ? "DeepSeek"
          : preference === "opus-low"
            ? "Opus (low)"
            : "the default model";
      skipReasons.push(`${host.label}: ${label} unavailable or out of headroom`);
      continue;
    }
    eligible.push({ host, project, route });
  }

  if (eligible.length === 0) {
    const modelLabel =
      preference === "deepseek"
        ? "DeepSeek"
        : preference === "opus-low"
          ? "Opus (low)"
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
  const effortSuffix = preference === "opus-low" ? " (low)" : "";
  return {
    ok: true,
    host: chosen.host,
    project: chosen.project,
    route: chosen.route,
    reason: `Lands on ${chosen.host.label} / ${providerRouteLabel(chosen.route.provider, { name: chosen.route.modelName, slug: chosen.route.selection.model } as never)} / ${chosen.route.modelName}${effortSuffix}${fallbackNote}`,
  };
}

/**
 * Find an eligible sibling paid seat for `selection` on a host's live providers while
 * preserving billing tier, connector hub parity, and excluding held or API-credit seats.
 */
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
  readonly now: number;
}): { readonly provider: ServerProvider; readonly selection: ModelSelection; readonly label: string } | null {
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

  const isClaude =
    (sourceProvider ? isClaudeModelOrDriver(sourceProvider, selection.model) : false) ||
    /(?:^|\/)claude[-/]/i.test(selection.model);
  if (!hasConnectorParity(sourceConnectorHubKey, candidateConnectorHubKey, isClaude)) {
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

/**
 * Exact route identity comparison (instance + model + resolved account). Kept exported
 * for manual Move and strict callers that require identical account identity.
 */
export function exactRouteMatches(
  sourceProviders: readonly ServerProvider[],
  destinationProviders: readonly ServerProvider[],
  selection: ModelSelection,
): { readonly account: string; readonly label: string; readonly provider: ServerProvider } | null {
  const source = reviewedMoveModel(sourceProviders, selection);
  const destination = reviewedMoveModel(destinationProviders, selection);
  if (!source || !destination) return null;
  if (source.account !== destination.account) return null;
  const provider = destinationProviders.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider || isHeldProviderInstance(provider)) return null;
  return { account: destination.account, label: destination.label, provider };
}

/**
 * Check whether an existing thread has a local blocker that ties it to its
 * current host and prevents an automatic cross-host move.
 */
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
    if (sourceInspection.ignoredPaths.length > 0 || sourceInspection.moreIgnoredPaths) {
      return `Tied to ${sourceLabel}: ignored local files stay on this machine.`;
    }
    if (sourceInspection.otherCheckouts.length > 0) {
      return `Tied to ${sourceLabel}: extra local worktrees stay on this machine.`;
    }
  }
  return null;
}

/**
 * Unified existing-thread placement decision:
 * 1. If the current (host, seat) is healthy -> stay.
 * 2. If the host is healthy (not draining/offline/starved) and only the seat is blocked ->
 *    prefer an in-place sibling paid seat switch with a clean session (`startCleanSession: true`).
 * 3. Only when the host itself is blocked or has no eligible sibling seat -> evaluate a
 *    cross-host move preserving billing tier, connector parity, and local ties.
 */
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
  readonly now: number;
}): WorkAutomaticMoveDecision {
  const {
    sourceLabel,
    modelSelection,
    sourceProviders,
    peerOptions,
    now,
  } = input;
  const pressure = evaluateHostPressure(input.sourceHealth);
  const hostBlockedReason =
    input.sourceHostBlocked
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
  const routeLabel = sourceReviewed?.label ?? `${modelSelection.instanceId} / ${modelSelection.model}`;

  // Prefer in-place sibling seat switch whenever the current host itself is healthy.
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
    const peerPressure = evaluateHostPressure(peer.health);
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
      const matched = exactRouteMatches(sourceProviders, peer.providers, {
        ...modelSelection,
        pinned: true,
      });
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
