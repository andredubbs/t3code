import { findPromptLinkProjects } from "@t3tools/client-runtime/prompt-links";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FolderIcon, FoldersIcon } from "lucide-react";
import {
  indexPortfolio,
  projectWords,
  searchPortfolio,
  type PortfolioEntry,
} from "../portfolioPicker";
import { useProjectFileQuery } from "./files/projectFilesQueryState";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteProject,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";

export const PORTFOLIO_GROUP = "new-thread-portfolio";

export function usePortfolioIndex(localId: EnvironmentId | null, cwd: string | null) {
  const { data } = useProjectFileQuery(
    localId ?? ("" as EnvironmentId),
    cwd ?? "",
    "~/.local/state/estate-work/thread-home/directory.json",
    localId !== null && !!cwd,
  );
  const contents = data && !data.truncated ? data.contents : null;
  return contents ? indexPortfolio(contents) : [];
}

export function usePortfolioGroups(input: {
  entries: PortfolioEntry[];
  browse: boolean;
  query: string;
  projects: CommandPaletteProject[];
  groups: readonly CommandPaletteGroup[];
  open: (entry: PortfolioEntry, project?: CommandPaletteProject) => Promise<void>;
}): readonly CommandPaletteGroup[] {
  const gt = useGT();
  const { entries, browse, query, projects, groups, open } = input;
  if (!entries.length) return groups;
  const label = gt`All projects`;
  const icon = <FoldersIcon className={ITEM_ICON_CLASS} />;
  if (!browse && !query.trim()) {
    const all: CommandPaletteSubmenuItem = {
      kind: "submenu",
      value: PORTFOLIO_GROUP,
      title: label,
      icon,
      description: String(entries.length),
      searchTerms: [],
      addonIcon: <FoldersIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: PORTFOLIO_GROUP, label, items: [] }],
    };
    // Keep the default selection and every numbered project shortcut intact.
    return groups.map((group) => ({
      ...group,
      items: [...group.items.slice(0, 1), all, ...group.items.slice(1)],
    }));
  }
  const matches = searchPortfolio(entries, query);
  const visible = new Set(groups.flatMap((group) => group.items.map((item) => item.value)));
  const sections = new Map<string, CommandPaletteActionItem[]>();
  const scratch = gt`No project`;
  for (const entry of matches) {
    const { row } = entry;
    const path = `andredubbs/${row.target}`;
    const owners = /^[\w.-]+$/.test(row.target)
      ? findPromptLinkProjects(projects, {
          host: "github.com",
          path,
          url: `https://github.com/${path}`,
        })
      : [];
    const owner = owners.length === 1 ? owners[0] : undefined;
    if (
      !browse &&
      owner &&
      projectWords(owner.displayName) === entry.name &&
      visible.has(`new-thread-in:${owner.environmentId}:${owner.id}`)
    )
      continue;
    const section = !query.trim() ? row.area : label;
    const items = sections.get(section) ?? [];
    items.push({
      kind: "action",
      value: `portfolio:${row.id}`,
      searchTerms: [],
      title: row.title,
      icon: owner ? <FolderIcon className={ITEM_ICON_CLASS} /> : icon,
      description: [
        owner?.displayName ?? scratch,
        row.status,
        query.trim() ? row.area : row.kind,
      ].join(" · "),
      run: () => open(entry, owner),
    });
    sections.set(section, items);
  }
  const results = Array.from(sections, ([name, items]) => ({
    value: `${PORTFOLIO_GROUP}:${name}`,
    label: name,
    items,
  }));
  if (browse) return results;
  const exactWorkspace = groups.some((group) =>
    group.items.some(
      (item) => typeof item.title === "string" && projectWords(item.title) === projectWords(query),
    ),
  );
  return !exactWorkspace && (matches[0]?.rank ?? 3) <= 1
    ? [...results, ...groups]
    : [...groups, ...results];
}
