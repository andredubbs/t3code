import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Choices } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createScratchProjectActions } from "./useScratchProject";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(
  environmentId: EnvironmentId,
  scratchWorkspaceRoot: string | null,
  phase = "connected",
  choices: Choices = {},
) {
  return {
    environmentId,
    connection: { phase },
    serverConfig: { scratchWorkspaceRoot, settings: { choices } },
  } as never;
}

function actions(
  primary: EnvironmentId | null,
  localRoot: string | null,
  remoteRoot: string | null = "/remote/scratch",
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];
  return createScratchProjectActions({
    environments: () => environments,
    primaryRequired: false,
    localEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });

  it("starts on the machine the user chose, or here while that one is away", () => {
    const home: Choices = {
      newThreadHome: {
        value: { environmentId: remote, projectId: null },
        at: "2026-12-24T20:10:25.358Z",
      },
    };
    const from = (phase: string) => {
      const environments = [
        scratchEnvironment(local, "/local/scratch", "connected", home),
        scratchEnvironment(remote, "/remote/scratch", phase),
      ];
      return createScratchProjectActions({
        environments: () => environments,
        primaryRequired: true,
        localEnvironmentId: () => local,
        registry: AtomRegistry.make(),
        handleNewThread: async () => null,
      }).scratchEnvironmentId(local);
    };
    expect(from("connected")).toBe(remote);
    expect(from("disconnected")).toBe(local);
  });

  it("keeps desktop and server-hosted browser drafts local through discovery, disconnect and recovery", () => {
    let host: EnvironmentId | null = null;
    const environments = [scratchEnvironment(remote, "/remote/scratch")];
    const { scratchEnvironmentId } = createScratchProjectActions({
      environments: () => environments,
      primaryRequired: true,
      localEnvironmentId: () => host,
      registry: AtomRegistry.make(),
      handleNewThread: async () => null,
    });
    expect(scratchEnvironmentId(null)).toBeNull();
    expect(scratchEnvironmentId(remote)).toBeNull();
    host = local;
    environments.push(scratchEnvironment(local, "/local/scratch", "connecting"));
    expect(scratchEnvironmentId(null)).toBe(local);
    expect(scratchEnvironmentId(remote)).toBe(local);
    environments[1] = scratchEnvironment(local, "/local/scratch");
    expect(scratchEnvironmentId(remote)).toBe(local);
  });

  it("never substitutes the only reachable server for an unavailable selected host", () => {
    expect(actions(local, null).scratchEnvironmentId(remote)).toBe(local);
    expect(actions(null, null, null).scratchEnvironmentId(remote)).toBeNull();
  });

  it("preserves remote-only browser sessions", () => {
    expect(actions(null, null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(null, null, null).scratchEnvironmentId(null)).toBe(other);
  });
});
