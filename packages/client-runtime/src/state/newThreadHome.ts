import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { NewThreadHome } from "@t3tools/contracts/settings";
import { newestChoices } from "@t3tools/shared/choices";
import * as Schema from "effect/Schema";

import type { EnvironmentProject } from "./models.ts";
import { isScratchProject } from "./projects.ts";

type HomeConfig = Pick<ServerConfig, "scratchWorkspaceRoot" | "settings">;
const isNewThreadHome = Schema.is(NewThreadHome);

/**
 * Where the user wants new threads to start, from whichever machine heard it last. Null is "the
 * last used project". Undefined means they never said.
 */
export function chosenNewThreadHome(
  configs: ReadonlyMap<EnvironmentId, Pick<HomeConfig, "settings">>,
): NewThreadHome | null | undefined {
  const settings = [...configs.values()].map((config) => config.settings);
  const choice = newestChoices(...settings.map((entry) => entry.choices)).newThreadHome;
  if (choice === undefined) return undefined;
  return choice.value === null || isNewThreadHome(choice.value) ? choice.value : undefined;
}

/**
 * The project a new thread opens in. A project that is gone falls back to No project on the same
 * machine. The machine may be offline; what this app last heard from it still counts.
 */
export function resolveNewThreadHome<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  configs: ReadonlyMap<EnvironmentId, HomeConfig>,
): TProject | undefined {
  const home = chosenNewThreadHome(configs);
  if (!home) return undefined;
  const open = projects.filter(
    (project) => project.environmentId === home.environmentId && project.archivedAt == null,
  );
  const scratchRoot = configs.get(home.environmentId)?.scratchWorkspaceRoot;
  return (
    open.find((project) => project.id === home.projectId) ??
    open.find((project) => isScratchProject(project, scratchRoot))
  );
}
