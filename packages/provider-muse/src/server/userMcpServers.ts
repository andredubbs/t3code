import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

/**
 * Muse's `SessionMcpServerConfig` (MSP `session/start` and `session/resume`, `config.mcpServers`),
 * as exported by `muse schema generate-ts`. Every entry T3 adds is `optional`, so a server that
 * cannot start never fails a run.
 */
export type MuseSessionMcpServer =
  | {
      readonly transport: "stdio";
      readonly mode: "optional";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Readonly<Record<string, string>>;
      readonly framing?: "contentLength" | "lineDelimitedJson";
    }
  | {
      readonly transport: "streamableHttp";
      readonly mode: "optional";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface MuseUserMcpServers {
  readonly servers: Readonly<Record<string, MuseSessionMcpServer>>;
  /** Entries Muse listed that T3 cannot forward, by name, so the log can say why. */
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

const LIST_TIMEOUT_MS = 8_000;
// `muse mcp list` masks secret env and header values; forwarding the mask would break the server.
const REDACTED = "[REDACTED]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  return entries.every((entry): entry is [string, string] => typeof entry[1] === "string")
    ? Object.fromEntries(entries)
    : undefined;
}

function hasRedactedValue(record: Record<string, string>): boolean {
  return Object.values(record).some((value) => value.includes(REDACTED));
}

/**
 * Turns `muse mcp list --user --json` into session MCP entries. Anything T3 cannot forward
 * faithfully (disabled, logged out of OAuth, secrets Muse masked) is skipped, never guessed.
 */
export function parseMuseUserMcpServers(stdout: string): MuseUserMcpServers {
  const servers: Record<string, MuseSessionMcpServer> = {};
  const skipped: Array<{ name: string; reason: string }> = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { servers, skipped: [{ name: "*", reason: "unreadable server list" }] };
  }
  const listed = isRecord(parsed) && Array.isArray(parsed.servers) ? parsed.servers : [];
  for (const entry of listed) {
    if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0) continue;
    const name = entry.name;
    const skip = (reason: string) => skipped.push({ name, reason });
    if (entry.enabled === false) {
      skip("disabled");
      continue;
    }
    if (entry.type === "stdio") {
      if (typeof entry.command !== "string" || entry.command.length === 0) {
        skip("no command");
        continue;
      }
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      const env = stringRecord(entry.env) ?? {};
      if (hasRedactedValue(env)) {
        skip("secret env values are masked by Muse");
        continue;
      }
      servers[name] = {
        transport: "stdio",
        mode: "optional",
        command: entry.command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(entry.framing === "contentLength" || entry.framing === "lineDelimitedJson"
          ? { framing: entry.framing }
          : {}),
      };
    } else if (entry.type === "streamable-http") {
      if (typeof entry.url !== "string" || entry.url.length === 0) {
        skip("no url");
        continue;
      }
      if (entry.auth === "logged-out") {
        skip("needs `muse mcp login`");
        continue;
      }
      const headers = stringRecord(entry.headers) ?? {};
      if (hasRedactedValue(headers)) {
        skip("secret headers are masked by Muse");
        continue;
      }
      servers[name] = {
        transport: "streamableHttp",
        mode: "optional",
        url: entry.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else {
      skip(`unsupported transport ${String(entry.type)}`);
    }
  }
  return { servers, skipped };
}

/**
 * Reads the user-level MCP servers through the instance's own launcher, so an instance that
 * relocates Muse's config (for example XDG_CONFIG_HOME in a wrapper script) sees its own list.
 * Never fails: with no list the session still starts with only T3's tools.
 */
export const readMuseUserMcpServers = Effect.fn("readMuseUserMcpServers")(function* (input: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const environment = providerProbeEnvironment(input.environment);
  const result = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(
      input.binaryPath,
      ["mcp", "list", "--user", "--json"],
      { env: environment },
    );
    return yield* spawnAndCollect(
      input.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: environment,
        shell: spawnCommand.shell,
        ...(input.cwd ? { cwd: input.cwd } : {}),
      }),
    );
  }).pipe(Effect.timeoutOption(LIST_TIMEOUT_MS), Effect.result);
  if (
    Result.isFailure(result) ||
    Option.isNone(result.success) ||
    result.success.value.code !== 0
  ) {
    yield* Effect.logWarning("Could not list Muse user MCP servers; starting with T3 tools only");
    return { servers: {}, skipped: [] } satisfies MuseUserMcpServers;
  }
  const listed = parseMuseUserMcpServers(result.success.value.stdout);
  if (listed.skipped.length > 0)
    yield* Effect.logInfo(
      `Skipped Muse user MCP servers: ${listed.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}`,
    );
  return listed;
});
