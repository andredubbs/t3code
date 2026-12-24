import { T, Var, useGT } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MachineMarkIcon } from "~/components/ThreadEnvironmentIcon";
import { ThreadIdentity } from "~/components/sidebar/ThreadIdentity";
import {
  createTrialPlan,
  measuredPerLayout,
  otherLayout,
  practiceCount,
  row,
  rowGrid,
  summarize,
  type Layout,
  type Outcome,
  type Pair,
  type Trial,
} from "./recognitionModel";

const title = "Review next steps";
const exerciseEnvironment = "layout-exercise" as EnvironmentId;
const buttonClass =
  "min-h-8 rounded-md border border-border px-3 py-1 text-sm text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

const projectMark = (pair: Pair) => (
  <ThreadIdentity
    environmentId={exerciseEnvironment}
    project={{
      title: pair.project.name,
      projectIcon: pair.project.icon,
      environmentId: exerciseEnvironment,
      workspaceRoot: "/layout-exercise",
      faviconPath: null,
    }}
    fallbackProjects={[]}
    machine={null}
    label={null}
  />
);

type Session = {
  plan: readonly Trial[];
  outcomes: Outcome[];
  index: number;
  phase: "ready" | "search" | "feedback" | "complete";
  last?: Outcome;
};

/** Optional settings disclosure. Results and trial state exist only while it is open. */
export function CompareThreadLayouts({ firstLayout }: { firstLayout?: Layout | undefined } = {}) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="min-h-8 cursor-pointer rounded-sm py-1 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
        <T> Compare layouts</T>
      </summary>
      {open && <LayoutExercise firstLayout={firstLayout} />}
    </details>
  );
}

function LayoutExercise({ firstLayout }: { firstLayout: Layout | undefined }) {
  const gt = useGT();
  const [session, setSession] = useState<Session | null>(null);
  const [lastOrder, setLastOrder] = useState<Layout | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();

  function start() {
    const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    const first = lastOrder
      ? otherLayout(lastOrder)
      : (firstLayout ?? (seed % 2 ? "paired" : "separated"));
    setLastOrder(first);
    setSession({ plan: createTrialPlan(seed, first), outcomes: [], index: 0, phase: "ready" });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the round heading after replacing the trial controls
  useLayoutEffect(() => {
    if (session) heading.current?.focus();
  }, [session]);

  const finish = (outcome: Outcome) => {
    setSession((active) => {
      if (active?.phase !== "search") return active;
      const practice = active.plan[active.index]!.practice;
      return {
        ...active,
        phase: "feedback",
        last: outcome,
        outcomes: practice ? active.outcomes : [...active.outcomes, outcome],
      };
    });
  };

  if (!session) {
    return (
      <div className="space-y-2 pb-2 text-sm">
        <p>
          <T>
            {" "}
            Find the matching project and machine among identical thread titles. There are two
            practice rounds and twelve timed rounds. Results stay in this panel until you close it.
          </T>
        </p>
        <p className="text-muted-foreground">
          <T>
            {" "}
            Use the same input method throughout. With a screen reader, both layouts announce the
            same names.
          </T>
        </p>
        <button type="button" className={buttonClass} onClick={start}>
          <T> Begin exercise</T>
        </button>
      </div>
    );
  }

  if (session.phase === "complete") {
    return (
      <div className="space-y-2 pb-2 text-sm">
        <h3 tabIndex={-1} ref={heading} className="font-medium">
          <T> Your results</T>
        </h3>
        <table className="border-separate border-spacing-x-2 text-start tabular-nums">
          <caption className="sr-only">
            <T>Layout comparison results</T>
          </caption>
          <thead>
            <tr>
              <th scope="col" className="text-start">
                <T> Layout</T>
              </th>
              <th scope="col" className="text-start">
                <T> Median correct time</T>
              </th>
              <th scope="col" className="text-start">
                <T> First-choice errors</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {summarize(session.outcomes).map((result) => (
              <tr key={result.layout}>
                <th scope="row" className="text-start font-normal">
                  {result.layout === "paired" ? gt`Paired` : gt`Separated`}
                </th>
                <td>
                  {result.medianMs === null
                    ? gt`No correct choices`
                    : `${(result.medianMs / 1000).toFixed(2)} s (${result.correct})`}
                </td>
                <td>
                  {result.answered
                    ? gt`${{ errors: result.errors }} of ${{ total: result.answered }}`
                    : gt`No choices`}
                  {result.interrupted > 0 ? gt` (${{ count: result.interrupted }} skipped)` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-muted-foreground">
          <T>
            {" "}
            The median uses correct choices. This is one session with <Var>
              {measuredPerLayout}
            </Var>{" "}
            timed rounds per layout.
          </T>
        </p>
        <button type="button" className={buttonClass} onClick={start}>
          <T> Repeat exercise</T>
        </button>
      </div>
    );
  }

  const trial = session.plan[session.index]!;
  const round = trial.practice
    ? gt`Practice ${{ step: session.index + 1 }} of ${{ total: practiceCount }}`
    : gt`Round ${{ step: session.index + 1 - practiceCount }} of ${{ total: session.plan.length - practiceCount }}`;
  const feedback =
    session.last?.kind === "correct"
      ? gt`Correct`
      : session.last?.kind === "error"
        ? gt`Incorrect`
        : gt`Round interrupted and skipped`;

  return (
    <div className="space-y-2 pb-2 text-sm">
      <h3 id={id} ref={heading} tabIndex={-1} className="font-medium">
        {session.phase === "feedback"
          ? `${round}. ${feedback}`
          : gt`${{ round }}. Find ${{ project: trial.target.project.name }} on ${{ machine: trial.target.machine.name }}.`}
      </h3>
      <div aria-hidden="true" className="flex h-6 items-center gap-0.5">
        {projectMark(trial.target)}
        <MachineMarkIcon mark={trial.target.machine.mark} />
      </div>
      {session.phase === "search" ? (
        <SearchList trial={trial} headingId={id} onFinish={finish} />
      ) : session.phase === "ready" ? (
        <>
          <p className="text-muted-foreground">
            <T>
              {" "}
              When the rows appear, choose one. Tab or use the arrow keys to move through the rows.
            </T>
          </p>
          <button
            type="button"
            className={buttonClass}
            onClick={() => setSession({ ...session, phase: "search" })}
          >
            <T> Show rows</T>
          </button>
        </>
      ) : (
        <button
          type="button"
          className={buttonClass}
          onClick={() => {
            const complete = session.index + 1 === session.plan.length;
            setSession({
              plan: session.plan,
              outcomes: session.outcomes,
              index: complete ? session.index : session.index + 1,
              phase: complete ? "complete" : "ready",
            });
          }}
        >
          {session.index + 1 === session.plan.length ? gt`See results` : gt`Next round`}
        </button>
      )}
    </div>
  );
}

function SearchList({
  trial,
  headingId,
  onFinish,
}: {
  trial: Trial;
  headingId: string;
  onFinish: (outcome: Outcome) => void;
}) {
  const gt = useGT();
  const list = useRef<HTMLOListElement>(null);
  const started = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure the rendered list and stop the timer if focus or visibility changes
  useLayoutEffect(() => {
    // Stamp the committed rows just before paint, after the untimed target preview.
    started.current = performance.now();
    function interrupt() {
      if (started.current === null) return;
      started.current = null;
      onFinish({ layout: trial.layout, kind: "interrupted" });
    }
    function onVisibilityChange() {
      if (document.hidden) interrupt();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", interrupt);
    onVisibilityChange();
    return () => {
      started.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", interrupt);
    };
  }, [trial, onFinish]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "ArrowDown":
        next = Math.min(trial.rows.length - 1, index + 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = trial.rows.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    list.current?.querySelectorAll("button")[next]?.focus();
  }

  function choose(pair: Pair) {
    if (started.current === null) return;
    const elapsedMs = performance.now() - started.current;
    started.current = null;
    onFinish(
      pair === trial.target
        ? { layout: trial.layout, kind: "correct", elapsedMs }
        : { layout: trial.layout, kind: "error" },
    );
  }

  const grid = rowGrid(trial.layout);
  return (
    <ol
      role="list"
      aria-labelledby={headingId}
      ref={list}
      className="m-0 max-h-80 max-w-full list-none overflow-y-auto p-0 [scrollbar-gutter:stable]"
      style={{ width: row.nominalWidth + 20 }}
    >
      {trial.rows.map((pair, index) => (
        <li key={pair.id} style={{ maxWidth: row.nominalWidth }}>
          <button
            type="button"
            data-layout={trial.layout}
            aria-label={gt`${{ title }}, ${{ project: pair.project.name }} on ${{ machine: pair.machine.name }}`}
            className="grid w-full items-center overflow-hidden rounded-sm text-start text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            style={{ ...grid, height: row.height, paddingInline: row.padding }}
            onClick={() => choose(pair)}
            onKeyDown={(event) => navigate(event, index)}
          >
            <span aria-hidden="true" className="flex" style={{ gridArea: "project" }}>
              {projectMark(pair)}
            </span>
            <span aria-hidden="true" className="truncate" style={{ gridArea: "title" }}>
              {title}
            </span>
            <span aria-hidden="true" className="flex" style={{ gridArea: "machine" }}>
              <MachineMarkIcon mark={pair.machine.mark} />
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
