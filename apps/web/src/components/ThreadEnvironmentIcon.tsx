import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { projectIconColorClassName } from "../projectIconColors";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";

// Use the model even when a machine name starts with its owner's name. The
// letter remains visible when the label is clipped, or in icon-only layouts.
export function ThreadEnvironmentIcon({
  kind,
  label,
}: {
  readonly kind: EnvironmentMachineKind;
  readonly label: string;
}) {
  const model =
    kind === "laptop" &&
    (/^(air|pro)$/i.exec(label.trim()) ?? /\bmacbook[\s-]*(air|pro)\b/i.exec(label))?.[1];
  if (!model) {
    return (
      <EnvironmentMachineIcon
        aria-hidden
        kind={kind}
        className="size-4 shrink-0 text-foreground/80"
      />
    );
  }

  const air = model.toLowerCase() === "air";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 16"
      className={`h-4 w-5 shrink-0 fill-current ${projectIconColorClassName(air ? "teal" : "indigo")}`}
    >
      <path
        className="brightness-75 dark:brightness-110"
        d="M2 12V3a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9zM0 13h20a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2Z"
      />
      <path
        className="fill-white dark:fill-black"
        fillRule="evenodd"
        d={
          air
            ? "M6 10.5 8.8 3h2.4l2.8 7.5h-2l-.5-1.6h-3L8 10.5ZM9 7.3h2L10 4.4Z"
            : "M7.2 10.5V3h3.4a2.7 2.7 0 1 1 0 5.4H9.2v2.1ZM9.2 4.6v2.2h1.3a1.1 1.1 0 0 0 0-2.2Z"
        }
      />
    </svg>
  );
}
