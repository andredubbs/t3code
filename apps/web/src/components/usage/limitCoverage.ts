import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isProviderAvailable } from "@t3tools/contracts/server";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitPools,
  type LimitPresentations,
  type LimitPool,
} from "@t3tools/shared/usageLimits";

import { limitAccounts, nameKey } from "./limitAccounts";

export interface MissingReading {
  readonly provider: ServerProvider;
  readonly environmentId: EnvironmentId;
}

// A pool contains measurements only. Keep the roster separate so a failed read
// can never count as empty quota, unlimited quota, or a reported reset.
// Limits are the account's, so one machine's reading or sign-in covers them all.
export function limitCoverage(presentations: LimitPresentations, now: number) {
  const accounts = limitAccounts(presentations);
  const pools = [...collectLimitPools(accounts, now)];
  const read = new Set(accounts.map((account) => nameKey(account.driver, account.displayName)));
  const missing = new Map<LimitPool["driver"], MissingReading[]>();
  const inline = new Set<ServerProvider>();
  const signedOutHomes = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      const { driver, enabled, installed, usageLimits: limits } = provider;
      if (!enabled || limits?.externalUsage) continue;
      // Most drivers don't offer subscription limits. Antigravity can lose
      // the entire snapshot during a failed health check or sign-in, and a
      // signed-out Codex or Claude account sends none at all.
      const signedOut =
        provider.auth.status === "unauthenticated" &&
        (driver === "codex" || driver === "claudeAgent");
      if (!limits && driver !== "antigravity" && !signedOut) continue;
      // Two launchers on one config folder share its sign-in: list it once.
      const home = provider.runtimePaths?.shadowHomePath ?? provider.runtimePaths?.homePath;
      if (signedOut && home) {
        const login = JSON.stringify([environmentId, driver, home]);
        if (signedOutHomes.has(login)) continue;
        signedOutHomes.add(login);
      }
      if (limits?.unavailable?.reason === "unsupported" && !limits.unavailable.message) continue;
      if (
        installed &&
        isProviderAvailable(provider) &&
        limits?.windows.length &&
        !limits.unavailable
      )
        continue;
      inline.add(provider);
      const key = nameKey(driver, provider.displayName);
      if (read.has(key)) continue;
      const rows = missing.get(driver) ?? [];
      const listed = rows.findIndex(
        (row) =>
          row.environmentId !== environmentId && nameKey(driver, row.provider.displayName) === key,
      );
      if (listed < 0) rows.push({ provider, environmentId });
      else if (rows[listed]!.provider.auth.status === "unauthenticated" && !signedOut) {
        rows[listed] = { provider, environmentId };
      }
      missing.set(driver, rows);
    }
  }
  for (const driver of missing.keys()) {
    if (!pools.some((pool) => pool.driver === driver)) {
      pools.push({ driver, accounts: [], windows: [] });
    }
  }
  return { pools, missing, inline };
}
