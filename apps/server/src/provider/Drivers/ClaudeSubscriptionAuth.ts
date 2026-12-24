import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

export const makeClaudeSubscriptionAuth = Effect.fn("ClaudeSubscriptionAuth.make")(function* ({
  instanceId,
  binaryPath,
  configDir,
  cwd,
  email,
  environment,
  refresh,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly configDir: string;
  readonly cwd: string;
  readonly email: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly refresh: Effect.Effect<ServerProvider>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const failure = (detail: string, operation: "start" | "complete" | "logout" = "start") =>
    new ProviderSetupError({ instanceId, operation, detail });

  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: `claude:${configDir}` },
    methods: Effect.succeed([
      { id: "subscription", type: "agent", name: "Claude subscription", description: null },
    ]),
    defaultMethodId: "subscription",
    authenticate: Effect.fn("ClaudeSubscriptionAuth.authenticate")(
      function* (_method, context) {
        const env = { ...environment, CLAUDE_CONFIG_DIR: configDir, BROWSER: "false" };
        const command = yield* resolveSpawnCommand(
          binaryPath,
          ["auth", "login", "--claudeai", "--email", email],
          { env },
        );
        const child = yield* spawner.spawn(
          ChildProcess.make(command.command, command.args, {
            cwd,
            env,
            extendEnv: false,
            shell: command.shell,
          }),
        );
        const signInCode = yield* Deferred.make<string>();
        yield* Stream.fromEffect(Deferred.await(signInCode)).pipe(
          Stream.map((code) => `${code}\n`),
          Stream.encodeText,
          Stream.run(child.stdin),
          Effect.ignore,
          Effect.forkScoped,
        );
        yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);

        // Claude owns the browser exchange and validates the pasted code against this login.
        yield* child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => {
            const url = URL.parse(line.trim());
            return url?.origin === "https://claude.ai" && url.pathname === "/oauth/authorize"
              ? context.setInteraction(
                  {
                    type: "browser",
                    id: context.flowId,
                    url: url.toString(),
                    requiresConsent: false,
                    acceptsCallback: true,
                    callbackKind: "code",
                  },
                  undefined,
                  (code) => {
                    if (
                      !/^[a-zA-Z0-9._~%=-]+(?:#[a-zA-Z0-9._~%=-]+)?$/.test(code) ||
                      code.length > 4096
                    ) {
                      return Effect.fail(
                        failure("Paste the sign-in code shown by Claude.", "complete"),
                      );
                    }
                    return Deferred.succeed(signInCode, code).pipe(
                      Effect.andThen(context.verifying),
                    );
                  },
                )
              : Effect.void;
          }),
        );
        if ((yield* child.exitCode) !== 0) {
          return yield* failure("Claude sign-in did not complete. Start again.");
        }
        yield* context.verifying;
        const provider = yield* refresh;
        if (
          provider.auth.status !== "authenticated" ||
          provider.auth.email?.toLowerCase() !== email.toLowerCase()
        ) {
          return yield* failure("Claude could not verify the requested subscription account.");
        }
      },
      Effect.mapError((cause) =>
        Schema.is(ProviderSetupError)(cause) ? cause : failure("Claude sign-in could not run."),
      ),
    ),
    logout: Effect.fail(failure("Manage this login in Claude Code.", "logout")),
  });
});
