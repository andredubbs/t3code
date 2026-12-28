export const layouts = ["paired", "separated"] as const;
export type Layout = (typeof layouts)[number];
export const otherLayout = (layout: Layout): Layout =>
  layout === "paired" ? "separated" : "paired";

export const projects = [
  { name: "T3 Code", icon: { kind: "monogram", text: "T3", color: "indigo" } },
  { name: "Recall", icon: { kind: "monogram", text: "R", color: "rose" } },
  { name: "Rappel", icon: { kind: "monogram", text: "RA", color: "blue" } },
  { name: "Strata", icon: { kind: "monogram", text: "S", color: "violet" } },
  { name: "Rootstock", icon: { kind: "emoji", emoji: "🌱" } },
  { name: "Philo", icon: { kind: "emoji", emoji: "🍃" } },
  { name: "House Remote", icon: { kind: "emoji", emoji: "🏠" } },
  { name: "Solis", icon: { kind: "emoji", emoji: "☀️" } },
] as const;

export const machines = [
  { name: "MacBook Air", mark: { kind: "laptop", letter: "A", color: "teal" } },
  { name: "MacBook Pro", mark: { kind: "laptop", letter: "P", color: "indigo" } },
  { name: "VPS", mark: { kind: "server", letter: "V", color: "orange" } },
] as const;

export const pairs = machines.flatMap((machine, machineIndex) =>
  projects.map((project, projectIndex) => ({
    id: machineIndex * projects.length + projectIndex,
    project,
    machine,
  })),
);
export type Pair = (typeof pairs)[number];

export interface Trial {
  layout: Layout;
  target: Pair;
  rows: readonly Pair[];
  practice: boolean;
}

// Seedable so the allocation can be reproduced in tests.
function randomStream(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
}

export const practiceCount = 2;
export const measuredPerLayout = 6;

export function createTrialPlan(seed: number, first: Layout): Trial[] {
  const random = randomStream(seed);
  const firstTargets: Trial[] = [];
  const secondTargets: Trial[] = [];
  const used = new Set<number>();
  const other = otherLayout(first);
  const depths = [0, 8, 16].flatMap((start) =>
    shuffled(
      Array.from({ length: 8 }, (_, offset) => start + offset),
      random,
    ).slice(0, 2),
  );
  const positions = shuffled(depths, random);

  function trial(target: Pair, layout: Layout, position: number, practice = false): Trial {
    used.add(target.id);
    const rows = shuffled(
      pairs.filter((pair) => pair !== target),
      random,
    );
    rows.splice(position, 0, target);
    return { target, layout, rows, practice };
  }

  // Match target machine, project mark type and exact row position. Draw different
  // target projects for the two layouts, and shuffle all distractors independently.
  machines.forEach((machine, machineIndex) => {
    (["monogram", "emoji"] as const).forEach((kind, kindIndex) => {
      const [a, b] = shuffled(
        pairs.filter((pair) => pair.machine === machine && pair.project.icon.kind === kind),
        random,
      );
      const position = positions[machineIndex * 2 + kindIndex]!;
      firstTargets.push(trial(a!, first, position));
      secondTargets.push(trial(b!, other, position));
    });
  });

  const [practiceA, practiceB] = shuffled(
    pairs.filter((pair) => !used.has(pair.id)),
    random,
  );
  const practice = [
    trial(practiceA!, other, Math.floor(random() * pairs.length), true),
    trial(practiceB!, first, Math.floor(random() * pairs.length), true),
  ];
  const a = shuffled(firstTargets, random);
  const b = shuffled(secondTargets, random);
  return [...practice, ...a.slice(0, 3), ...b, ...a.slice(3)];
}

export type Outcome =
  | { layout: Layout; kind: "correct"; elapsedMs: number }
  | { layout: Layout; kind: "error" | "interrupted" };

export function summarize(outcomes: readonly Outcome[]) {
  return layouts.map((layout) => {
    const trials = outcomes.filter((outcome) => outcome.layout === layout);
    const times = trials
      .flatMap((outcome) => (outcome.kind === "correct" ? [outcome.elapsedMs] : []))
      .toSorted((a, b) => a - b);
    const middle = Math.floor(times.length / 2);
    const medianMs =
      times.length === 0 ? null : (times[middle]! + times[Math.ceil(times.length / 2) - 1]!) / 2;
    const errors = trials.filter((outcome) => outcome.kind === "error").length;
    return {
      layout,
      medianMs,
      errors,
      answered: errors + times.length,
      correct: times.length,
      interrupted: trials.length - errors - times.length,
    };
  });
}

export const row = {
  nominalWidth: 240,
  height: 32,
  padding: 8,
  project: 16,
  machine: 20,
  pairGap: 2,
  titleGap: 8,
} as const;

// The two grids spend the same total width on gutters and reserve the same title track.
export function rowGrid(layout: Layout) {
  if (layout === "paired") {
    return {
      gridTemplateAreas: '"project pairGap machine gap title end"',
      gridTemplateColumns: `${row.project}px ${row.pairGap}px ${row.machine}px ${row.titleGap}px minmax(0, 1fr) ${row.titleGap - row.pairGap}px`,
    };
  }
  return {
    gridTemplateAreas: '"project nearGap title farGap machine"',
    gridTemplateColumns: `${row.project}px ${row.titleGap}px minmax(0, 1fr) ${row.titleGap}px ${row.machine}px`,
  };
}

export function rowGeometry(width: number) {
  const markWidth = row.project + row.machine;
  return {
    titleWidth: Math.max(0, width - 2 * row.padding - markWidth - 2 * row.titleGap),
    pairedGap: row.pairGap,
    separatedGap: width - 2 * row.padding - markWidth,
  };
}
