import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Choices } from "@t3tools/contracts/settings";
import { choicesToSend, newestChoices } from "@t3tools/shared/choices";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { type ChoiceHost, planChoiceSync, startChoiceSync } from "./choiceSync.ts";

const T1 = "2026-12-24T20:00:00.000Z";
const T2 = "2026-12-24T20:15:00.000Z";
const host = (
  id: string,
  choices: Choices = {},
  accounts: Record<string, string> = {},
): ChoiceHost => ({ environmentId: EnvironmentId.make(id), choices, accounts });

/** Machines that apply what they are sent, and one app connected to them. */
function world(
  settings: Record<string, unknown> = {},
  chosenAt: Record<string, string> = {},
  hosts: ReadonlyArray<ChoiceHost> = [host("pro"), host("air")],
) {
  const registry = AtomRegistry.make();
  const hostsAtom = Atom.make(hosts).pipe(Atom.keepAlive);
  const listeners = new Set<() => void>();
  let app = { settings, chosenAt };
  const change = (next: typeof app) => {
    app = next;
    for (const listener of listeners) listener();
  };
  let sends = 0;
  let clock = Date.parse(T2);
  const stop = startChoiceSync({
    registry,
    hostsAtom,
    now: () => DateTime.formatIso(DateTime.makeUnsafe((clock += 1000))),
    send: async (environmentId, choices) => {
      sends += 1;
      registry.set(
        hostsAtom,
        registry
          .get(hostsAtom)
          .map((entry) =>
            entry.environmentId === environmentId
              ? { ...entry, choices: newestChoices(entry.choices, choices) }
              : entry,
          ),
      );
    },
    local: {
      keys: ["usageLimitsShowUsed"],
      read: () => app,
      save: (next, times) =>
        change({
          settings: { ...app.settings, ...next },
          chosenAt: { ...app.chosenAt, ...times },
        }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  return {
    stop,
    app: () => app,
    sends: () => sends,
    hosts: () => registry.get(hostsAtom),
    setHosts: (next: ReadonlyArray<ChoiceHost>) => registry.set(hostsAtom, next),
    userSets: (value: boolean) =>
      change({ ...app, settings: { ...app.settings, usageLimitsShowUsed: value } }),
  };
}

describe("choice sync", () => {
  it("passes a machine's new choice on to the others at once, and then rests", () => {
    const choices = { branchNamePrefix: { value: "andy", at: T1 } };
    const run = world({}, {}, [host("pro"), host("air", choices), host("vps")]);
    expect(run.hosts().map((entry) => entry.choices)).toEqual([choices, choices, choices]);
    expect(run.sends()).toBe(2);
  });

  it("shares an app's own setting only once the user changes it", () => {
    const run = world({ usageLimitsShowUsed: true });
    expect(run.sends()).toBe(0);
    run.userSets(false);
    const at = run.app().chosenAt.usageLimitsShowUsed!;
    for (const entry of run.hosts()) {
      expect(entry.choices).toEqual({ "client/usageLimitsShowUsed": { value: false, at } });
    }
  });

  it("takes a newer setting from another app and keeps its own newer one", () => {
    const theirs = { "client/usageLimitsShowUsed": { value: true, at: T1 } };
    const older = world({ usageLimitsShowUsed: false }, {}, [host("pro", theirs)]);
    expect(older.app()).toEqual({
      settings: { usageLimitsShowUsed: true },
      chosenAt: { usageLimitsShowUsed: T1 },
    });
    const newer = world({ usageLimitsShowUsed: false }, { usageLimitsShowUsed: T2 }, [
      host("pro", theirs),
    ]);
    expect(newer.app().settings.usageLimitsShowUsed).toBe(false);
    expect(newer.hosts()[0]?.choices["client/usageLimitsShowUsed"]).toEqual({
      value: false,
      at: T2,
    });
  });

  it("keeps a change made with no machine connected, and sends it when one comes back", () => {
    const run = world({ usageLimitsShowUsed: false }, {}, []);
    run.userSets(true);
    run.setHosts([host("pro")]);
    expect(run.hosts()[0]?.choices["client/usageLimitsShowUsed"]?.value).toBe(true);
  });

  it("keeps an account's name off a machine signed in to someone else", () => {
    const name = { "name/codex-gmail": { value: { displayName: "Gmail" }, at: T1 } };
    const pro = host("pro", name, { "codex-gmail": "a@example.com" });
    const same = host("air", {}, { "codex-gmail": "a@example.com" });
    const other = host("vps", {}, { "codex-gmail": "b@example.com" });
    expect(planChoiceSync([pro, same, other]).map((entry) => entry.environmentId)).toEqual(["air"]);
    // Another account's newer name neither blocks this one nor crosses over.
    const theirs = { "name/codex-gmail": { value: { displayName: "Work" }, at: T2 } };
    const named = { ...other, choices: theirs };
    expect(planChoiceSync([pro, same, named])).toEqual([{ environmentId: "air", choices: name }]);
    // Whose name a signed-out machine holds is unknown.
    expect(planChoiceSync([same, host("vps", name)])).toEqual([]);
    expect(choicesToSend(name, {})).toEqual(name);
  });
});
