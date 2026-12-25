/**
 * What the user set, with the time, kept apart from the defaults that updaters write. Choices are
 * laid over the rest on every read, and the newest wins between machines. One that cannot be used
 * here is skipped, never rewritten.
 */
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type Choice,
  type Choices,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const MODEL_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "reviewGuideModelSelection",
  "sourceControlWriterModelSelection",
  "speechPostProcessingModelSelection",
] as const;

/**
 * The settings that are about the user rather than one machine. Paths, sign-ins, hardware and
 * anything that grants access stay with their machine.
 */
export const SHARED_SETTING_KEYS = [
  ...MODEL_KEYS,
  "fallbackModelSelections",
  "autoFavorites",
  "newThreadHome",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleKeepPullRequests",
  "idleCompaction",
  "backgroundCompactionEnabled",
  "autoFallbackLimitedThreads",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "threadGroupsEnabled",
  "workflowsEnabled",
  "promptSuggestionsEnabled",
  "responseStreamingMode",
] as const satisfies ReadonlyArray<keyof ServerSettings>;
type SharedSettingKey = (typeof SHARED_SETTING_KEYS)[number];

/** Choices about one model or account, so two machines can each change a different one. */
const ENTRY_KINDS = ["favorite", "hidden", "order", "name"] as const;
type EntryKind = (typeof ENTRY_KINDS)[number];
const entryKey = (kind: EntryKind, ...parts: ReadonlyArray<string>) => [kind, ...parts].join("/");

/** Settings a client keeps for itself, such as "show used", that follow the user anyway. */
export const clientChoiceKey = (key: string) => `client/${key}`;

const decoders = new Map<SharedSettingKey, (value: unknown) => Exit.Exit<unknown, unknown>>();
function decodeSetting(key: SharedSettingKey, value: unknown): Exit.Exit<unknown, unknown> {
  let decode = decoders.get(key);
  if (decode === undefined) {
    decode = Schema.decodeUnknownExit(
      ServerSettings.fields[key] as unknown as Schema.Codec<unknown>,
    );
    decoders.set(key, decode);
  }
  return decode(value);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isStrings = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** The newest of each choice. A tie goes to the greater value, so every machine agrees on it. */
export function newestChoices(...records: ReadonlyArray<Choices | null | undefined>): Choices {
  const out: Record<string, Choice> = {};
  for (const record of records) {
    for (const [key, choice] of Object.entries(record ?? {})) {
      const held = out[key];
      if (
        held === undefined ||
        choice.at > held.at ||
        (choice.at === held.at && JSON.stringify(choice.value) > JSON.stringify(held.value))
      ) {
        out[key] = choice;
      }
    }
  }
  return out;
}

/** What `record` lacks or holds an older copy of. Empty when it is up to date. */
export function choicesToSend(newest: Choices, record: Choices): Choices {
  return Object.fromEntries(
    Object.entries(newest).filter(
      ([key, choice]) => !Equal.equals(newestChoices(record, { [key]: choice })[key], record[key]),
    ),
  );
}

/** `claude-opus-5-6` and `claude-opus-5-5` are one line; so are `gpt-6.2-sol` and `gpt-6.3-sol`. */
const VERSION = /\d+(?:[.-]\d+)*/;
const modelLine = (slug: string) => slug.replace(VERSION, "#");
const modelVersion = (slug: string) => (VERSION.exec(slug)?.[0] ?? "").split(/[.-]/).map(Number);
const newerModel = (left: string, right: string) => {
  const [a, b] = [modelVersion(left), modelVersion(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
};

/**
 * The selection as this machine can run it. A retired model becomes the newest of its line with
 * the same options. Null when the account is missing, off or signed out here. Before any account
 * has been checked, the choice stands.
 */
export function runnableSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  if (providers.length === 0) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider?.enabled || !provider.installed || provider.auth.status === "unauthenticated") {
    return null;
  }
  const model = provider.models.find(
    (entry) => entry.slug === selection.model || entry.aliases?.includes(selection.model),
  );
  if (model !== undefined && model.isLegacy !== true) return selection;
  let successor: string | undefined;
  for (const { slug, isLegacy } of provider.models) {
    if (isLegacy === true || modelLine(slug) !== modelLine(selection.model)) continue;
    if (successor === undefined || newerModel(slug, successor)) successor = slug;
  }
  // A model the account does not list, with no successor, may be one the user typed in.
  return successor === undefined ? selection : { ...selection, model: successor };
}

/** Settings as the user should see them: every usable choice laid over what is saved. */
export function withChoices(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> = [],
): ServerSettings {
  const { choices } = settings;
  if (Object.keys(choices).length === 0) return settings;
  const out: Record<string, unknown> = { ...settings };
  const runnable = (selection: ModelSelection) => runnableSelection(selection, providers);

  for (const key of SHARED_SETTING_KEYS) {
    const choice = choices[key];
    if (choice === undefined) continue;
    // A value this build cannot read any more, such as a removed option, falls back to the default.
    const decoded = decodeSetting(key, choice.value);
    if (Exit.isFailure(decoded)) continue;
    let value = decoded.value;
    if (value !== null && (MODEL_KEYS as ReadonlyArray<string>).includes(key)) {
      value = runnable(value as ModelSelection);
      if (value === null) continue;
    } else if (key === "fallbackModelSelections") {
      // Kept whole, so an edit made here does not drop what only another machine can run.
      value = (value as ReadonlyArray<ModelSelection>).map((entry) => runnable(entry) ?? entry);
    }
    out[key] = value;
  }

  let favorites = settings.favorites;
  const preferences: Record<string, { hiddenModels: string[]; modelOrder: string[] }> = {};
  const preferencesFor = (provider: string) => {
    const saved = settings.providerModelPreferences?.[provider as never];
    return (preferences[provider] ??= {
      hiddenModels: [...(saved?.hiddenModels ?? [])],
      modelOrder: [...(saved?.modelOrder ?? [])],
    });
  };
  const providerInstances: Record<string, unknown> = { ...settings.providerInstances };
  for (const [key, { value }] of Object.entries(choices)) {
    // Model names can hold slashes: `opencode/deepseek-v4.1`.
    const [kind, provider, ...rest] = key.split("/");
    const model = rest.join("/");
    if (!provider || !(ENTRY_KINDS as ReadonlyArray<string>).includes(kind ?? "")) continue;
    if (kind === "favorite" && model) {
      const others = (favorites ?? []).filter(
        (entry) => entry.provider !== provider || entry.model !== model,
      );
      const starred = others.length !== (favorites ?? []).length;
      if (value === true && !starred) {
        favorites = [...others, { provider, model }] as typeof favorites;
      } else if (value === false && starred) {
        favorites = others;
      }
    } else if (kind === "hidden" && model) {
      const entry = preferencesFor(provider);
      entry.hiddenModels = entry.hiddenModels.filter((hidden) => hidden !== model);
      if (value === true) entry.hiddenModels.push(model);
    } else if (kind === "order" && isStrings(value)) {
      preferencesFor(provider).modelOrder = [...value];
    } else if (kind === "name" && isRecord(value) && providerInstances[provider] !== undefined) {
      const {
        displayName: _name,
        accentColor: _color,
        ...instance
      } = providerInstances[provider] as Record<string, unknown>;
      providerInstances[provider] = {
        ...instance,
        ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}),
        ...(typeof value.accentColor === "string" ? { accentColor: value.accentColor } : {}),
      };
    }
  }
  return {
    ...out,
    favorites,
    providerInstances,
    providerModelPreferences:
      Object.keys(preferences).length === 0
        ? settings.providerModelPreferences
        : { ...settings.providerModelPreferences, ...preferences },
  } as ServerSettings;
}

/** What changed between two views of the settings, each stamped with the time it was chosen. */
export function changedChoices(
  before: ServerSettings,
  after: ServerSettings,
  chosenAt: string,
): Choices {
  const out: Record<string, Choice> = {};
  const choose = (key: string, value: unknown) => {
    // A clock that ran ahead must not lock a key: a later change here always counts as later.
    const held = before.choices[key]?.at;
    const at =
      held !== undefined && held >= chosenAt
        ? DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(held), { milliseconds: 1 }))
        : chosenAt;
    out[key] = { value, at };
  };

  for (const key of SHARED_SETTING_KEYS) {
    if (!Equal.equals(before[key], after[key])) {
      choose(key, after[key] ?? DEFAULT_SERVER_SETTINGS[key] ?? null);
    }
  }

  const compareSets = (
    kind: EntryKind,
    was: ReadonlySet<string>,
    now: ReadonlySet<string>,
    prefix: ReadonlyArray<string> = [],
  ) => {
    for (const entry of now) if (!was.has(entry)) choose(entryKey(kind, ...prefix, entry), true);
    for (const entry of was) if (!now.has(entry)) choose(entryKey(kind, ...prefix, entry), false);
  };
  const stars = (settings: ServerSettings) =>
    new Set((settings.favorites ?? []).map(({ provider, model }) => `${provider}/${model}`));
  compareSets("favorite", stars(before), stars(after));

  const [wasPreferences, nowPreferences] = [before, after].map(
    (settings) => settings.providerModelPreferences ?? {},
  ) as [Record<string, never>, Record<string, never>];
  for (const provider of new Set([
    ...Object.keys(wasPreferences),
    ...Object.keys(nowPreferences),
  ])) {
    const read = (preferences: Record<string, never>) =>
      (preferences[provider] ?? {}) as {
        readonly hiddenModels?: ReadonlyArray<string>;
        readonly modelOrder?: ReadonlyArray<string>;
      };
    const [was, now] = [read(wasPreferences), read(nowPreferences)];
    compareSets("hidden", new Set(was.hiddenModels), new Set(now.hiddenModels), [provider]);
    if (!Equal.equals(was.modelOrder ?? [], now.modelOrder ?? [])) {
      choose(entryKey("order", provider), [...(now.modelOrder ?? [])]);
    }
  }

  for (const [id, instance] of Object.entries(after.providerInstances)) {
    const was = before.providerInstances[id as never] as typeof instance | undefined;
    if (
      was !== undefined &&
      (was.displayName !== instance.displayName || was.accentColor !== instance.accentColor)
    ) {
      choose(entryKey("name", id), {
        ...(instance.displayName === undefined ? {} : { displayName: instance.displayName }),
        ...(instance.accentColor === undefined ? {} : { accentColor: instance.accentColor }),
      });
    }
  }
  return out;
}
