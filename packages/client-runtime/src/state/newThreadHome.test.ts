import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { type Choices, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chosenNewThreadHome, resolveNewThreadHome } from "./newThreadHome.ts";

const PRO = EnvironmentId.make("pro");
const AIR = EnvironmentId.make("air");
const SCRATCH = "/Users/andy/.t3/scratch";
const project = (
  environmentId: EnvironmentId,
  id: string,
  workspaceRoot: string,
  archived = false,
) =>
  ({
    environmentId,
    id: ProjectId.make(id),
    workspaceRoot,
    archivedAt: archived ? "2026-12-24T00:00:00.000Z" : null,
  }) as unknown as EnvironmentProject;
const proScratch = project(PRO, "scratch", SCRATCH);
const airScratch = project(AIR, "scratch", SCRATCH);
const earshot = project(AIR, "earshot", "/Users/andy/Projects/earshot");
const projects = [earshot, airScratch, proScratch];

const home = (environmentId: EnvironmentId, projectId: string | null, at: string): Choices => ({
  newThreadHome: { value: { environmentId, projectId }, at },
});
const configs = (pro: Choices = {}, air: Choices = {}) =>
  new Map(
    (
      [
        [PRO, pro],
        [AIR, air],
      ] as const
    ).map(([id, choices]) => [
      id,
      {
        scratchWorkspaceRoot: SCRATCH,
        settings: { ...DEFAULT_SERVER_SETTINGS, choices },
      } as Pick<ServerConfig, "scratchWorkspaceRoot" | "settings">,
    ]),
  );
const T1 = "2026-12-24T20:00:00.000Z";
const T2 = "2026-12-24T20:15:00.000Z";

describe("where a new thread starts", () => {
  it("is the newest choice, whichever machine heard it", () => {
    const stale = home(AIR, null, T1);
    expect(resolveNewThreadHome(projects, configs(home(PRO, null, T2), stale))).toBe(proScratch);
    expect(resolveNewThreadHome(projects, configs(stale, home(PRO, null, T2)))).toBe(proScratch);
    expect(
      resolveNewThreadHome(projects, configs(home(PRO, null, T1), home(AIR, "earshot", T2))),
    ).toBe(earshot);
  });

  it("falls back to No project on the same machine when the project is gone", () => {
    const archived = [project(AIR, "earshot", "/x", true), airScratch, proScratch];
    expect(resolveNewThreadHome(archived, configs(home(AIR, "earshot", T1)))).toBe(airScratch);
  });

  it("is open when nothing was chosen, or the choice was taken back", () => {
    expect(resolveNewThreadHome(projects, configs())).toBeUndefined();
    expect(chosenNewThreadHome(configs())).toBeUndefined();
    const cleared = { newThreadHome: { value: null, at: T2 } };
    expect(resolveNewThreadHome(projects, configs(home(PRO, null, T1), cleared))).toBeUndefined();
    expect(chosenNewThreadHome(configs(home(PRO, null, T1), cleared))).toBeNull();
  });
});
