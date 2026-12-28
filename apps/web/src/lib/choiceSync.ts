import {
  choiceHostsAtom,
  startChoiceSync as startSharedChoiceSync,
} from "@t3tools/client-runtime/state/choice-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ClientSettings } from "@t3tools/contracts/settings";

import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

/** App settings about the user. How a screen looks stays with the screen. */
const SHARED_KEYS = [
  "usageLimitsShowUsed",
  "followUpBehavior",
  "loadBalancingEnabled",
  "loadBalancingWeights",
  "pullRequestMergeMethodOverrides",
  "speechLanguage",
  "speechTranslateToEnglish",
  "speechCustomWords",
  "speechRemoveFillerWords",
] as const satisfies ReadonlyArray<keyof ClientSettings>;

export const startChoiceSync = () =>
  startSharedChoiceSync({
    registry: appAtomRegistry,
    hostsAtom: choiceHostsAtom({
      presentationsAtom: environmentPresentations.presentationsAtom,
      serverConfigsAtom: environmentServerConfigsAtom,
      sessionStateAtom: environmentSession.sessionStateAtom,
    }),
    send: (environmentId, choices) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { choices } } },
        { reportFailure: false },
      ),
    local: {
      keys: SHARED_KEYS,
      read: () => {
        if (!getClientSettingsHydratedSnapshot()) return null;
        const settings = getClientSettings();
        return { settings: { ...settings }, chosenAt: settings.choiceTimes };
      },
      save: (settings, chosenAt) => {
        void persistClientSettingsUpdate((current) => ({
          ...current,
          ...(settings as Partial<ClientSettings>),
          choiceTimes: { ...current.choiceTimes, ...(chosenAt as ClientSettings["choiceTimes"]) },
        })).catch(() => undefined);
      },
      subscribe: (listener) => {
        const stops = [
          subscribeClientSettings(listener),
          subscribeClientSettingsHydration(listener),
        ];
        return () => stops.forEach((stop) => stop());
      },
    },
  });
