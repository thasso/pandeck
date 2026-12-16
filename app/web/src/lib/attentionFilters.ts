import type { SessionListItem, WorktreeRecord } from "@assistant/shared";
import {
  ALL_PROJECT_FILTER,
  type BacklogProjectFilter,
} from "./backlogTreeModel.ts";
import {
  compareInboxItems,
  inboxItemActivityAt,
  inboxItemId,
  inboxItemTier,
  type SessionInboxItem,
  type SessionInboxTier,
  type SessionInboxView,
} from "./sessionInbox.ts";

export const ATTENTION_FILTER_STATUSES = [
  "needs-you",
  "attention",
  "working",
  "active",
  "settled",
  "archived",
] as const;
export type AttentionFilterStatus = SessionInboxTier | "settled" | "archived";

export interface AttentionFilters {
  project: BacklogProjectFilter;
  /** Empty or all-selected means all states, as in the Task status filter. */
  statuses: AttentionFilterStatus[];
  /** How the unsettled list is split into bands. Not a filter. */
  groupBy: AttentionGroupBy;
  /** Order inside each band. Not a filter. */
  sort: AttentionSort;
}

export const ATTENTION_GROUP_BYS = ["none", "project", "attention"] as const;
export type AttentionGroupBy = (typeof ATTENTION_GROUP_BYS)[number];
export const ATTENTION_SORTS = ["manual", "activity"] as const;
export type AttentionSort = (typeof ATTENTION_SORTS)[number];

export const DEFAULT_ATTENTION_FILTERS: AttentionFilters = {
  project: ALL_PROJECT_FILTER,
  statuses: [],
  groupBy: "none",
  sort: "manual",
};

export function normalizeAttentionFilters(value: unknown): AttentionFilters {
  if (!value || typeof value !== "object") return DEFAULT_ATTENTION_FILTERS;
  const stored = value as Partial<AttentionFilters> & { byProject?: unknown };
  const project = stored.project;
  return {
    project:
      project?.kind === "project" &&
      typeof project.projectId === "string" &&
      project.projectId.trim()
        ? { kind: "project", projectId: project.projectId.trim() }
        : project?.kind === "unassigned"
          ? { kind: "unassigned" }
          : ALL_PROJECT_FILTER,
    statuses: ATTENTION_FILTER_STATUSES.filter(
      (status) =>
        Array.isArray(stored.statuses) && stored.statuses.includes(status),
    ),
    groupBy: ATTENTION_GROUP_BYS.includes(stored.groupBy as AttentionGroupBy)
      ? (stored.groupBy as AttentionGroupBy)
      : stored.byProject === true
        ? "project"
        : "none",
    sort: ATTENTION_SORTS.includes(stored.sort as AttentionSort)
      ? (stored.sort as AttentionSort)
      : "manual",
  };
}

export function attentionFilterCount(filters: AttentionFilters): number {
  return (
    Number(filters.project.kind !== "all") +
    Number(
      filters.statuses.length > 0 &&
        filters.statuses.length < ATTENTION_FILTER_STATUSES.length,
    )
  );
}

/** Match the card's own Project rule, including a session's worktree fallback. */
export function attentionProjectsBySession(
  sessions: readonly SessionListItem[],
  worktrees: readonly WorktreeRecord[] | null,
): Map<string, string | null> {
  const worktreeProjects = new Map(
    (worktrees ?? []).map((worktree) => [worktree.id, worktree.projectId]),
  );
  return new Map(
    sessions.map((session) => [
      session.id,
      session.projectId?.trim() ||
        (session.worktreeId
          ? worktreeProjects.get(session.worktreeId)
          : null) ||
        null,
    ]),
  );
}

/** Group whole units, keeping their manual order inside each Project. Registry
 * order comes first, then unknown Projects, with Unassigned last. */
export function groupAttentionByProject<T>(
  items: readonly T[],
  projectFor: (item: T) => string | null,
  projectOrder: readonly string[],
): { projectId: string | null; items: T[] }[] {
  const groups = new Map<string | null, T[]>();
  for (const item of items) {
    const id = projectFor(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  const order = new Map(projectOrder.map((id, index) => [id, index]));
  const rank = (id: string | null) =>
    id === null ? order.size + 1 : (order.get(id) ?? order.size);
  return [...groups]
    .sort(([a], [b]) => rank(a) - rank(b) || (a ?? "").localeCompare(b ?? ""))
    .map(([projectId, members]) => ({ projectId, items: members }));
}

/** The attention bands in rank order; Settled and Archived stay shelves. */
const ATTENTION_GROUP_TIERS: readonly SessionInboxTier[] = [
  "needs-you",
  "attention",
  "working",
  "active",
];

/** One band of the unsettled list. `key` is stable across renders. */
export interface AttentionGroup {
  key: string;
  /** Set when grouped by Project; null is Unassigned. */
  projectId?: string | null;
  /** Set when grouped by attention. */
  tier?: SessionInboxTier;
  items: SessionInboxItem[];
}

/**
 * Where each item stood when the reader's pointer entered the list. While it
 * is held, an item keeps its band and its place in it; anything new goes to
 * the top of its band, so it is seen rather than slotted out of sight.
 */
export interface AttentionHold {
  rank: ReadonlyMap<string, number>;
  group: ReadonlyMap<string, string>;
}

export interface AttentionArrangement {
  /** The Needs-you block's bands: one, or one per Project. */
  needsYou: AttentionGroup[];
  /** Everything else unsettled, in bands. */
  active: AttentionGroup[];
}

/** Whether this arrangement moves cards on its own, so a hold is worth taking. */
export function attentionArrangementMoves(filters: AttentionFilters): boolean {
  return filters.sort === "activity" || filters.groupBy === "attention";
}

/** The current arrangement as a hold, keyed by item id. */
export function holdAttentionArrangement(
  arrangement: AttentionArrangement,
): AttentionHold {
  const rank = new Map<string, number>();
  const group = new Map<string, string>();
  for (const band of [...arrangement.needsYou, ...arrangement.active])
    band.items.forEach((item, index) => {
      const id = inboxItemId(item);
      rank.set(id, index);
      group.set(id, band.key);
    });
  return { rank, group };
}

function tierKey(tier: SessionInboxTier): string {
  return `tier-${tier}`;
}

function projectKey(projectId: string | null): string {
  return projectId === null ? "unassigned" : `project-${projectId}`;
}

/** The band an item belongs in by its live state, ignoring any hold. */
function attentionGroupKey(
  item: SessionInboxItem,
  groupBy: AttentionGroupBy,
  projectFor: (item: SessionInboxItem) => string | null,
): string {
  if (groupBy === "attention") return tierKey(inboxItemTier(item));
  if (groupBy === "project") return projectKey(projectFor(item));
  return "all";
}

/**
 * Split the (already filtered) unsettled items into bands and order each one.
 * Manual keeps the inbox order (`inboxPositionOf`); Activity puts the latest
 * meaningful activity first. Grouping by attention pools Needs you with the
 * rest, so a card changing state changes band; the Needs-you band is still the
 * Needs-you block. A `hold` freezes attention bands and Activity order for
 * what it knew; Manual order never moves on its own, and a drag must land.
 */
export function arrangeAttention(
  needsYou: readonly SessionInboxItem[],
  active: readonly SessionInboxItem[],
  filters: Pick<AttentionFilters, "groupBy" | "sort">,
  projectFor: (item: SessionInboxItem) => string | null,
  projectOrder: readonly string[],
  hold?: AttentionHold,
): AttentionArrangement {
  const order = (items: SessionInboxItem[]): SessionInboxItem[] => {
    // Inbox order, the order a Manual drop is planned in. Attention bands pool
    // both inbox blocks, so a held card from Needs you is sorted in, not
    // appended; elsewhere the band is already in this order.
    if (filters.sort === "manual") return items.sort(compareInboxItems);
    if (hold)
      return items
        .map((item, index) => ({ item, index }))
        .sort((a, b) => {
          const left = hold.rank.get(inboxItemId(a.item)) ?? -1;
          const right = hold.rank.get(inboxItemId(b.item)) ?? -1;
          return left - right || a.index - b.index;
        })
        .map(({ item }) => item);
    return items
      .map((item) => ({ item, at: inboxItemActivityAt(item) }))
      .sort((a, b) => {
        if (b.at !== a.at) return b.at - a.at;
        const left = inboxItemId(a.item);
        const right = inboxItemId(b.item);
        return left < right ? -1 : left > right ? 1 : 0;
      })
      .map(({ item }) => item);
  };
  if (filters.groupBy === "attention") {
    const bands = new Map<string, SessionInboxItem[]>(
      ATTENTION_GROUP_TIERS.map((tier) => [tierKey(tier), []]),
    );
    for (const item of [...needsYou, ...active]) {
      const id = inboxItemId(item);
      const held = hold?.group.get(id);
      const key =
        held !== undefined && bands.has(held)
          ? held
          : attentionGroupKey(item, "attention", projectFor);
      bands.get(key)!.push(item);
    }
    const groups = ATTENTION_GROUP_TIERS.map((tier) => ({
      key: tierKey(tier),
      tier,
      items: order(bands.get(tierKey(tier))!),
    })).filter((group) => group.items.length > 0);
    return {
      needsYou: groups.filter((group) => group.tier === "needs-you"),
      active: groups.filter((group) => group.tier !== "needs-you"),
    };
  }
  const split = (items: readonly SessionInboxItem[]): AttentionGroup[] =>
    filters.groupBy === "project"
      ? groupAttentionByProject(items, projectFor, projectOrder).map(
          (group) => ({
            key: projectKey(group.projectId),
            projectId: group.projectId,
            items: order(group.items),
          }),
        )
      : items.length > 0
        ? [{ key: "all", items: order([...items]) }]
        : [];
  return { needsYou: split(needsYou), active: split(active) };
}

/**
 * The items a Manual drop in `band` reorders, in inbox order: every member of
 * the band as displayed (`displayed`, item id to band key, so a held card
 * counts where it is shown even after its live state moved it to Needs you),
 * plus the filtered-out items that would display there, so hidden items keep
 * their positions. Attention bands span both inbox blocks; ungrouped and
 * Project bands are drawn from the working set alone, as Needs you never drags.
 */
export function attentionDropBand(
  inbox: Pick<SessionInboxView, "needsYou" | "active">,
  band: string,
  groupBy: AttentionGroupBy,
  projectFor: (item: SessionInboxItem) => string | null,
  displayed: ReadonlyMap<string, string>,
): SessionInboxItem[] {
  if (groupBy === "none") return [...inbox.active];
  const pool =
    groupBy === "attention"
      ? [...inbox.needsYou, ...inbox.active]
      : inbox.active;
  return pool
    .filter(
      (item) =>
        (displayed.get(inboxItemId(item)) ??
          attentionGroupKey(item, groupBy, projectFor)) === band,
    )
    .sort(compareInboxItems);
}

function matches(
  filters: AttentionFilters,
  projectId: string | null | undefined,
  status: AttentionFilterStatus,
): boolean {
  const projectMatches =
    filters.project.kind === "all" ||
    (filters.project.kind === "unassigned"
      ? !projectId
      : projectId === filters.project.projectId);
  const statusMatches =
    filters.statuses.length === 0 ||
    filters.statuses.length === ATTENTION_FILTER_STATUSES.length ||
    filters.statuses.includes(status);
  return projectMatches && statusMatches;
}

export function attentionHistoryMatches(
  session: SessionListItem,
  status: "settled" | "archived",
  filters: AttentionFilters,
  projects: ReadonlyMap<string, string | null>,
): boolean {
  return matches(filters, projects.get(session.id), status);
}

/** Filter after folding, so matching a peer keeps its coordinator/run intact.
 * Page matching history afterwards, never a page of unrelated history first. */
export function filterAttentionInbox(
  inbox: SessionInboxView,
  filters: AttentionFilters,
  projects: ReadonlyMap<string, string | null>,
  settledLimit: number,
  currentId: string | undefined,
  keepIds: ReadonlySet<string>,
): SessionInboxView {
  const accepts = (item: SessionInboxItem): boolean => {
    if (keepIds.has(inboxItemId(item))) return true;
    if (item.kind === "run") {
      return (
        matches(filters, item.run.projectId, item.tier) ||
        item.roles.some((role) =>
          matches(filters, projects.get(role.session.id), role.tier),
        )
      );
    }
    return (
      matches(filters, projects.get(item.card.session.id), item.card.tier) ||
      Boolean(
        item.card.cluster?.children.some((child) =>
          matches(filters, projects.get(child.session.id), child.tier),
        ),
      )
    );
  };
  const needsYou = inbox.needsYou.filter(accepts);
  const active = inbox.active.filter(accepts);
  const history = inbox.settled.filter((session) =>
    attentionHistoryMatches(session, "settled", filters, projects),
  );
  const settled = history.slice(0, Math.max(0, settledLimit));
  const routed = currentId
    ? history.find((session) => session.id === currentId)
    : undefined;
  if (routed && !settled.some((session) => session.id === routed.id))
    settled.push(routed);
  return {
    needsYou,
    active,
    settled,
    settledHidden: Math.max(0, history.length - settled.length),
    settledTotal: history.length,
    empty: needsYou.length === 0 && active.length === 0 && history.length === 0,
  };
}
