import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { MachineMark } from "../machineMarks";
import { projectIconColorClassName } from "../projectIconColors";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { useMachineMark } from "./MachineMarkProvider";

export function MachineMarkIcon({ mark }: { readonly mark: MachineMark }) {
  const color = projectIconColorClassName(mark.color);
  if (mark.kind !== "laptop") {
    return (
      <span aria-hidden="true" className={`relative inline-flex h-4 w-5 shrink-0 ${color}`}>
        <EnvironmentMachineIcon
          kind={mark.kind}
          className="size-3.5 brightness-75 dark:brightness-110"
        />
        <span className="absolute -end-px bottom-0 flex size-2.5 items-center justify-center rounded-xs bg-current brightness-90 dark:brightness-110">
          <span className="text-3xs leading-none font-bold text-white dark:text-black">
            {mark.letter}
          </span>
        </span>
      </span>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 16"
      className={`h-4 w-5 shrink-0 fill-current ${color}`}
    >
      <path
        className="brightness-75 dark:brightness-110"
        d="M2 12V3a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9zM0 13h20a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2Z"
      />
      <text
        x="10"
        y="10.25"
        textAnchor="middle"
        fontSize="10.5"
        fontWeight="800"
        className="fill-white dark:fill-black"
      >
        {mark.letter}
      </text>
    </svg>
  );
}

export function ThreadEnvironmentIcon({
  environmentId,
  kind,
}: {
  readonly environmentId: EnvironmentId;
  readonly kind: EnvironmentMachineKind;
}) {
  const mark = useMachineMark(environmentId);
  return mark ? (
    <MachineMarkIcon mark={mark} />
  ) : (
    <EnvironmentMachineIcon
      aria-hidden
      kind={kind}
      className="size-4 shrink-0 text-foreground/80"
    />
  );
}
