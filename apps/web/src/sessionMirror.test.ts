import { describe, expect, it } from "vite-plus/test";

import { makeSessionMirror, type SessionMove } from "./sessionMirror";

const thread = { environmentId: "air", threadId: "thread:import:1" };

function setup(move: SessionMove | null = null) {
  const prompts = new Map<string, string>();
  const sent: Array<{ drafts: unknown; applied?: number }> = [];
  const opened: string[] = [];
  let typed = "";
  let online = true;
  const tick = makeSessionMirror({
    unsent: () => (typed ? [{ environmentId: "air", threadId: "t", text: typed }] : []),
    open: () => null,
    send: async (body) => {
      if (!online) return null;
      sent.push(JSON.parse(body));
      return { move: sent.at(-1)?.applied === move?.epoch ? null : move };
    },
    promptOf: (ref) => prompts.get(ref.threadId) ?? "",
    setPrompt: (ref, text) => void prompts.set(ref.threadId, text),
    navigate: (ref) => void opened.push(ref.threadId),
  });
  return {
    prompts,
    sent,
    opened,
    tick,
    type: (text: string) => (typed = text),
    net: (up: boolean) => (online = up),
  };
}

describe("sessionMirror", () => {
  it("sends what was typed, once, and again after a failed call", async () => {
    const s = setup();
    s.type("half a th");
    await s.tick();
    await s.tick();
    expect(s.sent).toHaveLength(1);
    s.net(false);
    s.type("half a thought");
    await s.tick();
    s.net(true);
    await s.tick();
    expect(s.sent.at(-1)?.drafts).toEqual([
      { environmentId: "air", threadId: "t", text: "half a thought" },
    ]);
  });

  it("puts the other Mac's text back once, below anything typed here", async () => {
    const s = setup({
      epoch: 3,
      drafts: [
        { ...thread, text: "from the Pro" },
        { ...thread, threadId: "b", text: "two" },
      ],
      open: thread,
    });
    s.prompts.set("b", "mine");
    await s.tick();
    for (let n = 0; n < 25; n++) await s.tick();
    expect(s.prompts.get(thread.threadId)).toBe("from the Pro");
    expect(s.prompts.get("b")).toBe("mine\n\ntwo");
    expect(s.opened).toEqual([thread.threadId]);
    expect(s.sent.at(-1)?.applied).toBe(3);
  });
});
