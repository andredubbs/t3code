import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Restart instructions from the machine's recovery loop, which answers to a ledger both Macs share.
 * It says which interrupted threads matter most, how many to start together, and which ones the other
 * Mac is still working on. No file, or one that stopped being updated, means T3's own behaviour.
 */
export interface RestartPlan {
  readonly limit: number;
  readonly holdAll: boolean;
  readonly held: ReadonlyArray<string>;
  readonly ranks: Readonly<Record<string, number>>;
  readonly notes: Readonly<Record<string, string>>;
}

const DEFAULT_LIMIT = 4;
/** How long a fresh server waits for this boot's plan before restarting threads without one. */
const FIRST_PLAN_WAIT_MS = 90_000;
/** A loop that died must not strand held threads. */
const ABANDONED_MS = 30 * 60_000;
/** Derived boot times drift as the clock is corrected after a restart. */
const BOOT_TOLERANCE_S = 120;

export function restartPlanPath(): string {
  return (
    process.env.T3CODE_RESTART_PLAN ??
    path.join(os.homedir(), ".local/state/estate-continuity/restart-plan.json")
  );
}

export function parseRestartPlan(
  text: string,
  clock: { readonly nowMs: number; readonly bootS: number; readonly serverUptimeMs: number },
): RestartPlan | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const plan = raw as Record<string, unknown>;
  if (plan.version !== 1 || typeof plan.boot !== "number" || typeof plan.written_at !== "number")
    return undefined;
  const empty = { limit: DEFAULT_LIMIT, holdAll: false, held: [], ranks: {}, notes: {} };
  if (Math.abs(plan.boot - clock.bootS) > BOOT_TOLERANCE_S)
    return clock.serverUptimeMs < FIRST_PLAN_WAIT_MS ? { ...empty, holdAll: true } : undefined;
  if (clock.nowMs - plan.written_at > ABANDONED_MS) return undefined;
  const held: string[] = [];
  const ranks: Record<string, number> = {};
  const notes: Record<string, string> = {};
  if (typeof plan.threads === "object" && plan.threads !== null) {
    for (const [threadId, value] of Object.entries(plan.threads)) {
      if (typeof value !== "object" || value === null) continue;
      const entry = value as Record<string, unknown>;
      if (entry.hold === true) held.push(threadId);
      if (typeof entry.rank === "number" && Number.isFinite(entry.rank)) ranks[threadId] = entry.rank;
      if (typeof entry.note === "string" && entry.note !== "") notes[threadId] = entry.note;
    }
  }
  const limit =
    typeof plan.limit === "number" && Number.isInteger(plan.limit) && plan.limit >= 0
      ? Math.min(plan.limit, 16)
      : DEFAULT_LIMIT;
  return { limit, holdAll: false, held, ranks, notes };
}

/** A few kilobytes, read on each claim so a release or a new order applies at once. */
export function readRestartPlan(): RestartPlan | undefined {
  // Tests on a Mac that runs the recovery loop must not pick up its real plan.
  if (process.env.VITEST && !process.env.T3CODE_RESTART_PLAN) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(restartPlanPath(), "utf8");
  } catch {
    return undefined;
  }
  return parseRestartPlan(text, {
    nowMs: Date.now(),
    bootS: Date.now() / 1_000 - os.uptime(),
    serverUptimeMs: process.uptime() * 1_000,
  });
}
