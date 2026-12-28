import { randomUUID } from "./lib/utils";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectIconColor } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";
import { MachineMark, type MachineMarks } from "./machineMarks";

export const Badge = Schema.Struct({
  letter: MachineMark.fields.letter,
  color: ProjectIconColor,
});
export type Badge = typeof Badge.Type;
const Shared = Schema.Struct({
  revision: Schema.String,
  badge: Badge,
  concurrent: Schema.Boolean,
});
export type Shared = typeof Shared.Type;
export const CachedMachineMarks = Schema.Record(
  Schema.String,
  Schema.Struct({
    fallback: MachineMark,
    shared: Schema.optionalKey(Shared),
    override: Schema.optionalKey(Badge),
  }),
);
export type CachedMachineMarks = typeof CachedMachineMarks.Type;

export function sameBadge(a: Badge, b: Badge) {
  return a.letter === b.letter && a.color === b.color;
}

export function visibleMarks(cache: CachedMachineMarks, fallbacks: MachineMarks): MachineMarks {
  return Object.fromEntries(
    Object.entries(fallbacks).map(([id, fallback]) => {
      const entry = cache[id];
      const badge = entry?.override ?? entry?.shared?.badge;
      return [id, badge ? { ...fallback, letter: badge.letter, color: badge.color } : fallback];
    }),
  );
}

export function receiveShared(entry: CachedMachineMarks[string], shared: Shared) {
  if (
    entry.shared &&
    (entry.shared.revision.slice(0, 10) > shared.revision.slice(0, 10) ||
      (entry.shared.revision.slice(0, 10) === shared.revision.slice(0, 10) &&
        entry.shared.revision.length >= shared.revision.length))
  )
    return entry;
  return { ...entry, shared };
}

// The built-in scratch workspace belongs to the target server. Keep this out of user repos.
// A new file per save lets simultaneous writers keep both versions, even without server CAS.
export interface MarkFiles {
  read(path: string): Promise<string | null>;
  list(directory: string): Promise<readonly string[]>;
  write(path: string, data: string): Promise<void>;
}

const recordSchema = Schema.Struct({ environmentId: Schema.String, badge: Badge });
const decode = Schema.decodeSync(Schema.fromJsonString(recordSchema));
const version = /^([0-9]{10})-([a-f0-9-]{36})\.json$/;
export function markDirectory(id: EnvironmentId) {
  return ".t3-machine-marks-v1/env-" + encodeURIComponent(id);
}

export async function fetchMark(files: MarkFiles, id: EnvironmentId): Promise<Shared | null> {
  const dir = markDirectory(id);
  if ((await files.read(dir + "/index.json")) === null) return null;
  const paths = (await files.list(dir)).filter((p) => version.test(p)).toSorted();
  const latest = paths.at(-1);
  if (!latest) return null;
  const heads = paths.filter((p) => p.slice(0, 10) === latest.slice(0, 10));
  const contents = await files.read(dir + "/" + latest);
  if (!contents) throw new Error("Incomplete machine icon");
  const record = decode(contents);
  if (record.environmentId !== id) throw new Error("Machine icon belongs to another environment");
  return { revision: heads.join(","), badge: record.badge, concurrent: heads.length > 1 };
}

export async function publishMark(
  files: MarkFiles,
  id: EnvironmentId,
  badge: Badge,
  expected: string | null,
) {
  const current = await fetchMark(files, id);
  if ((current?.revision ?? null) !== expected) return { saved: false, current };
  const dir = markDirectory(id);
  if (!current) await files.write(dir + "/index.json", "{}");
  const next = (Number(current?.revision.slice(0, 10) ?? 0) + 1).toString().padStart(10, "0");
  const name = next + "-" + randomUUID() + ".json";
  await files.write(
    dir + "/" + name,
    JSON.stringify({ environmentId: id, badge: { letter: badge.letter, color: badge.color } }),
  );
  const latest = await fetchMark(files, id);
  return { saved: latest?.revision === name && sameBadge(latest.badge, badge), current: latest };
}
