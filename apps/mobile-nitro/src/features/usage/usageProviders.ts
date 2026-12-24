import { providerDisplayName } from "@t3tools/contracts/providerIdentity";
import type { UsageProviderKind } from "@t3tools/contracts/usage";

export const PROVIDER_ORDER: readonly UsageProviderKind[] = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
];

export function usageProviderKind(driver: string): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return PROVIDER_ORDER.find((kind) => kind === driver) ?? null;
}

export const PROVIDER_LABEL: Record<UsageProviderKind, string> = {
  claude: providerDisplayName("claudeAgent"),
  codex: providerDisplayName("codex"),
  grok: providerDisplayName("grok"),
  cursor: providerDisplayName("cursor"),
  opencode: providerDisplayName("opencode"),
  antigravity: providerDisplayName("antigravity"),
  pi: providerDisplayName("pi"),
  muse: providerDisplayName("muse"),
};
