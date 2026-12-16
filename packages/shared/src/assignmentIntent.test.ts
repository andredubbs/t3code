import { describe, expect, it } from "vite-plus/test";

import { assignmentIntent } from "./assignmentIntent.ts";

describe("assignmentIntent", () => {
  it.each([
    "How would you replace the dashboard?",
    "Should we build the prototype first",
    "Give me three options for the refresh flow. Ideas only.",
    "Write a migration plan for the catalog.",
    "Review the proposed change and recommend fixes. No edits.",
    "Do a code review of the reader.",
    "Run through the options and tell me which is simplest.",
    "Draft a migration plan, then implement it after I approve the approach.",
    "Explain how to build the demo and deploy it on a laptop.",
    "Suggest ways to rebuild the index and deliver faster results.",
    "Which is clearer, 'Build the index' or 'Fix the reader'?",
    "Review this wording: 'Don't wait. Implement the demo.'",
  ])("recognizes advisory requests in %j", (request) => {
    expect(assignmentIntent(request)).toBe("advisory");
  });

  it.each([
    "How would this work offline? Plan the migration, build the prototype, and deliver it. Use only local tools. Do not spend money.",
    "Plan how to migrate the catalog, then implement the migration and verify it.",
    "Review the patch and fix the failing tests.",
    "Write a test plan and implement the missing cases.",
    "Only fix the parser. Do not deploy the app.",
    "Do not spend money, just build a local preview.",
    "Do not deploy the app, but build a local preview.",
    "Implement the new parser without changing existing files.",
    "Could you please fix the reset button?",
    "Build and deliver the preview.",
    "1. Compare the layouts.\n2. Build the better one.",
    "Replace 'Delete the index' in the help text with 'Reset search'.",
    'Fix the label. The current example reads "Ideas only. No implementation."',
  ])("preserves delivery intent in %j", (request) => {
    expect(assignmentIntent(request)).toBe("execute");
  });

  it.each([
    "",
    "The dashboard is too cluttered.",
    "We might build a prototype, then ship the dashboard.",
    "Build would take a week.",
    "Review is complete.",
    "Do not spend money.",
    "Don't build the demo and deploy it.",
    "Review only. Implement the suggested changes.",
    "Implement the migration once I approve the plan.",
    "Fix the reader. No changes.",
    '"Fix the sidebar. Build a preview."',
    "‘Don’t touch the parser. Fix the reader.’",
    "`Deploy the demo`",
    "> Build the preview.\n> Ship the preview.",
    "Example:\n```text\nBuild the preview.\nShip the preview.\n```",
  ])("leaves requests without clear authority neutral in %j", (request) => {
    expect(assignmentIntent(request)).toBe("neutral");
  });
});
