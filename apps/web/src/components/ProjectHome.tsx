import { useState } from "react";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { LibraryIcon, ArrowUpRightIcon, Undo2Icon } from "lucide-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useScratchProject } from "../hooks/useScratchProject";
import { usePrimaryEnvironmentId, useEnvironments } from "../state/environments";
import { useQuietThreadShells } from "../state/entities";
import { readLocalApi } from "../localApi";
import { packagePath, searchPortfolio } from "../portfolioPicker";
import {
  collectionRows,
  journalKey,
  journalSchema,
  memberships,
  origin,
  readCollections,
  selectionSignature,
  type Conversation,
  type Journal,
} from "../projectHome";
import { usePortfolioIndex } from "./CommandPalettePortfolio";
import { useProjectFileQuery } from "./files/projectFilesQueryState";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";

type Props = { go: (ref: ScopedThreadRef) => void };
export function ProjectHome({ go }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mx-1 flex h-7 items-center gap-2 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <LibraryIcon className="size-3.5" />
        <T>Project home</T>
      </button>
      {open ? (
        <Dialog open onOpenChange={setOpen}>
          <DialogPopup className="h-[min(44rem,85dvh)] max-w-[min(64rem,95vw)] overflow-hidden">
            <Home go={go} close={() => setOpen(false)} />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function Home({ go, close }: Props & { close: () => void }) {
  const gt = useGT();
  const local = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const cwd = scratchWorkspaceRootFor(local);
  const index = usePortfolioIndex(local, cwd);
  const file = useProjectFileQuery(
    local ?? EnvironmentId.make(""),
    cwd ?? "",
    "~/.local/state/estate-work/thread-home/memberships.json",
    !!local && !!cwd,
  );
  const data = readCollections(file.data?.contents);
  const shells = useQuietThreadShells(true);
  const [last, setLast] = useLocalStorage("t3code:project-home:v1", "", Schema.String);
  const [auto, setAuto] = useLocalStorage("t3code:project-automatic:v1", true, Schema.Boolean);
  const [edits, setEdits] = useLocalStorage(journalKey, [] as Journal, journalSchema);
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState<string | null>(null);
  const [selection, select] = useState<string[]>([]);
  const [moving, move] = useState(false);
  const [problem, report] = useState("");
  const [filter, setFilter] = useState("");
  const [limit, more] = useState(40);
  if (!local || !data || !index.entries.length)
    return (
      <div className="p-6">
        <DialogTitle>
          <T>Project home</T>
        </DialogTitle>
        <p className="py-4 text-sm text-muted-foreground">
          {file.isPending || index.pending
            ? gt`Loading projects…`
            : gt`The local project directory is unavailable. Existing threads are still in the sidebar.`}
        </p>
      </div>
    );
  const entries = index.entries.filter((e) => !data.redirects[e.row.id]);
  const byId = new Map(entries.map((e) => [e.row.id, e.row]));
  const live = new Map(shells.map((s) => [origin({ env: s.environmentId, id: s.id }), s]));
  const known = new Set(data.items.map(origin));
  const items = data.items.flatMap((t) => {
    const s = live.get(origin(t));
    if (!s) return [t];
    if (s.deletedAt || s.archivedAt) return [];
    return [
      {
        ...t,
        title: s.title,
        updated: s.updatedAt,
        settled: !!s.settledAt,
        tags: s.source.tags ?? [],
      },
    ];
  });
  for (const s of shells) {
    if (
      !s.source.tags?.length ||
      s.deletedAt ||
      s.archivedAt ||
      s.lineage?.parentThreadId ||
      known.has(origin({ env: s.environmentId, id: s.id }))
    )
      continue;
    items.push({
      env: s.environmentId,
      id: s.id,
      host: s.environmentId === local ? "Pro" : "Air",
      folder: "",
      updated: s.updatedAt,
      title: s.title,
      settled: !!s.settledAt,
      tags: s.source.tags,
      project: null,
      why: "Review",
      links: [],
      issues: [],
    });
  }
  const threads = memberships(data, index.entries, items, edits, auto);
  const counts = new Map<string, number>();
  for (const t of threads) {
    if (t.why === "Excluded") continue;
    for (const key of [t.project ?? "", t.project ? data.parts[t.project] : undefined])
      if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const recent = [...counts.keys()].filter((k) => k && byId.has(k));
  const id = choice ?? (byId.has(last) ? last : (recent[0] ?? ""));
  const row = byId.get(id);
  const matches = query.trim()
    ? searchPortfolio(entries, query)
    : entries.toSorted(
        (a, b) => (recent.indexOf(a.row.id) + 1 || 9999) - (recent.indexOf(b.row.id) + 1 || 9999),
      );
  const { direct, related } = collectionRows(data, threads, id);
  const visible = (list: Conversation[]) =>
    list.filter((t) =>
      [t.title, t.host, t.folder, ...t.issues]
        .join(" ")
        .toLowerCase()
        .includes(filter.trim().toLowerCase()),
    );
  const found = visible(direct);
  const navigate = (key: string) => {
    setChoice(key);
    if (key) setLast(key);
    select([]);
    move(false);
    setQuery("");
    setFilter("");
    more(40);
    report("");
  };
  const apply = (project: string | null) => {
    const keys = threads
      .filter((t) => selection.includes(origin(t)))
      .map((t) => ({ key: origin(t), base: selectionSignature(t.tags) }));
    if (!keys.length) return;
    setEdits((old) => [...old, { keys, project }]);
    navigate(project ?? id);
  };
  const open = (t: Conversation) => {
    if (!environments.some((e) => e.environmentId === t.env)) {
      report(gt`Reconnect the original machine to open this conversation.`);
      return;
    }
    if (id) setLast(id);
    go(scopeThreadRef(EnvironmentId.make(t.env), ThreadId.make(t.id)));
    close();
  };
  const link = (key: string, label: string, evidence?: string) => {
    const dest = byId.get(key);
    if (!dest) return null;
    return (
      <button
        key={label + key}
        type="button"
        aria-description={evidence ?? dest.purpose}
        className="rounded-md border px-2 py-1 text-xs hover:bg-accent"
        onClick={() => navigate(key)}
      >
        <span className="text-muted-foreground">{label}</span> {dest.title}
      </button>
    );
  };
  const conversation = (t: Conversation, ref = false) => {
    const key = origin(t);
    const selected = selection.includes(key);
    const date = new Date(t.updated);
    return (
      <div
        key={key}
        className="flex items-center gap-3 border-b border-border/60 px-1 hover:bg-accent/50"
      >
        <input
          aria-label={gt`Select ${{ title: t.title }}`}
          type="checkbox"
          checked={selected}
          onChange={() =>
            select((old) => (selected ? old.filter((k) => k !== key) : [...old, key]))
          }
        />
        <button type="button" className="min-w-0 flex-1 py-3 text-left" onClick={() => open(t)}>
          <span className="block truncate text-sm font-medium">{t.title}</span>
          <span className="mt-1 flex gap-2 text-xs text-muted-foreground">
            <span className={t.settled ? "" : "text-success"}>
              {t.settled ? gt`Settled` : gt`Open`}
            </span>
            <span className="truncate">
              {[
                t.host,
                t.folder === "No project" ? "" : t.folder,
                ref
                  ? gt`Linked PR`
                  : t.project && t.project !== id
                    ? byId.get(t.project)?.title
                    : t.why,
                ...t.issues.slice(0, 2),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
        </button>
        <time className="shrink-0 text-xs text-muted-foreground" dateTime={t.updated}>
          {date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}
        </time>
      </div>
    );
  };
  return (
    <>
      <header className="flex shrink-0 items-center gap-3 border-b py-3 pr-14 pl-5">
        <LibraryIcon className="size-4" />
        <DialogTitle>
          <T>Project home</T>
        </DialogTitle>
        <div className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
          {edits.length ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setEdits((old) => old.slice(0, -1));
                select([]);
                move(false);
              }}
            >
              <Undo2Icon />
              <T>Undo last change</T> ({edits.at(-1)?.keys.length})
            </Button>
          ) : null}
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={auto}
              onChange={() => {
                setAuto(!auto);
                select([]);
                move(false);
              }}
            />
            <T>Automatic matches</T>
          </label>
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[31%] min-w-44 flex-col gap-2 border-r bg-muted/20 p-3">
          <Input
            type="search"
            value={query}
            onValueChange={setQuery}
            aria-label={gt`Find a project`}
            placeholder={moving ? gt`Choose destination` : gt`Find a project`}
            onKeyDown={(e) => {
              if (!moving && e.key === "Enter" && !e.nativeEvent.isComposing && matches[0])
                navigate(matches[0].row.id);
            }}
          />
          {moving ? (
            <p className="px-2 text-xs font-medium">
              <T>Move selected here</T>
            </p>
          ) : (
            <button
              type="button"
              className="flex justify-between rounded-md px-2 py-2 text-xs hover:bg-accent"
              onClick={() => navigate("")}
            >
              <T>Needs review</T>
              <span>{counts.get("") ?? 0}</span>
            </button>
          )}
          <div key={query + String(moving)} className="min-h-0 flex-1 overflow-y-auto">
            {matches.map(({ row: r }) => (
              <button
                key={r.id}
                type="button"
                className="flex w-full items-center gap-1 rounded-md px-2 py-2 text-left hover:bg-accent aria-current:bg-accent"
                aria-current={!moving && id === r.id}

                onClick={() => (moving ? apply(r.id) : navigate(r.id))}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{r.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{r.area}</span>
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {counts.get(r.id)}
                </span>
              </button>
            ))}
            {!matches.length ? (
              <p className="p-2 text-xs">
                <T>No matching projects</T>
              </p>
            ) : null}
          </div>
          <span aria-description={data.asOf} className="text-xs text-muted-foreground">
            <T>Updated</T>{" "}
            {new Date(data.asOf).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            {data.stale.length ? " · " + data.stale.join(", ") + gt` offline` : ""}
          </span>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col px-5 pt-4">
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate text-lg font-semibold">
              {row?.title ?? gt`Needs review`}
            </h2>
          </div>
          <p className="mt-1 line-clamp-2 shrink-0 text-xs leading-5 text-muted-foreground">
            {row
              ? packagePath(row) || row.purpose || row.area
              : gt`Choose a conversation to assign it or leave it unfiled.`}
          </p>
          {row ? (
            <div className="mt-2 flex max-h-28 shrink-0 flex-wrap gap-2 overflow-auto">
              {(
                [
                  ["Notion", row.notion],
                  ["Linear", row.linear],
                  ["GitHub", row.github],
                ] as const
              ).map(([label, url]) =>
                url &&
                /^https:\/\/(?:app\.notion\.com|www\.notion\.so|linear\.app|github\.com)\//.test(
                  url,
                ) ? (
                  <button
                    key={label}
                    type="button"
                    className="inline-flex items-center gap-1 px-1 text-xs hover:underline"
                    onClick={() => void readLocalApi()?.shell.openExternal(url)}
                  >
                    {label}
                    <ArrowUpRightIcon className="size-3" />
                  </button>
                ) : null,
              )}
              {data.parts[id] ? link(data.parts[id], gt`Part of`) : null}
              {Object.entries(data.parts).map(([child, parent]) =>
                parent === id ? link(child, gt`Includes`) : null,
              )}
              {data.dependencies.map((d) =>
                d.consumer === id
                  ? link(d.package, gt`Uses`, d.evidence)
                  : d.package === id
                    ? link(d.consumer, gt`Used by`, d.evidence)
                    : null,
              )}
            </div>
          ) : null}
          {problem ? (
            <p role="alert" className="text-xs text-destructive">
              {problem}
            </p>
          ) : null}
          <div className="mt-4 flex shrink-0 items-center gap-2 border-b pb-2 text-xs">
            {selection.length ? (
              <>
                <span>
                  {selection.length} <T>selected</T>
                </span>
                <Button
                  size="xs"
                  onClick={() => {
                    move(true);
                    setQuery("");
                  }}
                >
                  <T>Move to project</T>
                </Button>
                <Button size="xs" variant="outline" onClick={() => apply(null)}>
                  <T>Leave unfiled</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    select([]);
                    move(false);
                  }}
                >
                  <T>Cancel</T>
                </Button>
              </>
            ) : (
              <>
                <span className="shrink-0 font-medium">
                  {found.length} <T>conversations</T>
                </span>
                <div className="ml-auto max-w-52">
                  <Input
                    type="search"
                    aria-label={gt`Filter conversations`}
                    placeholder={gt`Filter conversations`}
                    value={filter}
                    onValueChange={setFilter}
                  />
                </div>
              </>
            )}
          </div>
          {moving ? (
            <p className="py-2 text-xs text-muted-foreground">
              <T>
                Choose a project on the left. This changes the collection on this desktop. Original
                threads stay in place.
              </T>
            </p>
          ) : null}
          <div key={id + filter} className="min-h-0 flex-1 overflow-y-auto pb-5">
            {found.slice(0, limit).map((t) => conversation(t))}
            {found.length > limit ? (
              <Button variant="ghost" onClick={() => more(limit + 60)}>
                <T>Show more</T>
              </Button>
            ) : null}
            {!found.length ? (
              <p className="py-6 text-sm text-muted-foreground">
                <T>No conversations here yet.</T>
              </p>
            ) : null}
            {related.length ? (
              <details className="mt-3 text-xs text-muted-foreground">
                <summary className="cursor-pointer">
                  <T>Also linked by pull request</T> ({related.length})
                </summary>
                {visible(related).map((t) => conversation(t, true))}
              </details>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}
