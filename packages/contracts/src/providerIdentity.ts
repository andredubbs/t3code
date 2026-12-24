import { ProviderDriverKind } from "./providerInstance.ts";

/**
 * One provider product. `displayName` names the provider in the UI; `harnessName` is
 * the name its model sees in runtime instructions. Account labels and model names
 * belong to their own identities and must not be derived from these.
 */
export interface ProviderIdentityDefinition {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly harnessName: string;
}

const defineProviderIdentity = (
  driver: string,
  displayName: string,
  harnessName: string = displayName,
): ProviderIdentityDefinition => ({
  driverKind: ProviderDriverKind.make(driver),
  displayName,
  harnessName,
});

export const PROVIDER_IDENTITIES: ReadonlyArray<ProviderIdentityDefinition> = [
  defineProviderIdentity("antigravity", "Antigravity"),
  defineProviderIdentity("codex", "Codex"),
  defineProviderIdentity("claudeAgent", "Claude Code"),
  defineProviderIdentity("cursor", "Grok Build"),
  defineProviderIdentity("grok", "Grok Build (legacy ACP)"),
  defineProviderIdentity("fx", "fx"),
  defineProviderIdentity("kiro", "Kiro"),
  defineProviderIdentity("muse", "Muse Code"),
  defineProviderIdentity("acpRegistry", "ACP Registry"),
  defineProviderIdentity("pi", "Pi"),
  defineProviderIdentity("opencode", "OpenCode"),
];

const PROVIDER_IDENTITY_BY_DRIVER = new Map<string, ProviderIdentityDefinition>(
  PROVIDER_IDENTITIES.map((identity) => [identity.driverKind, identity]),
);

export function providerIdentity(driver: string): ProviderIdentityDefinition | undefined {
  return PROVIDER_IDENTITY_BY_DRIVER.get(driver);
}

export function humanizeProviderSlug(slug: string): string {
  return slug
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/** User-facing provider name, or a readable form of an unknown driver slug. */
export function providerDisplayName(driver: string): string {
  return providerIdentity(driver)?.displayName ?? humanizeProviderSlug(driver);
}

/** Name a provider tells its model it runs through; unknown drivers keep their slug. */
export function providerHarnessName(driver: string): string {
  return providerIdentity(driver)?.harnessName ?? driver;
}

/** Whether a stored or reported label is just the provider's own default name. */
export function isProviderDefaultDisplayName(
  driver: string,
  name: string | null | undefined,
): boolean {
  const identity = providerIdentity(driver);
  return (
    identity !== undefined && name?.trim().toLowerCase() === identity.displayName.toLowerCase()
  );
}

export const PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> =
  Object.fromEntries(
    PROVIDER_IDENTITIES.map((identity) => [identity.driverKind, identity.displayName]),
  ) as Partial<Record<ProviderDriverKind, string>>;

export const PROVIDER_HARNESS_NAMES: Partial<Record<ProviderDriverKind, string>> =
  Object.fromEntries(
    PROVIDER_IDENTITIES.map((identity) => [identity.driverKind, identity.harnessName]),
  ) as Partial<Record<ProviderDriverKind, string>>;
