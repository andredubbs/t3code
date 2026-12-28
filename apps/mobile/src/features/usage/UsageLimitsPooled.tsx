import { saveMobilePreferences, usageLimitsShowUsedAtom } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitAccount,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react-native";
import { type ReactNode, use, useState } from "react";
import { Pressable, View } from "react-native";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ProviderIcon } from "../../components/ProviderIcon";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { ResetCredits } from "./UsageLimitsSection";
import {
  firstToReset,
  TIGHT_REMAINING_THRESHOLD,
  accountColumnsFitInline,
  formatCompactDuration,
  hasHttpQuotaMeter,
  isHttpWindowTight,
  isPoolTight,
  isWindowTight,
  orderPoolWindows,
  paceDeltaPercent,
  parseHttpQuotaLabel,
  partitionHttpWindows,
  shouldShowHttpAccountLabel,
  soonestResetMs,
  type HttpQuotaWindow,
} from "./usageLimitsLayout";
import { usageProviderKind, useProviderColors } from "./usageProviders";

type FilterMode = "all" | "tight";

function emailInitials(email: string) {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  return (
    emailInitials(account.email) || resolve(msg({ context: "fallback account name" })`Account`)
  );
}

function pctToneClass(remaining: number): string {
  if (remaining <= 0) return "text-adaptive-red-700-300";
  if (remaining <= TIGHT_REMAINING_THRESHOLD) return "text-warning-foreground";
  return "text-foreground";
}

function httpQuotaWindowKey(window: HttpQuotaWindow): string {
  return `${window.id}:${window.sourceName ?? ""}:${window.accountLabel ?? ""}:${window.label}`;
}

function SlimProgressBar({
  remaining,
  showUsed,
  color,
  fillClassName,
  timeLeft = null,
  tall = false,
  notched = false,
  children,
}: {
  readonly remaining: number;
  readonly showUsed: boolean;
  readonly color: string;
  readonly fillClassName?: string;
  readonly timeLeft?: number | null;
  readonly tall?: boolean;
  readonly notched?: boolean;
  readonly children?: ReactNode;
}) {
  const displayed = Math.max(0, Math.min(100, usageLimitDisplayPercent(remaining, showUsed)));
  const exhausted = remaining <= 0;
  const tickPercent =
    timeLeft === null
      ? null
      : Math.max(0, Math.min(100, usageLimitDisplayPercent(timeLeft, showUsed)));

  return (
    <View
      className={cn(
        "relative w-full overflow-hidden",
        tall ? "h-7 rounded-lg" : "h-2 rounded-full",
        exhausted && !showUsed ? "bg-red-500/15" : "bg-subtle",
      )}
    >
      {displayed > 0 ? (
        <View
          className={cn(
            "absolute inset-y-0 left-0",
            tall ? "rounded-lg" : "rounded-full",
            exhausted && showUsed ? "bg-red-500/45" : fillClassName,
          )}
          style={
            exhausted && showUsed
              ? { width: `${displayed}%` }
              : fillClassName
                ? { width: `${displayed}%` }
                : {
                    width: `${displayed}%`,
                    backgroundColor: color,
                    opacity: tall ? 0.35 : 0.85,
                  }
          }
        />
      ) : null}
      {tickPercent !== null && notched ? (
        (["top", "bottom"] as const).map((edge) => (
          <View
            key={edge}
            className={
              edge === "top"
                ? "absolute top-0 h-1.5 w-1.5 items-center rounded-b-[2px] bg-grouped-card py-px"
                : "absolute bottom-0 h-1.5 w-1.5 items-center rounded-t-[2px] bg-grouped-card py-px"
            }
            style={{ left: `${tickPercent}%`, marginLeft: -3 }}
          >
            <View className="w-0.5 flex-1 rounded-full bg-foreground" />
          </View>
        ))
      ) : tickPercent !== null ? (
        <View
          pointerEvents="none"
          className="absolute top-0 bottom-0 w-0.5 bg-foreground/65"
          style={{ left: `${tickPercent}%`, marginLeft: -1 }}
        />
      ) : null}
      {children}
    </View>
  );
}

function PoolWindowRow({
  pool,
  color,
  now,
  environmentIds,
  label,
  heading,
  accountLabel,
  description,
  isPrimary,
  wide,
  showUsed,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly label?: string | null;
  readonly heading?: ReactNode;
  readonly accountLabel: string;
  readonly description?: string;
  readonly isPrimary: boolean;
  readonly wide: boolean;
  readonly showUsed: boolean;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();

  const openAccount = (account: LimitAccount) =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds,
    });

  const single = pool.columns.length === 1 ? pool.members[0] : undefined;
  const resetAt = soonestResetMs(pool, now);
  const first = firstToReset(pool, now);
  const resetText =
    resetAt === null
      ? null
      : first
        ? gt`${{ account: accountName(first.account, m) }} resets ${{ duration: formatCompactDuration(resetAt - now) }}`
        : gt`resets ${{ duration: formatCompactDuration(resetAt - now) }}`;
  const displayed = usageLimitDisplayPercent(pool.remainingPercent, showUsed);
  const quotaText = showUsed
    ? gt`${{ used: displayed }}% used`
    : gt`${{ remaining: pool.remainingPercent }}% left`;

  const headerLine = (
    <View className="flex-row items-center gap-2">
      {heading ??
        (label !== null ? (
          <Text
            numberOfLines={1}
            className={cn(
              "min-w-0 flex-1 text-sm",
              isPrimary ? "font-t3-medium text-foreground" : "text-foreground-muted",
            )}
          >
            {label ?? pool.label}
          </Text>
        ) : (
          <View className="flex-1" />
        ))}
      {resetText ? (
        <Text numberOfLines={1} className="shrink-0 text-xs tabular-nums text-foreground-tertiary">
          {resetText}
        </Text>
      ) : null}
      <Text
        className={cn(
          "shrink-0 text-sm font-t3-semibold tabular-nums",
          pctToneClass(pool.remainingPercent),
        )}
      >
        {displayed}%
      </Text>
      {single ? (
        <SymbolView
          name="chevron.right"
          size={11}
          tintColorClassName="accent-foreground-tertiary"
        />
      ) : null}
    </View>
  );

  if (single) {
    const timeLeft = paceRemainingPercent(single.window, now);
    const segmentColor = normalizeProviderAccentColor(single.account.accentColor) ?? color;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          accountLabel,
          label === null ? null : (label ?? pool.label),
          description,
          quotaText,
          resetText,
          timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint={gt`Show account details`}
        onPress={() => openAccount(single.account)}
        className="min-h-[44px] justify-center gap-2 px-4 py-3 active:opacity-60"
      >
        {headerLine}
        <SlimProgressBar
          remaining={pool.remainingPercent}
          showUsed={showUsed}
          color={segmentColor}
          timeLeft={timeLeft}
        />
        {description ? <Text className="text-xs text-foreground-muted">{description}</Text> : null}
      </Pressable>
    );
  }

  const inlineLabels = accountColumnsFitInline(pool.columns.length);

  return (
    <View className="gap-2 px-4 py-3">
      {headerLine}
      <View className="flex-row gap-1.5">
        {pool.columns.map((member) => {
          if (!member.window) {
            return (
              <View
                key={member.account.key}
                className={cn("min-w-0 flex-1", wide ? "h-7" : "h-2")}
              />
            );
          }
          const { account, window } = member;
          const remaining = remainingPercent(window);
          const displayedMember = usageLimitDisplayPercent(remaining, showUsed);
          const timeLeft = paceRemainingPercent(window, now);
          const segmentColor = normalizeProviderAccentColor(account.accentColor) ?? color;
          const shortName = accountName(account, m);
          const spoken = showUsed
            ? gt`${{ account: shortName }}, ${{ used: displayedMember }}% used`
            : gt`${{ account: shortName }}, ${{ remaining }}% left`;

          return (
            <Pressable
              key={account.key}
              accessibilityRole="button"
              accessibilityLabel={spoken}
              accessibilityHint={gt`Show account details`}
              hitSlop={wide ? undefined : { top: 8, bottom: 8, left: 2, right: 2 }}
              onPress={() => openAccount(account)}
              className="min-w-0 flex-1 active:opacity-60"
            >
              <SlimProgressBar
                remaining={remaining}
                showUsed={showUsed}
                color={segmentColor}
                timeLeft={timeLeft}
                tall={wide}
                notched={wide}
              >
                {wide ? (
                  <View
                    pointerEvents="none"
                    className="absolute inset-0 flex-row items-center justify-between gap-2 px-2.5"
                  >
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink text-xs font-t3-medium text-foreground"
                    >
                      {shortName}
                    </Text>
                    <Text
                      className={cn(
                        "shrink-0 text-xs font-t3-semibold tabular-nums",
                        pctToneClass(remaining),
                      )}
                    >
                      {displayedMember}%
                    </Text>
                  </View>
                ) : null}
              </SlimProgressBar>
            </Pressable>
          );
        })}
      </View>
      {wide ? null : inlineLabels ? (
        <View className="flex-row gap-1.5">
          {pool.columns.map(({ account, window }) => {
            if (!window) {
              return <View key={account.key} className="min-w-0 flex-1" />;
            }
            const remaining = remainingPercent(window);
            const displayedMember = usageLimitDisplayPercent(remaining, showUsed);
            const shortName = accountName(account, m);
            return (
              <Pressable
                key={account.key}
                accessibilityRole="button"
                accessibilityLabel={
                  showUsed
                    ? gt`${{ account: shortName }}, ${{ used: displayedMember }}% used`
                    : gt`${{ account: shortName }}, ${{ remaining }}% left`
                }
                accessibilityHint={gt`Show account details`}
                hitSlop={{ top: 6, bottom: 8, left: 2, right: 2 }}
                onPress={() => openAccount(account)}
                className="min-w-0 flex-1 flex-row items-baseline justify-between gap-1 active:opacity-60"
              >
                <Text numberOfLines={1} className="min-w-0 shrink text-xs text-foreground-muted">
                  {shortName}
                </Text>
                <Text
                  className={cn(
                    "shrink-0 text-xs font-t3-medium tabular-nums",
                    pctToneClass(remaining),
                  )}
                >
                  {displayedMember}%
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <View className="flex-row flex-wrap gap-x-3 gap-y-1">
          {pool.columns.map(({ account, window }) => {
            if (!window) return null;
            const remaining = remainingPercent(window);
            const displayedMember = usageLimitDisplayPercent(remaining, showUsed);
            const shortName = accountName(account, m);
            return (
              <Pressable
                key={account.key}
                accessibilityRole="button"
                accessibilityLabel={
                  showUsed
                    ? gt`${{ account: shortName }}, ${{ used: displayedMember }}% used`
                    : gt`${{ account: shortName }}, ${{ remaining }}% left`
                }
                accessibilityHint={gt`Show account details`}
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                onPress={() => openAccount(account)}
                className="flex-row items-baseline gap-1 active:opacity-60"
              >
                <Text numberOfLines={1} className="text-xs text-foreground-muted">
                  {shortName}
                </Text>
                <Text
                  className={cn("text-xs font-t3-medium tabular-nums", pctToneClass(remaining))}
                >
                  {displayedMember}%
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      {description ? <Text className="text-xs text-foreground-muted">{description}</Text> : null}
    </View>
  );
}

function HttpQuotaRow({
  window,
  now,
  showUsed,
  primaryColor,
  first,
}: {
  readonly window: HttpQuotaWindow;
  readonly now: number;
  readonly showUsed: boolean;
  readonly primaryColor: string;
  readonly first: boolean;
}) {
  const gt = useGT();
  const parsed = parseHttpQuotaLabel(window);
  const status = window.status ?? "live";
  const isAttention = status === "stale" || status === "unreachable";
  const hasMeter = hasHttpQuotaMeter(window);
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const valueText =
    window.valueText ?? (hasMeter ? `${displayed}%` : status === "unreachable" ? gt`Offline` : "");
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resetText =
    Number.isFinite(resetAt) && resetAt > now ? formatCompactDuration(resetAt - now) : null;
  const fillClassName =
    status === "stale"
      ? "bg-amber-500/80"
      : remaining <= 0
        ? "bg-red-500/80"
        : remaining <= TIGHT_REMAINING_THRESHOLD
          ? "bg-amber-500/80"
          : undefined;

  return (
    <View className={cn("gap-1.5 px-4 py-3", !first && "border-t border-border-subtle")}>
      <View className="flex-row items-baseline gap-2">
        <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text numberOfLines={1} className="shrink text-sm font-t3-medium text-foreground">
            {parsed.primary}
          </Text>
          {parsed.detail ? (
            <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
              {parsed.detail}
            </Text>
          ) : null}
          {isAttention ? (
            <Text
              className={cn(
                "shrink-0 text-xs",
                status === "unreachable" ? "text-adaptive-red-700-300" : "text-warning-foreground",
              )}
            >
              {status}
            </Text>
          ) : null}
        </View>
        {resetText ? (
          <Text className="shrink-0 text-xs tabular-nums text-foreground-tertiary">
            {resetText}
          </Text>
        ) : null}
        {valueText ? (
          <Text
            className={cn(
              "shrink-0 text-sm font-t3-medium tabular-nums",
              hasMeter ? pctToneClass(remaining) : "text-foreground-muted",
            )}
          >
            {valueText}
          </Text>
        ) : null}
      </View>
      {hasMeter ? (
        <SlimProgressBar
          remaining={remaining}
          showUsed={showUsed}
          color={primaryColor}
          fillClassName={fillClassName}
        />
      ) : null}
    </View>
  );
}

function HttpQuotaSourceSection({
  source,
  now,
  showUsed,
  filterMode,
  primaryColor,
}: {
  readonly source: ReturnType<typeof collectHttpQuotaSources>[number];
  readonly now: number;
  readonly showUsed: boolean;
  readonly filterMode: FilterMode;
  readonly primaryColor: string;
}) {
  const gt = useGT();
  const [showUnmeasured, setShowUnmeasured] = useState(false);

  const accounts = source.quotaAccounts ?? [];
  const sections = accounts
    .map((account) => {
      const windows =
        filterMode === "tight" ? account.windows.filter(isHttpWindowTight) : account.windows;
      const parts = partitionHttpWindows(windows);
      return { account, ...parts };
    })
    .filter(
      (section) =>
        section.metered.length > 0 ||
        section.wallets.length > 0 ||
        section.attention.length > 0 ||
        section.unmeasured.length > 0,
    );

  const allUnmeasured = sections.flatMap((section) => section.unmeasured);
  const visibleRowsCount = sections.reduce(
    (sum, section) =>
      sum + section.metered.length + section.wallets.length + section.attention.length,
    0,
  );

  if (visibleRowsCount === 0 && (filterMode === "tight" || allUnmeasured.length === 0)) {
    return null;
  }

  const visibleSections = sections.filter(
    (section) =>
      section.metered.length > 0 || section.attention.length > 0 || section.wallets.length > 0,
  );

  return (
    <View className="gap-2">
      <Text className="px-1 text-xs font-t3-medium text-foreground-muted">{source.label}</Text>
      <View className="overflow-hidden rounded-2xl border-continuous bg-grouped-card">
        {visibleSections.map((section, sectionIndex) => {
          const showSubheading = shouldShowHttpAccountLabel(
            source.label,
            section.account.label,
            accounts.length,
          );
          const rows = [...section.metered, ...section.attention];
          const sectionHasTopDivider = sectionIndex > 0;
          return (
            <View
              key={section.account.id}
              className={cn(sectionHasTopDivider && "border-t border-border-subtle")}
            >
              {showSubheading ? (
                <View className="px-4 pt-3 pb-1">
                  <Text className="text-xs text-foreground-tertiary">{section.account.label}</Text>
                </View>
              ) : null}
              {rows.map((window, index) => (
                <HttpQuotaRow
                  key={httpQuotaWindowKey(window)}
                  window={window}
                  now={now}
                  showUsed={showUsed}
                  primaryColor={primaryColor}
                  first={index === 0 && !showSubheading}
                />
              ))}
              {section.wallets.length > 0 ? (
                <View
                  className={cn(
                    "flex-row flex-wrap gap-x-4 gap-y-1.5 px-4 py-3",
                    rows.length > 0 && "border-t border-border-subtle",
                  )}
                >
                  {section.wallets.map((window) => {
                    const parsed = parseHttpQuotaLabel(window);
                    return (
                      <View
                        key={httpQuotaWindowKey(window)}
                        className="flex-row items-baseline gap-1.5"
                      >
                        <Text className="text-xs text-foreground-muted">{parsed.primary}</Text>
                        <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                          {window.valueText}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          );
        })}
        {filterMode === "all" && allUnmeasured.length > 0 ? (
          <View className={cn(visibleSections.length > 0 && "border-t border-border-subtle")}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showUnmeasured }}
              onPress={() => setShowUnmeasured((current) => !current)}
              className="min-h-[44px] flex-row items-center justify-between px-4 py-2.5 active:opacity-60"
            >
              <Text className="text-xs text-foreground-tertiary">
                {gt`Unmeasured (${{ count: allUnmeasured.length }})`}
              </Text>
              <SymbolView
                name={showUnmeasured ? "chevron.down" : "chevron.right"}
                size={11}
                tintColorClassName="accent-foreground-tertiary"
              />
            </Pressable>
            {showUnmeasured
              ? allUnmeasured.map((window) => (
                  <HttpQuotaRow
                    key={httpQuotaWindowKey(window)}
                    window={window}
                    now={now}
                    showUsed={showUsed}
                    primaryColor={primaryColor}
                    first={false}
                  />
                ))
              : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const showUsedPref = useAtomValue(usageLimitsShowUsedAtom);
  const showUsed = showUsedPref === true;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const presentations = useAtomValueWhileVisible(
    environmentPresentations.presentationsWithProvidersAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const pools = collectLimitPools(collectLimitAccounts(selected), now);
  const quotaSources = collectHttpQuotaSources(selected);
  const m = useMessages();
  const notices = collectLimitNotices(selected, m);
  const externalLinks = collectExternalUsageLinks(selected, m);
  const colors = useProviderColors();
  const gt = useGT();

  const hasContent =
    pools.length > 0 ||
    notices.length > 0 ||
    failedLabels.length > 0 ||
    externalLinks.length > 0 ||
    quotaSources.length > 0;

  const visiblePools = filterMode === "tight" ? pools.filter(isPoolTight) : pools;
  const hasAnyTightHttp = quotaSources.some((source) =>
    (source.quotaAccounts ?? []).some((account) => account.windows.some(isHttpWindowTight)),
  );
  const primaryQuotaColor = colors.codex;

  return (
    <View className="gap-4">
      {!hasContent ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? gt`Select an environment to see limits.`
            : gt`No provider on the selected environments reports subscription limits.`}
        </Text>
      ) : (
        <View className="flex-row items-center justify-between gap-3">
          <SegmentedControl
            size="compact"
            options={[
              { value: "all" as const, label: gt`All` },
              { value: "tight" as const, label: gt`Tight` },
            ]}
            selected={filterMode}
            onSelect={setFilterMode}
            className="w-32"
          />
          <SegmentedControl
            size="compact"
            options={[
              { value: "left" as const, label: gt`Left` },
              { value: "used" as const, label: gt`Used` },
            ]}
            selected={showUsed ? "used" : "left"}
            onSelect={(value) => {
              if (showUsedPref === null) return;
              void savePreferences({ usageLimitsShowUsed: value === "used" });
            }}
            className="w-32"
          />
        </View>
      )}

      {filterMode === "tight" && hasContent && visiblePools.length === 0 && !hasAnyTightHttp ? (
        <Text className="py-10 text-center text-sm text-foreground-muted">
          <T>All limits have healthy headroom.</T>
        </Text>
      ) : null}

      {visiblePools.map((pool) => {
        const ordered = orderPoolWindows(displayLimitWindows(pool));
        const windows =
          filterMode === "tight"
            ? (() => {
                const tight = ordered.filter(isWindowTight);
                return tight.length > 0 ? tight : ordered;
              })()
            : ordered;
        const single = pool.accounts.length === 1 ? pool.accounts[0] : undefined;
        const provider = providerClients.get(pool.driver)?.label ?? pool.driver;
        const account = single && accountName(single, m);
        const count = single?.limits.resetCredits?.availableCount ?? 0;
        const credits =
          count > 0
            ? gt`${plural({ count }, { one: part`${{ count }} reset credit banked`, other: part`${{ count }} reset credits banked` })}`
            : undefined;
        const accountLabel = [provider, account === provider ? null : account, credits]
          .filter(Boolean)
          .join(", ");
        const rows = windows.map((window) => ({
          window,
          details:
            pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined,
        }));
        const inlineHeading = rows.length === 1 && rows[0]?.details?.label === null;
        const heading = (
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            <ProviderIcon provider={pool.driver} size={18} />
            <Text numberOfLines={1} className="shrink text-base font-t3-medium text-foreground">
              {provider}
            </Text>
            {account && account !== provider ? (
              <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                {account}
              </Text>
            ) : null}
            {count > 0 ? (
              <View className="flex-row items-center gap-1" accessible accessibilityLabel={credits}>
                <SymbolView name="ticket" size={12} tintColorClassName="accent-foreground-muted" />
                <Text className="text-xs tabular-nums text-foreground-muted">{count}</Text>
              </View>
            ) : null}
          </View>
        );

        return (
          <View
            key={pool.driver}
            className="overflow-hidden rounded-2xl border-continuous bg-grouped-card"
          >
            {inlineHeading ? null : <View className="px-4 pt-3.5 pb-1">{heading}</View>}
            {rows.map(({ window, details }, index) => (
              <View
                key={`${window.kind}:${window.id}`}
                className={cn(index > 0 && "border-t border-border-subtle")}
              >
                <PoolWindowRow
                  pool={window}
                  color={colors[usageProviderKind(pool.driver) ?? "codex"]}
                  now={now}
                  environmentIds={
                    selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds]
                  }
                  heading={inlineHeading ? heading : null}
                  accountLabel={accountLabel}
                  label={details?.label}
                  description={details?.description}
                  isPrimary={index === 0}
                  wide={wide}
                  showUsed={showUsed}
                />
              </View>
            ))}
          </View>
        );
      })}

      {quotaSources.map((source) => (
        <HttpQuotaSourceSection
          key={source.key}
          source={source}
          now={now}
          showUsed={showUsed}
          filterMode={filterMode}
          primaryColor={primaryQuotaColor}
        />
      ))}

      {filterMode === "all"
        ? externalLinks.map((link) => (
            <Pressable
              key={`${link.driver}:${link.url}`}
              accessibilityRole="link"
              onPress={() => void tryOpenExternalUrl(link.url)}
              className="flex-row items-center justify-between gap-3 rounded-2xl border-continuous bg-grouped-card px-4 py-3.5 active:opacity-60"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-medium text-foreground">{link.label}</Text>
                <Text numberOfLines={1} className="text-xs text-foreground-muted">
                  {link.accounts.join(", ")}
                </Text>
              </View>
              <Text className="shrink-0 text-sm font-t3-medium text-primary">
                <T>Manage</T>
              </Text>
            </Pressable>
          ))
        : null}

      {notices.length > 0 || failedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2 rounded-2xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={15}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {notices.map((notice) => (
              <Text key={notice} className="text-xs text-warning-foreground">
                {notice}
              </Text>
            ))}
            {failedLabels.length > 0 ? (
              <Text className="text-xs text-warning-foreground">
                <T>
                  <Var>{failedLabels.join(", ")}</Var> could not refresh limits. Showing the last
                  known values.
                </T>
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, windowId, windowKind, environmentIds } = route.params;
  const now = useNowMinuteMs();
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const window = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const remaining = window ? remainingPercent(window) : 0;
  const delta = window ? paceDeltaPercent(remaining, evenPace) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  const m = useMessages();
  const resetsIn = window ? formatResetsIn(window, now, m, "in") : null;

  return (
    <SettingsScreen title={gt({ context: "screen title" })`Account`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="gap-1">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={22} />
                <Text className="flex-1 text-xl font-t3-bold text-foreground">
                  {account.displayName ??
                    providerClients.get(account.driver)?.label ??
                    account.driver}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={revealed ? gt`Hide account email` : gt`Reveal account email`}
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[36px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
            </View>
            <View className="gap-2.5 rounded-2xl border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground-muted">{window.label}</Text>
              <Text className="text-3xl font-t3-bold tabular-nums text-foreground">
                {showUsed ? (
                  <T>
                    <Var>{usageLimitDisplayPercent(remaining, true)}</Var>% used
                  </T>
                ) : (
                  <T>
                    <Var>{remaining}</Var>% left
                  </T>
                )}
              </Text>
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  <T>
                    Resets{" "}
                    <Var>
                      {new Date(window.resetsAt).toLocaleString(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </Var>
                  </T>
                  {resetsIn ? ` (${resetsIn})` : ""}
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  {showUsed ? (
                    <T>
                      Even pace: <Var>{usageLimitDisplayPercent(evenPace, true)}</Var>% used by now
                    </T>
                  ) : (
                    <T>
                      Even pace: <Var>{evenPace}</Var>% left by now
                    </T>
                  )}
                  {delta !== null && Math.abs(delta) >= 3
                    ? delta > 0
                      ? ` (${gt`${{ delta }}% ahead`})`
                      : ` (${gt`${{ delta: Math.abs(delta) }}% headroom`})`
                    : ""}
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Restores <Var>{reset.restoresPercent}</Var>% of this pool
                  </T>
                </Text>
              ) : null}
            </View>
            <View className="gap-1.5 rounded-2xl border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {account.environments.length
                  ? gt({ context: "heading for environments signed in to the account" })`Signed in`
                  : gt({ context: "heading for where account limits come from" })`Source`}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-2xl border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">
                  <T>Reset credits</T>
                </Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
