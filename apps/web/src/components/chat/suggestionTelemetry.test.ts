import { describe, expect, it } from "vite-plus/test";
import {
  SuggestionTelemetryTracker,
  classifyFollowup,
  computeEditRatio,
  type SuggestionTelemetryEvent,
} from "./suggestionTelemetry";

describe("suggestionTelemetry", () => {
  it("computes normalized token edit ratios cleanly", () => {
    expect(computeEditRatio("Check the staging logs", "Check the staging logs")).toBe(0);
    expect(
      computeEditRatio(
        "Borrow MAP-Elites and group cycles by VPD and starting moisture across all four zones",
        "Group cycles by VPD and starting moisture across all four zones and flag sparse cells",
      ),
    ).toBeLessThan(0.45);
    expect(
      computeEditRatio(
        "Borrow MAP-Elites and group cycles by VPD and starting moisture",
        "Completely unrelated question about airline baggage fees in Tokyo",
      ),
    ).toBeGreaterThan(0.85);
  });

  it("classifies steering/correction turns vs clean forward follow-ups", () => {
    expect(classifyFollowup("No, that broke the filter and missed the original constraint.")).toBe(
      "suggestion_followup_corrected",
    );
    expect(classifyFollowup("Why did you drop the rollback check? Fix it.")).toBe(
      "suggestion_followup_corrected",
    );
    expect(classifyFollowup("Nice, now extend the same archive to the south greenhouse too.")).toBe(
      "suggestion_followup_clean",
    );
  });

  it("records paired online interleaving and follow-up outcomes across attributed and baseline turns", () => {
    const tracker = new SuggestionTelemetryTracker(false);
    const events: SuggestionTelemetryEvent[] = [];
    const emit = (e: SuggestionTelemetryEvent) => events.push(e);

    // Thread A: attributed lens paired alongside unattributed option
    const attrText =
      "Settle the filtered search decision by comparing pgvector iterative scans against Qdrant payload indexing on a representative private sample.";
    const baseText = "Check whether memory budget fits on the current host.";
    tracker.noteOffered(
      "env:thread-a",
      "run-1",
      { text: attrText, lensId: "research:research-that-changes-decisions" },
      [
        { text: attrText, lensId: "research:research-that-changes-decisions" },
        { text: baseText, lensId: null },
      ],
    );
    tracker.noteAccepted(
      "env:thread-a",
      "run-1",
      attrText,
      "research:research-that-changes-decisions",
      "tab",
    );
    tracker.noteSubmitted("env:thread-a", attrText, true, emit);

    expect(events).toEqual([
      {
        outcome: "suggestion_accepted",
        lensId: "research:research-that-changes-decisions",
        editRatio: 0,
        heavilyEdited: false,
        paired: true,
        deJargoned: true,
        draftChars: attrText.length,
      },
      {
        outcome: "suggestion_ignored",
        paired: true,
      },
    ]);

    // Clean follow-up on Thread A
    events.length = 0;
    tracker.noteSubmitted(
      "env:thread-a",
      "Great, now add the exact same comparison harness to the nightly benchmark job.",
      false,
      emit,
    );
    expect(events[0]?.outcome).toBe("suggestion_followup_clean");
    expect(events[0]?.lensId).toBe("research:research-that-changes-decisions");

    // Thread B: unattributed suggestion accepted, followed by a correction turn
    events.length = 0;
    tracker.noteOffered(
      "env:thread-b",
      "run-2",
      { text: baseText, lensId: null },
      [
        { text: baseText, lensId: null },
        { text: attrText, lensId: "outside:mouret-map-elites" },
      ],
    );
    tracker.noteAccepted("env:thread-b", "run-2", baseText, null, "tab");
    tracker.noteSubmitted("env:thread-b", baseText, true, emit);
    expect(events[0]?.outcome).toBe("suggestion_accepted");
    expect(events[0]?.lensId).toBeUndefined();
    expect(events[1]).toEqual({
      outcome: "suggestion_ignored",
      lensId: "outside:mouret-map-elites",
      paired: true,
    });

    events.length = 0;
    tracker.noteSubmitted(
      "env:thread-b",
      "No, that still broke the memory limit and missed the cache budget. Fix it.",
      false,
      emit,
    );
    expect(events[0]?.outcome).toBe("suggestion_followup_corrected");
    expect(events[0]?.lensId).toBeUndefined();
  });

  it("treats heavily overwritten accepted draft (>0.85 edit ratio) as ignored", () => {
    const tracker = new SuggestionTelemetryTracker(false);
    const events: SuggestionTelemetryEvent[] = [];
    tracker.noteOffered(
      "env:thread-c",
      "run-3",
      { text: "Borrow MAP-Elites across greenhouse zones", lensId: "outside:mouret-map-elites" },
      [{ text: "Borrow MAP-Elites across greenhouse zones", lensId: "outside:mouret-map-elites" }],
    );
    tracker.noteAccepted(
      "env:thread-c",
      "run-3",
      "Borrow MAP-Elites across greenhouse zones",
      "outside:mouret-map-elites",
      "tab",
    );
    tracker.noteSubmitted(
      "env:thread-c",
      "Actually forget the greenhouse, check my tax return PDF instead",
      true,
      (e) => events.push(e),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe("suggestion_ignored");
    expect(events[0]?.lensId).toBe("outside:mouret-map-elites");
    expect(events[0]?.heavilyEdited).toBe(true);
  });
});
