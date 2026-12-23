import { useCallback, useState, type ReactNode } from "react";
import { Brain, Check, ChevronDown, Gauge } from "lucide-react";
import {
  type AccountModelOption,
  type ModelOption,
  type ThinkingLevel,
  clampThinkingLevelForModel,
  providerLabel,
  supportedThinkingLevelsForModel,
} from "@assistant/shared";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { defaultFilter } from "cmdk";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";

export const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Maximum",
};
const THINKING_SHORT_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHi",
  max: "Max",
};
const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
  off: "Respond without extended thinking",
  minimal: "A touch of reasoning before answering",
  low: "A little reasoning before answering",
  medium: "Balanced reasoning for most tasks",
  high: "Deep, thorough reasoning",
  xhigh: "Very deep reasoning",
  max: "Maximum reasoning depth",
};
function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}
function accountOf(model: ModelOption): AccountModelOption | undefined {
  return "credentialProfileId" in model
    ? (model as AccountModelOption)
    : undefined;
}
// An Automatic slot choice (`lib/credentialProfiles.ts`): no account, the router picks.
function isAutomatic(model: ModelRef): boolean {
  return Boolean(model && "automatic" in model && model.automatic === true);
}
interface ModelGroup<M extends ModelOption> {
  key: string;
  label: string;
  provider: string;
  models: M[];
}
function groupModels<M extends ModelOption>(models: M[]): ModelGroup<M>[] {
  const groups = new Map<string, ModelGroup<M>>();
  for (const m of models) {
    const account = accountOf(m);
    const automatic = isAutomatic(m);
    const base = automatic
      ? "automatic"
      : account
        ? `account:${account.credentialProfileId}`
        : `provider:${m.provider}`;
    // Exact versions list apart from the aliases that follow them.
    const key = m.versionOf ? `${base}:versions` : base;
    const baseLabel = automatic
      ? "Automatic"
      : account
        ? `${account.accountName}${account.accountDisabled ? " · disabled" : ""}`
        : providerLabel(m.provider, m.providerName);
    const group = groups.get(key) ?? {
      key,
      label: m.versionOf ? `${baseLabel} · exact versions` : baseLabel,
      provider: m.provider,
      models: [],
    };
    group.models.push(m);
    groups.set(key, group);
  }
  return [...groups.values()];
}
type ModelRef =
  | {
      provider: string;
      id: string;
      credentialProfileId?: string;
      automatic?: true;
    }
  | ModelOption
  | undefined;
// Accounts participate in identity whenever both sides name one, and an
// Automatic choice is never the same choice as one account's model.
function sameModel(a: ModelRef, b: ModelRef): boolean {
  if (!a || !b || a.provider !== b.provider || a.id !== b.id) return false;
  if (isAutomatic(a) !== isAutomatic(b)) return false;
  const selected =
    "credentialProfileId" in a ? a.credentialProfileId : undefined;
  const offered =
    "credentialProfileId" in b ? b.credentialProfileId : undefined;
  return !selected || !offered || selected === offered;
}
type SelectVariant = "pill" | "field";

/**
 * Whether `term` appears in `text` as whole components: never inside a
 * longer number or word (`5.1` is not in `5.10`). A term still being typed,
 * ending in a separator (`opus-5.`), may run on.
 */
function hasComponents(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const end = /[a-z0-9]$/.test(term) ? "(?![a-z0-9])" : "";
  return new RegExp(`(?<![a-z0-9])${escaped}${end}`).test(text);
}

/**
 * The picker's search: fuzzy over names and group labels, except that a term
 * holding a digit must appear as whole components in the model's name, id or
 * group label, so `opus-5.5` never matches Opus-5.6, `fable-5.1` never
 * Fable-5.10, and `Team 2` still finds that account's models. Keywords are
 * `[name, group label, id]`.
 */
export function modelSearchFilter(
  value: string,
  search: string,
  keywords?: string[],
): number {
  const texts = (keywords ?? []).map((keyword) => keyword.toLowerCase());
  const digitTerms = search
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => /\d/.test(term));
  if (
    digitTerms.some((term) => !texts.some((text) => hasComponents(text, term)))
  )
    return 0;
  return defaultFilter(value, search, keywords);
}

/** The command value of a picker row, unique across groups. */
function rowValue(groupKey: string, m: ModelOption): string {
  return `${groupKey}/${m.provider}/${m.id}`;
}
export interface ModelSelectProps<M extends ModelOption = ModelOption> {
  models: M[];
  value: ModelRef;
  onChange: (model: M) => void;
  isModelDisabled?: ((model: M) => boolean) | undefined;
  variant?: SelectVariant;
  placeholder?: string | undefined;
  placement?: "top" | "bottom" | "auto";
  className?: string;
  title?: string;
  /** What an empty list says; a list still loading must not say none exist. */
  emptyLabel?: ReactNode;
  /** Shown but not changeable (a decision in flight). */
  disabled?: boolean | undefined;
  /** A fixed trigger text instead of the selected model's name. */
  triggerLabel?: ReactNode;
  /** The trigger's accessible name, where the field's label is elsewhere. */
  ariaLabel?: string | undefined;
}
export function ModelSelect<M extends ModelOption>({
  models,
  value,
  onChange,
  isModelDisabled,
  variant = "pill",
  placeholder = "Select model",
  placement = "auto",
  className,
  title,
  emptyLabel = "No models available",
  disabled = false,
  triggerLabel,
  ariaLabel,
}: ModelSelectProps<M>) {
  const [open, setOpen] = useState(false);
  const selected =
    value && "name" in value ? value : models.find((m) => sameModel(value, m));
  const account = selected ? accountOf(selected) : undefined;
  const groups = groupModels(models);
  // Open on the checked row, scrolled into view, not the list's first row.
  const checkedGroup = groups.find((group) =>
    group.models.some((m) => sameModel(value, m)),
  );
  const checked = checkedGroup?.models.find((m) => sameModel(value, m));
  const showChecked = useCallback((list: HTMLDivElement | null) => {
    if (!list) return;
    requestAnimationFrame(() =>
      list
        .querySelector("[data-checked]")
        ?.scrollIntoView?.({ block: "nearest" }),
    );
  }, []);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className={
              className ?? (variant === "field" ? "w-full justify-between" : "")
            }
            disabled={disabled}
          />
        }
        title={title ?? "Model"}
        aria-label={ariaLabel}
      >
        {selected && triggerLabel === undefined ? (
          <ProviderIcon provider={selected.provider} size={15} />
        ) : null}
        <span className="min-w-0 flex-1 truncate">
          {triggerLabel ?? (
            <>
              {selected?.name ?? placeholder}
              {account
                ? ` · ${account.accountName}`
                : selected && isAutomatic(selected)
                  ? " · Automatic"
                  : ""}
            </>
          )}
        </span>
        <ChevronDown />
      </PopoverTrigger>
      <PopoverContent
        side={placement === "auto" ? "bottom" : placement}
        align="start"
        initialFocus={false}
        className="w-80"
      >
        <Command
          filter={modelSearchFilter}
          {...(checkedGroup && checked
            ? { defaultValue: rowValue(checkedGroup.key, checked) }
            : {})}
        >
          <CommandInput placeholder="Search models…" />
          <CommandList ref={showChecked} className="max-h-96">
            <CommandEmpty>{emptyLabel}</CommandEmpty>
            {groups.map((group) => (
              // Headings stay in view, so a version keeps its account.
              <CommandGroup
                key={group.key}
                heading={group.label}
                className="overflow-visible **:[[cmdk-group-heading]]:sticky **:[[cmdk-group-heading]]:top-0 **:[[cmdk-group-heading]]:z-10 **:[[cmdk-group-heading]]:bg-popover"
              >
                {group.models.map((m) => (
                  <CommandItem
                    key={rowValue(group.key, m)}
                    value={rowValue(group.key, m)}
                    keywords={[m.name, group.label, m.id]}
                    disabled={Boolean(isModelDisabled?.(m))}
                    aria-current={sameModel(value, m) ? "true" : undefined}
                    data-checked={sameModel(value, m) || undefined}
                    onSelect={() => {
                      onChange(m);
                      setOpen(false);
                    }}
                  >
                    <ProviderIcon provider={m.provider} size={15} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{m.name}</span>
                      <span className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                        {m.follows ? (
                          <span>
                            {m.follows.name}
                            {m.follows.latest ? " · latest" : " · fixed"}
                            {" ·"}
                          </span>
                        ) : null}
                        {formatContextTokens(m.contextWindow)} context{" "}
                        {m.reasoning ? (
                          <Gauge size={11} aria-label="reasoning" />
                        ) : null}
                      </span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
export interface ThinkingSelectProps {
  model: ModelOption | undefined;
  value: ThinkingLevel | undefined;
  onChange: (level: ThinkingLevel) => void;
  locked?: boolean;
  variant?: SelectVariant;
  placement?: "top" | "bottom" | "auto";
  className?: string;
  title?: string;
  placeholder?: string;
  /**
   * Show `value` as stored, even when the model's ladder lacks it or is
   * unknown; the server judges support. Without it the display clamps.
   */
  exact?: boolean | undefined;
  /** Shown but not changeable (a decision in flight), unlike `locked`. */
  disabled?: boolean | undefined;
}
export function ThinkingSelect({
  model,
  value,
  onChange,
  locked = false,
  variant = "pill",
  placement = "auto",
  className,
  title,
  placeholder = "Not set",
  exact = false,
  disabled = false,
}: ThinkingSelectProps) {
  const levels = supportedThinkingLevelsForModel(model);
  // An unset stored selection must never display an approval the user did not make.
  const displayLevel =
    value === undefined
      ? undefined
      : exact || levels.includes(value)
        ? value
        : clampThinkingLevelForModel(model, value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className={
              className ?? (variant === "field" ? "w-full justify-between" : "")
            }
            disabled={locked || disabled}
          />
        }
        title={
          title ??
          (locked
            ? "Thinking level is locked after this session started"
            : "Thinking level")
        }
      >
        <Brain />
        <span className="min-w-0 flex-1">
          <span className="sm:hidden">
            {displayLevel ? THINKING_SHORT_LABELS[displayLevel] : placeholder}
          </span>
          <span className="hidden truncate sm:inline">
            {displayLevel ? THINKING_LABELS[displayLevel] : placeholder}
          </span>
        </span>
        <ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={placement === "auto" ? "bottom" : placement}
        align="start"
        className="w-64"
      >
        {!model?.reasoning ? (
          <div className="text-sm text-muted-foreground">
            Current model has no reasoning budget
          </div>
        ) : null}
        {levels.map((level) => (
          <DropdownMenuItem
            key={level}
            aria-current={displayLevel === level ? "true" : undefined}
            onClick={() => onChange(level)}
          >
            <span className="flex-1">
              <span className="block">{THINKING_LABELS[level]}</span>
              <span className="block text-xs text-muted-foreground">
                {THINKING_DESCRIPTIONS[level]}
              </span>
            </span>
            {displayLevel === level ? <Check /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
