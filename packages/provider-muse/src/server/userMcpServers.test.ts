import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { parseMuseUserMcpServers, readMuseUserMcpServers } from "./userMcpServers.ts";

// Shape of `muse mcp list --user --json`, trimmed to what T3 reads.
const listing = {
  servers: [
    {
      name: "estate-ontology",
      type: "stdio",
      command: "/usr/local/bin/spine-http",
      args: ["--url", "http://127.0.0.1:18420/mcp/estate-ontology"],
      env: {},
      framing: "auto",
      auth: "none",
      enabled: true,
    },
    {
      name: "framed",
      type: "stdio",
      command: "/usr/local/bin/framed",
      args: [],
      env: { MODE: "fast" },
      framing: "lineDelimitedJson",
      auth: "none",
      enabled: true,
    },
    {
      name: "docs",
      type: "streamable-http",
      url: "https://docs.example.com/mcp",
      headers: { "x-team": "core" },
      auth: "none",
      enabled: true,
    },
    { name: "off", type: "stdio", command: "/bin/true", env: {}, enabled: false },
    {
      name: "figma",
      type: "streamable-http",
      url: "https://figma.example.com/mcp",
      headers: {},
      auth: "logged-out",
      enabled: true,
    },
    {
      name: "masked-env",
      type: "stdio",
      command: "/bin/true",
      env: { KEY: "[REDACTED]" },
      enabled: true,
    },
    {
      name: "masked-header",
      type: "streamable-http",
      url: "https://private.example.com/mcp",
      headers: { authorization: "[REDACTED]" },
      auth: "none",
      enabled: true,
    },
    { name: "legacy", type: "sse", url: "https://legacy.example.com/sse", enabled: true },
  ],
};

it("maps Muse's server list to optional session MCP entries", () => {
  const { servers, skipped } = parseMuseUserMcpServers(JSON.stringify(listing));
  expect(servers).toEqual({
    "estate-ontology": {
      transport: "stdio",
      mode: "optional",
      command: "/usr/local/bin/spine-http",
      args: ["--url", "http://127.0.0.1:18420/mcp/estate-ontology"],
    },
    framed: {
      transport: "stdio",
      mode: "optional",
      command: "/usr/local/bin/framed",
      env: { MODE: "fast" },
      framing: "lineDelimitedJson",
    },
    docs: {
      transport: "streamableHttp",
      mode: "optional",
      url: "https://docs.example.com/mcp",
      headers: { "x-team": "core" },
    },
  });
  expect(skipped.map((entry) => entry.name)).toEqual([
    "off",
    "figma",
    "masked-env",
    "masked-header",
    "legacy",
  ]);
});

it("returns no servers for output that is not Muse's list", () => {
  expect(parseMuseUserMcpServers("not json").servers).toEqual({});
  expect(parseMuseUserMcpServers('{"servers":"nope"}').servers).toEqual({});
});

it.layer(NodeServices.layer)("readMuseUserMcpServers", (it) => {
  const fakeMuse = (source: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-mcp-list-test-" });
      return writeFakeCli({ directory, name: "muse", source });
    });

  it.effect("asks the instance's own launcher for user servers only", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeMuse(
        `const args = process.argv.slice(2).join(" ");
         if (args !== "mcp list --user --json") process.exit(3);
         process.stdout.write(${JSON.stringify(JSON.stringify(listing))});`,
      );
      const result = yield* readMuseUserMcpServers({ binaryPath, environment: {} });
      expect(Object.keys(result.servers)).toEqual(["estate-ontology", "framed", "docs"]);
    }),
  );

  it.effect("starts without user servers when the CLI fails", () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeMuse("process.exit(2);");
      const result = yield* readMuseUserMcpServers({ binaryPath, environment: {} });
      expect(result.servers).toEqual({});
    }),
  );
});
