import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PlacementConfirmRequest,
  PlacementDecision,
  PlacementDecisionRequest,
  PlacementHostSnapshot,
} from "@t3tools/contracts/environmentHttp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  DEFAULT_EMPTY_POLICY,
  evaluateAutomaticMove,
  evaluateHostPressure,
  type HostHealthSample,
  isHeldProviderInstance,
  mergePolicyWithLimits,
  pickWorkLaunchHost,
  type PlacementPolicy,
  type WorkModelPreference,
  type WorkPlacementHost,
  type WorkPlacementProject,
} from "@t3tools/shared/workPlacement";
import {
  fallbackCandidateRejectionReason,
  type BridgePoolBucketStatus,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProviderPoolLeaseService } from "../orchestration-v2/ProviderPoolAdmission.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { cloudAccount } from "./CloudOverflow.ts";

const DEFAULT_POLICY_PATH = NodePath.join(
  NodeOs.homedir(),
  ".config",
  "estate",
  "placement-policy.json",
);
const DEFAULT_LIMITS_PATH = NodePath.join(NodeOs.homedir(), ".config", "estate", "limits.json");
const DEFAULT_CACHE_PATH = NodePath.join(
  NodeOs.homedir(),
  ".local",
  "state",
  "t3-placement",
  "last-good.json",
);
const MAX_HELD_DECISIONS = 256;

interface HeldDecisionEntry {
  readonly decision: PlacementDecision;
  readonly request: PlacementDecisionRequest;
  readonly expiresAtMs: number;
}

interface PolicyCache {
  policyMtimeMs: number;
  limitsMtimeMs: number;
  policy: PlacementPolicy;
}

export interface PlacementCallOptions {
  readonly forwarded?: boolean | undefined;
}

function readJsonFileSync(path: string): unknown {
  try {
    return JSON.parse(NodeFs.readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonFileAtomicSync(path: string, value: unknown): void {
  try {
    const dir = NodePath.dirname(path);
    NodeFs.mkdirSync(dir, { recursive: true });
    const tmp = NodePath.join(dir, `.${NodePath.basename(path)}.${process.pid}.${Date.now()}.tmp`);
    NodeFs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    NodeFs.renameSync(tmp, path);
  } catch {
    // Best-effort cache write must never break placement.
  }
}

function fileMtimeSync(path: string): number {
  try {
    return NodeFs.statSync(path).mtimeMs;
  } catch {
    return -1;
  }
}

/** Sample local host load and root disk free synchronously with zero new watcher or daemon. */
export function sampleLocalHostHealth(): HostHealthSample {
  const ncpu = Math.max(1, NodeOs.cpus().length);
  const [load1, load5] = NodeOs.loadavg();
  const loadPerCpu = load1 === undefined ? null : load1 / ncpu;
  const load5PerCpu = load5 === undefined ? null : load5 / ncpu;
  let diskFreeBytes: number | null = null;
  let diskFreePct: number | null = null;
  try {
    const stat = NodeFs.statfsSync("/");
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (Number.isFinite(free) && total > 0) {
      diskFreeBytes = free;
      diskFreePct = (free / total) * 100;
    }
  } catch {
    // Platform without statfs keeps load-only signal.
  }
  return { loadPerCpu, load5PerCpu, diskFreeBytes, diskFreePct };
}

/** Keep only non-secret routing fields when sharing host snapshots over peer links. */
function sanitizeSettingsForPlacement(settings: ServerSettings | undefined): unknown {
  if (!settings) return null;
  const rawInstances = (settings as { providerInstances?: Record<string, Record<string, unknown>> })
    .providerInstances;
  const providerInstances: Record<
    string,
    { driver?: unknown; enabled?: unknown; displayName?: unknown }
  > = {};
  if (rawInstances && typeof rawInstances === "object") {
    for (const [id, entry] of Object.entries(rawInstances)) {
      if (!entry || typeof entry !== "object") continue;
      providerInstances[id] = {
        ...(entry.driver !== undefined ? { driver: entry.driver } : {}),
        ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
        ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
      };
    }
  }
  return {
    defaultModelSelection: settings.defaultModelSelection ?? null,
    fallbackModelSelection: settings.fallbackModelSelection ?? null,
    fallbackModelSelections: settings.fallbackModelSelections ?? [],
    projectSettingsOverrides: settings.projectSettingsOverrides ?? {},
    providerInstances,
  };
}

function normalizeModelPreference(raw: string | undefined): WorkModelPreference {
  if (raw === "deepseek") return "deepseek";
  if (raw === "opus-low") return "opus-low";
  return "default";
}

function decisionKey(request: PlacementDecisionRequest): string {
  return JSON.stringify([
    request.kind,
    request.projectKind ?? "project",
    request.projectId ?? "",
    request.modelPreference ?? "",
    request.preferredEnvironmentId ?? "",
    request.pinned ?? null,
    request.threadId ?? "",
  ]);
}

function isPlacementDecision(value: unknown): value is PlacementDecision {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { decisionId?: unknown }).decisionId === "string" &&
    typeof (value as { landingLine?: unknown }).landingLine === "string" &&
    typeof (value as { action?: unknown }).action === "string"
  );
}

function isPlacementHostSnapshot(value: unknown): value is PlacementHostSnapshot {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { environmentId?: unknown }).environmentId === "string" &&
    Array.isArray((value as { providers?: unknown }).providers) &&
    Array.isArray((value as { projects?: unknown }).projects)
  );
}

export class EstatePlacementService extends Context.Service<
  EstatePlacementService,
  {
    readonly loadPolicy: () => Effect.Effect<PlacementPolicy>;
    readonly setDraining: (active: boolean) => Effect.Effect<void>;
    readonly isDraining: () => Effect.Effect<boolean>;
    readonly cloudWakeUrl: (environmentId: EnvironmentId) => Effect.Effect<string | null>;
    readonly overflowAccount: (selection: ModelSelection) => Effect.Effect<string | null>;
    readonly canRunOverflowAccount: (
      selection: ModelSelection,
      account: string,
      projectId: ProjectId,
    ) => Effect.Effect<boolean>;
    readonly localStarved: () => Effect.Effect<boolean>;
    readonly cloudAvailability: () => Effect.Effect<{ readonly available: boolean } | undefined>;
    readonly withCloudAdmission: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly hostSnapshot: () => Effect.Effect<PlacementHostSnapshot>;
    readonly fetchPeerHostSnapshot: (
      environmentId: EnvironmentId,
      resolved?: PeerLinks.ResolvedPeerLink,
    ) => Effect.Effect<PlacementHostSnapshot | null>;
    readonly decide: (
      request: PlacementDecisionRequest,
      options?: PlacementCallOptions,
    ) => Effect.Effect<PlacementDecision>;
    readonly confirm: (
      input: PlacementConfirmRequest,
      options?: PlacementCallOptions,
    ) => Effect.Effect<PlacementDecision>;
    readonly evaluateMoveWithLivePool: (input: {
      readonly sourceLabel: string;
      readonly sourceBlockedReason: string | null;
      readonly sourceHostBlocked?: boolean | undefined;
      readonly modelSelection: ModelSelection;
      readonly isActiveTurn: boolean;
      readonly hasPendingApproval?: boolean | undefined;
      readonly hasPendingSubagent?: boolean | undefined;
      readonly hasActiveTerminal?: boolean | undefined;
      readonly hasQueuedMessages?: boolean | undefined;
      readonly handoffBlocked?: boolean | undefined;
      readonly sourceInspection?: Parameters<typeof evaluateAutomaticMove>[0]["sourceInspection"];
      readonly peerOptions: Parameters<typeof evaluateAutomaticMove>[0]["peerOptions"];
      readonly requireExactAccount?: boolean | undefined;
    }) => Effect.Effect<ReturnType<typeof evaluateAutomaticMove>>;
  }
>()("t3/placement/EstatePlacementService") {}

export const makeEstatePlacementService = (options?: {
  readonly cachePath?: string;
  readonly policyPath?: string;
  readonly limitsPath?: string;
  readonly sampleHealth?: () => HostHealthSample;
}) =>
  Effect.gen(function* () {
    const cachePath = options?.cachePath ?? DEFAULT_CACHE_PATH;
    const policyPath = options?.policyPath ?? DEFAULT_POLICY_PATH;
    const limitsPath = options?.limitsPath ?? DEFAULT_LIMITS_PATH;
    const sampleHealth = options?.sampleHealth ?? sampleLocalHostHealth;
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const providersSvc = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const projectsSvc = yield* Effect.serviceOption(ProjectService.ProjectService);
    const settingsSvc = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
    const poolSvc = yield* Effect.serviceOption(ProviderPoolLeaseService);
    const peerLinksSvc = yield* Effect.serviceOption(PeerLinks.PeerLinks);
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const cloudAdmission = yield* Semaphore.make(1);

    const policyCache: PolicyCache = {
      policyMtimeMs: -2,
      limitsMtimeMs: -2,
      policy: DEFAULT_EMPTY_POLICY,
    };
    const held = new Map<string, HeldDecisionEntry>();
    let draining = false;

    const loadPolicy = (): Effect.Effect<PlacementPolicy> =>
      Effect.sync((): PlacementPolicy => {
        const pMtime = fileMtimeSync(policyPath);
        const lMtime = fileMtimeSync(limitsPath);
        if (pMtime === policyCache.policyMtimeMs && lMtime === policyCache.limitsMtimeMs) {
          return policyCache.policy;
        }
        const rawPolicy = readJsonFileSync(policyPath);
        const rawLimits = readJsonFileSync(limitsPath);
        const merged = mergePolicyWithLimits(rawPolicy, rawLimits);
        policyCache.policyMtimeMs = pMtime;
        policyCache.limitsMtimeMs = lMtime;
        policyCache.policy = merged;
        return merged;
      });

    const setDraining = (active: boolean): Effect.Effect<void> =>
      Effect.sync(() => {
        draining = active;
      });

    const isDraining = (): Effect.Effect<boolean> => Effect.sync(() => draining);

    const pruneHeld = (nowMs: number) => {
      for (const [id, entry] of held) {
        if (entry.expiresAtMs <= nowMs) held.delete(id);
      }
      while (held.size > MAX_HELD_DECISIONS) {
        const oldest = held.keys().next().value;
        if (oldest === undefined) break;
        held.delete(oldest);
      }
    };

    const readLastGoodCache = (key: string): PlacementDecision | null => {
      const raw = readJsonFileSync(cachePath);
      if (!raw || typeof raw !== "object") return null;
      const entry = (raw as Record<string, unknown>)[key];
      return isPlacementDecision(entry) ? entry : null;
    };

    const writeLastGoodCache = (key: string, decision: PlacementDecision): Effect.Effect<void> =>
      Effect.sync(() => {
        const existing = readJsonFileSync(cachePath);
        const map =
          existing && typeof existing === "object"
            ? { ...(existing as Record<string, unknown>) }
            : {};
        map[key] = decision;
        writeJsonFileAtomicSync(cachePath, map);
      });

    const readLocalIdentity = Effect.gen(function* () {
      const policy = yield* loadPolicy();
      if (Option.isNone(environment)) {
        return {
          environmentId: "local" as EnvironmentId,
          label: policy.preferredHome.label,
        };
      }
      const descriptor = yield* environment.value.getDescriptor;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label ?? policy.preferredHome.label,
      };
    });

    let localWasStarved = false;
    const sampleLocalPressure = (policy: PlacementPolicy): HostHealthSample => {
      const health = { ...sampleHealth(), wasStarved: localWasStarved };
      localWasStarved = evaluateHostPressure(health, policy).starved;
      return health;
    };

    const cloudWakeUrl = Effect.fn("EstatePlacementService.cloudWakeUrl")(function* (
      environmentId: EnvironmentId,
    ) {
      const policy = yield* loadPolicy();
      if (environmentId !== policy.cloudOverflow?.environmentId) return null;
      const directory = NodePath.dirname(policyPath);
      const files = /^[a-z0-9-]+$/i.test(environmentId)
        ? [`cloud-wake.${environmentId}.url`, "cloud-wake.url"]
        : ["cloud-wake.url"];
      return yield* Effect.sync(() => {
        for (const file of files) {
          try {
            const url = NodeFs.readFileSync(NodePath.join(directory, file), "utf8").trim();
            if (url !== "") return url;
          } catch {
            // A linked cloud can come back on its own without a wake hook.
          }
        }
        return null;
      });
    });

    const overflowAccount = (selection: ModelSelection) =>
      Option.isSome(providersSvc)
        ? providersSvc.value.getProviders.pipe(
            Effect.map((providers) => cloudAccount(providers, selection)),
          )
        : Effect.succeed(null);

    const canRunOverflowAccount = Effect.fn("EstatePlacementService.canRunOverflowAccount")(
      function* (selection: ModelSelection, account: string, projectId: ProjectId) {
        if (Option.isNone(providersSvc) || Option.isNone(settingsSvc)) return false;
        const providers = yield* providersSvc.value.getProviders;
        if (cloudAccount(providers, selection) !== account) return false;
        const policy = yield* loadPolicy();
        const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
        if (provider === undefined || isHeldProviderInstance(provider, policy)) return false;
        const settings = yield* settingsSvc.value.getSettings.pipe(Effect.option);
        if (Option.isNone(settings)) return false;
        const bridgeBuckets = Option.isSome(poolSvc) ? yield* poolSvc.value.getPoolStatus() : null;
        return (
          fallbackCandidateRejectionReason({
            provider,
            model: selection.model,
            now: DateTime.toEpochMillis(yield* DateTime.now),
            settings: settings.value,
            projectId,
            bridgeBuckets: bridgeBuckets ?? undefined,
            configuredInteractive: true,
            disallowMetered: true,
            lane: "interactive",
          }) === null
        );
      },
    );

    const localStarved = () =>
      loadPolicy().pipe(
        Effect.map((policy) => evaluateHostPressure(sampleLocalPressure(policy), policy).starved),
      );

    const cloudAvailability = Effect.fn("EstatePlacementService.cloudAvailability")(function* () {
      const { cloudOverflow } = yield* loadPolicy();
      const limit = cloudOverflow?.maxActiveTurns;
      if (limit == null || Option.isNone(sql)) return undefined;
      if (draining || (yield* localStarved())) return { available: false };
      const [row] = yield* sql.value<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM (
        SELECT 1 FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status <> 'queued'
        LIMIT ${limit}
      )
    `.pipe(Effect.orElseSucceed(() => []));
      return { available: row !== undefined && row.count < limit };
    });

    const hostSnapshot = (): Effect.Effect<PlacementHostSnapshot> =>
      Effect.gen(function* () {
        const { environmentId, label } = yield* readLocalIdentity;
        const providers: ReadonlyArray<ServerProvider> = Option.isSome(providersSvc)
          ? yield* providersSvc.value.getProviders
          : [];
        const settings = Option.isSome(settingsSvc)
          ? yield* settingsSvc.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const bridgeBuckets = Option.isSome(poolSvc)
          ? ((yield* poolSvc.value.getPoolStatus()) ?? [])
          : [];
        const allProjects = Option.isSome(projectsSvc)
          ? yield* projectsSvc.value.snapshot.pipe(
              Effect.map((snap) => snap.projects),
              Effect.orElseSucceed(() => []),
            )
          : [];
        const health = sampleLocalPressure(yield* loadPolicy());
        const cloudOverflow = yield* cloudAvailability();
        return {
          environmentId,
          label,
          draining,
          health: {
            loadPerCpu: health.loadPerCpu ?? null,
            load5PerCpu: health.load5PerCpu ?? null,
            ...(health.wasStarved === undefined ? {} : { wasStarved: health.wasStarved }),
            diskFreeBytes: health.diskFreeBytes ?? null,
            diskFreePct: health.diskFreePct ?? null,
          },
          providers,
          projects: allProjects.map((project) => ({
            environmentId,
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            repositoryIdentity: project.repositoryIdentity?.canonicalKey ?? null,
            isScratch: project.workspaceRoot.endsWith("/.t3/scratch"),
            archived: project.archivedAt != null,
          })),
          settings: sanitizeSettingsForPlacement(settings),
          bridgeBuckets,
          connectorHubKey: null,
          ...(cloudOverflow === undefined ? {} : { cloudOverflow }),
        };
      });

    const fetchPeerHostSnapshot = (
      peerId: EnvironmentId,
      peer?: PeerLinks.ResolvedPeerLink,
    ): Effect.Effect<PlacementHostSnapshot | null> =>
      Effect.gen(function* () {
        const policy = yield* loadPolicy();
        const resolved =
          peer ??
          (Option.isSome(peerLinksSvc)
            ? yield* peerLinksSvc.value.resolve(peerId).pipe(Effect.orElseSucceed(() => null))
            : null);
        if (!resolved) return null;
        const fetched = yield* Effect.tryPromise({
          try: async (signal) => {
            const response = await fetch(`${resolved.url}/api/placement/host`, {
              method: "GET",
              redirect: "error",
              headers: {
                authorization: `Bearer ${resolved.token}`,
                accept: "application/json",
              },
              signal: AbortSignal.any([signal, AbortSignal.timeout(policy.authority.timeoutMs)]),
            });
            if (!response.ok) return null;
            const json: unknown = await response.json();
            return isPlacementHostSnapshot(json) && json.environmentId === peerId ? json : null;
          },
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        return fetched;
      });

    const forwardToAuthority = (
      path: "/api/placement/decide" | "/api/placement/confirm",
      body: unknown,
      policy: PlacementPolicy,
    ): Effect.Effect<PlacementDecision | null> =>
      Effect.gen(function* () {
        if (Option.isNone(peerLinksSvc) || !policy.authority.environmentId) return null;
        const resolved = yield* peerLinksSvc.value
          .resolve(policy.authority.environmentId as EnvironmentId)
          .pipe(Effect.orElseSucceed(() => null));
        if (!resolved) return null;
        return yield* Effect.tryPromise({
          try: async () => {
            const response = await fetch(`${resolved.url}${path}`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${resolved.token}`,
                "content-type": "application/json",
                "x-t3-placement-forwarded": "1",
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(policy.authority.timeoutMs),
            });
            if (!response.ok) return null;
            const json: unknown = await response.json();
            return isPlacementDecision(json) ? json : null;
          },
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
      });

    const resolveEffectivePolicy = (
      base: PlacementPolicy,
      settings: ServerSettings | undefined,
    ): PlacementPolicy => {
      if (!settings) return base;
      const rawHome = (
        settings as {
          newThreadHome?: { environmentId?: string; projectId?: string | null } | null;
        }
      ).newThreadHome;
      const rawDefault = settings.defaultModelSelection;
      const effortOption = rawDefault?.options?.find((opt) => opt.id === "effort")?.value;
      const effort =
        typeof effortOption === "string" && effortOption.trim().length > 0
          ? effortOption
          : base.preferredHome.effort;
      const modelPreference: WorkModelPreference = rawDefault?.model
        ? /deepseek/i.test(rawDefault.model)
          ? "deepseek"
          : /opus/i.test(rawDefault.model)
            ? "opus-low"
            : base.preferredHome.modelPreference
        : base.preferredHome.modelPreference;
      return {
        ...base,
        preferredHome: {
          ...base.preferredHome,
          ...(rawHome && typeof rawHome.environmentId === "string"
            ? {
                environmentId: rawHome.environmentId,
                projectKind: rawHome.projectId == null ? "scratch" : "project",
              }
            : {}),
          modelPreference,
          effort,
        },
      };
    };

    const loadEffectivePolicy = (base: PlacementPolicy): Effect.Effect<PlacementPolicy> =>
      Option.isSome(settingsSvc)
        ? settingsSvc.value.getSettings.pipe(
            Effect.map((settings) => resolveEffectivePolicy(base, settings)),
            Effect.orElseSucceed(() => base),
          )
        : Effect.succeed(base);

    const decideLocally = (
      request: PlacementDecisionRequest,
      policy: PlacementPolicy,
      source: "authority" | "local",
      stale: boolean,
    ): Effect.Effect<PlacementDecision> =>
      Effect.gen(function* () {
        const effectivePolicy = yield* loadEffectivePolicy(policy);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const ttlMs = effectivePolicy.authority.decisionTtlMs;
        const localSnap = yield* hostSnapshot();
        const hereId = localSnap.environmentId as EnvironmentId;
        const hereLabel = localSnap.label;

        // Gather linked peer snapshots so the authority evaluates across the full estate.
        const peerSnapshots: PlacementHostSnapshot[] = [];
        if (Option.isSome(peerLinksSvc)) {
          const names = yield* peerLinksSvc.value.names.pipe(Effect.orElseSucceed(() => []));
          const fetched = yield* Effect.forEach(
            names.filter((peer) => peer.environmentId !== hereId),
            (peer) => fetchPeerHostSnapshot(peer.environmentId),
            { concurrency: 4 },
          );
          for (const snap of fetched) {
            if (snap) peerSnapshots.push(snap);
          }
        }

        const toHost = (snap: PlacementHostSnapshot): WorkPlacementHost => ({
          environmentId: snap.environmentId as EnvironmentId,
          label: snap.label,
          connected: true,
          draining: snap.draining,
          health: snap.health,
          providers: snap.providers as ReadonlyArray<ServerProvider>,
          settings: (snap.settings ?? undefined) as ServerSettings | undefined,
          bridgeBuckets: snap.bridgeBuckets as ReadonlyArray<BridgePoolBucketStatus>,
          connectorHubKey: snap.connectorHubKey,
        });

        const toProjects = (snap: PlacementHostSnapshot): WorkPlacementProject[] =>
          snap.projects.map((p: PlacementHostSnapshot["projects"][number]) => ({
            environmentId: p.environmentId as EnvironmentId,
            projectId: p.projectId as ProjectId,
            title: p.title,
            workspaceRoot: p.workspaceRoot,
            repositoryIdentity: p.repositoryIdentity,
            isScratch: p.isScratch,
            archived: p.archived,
          }));

        const allSnapshots = [localSnap, ...peerSnapshots];
        const hosts = allSnapshots.map(toHost);
        const placementProjects = allSnapshots.flatMap(toProjects);

        const rawSettingsHome = Option.isSome(settingsSvc)
          ? (
              (yield* settingsSvc.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))) as
                | { newThreadHome?: { environmentId?: string; projectId?: string | null } | null }
                | undefined
            )?.newThreadHome
          : undefined;
        const requestedProjectId =
          request.projectId ??
          (typeof rawSettingsHome?.projectId === "string" ? rawSettingsHome.projectId : undefined);
        const anchorProject =
          (requestedProjectId
            ? placementProjects.find((p) => p.projectId === requestedProjectId)
            : undefined) ??
          (request.projectKind === "scratch" ||
          effectivePolicy.preferredHome.projectKind === "scratch"
            ? (placementProjects.find(
                (p) =>
                  p.isScratch &&
                  !p.archived &&
                  (!effectivePolicy.preferredHome.environmentId ||
                    p.environmentId === effectivePolicy.preferredHome.environmentId),
              ) ?? placementProjects.find((p) => p.isScratch && !p.archived))
            : undefined) ??
          placementProjects.find((p) => !p.archived);

        const decisionId = NodeCrypto.randomUUID();
        const createdAt = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + ttlMs).toISOString();

        if (!anchorProject) {
          return {
            decisionId,
            createdAt,
            expiresAt,
            source,
            stale,
            action: "waiting" as const,
            environmentId: null,
            hostLabel: null,
            projectId: null,
            modelSelection: null,
            startCleanSession: false,
            landingLine: `Waiting on ${hereLabel}: no matching project available.`,
            reason: "no matching project available",
          };
        }

        const pref = normalizeModelPreference(
          request.modelPreference ?? effectivePolicy.preferredHome.modelPreference,
        );
        const launch = pickWorkLaunchHost({
          anchorProject,
          projects: placementProjects,
          hosts,
          preference: pref,
          preferredHostId: (request.preferredEnvironmentId ??
            effectivePolicy.preferredHome.environmentId) as EnvironmentId,
          policy: effectivePolicy,
          now: nowMs,
        });

        if (!launch.ok) {
          return {
            decisionId,
            createdAt,
            expiresAt,
            source,
            stale,
            action: "waiting" as const,
            environmentId: null,
            hostLabel: hereLabel,
            projectId: anchorProject.projectId,
            modelSelection: null,
            startCleanSession: false,
            landingLine: launch.reason,
            reason: launch.reason,
          };
        }

        return {
          decisionId,
          createdAt,
          expiresAt,
          source,
          stale,
          action: "launch" as const,
          environmentId: launch.host.environmentId,
          hostLabel: launch.host.label,
          projectId: launch.project.projectId,
          modelSelection:
            request.pinned === true
              ? { ...launch.route.selection, pinned: true }
              : launch.route.selection,
          startCleanSession: false,
          landingLine: launch.reason,
          reason: null,
        };
      });

    const decide: EstatePlacementService["Service"]["decide"] = (request, options) =>
      Effect.gen(function* () {
        const policy = yield* loadPolicy();
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const key = decisionKey(request);
        const { environmentId: hereId } = yield* readLocalIdentity;
        const isAuthority =
          policy.authority.role !== "vps" ||
          !policy.authority.environmentId ||
          hereId === policy.authority.environmentId;

        let computed: PlacementDecision;
        if (!isAuthority && !options?.forwarded) {
          const remote = yield* forwardToAuthority("/api/placement/decide", request, policy);
          if (remote) {
            computed = { ...remote, source: "authority", stale: false };
          } else {
            const cached = readLastGoodCache(key);
            if (cached) {
              computed = {
                ...cached,
                decisionId: NodeCrypto.randomUUID(),
                createdAt: new Date(nowMs).toISOString(),
                expiresAt: new Date(nowMs + policy.authority.decisionTtlMs).toISOString(),
                source: "cache",
                stale: true,
              };
            } else {
              computed = yield* decideLocally(request, policy, "local", true);
            }
          }
        } else {
          computed = yield* decideLocally(
            request,
            policy,
            isAuthority ? "authority" : "local",
            false,
          );
        }

        if (!computed.stale && computed.action === "launch") {
          yield* writeLastGoodCache(key, computed);
        }
        pruneHeld(nowMs);
        held.set(computed.decisionId, {
          decision: computed,
          request,
          expiresAtMs: Date.parse(computed.expiresAt),
        });
        return computed;
      });

    const confirm: EstatePlacementService["Service"]["confirm"] = (input, options) =>
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        pruneHeld(nowMs);
        const prior = held.get(input.decisionId);
        const req = input.request ?? prior?.request;
        if (!req) {
          return yield* decide({ kind: "launch" }, options);
        }
        const policy = yield* loadPolicy();
        const { environmentId: hereId } = yield* readLocalIdentity;
        const isAuthority =
          policy.authority.role !== "vps" ||
          !policy.authority.environmentId ||
          hereId === policy.authority.environmentId;

        let fresh: PlacementDecision;
        if (!isAuthority && !options?.forwarded) {
          const remote = yield* forwardToAuthority(
            "/api/placement/confirm",
            { decisionId: input.decisionId, request: req },
            policy,
          );
          fresh = remote
            ? { ...remote, source: "authority", stale: false }
            : yield* decide(req, { forwarded: true });
        } else {
          fresh = yield* decide(req, options);
        }

        const changed =
          prior === undefined ||
          prior.decision.environmentId !== fresh.environmentId ||
          prior.decision.projectId !== fresh.projectId ||
          prior.decision.landingLine !== fresh.landingLine;
        return { ...fresh, changed };
      });

    const evaluateMoveWithLivePool: EstatePlacementService["Service"]["evaluateMoveWithLivePool"] =
      (input) =>
        Effect.gen(function* () {
          const policy = yield* loadPolicy();
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const sourceProviders: ReadonlyArray<ServerProvider> = Option.isSome(providersSvc)
            ? yield* providersSvc.value.getProviders
            : [];
          const sourceSettings = Option.isSome(settingsSvc)
            ? yield* settingsSvc.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          const bridgeBuckets = Option.isSome(poolSvc)
            ? ((yield* poolSvc.value.getPoolStatus()) ?? undefined)
            : undefined;
          return evaluateAutomaticMove({
            ...input,
            sourceHealth: sampleLocalPressure(policy),
            sourceProviders,
            sourceSettings,
            sourceBridgeBuckets: bridgeBuckets,
            policy,
            now: nowMs,
          });
        });

    return EstatePlacementService.of({
      loadPolicy,
      setDraining,
      isDraining,
      cloudWakeUrl,
      overflowAccount,
      canRunOverflowAccount,
      localStarved,
      cloudAvailability,
      withCloudAdmission: cloudAdmission.withPermit,
      hostSnapshot,
      fetchPeerHostSnapshot,
      decide,
      confirm,
      evaluateMoveWithLivePool,
    });
  });

export const layer = Layer.effect(EstatePlacementService, makeEstatePlacementService());
