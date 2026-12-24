import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { ThreadEnvironmentIcon } from "../ThreadEnvironmentIcon";

export function ThreadIdentity({
  project,
  fallbackProjects,
  environmentId,
  machine,
  label,
}: {
  project: ProjectFaviconProject | null;
  fallbackProjects: ReadonlyArray<ProjectFaviconProject>;
  environmentId: EnvironmentId;
  machine: EnvironmentMachineKind | null;
  label: string | null;
}) {
  if (!project && !machine) return null;
  return (
    <span data-slot="thread-identity" className="inline-flex shrink-0 items-center gap-0.5">
      {project ? (
        <ProjectFavicon
          project={project}
          fallbackProjects={fallbackProjects}
          className="size-4 shrink-0 [&>.lucide]:brightness-80 dark:[&>.lucide]:brightness-100"
        />
      ) : null}
      {machine ? (
        <span
          role="img"
          aria-label={label ?? undefined}
          className="inline-flex shrink-0 items-center"
        >
          <ThreadEnvironmentIcon environmentId={environmentId} kind={machine} />
        </span>
      ) : null}
    </span>
  );
}
