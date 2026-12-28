import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useGT, useMessages, T } from "gt-react";
import { useState } from "react";
import { PROJECT_ICON_COLORS } from "../../projectIconColors";
import { useEnvironmentIdentities } from "../../state/environments";
import { useEditMachineMark, useMachineMark } from "../MachineMarkProvider";
import { MachineMarkIcon } from "../ThreadEnvironmentIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export function MachineMarkPicker({
  environmentId,
  label,
  kind,
}: {
  environmentId: EnvironmentId;
  label: string;
  kind: EnvironmentMachineKind;
}) {
  const gt = useGT();
  const m = useMessages();
  const current = useMachineMark(environmentId) ?? ({ letter: "M", color: "blue", kind } as const);
  const { stored, entry, local, canShare, share } = useEditMachineMark(environmentId);
  const [onlyHere, setOnlyHere] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const environments = useEnvironmentIdentities();
  const [open, setOpen] = useState(false);
  const [letter, setLetter] = useState(current.letter);
  const [color, setColor] = useState(current.color);
  const [failed, setFailed] = useState(false);
  const duplicate = environments.find(
    (other) =>
      other.environmentId !== environmentId && stored[other.environmentId]?.letter === letter,
  );
  const valid = /^[\p{L}\p{N}]$/u.test(letter);
  const name = gt`Edit icon for ${{ machine: label }}`;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) {
          setOnlyHere(!!entry?.override || !canShare);
          setRevision(entry?.shared?.revision ?? null);
          setConflict(false);
          setLetter(current.letter);
          setColor(current.color);
          setFailed(false);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        aria-label={name}
        title={name}
        render={<Button type="button" variant="outline" size="icon-sm" />}
      >
        <MachineMarkIcon mark={current} />
      </PopoverTrigger>
      <PopoverPopup width="sm" align="start" aria-label={name}>
        <form
          className="flex flex-col gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!valid || duplicate || busy) return;
            setFailed(false);
            if (onlyHere) {
              if (local({ letter, color })) setOpen(false);
              else setFailed(true);
              return;
            }
            setBusy(true);
            const result = await share({ letter, color }, revision);
            setBusy(false);
            if (result === "saved") setOpen(false);
            else if (result === "conflict") setConflict(true);
            else setFailed(true);
          }}
        >
          <div>
            <div className="truncate text-sm font-medium">{name}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              {onlyHere ? (
                <T>Only this device will use your choice.</T>
              ) : (
                <T>Saved on the machine and shared across devices, even after a rename.</T>
              )}
            </p>
          </div>
          {entry?.shared ? (
            <div className="flex items-center gap-2 text-xs">
              <MachineMarkIcon mark={{ ...entry.shared.badge, kind: current.kind }} />
              <span className="flex-1">
                <T>Shared icon</T>
              </span>
              {entry.override ? (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (local(null)) setOpen(false);
                    else setFailed(true);
                  }}
                >
                  <T>Use shared</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={onlyHere}
              disabled={!canShare || busy}
              onChange={(event) => {
                setOnlyHere(event.target.checked);
                setFailed(false);
              }}
            />
            <T>Only on this device</T>
          </label>
          {!canShare ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Sharing needs a connected machine with file and settings access. You can share your
                choice later.
              </T>
            </p>
          ) : null}
          {entry?.shared?.concurrent ? (
            <p className="text-xs text-muted-foreground">
              <T>Two icons were saved at once. Save a shared icon to resolve this.</T>
            </p>
          ) : null}
          {conflict && !onlyHere ? (
            <div role="alert" className="text-xs">
              <T>The shared icon changed. Review it before replacing it.</T>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setRevision(entry?.shared?.revision ?? null);
                  setConflict(false);
                }}
              >
                <T>Keep editing</T>
              </Button>
            </div>
          ) : null}
          <label className="flex items-center gap-2 text-xs">
            <MachineMarkIcon
              mark={{ ...current, letter: valid ? letter : current.letter, color }}
            />
            <span className="flex-1">
              <T>Letter or number</T>
            </span>
            <Input
              className="w-12 text-center"
              value={letter}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) =>
                setLetter(Array.from(event.target.value.trim().toUpperCase())[0] ?? "")
              }
            />
          </label>
          <div className="grid grid-cols-6 gap-1" role="group" aria-label={gt`Icon color`}>
            {PROJECT_ICON_COLORS.map((option) => (
              <button
                type="button"
                key={option.value}
                aria-label={m(option.label)}
                aria-pressed={color === option.value}
                className="flex size-7 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-foreground"
                onClick={() => setColor(option.value)}
              >
                <span className={`size-4 rounded-full ${option.swatchClassName}`} />
              </button>
            ))}
          </div>
          {duplicate || !valid || failed ? (
            <p role="alert" className="text-xs text-error-foreground">
              {duplicate
                ? gt`Already used by ${{ machine: duplicate.label }}.`
                : !valid
                  ? gt`Choose a letter or number.`
                  : onlyHere
                    ? gt`Could not save the icon on this device.`
                    : gt`Could not confirm the shared icon. Retry or save only on this device.`}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={!valid || !!duplicate || busy || (!onlyHere && (conflict || !canShare))}
            >
              {onlyHere ? <T>Save locally</T> : <T>Save shared</T>}
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
