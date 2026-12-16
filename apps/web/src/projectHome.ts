import * as Schema from "effect/Schema";
import { assignmentTags, type PortfolioEntry, projectTag } from "./portfolioPicker";

export type Conversation = {
  env: string;
  id: string;
  host: string;
  title: string;
  folder: string;
  updated: string;
  settled: boolean;
  tags: readonly string[];
  project: string | null;
  why: string;
  links: string[];
  issues: string[];
};
export type Collections = {
  version: 1;
  asOf: string;
  stale: string[];
  items: Conversation[];
  redirects: Record<string, string>;
  parts: Record<string, string>;
  dependencies: { consumer: string; package: string; evidence: string }[];
};
export function readCollections(contents?: string): Collections | null {
  try {
    const data = JSON.parse(contents ?? "") as Collections;
    const list = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
    if (
      data.version !== 1 ||
      !list(data.stale) ||
      !data.parts ||
      !data.redirects ||
      !Array.isArray(data.dependencies) ||
      !data.items.every(
        (t) =>
          [t.env, t.id, t.title, t.folder, t.updated, t.host, t.why].every(
            (x) => typeof x === "string",
          ) &&
          list(t.tags) &&
          list(t.issues) &&
          list(t.links),
      )
    )
      return null;
    return data;
  } catch {
    return null;
  }
}
export const origin = (t: Pick<Conversation, "env" | "id">) => JSON.stringify([t.env, t.id]);
export const EXCLUDED = "estate-project-excluded";
export const journalSchema = Schema.Array(
  Schema.Struct({
    project: Schema.NullOr(Schema.String),
    keys: Schema.Array(Schema.Struct({ key: Schema.String, base: Schema.String })),
  }),
);
export type Journal = typeof journalSchema.Type;
export const journalKey = "t3code:project-collections:changes:v1";
export function selectionSignature(tags: readonly string[]) {
  return tags.includes(EXCLUDED) ? EXCLUDED : (assignmentTags(tags).at(-1) ?? "");
}
// Store one transaction per edit. Popping it reveals the current underlying
// assignment and never writes an old tag back over a subsequent T3 correction.
export function memberships(
  data: Collections,
  entries: PortfolioEntry[],
  items: Conversation[],
  edits: Journal,
  automatic: boolean,
) {
  const ids = new Map(entries.map((e) => [projectTag(e.row).split(":")[1], e.row.id]));
  const changes = new Map<string, { base: string; project: string | null }>();
  for (const batch of edits)
    for (const entry of batch.keys)
      changes.set(entry.key, { base: entry.base, project: batch.project });
  return items
    .map((t) => {
      const base = selectionSignature(t.tags);
      const change = changes.get(origin(t));
      if (change && change.base === base)
        return {
          ...t,
          project: change.project,
          why: change.project ? "Your correction" : "Excluded",
        };
      if (base) {
        const id = ids.get(base.split(":")[1]);
        return {
          ...t,
          project: id ? (data.redirects[id] ?? id) : null,
          why: base === EXCLUDED ? "Excluded" : "Assigned",
        };
      }
      return automatic && t.why !== "Assigned" && t.why !== "Excluded"
        ? t
        : { ...t, project: null, why: "Review" };
    })
    .sort((a, b) => Number(a.settled) - Number(b.settled) || b.updated.localeCompare(a.updated));
}
export function collectionRows(data: Collections, threads: Conversation[], id: string) {
  const includes = (t: Conversation) =>
    t.project === id || (t.project && data.parts[t.project] === id);
  return {
    direct: threads.filter((t) => (id ? includes(t) : !t.project && t.why !== "Excluded")),
    related: id
      ? threads.filter(
          (t) =>
            !includes(t) &&
            t.links.includes(id) &&
            t.why !== "Excluded" &&
            t.why !== "Your correction" &&
            t.why !== "Assigned",
        )
      : [],
  };
}
