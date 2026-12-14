import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandList,
} from "../ui/command.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Command as CommandPrimitive } from "cmdk";
import { Kbd } from "../ui/kbd.tsx";
import { RefreshIndicator } from "./load.tsx";
import { hasPrimaryModifier, primaryModifierLabel } from "./shortcuts.tsx";

export interface QuickSelectItem {
  id: string;
  /** What the query is matched against. */
  label: string;
  /** Rendered row content; defaults to `label`. */
  content?: ReactNode;
  icon?: ReactNode;
  /** Quiet text at the row's end. */
  detail?: ReactNode;
  /**
   * Added to the match score, so a caller can prefer some items over equally
   * good matches. Match tiers are 20–100 apart; see `matchScore`.
   */
  boost?: number;
}

/** Wide enough for the list and a preview side by side. */
export const PREVIEW_MEDIA_QUERY = "(min-width: 1024px)";

function subscribePreviewQuery(onChange: () => void): () => void {
  const query = window.matchMedia(PREVIEW_MEDIA_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function previewFits(): boolean {
  return window.matchMedia(PREVIEW_MEDIA_QUERY).matches;
}

/** Most rows rendered at once: the list is for picking, not browsing. */
const MAX_RESULTS = 50;

/**
 * How well `query` matches `text`, or null for no match. Higher is better:
 * exact 100, prefix 80, word start 65, substring 50, every word somewhere 40,
 * an in-order subsequence 20–30 (tighter scores higher).
 */
function matchScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  if (t === q) return 100;
  if (t.startsWith(q)) return 80;
  const at = t.indexOf(q);
  if (at > 0) return /[\s\-_/.:([]/.test(t[at - 1] ?? "") ? 65 : 50;
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length > 1 && words.every((word) => t.includes(word))) return 40;
  // Subsequence: every query character in order.
  let ti = 0;
  let first = -1;
  for (const ch of q.replace(/\s+/g, "")) {
    ti = t.indexOf(ch, ti);
    if (ti < 0) return null;
    if (first < 0) first = ti;
    ti += 1;
  }
  const span = ti - first;
  return 20 + Math.round((10 * q.length) / Math.max(span, q.length));
}

/**
 * @component QuickSelect
 * @purpose A keyboard-first modal picker: a search box over a ranked list, the
 * best match preselected, Enter to pick.
 * @useWhen A global shortcut jumps to one of many objects (sessions, tasks,
 * projects…). For a picker attached to a trigger, use `SearchPicker`.
 * @intent Domain-free: the caller supplies items in its preferred order for an
 * empty query, plus a `boost` per item; this owns matching, ranking and keys.
 * ↑/↓ and primary+J/K move the selection.
 */
export function QuickSelect({
  open,
  onOpenChange,
  items,
  title,
  placeholder,
  emptyLabel = "No matches.",
  onSelect,
  pendingLabel,
  notice,
  onQueryChange,
  renderItem,
  renderPreview,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly QuickSelectItem[];
  /** Screen-reader title of the dialog. */
  title: string;
  placeholder: string;
  emptyLabel?: string;
  onSelect: (id: string) => void;
  /**
   * Set while more items are still arriving: the list is not yet the answer,
   * so it says so instead of claiming there are no matches.
   */
  pendingLabel?: string | undefined;
  /** A note over the list, such as a failed read with its retry. */
  notice?: ReactNode;
  /** Told each query as it is typed. */
  onQueryChange?: (query: string) => void;
  /**
   * A drawn row's content, built only for the rows on screen; wins over
   * `content`. For lists too long to render every row's content up front.
   */
  renderItem?: (id: string) => ReactNode;
  /**
   * The selected item in full, beside the list. Mounted only when the screen
   * is wide enough, so a narrow one never pays for it.
   */
  renderPreview?: (id: string) => ReactNode;
}) {
  const wide = useSyncExternalStore(subscribePreviewQuery, previewFits);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);

  const results = useMemo(() => {
    if (!query.trim()) return items.slice(0, MAX_RESULTS);
    const scored: { item: QuickSelectItem; score: number; index: number }[] =
      [];
    items.forEach((item, index) => {
      const score = matchScore(query, item.label);
      if (score !== null)
        scored.push({ item, score: score + (item.boost ?? 0), index });
    });
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return scored.slice(0, MAX_RESULTS).map((entry) => entry.item);
  }, [items, query]);

  useEffect(() => {
    onQueryChange?.(query);
  }, [query, onQueryChange]);

  // A fresh dialog starts empty.
  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  // Every new query selects its best match. Items updating underneath (a
  // session list broadcast) keep the selection while it is still listed.
  const firstId = results[0]?.id ?? "";
  useEffect(() => {
    setSelected(firstId);
    listRef.current?.scrollTo({ top: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on query
  }, [query, open]);
  const selectedListed = results.some((item) => item.id === selected);
  const value = selectedListed ? selected : firstId;

  const move = (delta: number) => {
    if (results.length === 0) return;
    const index = results.findIndex((item) => item.id === value);
    const next =
      results[Math.min(results.length - 1, Math.max(0, index + delta))];
    if (!next) return;
    setSelected(next.id);
    listRef.current
      ?.querySelector(`[cmdk-item][data-value="${CSS.escape(next.id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!hasPrimaryModifier(event) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "k") {
      event.preventDefault();
      move(key === "j" ? 1 : -1);
    }
  };

  const pick = (id: string) => {
    onOpenChange(false);
    onSelect(id);
  };

  const preview = renderPreview && wide && value ? renderPreview(value) : null;
  const withPreview = Boolean(renderPreview && wide);

  const mod = primaryModifierLabel();
  const joiner = mod === "⌘" ? "" : "+";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={`translate-y-0 gap-0 overflow-hidden rounded-xl! p-0 ${
          withPreview
            ? "top-1/12 flex h-5/6 sm:max-w-7xl"
            : // Bounded by the window too: on a short one the list shrinks
              // and scrolls instead of running off the screen.
              "top-1/6 flex max-h-2/3 flex-col sm:max-w-2xl"
        }`}
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{placeholder}</DialogDescription>
        <Command
          label={title}
          shouldFilter={false}
          vimBindings={false}
          value={value}
          onValueChange={setSelected}
          onKeyDown={onKeyDown}
          className={
            withPreview ? "h-full w-xl shrink-0 rounded-none!" : "min-h-0"
          }
        >
          <CommandInput
            placeholder={placeholder}
            value={query}
            onValueChange={setQuery}
          />
          {pendingLabel ? (
            <div className="flex items-center gap-2 px-3 pt-2 text-xs text-muted-foreground">
              <RefreshIndicator label={pendingLabel} size="xs" />
              <span aria-hidden>{pendingLabel}</span>
            </div>
          ) : null}
          {notice ? <div className="px-2 pt-2">{notice}</div> : null}
          <CommandList
            ref={listRef}
            className={`-mx-1 mt-2 ${withPreview ? "max-h-none flex-1" : "max-h-112 min-h-0"}`}
          >
            {pendingLabel ? null : <CommandEmpty>{emptyLabel}</CommandEmpty>}
            {results.map((item) => (
              // The cmdk item without shadcn's svg sizing: rows can host the
              // app's own row components, whose icons carry their own sizes.
              <CommandPrimitive.Item
                key={item.id}
                value={item.id}
                onSelect={pick}
                className="relative flex cursor-default items-center gap-2 px-2 py-1 text-sm outline-hidden select-none data-selected:bg-muted"
              >
                {item.icon}
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  {renderItem?.(item.id) ?? item.content ?? (
                    <span className="truncate">{item.label}</span>
                  )}
                </div>
                {item.detail ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {item.detail}
                  </span>
                ) : null}
              </CommandPrimitive.Item>
            ))}
          </CommandList>
          <div className="flex items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground">
            <span>
              <Kbd>↑</Kbd> <Kbd>↓</Kbd> or <Kbd>{`${mod}${joiner}J`}</Kbd>{" "}
              <Kbd>{`${mod}${joiner}K`}</Kbd> to move
            </span>
            <span>
              <Kbd>Enter</Kbd> to open
            </span>
            <span>
              <Kbd>Esc</Kbd> to close
            </span>
          </div>
        </Command>
        {withPreview ? (
          <div className="min-h-0 min-w-0 flex-1 border-l border-border">
            {preview}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
