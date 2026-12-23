import { memo, useCallback, useMemo, useRef } from "react";
import {
  ArrowRight,
  ChevronDown,
  CircleArrowRight,
  Eye,
  Hourglass,
  Layers,
  CalendarDays,
  ListFilter,
  RefreshCw,
  CircleCheck,
  CircleDashed,
  CircleX,
  FolderKanban,
  GitMerge,
  User,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  RotateCcw,
  MessageSquareReply,
} from "lucide-react";
import type {
  WorktreeCleanupItem,
  ProjectRecord,
  PullRequestInventoryItem,
} from "@assistant/shared";
import { WorktreeCleanupSection } from "./WorktreeCleanupSection.tsx";
import { usePullRequestRepliesSeen } from "./pullRequest/usePullRequestRepliesSeen.tsx";
import {
  PullRequestInventoryStatus,
  type PullRequestRefreshProps,
} from "./pullRequest/PullRequestInventoryStatus.tsx";
import { LinkButton } from "./common/LinkButton.tsx";
import { EmptyBox, RefreshIndicator, Skeleton } from "./common/load.tsx";
import {
  buildPullRequestInbox,
  DEFAULT_PULL_REQUEST_VIEW,
  pullRequestFilterCount,
  PULL_REQUEST_GROUPS,
  PULL_REQUEST_REASON_FILTERS,
  matchesPullRequestView,
  reasonFilterActive,
  type PullRequestGroupBy,
  type PullRequestGroupId,
  type PullRequestListView,
  type PullRequestReasonFilterId,
  pullRequestRowId,
  pullRequestStateLabel,
  pullRequestTargetOf,
  pullRequestRow,
  hostingProviderLabel,
  isPullRequestTarget,
  type PullRequestRowTone,
  type PullRequestTarget,
} from "../lib/pullRequestInbox.ts";
import {
  dataOf,
  errorOf,
  isPending,
  mapData,
  type LoadState,
} from "../lib/loadState.ts";
import { projectColor, projectDisplayKey } from "../lib/projectDisplay.ts";
import type { RowDensity } from "../lib/rowDensity.ts";
import { relativeTime } from "../lib/sessionRows.ts";
import { useShortcuts, type ShortcutGroup } from "./common/shortcuts.tsx";
import { ListRow } from "./common/ListRow.tsx";
import { Spinner } from "./ui/spinner.tsx";
import type { PullRequestReviewJob } from "@assistant/shared/pullRequestReviewJobs";
import { latestReviewJobs } from "../lib/pullRequestReviewJobs.ts";
import { ListGroupSection } from "./ListGroupSection.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { PROPERTY_TRIGGER, PropertyLabel } from "./common/PropertyList.tsx";
import { ListFilterPopover } from "./common/ListFilterPopover.tsx";
import { ListToolbar } from "./common/ListToolbar.tsx";
import type { OverflowAction } from "./common/OverflowMenu.tsx";

const NO_JOBS: readonly PullRequestReviewJob[] = [];

const PULL_REQUEST_SHORTCUTS: ShortcutGroup = {
  title: "Pull Requests",
  shortcuts: [
    { keys: ["↑", "↓"], label: "Move between pull request and cleanup rows" },
    { keys: ["enter"], label: "Open the focused row" },
  ],
};

/** Resolved once by the browser, never per row. */
interface RowProject {
  key: string;
  name: string;
  color: string;
}

/** The explanatory line's tone, by turn: what asks something of you stands out. */
const TURN_LINE_CLASS: Record<PullRequestGroupId, string> = {
  "your-turn": "font-medium text-primary",
  "their-turn": "text-muted-foreground",
  "waiting-on-ci": "text-muted-foreground",
  done: "text-success",
  other: "text-muted-foreground",
  cleanup: "text-muted-foreground",
};

const GROUP_TITLE = Object.fromEntries(
  PULL_REQUEST_GROUPS.map((group) => [group.id, group.title]),
) as Record<PullRequestGroupId, string>;

/**
 * The state glyph, which is also the row's leading identity: an open pull
 * request, a draft, a merged one and a closed one are four different things and
 * the list is read by scanning this column.
 */
function StateIcon({ item }: { item: PullRequestInventoryItem }) {
  const size = 13;
  if (item.state === "merged")
    return (
      <GitMerge size={size} className="shrink-0 text-success" aria-hidden />
    );
  if (item.state === "closed")
    return (
      <GitPullRequestClosed
        size={size}
        className="shrink-0 text-destructive"
        aria-hidden
      />
    );
  if (item.draft)
    return (
      <GitPullRequestDraft
        size={size}
        className="shrink-0 text-muted-foreground"
        aria-hidden
      />
    );
  return (
    <GitPullRequest size={size} className="shrink-0 text-success" aria-hidden />
  );
}

/**
 * One row: project, author and age; `#number` and title; then ONE line saying
 * whose turn it is and why, an actionable blocker as one labelled chip, and
 * the one real action where there is one. Everything else — branch, local
 * checkout, other reasons, routine CI — is the detail page's. Words, never
 * bare icons: the line truncates rather than collapsing to glyphs.
 *
 * Memoized and id-taking by the rule in `components/CLAUDE.md`: its handlers
 * receive the target or item, so every row gets the same stable callbacks.
 */
const PullRequestRow = memo(function PullRequestRow({
  item,
  project,
  active,
  density,
  reviewing,
  reviewJob,
  onOpen,
  onReview,
  onRetryReviewJob,
  onOpenSession,
  onViewReply,
  onFocusSibling,
}: {
  item: PullRequestInventoryItem;
  project?: RowProject | undefined;
  active: boolean;
  density: RowDensity;
  /** This pull request's review draft is the one staged (B1). */
  reviewing: boolean;
  /** Its newest Start review job: the replica's own object, so stable. */
  reviewJob?: PullRequestReviewJob | undefined;
  onOpen: (target: PullRequestTarget) => void;
  onReview?: ((item: PullRequestInventoryItem) => void) | undefined;
  onRetryReviewJob?: ((jobId: string) => void) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  /** "View reply"/"View comment" opened: mark exactly those ids read. */
  onViewReply?:
    | ((item: PullRequestInventoryItem, ids: readonly string[]) => void)
    | undefined;
  onFocusSibling?: ((delta: 1 | -1) => void) | undefined;
}) {
  const state = pullRequestStateLabel(item);
  // ONE source for the line and the action: the turn, or this head's job.
  const row = pullRequestRow(item, reviewJob);
  const { turn } = row;
  // Only unlisted replies unread: the link goes to the pull request's page
  // and marks nothing, so it says so.
  const replyLabel =
    row.action.kind === "reply" && row.action.reply.ids.length === 0
      ? `Open on ${hostingProviderLabel(item.provider)}`
      : turn.action === "view-reply"
        ? "View reply"
        : "View comment";
  const lineClass =
    row.tone !== "turn"
      ? JOB_LINE_CLASS[row.tone]
      : turn.kind === "stale"
        ? "text-warning"
        : item.state === "merged"
          ? "text-success"
          : TURN_LINE_CLASS[turn.group];
  const author = item.mine ? "you" : item.author;
  const reviewLabel = reviewing ? "Open review" : "Review";
  const open = (
    <Button
      variant="outline"
      size="xs"
      aria-label={`Open #${item.number}`}
      onClick={() => onOpen(pullRequestTargetOf(item))}
    >
      <ArrowRight />
      Open
    </Button>
  );
  const review =
    turn.action === "review" && onReview ? (
      <Button
        variant="outline"
        size="xs"
        aria-label={`${reviewLabel} #${item.number}`}
        onClick={() => onReview(item)}
      >
        <Eye />
        {reviewLabel}
      </Button>
    ) : (
      open
    );
  const { action } = row;
  const actionButton =
    action.kind === "reply" && onViewReply ? (
      <LinkButton
        variant="outline"
        size="xs"
        href={action.reply.url}
        target="_blank"
        rel="noreferrer noopener"
        aria-label={
          action.reply.ids.length === 0
            ? `Open #${item.number} on ${hostingProviderLabel(item.provider)} to read the replies to you`
            : `${replyLabel} on #${item.number} (opens the provider)`
        }
        onClick={() => onViewReply(item, action.reply.ids)}
      >
        <MessageSquareReply />
        {replyLabel}
      </LinkButton>
    ) : action.kind === "open-session" && onOpenSession ? (
      <Button
        variant="outline"
        size="xs"
        aria-label={`Open review #${item.number}`}
        onClick={() => onOpenSession(action.sessionId)}
      >
        <Eye />
        Open review
      </Button>
    ) : action.kind === "retry" && onRetryReviewJob ? (
      <Button
        variant="outline"
        size="xs"
        aria-label={`Retry review of #${item.number}`}
        onClick={() => onRetryReviewJob(action.jobId)}
      >
        <RotateCcw />
        Retry
      </Button>
    ) : action.kind === "open" ? (
      open
    ) : (
      // `review`, or an action this host cannot take: the turn's own.
      review
    );
  return (
    <ListRow
      // The row holds a real button, so it is a group, not a button
      // (`components/CLAUDE.md`). It stays a tab stop of its own: no host
      // moves focus into this list, and Enter on it opens the detail page.
      interaction="content"
      role="group"
      tabIndex={0}
      rowProps={{
        "data-pull-request-row": "",
        "data-list-row-id": pullRequestRowId(item),
        "data-pull-request-row-active": active ? "true" : undefined,
        "data-pull-request-turn": turn.group,
      }}
      ariaLabel={`Pull request #${item.number} ${item.title} — ${GROUP_TITLE[turn.group]}: ${row.line}${turn.blocker ? `, ${turn.blocker}` : ""}`}
      active={active}
      density={density}
      onOpen={() => onOpen(pullRequestTargetOf(item))}
      onFocusSibling={onFocusSibling}
      // Context: where it lives and whose it is.
      context={
        <>
          {project ? (
            <span
              className="flex max-w-full shrink-0 items-center gap-1"
              title={project.name}
            >
              <FolderKanban
                size={12}
                className="shrink-0"
                style={{ color: project.color }}
                aria-hidden
              />
              <span className="min-w-0 truncate">{project.key}</span>
            </span>
          ) : null}
          {author ? (
            <span
              className="flex min-w-0 items-center gap-1"
              title={`Opened by ${item.author ?? author}`}
            >
              <User size={12} className="shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{author}</span>
            </span>
          ) : null}
        </>
      }
      age={item.updatedAt ? relativeTime(item.updatedAt) : undefined}
      leading={<StateIcon item={item} />}
      leadingTitle={state.label}
      title={
        <>
          <span className="mr-1.5 font-mono text-xs tabular-nums text-muted-foreground">
            #{item.number}
          </span>
          {item.title}
        </>
      }
      // ONE line: it truncates, it never compacts to unlabeled icons.
      signals={
        <span className="flex min-w-0 flex-1 basis-0 items-center gap-1">
          {row.busy ? (
            <Spinner className={`size-3 shrink-0 ${lineClass}`} aria-hidden />
          ) : null}
          <span
            className={`min-w-0 truncate ${lineClass}`}
            title={row.title}
            data-pull-request-turn-line=""
          >
            {row.line}
          </span>
        </span>
      }
      pinned={
        turn.blocker ? (
          <Badge
            variant="outline"
            title={turn.blocker}
            className="border-destructive/40 text-destructive"
          >
            <CircleX aria-hidden />
            {turn.blocker}
          </Badge>
        ) : undefined
      }
      // Exactly ONE action on every row: View reply/comment where somebody
      // answered you (a real link, new tab; opening it marks those ids read),
      // Review where a review is yours to give and the host can stage one,
      // otherwise Open — unless this head's Start review job speaks (Open,
      // Open review, or Retry), which it does ahead of a reply too.
      trailing={
        <span
          className="flex"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            // Row movement works from the action too.
            if (
              onFocusSibling &&
              (event.key === "ArrowDown" || event.key === "ArrowUp")
            ) {
              event.preventDefault();
              onFocusSibling(event.key === "ArrowDown" ? 1 : -1);
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {actionButton}
        </span>
      }
    />
  );
});

/** A Start review job's line: in flight, started, or failed. */
const JOB_LINE_CLASS: Record<Exclude<PullRequestRowTone, "turn">, string> = {
  progress: "text-primary",
  success: "text-success",
  failure: "text-destructive",
};

interface Props {
  /** The app's ONE inventory projection (`hooks/usePullRequestInventory.ts`). */
  inventory: LoadState<PullRequestInventoryItem[]>;
  providerRefresh?: PullRequestRefreshProps | undefined;
  /** The detail pane owns the notice when it and the list are both visible. */
  showInventoryStatus?: boolean;
  /** Retry the inventory read, for the inline failure. */
  onReload: () => void;
  projects: ProjectRecord[];
  /** The pull request open in the main pane, for highlighting. */
  selected?: PullRequestTarget | null | undefined;
  onOpen: (target: PullRequestTarget) => void;
  density: RowDensity;
  /**
   * The cleanup queue (`hooks/useWorktreeCleanup.ts`), drawn under the
   * pull-request groups. Absent on a host that does not offer it.
   */
  cleanup?: WorktreeCleanupProps | undefined;
  /** Grouping and filters, from the bar above (`PullRequestListToolbar`). */
  listView?: PullRequestListView | undefined;
  /**
   * Review: open the draft and prepare its checkout (the App's
   * `usePullRequestReviewPreparation`). Absent = rows offer no Review.
   */
  onReview?: ((item: PullRequestInventoryItem) => void) | undefined;
  /** The row id whose review draft is staged, which then offers "Open review". */
  reviewing?: string | null | undefined;
  /** Every retained Start review job, from the topic's replica. */
  reviewJobs?: readonly PullRequestReviewJob[] | undefined;
  /** Retry a refused or failed job, from its row. Stable. */
  onRetryReviewJob?: ((jobId: string) => void) | undefined;
  /** Open a started job's review session, from its row. Stable. */
  onOpenSession?: ((sessionId: string) => void) | undefined;
}

/** What the browser needs to draw and act on the cleanup queue. */
export interface WorktreeCleanupProps {
  state: LoadState<WorktreeCleanupItem[]>;
  /** When the server built that answer; the rows' ages count from it. */
  fetchedAt: number | undefined;
  onReload: () => void;
  onOpenReport: (id: string) => void;
  selectedId?: string | undefined;
}

/**
 * @component PullRequestBrowser
 * @purpose The Pull Requests section's object browser: the pull requests that
 * want something from you, grouped by why (or by project, or not at all) and
 * filtered by the bar above it (`PullRequestListToolbar`).
 * @useWhen The sidebar's Pull Requests section is selected.
 * @avoidWhen Listing everything open on a repository — that is the Project
 * page's job; this is an inbox, and a colleague's pull request is not in it.
 * @intent Replaces the Worktrees inbox in this slot. The question moved: a
 * branch on disk was never the unit of work waiting on a human, the pull
 * request is, and the checkout is one of the things it is joined to. Grouping,
 * ordering, filters and the status vocabulary are all decided in
 * `lib/pullRequestInbox.ts` — this file resolves project labels once and
 * renders the five load states.
 * @related PullRequestDetailPage, pullRequestInbox (lib),
 * hooks/usePullRequestInventory.ts, Sidebar
 */
export function PullRequestBrowser({
  inventory,
  providerRefresh,
  showInventoryStatus = true,
  onReload,
  projects,
  selected,
  density,
  onOpen,
  cleanup,
  listView: listViewProp,
  onReview,
  reviewing,
  reviewJobs,
  onRetryReviewJob,
  onOpenSession,
}: Props) {
  useShortcuts(PULL_REQUEST_SHORTCUTS);
  const listView = listViewProp ?? DEFAULT_PULL_REQUEST_VIEW;

  const projectsById = useMemo(() => {
    const map = new Map<string, RowProject>();
    for (const project of projects)
      map.set(project.id, {
        key: projectDisplayKey(project),
        name: project.name,
        color: projectColor(project).dot,
      });
    return map;
  }, [projects]);
  const projectTitles = useMemo(
    () =>
      Object.fromEntries([...projectsById].map(([id, row]) => [id, row.name])),
    [projectsById],
  );

  const items = dataOf(inventory);
  const cleanupState = cleanup?.state;
  const showCleanup = listView.reasons.includes("cleanup");
  const cleanupInProject = useMemo(
    () =>
      showCleanup && cleanupState
        ? listView.projectId === null
          ? cleanupState
          : mapData(cleanupState, (rows) =>
              rows.filter(
                ({ worktree }) => worktree.projectId === listView.projectId,
              ),
            )
        : undefined,
    [cleanupState, showCleanup, listView.projectId],
  );
  const { view, foldedCleanup } = useMemo(() => {
    // An unanswered or failed cleanup read cannot replace the terminal PR row.
    const covered = new Set(
      cleanupInProject?.status === "error" || !cleanupInProject
        ? []
        : dataOf(cleanupInProject)?.map(({ worktree }) => worktree.id),
    );
    let foldedCleanup = false;
    const remaining = (items ?? []).filter((item) => {
      if (
        item.state === "open" ||
        !item.worktreeId ||
        !covered.has(item.worktreeId)
      )
        return true;
      foldedCleanup ||= matchesPullRequestView(item, listView);
      return false;
    });
    return {
      view: buildPullRequestInbox(remaining, {
        view: listView,
        projectLabels: projectTitles,
      }),
      foldedCleanup,
    };
  }, [items, cleanupInProject, listView, projectTitles]);

  const jobsByRow = useMemo(
    () => latestReviewJobs(reviewJobs ?? NO_JOBS),
    [reviewJobs],
  );

  // View reply/comment: the row's link opens the provider; this marks it read
  // and refetches so the row moves.
  const { mark: handleViewReply } = usePullRequestRepliesSeen({
    onDone: onReload,
  });

  const browser = useRef<HTMLDivElement>(null);
  const handleFocusSibling = useCallback((delta: 1 | -1) => {
    const selector = "[data-pull-request-row], [data-cleanup-row]";
    const from = document.activeElement?.closest<HTMLElement>(selector);
    if (!browser.current || !from) return;
    const rows = [
      ...browser.current.querySelectorAll<HTMLElement>(selector),
    ].filter((row) => !row.closest("[hidden], [inert]"));
    const index = rows.indexOf(from);
    if (index >= 0) rows[index + delta]?.focus({ preventScroll: false });
  }, []);

  // An unavailable PR inventory never hides the local cleanup queue.
  const cleanupSection =
    cleanup && cleanupInProject ? (
      <WorktreeCleanupSection
        cleanup={cleanupInProject}
        fetchedAt={cleanup.fetchedAt}
        projects={projectsById}
        density={density}
        onReload={cleanup.onReload}
        onOpenReport={cleanup.onOpenReport}
        onFocusSibling={handleFocusSibling}
        selectedId={cleanup.selectedId}
      />
    ) : null;

  // ONE tree whatever the inventory says, with the cleanup section in a fixed
  // place after it: an element that moved between two shapes would remount
  // and lose its filter.
  return (
    <div ref={browser} className="flex flex-col">
      {/* No gap between groups: a project band meets the last row above it
          on that row's own hairline. */}
      <div className="flex flex-col">
        {showInventoryStatus ? (
          <PullRequestInventoryStatus
            refresh={providerRefresh}
            hasSnapshot={items !== undefined}
            readError={errorOf(inventory)}
            onReload={onReload}
          />
        ) : null}
        {items === undefined ? (
          inventory.status === "loading" && showInventoryStatus ? (
            <InventoryPlaceholder />
          ) : null
        ) : (
          <InventoryRows
            view={view}
            filtered={pullRequestFilterCount(listView) > 0}
            foldedCleanup={foldedCleanup}
            showEmpty={
              providerRefresh?.notice !== "failed" && !errorOf(inventory)
            }
            saved={providerRefresh?.notice === "disabled"}
            limited={Boolean(providerRefresh?.limitation)}
            projectsById={projectsById}
            selected={selected}
            density={density}
            onOpen={onOpen}
            onReview={onReview}
            onViewReply={handleViewReply}
            reviewing={reviewing ?? null}
            onFocusSibling={handleFocusSibling}
            jobsByRow={jobsByRow}
            onRetryReviewJob={onRetryReviewJob}
            onOpenSession={onOpenSession}
          />
        )}
      </div>
      {cleanupSection}
    </div>
  );
}

/**
 * Reserved rows while the first local read or provider refresh is pending.
 * Once a snapshot lands, even a failed refresh keeps rendering it.
 */
function InventoryPlaceholder() {
  return (
    <div
      role="status"
      aria-label="Loading pull requests"
      className="flex flex-col gap-px"
    >
      {[0, 1, 2].map((row) => (
        <Skeleton key={row} className="h-11" />
      ))}
    </div>
  );
}

/** The answered inventory: the search box, its state, and the three groups. */
function InventoryRows({
  view,
  filtered,
  foldedCleanup,
  showEmpty,
  saved,
  limited,
  projectsById,
  selected,
  density,
  onOpen,
  onReview,
  onViewReply,
  reviewing,
  onFocusSibling,
  jobsByRow,
  onRetryReviewJob,
  onOpenSession,
}: {
  view: ReturnType<typeof buildPullRequestInbox>;
  /** The bar narrows the list, so an empty one says so. */
  filtered: boolean;
  foldedCleanup: boolean;
  /** An incomplete refresh cannot establish an empty inventory. */
  showEmpty: boolean;
  saved: boolean;
  /**
   * The lists could not read everything (`sync.limitations`): an empty list
   * proves nothing needs you only within what was read.
   */
  limited: boolean;
  projectsById: ReadonlyMap<string, RowProject>;
  selected: PullRequestTarget | null | undefined;
  density: RowDensity;
  onOpen: (target: PullRequestTarget) => void;
  onReview: ((item: PullRequestInventoryItem) => void) | undefined;
  onViewReply: (item: PullRequestInventoryItem, ids: readonly string[]) => void;
  reviewing: string | null;
  onFocusSibling: (delta: 1 | -1) => void;
  jobsByRow: ReadonlyMap<string, PullRequestReviewJob>;
  onRetryReviewJob: ((jobId: string) => void) | undefined;
  onOpenSession: ((sessionId: string) => void) | undefined;
}) {
  return (
    <>
      {view.empty && showEmpty ? (
        <EmptyBox>
          {foldedCleanup
            ? "Finished pull requests with a checkout are listed under Worktree cleanup."
            : filtered
              ? "No pull requests match these filters."
              : saved
                ? "No pull requests in the saved results."
                : limited
                  ? "No pull requests in the available results."
                  : "No pull requests need you right now. Ones you open, are assigned, asked to review (yourself or through a team) or reviewed, and merged ones still checked out locally appear here."}
        </EmptyBox>
      ) : null}

      {view.groups.map((group) => {
        const rows = group.items.map((item) => (
          <PullRequestRow
            key={pullRequestRowId(item)}
            item={item}
            project={projectsById.get(item.projectId)}
            // All FOUR components, or two rows highlight as one.
            active={isPullRequestTarget(item, selected)}
            density={density}
            reviewing={reviewing === pullRequestRowId(item)}
            reviewJob={jobsByRow.get(pullRequestRowId(item))}
            onOpen={onOpen}
            onReview={onReview}
            onRetryReviewJob={onRetryReviewJob}
            onOpenSession={onOpenSession}
            onViewReply={onViewReply}
            onFocusSibling={onFocusSibling}
          />
        ));
        // Flat: one list, nothing to head.
        if (!group.collapsible)
          return (
            <div key={group.id} className="flex flex-col">
              {rows}
            </div>
          );
        const color =
          group.projectId !== undefined
            ? projectsById.get(group.projectId)?.color
            : undefined;
        return (
          <ListGroupSection
            key={group.id}
            id={group.id}
            title={group.title}
            count={group.items.length}
            defaultOpen={group.defaultOpen}
            emphasis={group.emphasis}
            icon={
              group.projectId !== undefined ? (
                <FolderKanban
                  size={14}
                  className="shrink-0"
                  style={color ? { color } : undefined}
                  aria-hidden
                />
              ) : (
                <TurnIcon id={group.id} />
              )
            }
            // The open pull request must stay visible in its list.
            containsSelected={group.items.some((item) =>
              isPullRequestTarget(item, selected),
            )}
          >
            {rows}
          </ListGroupSection>
        );
      })}
    </>
  );
}

const TURN_ICON: Record<string, typeof Layers> = {
  "your-turn": CircleArrowRight,
  "their-turn": Hourglass,
  "waiting-on-ci": CircleDashed,
  done: CircleCheck,
  other: Layers,
  cleanup: GitMerge,
};

function TurnIcon({ id }: { id: string }) {
  const Icon = id.startsWith("date:")
    ? CalendarDays
    : (TURN_ICON[id] ?? Layers);
  return <Icon size={14} className="shrink-0" aria-hidden />;
}

const GROUP_BY_META: Record<
  PullRequestGroupBy,
  { label: string; Icon: typeof Layers; title: string }
> = {
  turn: {
    label: "By turn",
    Icon: CircleArrowRight,
    title: "Whose move it is: your turn first, cleanup last",
  },
  project: {
    label: "By project",
    Icon: FolderKanban,
    title: "One group per project",
  },
  date: {
    label: "By date",
    Icon: CalendarDays,
    title: "When each was last updated, newest first",
  },
};

/**
 * @component PullRequestListToolbar
 * @purpose The Pull Requests list's header bar, in the Tasks bar's shape: the
 * grouping as a quiet dropdown on the left, every filter behind one button on
 * the right whose badge counts the active ones, so a filtered list never
 * passes for the whole inventory.
 * @useWhen Above the section's scroll container (`Sidebar.tsx`), for the list
 * `PullRequestBrowser` draws with the same view.
 * @intent The view lives in browser-local prefs, so the bar and the list read
 * and write one value. The project options are the projects that HAVE pull
 * requests listed — a filter offering an empty project offers nothing. Its
 * `⋯` offers Refresh: the browser's poll only re-reads the server's snapshot,
 * which the server rebuilds every five minutes, so a change made on the
 * provider a minute ago needs an explicit "read the providers now". The hint
 * says how old the shown answer is, which is what decides whether to press it.
 */
export const PullRequestListToolbar = memo(function PullRequestListToolbar({
  view,
  onChange,
  inventory,
  projects,
  fetchedAt,
  refreshing,
  onRefresh,
}: {
  view: PullRequestListView;
  onChange: (patch: Partial<PullRequestListView>) => void;
  inventory: LoadState<PullRequestInventoryItem[]>;
  projects: ProjectRecord[];
  /** When the shown inventory was read from the providers. */
  fetchedAt: number | undefined;
  /** An explicit provider refresh is running. */
  refreshing: boolean;
  /** Read the providers now (`usePullRequestInventory().refresh`). */
  onRefresh: () => void;
}) {
  const items = dataOf(inventory);
  const projectOptions = useMemo(() => {
    const ids = new Set((items ?? []).map((item) => item.projectId));
    return projects
      .filter((project) => ids.has(project.id))
      .map((project) => ({
        id: project.id,
        key: projectDisplayKey(project),
        name: project.name,
        color: projectColor(project).dot,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [items, projects]);
  const active = pullRequestFilterCount(view);
  const meta = GROUP_BY_META[view.groupBy];
  const Icon = meta.Icon;
  const chosenProject = projectOptions.find(
    (project) => project.id === view.projectId,
  );
  const reasonsFiltered = reasonFilterActive(view.reasons);
  // Re-labelled whenever the bar renders, which every poll answer causes, so
  // the hint is never more than a poll behind.
  const updated = fetchedAt === undefined ? undefined : relativeTime(fetchedAt);
  const actions = useMemo<OverflowAction[]>(
    () => [
      {
        key: "refresh",
        icon: <RefreshCw />,
        label: "Refresh",
        onRun: onRefresh,
        busy: refreshing,
        ...(updated
          ? { hint: updated === "now" ? "just now" : `${updated} ago` }
          : {}),
      },
    ],
    [onRefresh, refreshing, updated],
  );
  return (
    <ListToolbar
      actions={actions}
      actionsLabel="More pull request actions"
      filter={
        <ListFilterPopover active={active} label="Filters">
          <PullRequestFilterFields
            view={view}
            onChange={onChange}
            projectOptions={projectOptions}
            chosenProject={chosenProject}
            reasonsFiltered={reasonsFiltered}
          />
        </ListFilterPopover>
      }
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="min-w-0 gap-1.5 font-medium"
              aria-label={`Group pull requests: ${meta.label}`}
            />
          }
        >
          <Icon className="text-muted-foreground" />
          <span className="truncate">{meta.label}</span>
          <ChevronDown className="text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {(Object.keys(GROUP_BY_META) as PullRequestGroupBy[]).map((id) => {
            const item = GROUP_BY_META[id];
            const ItemIcon = item.Icon;
            return (
              <DropdownMenuItem
                key={id}
                aria-current={id === view.groupBy || undefined}
                className="items-start"
                onClick={() => onChange({ groupBy: id })}
              >
                <ItemIcon className="mt-0.5" />
                <span className="flex min-w-0 flex-col">
                  <span className={id === view.groupBy ? "font-medium" : ""}>
                    {item.label}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {item.title}
                  </span>
                </span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* R2: a poll or an explicit refresh keeps the rows and says so here. */}
      {isPending(inventory) || refreshing ? (
        <RefreshIndicator label="Refreshing pull requests" />
      ) : null}
    </ListToolbar>
  );
});

interface FilterProjectOption {
  id: string;
  key: string;
  name: string;
  color: string;
}

/** The fields of the Pull Requests filter panel. */
function PullRequestFilterFields({
  view,
  onChange,
  projectOptions,
  chosenProject,
  reasonsFiltered,
}: {
  view: PullRequestListView;
  onChange: (patch: Partial<PullRequestListView>) => void;
  projectOptions: FilterProjectOption[];
  chosenProject: FilterProjectOption | undefined;
  reasonsFiltered: boolean;
}) {
  return (
    <>
      <PropertyLabel>Project</PropertyLabel>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label="Filter by project"
              className={`${PROPERTY_TRIGGER} min-w-0 justify-start`}
            />
          }
        >
          {chosenProject ? (
            <>
              <FolderKanban style={{ color: chosenProject.color }} />
              <span className="min-w-0 truncate">{chosenProject.name}</span>
            </>
          ) : (
            <>
              <FolderKanban className="text-muted-foreground" />
              <span className="text-muted-foreground">All projects</span>
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuItem
            aria-current={view.projectId === null || undefined}
            onClick={() => onChange({ projectId: null })}
          >
            <FolderKanban className="text-muted-foreground" />
            All projects
          </DropdownMenuItem>
          {projectOptions.map((project) => (
            <DropdownMenuItem
              key={project.id}
              aria-current={view.projectId === project.id || undefined}
              onClick={() => onChange({ projectId: project.id })}
            >
              <FolderKanban style={{ color: project.color }} />
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              <span className="text-xs text-muted-foreground">
                {project.key}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <PropertyLabel>Listed for</PropertyLabel>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label="Filter by reason"
              className={`${PROPERTY_TRIGGER} min-w-0 justify-start`}
            />
          }
        >
          <ListFilter className="text-muted-foreground" />
          <span
            className={`min-w-0 truncate ${reasonsFiltered ? "" : "text-muted-foreground"}`}
          >
            {reasonsFiltered
              ? PULL_REQUEST_REASON_FILTERS.filter((reason) =>
                  view.reasons.includes(reason.id),
                )
                  .map((reason) => reason.title)
                  .join(", ") || "Nothing"
              : "Every reason"}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {PULL_REQUEST_REASON_FILTERS.map((reason) => (
            <DropdownMenuCheckboxItem
              key={reason.id}
              checked={view.reasons.includes(reason.id)}
              closeOnClick={false}
              onCheckedChange={(checked) =>
                onChange({
                  reasons: checked
                    ? [...view.reasons, reason.id]
                    : view.reasons.filter(
                        (id: PullRequestReasonFilterId) => id !== reason.id,
                      ),
                })
              }
            >
              {reason.title}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <PropertyLabel>Drafts</PropertyLabel>
      <Button
        variant="ghost"
        size="sm"
        className={`${PROPERTY_TRIGGER} justify-start`}
        aria-pressed={view.hideDrafts}
        onClick={() => onChange({ hideDrafts: !view.hideDrafts })}
      >
        <GitPullRequestDraft className="text-muted-foreground" />
        <span className={view.hideDrafts ? "" : "text-muted-foreground"}>
          {view.hideDrafts ? "Hidden" : "Shown"}
        </span>
      </Button>
    </>
  );
}
