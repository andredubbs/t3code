import { describe, expect, it } from "vite-plus/test";
import { indexPortfolio, projectTag } from "./portfolioPicker";
import {
  origin,
  collectionRows,
  memberships,
  readCollections,
  EXCLUDED,
  type Collections,
} from "./projectHome";
const entries = indexPortfolio(
  JSON.stringify({
    rows: ["app", "sub", "library"].map((id) => ({
      id,
      title: id,
      kind: "Outcome",
      purpose: "",
      aliases: [],
      related: [],
      area: "",
      status: "active",
      target: "",
      domain: "",
      destination: "",
    })),
  }),
);
const row = {
  id: "shared",
  env: "one",
  host: "Pro",
  title: "A conversation",
  updated: "t",
  settled: true,
  tags: [],
  project: "sub",
  folder: "No project",
  links: ["library"],
  issues: [],
  why: "Title",
};
const data: Collections = {
  version: 1,
  asOf: "today",
  stale: [],
  redirects: {},
  parts: { sub: "app" },
  dependencies: [{ consumer: "app", package: "library", evidence: "manifest" }],
  items: [row, { ...row, env: "two" }],
};
describe("Project home", () => {
  it("distinguishes a part from a dependency and a PR", () => {
    expect(collectionRows(data, data.items, "app").direct).toHaveLength(2);
    expect(collectionRows(data, data.items, "library").direct).toHaveLength(0);
    expect(collectionRows(data, data.items, "library").related).toHaveLength(2);
  });
  it("reverses a bulk operation without touching a later assignment or another origin", () => {
    const edit = { project: "library", keys: [{ key: origin(row), base: "" }] };
    const get = (tags: string[], apply: boolean, automatic = true) =>
      memberships(
        data,
        entries,
        [{ ...row, tags }, data.items[1]!],
        apply ? [edit] : [],
        automatic,
      ).map((t) => t.project);
    expect(get([], true)).toEqual(["library", "sub"]);
    expect(get([], false)).toEqual(["sub", "sub"]);
    expect(get([], true, false)).toEqual(["library", null]);
    for (const apply of [true, false]) {
      expect(get([projectTag(entries[0]!.row)], apply)).toEqual(["app", "sub"]);
      expect(get([EXCLUDED], apply)).toEqual([null, "sub"]);
    }
  });
  it("rejects incomplete snapshots", () => {
    expect(readCollections("{")).toBeNull();
    expect(readCollections(JSON.stringify(data))).toEqual(data);
  });
});
