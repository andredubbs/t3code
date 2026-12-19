import type { HttpPoolModelBreakdown } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  type LimitPresentations,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, Var, useGT, useLocale, useMessages, plural, part } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { AlertTriangleIcon, ExternalLinkIcon, InfoIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Link } from "@tanstack/react-router";
import { limitCoverage, type MissingReading } from "./limitCoverage";
import { ensureLocalApi } from "../../localApi";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  limitsNotice,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

export function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

export function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(email) }}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

type LimitPresentations = Parameters<typeof collectLimitAccounts>[0];

/** The model picker's initials for the instance that names this account. */
function pickerInitials(account: LimitAccount, presentations: LimitPresentations) {
  if (!account.namedBy) return undefined;
  const { environmentId, instanceId } = account.namedBy;
  const entries = sortProviderInstanceEntries(
    deriveProviderInstanceEntries(presentations.get(environmentId)?.serverConfig?.providers ?? []),
  );
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return entry && resolveProviderInstanceInitials(entry, entries);
}

function AccountAvatar({
  account,
  badgeText,
  className,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        badgeText={badgeText}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function SegmentPopover({
  account,
  badgeText,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} badgeText={badgeText} />
          <span dir="auto" className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
        ) : null}
      </div>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt({ context: "subscription plan" })`Plan`}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt`Signed in`
                : gt({ context: "signed in through a source" })`Via`
            }
          >
            {where}
          </Row>
        ) : null}
      </dl>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row
          label={
            showUsed
              ? gt({ context: "consumed usage" })`Used`
              : gt({ context: "remaining usage" })`Left`
          }
        >
          {displayed}%
        </Row>
        {window.resetsAt ? (
          <Row label={gt({ context: "when the usage window resets" })`Resets`}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt`Even pace`}>
            {showUsed
              ? gt`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`
              : gt`${{ timeLeft }}% left by now`}
          </Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt({ context: "a reset credit restores part of the pool" })`Restores`}>
            {gt`+${{ percent: reset.restoresPercent }}% of pool`}
          </Row>
        ) : null}
      </dl>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt`Using…` : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem" | "badgeText">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  presentations,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        badgeText={pickerInitials(payload.account, presentations)}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busy || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  window,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  showAccountName,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const pacePercent = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const [segmentRef, paceMark] = usePaceMark(pacePercent);
  const fullHeightMarker = !showAccountName && pacePercent !== null;
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const name =
    account.displayName ?? (account.email ? accountInitials(account.email) : account.driver);
  const segmentLabel = [
    showUsed
      ? gt`${{ name }}: ${{ used: displayed }}% used`
      : gt`${{ name }}: ${{ remaining }}% left`,
    resetsIn,
    timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
    credits
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit banked`,
            other: part`${{ count: credits }} reset credits banked`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const showRefillHatch = remaining < 100 && Boolean(reset) && refillPercent > 0;
  const hatchWidth = Math.min(100 - remaining, refillPercent);
  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
  const hatchPattern = {
    backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
    backgroundSize: "7px 7px",
  };
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            type="button"
            style={{ gridColumn: index, gridRow: 1 }}
            aria-label={segmentLabel}
            className="relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          <div
            aria-hidden
            className="absolute inset-y-0 left-0 overflow-hidden rounded-md"
            style={{ width: `${displayed}%` }}
          >
            <div className="absolute inset-0 opacity-35" style={{ backgroundColor: color }} />
            {showUsed && showRefillHatch && displayed > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${(hatchWidth / displayed) * 100}%`,
                  ...hatchPattern,
                }}
              />
            ) : null}
          </div>
          {!showUsed && showRefillHatch ? (
            <div
              aria-hidden
              className="absolute inset-y-0 right-0 opacity-20"
              style={{
                width: `${hatchWidth}%`,
                ...hatchPattern,
              }}
            />
          ) : null}
          {paceMark ? (
            <span
              className="absolute inset-y-0 flex w-1.5 -translate-x-1/2 flex-col justify-between"
              style={paceMark.tick}
            >
              {/* Keep the middle clear when the bar carries an account name or a segment number. */}
              <span
                className={cn(
                  "flex h-1 justify-center rounded-b-xs bg-background pb-px @2xl/pool:h-1.5 @2xl/pool:py-px",
                  fullHeightMarker && "@2xl/pool:h-full @2xl/pool:rounded-none @2xl/pool:py-0.5",
                )}
              >
                <span className="w-0.5 rounded-full bg-foreground" />
              </span>
              <span
                className={cn(
                  "flex h-1 justify-center rounded-t-xs bg-background pt-px @2xl/pool:h-1.5 @2xl/pool:py-px",
                  fullHeightMarker && "@2xl/pool:hidden",
                )}
              >
                <span className="w-0.5 rounded-full bg-foreground" />
              </span>
            </span>
          ) : null}
        </div>
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
        >
          {index}
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex">
          {showAccountName ? (
            <AccountName
              account={account}
              className="min-w-0 truncate font-medium text-foreground"
            />
          ) : null}
          {/* A single-account bar repeats the headline percentage. */}
          {showAccountName ? (
            <span className="shrink-0 font-semibold text-foreground tabular-nums">
              {usageLimitDisplayPercent(remaining, showUsed)}%
            </span>
          ) : null}
          {resetsIn || credits ? (
            <span
              className={cn(
                "flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums",
                // The marker uses physical left even in RTL. Keep the badge in the opposite half.
                fullHeightMarker
                  ? ["max-w-[calc(50%-0.5rem)]", pacePercent > 50 ? "mr-auto" : "ml-auto"]
                  : "ms-auto",
              )}
            >
              {refillIn ?? ""}
              {credits ? (
                <>
                  {resetsIn ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      <LegendRow payload={payload} color={color} now={now} index={index} />
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window } = payload;
  const remaining = remainingPercent(window);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt`Segment`} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">
        {usageLimitDisplayPercent(remaining, showUsed)}%
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        {resetsIn ?? ""}
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt`${plural(
                { count: credits },
                {
                  one: part`${{ count: credits }} reset credit banked`,
                  other: part`${{ count: credits }} reset credits banked`,
                },
              )}`}
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const gt = useGT();
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <div
              key={member.account.key}
              style={{ gridColumn: position + 1, gridRow: 1 }}
              className="flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-8 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                className="hidden min-w-0 truncate @2xl/pool:inline-flex"
              />
              {gt`$0 cap`}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-3xl font-semibold text-foreground tabular-nums">
            {usageLimitDisplayPercent(pool.remainingPercent, showUsed)}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="text-xs text-muted-foreground md:col-span-2">{description}</p>
      ) : null}
    </div>
  );
}

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function MissingAccounts({
  rows,
  reporting,
}: {
  readonly rows: readonly MissingReading[];
  readonly reporting: number;
}) {
  const gt = useGT();
  const m = useMessages();
  if (!rows.length) return null;
  return (
    <div role="status" className="flex flex-col gap-1.5 border-l-2 border-amber-500 pl-3 text-sm">
      <span className="font-medium">
        {gt`${{ reporting }} of ${{ total: reporting + rows.length }} accounts reporting`}
      </span>
      {rows.map(({ provider, environmentId, environmentLabel }) => {
        const message = !provider.installed
          ? gt`Provider is not installed.`
          : (provider.usageLimits && limitsNotice(provider.usageLimits, m)) ||
            (provider.auth.status === "unauthenticated"
              ? gt`Sign in to see limits.`
              : gt`No current reading. Refresh limits to retry.`);
        return (
          <div
            key={JSON.stringify([environmentId, provider.instanceId])}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
          >
            <span className="min-w-0 break-words font-medium">
              {environmentLabel ? environmentLabel + " / " : ""}
              {provider.displayName?.trim() || provider.instanceId}
            </span>
            <span className="min-w-0 flex-1 basis-48 break-words text-muted-foreground">
              {message}
            </span>
            <Link
              className="text-xs font-medium underline underline-offset-4"
              to="/settings/providers"
              search={{ environmentId, instanceId: provider.instanceId }}
            >
              <T>Manage account</T>
            </Link>
          </div>
        );
      })}
    </div>
  );
}

const COMPACT_MODEL_ROWS = 4;

function PoolModelBreakdownStrip({
  driver,
  color,
  breakdown,
  now,
}: {
  readonly driver: LimitPool["driver"];
  readonly color: string;
  readonly breakdown: HttpPoolModelBreakdown | undefined;
  readonly now: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const models = breakdown?.models ?? [];
  const visibleModels = expanded ? models : models.slice(0, COMPACT_MODEL_ROWS);
  const hiddenCount = Math.max(0, models.length - visibleModels.length);
  const refreshedMs = breakdown?.lastRefreshedAt ? Date.parse(breakdown.lastRefreshedAt) : Number.NaN;
  const refreshedLabel = Number.isFinite(refreshedMs)
    ? gt`Refreshed ${{ age: formatDuration(Math.max(0, now - refreshedMs), m) }} ago`
    : null;
  const headerWindow = breakdown?.window ?? "7d";
  return (
    <div
      data-pool-model-breakdown={String(driver)}
      className="flex flex-col gap-1.5 border-t border-border/50 pt-2.5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-muted-foreground">
          {gt`Models (${{ window: headerWindow }})`}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {refreshedLabel ?? gt`No timestamp`}
        </span>
      </div>
      {models.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No per-model data</T>
          {breakdown?.note ? ` (${breakdown.note})` : ""}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          {visibleModels.map((model) => (
            <div
              key={model.id}
              className="grid items-center gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[minmax(0,1.4fr)_minmax(5rem,1fr)_13rem]"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-foreground">{model.id}</span>
                {model.scope ? (
                  <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                    {model.scope}
                  </span>
                ) : null}
              </span>
              <div
                aria-hidden
                className="h-1.5 min-w-0 overflow-hidden rounded-full bg-muted-foreground/12"
              >
                <div
                  className="h-full rounded-full opacity-60"
                  style={{
                    width: `${Math.max(0, Math.min(100, model.sharePercent))}%`,
                    backgroundColor: color,
                  }}
                />
              </div>
              <span className="grid grid-cols-[3rem_3.75rem_5.5rem] items-baseline justify-end gap-2 text-end whitespace-nowrap text-muted-foreground tabular-nums">
                <span className="font-medium text-foreground">
                  {model.sharePercent.toFixed(model.sharePercent >= 10 || model.sharePercent === 0 ? 0 : 1)}%
                </span>
                <span>{formatTokens(model.tokens, locale)}</span>
                <span>{model.costUsd > 0 ? formatUsd(model.costUsd, locale) : ""}</span>
              </span>
            </div>
          ))}
          {models.length > COMPACT_MODEL_ROWS ? (
            <div className="pt-0.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="-ms-2 h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded
                  ? gt`Show top ${{ count: COMPACT_MODEL_ROWS }}`
                  : gt`Show all ${{ total: models.length }} models (${{ hidden: hiddenCount }} more)`}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function collectPoolModelBreakdown(
  quotaSources: ReturnType<typeof collectHttpQuotaSources>,
): Map<string, HttpPoolModelBreakdown> {
  const map = new Map<string, HttpPoolModelBreakdown>();
  for (const source of quotaSources) {
    for (const entry of source.poolModelBreakdown ?? []) {
      const prev = map.get(entry.driver);
      if (!prev) {
        map.set(entry.driver, entry);
        continue;
      }
      const prevMs = prev.lastRefreshedAt ? Date.parse(prev.lastRefreshedAt) : Number.NaN;
      const nextMs = entry.lastRefreshedAt ? Date.parse(entry.lastRefreshedAt) : Number.NaN;
      if (
        (Number.isFinite(nextMs) && (!Number.isFinite(prevMs) || nextMs > prevMs)) ||
        (prev.models.length === 0 && entry.models.length > 0)
      ) {
        map.set(entry.driver, entry);
      }
    }
  }
  return map;
}

function PoolSection({
  missing,
  pool,
  now,
  links,
  modelBreakdown,
}: {
  readonly missing: readonly MissingReading[];
  readonly pool: LimitPool;
  readonly now: number;
  readonly links: readonly ExternalUsageLink[];
  readonly modelBreakdown?: HttpPoolModelBreakdown | undefined;
}) {
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={pool.driver}
            displayName={label}
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-4 text-foreground/80"
          />
          {label}
        </h2>
        {links.map((link) => (
          <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
        ))}
      </div>
      <MissingAccounts rows={missing} reporting={pool.accounts.length} />
      {windows.map((window) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        return (
          <PoolWindowCard
            key={`${window.kind}:${window.id}`}
            pool={window}
            color={color}
            now={now}
            label={details?.label}
            description={details?.description}
          />
        );
      })}
      <PoolModelBreakdownStrip
        driver={pool.driver}
        color={color}
        breakdown={modelBreakdown}
        now={now}
      />
    </section>
  );
}

const HTTP_BOILERPLATE_WINDOWS = new Set([
  "account status",
  "api key health",
  "api key",
  "quota windows",
  "provider limits",
  "registered subscription",
  "limit",
  "limit window",
  "collector feed",
]);

type HttpQuotaWindow = NonNullable<
  NonNullable<ReturnType<typeof collectHttpQuotaSources>[number]["quotaAccounts"]>[number]["windows"]
>[number];

function cleanHttpQuotaTitle(window: HttpQuotaWindow): string {
  let title = window.label.trim();
  const isLegacyPackedLabel =
    title.startsWith("[") ||
    /^(?:API|Key|Code|Media|Image|Video|Audio|Cloud|Email|Tools|Sub|Harness):\s+/.test(title);
  if (isLegacyPackedLabel) {
    title = title.replace(/^\[[A-Z_]+\]\s+/, "");
    title = title.replace(/^(?:API|Key|Code|Media|Image|Video|Audio|Cloud|Email|Tools|Sub|Harness):\s+/, "");
    if (title.includes(" — ")) {
      const head = title.split(" — ")[0]?.trim();
      if (head) title = head;
    }
    title = title.replace(
      /\s+\((?:Account status|API key health|API key|Quota windows|Provider limits|Registered subscription)\)$/i,
      "",
    );
  }
  return title.replace(/\b([A-Za-z][A-Za-z0-9-]*)\s+\1\b/gi, "$1").trim() || window.id;
}

function httpQuotaMetaLine(window: HttpQuotaWindow, title: string, hasRefreshedAge: boolean): string {
  const windowName = window.window?.trim();
  const reason = window.reason?.trim();
  const showWindow =
    windowName &&
    !HTTP_BOILERPLATE_WINDOWS.has(windowName.toLowerCase()) &&
    !title.toLowerCase().includes(windowName.toLowerCase()) &&
    windowName.toLowerCase() !== title.toLowerCase();
  const unitLow = window.unit?.toLowerCase();
  const metaParts = [
    showWindow ? windowName : null,
    window.unit && unitLow !== "status" && unitLow !== "%" && unitLow !== "percent"
      ? window.unit
      : null,
    window.basis && window.basis !== "status" ? window.basis : null,
  ].filter(Boolean);
  const parts: string[] = [];
  if (metaParts.length > 0) parts.push(metaParts.join(", "));
  const suppressRedundantAge = hasRefreshedAge && /^Last refreshed \d+m ago$/i.test(reason ?? "");
  if (
    reason &&
    !suppressRedundantAge &&
    reason.toLowerCase() !== (window.valueText ?? "").trim().toLowerCase()
  ) {
    parts.push(reason);
  }
  return parts.join(": ");
}

function HttpQuotaRow({
  window,
  sourceCheckedAt,
  now,
  showUsed,
}: {
  readonly window: HttpQuotaWindow;
  readonly sourceCheckedAt: string;
  readonly now: number;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const reset = formatResetsIn(window, now, m);
  const value = usageLimitDisplayPercent(remaining, showUsed);
  const hasPercent =
    window.hasPercent !== false &&
    window.status !== "unknown" &&
    window.status !== "unreachable" &&
    window.status !== "estimated";
  const basisText =
    window.valueText ??
    (showUsed ? gt`${{ used: value }}% used` : gt`${{ remaining }}% left`);
  const rawRefreshed =
    window.lastRefreshedAt ??
    (window.status === "live" || window.status == null ? sourceCheckedAt : undefined);
  const refreshedMs = rawRefreshed ? Date.parse(rawRefreshed) : Number.NaN;
  const refreshedAge = Number.isFinite(refreshedMs)
    ? gt`Refreshed ${{ age: formatDuration(Math.max(0, now - refreshedMs), m) }} ago`
    : gt`Never refreshed`;
  const title = cleanHttpQuotaTitle(window);
  const metaLine = httpQuotaMetaLine(window, title, Number.isFinite(refreshedMs));
  const statusBadge = window.status && window.status !== "live" ? window.status : null;
  const middleNote = hasPercent
    ? null
    : window.status === "estimated"
      ? gt`Estimated (no live meter)`
      : window.status === "observed" && window.basis !== "status"
        ? gt`Observed`
        : window.status === "live" && window.basis === "balance"
          ? gt`Balance only`
          : null;
  const showAccountHint =
    window.accountLabel &&
    !title.includes(window.accountLabel) &&
    !metaLine.includes(window.accountLabel);
  return (
    <div className="grid items-center gap-x-4 gap-y-1 px-3 py-2 text-sm sm:grid-cols-[minmax(0,1.4fr)_minmax(8rem,1fr)_15rem]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-words font-medium text-foreground">{title}</span>
          {statusBadge ? (
            <span
              className={cn(
                "rounded-sm px-1.5 py-0.5 text-3xs font-medium uppercase tracking-wide",
                statusBadge === "unreachable"
                  ? "bg-destructive/12 text-destructive"
                  : statusBadge === "stale"
                    ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {statusBadge}
            </span>
          ) : null}
        </div>
        {metaLine || showAccountHint ? (
          <span className="text-xs break-words text-muted-foreground">
            {[showAccountHint ? window.accountLabel : null, metaLine || null]
              .filter(Boolean)
              .join(", ")}
          </span>
        ) : null}
      </div>
      {hasPercent ? (
        <div
          role="meter"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={value}
          aria-valuetext={basisText}
          className="h-2 min-w-0 overflow-hidden rounded-full bg-muted-foreground/12"
        >
          <div
            aria-hidden
            className={cn(
              "h-full rounded-full",
              window.status === "stale"
                ? "bg-amber-500/65"
                : window.status === "observed"
                  ? "bg-primary/40"
                  : "bg-primary/65",
            )}
            style={{ width: `${value}%` }}
          />
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">{middleNote}</span>
      )}
      <span className="flex flex-col text-xs text-muted-foreground tabular-nums sm:text-end">
        <span className="font-medium text-foreground">{basisText}</span>
        <span>{[reset, refreshedAge].filter(Boolean).join(", ")}</span>
      </span>
    </div>
  );
}

function summarizeHttpSource(
  source: ReturnType<typeof collectHttpQuotaSources>[number],
): string {
  const counts: Record<"live" | "observed" | "estimated" | "stale" | "unreachable" | "unknown", number> = {
    live: 0,
    observed: 0,
    estimated: 0,
    stale: 0,
    unreachable: 0,
    unknown: 0,
  };
  for (const account of source.quotaAccounts ?? []) {
    for (const window of account.windows) {
      const status = window.status ?? "live";
      if (status in counts) counts[status] += 1;
    }
  }
  const parts: string[] = [];
  if (counts.live) parts.push(`${counts.live} live`);
  if (counts.observed) parts.push(`${counts.observed} observed`);
  if (counts.estimated) parts.push(`${counts.estimated} estimated`);
  if (counts.stale) parts.push(`${counts.stale} stale`);
  if (counts.unreachable) parts.push(`${counts.unreachable} unreachable`);
  if (counts.unknown) parts.push(`${counts.unknown} unknown`);
  return parts.join(", ");
}

function usageScoreByDriver(
  usageTotals:
    | readonly {
        readonly provider: string;
        readonly costUsd: number;
        readonly totalTokens: number;
      }[]
    | undefined,
): Map<string, { readonly tokens: number; readonly cost: number }> {
  const map = new Map<string, { readonly tokens: number; readonly cost: number }>();
  if (!usageTotals) return map;
  for (const row of usageTotals) {
    const key = row.provider === "claude" ? "claudeAgent" : row.provider;
    const prev = map.get(key) ?? { tokens: 0, cost: 0 };
    map.set(key, {
      tokens: prev.tokens + (Number.isFinite(row.totalTokens) ? row.totalTokens : 0),
      cost: prev.cost + (Number.isFinite(row.costUsd) ? row.costUsd : 0),
    });
  }
  return map;
}

function driverHintForQuotaWindow(window: HttpQuotaWindow): string | null {
  const hay = `${window.id} ${window.label}`.toLowerCase();
  if (hay.includes("antigravity")) return "antigravity";
  if (hay.includes("claude")) return "claudeAgent";
  if (hay.includes("codex") || hay.includes("chatgpt")) return "codex";
  if (hay.includes("cursor")) return "cursor";
  if (hay.includes("opencode")) return "opencode";
  if (hay.includes("grok")) return "grok";
  if (hay.includes("gemini")) return "antigravity";
  return null;
}

export function UsageLimitsPooled({
  presentations,
  now,
  usageTotals,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
  readonly usageTotals?:
    | readonly {
        readonly provider: string;
        readonly costUsd: number;
        readonly totalTokens: number;
      }[]
    | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const { pools, missing, inline } = limitCoverage(presentations, now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const modelBreakdowns = collectPoolModelBreakdown(quotaSources);
  const notices = collectLimitNotices(presentations, m, inline);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const usageScores = usageScoreByDriver(usageTotals);
  const compareDrivers = (left: string, right: string, leftActive = 0, rightActive = 0) => {
    const ls = usageScores.get(left) ?? { tokens: 0, cost: 0 };
    const rs = usageScores.get(right) ?? { tokens: 0, cost: 0 };
    if (rs.tokens !== ls.tokens) return rs.tokens - ls.tokens;
    if (rs.cost !== ls.cost) return rs.cost - ls.cost;
    if (rightActive !== leftActive) return rightActive - leftActive;
    return left.localeCompare(right);
  };
  const rankedPools = [...pools].sort((a, b) =>
    compareDrivers(String(a.driver), String(b.driver), a.accounts.length, b.accounts.length),
  );
  const unplacedLinks = externalLinks
    .filter((link) => !rankedPools.some((pool) => pool.driver === link.driver))
    .sort((a, b) => compareDrivers(String(a.driver), String(b.driver)));
  return (
    <div className="flex flex-col gap-8">
      {rankedPools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        <div data-limits-section="pools" className="flex flex-col gap-8 empty:hidden">
          {rankedPools.map((pool) => (
            <Fragment key={pool.driver}>
              <PoolSection
                missing={missing.get(pool.driver) ?? []}
                pool={pool}
                now={now}
                links={externalLinks.filter((link) => link.driver === pool.driver)}
                modelBreakdown={modelBreakdowns.get(String(pool.driver))}
              />
            </Fragment>
          ))}
        </div>
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={rankedPools}
              presentations={presentations}
              now={now}
            />
          ) : null
        }
      </Popover>
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      <LimitNotices notices={notices} />
      {quotaSources.map((source) => {
        const summary = summarizeHttpSource(source);
        return (
          <section key={source.key} data-limits-section="api-sources" className="flex flex-col gap-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-medium text-foreground">{source.label}</h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {[
                  summary || null,
                  Number.isFinite(Date.parse(source.checkedAt))
                    ? gt`Checked ${{
                        age: formatDuration(Math.max(0, now - Date.parse(source.checkedAt)), m),
                      }} ago`
                    : gt`Never checked`,
                ]
                  .filter(Boolean)
                  .join(", ")}
              </span>
            </div>
            {source.error ? (
              <Alert variant="warning" controlAlignment="first-line">
                <AlertTriangleIcon />
                <AlertTitle className="break-words">
                  {gt`${{ label: source.label }}: unreachable (${{ error: source.error }})`}
                </AlertTitle>
              </Alert>
            ) : null}
            {[...(source.quotaAccounts ?? [])]
              .sort((a, b) => {
                const rank: Record<string, number> = {
                  "estate-tools": 0,
                  "estate-media": 1,
                  "estate-cloud": 2,
                  "estate-api": 3,
                  "estate-attention": 4,
                };
                return (rank[a.id] ?? -1) - (rank[b.id] ?? -1);
              })
              .map((account) => {
              if (account.id === "estate-attention") {
                const unreachable = account.windows.filter((w) => w.status === "unreachable");
                const stale = account.windows.filter((w) => w.status === "stale");
                const other = account.windows.filter(
                  (w) => w.status !== "unreachable" && w.status !== "stale",
                );
                return (
                  <div key={account.id} className="flex flex-col gap-3">
                    {unreachable.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        <h3 className="text-xs font-medium uppercase tracking-wide text-destructive">
                          {gt`Unreachable (${{ count: unreachable.length }})`}
                        </h3>
                        <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                          {unreachable.map((window) => (
                            <HttpQuotaRow
                              key={window.id}
                              window={window}
                              sourceCheckedAt={source.checkedAt}
                              now={now}
                              showUsed={showUsed}
                            />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {stale.length > 0 ? (
                      <div className="flex flex-col gap-1.5">
                        <h3 className="text-xs font-medium uppercase tracking-wide text-amber-700 dark:text-amber-300">
                          {gt`Stale (${{ count: stale.length }})`}
                        </h3>
                        <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                          {stale.map((window) => (
                            <HttpQuotaRow
                              key={window.id}
                              window={window}
                              sourceCheckedAt={source.checkedAt}
                              now={now}
                              showUsed={showUsed}
                            />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {other.length > 0 ? (
                      <details open className="group flex flex-col gap-1.5">
                        <summary className="cursor-pointer text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground">
                          {gt`Unmeasured & no limit API (${{ count: other.length }})`}
                        </summary>
                        <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                          {other.map((window) => (
                            <HttpQuotaRow
                              key={window.id}
                              window={window}
                              sourceCheckedAt={source.checkedAt}
                              now={now}
                              showUsed={showUsed}
                            />
                          ))}
                        </div>
                      </details>
                    ) : null}
                  </div>
                );
              }
              const orderedWindows =
                account.id === "estate-tools" && usageScores.size > 0
                  ? [...account.windows].sort((a, b) => {
                      const da = driverHintForQuotaWindow(a);
                      const db = driverHintForQuotaWindow(b);
                      const sa = da ? (usageScores.get(da) ?? { tokens: 0, cost: 0 }) : { tokens: 0, cost: 0 };
                      const sb = db ? (usageScores.get(db) ?? { tokens: 0, cost: 0 }) : { tokens: 0, cost: 0 };
                      if (sb.tokens !== sa.tokens) return sb.tokens - sa.tokens;
                      if (sb.cost !== sa.cost) return sb.cost - sa.cost;
                      return (b.usedPercent ?? 0) - (a.usedPercent ?? 0);
                    })
                  : account.windows;
              return (
                <div key={account.id} className="flex flex-col gap-1.5">
                  <h3 className="text-sm font-medium text-foreground">{account.label}</h3>
                  <div className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60">
                    {orderedWindows.map((window) => (
                      <HttpQuotaRow
                        key={window.id}
                        window={window}
                        sourceCheckedAt={source.checkedAt}
                        now={now}
                        showUsed={showUsed}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
