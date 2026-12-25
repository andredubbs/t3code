// Carries what the user sets to every machine this app is connected to, as it is set. The newest
// of each choice wins, whichever machine or app it was made in. A machine that is away catches up
// when it reconnects, so no machine has to be up for the others to agree.

import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { Choices } from "@t3tools/contracts/settings";
import { choicesToSend, clientChoiceKey, newestChoices } from "@t3tools/shared/choices";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "../connection/presentation.ts";

export interface ChoiceHost {
  readonly environmentId: EnvironmentId;
  readonly choices: Choices;
  /** The account each provider entry is signed in to, when known. */
  readonly accounts: Readonly<Record<string, string>>;
}

const accountsOf = (config: ServerConfig | undefined): Record<string, string> =>
  Object.fromEntries(
    (config?.providers ?? []).flatMap(({ instanceId, auth }) =>
      auth.email === undefined ? [] : [[instanceId, auth.email.toLowerCase()]],
    ),
  );

/** The connected machines that keep choices and let this app change their settings. */
export const choiceHostsAtom = (input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) =>
  Atom.make((get): ReadonlyArray<ChoiceHost> =>
    [...get(input.presentationsAtom)].flatMap(([environmentId, { connection, serverConfig }]) => {
      if (
        connection.phase !== "connected" ||
        serverConfig?.environment.capabilities.sharedChoices !== true
      ) {
        return [];
      }
      const session = AsyncResult.getOrElse(get(input.sessionStateAtom(environmentId)), () => null);
      return session !== null && sessionGrantsScope(session, AuthSettingsWriteScope)
        ? [
            {
              environmentId,
              choices: serverConfig.settings.choices,
              accounts: accountsOf(get(input.serverConfigsAtom).get(environmentId)),
            },
          ]
        : [];
    }),
  );

/**
 * Each host's missing choices. An account's name only goes to a host signed in to that account, or
 * to none.
 */
export function planChoiceSync(
  hosts: ReadonlyArray<ChoiceHost>,
  local: Choices = {},
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly choices: Choices }> {
  return hosts.flatMap((host) => {
    const offered = hosts.map((source) =>
      source === host
        ? source.choices
        : Object.fromEntries(
            Object.entries(source.choices).filter(([key]) => {
              const [kind, id = ""] = key.split("/");
              const mine = host.accounts[id];
              return kind !== "name" || mine === undefined || mine === source.accounts[id];
            }),
          ),
    );
    const choices = choicesToSend(newestChoices(local, ...offered), host.choices);
    return Object.keys(choices).length === 0
      ? []
      : [{ environmentId: host.environmentId, choices }];
  });
}

/** The settings this app keeps for itself that follow the user to their other apps. */
export interface LocalChoices {
  readonly keys: ReadonlyArray<string>;
  /** The app's settings and when each was chosen. Null until they are loaded. */
  readonly read: () => {
    readonly settings: Readonly<Record<string, unknown>>;
    readonly chosenAt: Readonly<Record<string, string>>;
  } | null;
  readonly save: (
    settings: Readonly<Record<string, unknown>>,
    chosenAt: Readonly<Record<string, string>>,
  ) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function startChoiceSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly hostsAtom: Atom.Atom<ReadonlyArray<ChoiceHost>>;
  readonly send: (environmentId: EnvironmentId, choices: Choices) => Promise<unknown>;
  readonly local: LocalChoices;
  readonly now?: () => string;
}): () => void {
  const { registry, hostsAtom, local } = input;
  const now = input.now ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));
  // What was last sent on this connection. A host that refuses is asked again once it reconnects.
  const sent = new Map<EnvironmentId, string>();
  let seen: ReturnType<LocalChoices["read"]> = null;

  /** A setting that changed without a new time was just changed by the user here. */
  const stampLocalEdits = (current: NonNullable<ReturnType<LocalChoices["read"]>>) => {
    const before = seen;
    seen = current;
    if (before === null) return false;
    const edited = local.keys.filter(
      (key) =>
        !Equal.equals(before.settings[key], current.settings[key]) &&
        before.chosenAt[key] === current.chosenAt[key],
    );
    if (edited.length === 0) return false;
    const at = now();
    local.save({}, Object.fromEntries(edited.map((key) => [key, at])));
    return true;
  };

  const sync = () => {
    const current = local.read();
    if (current !== null && stampLocalEdits(current)) return;
    const hosts = registry.get(hostsAtom);
    for (const environmentId of sent.keys()) {
      if (!hosts.some((host) => host.environmentId === environmentId)) sent.delete(environmentId);
    }
    const mine: Choices = Object.fromEntries(
      local.keys.flatMap((key) => {
        const at = current?.chosenAt[key];
        return at === undefined
          ? []
          : [[clientChoiceKey(key), { value: current?.settings[key], at }]];
      }),
    );
    if (current !== null) {
      const newest = newestChoices(mine, ...hosts.map((host) => host.choices));
      const theirs = local.keys.flatMap((key) => {
        const choice = newest[clientChoiceKey(key)];
        return choice === undefined || choice.at === current.chosenAt[key]
          ? []
          : [[key, choice] as const];
      });
      if (theirs.length > 0) {
        local.save(
          Object.fromEntries(theirs.map(([key, { value }]) => [key, value])),
          Object.fromEntries(theirs.map(([key, { at }]) => [key, at])),
        );
      }
    }
    for (const { environmentId, choices } of planChoiceSync(hosts, mine)) {
      const payload = JSON.stringify(choices);
      if (sent.get(environmentId) === payload) continue;
      sent.set(environmentId, payload);
      void input.send(environmentId, choices).catch(() => undefined);
    }
  };

  const stops = [registry.subscribe(hostsAtom, sync, { immediate: true }), local.subscribe(sync)];
  return () => stops.forEach((stop) => stop());
}
