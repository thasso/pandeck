import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  CredentialProfileProvider,
  ModelOption,
  ThinkingLevel,
} from "@assistant/shared";
import { ACCOUNT_KINDS, isSubscriptionAccountKind } from "@assistant/shared";
import type { UsageIndicator } from "@assistant/shared/usage";
import { ChevronDown, Sparkles } from "lucide-react";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { UsageCycleMeters } from "./UsageCycleMeters.tsx";
import { THINKING_LABELS } from "./ModelThinkingSelect.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Slider } from "../ui/slider.tsx";
import { Toggle } from "../ui/toggle.tsx";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group.tsx";

/**
 * The runtime quick-pick controls — "who runs this, on which model, thinking
 * how hard" — as one set of components, so every surface that asks that
 * question asks it the same way. They own the snap-scrolling, the selection
 * semantics (`listbox`/`option`), the scroll-into-view of the selected item and
 * the usage-meter slot; the callers own only what is offered and what happens
 * on a pick.
 *
 * Two surfaces use them today: the new-session landing
 * (`NewSessionQuickStart.tsx`) and the workflow start sheet
 * (`WorkflowRunStartSheet.tsx`).
 */

/** One provider account a runtime may run on, as the cards need it. */
export interface RuntimeAccount {
  /** Credential-profile id — the key usage indicators are keyed by too. */
  id: string;
  name: string;
  provider: CredentialProfileProvider;
}

/**
 * The provider-account row: one card per account, each carrying the brand icon,
 * the account NAME (several accounts share one provider, so the name is what
 * distinguishes them) and the fixed-height subscription-usage slot.
 *
 * Deliberately NO `aria-label` on a card: it would replace the computed name
 * and take the meter rows away from a screen reader (`docs/usage.md`).
 */
export function ProviderAccountRow({
  accounts,
  selectedId,
  usageIndicators,
  onSelect,
  automatic,
  label = "Provider",
  disabled = false,
}: {
  accounts: readonly RuntimeAccount[];
  selectedId: string | undefined;
  /**
   * Offer Automatic as the first card: no account is named, the server's
   * account router picks one when the run starts. The web workflow start sheet
   * deliberately omits it: people compare usage meters and pick each role's
   * account there. The server still routes unpinned roles from saved configs.
   */
  automatic?: {
    selected: boolean;
    onSelect: () => void;
    /** One muted line under the name, in the usage meters' slot. */
    detail: string;
  };
  /**
   * Subscription-usage indicators from the server cache (`docs/usage.md`), or
   * null while the first snapshot has not arrived. Cards render the same slot
   * either way, so nothing reflows when it does.
   */
  usageIndicators: UsageIndicator[] | null | undefined;
  onSelect: (accountId: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const usageByProfileId = useMemo(
    () =>
      new Map((usageIndicators ?? []).map((item) => [item.profileId, item])),
    [usageIndicators],
  );
  // Usage rows age on their own clock: a snapshot goes stale (and a window
  // rolls over) with nothing arriving from the server to say so.
  const now = useCoarseNow();

  return (
    <QuickRow
      label={label}
      scrollKey={`${automatic?.selected ? "automatic" : (selectedId ?? "")}:${accounts.length}`}
    >
      {automatic ? (
        <QuickPill
          selected={automatic.selected}
          disabled={disabled}
          title="Let Pandeck pick the account"
          onClick={automatic.onSelect}
          className={`w-52 ${QUICK_CARD}`}
        >
          <span className="flex w-full min-w-0 items-center gap-1.5">
            <Sparkles
              size={16}
              aria-hidden
              className={
                automatic.selected
                  ? "shrink-0 text-primary"
                  : "shrink-0 text-muted-foreground"
              }
            />
            <span className="min-w-0 flex-1 truncate">Automatic</span>
          </span>
          <span className="w-full text-xs whitespace-normal text-muted-foreground">
            {automatic.detail}
          </span>
        </QuickPill>
      ) : null}
      {accounts.map((account) => {
        const selected = account.id === selectedId;
        const providerLabel = ACCOUNT_KINDS[account.provider].label;
        return (
          <QuickPill
            key={account.id}
            selected={selected}
            disabled={disabled}
            title={`Use ${account.name} (${providerLabel})`}
            onClick={() => onSelect(account.id)}
            className={`w-52 ${QUICK_CARD}`}
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <ProviderIcon
                provider={account.provider}
                title={providerLabel}
                size={16}
                className={
                  selected
                    ? "shrink-0 text-primary"
                    : "shrink-0 text-muted-foreground"
                }
              />
              <span className="min-w-0 flex-1 truncate">{account.name}</span>
            </span>
            {isSubscriptionAccountKind(account.provider) ? (
              <UsageCycleMeters
                indicator={usageByProfileId.get(account.id)}
                now={now}
              />
            ) : (
              // An endpoint has no plan, so nothing is metered for it.
              <span className="w-full text-xs whitespace-normal text-muted-foreground">
                No plan limits
              </span>
            )}
          </QuickPill>
        );
      })}
    </QuickRow>
  );
}

/**
 * The model row: one pill per offered model, provider icon included. Exact
 * Claude versions (`versionOf`) get no pill of their own: the alias pill names
 * the version it runs, stays selected on a pinned one, and offers the versions
 * when pressed again (`VersionedModelPill`).
 */
export function ModelQuickRow<M extends ModelOption>({
  models,
  selected,
  onSelect,
  label = "Model",
  disabled = false,
}: {
  models: readonly M[];
  selected: M | undefined;
  onSelect: (model: M) => void;
  label?: string;
  disabled?: boolean;
}) {
  // A pinned version selects its alias's pill.
  const selectedKey = selected
    ? `${selected.provider}:${selected.versionOf ?? selected.id}`
    : undefined;
  return (
    <QuickRow label={label} scrollKey={`${selectedKey ?? ""}:${models.length}`}>
      <ToggleGroup
        value={selectedKey ? [selectedKey] : []}
        onValueChange={(values) => {
          const next = models.find(
            (m) => `${m.provider}:${m.id}` === values[0],
          );
          if (next) onSelect(next);
        }}
        variant="outline"
        disabled={disabled}
      >
        {models
          .filter((model) => !model.versionOf)
          .map((model) => {
            const key = `${model.provider}:${model.id}`;
            const isSelected = key === selectedKey;
            const versions = models.filter(
              (m) => m.versionOf === model.id && m.provider === model.provider,
            );
            return versions.length ? (
              <VersionedModelPill
                key={key}
                alias={model}
                versions={versions}
                selected={isSelected ? selected : undefined}
                onSelect={onSelect}
                disabled={disabled}
              />
            ) : (
              <ToggleGroupItem
                key={key}
                value={key}
                role="option"
                aria-selected={isSelected}
                data-quick-selected={isSelected || undefined}
                title={`Use ${model.name}`}
              >
                <ModelPillLabel model={model} selected={isSelected} />
              </ToggleGroupItem>
            );
          })}
      </ToggleGroup>
    </QuickRow>
  );
}

/**
 * An alias pill that also offers its exact versions: the first press selects
 * the alias like any pill, a press while selected opens the version menu. The
 * caret is there in both states, so selecting never changes the pill's width.
 */
function VersionedModelPill<M extends ModelOption>({
  alias,
  versions,
  selected,
  onSelect,
  disabled,
}: {
  alias: M;
  versions: readonly M[];
  /** The alias or the version of it that is selected, if either is. */
  selected: M | undefined;
  onSelect: (model: M) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isSelected = selected !== undefined;
  const pinned = selected?.versionOf ? selected : undefined;
  const runs = pinned?.name ?? alias.follows?.name;
  // The menu asks to open a frame after the press, when a quick tap has already
  // selected the pill, so what counts is the selection the press started on.
  const pressedSelected = useRef(false);
  const notePress = () => {
    pressedSelected.current = isSelected;
  };
  return (
    <DropdownMenu
      open={open}
      // Unselected, the press is the toggle's: it selects and opens nothing.
      onOpenChange={(next) => setOpen(next && pressedSelected.current)}
    >
      <DropdownMenuTrigger
        disabled={disabled}
        onPointerDownCapture={notePress}
        onKeyDownCapture={notePress}
        onClickCapture={notePress}
        render={
          <ToggleGroupItem
            value={`${alias.provider}:${alias.id}`}
            role="option"
            aria-selected={isSelected}
            data-quick-selected={isSelected || undefined}
            title={
              isSelected
                ? `Choose the ${alias.name} version`
                : `Use ${alias.name}${runs ? ` (runs ${runs})` : ""}`
            }
          />
        }
      >
        <ModelPillLabel model={alias} selected={isSelected} />
        {runs ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {versionNumber(runs)}
          </span>
        ) : null}
        <ChevronDown
          aria-hidden
          className={`size-3.5 ${isSelected ? "text-foreground" : "text-muted-foreground"}`}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-44">
        <DropdownMenuRadioGroup
          value={selected?.id ?? ""}
          onValueChange={(id: string) => {
            const next = [alias, ...versions].find((m) => m.id === id);
            if (next) onSelect(next);
          }}
        >
          <DropdownMenuRadioItem value={alias.id} closeOnClick>
            {alias.follows?.latest === false ? "Set in Settings" : "Latest"}
            {alias.follows ? (
              <span className="text-muted-foreground tabular-nums">
                {versionNumber(alias.follows.name)}
              </span>
            ) : null}
          </DropdownMenuRadioItem>
          {versions.map((version) => (
            <DropdownMenuRadioItem
              key={version.id}
              value={version.id}
              closeOnClick
              className="tabular-nums"
            >
              {versionNumber(version.name)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ModelPillLabel({
  model,
  selected,
}: {
  model: ModelOption;
  selected: boolean;
}) {
  return (
    <>
      <ProviderIcon
        provider={model.provider}
        size={13}
        className={
          selected ? "shrink-0 text-primary" : "shrink-0 text-muted-foreground"
        }
      />
      <span className="min-w-0 truncate">{model.name}</span>
    </>
  );
}

/** The number of a version name: `Opus-5.6` is `5.6`. */
function versionNumber(name: string): string {
  return name.slice(name.lastIndexOf("-") + 1);
}

/**
 * Discrete horizontal slider over the model's supported thinking levels, with
 * a tick per level and the selected level's label centered below (unless the
 * host states it in its own label).
 */
export function ThinkingSlider({
  levels,
  value,
  onChange,
  disabled = false,
  showValue = true,
}: {
  levels: readonly ThinkingLevel[];
  value: ThinkingLevel;
  onChange: (level: ThinkingLevel) => void;
  disabled?: boolean;
  /** Off where the host states the level itself (the row's label). */
  showValue?: boolean;
}) {
  const index = Math.max(0, levels.indexOf(value));

  return (
    <div className="mx-auto w-full max-w-sm px-4">
      <DiscreteSlider
        min={0}
        max={levels.length - 1}
        value={index}
        onChange={(next) => {
          const level = levels[next];
          if (level && level !== value) onChange(level);
        }}
        ariaLabel="Thinking level"
        valueText={THINKING_LABELS[value]}
        title={`Thinking: ${THINKING_LABELS[value]}`}
        disabled={disabled}
      />
      {showValue ? (
        <div
          className="mt-0.5 text-center text-sm font-medium text-foreground"
          aria-hidden
        >
          {THINKING_LABELS[value]}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A shadcn slider bounded to whole-number choices. The thumb announces the
 * choice's `valueText`, not the index that only the host understands.
 */
export function DiscreteSlider({
  min,
  max,
  value,
  onChange,
  ariaLabel,
  valueText,
  title,
  disabled = false,
}: {
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  valueText: string;
  title?: string;
  disabled?: boolean;
}) {
  const steps = max - min;
  return (
    <div className="relative">
      <Slider
        min={min}
        max={max}
        step={1}
        value={[value]}
        disabled={disabled}
        onValueChange={(values) => {
          const next = Array.isArray(values) ? values[0] : values;
          if (next !== undefined && next !== value) onChange(next);
        }}
        thumbProps={{ "aria-label": ariaLabel, "aria-valuetext": valueText }}
        title={title ?? `${ariaLabel}: ${valueText}`}
        // The control fills the whole 40px band, so a tap anywhere on it — not
        // only on the 4px track — picks the nearest choice; no drag needed.
        className="flex h-10 items-center *:h-full"
      />
      {/* A hollow stop on the track for every choice, drawn over it (after
          the slider) and click-through, so a tap still reaches the slider.
          The chosen one is under the thumb and left out. The slider keeps its
          12px thumb inside the track (`thumbAlignment="edge"`), so the stops
          run from 6px to 6px short of either end. */}
      {steps > 0 ? (
        <div aria-hidden className="pointer-events-none absolute inset-0">
          {Array.from({ length: steps + 1 }, (_, index) =>
            min + index === value ? null : (
              <span
                key={index}
                className={`absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border bg-background ${min + index < value ? "border-primary" : "border-muted-foreground/60"}`}
                style={{ left: `calc(6px + (100% - 12px) * ${index / steps})` }}
              />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** A once-a-minute clock — usage staleness and reset countdowns move by the minute. */
function useCoarseNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * One labelled horizontal snap-scroll row of pickable items. The row is the
 * `listbox`; its children are the `option`s, and the selected one carries
 * `data-quick-selected` so the row can scroll it into view.
 */
export function QuickRow({
  label,
  scrollKey,
  busy,
  children,
}: {
  label: string;
  /**
   * The row is showing placeholders instead of its items (R6): the listbox says
   * so rather than reading out an empty list of options.
   */
  busy?: boolean;
  /**
   * Bump/change to bring the row's `data-quick-selected` item into view —
   * covers the initial render (instant) and automatic selections such as the
   * project implied by a worktree pick (smooth). Include the item count so a
   * selection present before its async list loads still gets scrolled to.
   */
  scrollKey?: string;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const firstScroll = useRef(true);
  useEffect(() => {
    const selected = scrollRef.current?.querySelector(
      '[data-quick-selected="true"]',
    );
    if (selected) {
      selected.scrollIntoView({
        behavior: firstScroll.current ? "auto" : "smooth",
        inline: "center",
        block: "nearest",
      });
    }
    firstScroll.current = false;
  }, [scrollKey]);

  return (
    <div className="w-full">
      <div className="mb-1.5 px-4 text-center text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      {/* The gutter lives INSIDE the scroller (padding + matching scroll-padding
          for snapping), so cards keep the page inset at rest but scroll all the
          way to the viewport edge instead of being clipped by a dead margin. */}
      <div
        ref={scrollRef}
        className="flex snap-x snap-mandatory overflow-x-auto px-4 pb-1.5 scroll-px-4"
        role="listbox"
        aria-label={label}
        aria-busy={busy || undefined}
      >
        {/* Inner mx-auto wrapper centers a row that fits; an overflowing row
            fills the container and scrolls normally (cross-browser, unlike
            `justify-content: safe center`). */}
        <div className="mx-auto flex gap-2">{children}</div>
      </div>
    </div>
  );
}

/** A QuickPill laid out as a two-line card (worktrees, provider accounts). */
export const QUICK_CARD = "h-auto flex-col items-start gap-1 py-2 text-left";

export function QuickPill({
  selected,
  title,
  onClick,
  disabled = false,
  className = "",
  children,
}: {
  selected: boolean;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  /**
   * Layout only — a two-line card (`QUICK_CARD`) is still this Toggle, so its
   * border, hover and selected fill are the pills' own.
   */
  className?: string;
  children: ReactNode;
}) {
  return (
    <Toggle
      pressed={selected}
      variant="outline"
      role="option"
      aria-selected={selected}
      data-quick-selected={selected || undefined}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`max-w-52 shrink-0 snap-start ${className}`}
    >
      {children}
    </Toggle>
  );
}
