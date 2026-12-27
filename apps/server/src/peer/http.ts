import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as EstatePlacement from "../placement/EstatePlacementService.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as ThreadHandoff from "./handoff/ThreadHandoff.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const handoff = yield* Effect.serviceOption(ThreadHandoff.ThreadHandoff);
    const placement = yield* Effect.serviceOption(EstatePlacement.EstatePlacementService);
    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          return yield* auth.authenticateMcpClient(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
              Effect.fail(
                new EnvironmentHttpInternalServerError({
                  message: "The session could not be checked.",
                }),
              ),
            ),
            Effect.flatMap((caller) => issuer.issue(caller, args.payload)),
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Only a linked environment's session is accepted here.",
                }),
              ),
            ),
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "drain",
        Effect.fn("environment.peerLink.drain")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          if (request.headers.origin !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "This route does not accept browser requests.",
            });
          }
          const session = yield* auth.authenticateHttpRequest(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Authentication required to drain threads.",
                }),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
              Effect.fail(
                new EnvironmentHttpInternalServerError({
                  message: "The session could not be checked.",
                }),
              ),
            ),
          );
          if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Orchestration operate scope is required to drain threads.",
            });
          }
          if (Option.isNone(handoff)) {
            return yield* new EnvironmentHttpInternalServerError({
              message: "Thread handoff service is unavailable on this server.",
            });
          }
          return yield* handoff.value.drainEligible();
        }),
      )
      .handle(
        "placementHost",
        Effect.fn("environment.peerLink.placementHost")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const peer =
            request.headers.origin === undefined &&
            request.headers.authorization?.startsWith("Bearer ")
              ? yield* auth.authenticateMcpClient(request).pipe(Effect.option)
              : Option.none();
          if (Option.isSome(peer)) {
            if (!peer.value.peerLink || peer.value.access === "read-only") {
              return yield* new EnvironmentHttpForbiddenError({
                message: "A linked environment with orchestration access is required.",
              });
            }
          } else {
            const session = yield* auth.authenticateHttpRequest(request).pipe(
              Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
                Effect.fail(
                  new EnvironmentHttpUnauthorizedError({
                    message: "Authentication required for placement host status.",
                  }),
                ),
              ),
              Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
                Effect.fail(
                  new EnvironmentHttpInternalServerError({
                    message: "The session could not be checked.",
                  }),
                ),
              ),
            );
            if (!session.scopes.includes(AuthOrchestrationReadScope)) {
              return yield* new EnvironmentHttpForbiddenError({
                message: "Orchestration read scope is required for placement host status.",
              });
            }
          }
          if (Option.isNone(placement)) {
            return yield* new EnvironmentHttpInternalServerError({
              message: "Placement service is unavailable on this server.",
            });
          }
          return yield* placement.value.hostSnapshot();
        }),
      )
      .handle(
        "placementDecide",
        Effect.fn("environment.peerLink.placementDecide")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const session = yield* auth.authenticateHttpRequest(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Authentication required for placement decisions.",
                }),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
              Effect.fail(
                new EnvironmentHttpInternalServerError({
                  message: "The session could not be checked.",
                }),
              ),
            ),
          );
          if (!session.scopes.includes(AuthOrchestrationReadScope)) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Orchestration read scope is required for placement decisions.",
            });
          }
          if (Option.isNone(placement)) {
            return yield* new EnvironmentHttpInternalServerError({
              message: "Placement service is unavailable on this server.",
            });
          }
          return yield* placement.value.decide(args.payload, {
            forwarded: request.headers["x-t3-placement-forwarded"] === "1",
          });
        }),
      )
      .handle(
        "placementConfirm",
        Effect.fn("environment.peerLink.placementConfirm")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const session = yield* auth.authenticateHttpRequest(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Authentication required to confirm placement.",
                }),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
              Effect.fail(
                new EnvironmentHttpInternalServerError({
                  message: "The session could not be checked.",
                }),
              ),
            ),
          );
          if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Orchestration operate scope is required to confirm placement.",
            });
          }
          if (Option.isNone(placement)) {
            return yield* new EnvironmentHttpInternalServerError({
              message: "Placement service is unavailable on this server.",
            });
          }
          return yield* placement.value.confirm(args.payload, {
            forwarded: request.headers["x-t3-placement-forwarded"] === "1",
          });
        }),
      );
  }),
);
