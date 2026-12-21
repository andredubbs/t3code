import type { OpportunityReader, RunIdentity } from "./preload-entry.mjs";

export function resolveLocalPreload(
  preload: Pick<typeof import("./preload-entry.mjs"), "activeResearch" | "prepareLocalBrief">,
  cache: OpportunityReader,
  identity: RunIdentity,
  isCurrent: () => boolean,
): Promise<{ text: string; reason: string | null; outcome: string; report: boolean }>;
