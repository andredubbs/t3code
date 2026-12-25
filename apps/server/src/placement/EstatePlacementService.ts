import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type {
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type {
  PlacementConfirmRequest,
  PlacementDecision,
  PlacementDecisionRequest,
} from "@t3tools/contracts/environmentHttp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  DEFAULT_EMPTY_POLICY,
  evaluateAutomaticMove,
  type HostHealthSample,
  mergePolicyWithLimits,
  pickWorkLaunchHost,
  type PlacementPolicy,
  type WorkModelPreference,
  type WorkPlacementHost,
  type WorkPlacementProject,
} from "@t3tools/shared/workPlacement";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProviderPoolLeaseService } from "../orchestration-v2/ProviderPoolAdmission.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";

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

function readJsonFileSync(path: string): unknown {
  try {
    return JSON.parse(NodeFs.readFileSync(path, "utf8"));
  } catch {
    return null;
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
  const loadPerCpu = (NodeOs.loadavg()[0] ?? 0) / ncpu;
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
  return { loadPerCpu, diskFreeBytes, diskFreePct };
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

export class EstatePlacementService extends Context.Service<
  EstatePlacementService,
  {
    readonly loadPolicy: () => Effect.Effect<PlacementPolicy>;
    readonly decide: (request: PlacementDecisionRequest) => Effect.Effect<PlacementDecision>;
    readonly confirm: (input: PlacementConfirmRequest) => Effect.Effect<PlacementDecision>;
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

export const makeEstatePlacementService = Effect.gen(function* () {
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const providersSvc = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const projectsSvc = yield* Effect.serviceOption(ProjectService.ProjectService);
  const settingsSvc = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const poolSvc = yield* Effect.serviceOption(ProviderPoolLeaseService);

  const policyCache: PolicyCache = {
    policyMtimeMs: -2,
    limitsMtimeMs: -2,
    policy: DEFAULT_EMPTY_POLICY,
  };
  const held = new Map<string, HeldDecisionEntry>();

  const loadPolicy = Effect.sync((): PlacementPolicy => {
    const pMtime = fileMtimeSync(DEFAULT_POLICY_PATH);
    const lMtime = fileMtimeSync(DEFAULT_LIMITS_PATH);
    if (pMtime === policyCache.policyMtimeMs && lMtime === policyCache.limitsMtimeMs) {
      return policyCache.policy;
    }
    const rawPolicy = readJsonFileSync(DEFAULT_POLICY_PATH);
    const rawLimits = readJsonFileSync(DEFAULT_LIMITS_PATH);
    const merged = mergePolicyWithLimits(rawPolicy, rawLimits);
    policyCache.policyMtimeMs = pMtime;
    policyCache.limitsMtimeMs = lMtime;
    policyCache.policy = merged;
    return merged;
  });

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
    const raw = readJsonFileSync(DEFAULT_CACHE_PATH);
    if (!raw || typeof raw !== "object") return null;
    const entry = (raw as Record<string, unknown>)[key];
    if (!entry || typeof entry !== "object") return null;
    return entry as PlacementDecision;
  };

  const writeLastGoodCache = (key: string, decision: PlacementDecision) =>
    Effect.gen(function* () {
      const existing = readJsonFileSync(DEFAULT_CACHE_PATH);
      const map =
        existing && typeof existing === "object" ? { ...(existing as Record<string, unknown>) } : {};
      map[key] = decision;
      yield* writeFileStringAtomically(DEFAULT_CACHE_PATH, JSON.stringify(map, null, 2)).pipe(
        Effect.ignore,
      );
    });

  const decideLocally = Effect.fn("EstatePlacementService.decideLocally")(function* (
    request: PlacementDecisionRequest,
    policy: PlacementPolicy,
    source: "authority" | "local",
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const ttlMs = policy.authority.decisionTtlMs;
    const hereId = Option.isSome(environment)
      ? yield* environment.value.getEnvironmentId
      : ("local" as EnvironmentId);
    const hereLabel = Option.isSome(environment)
      ? ((yield* environment.value.getServerConfig).environment.label ?? policy.preferredHome.label)
      : policy.preferredHome.label;
    const providers: ReadonlyArray<ServerProvider> = Option.isSome(providersSvc)
      ? yield* providersSvc.value.getProviders
      : [];
    const settings = Option.isSome(settingsSvc)
      ? yield* settingsSvc.value.getSettings
      : undefined;
    const bridgeBuckets = Option.isSome(poolSvc)
      ? ((yield* poolSvc.value.getPoolStatus()) ?? undefined)
      : undefined;
    const allProjects = Option.isSome(projectsSvc)
      ? yield* projectsSvc.value.listProjects.pipe(Effect.orElseSucceed(() => []))
      : [];

    const placementProjects: WorkPlacementProject[] = allProjects.map((project) => ({
      environmentId: hereId,
      projectId: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity?.canonicalKey ?? null,
      isScratch: project.workspaceRoot.endsWith("/.t3/scratch"),
      archived: project.archivedAt != null,
    }));

    const localHost: WorkPlacementHost = {
      environmentId: hereId,
      label: hereLabel,
      connected: true,
      health: sampleLocalHostHealth(),
      providers,
      settings,
      bridgeBuckets,
    };

    const anchorProject =
      (request.projectId
        ? placementProjects.find((p) => p.projectId === request.projectId)
        : undefined) ??
      (request.projectKind === "scratch" || policy.preferredHome.projectKind === "scratch"
        ? placementProjects.find((p) => p.isScratch && !p.archived)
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
        stale: false,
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
      request.modelPreference ?? policy.preferredHome.modelPreference,
    );
    const launch = pickWorkLaunchHost({
      anchorProject,
      projects: placementProjects,
      hosts: [localHost],
      preference: pref,
      preferredHostId:
        (request.preferredEnvironmentId ?? policy.preferredHome.environmentId) as EnvironmentId,
      policy,
      now: nowMs,
    });

    if (!launch.ok) {
      return {
        decisionId,
        createdAt,
        expiresAt,
        source,
        stale: false,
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
      stale: false,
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

  const decide: EstatePlacementService["Service"]["decide"] = Effect.fn(
    "EstatePlacementService.decide",
  )(function* (request) {
    const policy = yield* loadPolicy;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const key = decisionKey(request);
    const source: "authority" | "local" =
      policy.authority.role === "vps" ? "authority" : "local";

    const computed = yield* decideLocally(request, policy, source).pipe(
      Effect.catch(() => {
        const cached = readLastGoodCache(key);
        if (cached) {
          return Effect.succeed({
            ...cached,
            decisionId: NodeCrypto.randomUUID(),
            createdAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + policy.authority.decisionTtlMs).toISOString(),
            source: "cache" as const,
            stale: true,
          });
        }
        return Effect.succeed({
          decisionId: NodeCrypto.randomUUID(),
          createdAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + policy.authority.decisionTtlMs).toISOString(),
          source: "local" as const,
          stale: true,
          action: "waiting" as const,
          environmentId: null,
          hostLabel: null,
          projectId: null,
          modelSelection: null,
          startCleanSession: false,
          landingLine: "Placement service temporarily unavailable.",
          reason: "authority unavailable and no cached decision",
        });
      }),
    );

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

  const confirm: EstatePlacementService["Service"]["confirm"] = Effect.fn(
    "EstatePlacementService.confirm",
  )(function* (input) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    pruneHeld(nowMs);
    const prior = held.get(input.decisionId);
    const req = input.request ?? prior?.request;
    if (!req) {
      return yield* decide({ kind: "launch" });
    }
    // Re-evaluate live truth at send time so a host starting drain or exhausting a seat
    // between preview and send always lands on the updated answer and returns that line.
    const fresh = yield* decide(req);
    const changed =
      prior === undefined ||
      prior.decision.environmentId !== fresh.environmentId ||
      prior.decision.projectId !== fresh.projectId ||
      prior.decision.landingLine !== fresh.landingLine;
    return { ...fresh, changed };
  });

  const evaluateMoveWithLivePool: EstatePlacementService["Service"]["evaluateMoveWithLivePool"] =
    Effect.fn("EstatePlacementService.evaluateMoveWithLivePool")(function* (input) {
      const policy = yield* loadPolicy;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const sourceProviders: ReadonlyArray<ServerProvider> = Option.isSome(providersSvc)
        ? yield* providersSvc.value.getProviders
        : [];
      const sourceSettings = Option.isSome(settingsSvc)
        ? yield* settingsSvc.value.getSettings
        : undefined;
      const bridgeBuckets = Option.isSome(poolSvc)
        ? ((yield* poolSvc.value.getPoolStatus()) ?? undefined)
        : undefined;
      return evaluateAutomaticMove({
        ...input,
        sourceHealth: sampleLocalHostHealth(),
        sourceProviders,
        sourceSettings,
        sourceBridgeBuckets: bridgeBuckets,
        policy,
        now: nowMs,
      });
    });

  return EstatePlacementService.of({
    loadPolicy,
    decide,
    confirm,
    evaluateMoveWithLivePool,
  });
});

export const layer = Layer.effect(EstatePlacementService, makeEstatePlacementService);
