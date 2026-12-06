import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ACCOUNT_KINDS, type SubscriptionAccountKind } from "@assistant/shared";
import {
  usageIndicatorState,
  usageLevel,
  type UsageIndicator,
  type UsageIndicatorWindow,
} from "@assistant/shared/usage";
import { useNow } from "../hooks/useNow.ts";
import { accountAcronyms } from "../lib/accountAcronyms.ts";
import { ProviderIcon } from "./common/ProviderIcon.tsx";
import {
  UsageCycleMeters,
  cycleReading,
  meterFill,
  type CycleReading,
} from "./common/UsageCycleMeters.tsx";
import { Skeleton } from "./common/load.tsx";
import { Button } from "./ui/button.tsx";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "./ui/hover-card.tsx";

/** An enabled subscription account the header meters. */
export interface HeaderUsageAccount {
  id: string;
  name: string;
  provider: SubscriptionAccountKind;
}

/**
 * @component HeaderUsageMeters
 * @purpose The desktop header's always-visible subscription usage: per account
 * its provider icon (plus initials when the provider has several accounts) and
 * two stacked micro meters, 5-hour over weekly. When the header is too narrow
 * for the bars, each account folds into a double ring (inner 5-hour, outer
 * weekly). Hovering or focusing it shows every account's full cycle rows;
 * clicking opens the Usage page.
 * @useWhen Only in `Topbar`, which exists on wide layouts only.
 * @avoidWhen Anywhere a person picks an account — the provider cards
 * (`UsageCycleMeters`) carry names and numbers there.
 * @intent Glanceable and quiet: no numbers in the bar itself (two percentages
 * per account read as noise, and one picked percentage misleads), the same
 * fill/colour/stale rules as the cards, and nothing that grows the bar. It
 * holds the `usage` topic AMBIENTLY, so being on every route does not multiply
 * provider fetches (`docs/usage.md`).
 * @related Topbar, common/UsageCycleMeters, lib/accountAcronyms.
 */
export function HeaderUsageMeters({
  accounts,
  indicators,
  onOpenUsage,
  dragRegion,
}: {
  /** Enabled subscription accounts, in the user's account order. */
  accounts: readonly HeaderUsageAccount[];
  /** The `usage` topic snapshot; null until it first arrives. */
  indicators: readonly UsageIndicator[] | null;
  onOpenUsage: () => void;
  /** The native shell drags the window by the bar's empty stretches. */
  dragRegion: boolean;
}) {
  const now = useNow(30_000);
  const byId = useMemo(
    () => new Map((indicators ?? []).map((item) => [item.profileId, item])),
    [indicators],
  );
  // An account that reports no plan limits (an API-key Claude login, signed-out
  // OpenAI credentials) has no meter to show; the Usage page says why.
  const shown = useMemo(
    () =>
      accounts.filter(
        (account) => byId.get(account.id)?.limitsAvailable !== false,
      ),
    [accounts, byId],
  );
  const labels = useMemo(() => accountAcronyms(shown), [shown]);

  // Fold to rings when the bars do not fit. The full form is measured from an
  // invisible copy, so the decision never depends on which form is on screen.
  const regionRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const region = regionRef.current;
    const measure = measureRef.current;
    if (!region || !measure) return;
    const update = () => setCompact(region.clientWidth < measure.scrollWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(region);
    observer.observe(measure);
    return () => observer.disconnect();
  }, []);

  const rows = shown.map((account) => ({
    account,
    label: labels.get(account.id) ?? "",
    indicator: byId.get(account.id),
  }));

  return (
    <div
      ref={regionRef}
      data-tauri-drag-region={dragRegion || undefined}
      // Bars give way to space (they fold); rings never clip an account — in
      // that form the stretch claims their width and the spacer and status
      // slot shrink instead.
      className={`relative flex flex-1 items-center justify-end ${compact ? "" : "min-w-0 overflow-hidden"}`}
    >
      <span
        ref={measureRef}
        aria-hidden
        className="pointer-events-none invisible absolute right-0 flex items-center gap-3 px-2"
      >
        {rows.map((row) => (
          <AccountGlyph key={row.account.id} {...row} now={now} form="bars" />
        ))}
      </span>
      {rows.length > 0 ? (
        <HoverCard>
          <HoverCardTrigger
            delay={250}
            render={
              <Button
                variant="ghost"
                size="sm"
                aria-label={summaryLabel(rows, now)}
                onClick={onOpenUsage}
                // No hover fill: the card opening is the feedback, and a
                // filled pill around the whole strip reads as a box. Keyboard
                // focus keeps the ring every header button shows.
                className="h-7 shrink-0 gap-3 px-2 hover:bg-transparent dark:hover:bg-transparent"
              />
            }
          >
            {rows.map((row) => (
              <AccountGlyph
                key={row.account.id}
                {...row}
                now={now}
                form={compact ? "rings" : "bars"}
              />
            ))}
          </HoverCardTrigger>
          {/* Flush with the strip's right edge (the primitive's default
              alignOffset nudges it inward), and clear of the bar's border. */}
          <HoverCardContent
            align="end"
            alignOffset={0}
            sideOffset={8}
            className="w-64"
          >
            <UsageDetails rows={rows} now={now} />
          </HoverCardContent>
        </HoverCard>
      ) : null}
    </div>
  );
}

interface AccountRow {
  account: HeaderUsageAccount;
  /** Initials telling it apart from same-provider accounts; empty when alone. */
  label: string;
  indicator: UsageIndicator | undefined;
}

function readings(
  indicator: UsageIndicator | undefined,
  now: number,
): { short: CycleReading; long: CycleReading; pending: boolean } {
  const state = indicator ? usageIndicatorState(indicator, now) : "unknown";
  const read = (window: UsageIndicatorWindow | null | undefined) =>
    cycleReading({ window, state, now });
  return {
    short: read(indicator?.short),
    long: read(indicator?.long),
    // No indicator yet means the topic snapshot has not landed: that IS pending.
    pending: indicator ? indicator.refreshing : true,
  };
}

function AccountGlyph({
  account,
  label,
  indicator,
  now,
  form,
}: AccountRow & { now: number; form: "bars" | "rings" }) {
  const { short, long, pending } = readings(indicator, now);
  return (
    <span className="flex items-center gap-1">
      <ProviderIcon
        provider={account.provider}
        size={14}
        className="shrink-0 text-muted-foreground"
      />
      {label ? (
        // `leading-none` centres the capitals on the icon and bars; the
        // default line box rides them high once the text scale grows.
        <span className="text-xs leading-none font-medium text-muted-foreground">
          {label}
        </span>
      ) : null}
      {form === "bars" ? (
        <span className="flex w-10 flex-col gap-0.5">
          <MiniBar reading={short} pending={pending} />
          <MiniBar reading={long} pending={pending} />
        </span>
      ) : (
        <MiniRings short={short} long={long} pending={pending} />
      )}
    </span>
  );
}

function MiniBar({
  reading,
  pending,
}: {
  reading: CycleReading;
  pending: boolean;
}) {
  return (
    <span className="block h-1 w-full overflow-hidden rounded-full bg-border">
      {reading.kind === "meter" ? (
        <span
          className={`block h-full rounded-full ${meterFill(reading.pct as number)} ${reading.stale ? "opacity-50" : ""}`}
          style={{ width: `${reading.pct as number}%` }}
        />
      ) : reading.kind === "unknown" && pending ? (
        <Skeleton as="span" className="block h-full w-full rounded-full" />
      ) : null}
    </span>
  );
}

/** Inner ring 5-hour, outer ring weekly; same fill rules as the bars. */
function MiniRings({
  short,
  long,
  pending,
}: {
  short: CycleReading;
  long: CycleReading;
  pending: boolean;
}) {
  // Nothing known and a fetch running: the shared shimmer at the rings' size.
  if (pending && short.kind === "unknown" && long.kind === "unknown")
    return (
      <Skeleton as="span" className="block size-4 shrink-0 rounded-full" />
    );
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4 shrink-0">
      <Ring radius={6.5} reading={long} />
      <Ring radius={3} reading={short} />
    </svg>
  );
}

function Ring({ radius, reading }: { radius: number; reading: CycleReading }) {
  return (
    <>
      <circle
        cx={8}
        cy={8}
        r={radius}
        fill="none"
        strokeWidth={2}
        className="stroke-border"
      />
      {reading.kind === "meter" && (reading.pct as number) > 0 ? (
        <circle
          cx={8}
          cy={8}
          r={radius}
          fill="none"
          strokeWidth={2}
          pathLength={100}
          strokeDasharray={`${reading.pct as number} 100`}
          transform="rotate(-90 8 8)"
          className={`${ringStroke(reading.pct as number)} ${reading.stale ? "opacity-50" : ""}`}
        />
      ) : null}
    </>
  );
}

/** `meterFill`'s thresholds, as a stroke. */
function ringStroke(pct: number): string {
  const level = usageLevel(pct);
  if (level === "critical") return "stroke-destructive";
  if (level === "warn") return "stroke-warning";
  return "stroke-primary";
}

function UsageDetails({
  rows,
  now,
}: {
  rows: readonly AccountRow[];
  now: number;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      {rows.map(({ account, label, indicator }) => (
        <div key={account.id} className="flex flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <ProviderIcon
              provider={account.provider}
              size={14}
              title={ACCOUNT_KINDS[account.provider].label}
              className="shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 truncate font-medium">
              {account.name}
            </span>
            {label ? (
              <span className="text-xs text-muted-foreground">{label}</span>
            ) : null}
          </span>
          <UsageCycleMeters indicator={indicator} now={now} />
        </div>
      ))}
      <span className="text-xs text-muted-foreground">
        Click for the Usage page.
      </span>
    </div>
  );
}

/**
 * The trigger's accessible name: the bar draws no text, so the numbers a
 * sighted user reads off the meters are spelled out here.
 */
function summaryLabel(rows: readonly AccountRow[], now: number): string {
  const describe = (reading: CycleReading, name: string) =>
    reading.kind === "meter"
      ? `${name} ${Math.round(reading.pct as number)}%${reading.stale ? " (stale)" : ""}`
      : reading.kind === "unknown"
        ? `${name} unknown`
        : null;
  const parts = rows.map(({ account, indicator }) => {
    const { short, long } = readings(indicator, now);
    const cycles = [describe(short, "5-hour"), describe(long, "weekly")]
      .filter(Boolean)
      .join(", ");
    const who = `${account.name} (${ACCOUNT_KINDS[account.provider].label})`;
    return cycles ? `${who}: ${cycles}` : who;
  });
  return `Subscription usage. ${parts.join("; ")}. Open the Usage page.`;
}
