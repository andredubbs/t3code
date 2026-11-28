import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

const PoolStatus = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  seats: Schema.Array(
    Schema.Struct({
      nativeTarget: Schema.String,
      interactiveEligible: Schema.Boolean,
      batchEligible: Schema.Boolean,
      cooldownUntil: Schema.NullOr(Schema.String),
    }),
  ),
});
const decodePoolStatus = Schema.decodeUnknownEffect(PoolStatus);
const poolTransport = Layer.merge(NodeFileSystem.layer, FetchHttpClient.layer);

export const checkProviderPoolAdmission = Effect.fn("ProviderPoolAdmission.check")(function* (
  instanceId: string,
  lane: "interactive" | "batch",
) {
  // Preserve native behavior when the optional bridge provides no authoritative verdict.
  return yield* Effect.gen(function* () {
    const keyFile = yield* Config.option(Config.NonEmptyString("T3_QUOTA_POOL_KEY_FILE"));
    if (Option.isNone(keyFile)) return null;
    const port = yield* Config.Port("T3_QUOTA_POOL_PORT").pipe(Config.withDefault(8790));
    const fileSystem = yield* FileSystem.FileSystem;
    const key = (yield* fileSystem.readFileString(keyFile.value)).trim();
    if (!key) return null;
    const response = yield* HttpClient.get(`http://127.0.0.1:${port}/pool/status`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    });
    if (response.status !== 200) return null;
    const status = yield* decodePoolStatus(yield* response.json);
    const seat = status.seats.find((candidate) => candidate.nativeTarget === instanceId);
    if (seat === undefined) return null;
    const eligible = lane === "batch" ? seat.batchEligible : seat.interactiveEligible;
    if (eligible) return null;
    return {
      message: seat.interactiveEligible
        ? "The selected provider account has no batch capacity. Choose an account with batch capacity."
        : "The selected provider account is at its usage limit. Choose an eligible account or try again after the limit resets.",
      resetAt: seat.cooldownUntil,
    };
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provide(poolTransport),
    Effect.timeout("750 millis"),
    Effect.orElseSucceed(() => null),
  );
});
