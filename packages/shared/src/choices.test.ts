import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { choicesToSend, newestChoices, runnableSelection, withChoices } from "./choices.ts";
import { applyServerSettingsPatch, saveWithChoices } from "./serverSettings.ts";

const decode = Schema.decodeUnknownSync(ServerSettings);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const T1 = "2026-12-24T20:00:00.000Z";
const T2 = "2026-12-24T20:15:00.000Z";
const T3 = "2026-12-24T20:30:00.000Z";
const PRO = EnvironmentId.make("pro");

const opus = (effort: string, model = "claude-opus-5-6") => ({
  instanceId: "claude-icloud",
  model,
  options: [{ id: "effort", value: effort }],
});
const account = (
  instanceId: string,
  models: ReadonlyArray<string>,
  more: Record<string, unknown> = {},
) =>
  ({
    instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: models.map((slug) => ({ slug, name: slug, isLegacy: slug.endsWith("5-4") })),
    ...more,
  }) as unknown as ServerProvider;
const signedIn = [account("claude-icloud", ["claude-opus-5-6", "claude-sonnet-5-6"])];
const signedOut = [account("claude-icloud", [], { auth: { status: "unauthenticated" } })];

/** One machine: its settings, and what a person or a script does to them. */
const machine = (saved: Record<string, unknown> = {}, providers = signedIn) => {
  let settings = decode(saved);
  const save = (patch: Record<string, unknown>, chosenAt?: string) => {
    const decoded = decodePatch({ ...patch, ...(chosenAt ? { chosenAt } : {}) });
    settings = saveWithChoices(settings, providers, chosenAt, (seen) =>
      applyServerSettingsPatch(seen, decoded),
    );
  };
  return {
    get saved() {
      return settings;
    },
    get seen() {
      return withChoices(settings, providers);
    },
    person: (patch: Record<string, unknown>, at: string) => save(patch, at),
    script: (patch: Record<string, unknown>) => save(patch),
    /** An updater that edits the file itself. */
    editFile: (patch: Record<string, unknown>) => {
      settings = { ...settings, ...patch } as ServerSettings;
    },
  };
};
type Machine = ReturnType<typeof machine>;
const sync = (...machines: ReadonlyArray<Machine>) => {
  const newest = newestChoices(...machines.map((entry) => entry.saved.choices));
  for (const entry of machines) {
    entry.script({ choices: choicesToSend(newest, entry.saved.choices) });
  }
};

describe("a choice", () => {
  it("survives an updater, whether it uses the API or rewrites the file", () => {
    const pro = machine({ defaultModelSelection: opus("high") });
    pro.person({ defaultModelSelection: opus("low") }, T1);
    pro.script({ defaultModelSelection: opus("high") });
    expect(pro.seen.defaultModelSelection).toEqual(opus("low"));
    pro.editFile({ defaultModelSelection: opus("high") });
    expect(pro.seen.defaultModelSelection).toEqual(opus("low"));
    // The next save puts it back in the file, for a build that knows no choices.
    pro.script({});
    expect(pro.saved.defaultModelSelection).toEqual(opus("low"));
  });

  it("does not stop an updater from changing a setting nobody chose", () => {
    const pro = machine({ defaultModelSelection: opus("high") });
    pro.person({ newThreadHome: { environmentId: PRO, projectId: null } }, T1);
    pro.script({ defaultModelSelection: opus("medium") });
    expect(pro.seen.defaultModelSelection).toEqual(opus("medium"));
  });

  it("reaches every machine, and the newest edit wins whichever machine made it", () => {
    const [pro, air, vps] = [machine(), machine(), machine()];
    pro.person({ defaultModelSelection: opus("high") }, T1);
    air.person({ defaultModelSelection: opus("low") }, T2);
    vps.person({ branchNamePrefix: "andy" }, T1);
    sync(pro, air, vps);
    for (const host of [pro, air, vps]) {
      expect(host.seen.defaultModelSelection).toEqual(opus("low"));
      expect(host.seen.branchNamePrefix).toBe("andy");
    }
    const settled = JSON.stringify([pro.saved, air.saved, vps.saved]);
    sync(vps, air, pro);
    expect(JSON.stringify([pro.saved, air.saved, vps.saved])).toBe(settled);
  });

  it("made while a machine was away still beats an older one made elsewhere", () => {
    const [pro, air] = [machine(), machine()];
    air.person({ defaultModelSelection: opus("medium") }, T3);
    pro.person({ defaultModelSelection: opus("high") }, T2);
    sync(pro, air);
    expect(pro.seen.defaultModelSelection).toEqual(opus("medium"));
  });

  it("made later on the same machine wins even after a clock that ran ahead", () => {
    const pro = machine();
    pro.person({ branchNamePrefix: "ahead" }, "2027-01-01T00:00:00.000Z");
    pro.person({ branchNamePrefix: "andy" }, T1);
    expect(pro.seen.branchNamePrefix).toBe("andy");
  });

  it("settles the same way everywhere when two machines chose at the same instant", () => {
    const [pro, air] = [machine(), machine()];
    pro.person({ branchNamePrefix: "one" }, T1);
    air.person({ branchNamePrefix: "two" }, T1);
    sync(pro, air);
    expect(pro.seen.branchNamePrefix).toBe(air.seen.branchNamePrefix);
  });
});

describe("stars, hidden models, order and account names", () => {
  const star = (provider: string, model: string, favorite = true) => ({
    setModelFavorites: [{ provider, model, favorite }],
  });
  it("merge one by one, so two machines can each change a different one", () => {
    const start = {
      favorites: [{ provider: "opencode", model: "opencode/old" }],
      providerInstances: { "codex-gmail": { driver: "codex", displayName: "Codex Gmail" } },
    };
    const [pro, air] = [machine(start), machine(start)];
    pro.person(star("opencode", "opencode/deepseek-v4.1-flash"), T1);
    air.person(star("opencode", "opencode/old", false), T1);
    air.person({ setModelsHidden: [{ provider: "opencode", model: "a/b", hidden: true }] }, T2);
    pro.person({ setProviderModelOrder: { provider: "opencode", modelOrder: ["b", "a"] } }, T2);
    sync(pro, air);
    for (const host of [pro, air]) {
      expect(host.seen.favorites).toEqual([
        { provider: "opencode", model: "opencode/deepseek-v4.1-flash" },
      ]);
      expect(host.seen.providerModelPreferences).toEqual({
        opencode: { hiddenModels: ["a/b"], modelOrder: ["b", "a"] },
      });
    }
  });

  it("keep a name over an updater's, and skip an account this machine does not have", () => {
    const named = (displayName: string) => ({
      providerInstances: { "codex-gmail": { driver: "codex", displayName, config: { a: 1 } } },
    });
    const [pro, vps] = [machine(named("Codex Gmail")), machine()];
    const choice = { "name/codex-gmail": { value: { displayName: "Gmail" }, at: T1 } };
    pro.script({ choices: choice });
    vps.script({ choices: choice });
    pro.editFile({ providerInstances: decode(named("Codex · Gmail")).providerInstances });
    expect(pro.seen.providerInstances).toMatchObject({
      "codex-gmail": { driver: "codex", displayName: "Gmail", config: { a: 1 } },
    });
    expect(vps.seen.providerInstances).toEqual({});
  });
});

describe("a choice this machine cannot use", () => {
  it("falls back while the account is signed out, and comes back with it", () => {
    const free = { instanceId: "opencode", model: "opencode/free" };
    const air = machine({ defaultModelSelection: free }, signedOut);
    const choices = { defaultModelSelection: { value: opus("low"), at: T1 } };
    air.script({ choices });
    expect(air.seen.defaultModelSelection).toEqual(free);
    expect(air.saved.defaultModelSelection).toEqual(free);
    expect(air.saved.choices).toEqual(choices);
    expect(withChoices(air.saved, signedIn).defaultModelSelection).toEqual(opus("low"));
  });

  it("runs a retired model as the newest of its line, keeping what was saved", () => {
    const retired = opus("low", "claude-opus-5-4");
    const pro = machine();
    pro.person({ defaultModelSelection: retired }, T1);
    const providers = [
      account("claude-icloud", ["claude-opus-5-4", "claude-sonnet-5-6", "claude-opus-5-6"]),
    ];
    expect(withChoices(pro.saved, providers).defaultModelSelection).toEqual(opus("low"));
    expect(pro.saved.choices.defaultModelSelection?.value).toEqual(retired);
    expect(
      runnableSelection(
        decode({ defaultModelSelection: opus("low", "claude-opus-5-3") }).defaultModelSelection!,
        providers,
      )?.model,
    ).toBe("claude-opus-5-6");
  });

  it("ignores a value this build no longer accepts and a key it does not know", () => {
    const pro = machine({ defaultRuntimeMode: "full-access" });
    const choices = {
      defaultRuntimeMode: { value: "removed-mode", at: T1 },
      someOldSetting: { value: true, at: T1 },
    };
    pro.script({ choices });
    expect(pro.seen.defaultRuntimeMode).toBe("full-access");
    expect(pro.saved.choices).toEqual(choices);
  });
});
