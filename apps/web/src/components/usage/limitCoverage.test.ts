import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";
import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import { accountLabel, withoutMachineNames } from "./limitAccounts";
import { limitCoverage } from "./limitCoverage";

const environment = EnvironmentId.make("primary");
const driver = ProviderDriverKind.make("antigravity");
const checkedAt = "2026-12-10T00:00:00.000Z";
function account(name: string, remaining?: number): ServerProvider {
  return {
    driver,
    checkedAt,
    displayName: name,
    instanceId: ProviderInstanceId.make(name),
    models: [],
    slashCommands: [],
    skills: [],
    enabled: true,
    installed: true,
    version: null,
    auth: { status: "authenticated" },
    status: "ready",
    usageLimits:
      remaining === undefined
        ? {
            checkedAt,
            windows: [],
            unavailable: { reason: "unsupported", message: "Verify with Google" },
          }
        : {
            checkedAt,
            windows: [
              { id: "gemini-5h", kind: "session", label: "5 hours", usedPercent: 100 - remaining },
            ],
          },
  };
}
function state(...providers: ServerProvider[]) {
  const presentations = new Map([
    [environment, { entry: { target: { label: "Home" } }, serverConfig: { providers } }],
  ]);
  const coverage = limitCoverage(presentations, Date.parse(checkedAt));
  return { ...coverage, notices: collectLimitNotices(presentations, undefined, coverage.inline) };
}
it("keeps the missing account beside the subset mean, then clears it on recovery", () => {
  const a = account("one", 64);
  const b = account("two", 100);
  const failed = state(a, b, account("three"), { ...account("off"), enabled: false });
  expect(failed.missing.get(driver)?.map((row) => row.provider.displayName)).toEqual(["three"]);
  expect(failed.pools[0]?.windows[0]?.remainingPercent).toBe(82);
  expect(failed.notices).toEqual([]);
  const recovered = state(a, b, account("three", 10));
  expect(recovered.missing.size).toBe(0);
  expect(recovered.pools[0]?.windows[0]?.remainingPercent).toBe(58);
});
it("keeps the group without fabricating quota when no account returns data", () => {
  const failed = state(account("one"), {
    ...account("two"),
    usageLimits: undefined,
    installed: false,
  });
  expect(failed.pools).toEqual([{ driver, accounts: [], windows: [] }]);
  expect(failed.missing.get(driver)).toHaveLength(2);
});
it("lists a signed-out Codex account that sends no limits, once per sign-in", () => {
  const codex = ProviderDriverKind.make("codex");
  const signedOut = (name: string, homePath: string): ServerProvider => ({
    ...account(name),
    driver: codex,
    auth: { status: "unauthenticated" },
    usageLimits: undefined,
    runtimePaths: { homePath, shadowHomePath: null },
  });
  const working = { ...account("cornell", 6), driver: codex };
  const coverage = state(
    working,
    signedOut("gmail", "/codex"),
    signedOut("test-harness", "/codex"),
  );
  expect(coverage.missing.get(codex)?.map((row) => row.provider.displayName)).toEqual(["gmail"]);
  expect(coverage.pools[0]?.windows[0]?.remainingPercent).toBe(6);
  expect(state(working, { ...account("gmail", 40), driver: codex }).missing.size).toBe(0);
});

it("reads each account once across machines, and calls it signed out only when no machine has it", () => {
  const codex = ProviderDriverKind.make("codex");
  const opencode = ProviderDriverKind.make("opencode");
  const signedOut: ServerProvider = {
    ...account("codex-gmail"),
    displayName: "Codex Gmail",
    driver: codex,
    auth: { status: "unauthenticated" },
    usageLimits: undefined,
  };
  const across = (machines: Record<string, ServerProvider[]>) => {
    const presentations = new Map(
      Object.entries(machines).map(([label, providers]) => [
        EnvironmentId.make(label),
        { entry: { target: { label } }, serverConfig: { providers } },
      ]),
    );
    const { pools, missing, inline } = limitCoverage(presentations, Date.parse(checkedAt));
    return {
      accounts: pools.map((pool) => [pool.driver, pool.accounts.length]),
      missing: [...missing.values()].flat().map((row) => row.provider.displayName),
      notices: withoutMachineNames(
        collectLimitNotices(presentations, undefined, inline),
        presentations,
      ),
    };
  };
  const gmail = { ...account("codex-gmail", 40), displayName: "Codex Gmail", driver: codex };
  const free = { ...account("OpenCode", 61), driver: opencode };
  expect(across({ Pro: [gmail, free], Air: [signedOut, free] })).toEqual({
    accounts: [
      [codex, 1],
      [opencode, 1],
    ],
    missing: [],
    notices: [],
  });
  expect(across({ Pro: [signedOut], Air: [signedOut] })).toEqual({
    accounts: [[codex, 0]],
    missing: ["Codex Gmail"],
    notices: [],
  });
  expect(accountLabel(codex, "Codex Gmail")).toBe("Gmail");
  expect(accountLabel(opencode, "OpenCode")).toBe("OpenCode");
});
