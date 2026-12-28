import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveUsageLimitFallbackSelectionWithTrace } from "@t3tools/shared/usageLimits";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import {
  recordTierIntent,
  refreshModelFamilies,
  resetTierIntentsForTest,
} from "./modelFamilyProjection.ts";
import { admitAndRecord, admitLaunch, recordRunStart, threadTierCeiling } from "./tierAdmission.ts";

const provider = (
  instanceId: string,
  driver: string,
  slugs: readonly string[],
  extra: Partial<{ enabled: boolean; status: string }> = {},
): ServerProvider =>
  ({
    instanceId,
    driver,
    enabled: extra.enabled ?? true,
    installed: true,
    status: extra.status ?? "ready",
    auth: { status: "authenticated" },
    models: slugs.map((slug) => ({ slug, name: slug })),
  }) as unknown as ServerProvider;

const select = (instanceId: string, model: string, options?: ModelSelection["options"]) =>
  ({ instanceId, model, ...(options === undefined ? {} : { options }) }) as ModelSelection;

const claude = provider("claudeAgent", "claudeAgent", [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
]);
const antigravity = provider("antigravity", "antigravity", [
  "gemini-4-neon",
  "gemini-helium",
  "gemini-4-hydrogen",
]);

let dir: string;
const saved: Record<string, string | undefined> = {};
const readLines = (file: string) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tier-admission-"));
  for (const key of ["T3_MODEL_FAMILIES_PROJECTION", "T3_TIER_RECEIPTS", "T3_TIER_INTENTS"]) {
    saved[key] = process.env[key];
  }
  fs.writeFileSync(
    path.join(dir, "projection.json"),
    JSON.stringify({
      harness_lab: {
        members: [
          { line: "sonnet", client: "claude", family: "workhorse", tokens: ["claude-sonnet-5-5"] },
          { line: "opus", client: "claude", family: "frontier", tokens: ["claude-opus-5-5"] },
          { line: "haiku", client: "claude", family: "low-cost", tokens: ["claude-haiku-5-5"] },
          { line: "helium", client: "antigravity", family: "workhorse", tokens: ["gemini-helium"] },
          {
            line: "hydrogen",
            client: "antigravity",
            family: "workhorse",
            tokens: ["gemini-4-hydrogen"],
          },
          { line: "neon", client: "antigravity", family: "frontier", tokens: ["gemini-4-neon"] },
        ],
      },
    }),
  );
  process.env.T3_MODEL_FAMILIES_PROJECTION = path.join(dir, "projection.json");
  process.env.T3_TIER_RECEIPTS = path.join(dir, "receipts.jsonl");
  process.env.T3_TIER_INTENTS = path.join(dir, "intents.json");
  resetTierIntentsForTest();
  refreshModelFamilies();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetTierIntentsForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("admitLaunch", () => {
  it("steps an inherited frontier model down to the same provider's workhorse model", () => {
    const result = admitLaunch({
      selection: select("claudeAgent", "claude-opus-5-5", [{ id: "effort", value: "high" }]),
      launch: { source: "inherited" },
      providers: [claude, antigravity],
    });
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      tier: "workhorse",
      selection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    });
    // Options carry over within the same provider.
    expect(result.ok && result.selection.options).toEqual([{ id: "effort", value: "high" }]);
  });

  it("lets an ordinary child of an Opus parent land on Helium when Claude is unavailable", () => {
    const result = admitLaunch({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: { source: "inherited" },
      providers: [
        provider("claudeAgent", "claudeAgent", ["claude-opus-5-5"], { status: "error" }),
        antigravity,
      ],
    });
    expect(result).toMatchObject({
      ok: true,
      selection: { instanceId: "antigravity", model: "gemini-helium" },
    });
  });

  it("refuses a named frontier model without a reason and accepts it with one", () => {
    const refused = admitLaunch({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: { explicitModel: true },
      providers: [claude],
    });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toMatch(/tier-reason/);
    const accepted = admitLaunch({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: { explicitModel: true, reason: "provider probe of the Opus seat itself" },
      providers: [claude],
    });
    expect(accepted).toMatchObject({ ok: true, changed: false, tier: "frontier" });
  });

  it("steps an unattended caller's named frontier model down instead of failing", () => {
    const result = admitLaunch({
      selection: select("antigravity", "gemini-4-neon"),
      launch: { explicitModel: true, stepDownExplicit: true },
      providers: [antigravity],
    });
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      selection: { model: "gemini-helium" },
    });
  });

  it("keeps a cheaper named model and refuses tier frontier without a reason", () => {
    expect(
      admitLaunch({
        selection: select("claudeAgent", "claude-haiku-5-5"),
        launch: { explicitModel: true },
        providers: [claude],
      }),
    ).toMatchObject({ ok: true, changed: false, tier: "low-cost" });
    expect(
      admitLaunch({
        selection: select("claudeAgent", "claude-sonnet-5-5"),
        launch: { tier: "frontier" },
        providers: [claude],
      }).ok,
    ).toBe(false);
  });

  it("fails rather than introduce frontier when no model in the tier is available", () => {
    const result = admitLaunch({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: undefined,
      providers: [provider("claudeAgent", "claudeAgent", ["claude-opus-5-5"])],
    });
    expect(result.ok).toBe(false);
  });

  it("never picks a provider the project disallows", () => {
    const result = admitLaunch({
      selection: select("antigravity", "gemini-4-neon"),
      launch: undefined,
      providers: [antigravity, claude],
      allowed: (instanceId) => instanceId === "claudeAgent",
    });
    expect(result).toMatchObject({
      ok: true,
      selection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    });
  });
});

describe("admitAndRecord", () => {
  it("records a person's choice without changing it", () => {
    const result = admitAndRecord({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: undefined,
      providers: [claude],
      threadId: "t-human",
      createdBy: "user",
      creationSource: "web",
    });
    expect(result).toMatchObject({ ok: true, changed: false, tier: "frontier" });
    expect(threadTierCeiling("t-human")).toBe("frontier");
  });

  it("steps down a caller outside the inventory and names it in the receipt", () => {
    const result = admitAndRecord({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: undefined,
      providers: [claude],
      threadId: "t-unknown",
      createdBy: "system",
      creationSource: "server",
    });
    expect(result).toMatchObject({ ok: true, selection: { model: "claude-sonnet-5-5" } });
    const [receipt] = readLines(process.env.T3_TIER_RECEIPTS!);
    expect(receipt).toMatchObject({
      kind: "thread_launch",
      threadId: "t-unknown",
      uninventoried: true,
      requestedModel: "claude-opus-5-5",
      model: "claude-sonnet-5-5",
      creationSource: "server",
    });
    expect(threadTierCeiling("t-unknown")).toBe("workhorse");
  });

  it("resolves each scheduled run again against the tier stored when the schedule was made", () => {
    recordTierIntent("schedule:s1", {
      tier: "frontier",
      reason: "weekly architecture review across repos",
      source: "explicit",
    });
    const kept = admitAndRecord({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: undefined,
      providers: [claude],
      threadId: "t-s1",
      createdBy: "agent",
      creationSource: "mcp",
      scheduledTaskId: "s1",
    });
    expect(kept).toMatchObject({ ok: true, changed: false, tier: "frontier" });
    recordTierIntent("schedule:s2", { tier: "workhorse", reason: null, source: "default" });
    const steppedDown = admitAndRecord({
      selection: select("claudeAgent", "claude-opus-5-5"),
      launch: undefined,
      providers: [claude],
      threadId: "t-s2",
      createdBy: "agent",
      creationSource: "mcp",
      scheduledTaskId: "s2",
    });
    expect(steppedDown).toMatchObject({ ok: true, selection: { model: "claude-sonnet-5-5" } });
  });

  it("persists intents across a restart", () => {
    recordTierIntent("thread:persist", { tier: "low-cost", reason: null, source: "explicit" });
    resetTierIntentsForTest();
    expect(threadTierCeiling("persist")).toBe("low-cost");
  });
});

describe("recordRunStart", () => {
  it("flags a run whose model climbed above its thread's tier without a reason", () => {
    recordTierIntent("thread:t-run", { tier: "workhorse", reason: null, source: "default" });
    recordRunStart({
      threadId: "t-run",
      runId: "r1",
      selection: select("claudeAgent", "claude-opus-5-5"),
    });
    recordRunStart({
      threadId: "t-run",
      runId: "r2",
      selection: select("claudeAgent", "claude-sonnet-5-5"),
    });
    const rows = readLines(process.env.T3_TIER_RECEIPTS!);
    expect(rows[0]).toMatchObject({
      kind: "run_start",
      runId: "r1",
      unexplained: true,
      tier: "workhorse",
    });
    expect(rows[1]?.unexplained).toBeUndefined();
  });
});

describe("fallback ceiling from a recorded tier", () => {
  it("never falls back onto frontier for work created below it, even from a frontier model", () => {
    const providers = [
      provider("claudeAgent", "claudeAgent", ["claude-opus-5-5"]),
      provider("claude-2", "claudeAgent", ["claude-opus-5-5", "claude-sonnet-5-5"]),
    ];
    const base = {
      current: select("claudeAgent", "claude-opus-5-5"),
      providers,
      now: Date.now(),
      excludedInstanceIds: new Set(["claudeAgent"]),
      allowSiblingSeats: true,
    };
    const withIntent = resolveUsageLimitFallbackSelectionWithTrace({
      ...base,
      tierIntent: "workhorse",
    });
    if (withIntent.resolution !== null) {
      expect(withIntent.resolution.selection.model).not.toBe("claude-opus-5-5");
    }
  });
});
