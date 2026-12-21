import { expect, it } from "vite-plus/test";

import { rankPromptSuggestions } from "./usePromptSuggestion";

const plain =
  "Print the labels in bench order and leave the sheet open so I can start planting tomorrow.";
const base = {
  active: true,
  authored: null,
  agentWritten: false,
  desktopEntry: undefined,
  localFallback: null,
  localOptions: [],
  qualityCtx: {
    goal: "Plan the winter ferry timetable for the northern islands.",
    reply: "The ferry timetable now covers both northern islands through February.",
    turnKind: "post_success" as const,
  },
};

it("shows the working agent's own offer as written on desktop and remote threads", () => {
  const generated = { text: plain, options: [] };
  expect(rankPromptSuggestions({ ...base, desktopEntry: generated }).suggestion).toBeNull();
  expect(
    rankPromptSuggestions({ ...base, desktopEntry: { ...generated, agentWritten: true } }).suggestion,
  ).toBe(plain);
  expect(rankPromptSuggestions({ ...base, authored: plain }).suggestion).toBeNull();
  expect(rankPromptSuggestions({ ...base, authored: plain, agentWritten: true }).suggestion).toBe(plain);
  expect(
    rankPromptSuggestions({ ...base, active: false, authored: plain, agentWritten: true }).suggestion,
  ).toBeNull();
});
