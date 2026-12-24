import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { assignMachineMarks } from "./machineMarks";
import {
  fetchMark,
  markDirectory,
  publishMark,
  receiveShared,
  visibleMarks,
  type MarkFiles,
} from "./sharedMachineMarks";

function disk() {
  const data = new Map<string, string>();
  const files: MarkFiles = {
    async read(name) {
      return data.get(name) ?? null;
    },
    async write(name, text) {
      data.set(name, text);
    },
    async list(dir) {
      return [...data.keys()]
        .filter((name) => name.startsWith(dir + "/"))
        .map((name) => name.slice(dir.length + 1));
    },
  };
  return { data, files };
}
const air = EnvironmentId.make("second");
const pro = EnvironmentId.make("first");
const original = { letter: "A", color: "teal" } as const;
const custom = { letter: "Q", color: "rose" } as const;
const override = { letter: "B", color: "blue" } as const;

it("reads the Air's own icon on a different client after rename and without the publishing client", async () => {
  const host = disk();
  const published = await publishMark(host.files, air, custom, null);
  expect(published.saved).toBe(true);
  const fresh = await fetchMark(host.files, air);
  expect(fresh?.badge).toEqual(custom);
  expect(await fetchMark(host.files, pro)).toBeNull();
  const fallback = assignMachineMarks({}, [
    { environmentId: air, label: "Garden", kind: "laptop" },
  ]);
  const cached = { fallback: fallback[air]!, shared: fresh! };
  expect(visibleMarks({ [air]: cached }, fallback)[air]).toEqual({ ...custom, kind: "laptop" });
  const local = { ...cached, override };
  expect(visibleMarks({ [air]: local }, fallback)[air]?.letter).toBe("B");
  const updated = await publishMark(host.files, air, original, fresh!.revision);
  expect(receiveShared(local, updated.current!).override).toEqual(override);
  expect(
    visibleMarks({ [air]: receiveShared(cached, updated.current!) }, fallback)[air]?.letter,
  ).toBe("A");
});
it("rejects an out-of-date edit and never silently uploads a local override", async () => {
  const { files } = disk();
  const initial = await publishMark(files, air, original, null);
  const second = await publishMark(files, air, custom, initial.current!.revision);
  const stale = await publishMark(files, air, override, initial.current!.revision);
  expect(stale.saved).toBe(false);
  expect(stale.current).toEqual(second.current);
  expect((await fetchMark(files, air))?.badge).toEqual(custom);
});
it("retains simultaneous writes, picks the same head regardless of order and lets the user resolve", async () => {
  const { files, data } = disk();
  await Promise.all([
    publishMark(files, air, original, null),
    publishMark(files, air, custom, null),
  ]);
  expect(data.size).toBe(3);
  const head = (await fetchMark(files, air))!;
  expect(head.concurrent).toBe(true);
  expect(
    await fetchMark({ ...files, list: async (dir) => (await files.list(dir)).toReversed() }, air),
  ).toEqual(head);
  const resolved = await publishMark(files, air, override, head.revision);
  expect(resolved.saved).toBe(true);
  expect(resolved.current?.concurrent).toBe(false);
  expect(resolved.current?.badge).toEqual(override);
});
it("does not accept other machines or malformed records", async () => {
  const { files, data } = disk();
  const result = await publishMark(files, air, original, null);
  const name = markDirectory(air) + "/" + result.current!.revision;
  data.set(name, JSON.stringify({ environmentId: pro, badge: custom }));
  await expect(fetchMark(files, air)).rejects.toThrow();
  data.set(name, "{}");
  await expect(fetchMark(files, air)).rejects.toThrow();
});
