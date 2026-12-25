import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { serverClient } from "./runningServer.ts";

const DRAIN_TIMEOUT = Duration.seconds(120);

const drainCommand = Command.make("drain", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Move eligible between-turn threads off this host before an update restart.",
  ),
  Command.withHandler(({ json, ...flags }) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, "Error"),
      );
      if (Option.isNone(runtimeState)) {
        const empty = { moved: [], tied: [], waiting: [], activeMidTurn: [] };
        yield* Console.log(json ? JSON.stringify(empty) : "No running T3 server to drain.");
        return;
      }
      const result = yield* Effect.gen(function* () {
        const client = yield* serverClient(runtimeState.value.origin, [
          AuthOrchestrationOperateScope,
        ]);
        return yield* client.peerLink.drain({ headers: {} });
      }).pipe(
        Effect.timeout(DRAIN_TIMEOUT),
        Effect.scoped,
        Effect.provideService(References.MinimumLogLevel, "Error"),
        Effect.provide(
          EnvironmentAuth.layerRuntime.pipe(
            Layer.provide(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
          ),
        ),
      );
      if (json) {
        yield* Console.log(JSON.stringify(result));
      } else {
        yield* Console.log(
          `Drained: moved=${result.moved.length} tied=${result.tied.length} waiting=${result.waiting.length} mid_turn=${result.activeMidTurn.length}`,
        );
      }
    }),
  ),
);

export const handoffCommand = Command.make("handoff").pipe(
  Command.withDescription("Manage thread handoffs between linked machines."),
  Command.withSubcommands([drainCommand]),
);
