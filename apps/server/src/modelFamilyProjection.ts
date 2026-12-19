/**
 * Installs the estate's model-family table (agent-env-audit `config/model-families.json`,
 * resolved into `~/.local/state/model-families/projection.json`) into the shared
 * `modelFamilies` module, and records tier decisions as JSONL receipts.
 *
 * Re-reads the projection whenever its mtime changes, so "put this model in the workhorse
 * family" takes effect on the next routing decision without a T3 release.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  isModelFamily,
  type ModelFamily,
  setModelFamilyTokens,
} from "@t3tools/shared/modelFamilies";

export interface FamilyMember {
  readonly line: string;
  readonly client: string;
  readonly family: ModelFamily;
  readonly tokens: readonly string[];
}

const projectionPath = (): string =>
  process.env.T3_MODEL_FAMILIES_PROJECTION ??
  path.join(os.homedir(), ".local/state/model-families/projection.json");

const receiptPath = (): string =>
  process.env.T3_TIER_RECEIPTS ??
  path.join(os.homedir(), ".local/state/model-families/t3-tier-receipts.jsonl");

let loadedFrom: { readonly file: string; readonly mtimeMs: number } | null = null;
let members: readonly FamilyMember[] = [];

/** Cheap: stats the file and re-parses only when it changed. Never throws. */
export function refreshModelFamilies(): readonly FamilyMember[] {
  const file = projectionPath();
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return members;
  }
  if (loadedFrom !== null && loadedFrom.file === file && loadedFrom.mtimeMs === mtimeMs) {
    return members;
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as {
      harness_lab?: { members?: ReadonlyArray<Record<string, unknown>> };
    };
    const next: FamilyMember[] = [];
    const table = new Map<string, ModelFamily>();
    for (const raw of data.harness_lab?.members ?? []) {
      const family = raw.family;
      if (!isModelFamily(family) || (raw.status !== undefined && raw.status !== "active")) continue;
      const tokens = [
        ...(Array.isArray(raw.tokens) ? raw.tokens : []),
        raw.line,
      ].filter((token): token is string => typeof token === "string" && token.length > 0);
      next.push({
        line: String(raw.line),
        client: String(raw.client ?? ""),
        family,
        tokens,
      });
      for (const token of tokens) table.set(token.toLowerCase(), family);
    }
    members = next;
    setModelFamilyTokens(table.size > 0 ? table : null);
    loadedFrom = { file, mtimeMs };
  } catch {
    // Keep the previous table; the shared module still has its pattern fallback.
  }
  return members;
}

/** Projection members of one family in preference order (order in model-families.json). */
export function familyMembers(family: ModelFamily): readonly FamilyMember[] {
  return refreshModelFamilies().filter((member) => member.family === family);
}

/** T3 provider drivers mapped to model-families clients. */
export function clientForDriver(driver: string): string {
  switch (driver) {
    case "claudeAgent":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "antigravity";
    default:
      return driver;
  }
}

export interface TierReceipt {
  readonly at: string;
  readonly kind: "delegate_task" | "schedule_task" | "fallback";
  readonly parentThreadId?: string | undefined;
  readonly parentModel?: string | undefined;
  readonly tier: ModelFamily;
  readonly tierSource: "explicit" | "default" | "explicit-model";
  readonly reason?: string | null | undefined;
  readonly instanceId: string;
  readonly model: string;
  readonly modelFamily: ModelFamily;
  readonly why: string;
  readonly skipped?: ReadonlyArray<{ readonly instanceId: string; readonly model?: string; readonly reason: string }>;
}

/** Append-only; failure to write a receipt never blocks routing. */
export function writeTierReceipt(receipt: TierReceipt): void {
  // Tests never write into the live receipt log unless they point it somewhere explicitly.
  if (process.env.VITEST !== undefined && process.env.T3_TIER_RECEIPTS === undefined) return;
  try {
    const file = receiptPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(receipt)}\n`);
  } catch {
    // ignore
  }
}

refreshModelFamilies();
