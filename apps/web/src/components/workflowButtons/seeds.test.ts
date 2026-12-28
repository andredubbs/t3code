import { evaluateClientAcceptance, evaluateClientGuard } from "@t3tools/shared/promptUpgradeGuard";
import { describe, expect, it } from "vite-plus/test";

import { fillComposer, workflowDraft, workflowSeeds } from "./seeds";

const history = [
  { role: "user", text: "Ship the app to TestFlight and prove it installs on my phone." },
  { role: "assistant", text: "Blocked by build capacity: 95.1 GiB free against 108 GiB required." },
];

describe("workflow seeds", () => {
  it("pass the shared client guard with and without typed focus", () => {
    for (const mode of ["finish", "check"] as const) {
      for (const typed of ["", "the TestFlight build"]) {
        const draft = workflowDraft(mode, typed);
        expect(
          evaluateClientGuard({ draft, history, latestUserText: history[0]!.text }),
        ).toBeNull();
      }
    }
  });

  it("accept a thread-specific rewrite from the editor", () => {
    const draft = workflowDraft("finish", "");
    const written =
      "Finish shipping the app to TestFlight and prove it installs on my phone. The last report stopped at a build capacity limit of 108 GiB that was set locally, not by what the build needs. Re-derive the real requirement, fix the limit within the authority I already gave, rebuild, upload, and confirm the build appears in TestFlight and installs. If something truly needs me, finish everything else first, then name exactly what you need.";
    expect(evaluateClientAcceptance(written, draft, history[0]!.text)).toBeNull();
  });

  it("put typed words first as the focus", () => {
    expect(workflowDraft("finish", "  the TestFlight build ")).toBe(
      `the TestFlight build\n\n${workflowSeeds.finish}`,
    );
  });

  it("never grant permission for an outside action", () => {
    expect(workflowSeeds.check).toMatch(/leave that action undone unless I named it explicitly/);
    expect(workflowSeeds.finish).toMatch(/within the authority I have already given/);
  });
});

describe("Recover fill", () => {
  it("fills an empty composer with the request", () => {
    expect(fillComposer("", "Finish the importer.")).toBe("Finish the importer.");
  });
  it("keeps an existing draft first", () => {
    expect(fillComposer("also rename the flag", "Finish the importer.")).toBe(
      "also rename the flag\n\nFinish the importer.",
    );
  });
  it("does not fill the same request twice", () => {
    expect(fillComposer("Finish the importer.", "Finish the importer.")).toBeNull();
  });
});
