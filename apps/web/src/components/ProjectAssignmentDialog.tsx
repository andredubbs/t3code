import { useLocalStorage } from "../hooks/useLocalStorage";
import { EXCLUDED, journalKey, journalSchema, origin, type Journal } from "../projectHome";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { useScratchProject } from "../hooks/useScratchProject";
import {
  assignedProject,
  assignmentChanges,
  assignmentTags,
  packagePath,
  projectSuggestions,
  projectTag,
  searchPortfolio,
} from "../portfolioPicker";
import { useQuietThreadShell } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import {
  closeThreadWorkspaceDialog,
  type ThreadWorkspaceDialogRequest,
} from "../state/threadWorkspace";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { usePortfolioIndex } from "./CommandPalettePortfolio";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";

export function ProjectAssignmentDialog({ request }: { request: ThreadWorkspaceDialogRequest }) {
  const gt = useGT();
  const { thread } = request;
  const shell = useQuietThreadShell(thread);
  const local = usePrimaryEnvironmentId();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const { entries, recent, pending } = usePortfolioIndex(
    local === thread.environmentId ? local : null,
    scratchWorkspaceRootFor(local),
  );
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [, setEdits] = useLocalStorage(journalKey, [] as Journal, journalSchema);
  const tags = assignmentTags(shell?.source.tags);
  const current = assignedProject(tags);
  const suggestions = projectSuggestions(entries, shell?.title ?? "", recent);
  const results = query.trim()
    ? searchPortfolio(entries, query)
    : [
        ...suggestions,
        ...searchPortfolio(entries, "").filter(
          (e) => !suggestions.includes(e) && !suggestions.some((s) => s.row.id === e.row.id),
        ),
      ];
  const close = () => closeThreadWorkspaceDialog(request);
  const save = async (next: string | null) => {
    if (busy || !shell || local !== thread.environmentId) return;
    setBusy(true);
    setFailed(false);
    const changes = assignmentChanges(tags, next);
    if (!next) changes.unshift({ tag: EXCLUDED, tagged: true });
    else if (shell.source.tags?.includes(EXCLUDED)) changes.push({ tag: EXCLUDED, tagged: false });
    for (const change of changes) {
      const result = await setTag({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, ...change },
      });
      if (result._tag === "Failure") {
        setBusy(false);
        setFailed(true);
        return;
      }
    }
    const key = origin({ env: thread.environmentId, id: thread.threadId });
    setEdits((old) =>
      old
        .map((edit) => ({ ...edit, keys: edit.keys.filter((k) => k.key !== key) }))
        .filter((edit) => edit.keys.length > 0),
    );
    toastManager.add({
      type: "success",
      title: next
        ? gt`Assigned to ${{ project: assignedProject([next]) ?? "" }}`
        : gt`Project assignment removed`,
    });
    close();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-h-[min(38rem,85dvh)]" showCloseButton={!busy}>
        <DialogHeader className="shrink-0">
          <DialogTitle>
            <T>Assign project</T>
          </DialogTitle>
          <DialogDescription>
            <span className="block truncate font-medium text-foreground">{shell?.title}</span>
            <T>Only the project label changes. Work continues in the same folder.</T>
          </DialogDescription>
          {current ? (
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="truncate">{current}</span>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => void save(null)}>
                <T>Remove assignment</T>
              </Button>
            </div>
          ) : null}
          <Input
            type="search"
            aria-label={gt`Search projects and packages`}
            placeholder={gt`Search projects and packages`}
            value={query}
            onValueChange={setQuery}
            disabled={busy}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                query.trim() &&
                results.length === 1
              ) {
                e.preventDefault();
                void save(projectTag(results[0]!.row));
              }
            }}
          />
          {failed ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Could not finish assigning this thread. Check the connection and try again.</T>
            </p>
          ) : null}
        </DialogHeader>
        <DialogPanel key={query}>
          {results.length === 0 ? (
            <p role="status" className="py-3 text-sm text-muted-foreground">
              {pending
                ? gt`Loading projects…`
                : entries.length
                  ? gt`No matching projects.`
                  : gt`Project directory unavailable on this Mac.`}
            </p>
          ) : null}
          {results.slice(0, 60).map(({ row }, i) => {
            const tag = projectTag(row);
            const historical = ["archived", "done", "canceled"].includes(row.status);
            return (
              <div key={row.id}>
                {!query.trim() && (i === 0 || i === suggestions.length) ? (
                  <h3 className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
                    {i === 0 && suggestions.length ? gt`Suggestions` : gt`All projects`}
                  </h3>
                ) : null}
                <button
                  type="button"
                  className="block w-full rounded-md px-2 py-1.5 text-start hover:bg-muted focus-visible:bg-muted disabled:opacity-60"
                  disabled={busy || !shell || (tags.length === 1 && tags[0] === tag)}
                  onClick={() => void save(tag)}
                >
                  <span className="block truncate text-sm font-medium">{row.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {[historical ? row.status : "", packagePath(row) || row.area, row.kind]
                      .filter(Boolean)
                      .join(" / ")}
                  </span>
                </button>
              </div>
            );
          })}
          {results.length > 60 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              <T>Search to narrow the list.</T>
            </p>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
