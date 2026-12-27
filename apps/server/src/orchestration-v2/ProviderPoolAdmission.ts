import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/orchestratorMcp";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import type { BridgePoolBucketStatus, BridgePoolRoute } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ServerConfig from "../config.ts";

const PersistedAttemptLease = Schema.Struct({
  attemptId: Schema.String,
  leaseId: Schema.String,
  bucket: Schema.String,
  seatId: Schema.String,
  target: Schema.String,
  model: Schema.optionalKey(Schema.String),
  runId: Schema.String,
  threadId: Schema.String,
  acquiredAt: Schema.String,
  expiresAt: Schema.String,
});
type PersistedAttemptLease = typeof PersistedAttemptLease.Type;

const LeaseState = Schema.fromJsonString(Schema.Array(PersistedAttemptLease));
const decodeState = Schema.decodeUnknownOption(LeaseState);
const encodeState = Schema.encodeEffect(LeaseState);
const BridgeLeaseTarget = Schema.Union([
  Schema.String,
  Schema.Struct({
    providerInstanceId: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
  }),
]);
const decodeAcquisition = Schema.decodeUnknownOption(
  Schema.Struct({
    bucket: Schema.optional(Schema.String),
    seatId: Schema.optional(Schema.String),
    target: Schema.optional(BridgeLeaseTarget),
    leaseId: Schema.optional(Schema.String),
    lease: Schema.Struct({
      id: Schema.optional(Schema.String),
      leaseId: Schema.optional(Schema.String),
      bucket: Schema.optional(Schema.String),
      seatId: Schema.optional(Schema.String),
      target: Schema.optional(BridgeLeaseTarget),
      acquiredAt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      expiresAt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    }),
  }),
);
const decodeRawLeaseId = Schema.decodeUnknownOption(
  Schema.Struct({
    leaseId: Schema.optional(Schema.String),
    lease: Schema.optional(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        leaseId: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const BridgeDenialRejection = Schema.Struct({
  gate: Schema.optional(Schema.NullOr(Schema.String)),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  evidence: Schema.optional(
    Schema.Struct({
      remainingPct: Schema.optional(Schema.NullOr(Schema.Number)),
      remainingPercent: Schema.optional(Schema.NullOr(Schema.Number)),
      active: Schema.optional(Schema.NullOr(Schema.Number)),
      max: Schema.optional(Schema.NullOr(Schema.Number)),
      until: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      holdUntil: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      resumeAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      resetAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      resetsAt: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
      note: Schema.optional(Schema.NullOr(Schema.String)),
      serialQueue: Schema.optional(Schema.NullOr(Schema.Boolean)),
      queuePosition: Schema.optional(Schema.NullOr(Schema.Number)),
      queueDepth: Schema.optional(Schema.NullOr(Schema.Number)),
      retryAfterMs: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
});
// The bridge's shared admission contract emits this canonical verdict. T3
// consumes it instead of re-deriving refusal precedence from raw gates.
const BridgeDenialClassification = Schema.Struct({
  code: Schema.String,
  usageLimit: Schema.Boolean,
  retryable: Schema.Boolean,
  resetAt: Schema.optional(Schema.NullOr(Schema.String)),
  resumeAt: Schema.optional(Schema.NullOr(Schema.String)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeDenial = Schema.decodeUnknownOption(
  Schema.Struct({
    reason: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    resetAt: Schema.optional(Schema.NullOr(Schema.String)),
    resumeAt: Schema.optional(Schema.NullOr(Schema.String)),
    contractVersion: Schema.optional(Schema.Number),
    classification: Schema.optional(BridgeDenialClassification),
    queue: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          bucket: Schema.optional(Schema.String),
          position: Schema.optional(Schema.Number),
          depth: Schema.optional(Schema.Number),
          retryAfterMs: Schema.optional(Schema.Number),
        }),
      ),
    ),
    rejected: Schema.optional(Schema.Array(BridgeDenialRejection)),
    rejectedAlternatives: Schema.optional(Schema.Array(BridgeDenialRejection)),
  }),
);

const decodeRecommendations = Schema.decodeUnknownOption(
  Schema.Struct({ recommendations: Schema.Array(Schema.Unknown) }),
);
/** Per tier, the accounts to use next, best first. */
const POOL_CHAINS = Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.Unknown)));
const decodePoolStatus = Schema.decodeUnknownOption(
  Schema.Struct({
    buckets: Schema.Array(Schema.Unknown),
    chains: POOL_CHAINS,
    spendFirst: Schema.optional(Schema.Array(Schema.Unknown)),
    interactiveReservePct: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);
type PoolStatusReply = Option.Option.Value<ReturnType<typeof decodePoolStatus>>;
const decodeSentWalls = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      updatedAt: Schema.String,
      buckets: Schema.Array(Schema.Unknown),
      chains: POOL_CHAINS,
      spendFirst: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
);
const decodeSpendOrder = Schema.decodeUnknownOption(
  Schema.Struct({
    pool: Schema.String,
    providerInstanceId: Schema.String,
    rank: Schema.Number,
    endsAt: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodePoolBucket = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    seat: Schema.String,
    providerInstanceId: Schema.optional(Schema.NullOr(Schema.String)),
    t3Instance: Schema.optional(Schema.NullOr(Schema.String)),
    models: Schema.optional(Schema.Array(Schema.String)),
    funding: Schema.optional(Schema.NullOr(Schema.String)),
    chargeType: Schema.optional(Schema.NullOr(Schema.String)),
    expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
    privacy: Schema.optional(Schema.Array(Schema.String)),
    surfaces: Schema.optional(Schema.Array(Schema.String)),
    status: Schema.optional(Schema.NullOr(Schema.String)),
    t3CooldownUntil: Schema.optional(Schema.NullOr(Schema.String)),
    creditOverflow: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          available: Schema.Boolean,
          unlimited: Schema.optional(Schema.Boolean),
          remaining: Schema.optional(Schema.NullOr(Schema.Number)),
          unit: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    windows: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.optional(Schema.NullOr(Schema.String)),
          remainingPercent: Schema.optional(Schema.NullOr(Schema.Number)),
          usedPercent: Schema.optional(Schema.NullOr(Schema.Number)),
          resetAt: Schema.optional(Schema.NullOr(Schema.String)),
          resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    availability: Schema.optional(
      Schema.Struct({
        remainingPercent: Schema.optional(Schema.NullOr(Schema.Number)),
        resetAt: Schema.optional(Schema.NullOr(Schema.String)),
        blockers: Schema.optional(
          Schema.Array(
            Schema.Struct({
              gate: Schema.optional(Schema.NullOr(Schema.String)),
              summary: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
      }),
    ),
  }),
);
const decodeChainRoute = Schema.decodeUnknownOption(
  Schema.Struct({
    bucket: Schema.NonEmptyString,
    providerInstanceId: Schema.NonEmptyString,
    model: Schema.NonEmptyString,
    options: Schema.optional(Schema.Unknown),
    unproven: Schema.optional(Schema.Boolean),
  }),
);
const decodeRecommendation = Schema.decodeUnknownOption(
  Schema.Struct({
    rank: Schema.optional(Schema.Number),
    seatId: Schema.optional(Schema.NonEmptyString),
    target: Schema.Struct({
      providerInstanceId: Schema.optional(Schema.NonEmptyString),
      model: Schema.NonEmptyString,
      options: Schema.optional(Schema.Unknown),
    }),
    decisionTrace: Schema.optional(
      Schema.Struct({
        funding: Schema.optional(Schema.Struct({ class: Schema.optional(Schema.String) })),
      }),
    ),
  }),
);
const decodeOptions = Schema.decodeUnknownOption(ProviderOptionSelections);
const poolRoleByTaskRole = {
  implementation: "bulk_code_research",
  research: "bulk_code_research",
  review: "mid_review",
  design: "frontier_lead",
  test: "bulk_code_research",
  general: "bulk_code_research",
} as const satisfies Record<OrchestratorMcpTaskRole, string>;

export type ProviderRecommendation = {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly options: ReadonlyArray<ProviderOptionSelection>;
  /** The bridge's funding class: F0 free, F1 subscription, F3 paid. */
  readonly funding?: string;
};

/** Why a lease sits on the account it does; the bridge copies it to the attempt receipt. */
export type LeasePinReason =
  | "explicit_user"
  | "delegated_subagent"
  | "workflow_step"
  | "usage_limit_fallback"
  | "restart_continuation";

/**
 * The turn is bound to its account before the lease is asked for, so the lease alone cannot say who
 * chose it. The run and its thread lineage can: an automatic continuation inherits the choice, a
 * subagent or workflow step was assigned by the agent that started it, and the rest are the user's.
 */
export const leasePinReason = (
  run: {
    readonly usageLimitContinuationOfRunId?: unknown;
    readonly restartContinuationOfRunId?: unknown;
    readonly delegatedTaskId?: unknown;
  },
  lineage: {
    readonly relationshipToParent: string | null;
    readonly workflowStep?: boolean | undefined;
  },
): LeasePinReason =>
  run.usageLimitContinuationOfRunId !== undefined
    ? "usage_limit_fallback"
    : run.restartContinuationOfRunId !== undefined
      ? "restart_continuation"
      : lineage.workflowStep === true
        ? "workflow_step"
        : lineage.relationshipToParent === "subagent" || run.delegatedTaskId !== undefined
          ? "delegated_subagent"
          : "explicit_user";

type AcquireAttemptLease = {
  readonly attemptId: string;
  readonly runId: string;
  readonly threadId: string;
  /** The thread that started this one; the bridge finds that thread's live attempt as the parent. */
  readonly parentThreadId?: string | undefined;
  readonly pinReason?: LeasePinReason | undefined;
  readonly providerInstanceId: string;
  readonly model?: string;
  readonly requireVerifiedTarget?: boolean;
  readonly lane: "interactive" | "batch";
  readonly explicitTarget: boolean;
  readonly role?: string;
  readonly ttlSeconds?: number;
  readonly nowMs?: number;
};

type DeniedAttemptLease = {
  readonly kind: "denied";
  readonly reason: string;
  readonly message: string;
  readonly resetAt: string | null;
  readonly serialQueueWait?: {
    readonly retryAfterMs: number;
    readonly position?: number;
    readonly depth?: number;
  };
};

type AttemptLeaseAdmission =
  | { readonly kind: "acquired"; readonly lease: PersistedAttemptLease }
  | DeniedAttemptLease
  | { readonly kind: "bypassed"; readonly reason: string };

const exactTargetMismatch: DeniedAttemptLease = {
  kind: "denied",
  reason: "exact_target_mismatch",
  message: "The provider pool returned a different account or model than the one selected.",
  resetAt: null,
};

const unverifiedTarget: DeniedAttemptLease = {
  kind: "denied",
  reason: "pool_target_unverified",
  message: "The cloud worker could not verify the selected account with its provider pool.",
  resetAt: null,
};

export type ReleaseAttemptLease = {
  readonly attemptId: string;
  readonly outcome: "ok" | "rate_limited" | "error" | "timeout" | "cancelled";
  readonly statusCode?: number;
  readonly resetAt?: string | null;
  readonly reason?: string;
  readonly durationMs?: number;
  /**
   * The model the run actually used. The lease is acquired by account, so the pool cannot know it;
   * without it a refused free model cools the paid bucket that happened to hold the lease.
   */
  readonly servedModel?: string;
};

export class ProviderPoolDeniedError extends Schema.TaggedError<
  ProviderPoolDeniedError,
  { readonly brand: unique symbol }
>()("ProviderPoolDeniedError", {
  reason: Schema.String,
  message: Schema.String,
  resetAt: Schema.NullOr(Schema.String),
}) {}

export class ProviderPoolLeaseService extends Context.Service<
  ProviderPoolLeaseService,
  {
    readonly recommendProviderTarget: (request: {
      readonly role: OrchestratorMcpTaskRole;
      readonly lane: AcquireAttemptLease["lane"];
      readonly threadId?: string;
      readonly excludeInstanceIds?: ReadonlyArray<string>;
      readonly count?: number;
    }) => Effect.Effect<ReadonlyArray<ProviderRecommendation> | null>;
    readonly getPoolStatus: () => Effect.Effect<ReadonlyArray<BridgePoolBucketStatus> | null>;
    readonly acquireAttemptLease: (
      request: AcquireAttemptLease,
    ) => Effect.Effect<AttemptLeaseAdmission>;
    readonly releaseAttemptLease: (request: ReleaseAttemptLease) => Effect.Effect<void>;
    readonly reconcileOrphanedLeases: () => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ProviderPoolAdmission/ProviderPoolLeaseService") {}

const bridgeConfig = Config.all({
  keyFile: Config.option(Config.NonEmptyString("T3_QUOTA_POOL_KEY_FILE")),
  port: Config.Port("T3_QUOTA_POOL_PORT").pipe(Config.withDefault(8790)),
}).pipe(Config.option);

/**
 * Launch order must not decide whether turns consult the pool: an app relaunched at login can
 * start before the environment is set, and every turn then skips the pool in silence. The
 * installed server (home `~/.t3`) falls back to the bridge's own key and its usual lease file.
 * Any other home, as in tests and dev servers, stays isolated.
 */
export function installedPoolDefaults(
  userHome: string,
  server: { readonly baseDir: string; readonly stateDir: string } | undefined,
  path: Path.Path,
) {
  if (server === undefined || path.resolve(server.baseDir) !== path.join(userHome, ".t3")) return;
  return {
    keyFile: path.join(userHome, ".config/t3-limits-bridge/management-key"),
    stateFile: path.join(server.stateDir, "provider-pool-leases.json"),
  };
}

function isoTime(value: string | number | undefined, fallback: number) {
  return DateTime.formatIso(
    DateTime.make(value ?? fallback).pipe(Option.getOrElse(() => DateTime.makeUnsafe(fallback))),
  );
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const bridge = Option.getOrUndefined(
    yield* bridgeConfig.pipe(Effect.orElseSucceed(() => Option.none())),
  );
  const defaults = installedPoolDefaults(
    NodeOS.homedir(),
    Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig)),
    path,
  );
  const keyFile =
    (bridge === undefined ? undefined : Option.getOrUndefined(bridge.keyFile)) ??
    (defaults !== undefined &&
    (yield* fs.exists(defaults.keyFile).pipe(Effect.orElseSucceed(() => false)))
      ? defaults.keyFile
      : undefined);
  const stateFile =
    Option.getOrUndefined(
      yield* Config.option(Config.NonEmptyString("T3_QUOTA_POOL_LEASE_STATE_FILE")).pipe(
        Effect.orElseSucceed(() => Option.none()),
      ),
    ) ?? (keyFile === undefined ? undefined : defaults?.stateFile);
  const active = new Map<string, PersistedAttemptLease>();
  const pendingAcquisitions = new Map<
    string,
    {
      request: AcquireAttemptLease;
      result: Deferred.Deferred<AttemptLeaseAdmission>;
      stop: Deferred.Deferred<void>;
    }
  >();
  const durable = new Map<string, PersistedAttemptLease>();
  const orphans = new Map<string, PersistedAttemptLease>();
  const stateLock = yield* Semaphore.make(1);

  const saveState =
    stateFile === undefined
      ? Effect.void
      : stateLock.withPermit(
          Effect.gen(function* () {
            yield* writeFileStringAtomically({
              filePath: stateFile,
              contents: yield* encodeState([...durable.values()]),
            });
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
        );

  if (stateFile !== undefined) {
    const saved = yield* fs
      .readFileString(stateFile)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound"
            ? Effect.undefined
            : Effect.logWarning("Could not read provider pool lease state").pipe(
                Effect.as(undefined),
              ),
        ),
      );
    if (saved !== undefined) {
      const leases = decodeState(saved);
      if (Option.isNone(leases)) {
        yield* Effect.logWarning("Invalid provider pool lease state");
      } else {
        for (const lease of leases.value) {
          orphans.set(lease.attemptId, lease);
          durable.set(lease.attemptId, lease);
        }
      }
    }
  }

  const readKey =
    keyFile === undefined
      ? Effect.undefined
      : fs.readFileString(keyFile).pipe(
          Effect.map((contents) => contents.trim() || undefined),
          Effect.orElseSucceed(() => undefined),
        );

  const post = (key: string, endpoint: "acquire" | "release" | "recommend", body: object) =>
    HttpClientRequest.post(`http://127.0.0.1:${bridge?.port ?? 8790}/pool/${endpoint}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    }).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const get = (key: string, endpoint: "status?chain=1") =>
    HttpClientRequest.get(`http://127.0.0.1:${bridge?.port ?? 8790}/pool/${endpoint}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    }).pipe(
      http.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  // A silent bridge must not lift a cooldown it already reported: that is how work reached an
  // account the user had put on hold. Everything else still fails open.
  let lastBuckets: ReadonlyArray<BridgePoolBucketStatus> = [];
  const bucketsStillCooling = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const cooling = (bucket: BridgePoolBucketStatus) =>
      Date.parse(bucket.t3CooldownUntil ?? "") > nowMs;
    const seats = new Set(lastBuckets.filter(cooling).map((bucket) => bucket.seat));
    return {
      buckets: lastBuckets.filter((bucket) => seats.has(bucket.seat)),
      holds: (instanceId: string) => {
        const own = lastBuckets.filter(
          (bucket) => (bucket.providerInstanceId ?? bucket.seat) === instanceId,
        );
        return own.length > 0 && own.every(cooling);
      },
    };
  });

  /** With no pool here, the accounts the other machines last said are out. Their own sign-ins are never in it. */
  const readSentWalls = Effect.gen(function* () {
    if (defaults === undefined) return undefined;
    const folder = path.join(path.dirname(defaults.keyFile), "peer-cooldowns");
    const sent: Array<Option.Option.Value<ReturnType<typeof decodeSentWalls>>> = [];
    for (const name of yield* fs.readDirectory(folder)) {
      if (!name.endsWith(".json")) continue;
      const walls = decodeSentWalls(yield* fs.readFileString(path.join(folder, name)));
      if (Option.isSome(walls)) sent.push(walls.value);
    }
    sent.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const newest = sent[0];
    // A pool that has just started sends its walls before it has worked out a chain.
    const chains = sent.find((walls) => Object.keys(walls.chains ?? {}).length > 0)?.chains;
    const nowMs = yield* Clock.currentTimeMillis;
    // A wall ends at its own reset, however long ago it was sent.
    const standing = newest?.buckets.filter((raw) => {
      const resetAt = Option.getOrUndefined(decodePoolBucket(raw))?.availability?.resetAt;
      return resetAt == null || Date.parse(resetAt) > nowMs;
    });
    // A place in the order ends at the refill it was about.
    const spendFirst = (newest?.spendFirst ?? []).filter((raw) => {
      const endsAt = Option.getOrUndefined(decodeSpendOrder(raw))?.endsAt;
      return endsAt == null || Date.parse(endsAt) > nowMs;
    });
    return standing === undefined || standing.length === 0
      ? undefined
      : { buckets: standing, chains, spendFirst };
  }).pipe(Effect.orElseSucceed(() => undefined));

  const readPoolStatus = Effect.fn("ProviderPoolLeaseService.readPoolStatus")(
    function* () {
      const key = yield* readKey;
      let parsed: PoolStatusReply | undefined;
      if (key === undefined) {
        parsed = yield* readSentWalls;
      } else {
        const response = yield* get(key, "status?chain=1");
        if (response.status !== 200) return null;
        parsed = Option.getOrUndefined(decodePoolStatus(yield* response.json));
      }
      if (parsed === undefined) return null;
      const spendFirst = (parsed.spendFirst ?? []).flatMap((raw) =>
        Option.toArray(decodeSpendOrder(raw)),
      );
      const routes = new Map<string, Array<BridgePoolRoute>>();
      for (const family of ["low-cost", "workhorse", "frontier"] as const) {
        for (const [rank, raw] of (parsed.chains?.[family] ?? []).entries()) {
          const route = Option.getOrUndefined(decodeChainRoute(raw));
          if (route === undefined) continue;
          const options = Option.getOrElse(decodeOptions(route.options), () => []);
          routes.set(route.bucket, [
            ...(routes.get(route.bucket) ?? []),
            {
              family,
              rank,
              providerInstanceId: route.providerInstanceId,
              model: route.model,
              ...(options.length === 0 ? {} : { options }),
              ...(route.unproven === true ? { unproven: true } : {}),
            },
          ]);
        }
      }
      return parsed.buckets.flatMap((raw): ReadonlyArray<BridgePoolBucketStatus> => {
        const bucket = Option.getOrUndefined(decodePoolBucket(raw));
        if (bucket === undefined) return [];
        return [
          {
            id: bucket.id,
            seat: bucket.seat,
            ...(routes.has(bucket.id) ? { routes: routes.get(bucket.id) } : {}),
            ...(spendFirst.length === 0 ? {} : { spendFirst }),
            ...(bucket.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: bucket.providerInstanceId }),
            ...(bucket.t3Instance === undefined ? {} : { t3Instance: bucket.t3Instance }),
            ...(bucket.models === undefined ? {} : { models: bucket.models }),
            ...(bucket.funding === undefined ? {} : { funding: bucket.funding }),
            ...(bucket.chargeType === undefined ? {} : { chargeType: bucket.chargeType }),
            ...(bucket.expiresAt === undefined ? {} : { expiresAt: bucket.expiresAt }),
            ...(bucket.privacy === undefined ? {} : { privacy: bucket.privacy }),
            ...(bucket.surfaces === undefined ? {} : { surfaces: bucket.surfaces }),
            ...(bucket.status === undefined ? {} : { status: bucket.status }),
            ...(bucket.t3CooldownUntil === undefined
              ? {}
              : { t3CooldownUntil: bucket.t3CooldownUntil }),
            ...(bucket.creditOverflow === undefined
              ? {}
              : { creditOverflow: bucket.creditOverflow }),
            ...(bucket.windows === undefined ? {} : { windows: bucket.windows }),
            ...(bucket.availability?.remainingPercent === undefined
              ? {}
              : { remainingPercent: bucket.availability.remainingPercent }),
            ...(bucket.availability?.resetAt === undefined
              ? {}
              : { resetAt: bucket.availability.resetAt }),
            ...(parsed.interactiveReservePct == null
              ? {}
              : { interactiveReservePct: parsed.interactiveReservePct }),
            ...(bucket.availability?.blockers === undefined
              ? {}
              : { blockers: bucket.availability.blockers }),
          },
        ];
      });
    },
    Effect.timeout("1500 millis"),
    Effect.orElseSucceed(() => null),
  );

  const getPoolStatus = Effect.fn("ProviderPoolLeaseService.getPoolStatus")(function* () {
    const read = yield* readPoolStatus();
    if (read !== null) {
      lastBuckets = read;
      return read;
    }
    const { buckets } = yield* bucketsStillCooling;
    return buckets.length > 0 ? buckets : null;
  });

  const recommendProviderTarget = Effect.fn("ProviderPoolLeaseService.recommendProviderTarget")(
    function* (
      request: Parameters<ProviderPoolLeaseService["Service"]["recommendProviderTarget"]>[0],
    ) {
      const key = yield* readKey;
      if (key === undefined) return null;
      const response = yield* post(key, "recommend", {
        role: poolRoleByTaskRole[request.role],
        surface: "t3",
        lane: request.lane,
        count: request.count ?? 3,
        exclude: request.excludeInstanceIds ?? [],
        ...(request.threadId === undefined ? {} : { threadId: request.threadId }),
      });
      if (response.status !== 200) return null;
      const result = Option.getOrUndefined(decodeRecommendations(yield* response.json));
      if (result === undefined) return null;
      return result.recommendations
        .flatMap((value, index) => {
          const candidate = Option.getOrUndefined(decodeRecommendation(value));
          const providerInstanceId = candidate?.target.providerInstanceId ?? candidate?.seatId;
          if (candidate === undefined || providerInstanceId === undefined) return [];
          const funding = candidate.decisionTrace?.funding?.class;
          return [
            {
              rank: candidate.rank ?? index + 1,
              providerInstanceId,
              model: candidate.target.model,
              options: Option.getOrElse(decodeOptions(candidate.target.options), () => []),
              ...(funding === undefined ? {} : { funding }),
            },
          ];
        })
        .toSorted((left, right) => left.rank - right.rank);
    },
    Effect.timeout("750 millis"),
    Effect.orElseSucceed(() => null),
  );

  const release = Effect.fnUntraced(function* (
    lease: PersistedAttemptLease,
    request: ReleaseAttemptLease,
  ) {
    const sent = yield* Effect.gen(function* () {
      const key = yield* readKey;
      if (key === undefined) return false;
      const response = yield* post(key, "release", { leaseId: lease.leaseId, ...request });
      return response.status >= 200 && response.status < 300;
    }).pipe(
      Effect.interruptible,
      Effect.timeout("750 millis"),
      Effect.orElseSucceed(() => false),
    );
    if (!sent) return false;
    durable.delete(lease.attemptId);
    return yield* saveState.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  const acquire = Effect.fnUntraced(function* (
    request: AcquireAttemptLease,
  ): Effect.fn.Return<AttemptLeaseAdmission> {
    if (keyFile === undefined) return { kind: "bypassed", reason: "bridge_unconfigured" };
    const ttlSeconds = request.ttlSeconds ?? 900;
    let status: number | undefined;
    const response = yield* Effect.gen(function* () {
      const key = yield* readKey;
      if (key === undefined) return undefined;
      const response = yield* post(key, "acquire", {
        attemptId: request.attemptId,
        threadId: request.threadId,
        parentThreadId: request.parentThreadId,
        pinReason: request.pinReason,
        exactTarget: request.explicitTarget ? request.providerInstanceId : undefined,
        exactModel: request.explicitTarget ? request.model : undefined,
        lane: request.lane,
        role: request.role,
        surface: "t3",
        owner: "t3-server",
        ttlSeconds,
      });
      status = response.status;
      return status === 200 || status === 503
        ? yield* response.json.pipe(Effect.orElseSucceed(() => null))
        : null;
    }).pipe(Effect.interruptible, Effect.timeout("750 millis"), Effect.result);
    const body = response._tag === "Success" ? response.success : undefined;
    if (status === 503) {
      const denial = Option.getOrUndefined(decodeDenial(body));
      const rejections = denial?.rejected ?? denial?.rejectedAlternatives ?? [];
      const concurrencyRejection = rejections.find(
        (entry) =>
          entry.summary === "concurrency_saturated" || entry.reason === "concurrency_saturated",
      );
      if (concurrencyRejection !== undefined) {
        const activeCount = concurrencyRejection.evidence?.active;
        const maxCount = concurrencyRejection.evidence?.max;
        const slots =
          typeof activeCount === "number" && typeof maxCount === "number"
            ? ` (${activeCount}/${maxCount})`
            : "";
        const isSerialQueue =
          concurrencyRejection.evidence?.serialQueue === true || denial?.queue != null;
        const rawRetryAfter =
          concurrencyRejection.evidence?.retryAfterMs ?? denial?.queue?.retryAfterMs;
        const retryAfterMs =
          typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter)
            ? Math.min(10_000, Math.max(500, Math.round(rawRetryAfter)))
            : 2_000;
        const position =
          concurrencyRejection.evidence?.queuePosition ?? denial?.queue?.position ?? undefined;
        const depth =
          concurrencyRejection.evidence?.queueDepth ?? denial?.queue?.depth ?? undefined;
        return {
          kind: "denied",
          reason: "concurrency_saturated",
          message:
            denial?.message ??
            `This account is temporarily at its concurrent turn limit${slots}. Retry in a moment.`,
          resetAt: null,
          ...(isSerialQueue
            ? {
                serialQueueWait: {
                  retryAfterMs,
                  ...(typeof position === "number" ? { position } : {}),
                  ...(typeof depth === "number" ? { depth } : {}),
                },
              }
            : {}),
        };
      }
      // A pinned account the router has never heard of is a setup defect, not a
      // spent window. Name it so the thread reports the real cause.
      const unconfiguredRejection = rejections.find(
        (entry) => entry.reason === "exact_target_not_configured",
      );
      if (unconfiguredRejection !== undefined) {
        return {
          kind: "denied",
          reason: "exact_target_not_configured",
          message: denial?.message ?? "The provider pool does not route this model's account.",
          resetAt: null,
        };
      }
      const denialNowMs = yield* Clock.currentTimeMillis;
      const message =
        denial?.message ?? "The provider pool has no eligible capacity for this turn.";
      // The shared admission contract in ai-usage-tracker is the single owner
      // of refusal classification. When its canonical verdict is present, T3
      // consumes it verbatim: a reserve carries resumeAt, never a quota reset.
      if (denial?.classification !== undefined) {
        return {
          kind: "denied",
          reason: denial.classification.code,
          message,
          resetAt: denial.classification.usageLimit
            ? (denial.classification.resetAt ?? denial.resetAt ?? null)
            : null,
        };
      }
      // An older bridge reports a spent window at G8 with an exhausted reason or a bare zero.
      // A named cooldown or unverified reading takes precedence over its percentage.
      const isExplicitExhaustion = (entry: (typeof rejections)[number]) =>
        entry.gate === "G8" &&
        (entry.reason === "quota_exhausted" ||
          entry.reason === "exhausted" ||
          (entry.reason === undefined &&
            (entry.evidence?.remainingPct ?? entry.evidence?.remainingPercent) === 0));
      const quotaExhausted = rejections.some(isExplicitExhaustion);
      const exhaustion = rejections.find(isExplicitExhaustion);
      const exhaustionReset =
        exhaustion?.evidence?.resetAt ?? exhaustion?.evidence?.resetsAt ?? null;
      const derivedResetAt = quotaExhausted
        ? (denial?.resetAt ??
          (exhaustionReset !== null ? isoTime(exhaustionReset, denialNowMs) : null))
        : null;
      const cooldownRejection = rejections.find(
        (entry) =>
          typeof entry.reason === "string" &&
          (entry.reason === "cooldown" || entry.reason.endsWith("_cooldown")),
      );
      const quotaUnverifiedRejection = rejections.find(
        (entry) => entry.reason === "quota_unverified" || entry.reason === "stale",
      );
      return {
        kind: "denied",
        reason: quotaExhausted
          ? "quota_exhausted"
          : cooldownRejection !== undefined && typeof cooldownRejection.reason === "string"
            ? cooldownRejection.reason
            : quotaUnverifiedRejection !== undefined &&
                typeof quotaUnverifiedRejection.reason === "string"
              ? quotaUnverifiedRejection.reason
              : (denial?.reason ?? "pool_unavailable"),
        message,
        resetAt: derivedResetAt,
      };
    }
    if (status !== 200 && (yield* bucketsStillCooling).holds(request.providerInstanceId)) {
      return {
        kind: "denied",
        reason: "cooldown",
        message: `No eligible capacity for this turn. ${request.providerInstanceId} is cooling down.`,
        resetAt: null,
      };
    }
    if (response._tag === "Failure") {
      return {
        kind: "bypassed",
        reason: Cause.isTimeoutError(response.failure) ? "bridge_timeout" : "bridge_unreachable",
      };
    }
    if (status === undefined) return { kind: "bypassed", reason: "bridge_key_unavailable" };
    if (status !== 200) return { kind: "bypassed", reason: "bridge_http_error" };
    const result = Option.getOrUndefined(decodeAcquisition(body));
    const leaseId = result?.lease.id ?? result?.lease.leaseId ?? result?.leaseId;
    const bucket = result?.bucket ?? result?.lease.bucket;
    const seatId = result?.seatId ?? result?.lease.seatId;
    const rawTarget = result?.target ?? result?.lease.target;
    const target =
      typeof rawTarget === "string" ? rawTarget : (rawTarget?.providerInstanceId ?? seatId);
    if (result === undefined || !leaseId || !bucket || !seatId || !target) {
      // Never leak an acquired bridge lease if the response schema mismatches.
      const leaked = Option.getOrUndefined(decodeRawLeaseId(body));
      const leakedLeaseId = leaked?.lease?.id ?? leaked?.lease?.leaseId ?? leaked?.leaseId;
      if (leakedLeaseId) {
        const key = yield* readKey;
        if (key !== undefined) {
          yield* post(key, "release", {
            leaseId: leakedLeaseId,
            attemptId: request.attemptId,
            outcome: "cancelled",
          }).pipe(Effect.timeout("750 millis"), Effect.ignore);
        }
      }
      return { kind: "bypassed", reason: "bridge_invalid_lease" };
    }

    const nowMs = request.nowMs ?? (yield* Clock.currentTimeMillis);
    const lease = {
      attemptId: request.attemptId,
      leaseId,
      bucket,
      seatId,
      target,
      ...(request.model === undefined ? {} : { model: request.model }),
      runId: request.runId,
      threadId: request.threadId,
      acquiredAt: isoTime(result.lease.acquiredAt, nowMs),
      expiresAt: isoTime(
        result.lease.expiresAt,
        nowMs + Math.min(3600, Math.max(30, ttlSeconds)) * 1000,
      ),
    };
    if (stateFile !== undefined) durable.set(lease.attemptId, lease);
    const saved = yield* saveState.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const mismatch =
      request.explicitTarget &&
      (lease.target !== request.providerInstanceId ||
        [result.target, result.lease.target].some((route) =>
          typeof route === "string"
            ? route !== request.providerInstanceId
            : (route?.providerInstanceId !== undefined &&
                route.providerInstanceId !== request.providerInstanceId) ||
              (request.model !== undefined &&
                route?.model !== undefined &&
                route.model !== request.model),
        ));
    if (!saved || mismatch) {
      yield* release(lease, { attemptId: request.attemptId, outcome: "cancelled" });
      return mismatch
        ? exactTargetMismatch
        : { kind: "bypassed", reason: "lease_state_unavailable" };
    }
    active.set(lease.attemptId, lease);
    return { kind: "acquired", lease };
  });

  const cancelQueuedWaiter = Effect.fnUntraced(function* (attemptId: string) {
    const key = yield* readKey;
    if (key === undefined) return;
    yield* post(key, "release", { attemptId, outcome: "cancelled" }).pipe(
      Effect.interruptible,
      Effect.timeout("750 millis"),
      Effect.ignore,
    );
  });

  // Status and acquire read the same bridge snapshot. Try a quick recovery,
  // then cross its 20s cache window before treating zero balance as final.
  // Serial queues (such as single-slot local Metal Pi) poll their FIFO ticket
  // until the slot opens or the attempt is cancelled/times out.
  const acquireWithBackoff = Effect.fnUntraced(function* (
    request: AcquireAttemptLease,
    stop: Deferred.Deferred<void>,
  ): Effect.fn.Return<AttemptLeaseAdmission> {
    let admission = yield* acquire(request);
    let quotaRetries = 0;
    let slotRetries = 0;
    let serialWaitedMs = 0;
    let wasSerialQueued = false;
    const maxSerialWaitMs = Math.min(
      3_600_000,
      Math.max(60_000, (request.ttlSeconds ?? 900) * 1_000),
    );
    while (admission.kind === "denied") {
      let delay: number | undefined;
      if (admission.reason === "quota_exhausted") {
        delay = [500, 20_000][quotaRetries++];
      } else if (
        admission.reason === "concurrency_saturated" &&
        admission.serialQueueWait !== undefined
      ) {
        wasSerialQueued = true;
        const remaining = maxSerialWaitMs - serialWaitedMs;
        if (remaining > 0) {
          delay = Math.min(admission.serialQueueWait.retryAfterMs, remaining);
          serialWaitedMs += delay;
        }
      } else if (admission.reason === "concurrency_saturated") {
        delay = [2_000, 4_000, 8_000, 16_000, 30_000][slotRetries++];
      }
      if (delay === undefined) {
        if (wasSerialQueued) yield* cancelQueuedWaiter(request.attemptId);
        break;
      }
      const stopped = yield* Deferred.await(stop).pipe(
        Effect.timeoutOption(delay),
        Effect.interruptible,
      );
      if (Option.isSome(stopped)) {
        if (wasSerialQueued) yield* cancelQueuedWaiter(request.attemptId);
        break;
      }
      const next = yield* acquire(request);
      // A bridge outage must never bypass a confirmed refusal.
      if (next.kind === "bypassed") {
        if (wasSerialQueued) yield* cancelQueuedWaiter(request.attemptId);
        break;
      }
      admission = next;
    }
    return admission;
  });

  const acquireAttemptLease = Effect.fn("ProviderPoolLeaseService.acquireAttemptLease")(function* (
    request: AcquireAttemptLease,
  ) {
    const verify = (admission: AttemptLeaseAdmission) =>
      request.requireVerifiedTarget &&
      admission.kind === "bypassed" &&
      admission.reason !== "bridge_unconfigured"
        ? unverifiedTarget
        : admission;
    const held = active.get(request.attemptId);
    if (held !== undefined) {
      return request.explicitTarget &&
        (held.target !== request.providerInstanceId || held.model !== request.model)
        ? exactTargetMismatch
        : ({ kind: "acquired", lease: held } as const);
    }
    const pending = pendingAcquisitions.get(request.attemptId);
    if (pending !== undefined) {
      if (
        request.explicitTarget &&
        (pending.request.providerInstanceId !== request.providerInstanceId ||
          pending.request.model !== request.model ||
          !pending.request.explicitTarget)
      )
        return exactTargetMismatch;
      return verify(yield* Deferred.await(pending.result));
    }

    const acquisition = Deferred.makeUnsafe<AttemptLeaseAdmission>();
    const stop = Deferred.makeUnsafe<void>();
    pendingAcquisitions.set(request.attemptId, { request, result: acquisition, stop });
    return yield* acquireWithBackoff(request, stop).pipe(
      Effect.onExit((exit) => Deferred.done(acquisition, exit)),
      Effect.ensuring(Effect.sync(() => pendingAcquisitions.delete(request.attemptId))),
      Effect.map(verify),
    );
  }, Effect.uninterruptible);

  const finalizeAttemptLease = Effect.fn("ProviderPoolLeaseService.finalizeAttemptLease")(
    function* (request: ReleaseAttemptLease) {
      const pending = pendingAcquisitions.get(request.attemptId);
      if (pending !== undefined) {
        yield* Deferred.succeed(pending.stop, undefined);
        yield* Deferred.await(pending.result);
      }
      const lease = active.get(request.attemptId);
      if (lease === undefined) return;
      active.delete(request.attemptId);
      if (!(yield* release(lease, request))) {
        yield* Effect.logWarning("Could not finalize provider pool lease", {
          attemptId: request.attemptId,
        });
      }
    },
    Effect.uninterruptible,
  );

  const reconcileOrphanedLeases = Effect.fn("ProviderPoolLeaseService.reconcileOrphanedLeases")(
    function* () {
      const previous = [...orphans.values()];
      orphans.clear();
      yield* Effect.forEach(
        previous,
        (lease) =>
          Effect.gen(function* () {
            if (!(yield* release(lease, { attemptId: lease.attemptId, outcome: "cancelled" }))) {
              orphans.set(lease.attemptId, lease);
              yield* Effect.logWarning("Could not reconcile orphaned provider pool lease", {
                attemptId: lease.attemptId,
              });
            }
          }),
        { concurrency: 4, discard: true },
      );
    },
    Effect.uninterruptible,
  );

  yield* reconcileOrphanedLeases();
  return ProviderPoolLeaseService.of({
    recommendProviderTarget,
    getPoolStatus,
    acquireAttemptLease,
    releaseAttemptLease: finalizeAttemptLease,
    reconcileOrphanedLeases,
  });
});

export const layer = Layer.effect(ProviderPoolLeaseService, make).pipe(
  Layer.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
);
