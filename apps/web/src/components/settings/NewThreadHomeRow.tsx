import { useAtomValue } from "@effect/atom-react";
import { chosenNewThreadHome } from "@t3tools/client-runtime/state/new-thread-home";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { NewThreadHome } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useUpdateScopedSettings } from "./useScopedSettings";

const LAST_USED = "last-used";
const toValue = (home: NewThreadHome | null) =>
  home === null ? LAST_USED : JSON.stringify([home.environmentId, home.projectId]);

/** Which machine and project a new thread opens in when the user names neither. */
export function NewThreadHomeRow() {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const { environments } = useEnvironments();
  const projects = useProjects();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const places = environments.map(({ environmentId, label }) => ({
    environmentId,
    label,
    projects: projects
      .filter(
        (project) =>
          project.environmentId === environmentId &&
          project.archivedAt == null &&
          !isScratchProject(project, configs.get(environmentId)?.scratchWorkspaceRoot),
      )
      .toSorted((left, right) => left.title.localeCompare(right.title)),
  }));
  const homes = new Map<string, NewThreadHome | null>([[LAST_USED, null]]);
  const labels = new Map([[LAST_USED, gt`Last used project`]]);
  for (const { environmentId, label, projects: open } of places) {
    for (const project of [null, ...open]) {
      const home = { environmentId, projectId: project?.id ?? null };
      homes.set(toValue(home), home);
      labels.set(toValue(home), `${label}, ${project?.title ?? gt`No project`}`);
    }
  }
  return (
    <SettingsRow
      serverScoped
      settingKeys={["newThreadHome"]}
      id="new-thread-home"
      title={gt`Start in`}
      description={gt`Where new threads open, on every device.`}
      control={
        <Select
          value={toValue(chosenNewThreadHome(configs) ?? null)}
          onValueChange={(value) => {
            const home = value === null ? undefined : homes.get(value);
            if (home !== undefined) updateSettings({ newThreadHome: home });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Start new threads in`}>
            <SelectValue>
              {(value: string | null) => labels.get(value ?? LAST_USED) ?? gt`Unavailable`}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={LAST_USED}>{labels.get(LAST_USED)}</SelectItem>
            {places.map(({ environmentId, label, projects: open }) => (
              <SelectGroup key={environmentId}>
                <SelectGroupLabel>{label}</SelectGroupLabel>
                {[null, ...open].map((project) => (
                  <SelectItem
                    key={project?.id ?? "none"}
                    value={toValue({ environmentId, projectId: project?.id ?? null })}
                  >
                    {project?.title ?? gt`No project`}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
