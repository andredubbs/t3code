import { describe, expect, test } from "vite-plus/test";
import {
  createTrialPlan,
  layouts,
  machines,
  otherLayout,
  row,
  rowGeometry,
  rowGrid,
  summarize,
  type Layout,
} from "./recognitionModel";

describe("trial allocation", () => {
  test("fixed seeds reproduce balanced order, unique targets and matched search depths", () => {
    for (const first of layouts) {
      for (let seed = 0; seed < 32; seed++) {
        const plan = createTrialPlan(seed, first);
        const [warmupA, warmupB, ...measured] = plan;
        expect([warmupA!.practice, warmupB!.practice]).toEqual([true, true]);
        expect([warmupA!.layout, warmupB!.layout]).toEqual([otherLayout(first), first]);
        expect(measured.map((trial) => trial.layout)).toEqual([
          first,
          first,
          first,
          ...Array<Layout>(6).fill(otherLayout(first)),
          first,
          first,
          first,
        ]);
        expect(measured.every((trial) => !trial.practice)).toBe(true);
        expect(new Set(plan.map((trial) => trial.target.id)).size).toBe(14);
        for (const trial of plan) {
          expect(new Set(trial.rows.map((pair) => pair.id)).size).toBe(24);
          expect(trial.rows.filter((pair) => pair === trial.target)).toHaveLength(1);
          expect(trial.rows.filter((pair) => pair.machine === trial.target.machine)).toHaveLength(
            8,
          );
          expect(trial.rows.filter((pair) => pair.project === trial.target.project)).toHaveLength(
            3,
          );
        }
        for (const machine of machines) {
          for (const kind of ["monogram", "emoji"]) {
            const matched = measured.filter(
              (trial) =>
                trial.target.machine === machine && trial.target.project.icon.kind === kind,
            );
            expect(matched).toHaveLength(2);
            const [a, b] = matched;
            expect(a!.layout).not.toBe(b!.layout);
            expect(a!.rows.indexOf(a!.target)).toBe(b!.rows.indexOf(b!.target));
          }
        }
        for (const layout of layouts) {
          const depths = measured
            .filter((trial) => trial.layout === layout)
            .map((trial) => Math.floor(trial.rows.indexOf(trial.target) / 8));
          expect(depths.toSorted()).toEqual([0, 0, 1, 1, 2, 2]);
        }
      }
    }
    expect(createTrialPlan(13, "paired")).toEqual(createTrialPlan(13, "paired"));
    expect(createTrialPlan(14, "paired")).not.toEqual(createTrialPlan(13, "paired"));
  });
});

test("correct-only median and first-choice counts handle errors and interrupted rounds", () => {
  expect(
    summarize([
      { layout: "paired", kind: "correct", elapsedMs: 5200 },
      { layout: "paired", kind: "error" },
      { layout: "paired", kind: "correct", elapsedMs: 1800 },
      { layout: "paired", kind: "interrupted" },
      { layout: "separated", kind: "error" },
      { layout: "separated", kind: "interrupted" },
    ]),
  ).toEqual([
    { layout: "paired", medianMs: 3500, errors: 1, answered: 3, correct: 2, interrupted: 1 },
    { layout: "separated", medianMs: null, errors: 1, answered: 1, correct: 0, interrupted: 1 },
  ]);
});

test("rendered grid tracks reserve equal title width at representative widths", () => {
  for (const [width, titleWidth, separatedGap] of [
    [176, 108, 124],
    [240, 172, 188],
  ]) {
    for (const layout of layouts) {
      const grid = rowGrid(layout);
      const areas = grid.gridTemplateAreas.replaceAll('"', "").split(" ");
      const trackWidths = grid.gridTemplateColumns.match(/\d+px|minmax\(0, 1fr\)/g)!;
      const reserved = trackWidths.reduce((total, track) => total + (parseInt(track, 10) || 0), 0);
      const resolved = trackWidths.map((track) =>
        track === "minmax(0, 1fr)" ? width! - 2 * row.padding - reserved : parseInt(track, 10),
      );
      const project = areas.indexOf("project");
      const machine = areas.indexOf("machine");
      const gap = resolved.slice(project + 1, machine).reduce((sum, pixels) => sum + pixels, 0);
      expect(resolved[areas.indexOf("title")]).toBe(titleWidth!);
      expect(gap).toBe(layout === "paired" ? 2 : separatedGap!);
    }
    expect(rowGeometry(width!)).toEqual({ titleWidth, pairedGap: 2, separatedGap });
  }
});
