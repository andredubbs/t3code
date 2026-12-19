import { describe, expect, it } from "vite-plus/test";
import { draftLaunchIdentity } from "./draftLaunchIdentity";
const intent = {
  environmentId: "air",
  threadId: "saved",
  projectId: "local",
  text: "check\nthis",
  model: { instanceId: "codex", model: "sol", effort: "high" },
  context: undefined,
  workspace: ["local", null],
  runtimeMode: "default",
};
describe("first draft submission", () => {
  it("recreates both IDs after reopening a draft", () => {
    expect(draftLaunchIdentity(JSON.parse(JSON.stringify(intent)))).toEqual(
      draftLaunchIdentity(intent),
    );
  });
  it("never replays another intent's receipt", () => {
    for (const delta of [
      { environmentId: "pro" },
      { projectId: "other" },
      { threadId: "new" },
      { text: "edited" },
      { model: { ...intent.model, effort: "low" } },
      { context: ["file"] },
      { workspace: ["worktree"] },
      { runtimeMode: "plan" },
      { attachments: [["image", "att-1", "a.png", "image/png", 68]] },
    ]) {
      expect(draftLaunchIdentity({ ...intent, ...delta }).commandId).not.toEqual(
        draftLaunchIdentity(intent).commandId,
      );
    }
  });
  it("recreates deterministic IDs for attachment drafts and distinguishes changed attachments", () => {
    const withPng = { ...intent, attachments: [["image", "att-1", "a.png", "image/png", 68]] };
    const withOtherPng = { ...intent, attachments: [["image", "att-2", "b.png", "image/png", 99]] };
    expect(draftLaunchIdentity(JSON.parse(JSON.stringify(withPng)))).toEqual(
      draftLaunchIdentity(withPng),
    );
    expect(draftLaunchIdentity(withPng).commandId).not.toEqual(
      draftLaunchIdentity(withOtherPng).commandId,
    );
  });
});
