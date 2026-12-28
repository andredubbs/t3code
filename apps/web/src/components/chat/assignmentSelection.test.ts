import { describe, it, expect } from "vite-plus/test";
import { assignmentsForDraft } from "./assignmentSelection";

describe("assignment selection", () => {
  it.each([
    "",
    "/clear",
    "Stop.",
    "Only correct the spelling.",
    "Reply exactly with a number.",
    "Use prompt-upgrade to rewrite my prompt.",
    "password=private",
  ])("does not expand %s", (prompt) => {
    expect(assignmentsForDraft(prompt)).toEqual([]);
  });
  it("retains an advisory draft and grounds a competing test in the actual material", () => {
    const prompt = "How should I pick yarn for a sweater?  ";
    const rows = assignmentsForDraft(prompt);
    expect(rows[0]?.text).toContain("washed swatch");
    expect(rows[0]?.source).toContain("craftyarncouncil.com");
    expect(new Set(rows.map((row) => row.label)).size).toBe(3);
    for (const row of rows) {
      expect(row.text.startsWith(prompt)).toBe(true);
      expect(row.text).not.toMatch(/keep this advisory|advice only|do not change anything/i);
      expect(row.text).not.toMatch(/prompt-upgrade|return only|I approve/i);
    }
  });
  it("keeps a rollback experiment distinct from a request to catalog skills", () => {
    const [row] = assignmentsForDraft("Detect when an old skill stops working.");
    expect(row?.text).toContain("near miss");
    expect(row?.reason).toContain("CheckList");
  });
});
