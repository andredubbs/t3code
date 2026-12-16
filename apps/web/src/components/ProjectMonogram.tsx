import type { ProjectIconColor } from "@t3tools/contracts/project";
import type { CSSProperties } from "react";
import { projectIconColorClassName } from "../projectIconColors";
import { cn } from "~/lib/utils";

const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function ProjectMonogram({
  text,
  color,
  className,
}: {
  readonly text: string;
  readonly color: ProjectIconColor;
  readonly className?: string | undefined;
}) {
  // Wrap the tile to avoid menu/button SVG margin trimming.
  return (
    <span
      aria-hidden="true"
      data-slot="project-monogram"
      className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox="0 0 16 16"
        className={cn(
          "size-full overflow-hidden rounded-[25%] bg-(--project-monogram-field) font-mono select-none dark:bg-current",
          projectIconColorClassName(color),
        )}
        style={
          {
            "--project-monogram-field": "color-mix(in srgb, currentColor 75%, black)",
          } as CSSProperties
        }
      >
        <text
          x="8"
          y="8"
          textAnchor="middle"
          dominantBaseline="central"
          className="fill-white dark:fill-black"
          fontSize="10.25"
          fontWeight="700"
          textLength={Array.from(monogramSegmenter.segment(text)).length === 1 ? 8 : 12.5}
          lengthAdjust="spacingAndGlyphs"
          textRendering="geometricPrecision"
        >
          {text}
        </text>
      </svg>
    </span>
  );
}
