import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";

type ScopedSidebarProject = Parameters<typeof sortScopedProjectsForSidebar>[0][number];
type ScopedSidebarThread = Parameters<typeof sortScopedProjectsForSidebar>[1][number];

export interface ResolveIndexLandingProjectInput<
  TProject extends ScopedSidebarProject & { readonly archivedAt?: string | null | undefined },
  TThread extends ScopedSidebarThread,
> {
  readonly projects: ReadonlyArray<TProject>;
  readonly threads: ReadonlyArray<TThread>;
  readonly expectsPrimary: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly primaryHasSnapshot: boolean;
  readonly bootstrapped: boolean;
  readonly lastUsedProjectKey: string | null;
}

/**
 * Picks the initial project when landing on `/` without racing into a linked remote machine
 * while the local primary environment is still starting up.
 */
export function resolveIndexLandingProject<
  TProject extends ScopedSidebarProject & { readonly archivedAt?: string | null | undefined },
  TThread extends ScopedSidebarThread,
>(input: ResolveIndexLandingProjectInput<TProject, TThread>): TProject | null {
  const liveProjects = input.projects.filter((project) => project.archivedAt == null);

  const pickBest = (candidates: ReadonlyArray<TProject>): TProject | null => {
    if (candidates.length === 0) return null;
    if (input.lastUsedProjectKey !== null) {
      const remembered = candidates.find(
        (project) =>
          scopedProjectKey(
            scopeProjectRef(project.environmentId as EnvironmentId, project.id as never),
          ) === input.lastUsedProjectKey,
      );
      if (remembered) return remembered;
    }
    return sortScopedProjectsForSidebar(candidates, input.threads, "updated_at")[0] ?? null;
  };

  if (input.expectsPrimary) {
    // Wait for local primary discovery and its snapshot before landing on a linked remote machine.
    if (input.primaryEnvironmentId === null) {
      return null;
    }
    if (!input.primaryHasSnapshot && !input.bootstrapped) {
      return null;
    }
    const primaryProjects = liveProjects.filter(
      (project) => project.environmentId === input.primaryEnvironmentId,
    );
    if (primaryProjects.length > 0) {
      return pickBest(primaryProjects);
    }
    // Only fall back to a linked remote machine once all shells have bootstrapped and primary has none.
    return input.bootstrapped ? pickBest(liveProjects) : null;
  }

  if (input.lastUsedProjectKey !== null) {
    const remembered = liveProjects.find(
      (project) =>
        scopedProjectKey(
          scopeProjectRef(project.environmentId as EnvironmentId, project.id as never),
        ) === input.lastUsedProjectKey,
    );
    if (remembered) return remembered;
  }

  if (!input.bootstrapped) {
    return null;
  }

  return pickBest(liveProjects);
}
