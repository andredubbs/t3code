import { usageSourceKindLabel } from "@t3tools/client-runtime/usage-sources";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import type { InactiveAuditDocument } from "@t3tools/contracts/ipc";
import type { HttpInactiveAuditInfo } from "@t3tools/contracts/providerUsageLimits";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import { FileSearchIcon, FolderOpenIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { environmentPresentations } from "../../state/presentation";
import { textDirection } from "../../textDirection";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const entries = Object.entries(sources);
  const snapshots = presentations.get(environmentId)?.serverConfig?.usageLimitSources ?? [];
  const inactiveAudit = snapshots.find(
    (source): source is typeof source & { readonly inactiveAudit: HttpInactiveAuditInfo } =>
      source.kind === "http" && source.inactiveAudit !== undefined,
  )?.inactiveAudit;

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
            </div>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={gt`No usage sources configured.`} />
        ) : (
          entries.map(([id, source]) => {
            const kindLabel = usageSourceKindLabel(source.kind, m);
            const label = source.label?.trim() || source.url;
            return (
              <SettingsRow
                key={id}
                title={
                  <span dir={label === source.url ? undefined : textDirection(label)}>{label}</span>
                }
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt`${{ name: kindLabel }} · Disabled`}
                    {label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <RemoveUsageProviderButton
                      label={label}
                      onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                    />
                  ) : null
                }
              />
            );
          })
        )}
        {inactiveAudit ? <InactiveKeysAuditRow audit={inactiveAudit} /> : null}
      </SettingsSection>
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function InactiveKeysAuditRow({ audit }: { readonly audit: HttpInactiveAuditInfo }) {
  const gt = useGT();
  const m = useMessages();
  const [inspectOpen, setInspectOpen] = useState(false);
  const [auditDoc, setAuditDoc] = useState<InactiveAuditDocument | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const generatedMs = audit.generatedAt ? Date.parse(audit.generatedAt) : Number.NaN;
  const ageLabel = Number.isFinite(generatedMs)
    ? gt`Updated ${{ age: formatDuration(Math.max(0, Date.now() - generatedMs), m) }} ago`
    : gt`Timestamp unavailable`;

  const handleInspect = async () => {
    setInspectOpen(true);
    setLoading(true);
    setAuditError(null);
    try {
      const doc = await ensureLocalApi().shell.readInactiveAudit();
      if (!doc) {
        setAuditDoc(null);
        setAuditError(gt`Audit file is not readable on this device.`);
      } else {
        setAuditDoc(doc);
      }
    } catch {
      setAuditDoc(null);
      setAuditError(gt`Could not load audit file.`);
    } finally {
      setLoading(false);
    }
  };

  const handleReveal = async () => {
    setRevealError(null);
    try {
      const revealed = await ensureLocalApi().shell.revealInactiveAudit();
      if (!revealed) {
        setRevealError(gt`Audit file not available on this device.`);
      }
    } catch {
      setRevealError(gt`Could not reveal audit file.`);
    }
  };

  return (
    <>
      <div data-settings-row="inactive-keys-audit">
        <SettingsRow
          title={gt`Inactive keys audit`}
          description={
            <span className="flex flex-col gap-0.5">
              <span>
                {gt`${{ count: audit.count }} inactive entries kept out of live Limits (unreachable or stale). ${{ age: ageLabel }}. Read-only.`}
              </span>
              <span className="break-all font-mono text-2xs">{audit.path}</span>
              {revealError ? <span className="text-xs text-destructive">{revealError}</span> : null}
            </span>
          }
          control={
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="xs" variant="outline" onClick={() => void handleInspect()}>
                <FileSearchIcon className="size-3" aria-hidden />
                <T>Inspect</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => void handleReveal()}>
                <FolderOpenIcon className="size-3" aria-hidden />
                <T>Reveal in Finder</T>
              </Button>
            </div>
          }
        />
      </div>
      <Dialog open={inspectOpen} onOpenChange={setInspectOpen}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              <T>Inactive keys audit (read-only)</T>
            </DialogTitle>
            <DialogDescription className="break-all font-mono text-xs">
              {audit.path}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="max-h-[60vh] overflow-y-auto">
            {loading ? (
              <p className="text-sm text-muted-foreground">
                <T>Loading audit file…</T>
              </p>
            ) : auditError ? (
              <p className="text-sm text-destructive">{auditError}</p>
            ) : !auditDoc || auditDoc.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No inactive entries recorded.</T>
              </p>
            ) : (
              <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                {auditDoc.items.map((item) => (
                  <div
                    key={`${item.sourceName}:${item.id}`}
                    className="flex flex-col gap-0.5 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground">{item.label}</span>
                      <span className="rounded-sm bg-muted px-1.5 py-0.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                        {item.status}
                      </span>
                    </div>
                    {item.reason ? (
                      <span className="break-words text-muted-foreground">{item.reason}</span>
                    ) : null}
                    <span className="text-2xs text-muted-foreground">
                      {[item.sourceName || null, item.valueText || null, item.lastRefreshedAt || null]
                        .filter(Boolean)
                        .join(", ")}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button size="xs" variant="outline" onClick={() => void handleReveal()}>
              <FolderOpenIcon className="size-3" aria-hidden />
              <T>Reveal in Finder</T>
            </Button>
            <DialogClose render={<Button size="xs" variant="ghost" />}>
              <T>Close</T>
            </DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
