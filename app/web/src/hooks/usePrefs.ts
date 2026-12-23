import {
  normalizePullRequestGroupBy,
  PULL_REQUEST_REASON_IDS,
  normalizePullRequestShownReasons,
  type PullRequestGroupBy,
  type PullRequestReasonFilterId,
} from "../lib/pullRequestInbox.ts";
import {
  normalizeProjectGroupBy,
  type ProjectGroupBy,
  type ProjectWorktreeFilter,
} from "../lib/projectListView.ts";
import { applyPatch } from "@assistant/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  TaskStatus,
  ThinkingLevel,
  WorkflowRunLimits,
} from "@assistant/shared";
import {
  ALL_PROJECT_FILTER,
  normalizeBacklogView,
  type BacklogProjectFilter,
  type BacklogView,
  type BacklogViewMode,
} from "../lib/backlogTreeModel.ts";
import { localStore } from "../lib/localStore.ts";
import { persistentStore } from "../lib/persistentStore.ts";
import type { HostDiskBarMode } from "../lib/hostMetricsDisplay.ts";
import {
  DEFAULT_ATTENTION_FILTERS,
  normalizeAttentionFilters,
  type AttentionFilters,
} from "../lib/attentionFilters.ts";
import {
  DEFAULT_NAV_SLOTS,
  normalizeNavSlots,
  type NavSlot,
} from "./useSidebarSection.ts";

type Theme = "dark" | "light";

/** Browser-local shell presentation, independent of input capabilities. */
export type LayoutMode = "automatic" | "desktop" | "mobile";

function normalizeLayoutMode(value: unknown): LayoutMode {
  return value === "desktop" || value === "mobile" ? value : "automatic";
}

/** Supported browser-local text-scale percentages. Typography only — never a
 *  UI-density or geometry setting. */
export type TextScale = 100 | 110 | 120 | 130;

const TEXT_SCALES: readonly TextScale[] = [100, 110, 120, 130];

/** Coerce any stored/unknown value to a supported scale, defaulting to 100. */
export function normalizeTextScale(value: unknown): TextScale {
  const n = typeof value === "number" ? value : Number(value);
  return (TEXT_SCALES as readonly number[]).includes(n)
    ? (n as TextScale)
    : 100;
}

/** One remembered runtime: the model, the account it came from, and thinking. */
interface StoredWorkflowRuntime {
  modelKey: string;
  credentialProfileId?: string;
  thinkingLevel: ThinkingLevel;
  family?: string;
  notes?: string;
}

/** The workflow start sheet's remembered coordinator and per-role sets. */
export interface StoredWorkflowRuntimes {
  coordinator?: StoredWorkflowRuntime;
  roles: Record<
    "implementer" | "reviewer" | "fixer" | "verdict",
    StoredWorkflowRuntime[]
  >;
}

export function normalizeWorkflowRoleRuntimes(
  stored: unknown,
): StoredWorkflowRuntimes | undefined {
  if (!stored || typeof stored !== "object") return undefined;
  const value = stored as Partial<StoredWorkflowRuntimes>;
  if (!value.roles || typeof value.roles !== "object") return undefined;
  return {
    ...(value.coordinator ? { coordinator: value.coordinator } : {}),
    roles: {
      implementer: Array.isArray(value.roles.implementer)
        ? value.roles.implementer
        : [],
      reviewer: Array.isArray(value.roles.reviewer) ? value.roles.reviewer : [],
      fixer: Array.isArray(value.roles.fixer) ? value.roles.fixer : [],
      verdict: Array.isArray(value.roles.verdict) ? value.roles.verdict : [],
    },
  };
}

export interface Prefs {
  theme: Theme;
  /** Automatic follows window width; explicit layouts do not switch on resize. */
  layoutMode: LayoutMode;
  /** Browser-local text size (percent). Scales the six typography roles only. */
  textScale: TextScale;
  showThinking: boolean;
  showTools: boolean;
  /**
   * Whether thinking blocks / tool calls render EXPANDED. Flipping one re-syncs
   * every mounted block (expand-all / collapse-all) and every block that arrives
   * afterwards, so it is one control rather than a one-shot action plus a default.
   */
  expandThinking: boolean;
  expandTools: boolean;
  /**
   * Wrap long lines in native tool bodies (read/write/edit/bash) instead of
   * scrolling them horizontally. Off by default: code and shell output are
   * column-aligned, and wrapping destroys that alignment.
   */
  wrapToolLines: boolean;
  sidebarWidth: number;
  /**
   * Order of the sidebar's primary-navigation bar, front to back — sections AND
   * the app-level actions that share it. The bar shows as many as fit at its
   * current width; the tail folds into More. Kept browser-local because the ideal
   * order differs between a phone overlay and a resizable desktop panel.
   */
  navSlots: NavSlot[];
  taskDrawerWidth: number;
  backlogMasterWidth: number;
  animateLeftSidebar: boolean;
  animateRightDrawer: boolean;
  /**
   * Animate a list REARRANGING itself — today the Sessions inbox: the card you
   * settle slides out to the left before the rows below it close the gap, and a
   * card whose state moved it travels to its new place instead of jumping. Like
   * every animation preference it only ever adds motion: the outcome, and the
   * order it happens in, are identical with it off.
   */
  animateListChanges: boolean;
  /**
   * Draw subscription-usage meters in the desktop app header. Holding them
   * keeps the `usage` topic on every route, but only ambiently (`docs/usage.md`).
   */
  headerUsage: boolean;
  /**
   * Draw the server machine's CPU/memory/network/disk meters in the desktop
   * header. While shown (and the tab visible) it holds the `hostMetrics`
   * topic, which keeps the server's sampler running (`docs/host-metrics.md`).
   */
  headerHostMetrics: boolean;
  /** The header's disk meter: the fullest disk, or one segment per disk. */
  headerDiskBar: HostDiskBarMode;
  /**
   * Dev builds only: whether Ctrl/Cmd+Shift+P toggles the performance overlay
   * (`PerfHud`). Off makes the overlay unreachable in this browser, for anyone
   * running the dev server day to day who keeps hitting the key by accident.
   */
  perfHudHotkey: boolean;
  /** Backlog status filter: the statuses shown. Empty or all-three = no filter. */
  backlogStatusFilter: TaskStatus[];
  /** Which Backlog view is on screen: the hand-arranged tree, or when-grouped Focus. */
  backlogView: BacklogView;
  /** Backlog layout WITHIN the tree view: flat task hierarchy vs. grouped-by-project. */
  backlogViewMode: BacklogViewMode;
  /** Backlog project filter: which project(s) the list is narrowed to. */
  backlogProjectFilter: BacklogProjectFilter;
  /** Independent browser-local filters for the Attention list. */
  attentionFilters?: AttentionFilters;
  /** Pull Requests list: how rows are grouped. */
  pullRequestGroupBy: PullRequestGroupBy;
  /** Pull Requests list: the one project shown, or null for all. */
  pullRequestProjectFilter: string | null;
  /**
   * Pull Requests list: the reasons shown (a row stays when any of its
   * reasons is shown). Replaces
   * `pullRequestReasonFilter`, saved before Following existed and migrated
   * once on read (`normalizePullRequestShownReasons`).
   */
  pullRequestShownReasons: PullRequestReasonFilterId[];
  /** Pull Requests list: leave drafts out. */
  pullRequestHideDrafts: boolean;
  /** Projects browser: how projects are grouped. */
  projectGroupBy: ProjectGroupBy;
  /** Projects browser: leave out projects with no worktree and no session. */
  projectFilterId: string | null;
  /** Projects browser: list archived projects too. */
  projectShowArchived: boolean;
  /** Projects browser: which worktrees are listed. */
  projectWorktreeFilter: ProjectWorktreeFilter;
  /** Diff rendering: unified vs side-by-side. */
  diffStyle: "unified" | "split";
  /** Diff rendering: intra-line word-level highlighting. */
  diffWordLevel: boolean;
  /** Diff rendering: treat lines differing only in leading/trailing whitespace as unchanged. */
  diffIgnoreWhitespace: boolean;
  /** Diff rendering: wrap long lines instead of horizontal scrolling. */
  diffWrap: boolean;
  /** Diff rendering: expand unchanged context by default. */
  diffExpandContext: boolean;
  /**
   * Last model the user explicitly selected, remembered as the default for new
   * chats. Stored in `modelKey` form (`provider:id`); undefined until first pick.
   */
  lastModelKey?: string;
  /**
   * Last thinking level the user explicitly selected, remembered as the default
   * for new chats. Undefined until the user first picks one.
   */
  lastThinkingLevel?: ThinkingLevel;
  /**
   * Runtimes of the last STARTED workflow run: the coordinator runtime and the
   * four role-scoped candidate sets in sheet order, so the common path is a one-tap start. `modelKey` is the `provider:id` form; the
   * account travels with it because the same model on two accounts is two
   * different choices. A cancelled start sheet never writes here.
   */
  workflowRoleRuntimes?: StoredWorkflowRuntimes;
  /**
   * Run limits of the last STARTED workflow run. Restored (and clamped back
   * into today's bounds) for the next run; prompt overrides deliberately are
   * NOT remembered — they are Task-specific.
   */
  workflowRunLimits?: WorkflowRunLimits;
}

type OptionalPrefKey = {
  [K in keyof Prefs]-?: Pick<Prefs, K> extends Required<Pick<Prefs, K>>
    ? never
    : K;
}[keyof Prefs];

// Adding an optional preference must also add it to the persisted-key inventory.
const OPTIONAL_PREF_KEYS = {
  attentionFilters: true,
  lastModelKey: true,
  lastThinkingLevel: true,
  workflowRoleRuntimes: true,
  workflowRunLimits: true,
} satisfies Record<OptionalPrefKey, true>;

const KEY = "assistant.prefs";
/**
 * The slice `index.html` applies before any module runs, so neither the theme
 * nor the text scale flashes. It stays in `localStorage` (the only storage a
 * synchronous inline script can read) and stays tiny; everything else lives in
 * `persistentStore` under `KEY`.
 */
const PAINT_KEY = "assistant.prefs.paint";

const defaults: Prefs = {
  theme: "dark",
  layoutMode: "automatic",
  textScale: 100,
  showThinking: false,
  showTools: false,
  expandThinking: false,
  expandTools: false,
  wrapToolLines: false,
  sidebarWidth: 256,
  navSlots: [...DEFAULT_NAV_SLOTS],
  taskDrawerWidth: 320,
  backlogMasterWidth: 360,
  animateLeftSidebar: true,
  animateRightDrawer: true,
  animateListChanges: true,
  headerUsage: true,
  headerHostMetrics: true,
  headerDiskBar: "fullest",
  perfHudHotkey: true,
  backlogStatusFilter: ["todo", "doing", "done"],
  backlogView: "backlog",
  backlogViewMode: "normal",
  backlogProjectFilter: ALL_PROJECT_FILTER,
  attentionFilters: DEFAULT_ATTENTION_FILTERS,
  pullRequestGroupBy: "turn",
  pullRequestProjectFilter: null,
  pullRequestShownReasons: [...PULL_REQUEST_REASON_IDS],
  pullRequestHideDrafts: false,
  projectGroupBy: "hierarchy",
  projectFilterId: null,
  projectShowArchived: false,
  projectWorktreeFilter: "all",
  diffStyle: "unified",
  diffWordLevel: true,
  diffIgnoreWhitespace: true,
  diffWrap: false,
  diffExpandContext: false,
};

/** Drop unknown and retired keys rather than persisting them again on reload. */
export function normalizeStoredPrefs(parsed: Partial<Prefs>): Prefs {
  const known = Object.fromEntries(
    Object.entries(parsed).filter(
      ([key]) =>
        Object.hasOwn(defaults, key) || Object.hasOwn(OPTIONAL_PREF_KEYS, key),
    ),
  ) as Partial<Prefs>;
  const workflowRoleRuntimes = normalizeWorkflowRoleRuntimes(
    known.workflowRoleRuntimes,
  );
  return {
    ...applyPatch(defaults, known),
    layoutMode: normalizeLayoutMode(known.layoutMode),
    headerDiskBar: known.headerDiskBar === "segments" ? "segments" : "fullest",
    textScale: normalizeTextScale(known.textScale),
    navSlots: normalizeNavSlots(known.navSlots),
    backlogView: normalizeBacklogView(known.backlogView),
    attentionFilters: normalizeAttentionFilters(known.attentionFilters),
    pullRequestGroupBy: normalizePullRequestGroupBy(known.pullRequestGroupBy),
    pullRequestShownReasons: normalizePullRequestShownReasons(
      known.pullRequestShownReasons,
      (parsed as { pullRequestReasonFilter?: unknown }).pullRequestReasonFilter,
    ),
    projectGroupBy: normalizeProjectGroupBy(known.projectGroupBy),
    ...(workflowRoleRuntimes !== undefined ? { workflowRoleRuntimes } : {}),
  };
}

/**
 * The stored prefs as of now, for a surface outside the tree `usePrefs` feeds
 * (a dialog reading the diff settings once). Every change is written back
 * immediately, so this is current; it does not follow later changes.
 */
export function loadPrefs(): Prefs {
  try {
    const raw = persistentStore().getItem(KEY);
    if (!raw) return defaults;
    return normalizeStoredPrefs(JSON.parse(raw) as Partial<Prefs>);
  } catch {
    return defaults;
  }
}

/** Reflect the text-scale preference onto the root element as the
 *  `data-text-scale` attribute the CSS `--text-scale` variable keys off. Kept
 *  in sync with the pre-paint bootstrap in index.html. */
function applyTextScale(scale: TextScale) {
  document.documentElement.setAttribute("data-text-scale", String(scale));
}

export function usePrefs() {
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  // Rendered before a slow store read answered: `prefs` are the defaults, and
  // writing them would replace the stored prefs. Hold the user's changes until
  // the read lands, then replay them onto what it found.
  const loaded = useRef(persistentStore().isLoaded());
  const unsaved = useRef<Partial<Prefs>>({});

  useEffect(() => {
    if (loaded.current) return;
    let live = true;
    void persistentStore()
      .whenLoaded()
      .then(() => {
        if (!live) return;
        loaded.current = true;
        setPrefs({ ...loadPrefs(), ...unsaved.current });
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (loaded.current)
      try {
        persistentStore().setItem(KEY, JSON.stringify(prefs));
        const paint = JSON.stringify({
          theme: prefs.theme,
          textScale: prefs.textScale,
        });
        if (localStore.getItem(PAINT_KEY) !== paint)
          localStore.setItem(PAINT_KEY, paint);
      } catch {
        // Best-effort; the prefs still apply to this page.
      }
    const root = document.documentElement;
    root.classList.toggle("dark", prefs.theme === "dark");
    applyTextScale(prefs.textScale);
  }, [prefs]);

  const update = useCallback((patch: Partial<Prefs>) => {
    if (!loaded.current) Object.assign(unsaved.current, patch);
    setPrefs((p) => ({ ...p, ...patch }));
  }, []);

  return { prefs, update };
}
