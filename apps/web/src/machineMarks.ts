import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProjectIconColor } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";

export const MachineMark = Schema.Struct({
  letter: Schema.String.check(Schema.isPattern(/^[\p{L}\p{N}]$/u)),
  color: ProjectIconColor,
  kind: EnvironmentMachineKind,
});
export type MachineMark = typeof MachineMark.Type;
export const MachineMarks = Schema.Record(Schema.String, MachineMark);
export type MachineMarks = typeof MachineMarks.Type;

const colors = ["indigo", "teal", "rose", "blue", "orange", "purple", "green", "pink"] as const;
const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// Names seed the old P and A once. After enrollment only the catalog ID is a key.
// Retain marks for unavailable hosts so reconnecting cannot reassign their identity.
export function assignMachineMarks(
  previous: MachineMarks,
  machines: readonly {
    environmentId: EnvironmentId;
    label: string;
    kind?: EnvironmentMachineKind | undefined;
  }[],
): MachineMarks {
  const next = { ...previous };
  const used = new Set(Object.values(previous).map((mark) => mark.letter));
  let changed = false;
  for (const { environmentId, label, kind } of machines) {
    const current = Object.hasOwn(next, environmentId) ? next[environmentId] : undefined;
    if (current) {
      if (kind && current.kind !== kind) {
        next[environmentId] = { ...current, kind };
        changed = true;
      }
      continue;
    }
    const model = /^(air|pro)$/i.exec(label.trim()) ?? /\bmacbook[\s-]*(air|pro)\b/i.exec(label);
    const initial =
      model?.[1]?.toUpperCase().at(0) ?? label.toUpperCase().match(/[\p{L}\p{N}]/u)?.[0];
    let seed = 0;
    for (const char of environmentId) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
    const sequence = letters.slice(seed % letters.length) + letters.slice(0, seed % letters.length);
    const letter =
      initial && !used.has(initial)
        ? initial
        : (Array.from(sequence).find((candidate) => !used.has(candidate)) ?? sequence.charAt(0));
    const color =
      model && letter === "A"
        ? "teal"
        : model && letter === "P"
          ? "indigo"
          : (colors[seed % colors.length] ?? "blue");
    next[environmentId] = { letter, color, kind: kind ?? "server" };
    used.add(letter);
    changed = true;
  }
  return changed ? next : previous;
}
