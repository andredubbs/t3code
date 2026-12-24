import { findPromptLinkProjects } from "@t3tools/client-runtime/prompt-links";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";
import {
  FolderIcon,
  FoldersIcon,
  MessageSquareDashedIcon,
  MoreHorizontalIcon,
  SearchIcon,
} from "lucide-react";
import { useLocalStorage } from "../hooks/useLocalStorage";
import {
  indexPortfolio,
  packagePath,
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
const AREAS = PORTFOLIO_GROUP + ":areas";
const AREA = PORTFOLIO_GROUP + ":area:";
const MORE = PORTFOLIO_GROUP + ":more";
export const WORKSPACES = "local-project-folders";
const recentSchema = Schema.Array(Schema.String);

function readIndex(contents: string | null) {
  const entries = contents ? indexPortfolio(contents) : [];
  if (!entries.length || !contents) return { entries, recent: [], updated: 0 };
  const meta = JSON.parse(contents) as { recent?: string[]; as_of?: string };
  return {
    entries,
    recent: Array.isArray(meta.recent) ? meta.recent : [],
    updated: Date.parse(meta.as_of ?? ""),
  };
}

export function usePortfolioIndex(localId: EnvironmentId | null, cwd: string | null) {
  const { data, isPending } = useProjectFileQuery(
    localId ?? ("" as EnvironmentId),
    cwd ?? "",
    "~/.local/state/estate-work/thread-home/directory.json",
    localId !== null && !!cwd,
  );
  const contents = data && !data.truncated ? data.contents : null;
  const index = readIndex(contents);
  return { ...index, pending: isPending };
}

export function usePortfolioGroups(input: {
  index: ReturnType<typeof readIndex>;
  view: string | undefined;
  query: string;
  projects: CommandPaletteProject[];
  groups: readonly CommandPaletteGroup[];
  open: (
    entry: PortfolioEntry | null,
    prompt: string,
    project?: CommandPaletteProject,
  ) => Promise<boolean>;
  now: number;
}): readonly CommandPaletteGroup[] {
  const gt = useGT();
  const [chosen, setChosen] = useLocalStorage(
    "t3code:recent-portfolio:v1",
    [] as readonly string[],
    recentSchema,
  );
  const {
    index: { entries, recent, updated },
    view,
    groups,
    open,
    projects,
  } = input;
  if (!entries.length) return groups;
  const query = input.query.trim();
  const scratch = gt`Separate folder`;
  const estate = entries.find(
    (e) => e.row.id === "urn:estate:project:estate" && e.row.target === "estate",
  );
  const packages = entries.filter((e) => packagePath(e.row));
  const group = (
    value: string,
    label: string,
    items: CommandPaletteGroup["items"],
  ): CommandPaletteGroup => ({ value, label, items });
  const folders = <FoldersIcon className={ITEM_ICON_CLASS} />;
  function submenu(
    value: string,
    title: string,
    description: string,
    items: CommandPaletteGroup["items"] = [],
    initialQuery = "",
  ): CommandPaletteSubmenuItem {
    return {
      kind: "submenu",
      value,
      title,
      description,
      searchTerms: [],
      initialQuery,
      icon: value === MORE ? <MoreHorizontalIcon className={ITEM_ICON_CLASS} /> : folders,
      addonIcon: <SearchIcon className={ADDON_ICON_CLASS} />,
      groups: [group(value, title, items)],
    };
  }
  const native = groups
    .filter((g) => g.value === "projects" || g.value === MORE)
    .flatMap((g) => g.items);
  const workspaces = native.filter(
    (item) =>
      item.value.startsWith("new-thread-in:") && item.shortcutCommand !== "chat.newWithoutProject",
  );
  function projectItem(entry: PortfolioEntry): CommandPaletteActionItem {
    const { row } = entry;
    const path = `andredubbs/${row.target}`;
    const owners = /^[\w.-]+$/.test(row.target)
      ? findPromptLinkProjects(projects, {
          host: "github.com",
          path,
          url: `https://github.com/${path}`,
        })
      : [];
    const roots = owners.filter(
      (p) => !/\/packages\/(?:python\/|typescript\/|swift\/)?[^/]+\/?$/.test(p.workspaceRoot),
    );
    const owner = roots.length === 1 ? roots[0] : undefined;
    const historical = ["archived", "done", "canceled"].includes(row.status);
    const folder = packagePath(row);
    const location = folder
      ? owner
        ? gt`Open local folder ${{ path: folder }}`
        : gt`Estate folder unavailable on this computer`
      : [
          owner?.displayName ?? scratch,
          row.purpose && row.purpose !== row.title ? row.purpose : row.area,
        ].join(" — ");
    return {
      kind: "action",
      value: `portfolio:${row.id}`,
      searchTerms: [],
      title: row.id === estate?.row.id ? gt`Estate monorepo` : row.title,
      icon:
        owner || folder ? (
          <FolderIcon className={ITEM_ICON_CLASS} />
        ) : (
          <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />
        ),
      description: (
        <span className="block truncate">
          {[historical ? row.status : "", location].filter(Boolean).join(" — ")}
        </span>
      ),
      run: async () => {
        if (await open(entry, "", owner))
          setChosen((old) => [row.id, ...old.filter((id) => id !== row.id)].slice(0, 4));
      },
    };
  }
  if (view === AREAS && !query) {
    const counts = new Map<string, number>();
    for (const { row } of entries) counts.set(row.area, (counts.get(row.area) ?? 0) + 1);
    return [
      group(
        AREAS,
        gt`Browse by area`,
        Array.from(counts)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([area, n]) => submenu(AREA + area, area, String(n))),
      ),
    ];
  }
  if (!query && !view?.startsWith(PORTFOLIO_GROUP)) {
    const byId = new Map(entries.map((e) => [e.row.id, e]));
    const suggestions: CommandPaletteGroup["items"][number][] = [];
    const seen = new Set<string>();
    for (const id of new Set([...chosen.slice(0, 2), ...recent, ...chosen])) {
      const entry = byId.get(id);
      if (
        !entry ||
        seen.has(entry.name) ||
        ["done", "archived", "canceled"].includes(entry.row.status)
      )
        continue;
      seen.add(entry.name);
      suggestions.push(projectItem(entry));
      if (suggestions.length === 4) break;
    }
    const noProject = native.find((i) => i.shortcutCommand === "chat.newWithoutProject");
    const fallback = workspaces
      .filter((i) => typeof i.title === "string" && !seen.has(projectWords(i.title)))
      .slice(0, 4 - suggestions.length);
    const syncLabel =
      updated && input.now - updated > 30 * 60_000
        ? gt`Last synced ${{ time: new Date(updated).toLocaleString() }}`
        : "";
    return [
      ...(noProject ? [group("new-thread-blank", "", [noProject])] : []),
      group("projects", gt`Suggestions`, [...suggestions, ...fallback]),
      group("browse-portfolio", "", [
        ...(estate && !seen.has(estate.name) ? [projectItem(estate)] : []),
        ...(packages.length
          ? [submenu(AREA + "Shared packages", gt`Shared packages`, String(packages.length))]
          : []),
        submenu(AREAS, gt`Browse by area`, syncLabel),
        ...(workspaces.length
          ? [submenu(WORKSPACES, gt`Project folders`, String(workspaces.length), workspaces)]
          : []),
      ]),
    ];
  }
  const area = view?.startsWith(AREA) ? view.slice(AREA.length) : null;
  const candidates = area === null ? entries : entries.filter((e) => e.row.area === area);
  const matches = searchPortfolio(candidates, query);
  const showAll = area !== null || view === MORE;
  const exactNative = (area === null ? workspaces : []).filter(
    (i) => typeof i.title === "string" && projectWords(i.title) === projectWords(query),
  );
  const names = new Set(matches.map((m) => m.name));
  const exactNames = new Set(exactNative.map((i) => projectWords(String(i.title))));
  const found = matches.filter((m) => packagePath(m.row) || !exactNames.has(m.name));
  const others = (area === null ? workspaces : []).filter(
    (i) =>
      typeof i.title === "string" &&
      !names.has(projectWords(i.title)) &&
      !exactNames.has(projectWords(i.title)),
  );
  const limit = showAll ? Infinity : 5;
  const rows = [
    ...found.filter((m) => m.rank === 0 && packagePath(m.row)).map(projectItem),
    ...exactNative,
    ...found
      .filter((m) => m.rank !== 0 || !packagePath(m.row))
      .slice(0, limit)
      .map(projectItem),
    ...others,
  ].slice(0, limit);
  const total = exactNative.length + found.length + others.length;
  const result: CommandPaletteGroup[] = [];
  if (rows.length) result.push(group("projects", area ?? gt`Projects`, rows));
  if (total > limit)
    result.push(
      group("more-options", "", [
        submenu(MORE, gt`Show more`, String(total - limit), workspaces, query),
      ]),
    );
  if (query)
    result.push(
      group("task", "", [
        {
          kind: "action",
          value: "portfolio-task",
          searchTerms: [],
          title: gt`Start with this request`,
          description: (
            <span className="block truncate">
              {scratch} — {query}
            </span>
          ),
          icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await open(null, input.query);
          },
        },
      ]),
    );
  return result;
}
