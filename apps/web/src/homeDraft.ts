import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { countPreparingComposerImages } from "./components/chat/preparingComposerImages";
import { composerDraftHasUserContent, useComposerDraftStore } from "./composerDraftStore";
import {
  LAST_USED_PROJECT_STORAGE_KEY,
  lastUsedProjectKeySchema,
} from "./hooks/useHandleNewThread";
import { readLocalStorageValue } from "./hooks/useLocalStorage";
import { getClientSettings } from "./hooks/useSettings";
import { readNewThreadHome, readNewThreadProject } from "./lib/newThreadProject";
import { resolveIndexLandingProject } from "./lib/indexLanding";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProjects, readThreadShell, readVisibleThreadShells } from "./state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "./state/environments";
import { environmentSummaries } from "./state/presentation";
import {
  allEnvironmentShellsBootstrappedAtom,
  environmentShell,
  expectsPrimaryEnvironment,
} from "./state/shell";
import { resolveThreadRouteTarget } from "./threadRoutes";

/** The project whose draft the home page opens. */
export function pickHomeProject(input: {
  projects: ReadonlyArray<EnvironmentProject>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  primary: {
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
  } | null;
  expectsPrimary?: boolean;
  primaryHasSnapshot?: boolean;
  bootstrapped?: boolean;
  lastUsedProjectKey?: string | null;
  /** Where the user said new threads start. It beats whatever was used last. */
  home?: EnvironmentProject | undefined;
}): EnvironmentProject | null {
  // While machines are still connecting, wait for the chosen one rather than open another first.
  if (
    input.home &&
    (input.bootstrapped === false ||
      input.connectedEnvironmentIds.includes(input.home.environmentId))
  ) {
    return input.home;
  }
  const phase = input.primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  const primaryEnvironmentId = input.primary?.environmentId ?? null;
  // Keep the primary's cached projects usable while it connects. If every
  // machine is offline, preserve the existing recency order.
  const available = input.projects.filter(
    (project) =>
      project.archivedAt == null &&
      (input.connectedEnvironmentIds.includes(project.environmentId) ||
        (starting && project.environmentId === primaryEnvironmentId)),
  );
  return resolveIndexLandingProject({
    projects: available.length > 0 ? available : input.projects,
    threads: input.threads,
    expectsPrimary: input.expectsPrimary ?? false,
    primaryEnvironmentId,
    primaryHasSnapshot: input.primaryHasSnapshot ?? true,
    bootstrapped: input.bootstrapped ?? true,
    lastUsedProjectKey: input.lastUsedProjectKey ?? null,
  });
}

/** Whether the open page is the empty draft that the home page would open. */
export function isHomeDraftOpen(router: AnyRouter): boolean {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "draft") return false;
  const primaryId = readPrimaryEnvironmentId();
  const primary = primaryId === null ? null : readEnvironment(primaryId);
  const phase = primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  const homeProject = pickHomeProject({
    projects: readProjects(),
    threads: readVisibleThreadShells(),
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    primary,
    expectsPrimary: expectsPrimaryEnvironment() && (starting || phase === "connected"),
    primaryHasSnapshot:
      primaryId === null ? false : appAtomRegistry.get(environmentShell.hasSnapshotAtom(primaryId)),
    bootstrapped: appAtomRegistry.get(allEnvironmentShellsBootstrappedAtom),
    lastUsedProjectKey: readLocalStorageValue(
      LAST_USED_PROJECT_STORAGE_KEY,
      null,
      lastUsedProjectKeySchema,
    ),
    home: readNewThreadHome(),
  });
  if (homeProject === null) return false;
  const project = readNewThreadProject(homeProject);
  const { getComposerDraft, getDraftSessionByLogicalProjectKey } = useComposerDraftStore.getState();
  const draft = getDraftSessionByLogicalProjectKey(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
  );
  return (
    draft?.draftId === target.draftId &&
    // Grouped checkouts share a draft, and home moves it to the project it picked.
    draft.environmentId === project.environmentId &&
    draft.projectId === project.id &&
    draft.promotedTo == null &&
    readThreadShell(scopeThreadRef(draft.environmentId, draft.threadId)) === null &&
    !hasPendingKeys(target.draftId) &&
    countPreparingComposerImages(target.draftId) === 0 &&
    !composerDraftHasUserContent(getComposerDraft(target.draftId))
  );
}
