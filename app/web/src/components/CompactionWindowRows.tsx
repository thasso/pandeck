import { useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Markdown } from "./Markdown.tsx";
import {
  HARNESSES,
  compactionWindowUserRefusal,
  effectiveCompactionWindow,
  harnessForModelProvider,
  modelCompactionWindowRange,
  isHarness,
  type SavedHarness,
  type RegisteredHarness,
  type SessionCompactionWindow,
} from "@assistant/shared";
import type { CompactionWindowEdit } from "../hooks/useAssistant.ts";
import {
  PropertyLabel,
  PropertyText,
  PROPERTY_TRIGGER,
} from "./common/PropertyList.tsx";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ErrorNote } from "./common/load.tsx";

/**
 * @component CompactionWindowRows
 * @purpose A session's compaction window as property rows of the section that
 * shows its model (`docs/compaction-window.md` "Inspector"): a Compaction row
 * to set or clear it, then rows only when they say something — the value the
 * model clamps it to, when it applies, where the provider compacts, and any
 * note or failure.
 * @useWhen Inside the `PropertyList` of the session inspector's Runtime, or of
 * Details when Details shows the model, for a session whose state carries
 * `compactionWindow`.
 * @intent Says when a value applies, never that a running Claude process took
 * it: the CLI fixes its window when a query starts. Beside Model, so a model
 * switch's clamp is read where the model is picked.
 */
export function CompactionWindowRows({
  sessionId,
  harness,
  window,
  edit,
  onSave,
}: {
  sessionId: string;
  harness: SavedHarness;
  window: SessionCompactionWindow;
  edit?: CompactionWindowEdit | undefined;
  onSave?: ((tokens: number | null) => string | void) | undefined;
}) {
  const [refusal, setRefusal] = useState<string | null>(null);
  if (!isHarness(harness)) return null;
  const available = window.range
    ? { range: window.range }
    : { unavailable: window.unavailable ?? "No range is known." };
  const error = refusal ?? edit?.error;

  const save = (tokens: number | null) => {
    if (!onSave) return;
    const reason =
      tokens === null
        ? undefined
        : compactionWindowUserRefusal(available, tokens);
    setRefusal(reason ?? null);
    if (!reason) onSave(tokens);
  };

  return (
    <>
      <PropertyLabel>Compaction</PropertyLabel>
      {onSave && window.range ? (
        <CompactionWindowEditor
          key={sessionId}
          range={window.range}
          tokens={window.tokens}
          busy={edit?.busy === true}
          onSave={save}
          hint={<CompactionSummaryCostHint harness={harness} />}
        />
      ) : onSave && window.tokens !== undefined ? (
        // No range to pick within, but a saved window can still be cleared.
        <div className="flex min-w-0 items-center gap-2">
          <PropertyText>{compactTokens(window.tokens)} tokens</PropertyText>
          <Button
            variant="ghost"
            size="xs"
            disabled={edit?.busy === true}
            onClick={() => save(null)}
          >
            Use provider default
          </Button>
        </div>
      ) : (
        <PropertyText>
          {window.tokens === undefined
            ? "Provider default"
            : `${compactTokens(window.tokens)} tokens`}
        </PropertyText>
      )}
      {window.range ? null : <DetailRow muted>{window.unavailable}</DetailRow>}
      {window.tokens !== undefined &&
      window.effectiveTokens !== undefined &&
      window.effectiveTokens !== window.tokens ? (
        <>
          <PropertyLabel>Effective</PropertyLabel>
          <PropertyText>
            {compactTokens(window.effectiveTokens)} tokens for this model
          </PropertyText>
        </>
      ) : null}
      {window.disabled || window.applied !== "confirmed" ? (
        <>
          <PropertyLabel>Status</PropertyLabel>
          <PropertyText>{statusText(window)}</PropertyText>
        </>
      ) : null}
      {window.providerTrigger !== undefined ? (
        <>
          <PropertyLabel>Compacts</PropertyLabel>
          <PropertyText>
            at about {compactTokens(window.providerTrigger)} tokens
          </PropertyText>
        </>
      ) : null}
      {error ? (
        <DetailRow>
          <ErrorNote message={error} />
        </DetailRow>
      ) : null}
      {window.note ? (
        <DetailRow muted>
          <Markdown text={window.note} inline />
        </DetailRow>
      ) : null}
      {window.applyError ? (
        <DetailRow>
          <ErrorNote message={window.applyError} />
        </DetailRow>
      ) : null}
    </>
  );
}

/**
 * @component NewSessionCompactionWindowRows
 * @purpose A draft's compaction window as property rows of the new-session
 * inspector's Details, under its model: what the session will start with — the
 * user's pick, else the agent definition's default, else the model's default
 * from Settings (`docs/compaction-window.md` "Model defaults").
 * @useWhen Rendered for a staged draft whose model's harness has the
 * capability and whose first send can carry a pick
 * (`offersNewSessionWindow`).
 * @intent The defaults are shown as values so the user sees what a session
 * gets without opening Settings; a pick lasts only for the staged model.
 */
export function NewSessionCompactionWindowRows({
  draftId,
  model,
  agentDefault,
  modelDefault,
  picked,
  onPick,
}: {
  draftId: string;
  model: { provider: string; contextWindow?: number | undefined };
  agentDefault?: number | undefined;
  modelDefault?: number | undefined;
  /** The user's pick: tokens, `null` for the provider default, or none. */
  picked: number | null | undefined;
  onPick: (tokens: number | null | undefined) => void;
}) {
  const available = modelCompactionWindowRange(model);
  const fallback = agentDefault ?? modelDefault;
  const defaultTokens =
    fallback !== undefined && "range" in available
      ? effectiveCompactionWindow(available.range, fallback)
      : fallback;
  const tokens = picked === undefined ? defaultTokens : (picked ?? undefined);
  const source =
    picked !== undefined
      ? "Picked for this session"
      : agentDefault !== undefined
        ? "The agent definition's default"
        : modelDefault !== undefined
          ? "This model's default in Settings"
          : "No default is set for this model";
  return (
    <>
      <PropertyLabel>Compaction</PropertyLabel>
      {"range" in available ? (
        <CompactionWindowEditor
          key={draftId}
          range={available.range}
          tokens={tokens}
          onSave={(next) => onPick(next)}
          hint={
            <CompactionSummaryCostHint
              harness={harnessForModelProvider(model.provider)}
            />
          }
        />
      ) : (
        <PropertyText className="text-muted-foreground">
          {available.unavailable}
        </PropertyText>
      )}
      <span aria-hidden />
      <div className="flex min-w-0 items-center gap-2">
        <PropertyText className="text-xs text-muted-foreground">
          {source}
        </PropertyText>
        {picked !== undefined ? (
          <Button variant="ghost" size="xs" onClick={() => onPick(undefined)}>
            Use default
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** A row with no label of its own: a note or failure about the row above. */
function DetailRow({
  muted = false,
  children,
}: {
  muted?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      <span aria-hidden />
      <div
        className={`min-w-0 px-2 py-1 text-xs ${muted ? "text-muted-foreground" : ""}`}
      >
        {children}
      </div>
    </>
  );
}

/**
 * pi sizes its compaction summaries from the reserve a window leaves, so a
 * lower window costs more per compaction; shown where the window is picked.
 */
export function CompactionSummaryCostHint({
  harness,
}: {
  harness: RegisteredHarness;
}) {
  if (!isHarness(harness)) return null;
  const capability = HARNESSES[harness].compactionWindow;
  if (capability?.mapping !== "reserve" || !capability.summaryCostNote)
    return null;
  return (
    <p className="text-xs text-muted-foreground">
      A lower window leaves pi a larger reserve, which also sizes its compaction
      summaries: each compaction writes a longer summary and costs more.
    </p>
  );
}

/**
 * The window as a trigger that opens an editor: a slider over the model's
 * range to drag freely, Apply to save the value it rests on, and Provider
 * default to clear a set window. The session inspector's rows, the draft's and
 * each Settings model row share it.
 */
export function CompactionWindowEditor({
  range,
  tokens,
  busy = false,
  onSave,
  subject = "Compaction window",
  className = PROPERTY_TRIGGER,
  hint,
}: {
  range: { min: number; max: number };
  /** The value shown; `undefined` is the provider default. */
  tokens: number | undefined;
  busy?: boolean;
  /** A token count, or `null` for the provider default. */
  onSave: (tokens: number | null) => void;
  /** What the trigger's accessible name says it sets. */
  subject?: string;
  className?: string;
  /** Shown in the editor under the slider: what picking a value costs. */
  hint?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(tokens ?? range.max);
  const label =
    tokens === undefined
      ? "Provider default"
      : `${compactTokens(tokens)} tokens`;
  const apply = (next: number | null) => {
    setOpen(false);
    if ((next ?? undefined) !== tokens) onSave(next);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setDraft(tokens ?? range.max);
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={`${subject}: ${label}`}
            busy={busy}
            className={`${className} justify-start [&_svg]:text-muted-foreground`}
          />
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon className="pointer-events-none ml-auto size-4" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-2">
        <div className="text-sm font-medium">{compactTokens(draft)} tokens</div>
        <div>
          <Slider
            min={range.min}
            max={range.max}
            step={sliderStep(range)}
            value={[draft]}
            onValueChange={(values) => {
              const next = Array.isArray(values) ? values[0] : values;
              if (next !== undefined) setDraft(next);
            }}
            thumbProps={{
              "aria-label": "Compaction window",
              "aria-valuetext": `${compactTokens(draft)} tokens`,
            }}
            className="flex h-8 items-center *:h-full"
          />
          <div
            aria-hidden
            className="-mt-1.5 flex justify-between text-xs text-muted-foreground"
          >
            <span>{compactTokens(range.min)}</span>
            <span>{compactTokens(range.max)}</span>
          </div>
        </div>
        {hint}
        <div className="flex items-center gap-1">
          {tokens !== undefined ? (
            <Button variant="ghost" size="xs" onClick={() => apply(null)}>
              Provider default
            </Button>
          ) : null}
          <Button
            size="xs"
            className="ml-auto"
            disabled={draft === tokens}
            onClick={() => apply(draft)}
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A round step that cuts the range into a few dozen positions. */
function sliderStep(range: { min: number; max: number }): number {
  const rough = (range.max - range.min) / 36;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(rough, 1)));
  const nice = [1, 2, 2.5, 5, 10].find((f) => f * magnitude >= rough) ?? 10;
  return nice * magnitude;
}

function statusText(window: SessionCompactionWindow): string {
  if (window.disabled)
    return "Compaction is turned off in the provider's settings";
  if (window.applied === "confirmed") return "Applied";
  if (window.applied === "unknown") return "Unknown after a failed change";
  return window.pendingReason === "process-restart"
    ? "Applies once the session is idle"
    : "Applies on the next turn";
}

/** 967,000 as "967k", 1,200,000 as "1.2M": a figure read at a glance. */
function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);
}
