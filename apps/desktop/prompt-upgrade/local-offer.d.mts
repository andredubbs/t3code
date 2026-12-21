import type { OpportunityReader, RunIdentity } from "./preload-entry.mjs";

export function resolveLocalPreload(
  cache: OpportunityReader,
  identity: RunIdentity,
  isCurrent: () => boolean,
): Promise<{ text: string; reason: string | null; outcome: string; agentWritten?: boolean }>;
