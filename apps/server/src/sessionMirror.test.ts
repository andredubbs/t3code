import { describe, expect, it } from "vite-plus/test";

import { chooseThreads, handoffName, parseMoved, placeUnsent } from "./sessionMirror.ts";

const at = "2026-12-22T20:00:00.000Z";
const now = Date.parse(at);
const model = { instanceId: "claudeAgent", model: "claude-sonnet-5-6" };
const thread = (id: string, extra: object = {}) => ({
  id,
  title: id,
  model,
  mode: "full-access",
  live: false,
  visited: "2026-12-20T00:00:00.000Z",
  messages: [{ role: "user", at, text: `hello ${id}` }],
  ...extra,
});
const session = (threads: ReadonlyArray<object>, drafts: object = {}) =>
  JSON.stringify({
    version: 1,
    epoch: 4,
    at: 1,
    from: "pro",
    gone: true,
    environmentId: "pro-env",
    threads,
    drafts,
  });

describe("sessionMirror", () => {
  it("leaves out a thread it cannot read and keeps the rest", () => {
    const moved = parseMoved(session([thread("a"), { id: "broken" }, thread("b")]));
    expect(moved?.threads.map((t) => t.id)).toEqual(["a", "b"]);
    expect(parseMoved("{")).toBeUndefined();
  });

  it("brings what was in hand, the open thread first, and leaves old ones behind", () => {
    const moved = parseMoved(
      session(
        [
          thread("old"),
          thread("live", { live: true }),
          thread("recent", { visited: at }),
          thread("open"),
          thread("typed"),
          thread("empty", { live: true, messages: [] }),
        ],
        {
          drafts: [{ environmentId: "pro-env", threadId: "typed", text: "x" }],
          open: { environmentId: "pro-env", threadId: "open" },
        },
      ),
    )!;
    expect(chooseThreads(moved, now).map((t) => t.id)).toEqual(["open", "typed", "live", "recent"]);
  });

  it("names the same conversation the same way until it changes", () => {
    const messages = [{ role: "user" as const, at, text: "one" }];
    expect(handoffName({ messages })).toBe(handoffName({ messages: [...messages] }));
    expect(handoffName({ messages })).not.toBe(
      handoffName({ messages: [...messages, { role: "assistant" as const, at, text: "two" }] }),
    );
  });

  it("points unsent text at the moved thread, or at this Mac's own thread when it was written for that", () => {
    const moved = parseMoved(
      session([thread("a")], {
        drafts: [
          { environmentId: "pro-env", threadId: "a", text: "for a" },
          { environmentId: "air-env", threadId: "mine", text: "for mine" },
          { environmentId: "pro-env", threadId: "not-moved", text: "lost?" },
        ],
        open: { environmentId: "pro-env", threadId: "a" },
      }),
    )!;
    expect(placeUnsent(moved, { a: "thread:import:1" }, "air-env")).toEqual({
      epoch: 4,
      drafts: [
        { environmentId: "air-env", threadId: "thread:import:1", text: "for a" },
        { environmentId: "air-env", threadId: "mine", text: "for mine" },
      ],
      open: { environmentId: "air-env", threadId: "thread:import:1" },
    });
  });
});
