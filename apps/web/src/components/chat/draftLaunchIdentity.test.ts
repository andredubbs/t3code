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
    ]) {
      expect(draftLaunchIdentity({ ...intent, ...delta }).commandId).not.toEqual(
        draftLaunchIdentity(intent).commandId,
      );
    }
  });
});
