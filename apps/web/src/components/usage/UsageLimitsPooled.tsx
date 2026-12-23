import type { HttpPoolModelBreakdown } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  type LimitPresentations,
  displayLimitWindows,
  type LimitAccount,
  type LimitPace,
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
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  InfoIcon,
  SearchIcon,
  TicketIcon,
  XIcon,
} from "lucide-react";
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
import {
  updateClientSettings,
  useClientSettings,
  usePrimarySettings,
} from "../../hooks/useSettings";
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
import { Toggle, ToggleGroup } from "../ui/toggle-group";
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
import {
  findSoonestRefill,
  hasHttpQuotaMeter,
  httpQuotaSubtitle,
  isHttpWindowTight,
  isPoolTight,
  isWindowTight,
  orderPoolWindows,
  paceDeltaPercent,
  parseHttpQuotaLabel,
  poolAccountReadiness,
  poolHealthTone,
  primaryPoolWindow,
  shouldShowRowRefreshAge,
  type HttpQuotaAccountItem,
  type HttpQuotaWindow,
  type LimitHealthTone,
} from "./usageLimitsSummary";

type LimitsFilterMode = "all" | "tight";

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

const HEALTH_DOT_CLASS: Record<LimitHealthTone, string> = {
  exhausted: "bg-destructive",
  tight: "bg-warning",
  ahead: "bg-warning",
  healthy: "bg-success",
};

const HEALTH_VALUE_CLASS: Record<LimitHealthTone, string> = {
  exhausted: "text-destructive",
  tight: "text-warning-foreground",
  ahead: "text-foreground",
  healthy: "text-foreground",
};

function PacePill({
  remaining,
  pace,
}: {
  readonly remaining: number;
  readonly pace: LimitPace | null;
}) {
  const gt = useGT();
  if (remaining <= 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-destructive/12 px-2 py-0.5 text-2xs font-medium text-destructive">
        {gt`Exhausted`}
      </span>
    );
  }
  if (pace === "ahead") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-2xs font-medium text-warning-foreground">
        {gt`Ahead of pace`}
      </span>
    );
  }
  if (pace === "under") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success/12 px-2 py-0.5 text-2xs font-medium text-success-foreground">
        {gt`Under pace`}
      </span>
    );
  }
  if (pace === "on") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
        {gt`On pace`}
      </span>
    );
  }
  return null;
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3">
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
  const delta = paceDeltaPercent(remaining, timeLeft);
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
            {resetsIn ? `, ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt`Even pace`}>
            <span>
              {showUsed
                ? gt`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`
                : gt`${{ timeLeft }}% left by now`}
            </span>
            {delta !== null && Math.abs(delta) >= 3 ? (
              <span
                className={cn(
                  "block text-2xs",
                  delta > 0 ? "text-warning-foreground" : "text-success-foreground",
                )}
              >
                {delta > 0
                  ? gt`${{ delta }}% ahead of even pace`
                  : gt`${{ delta: Math.abs(delta) }}% headroom vs pace`}
              </span>
            ) : null}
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
  const exhausted = remaining <= 0;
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
            className={cn(
              "relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start ring-1 ring-inset ring-foreground/6 transition-shadow outline-none hover:ring-foreground/20 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-foreground/30 @xl/pool:h-7",
              exhausted && !showUsed && "bg-destructive/8 ring-destructive/20",
            )}
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          <div
            aria-hidden
            className="absolute inset-y-0 left-0 overflow-hidden rounded-md"
            style={{ width: `${displayed}%` }}
          >
            <div
              className={cn(
                "absolute inset-0",
                exhausted && showUsed ? "bg-destructive/30" : "opacity-38",
              )}
              style={exhausted && showUsed ? undefined : { backgroundColor: color }}
            />
            {showUsed && showRefillHatch && displayed > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-22"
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
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @xl/pool:hidden"
        >
          {index}
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @xl/pool:flex">
          {showAccountName ? (
            <AccountName
              account={account}
              className="min-w-0 truncate font-medium text-foreground"
            />
          ) : null}
          {showAccountName ? (
            <span
              className={cn(
                "shrink-0 font-semibold tabular-nums",
                exhausted ? "text-destructive" : "text-foreground",
              )}
            >
              {displayed}%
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
                      ,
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
      <LegendChip payload={payload} color={color} now={now} index={index} />
    </>
  );
}

function LegendChip({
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
      render={
        <button
          type="button"
          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-0.5 text-2xs transition-colors hover:bg-muted/60 @xl/pool:hidden"
        />
      }
    >
      <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt`Segment`} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span
        className={cn(
          "shrink-0 font-semibold tabular-nums",
          remaining <= 0 ? "text-destructive" : "text-foreground",
        )}
      >
        {usageLimitDisplayPercent(remaining, showUsed)}%
      </span>
      {resetsIn ? (
        <span className="shrink-0 text-muted-foreground tabular-nums">{resetsIn}</span>
      ) : null}
      {credits ? (
        <>
          <span
            aria-hidden
            className="inline-flex items-center gap-0.5 font-semibold text-foreground tabular-nums"
          >
            <TicketIcon className="size-2.5" aria-hidden />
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
        className="grid gap-1"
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
              className="flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @xl/pool:h-7 @xl/pool:justify-start @xl/pool:px-2 @xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                className="hidden min-w-0 truncate @xl/pool:inline-flex"
              />
              {gt`$0 cap`}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function PoolWindowRow({
  pool,
  color,
  now,
  isPrimary,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly isPrimary: boolean;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const tone = poolHealthTone(pool.remainingPercent, pool.pace);
  const displayed = usageLimitDisplayPercent(pool.remainingPercent, showUsed);
  const singleMember = pool.columns.length === 1 ? pool.members[0] : undefined;
  const singleResetsIn = singleMember ? formatResetsIn(singleMember.window, now, m) : null;

  return (
    <div
      data-limit-window={pool.kind}
      className={cn(
        "grid items-center gap-x-4 gap-y-1.5 px-3.5 py-2 md:grid-cols-[14.5rem_minmax(0,1fr)]",
        isPrimary && "bg-background/40",
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-baseline gap-2">
          {label !== null ? (
            <span
              className={cn(
                "min-w-0 truncate text-xs",
                isPrimary ? "font-semibold text-foreground" : "font-medium text-muted-foreground",
              )}
            >
              {label ?? pool.label}
            </span>
          ) : null}
          <span className="ms-auto flex shrink-0 items-baseline gap-1.5 tabular-nums">
            <span
              className={cn(
                "font-semibold leading-none",
                isPrimary ? "text-lg" : "text-sm",
                HEALTH_VALUE_CLASS[tone],
              )}
            >
              {displayed}%
            </span>
            <span className="text-2xs text-muted-foreground">
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </div>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-2xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : singleResetsIn ? (
          <span className="text-2xs text-muted-foreground tabular-nums">{singleResetsIn}</span>
        ) : null}
      </div>
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="text-2xs text-muted-foreground md:col-span-2">{description}</p>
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
    <div
      role="status"
      data-limits-attention-target
      className="flex flex-col gap-1 border-b border-warning/25 bg-warning-surface px-3.5 py-2 text-xs"
    >
      <span className="font-medium text-warning-foreground">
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
            className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5"
          >
            <span className="min-w-0 break-words font-medium text-foreground">
              {environmentLabel ? environmentLabel + " / " : ""}
              {provider.displayName?.trim() || provider.instanceId}
            </span>
            <span className="min-w-0 flex-1 basis-40 break-words text-muted-foreground">
              {message}
            </span>
            <Link
              className="shrink-0 font-medium text-foreground underline underline-offset-4"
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
  const refreshedMs = breakdown?.lastRefreshedAt
    ? Date.parse(breakdown.lastRefreshedAt)
    : Number.NaN;
  const refreshedLabel = Number.isFinite(refreshedMs)
    ? gt`Refreshed ${{ age: formatDuration(Math.max(0, now - refreshedMs), m) }} ago`
    : null;
  const headerWindow = breakdown?.window ?? "7d";
  const totalsSummary =
    breakdown && (breakdown.totalTokens > 0 || breakdown.totalCostUsd > 0)
      ? [
          breakdown.totalTokens > 0 ? formatTokens(breakdown.totalTokens, locale) : null,
          breakdown.totalCostUsd > 0 ? formatUsd(breakdown.totalCostUsd, locale) : null,
        ]
          .filter(Boolean)
          .join(", ")
      : null;

  if (models.length === 0) {
    return (
      <div
        data-pool-model-breakdown={String(driver)}
        className="flex flex-wrap items-baseline justify-between gap-2 border-t border-border/45 bg-muted/15 px-3.5 py-1.5 text-2xs text-muted-foreground"
      >
        <span>
          <span className="font-medium">{gt`Models (${{ window: headerWindow }})`}</span>{" "}
          <T>No per-model data</T>
          {breakdown?.note ? ` (${breakdown.note})` : ""}
        </span>
        {refreshedLabel ? <span className="tabular-nums">{refreshedLabel}</span> : null}
      </div>
    );
  }

  return (
    <div
      data-pool-model-breakdown={String(driver)}
      className="flex flex-col gap-1.5 border-t border-border/45 bg-muted/15 px-3.5 py-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-2xs">
        <span className="flex flex-wrap items-baseline gap-2">
          <span className="font-medium text-muted-foreground">
            {gt`Models (${{ window: headerWindow }})`}
          </span>
          {totalsSummary ? (
            <span className="text-muted-foreground/85 tabular-nums">{totalsSummary}</span>
          ) : null}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {refreshedLabel ?? gt`No timestamp`}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-x-5 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
        {visibleModels.map((model) => (
          <div
            key={model.id}
            className="grid items-center gap-x-2 text-2xs grid-cols-[minmax(0,1fr)_3.25rem_auto]"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-foreground">{model.id}</span>
              {model.scope ? (
                <span className="shrink-0 rounded-sm bg-muted px-1 py-px text-3xs font-medium text-muted-foreground">
                  {model.scope}
                </span>
              ) : null}
            </span>
            <div
              aria-hidden
              className="h-1.5 min-w-0 overflow-hidden rounded-full bg-muted-foreground/12"
            >
              <div
                className="h-full rounded-full opacity-65"
                style={{
                  width: `${Math.max(0, Math.min(100, model.sharePercent))}%`,
                  backgroundColor: color,
                }}
              />
            </div>
            <span className="flex shrink-0 items-baseline justify-end gap-1.5 text-end whitespace-nowrap text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground">
                {model.sharePercent.toFixed(
                  model.sharePercent >= 10 || model.sharePercent === 0 ? 0 : 1,
                )}
                %
              </span>
              <span>{formatTokens(model.tokens, locale)}</span>
              {model.costUsd > 0 ? <span>{formatUsd(model.costUsd, locale)}</span> : null}
            </span>
          </div>
        ))}
      </div>
      {models.length > COMPACT_MODEL_ROWS ? (
        <div>
          <Button
            type="button"
            size="micro"
            variant="ghost-muted"
            className="-ms-1.5"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? gt`Show top ${{ count: COMPACT_MODEL_ROWS }}`
              : gt`Show all ${{ total: models.length }} models (${{ hidden: hiddenCount }} more)`}
          </Button>
        </div>
      ) : null}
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
  filterMode,
}: {
  readonly missing: readonly MissingReading[];
  readonly pool: LimitPool;
  readonly now: number;
  readonly links: readonly ExternalUsageLink[];
  readonly modelBreakdown?: HttpPoolModelBreakdown | undefined;
  readonly filterMode: LimitsFilterMode;
}) {
  const gt = useGT();
  const color = barColor(pool.driver);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const allWindows = orderPoolWindows(displayLimitWindows(pool));
  const windows =
    filterMode === "tight"
      ? (() => {
          const tight = allWindows.filter(isWindowTight);
          return tight.length > 0 ? tight : allWindows;
        })()
      : allWindows;
  const primary = allWindows[0];
  const readiness = primary && pool.accounts.length > 1 ? poolAccountReadiness(primary) : null;
  const m = useMessages();

  return (
    <section
      data-pool-card={String(pool.driver)}
      className="overflow-hidden rounded-xl border border-border/70 bg-card/35"
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border/50 bg-muted/20 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <ProviderInstanceIcon
              driverKind={pool.driver}
              displayName={label}
              indicatorBackground="var(--background)"
              className="size-4.5"
              iconClassName="size-3.5 text-foreground/85"
            />
            {label}
          </h2>
          {links.map((link) => (
            <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
          ))}
        </div>
        {readiness ? (
          <span
            className={cn(
              "rounded-full px-2 py-0.5 text-2xs font-medium tabular-nums",
              readiness.ready === 0
                ? "bg-destructive/12 text-destructive"
                : readiness.ready < readiness.total
                  ? "bg-warning-surface text-warning-foreground"
                  : "bg-muted text-muted-foreground",
            )}
          >
            {gt`${{ ready: readiness.ready }}/${{ total: readiness.total }} ready`}
          </span>
        ) : null}
        <div className="ms-auto flex items-center gap-2">
          {primary ? <PacePill remaining={primary.remainingPercent} pace={primary.pace} /> : null}
        </div>
      </header>
      <MissingAccounts rows={missing} reporting={pool.accounts.length} />
      {windows.length > 0 ? (
        <div className="divide-y divide-border/40">
          {windows.map((window, idx) => {
            const details =
              pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
            return (
              <PoolWindowRow
                key={`${window.kind}:${window.id}`}
                pool={window}
                color={color}
                now={now}
                isPrimary={idx === 0}
                label={details?.label}
                description={details?.description}
              />
            );
          })}
        </div>
      ) : null}
      <PoolModelBreakdownStrip
        driver={pool.driver}
        color={color}
        breakdown={modelBreakdown}
        now={now}
      />
    </section>
  );
}

function HttpQuotaMeterCell({
  window,
  sourceCheckedAt,
  now,
  showUsed,
  twoColumn = true,
}: {
  readonly window: HttpQuotaWindow;
  readonly sourceCheckedAt: string;
  readonly now: number;
  readonly showUsed: boolean;
  readonly twoColumn?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const reset = formatResetsIn(window, now, m);
  const value = usageLimitDisplayPercent(remaining, showUsed);
  const hasMeter = hasHttpQuotaMeter(window);
  const basisText =
    window.valueText ?? (showUsed ? gt`${{ used: value }}% used` : gt`${{ remaining }}% left`);
  const rawRefreshed =
    window.lastRefreshedAt ??
    (window.status === "live" || window.status == null ? sourceCheckedAt : undefined);
  const refreshedMs = rawRefreshed ? Date.parse(rawRefreshed) : Number.NaN;
  const showAge = shouldShowRowRefreshAge(window, sourceCheckedAt);
  const refreshedAge =
    showAge && Number.isFinite(refreshedMs)
      ? gt`Refreshed ${{ age: formatDuration(Math.max(0, now - refreshedMs), m) }} ago`
      : showAge
        ? gt`Never refreshed`
        : null;
  const parsed = parseHttpQuotaLabel(window);
  const subtitle = httpQuotaSubtitle(window, parsed, Number.isFinite(refreshedMs));
  const statusBadge = window.status && window.status !== "live" ? window.status : null;
  const exhausted = hasMeter && remaining <= 0;
  const tight = hasMeter && remaining > 0 && remaining <= 20;
  const barToneClass =
    window.status === "stale"
      ? "bg-warning/75"
      : window.status === "observed"
        ? "bg-primary/45"
        : exhausted
          ? "bg-destructive/75"
          : tight
            ? "bg-warning/80"
            : "bg-primary/65";
  const trailingMeta = [reset, refreshedAge].filter(Boolean).join(", ");

  return (
    <div
      className={cn(
        "flex flex-col gap-1 border-b border-border/40 px-3 py-2 text-xs",
        twoColumn && "md:odd:border-e md:odd:border-border/40",
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="truncate font-medium text-foreground">{parsed.primary}</span>
          {parsed.detail ? (
            <span className="truncate text-2xs text-muted-foreground">{parsed.detail}</span>
          ) : null}
          {statusBadge ? (
            <span
              className={cn(
                "shrink-0 rounded-sm px-1 py-px text-3xs font-medium uppercase tracking-wide",
                statusBadge === "unreachable"
                  ? "bg-destructive/12 text-destructive"
                  : statusBadge === "stale"
                    ? "bg-warning-surface text-warning-foreground"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {statusBadge}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "shrink-0 font-semibold whitespace-nowrap tabular-nums",
            exhausted ? "text-destructive" : tight ? "text-warning-foreground" : "text-foreground",
          )}
        >
          {basisText}
        </span>
      </div>
      {hasMeter ? (
        <div className="flex items-center gap-2.5">
          <div
            role="meter"
            aria-label={parsed.detail ? `${parsed.primary} (${parsed.detail})` : parsed.primary}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={value}
            aria-valuetext={basisText}
            className={cn(
              "h-1.5 min-w-0 flex-1 overflow-hidden rounded-full",
              exhausted && !showUsed ? "bg-destructive/15" : "bg-muted-foreground/12",
            )}
          >
            <div
              aria-hidden
              className={cn("h-full rounded-full", barToneClass)}
              style={{ width: `${value}%` }}
            />
          </div>
          {trailingMeta ? (
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
              {trailingMeta}
            </span>
          ) : null}
        </div>
      ) : trailingMeta ? (
        <span className="text-2xs text-muted-foreground tabular-nums">{trailingMeta}</span>
      ) : null}
      {subtitle ? (
        <span className="truncate text-2xs text-muted-foreground">{subtitle}</span>
      ) : null}
    </div>
  );
}

function HttpQuotaWalletChip({ window }: { readonly window: HttpQuotaWindow }) {
  const gt = useGT();
  const parsed = parseHttpQuotaLabel(window);
  const valueText = window.valueText ?? gt`Tracked`;

  return (
    <div className="inline-flex max-w-full items-baseline gap-1.5 rounded-lg border border-border/60 bg-background/70 px-2.5 py-1 text-xs">
      <span className="truncate font-medium text-foreground">{parsed.primary}</span>
      {parsed.detail ? (
        <span className="hidden truncate text-2xs text-muted-foreground sm:inline">
          {parsed.detail}
        </span>
      ) : null}
      {window.status === "observed" ? (
        <span className="rounded-sm bg-muted px-1 py-px text-3xs font-medium uppercase text-muted-foreground">
          {gt`obs`}
        </span>
      ) : null}
      <span className="shrink-0 font-semibold text-foreground tabular-nums">{valueText}</span>
    </div>
  );
}

function HttpQuotaCategoryCard({
  account,
  windows,
  sourceCheckedAt,
  now,
  showUsed,
}: {
  readonly account: HttpQuotaAccountItem;
  readonly windows: readonly HttpQuotaWindow[];
  readonly sourceCheckedAt: string;
  readonly now: number;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const [collapsed, setCollapsed] = useState(false);
  if (windows.length === 0) return null;

  const metered = windows.filter(hasHttpQuotaMeter);
  const wallets = windows.filter((window) => !hasHttpQuotaMeter(window));
  const exhaustedCount = metered.filter((window) => remainingPercent(window) <= 0).length;
  const lowCount = metered.filter((window) => {
    const rem = remainingPercent(window);
    return rem > 0 && rem <= 20;
  }).length;

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-card/25">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 border-b border-border/50 bg-muted/20 px-3 py-2 text-start transition-colors hover:bg-muted/35"
      >
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
          aria-hidden
        />
        <h3 className="text-xs font-semibold text-foreground">{account.label}</h3>
        <span className="rounded-full bg-muted px-1.5 py-px text-3xs font-medium text-muted-foreground tabular-nums">
          {windows.length}
        </span>
        <span className="ms-auto flex items-center gap-1.5 tabular-nums">
          {exhaustedCount > 0 ? (
            <span className="rounded-full bg-destructive/12 px-1.5 py-px text-3xs font-medium text-destructive">
              {gt`${{ count: exhaustedCount }} at 0%`}
            </span>
          ) : null}
          {lowCount > 0 ? (
            <span className="rounded-full bg-warning-surface px-1.5 py-px text-3xs font-medium text-warning-foreground">
              {gt`${{ count: lowCount }} low`}
            </span>
          ) : null}
        </span>
      </button>
      {collapsed ? null : (
        <>
          {metered.length > 0 ? (
            <div className={cn("grid grid-cols-1", metered.length > 1 && "md:grid-cols-2")}>
              {metered.map((window) => (
                <HttpQuotaMeterCell
                  key={httpQuotaWindowKey(window)}
                  window={window}
                  sourceCheckedAt={sourceCheckedAt}
                  now={now}
                  showUsed={showUsed}
                  twoColumn={metered.length > 1}
                />
              ))}
            </div>
          ) : null}
          {wallets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 bg-muted/10 px-3 py-2">
              {wallets.map((window) => (
                <HttpQuotaWalletChip key={httpQuotaWindowKey(window)} window={window} />
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function httpQuotaWindowKey(window: HttpQuotaWindow): string {
  return `${window.id}:${window.sourceName ?? ""}:${window.accountLabel ?? ""}:${window.label}`;
}

function CollapsibleUnmeasuredCard({
  windows,
  sourceCheckedAt,
  now,
  showUsed,
}: {
  readonly windows: readonly HttpQuotaWindow[];
  readonly sourceCheckedAt: string;
  readonly now: number;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (windows.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-card/20">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-start text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/25 hover:text-foreground"
      >
        <ChevronDownIcon
          className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")}
          aria-hidden
        />
        <span>{gt`Unmeasured & no limit API (${{ count: windows.length }})`}</span>
      </button>
      {expanded ? (
        <div
          className={cn(
            "grid grid-cols-1 border-t border-border/45",
            windows.length > 1 && "md:grid-cols-2",
          )}
        >
          {windows.map((window) => (
            <HttpQuotaMeterCell
              key={httpQuotaWindowKey(window)}
              window={window}
              sourceCheckedAt={sourceCheckedAt}
              now={now}
              showUsed={showUsed}
              twoColumn={windows.length > 1}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function summarizeHttpSourceCounts(source: ReturnType<typeof collectHttpQuotaSources>[number]) {
  const counts = {
    live: 0,
    observed: 0,
    estimated: 0,
    stale: 0,
    unreachable: 0,
    unknown: 0,
    total: 0,
  };
  for (const account of source.quotaAccounts ?? []) {
    for (const window of account.windows) {
      counts.total += 1;
      const status = window.status ?? "live";
      if (status in counts) counts[status as keyof typeof counts] += 1;
    }
  }
  return counts;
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

const ESTATE_ACCOUNT_RANK: Record<string, number> = {
  "estate-tools": 0,
  "estate-media": 1,
  "estate-cloud": 2,
  "estate-api": 3,
  "estate-attention": 4,
};

function matchesQuotaSearch(window: HttpQuotaWindow, query: string): boolean {
  if (!query) return true;
  const hay =
    `${window.label} ${window.window ?? ""} ${window.valueText ?? ""} ${window.reason ?? ""} ${window.accountLabel ?? ""}`.toLowerCase();
  return hay.includes(query);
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
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [filterMode, setFilterMode] = useState<LimitsFilterMode>("all");
  const [quotaQuery, setQuotaQuery] = useState("");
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

  const soonestRefill = findSoonestRefill(rankedPools, now);
  let totalPoolAccounts = 0;
  let readyPoolAccounts = 0;
  let hasMultiAccountPool = false;
  let tightPoolCount = 0;
  for (const pool of rankedPools) {
    if (pool.accounts.length > 1) hasMultiAccountPool = true;
    const primary = primaryPoolWindow(pool);
    if (primary) {
      const readiness = poolAccountReadiness(primary);
      totalPoolAccounts += readiness.total;
      readyPoolAccounts += readiness.ready;
    }
    if (isPoolTight(pool) || (missing.get(pool.driver)?.length ?? 0) > 0) {
      tightPoolCount += 1;
    }
  }

  let missingCount = 0;
  for (const rows of missing.values()) missingCount += rows.length;
  let attentionHttpCount = 0;
  let tightHttpCount = 0;
  for (const source of quotaSources) {
    if (source.error) attentionHttpCount += 1;
    for (const account of source.quotaAccounts ?? []) {
      for (const window of account.windows) {
        if (window.status === "unreachable" || window.status === "stale") attentionHttpCount += 1;
        if (isHttpWindowTight(window)) tightHttpCount += 1;
      }
    }
  }
  const attentionCount = missingCount + attentionHttpCount;
  const totalTightCount = tightPoolCount + tightHttpCount;

  const visiblePools =
    filterMode === "tight"
      ? rankedPools.filter(
          (pool) => isPoolTight(pool) || (missing.get(pool.driver)?.length ?? 0) > 0,
        )
      : rankedPools;

  const normalizedQuery = quotaQuery.trim().toLowerCase();

  const scrollToSelector = (selector: string) => {
    const target = containerRef.current?.querySelector(selector);
    if (target instanceof HTMLElement && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  const hasContent =
    rankedPools.length > 0 ||
    notices.length > 0 ||
    externalLinks.length > 0 ||
    quotaSources.length > 0;

  return (
    <div ref={containerRef} className="flex flex-col gap-4">
      {!hasContent ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}

      {hasContent ? (
        <div
          data-limits-overview
          className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card/50 px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            {rankedPools.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {rankedPools.map((pool) => {
                  const primary = primaryPoolWindow(pool);
                  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
                  const missingForPool = missing.get(pool.driver)?.length ?? 0;
                  const tone: LimitHealthTone = primary
                    ? poolHealthTone(primary.remainingPercent, primary.pace)
                    : missingForPool > 0
                      ? "tight"
                      : "healthy";
                  const pct = primary
                    ? usageLimitDisplayPercent(primary.remainingPercent, showUsed)
                    : null;
                  return (
                    <button
                      key={pool.driver}
                      type="button"
                      aria-label={gt`Jump to ${{ label }}`}
                      onClick={() => scrollToSelector(`[data-pool-card="${String(pool.driver)}"]`)}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 bg-background/70 px-2 py-1 text-xs transition-colors hover:bg-muted/60"
                    >
                      <span
                        aria-hidden
                        className={cn("size-1.5 shrink-0 rounded-full", HEALTH_DOT_CLASS[tone])}
                      />
                      <ProviderInstanceIcon
                        driverKind={pool.driver}
                        displayName={label}
                        indicatorBackground="var(--background)"
                        className="size-3.5"
                        iconClassName="size-3 text-foreground/85"
                      />
                      <span className="font-medium text-foreground">{label}</span>
                      {pct !== null ? (
                        <span
                          aria-hidden
                          className={cn("font-semibold tabular-nums", HEALTH_VALUE_CLASS[tone])}
                        >
                          {pct}%
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="ms-auto flex shrink-0 flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label={gt`Filter limits`}
                variant="segmented"
                value={[filterMode]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "all" || value === "tight") setFilterMode(value);
                }}
              >
                <Toggle value="all">{gt`All`}</Toggle>
                <Toggle value="tight">
                  {totalTightCount > 0 ? gt`Tight (${{ count: totalTightCount }})` : gt`Tight`}
                </Toggle>
              </ToggleGroup>
              <ToggleGroup
                aria-label={gt`Percentage display`}
                variant="segmented"
                value={[showUsed ? "used" : "left"]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "left" || value === "used") {
                    void updateClientSettings({ usageLimitsShowUsed: value === "used" });
                  }
                }}
              >
                <Toggle value="left">{gt`Left`}</Toggle>
                <Toggle value="used">{gt`Used`}</Toggle>
              </ToggleGroup>
            </div>
          </div>

          {soonestRefill || hasMultiAccountPool || attentionCount > 0 ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/45 pt-2 text-xs text-muted-foreground">
              {soonestRefill ? (
                <span className="tabular-nums">
                  {gt`Next refill`}:{" "}
                  <span className="font-medium text-foreground">
                    {providerClients.get(soonestRefill.driver)?.label ??
                      String(soonestRefill.driver)}{" "}
                    {soonestRefill.windowLabel}
                  </span>{" "}
                  <span className="font-semibold text-foreground">
                    +{soonestRefill.restoresPercent}%
                  </span>{" "}
                  {gt`in ${{ duration: formatDuration(soonestRefill.at - now, m) }}`}
                </span>
              ) : null}
              {hasMultiAccountPool && totalPoolAccounts > 0 ? (
                <span className="tabular-nums">
                  {gt`${{ ready: readyPoolAccounts }} of ${{ total: totalPoolAccounts }} accounts ready`}
                </span>
              ) : null}
              {attentionCount > 0 ? (
                <button
                  type="button"
                  onClick={() => scrollToSelector("[data-limits-attention-target]")}
                  className="ms-auto inline-flex cursor-pointer items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-2xs font-medium text-warning-foreground transition-colors hover:bg-warning/20"
                >
                  <AlertTriangleIcon className="size-3" aria-hidden />
                  {gt`${{ count: attentionCount }} need attention`}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <SegmentPopoverContext value={segmentPopover}>
        <div data-limits-section="pools" className="flex flex-col gap-3 empty:hidden">
          {filterMode === "tight" && rankedPools.length > 0 && visiblePools.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-3 text-xs text-muted-foreground">
              <T>All subscription pools have healthy headroom.</T>
            </p>
          ) : null}
          {visiblePools.map((pool) => (
            <Fragment key={pool.driver}>
              <PoolSection
                missing={missing.get(pool.driver) ?? []}
                pool={pool}
                now={now}
                links={externalLinks.filter((link) => link.driver === pool.driver)}
                modelBreakdown={modelBreakdowns.get(String(pool.driver))}
                filterMode={filterMode}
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
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 px-3.5 py-2.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-0.5">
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
        const counts = summarizeHttpSourceCounts(source);
        const showSearch = counts.total > 10;
        const sortedAccounts = [...(source.quotaAccounts ?? [])].sort(
          (a, b) => (ESTATE_ACCOUNT_RANK[a.id] ?? -1) - (ESTATE_ACCOUNT_RANK[b.id] ?? -1),
        );

        return (
          <section
            key={source.key}
            data-limits-section="api-sources"
            className="flex flex-col gap-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">{source.label}</h2>
              <div className="flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
                {counts.live > 0 ? (
                  <span className="rounded-full bg-success/12 px-2 py-0.5 font-medium text-success-foreground">
                    {gt`${{ count: counts.live }} live`}
                  </span>
                ) : null}
                {counts.observed > 0 ? (
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground">
                    {gt`${{ count: counts.observed }} observed`}
                  </span>
                ) : null}
                {counts.stale > 0 ? (
                  <span className="rounded-full bg-warning-surface px-2 py-0.5 font-medium text-warning-foreground">
                    {gt`${{ count: counts.stale }} stale`}
                  </span>
                ) : null}
                {counts.unreachable > 0 ? (
                  <span className="rounded-full bg-destructive/12 px-2 py-0.5 font-medium text-destructive">
                    {gt`${{ count: counts.unreachable }} unreachable`}
                  </span>
                ) : null}
                {counts.estimated > 0 ? (
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground">
                    {gt`${{ count: counts.estimated }} estimated`}
                  </span>
                ) : null}
                {counts.unknown > 0 ? (
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground">
                    {gt`${{ count: counts.unknown }} unknown`}
                  </span>
                ) : null}
              </div>
              <div className="ms-auto flex items-center gap-2.5">
                {showSearch ? (
                  <label className="relative flex items-center">
                    <SearchIcon
                      className="pointer-events-none absolute start-2 size-3 text-muted-foreground"
                      aria-hidden
                    />
                    <input
                      type="search"
                      value={quotaQuery}
                      onChange={(event) => setQuotaQuery(event.target.value)}
                      placeholder={gt`Filter services…`}
                      aria-label={gt`Filter quota services`}
                      className="h-7 w-40 rounded-lg border border-border/70 bg-background/80 ps-7 pe-6 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none sm:w-48"
                    />
                    {quotaQuery ? (
                      <button
                        type="button"
                        aria-label={gt`Clear filter`}
                        onClick={() => setQuotaQuery("")}
                        className="absolute end-1.5 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <XIcon className="size-3" aria-hidden />
                      </button>
                    ) : null}
                  </label>
                ) : null}
                <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                  {Number.isFinite(Date.parse(source.checkedAt))
                    ? gt`Checked ${{
                        age: formatDuration(Math.max(0, now - Date.parse(source.checkedAt)), m),
                      }} ago`
                    : gt`Never checked`}
                </span>
              </div>
            </div>

            {source.error ? (
              <Alert variant="warning" controlAlignment="first-line" data-limits-attention-target>
                <AlertTriangleIcon />
                <AlertTitle className="break-words">
                  {gt`${{ label: source.label }}: unreachable (${{ error: source.error }})`}
                </AlertTitle>
              </Alert>
            ) : null}

            {sortedAccounts.map((account) => {
              const filteredWindows = account.windows.filter(
                (window) =>
                  matchesQuotaSearch(window, normalizedQuery) &&
                  (filterMode === "all" || isHttpWindowTight(window)),
              );

              if (account.id === "estate-attention") {
                const unreachable = filteredWindows.filter((w) => w.status === "unreachable");
                const stale = filteredWindows.filter((w) => w.status === "stale");
                const other = filteredWindows.filter(
                  (w) => w.status !== "unreachable" && w.status !== "stale",
                );
                if (unreachable.length === 0 && stale.length === 0 && other.length === 0) {
                  return null;
                }
                return (
                  <div key={account.id} className="flex flex-col gap-2.5">
                    {unreachable.length > 0 ? (
                      <div
                        data-limits-attention-target
                        className="overflow-hidden rounded-xl border border-destructive/30 bg-destructive/5"
                      >
                        <h3 className="border-b border-destructive/20 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-destructive">
                          {gt`Unreachable (${{ count: unreachable.length }})`}
                        </h3>
                        <div
                          className={cn(
                            "grid grid-cols-1",
                            unreachable.length > 1 && "md:grid-cols-2",
                          )}
                        >
                          {unreachable.map((window) => (
                            <HttpQuotaMeterCell
                              key={httpQuotaWindowKey(window)}
                              window={window}
                              sourceCheckedAt={source.checkedAt}
                              now={now}
                              showUsed={showUsed}
                              twoColumn={unreachable.length > 1}
                            />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {stale.length > 0 ? (
                      <div
                        data-limits-attention-target
                        className="overflow-hidden rounded-xl border border-warning/30 bg-warning-surface"
                      >
                        <h3 className="border-b border-warning/25 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-warning-foreground">
                          {gt`Stale (${{ count: stale.length }})`}
                        </h3>
                        <div
                          className={cn("grid grid-cols-1", stale.length > 1 && "md:grid-cols-2")}
                        >
                          {stale.map((window) => (
                            <HttpQuotaMeterCell
                              key={httpQuotaWindowKey(window)}
                              window={window}
                              sourceCheckedAt={source.checkedAt}
                              now={now}
                              showUsed={showUsed}
                              twoColumn={stale.length > 1}
                            />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {other.length > 0 ? (
                      <CollapsibleUnmeasuredCard
                        windows={other}
                        sourceCheckedAt={source.checkedAt}
                        now={now}
                        showUsed={showUsed}
                      />
                    ) : null}
                  </div>
                );
              }

              const orderedWindows =
                account.id === "estate-tools" && usageScores.size > 0
                  ? [...filteredWindows].sort((a, b) => {
                      const da = driverHintForQuotaWindow(a);
                      const db = driverHintForQuotaWindow(b);
                      const sa = da
                        ? (usageScores.get(da) ?? { tokens: 0, cost: 0 })
                        : { tokens: 0, cost: 0 };
                      const sb = db
                        ? (usageScores.get(db) ?? { tokens: 0, cost: 0 })
                        : { tokens: 0, cost: 0 };
                      if (sb.tokens !== sa.tokens) return sb.tokens - sa.tokens;
                      if (sb.cost !== sa.cost) return sb.cost - sa.cost;
                      return (b.usedPercent ?? 0) - (a.usedPercent ?? 0);
                    })
                  : filteredWindows;

              return (
                <HttpQuotaCategoryCard
                  key={account.id}
                  account={account}
                  windows={orderedWindows}
                  sourceCheckedAt={source.checkedAt}
                  now={now}
                  showUsed={showUsed}
                />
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
    <Alert variant="warning" controlAlignment="first-line" data-limits-attention-target>
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
