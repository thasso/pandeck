import type { PullRequestReviewJob } from "@assistant/shared/pullRequestReviewJobs";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { FileDiff } from "lucide-react";
import type {
  InboxPositionEntry,
  InitiativeSummary,
  ProjectRecord,
  PullRequestInventoryItem,
  SessionListItem,
  WorkflowRunCard,
  WorkflowRunSummary,
  WorktreeGitStatus,
  WorktreeRecord,
} from "@assistant/shared";
import { KNOWLEDGE_WORKTREE_ID, isShelvedSession } from "@assistant/shared";
import {
  PullRequestBrowser,
  PullRequestListToolbar,
  type WorktreeCleanupProps,
} from "./PullRequestBrowser.tsx";
import type { PullRequestInventoryNotice } from "../hooks/usePullRequestInventory.ts";
import { Badge } from "@/components/ui/badge";
import { ListRow } from "./common/ListRow.tsx";
import type {
  PullRequestListView,
  PullRequestTarget,
} from "../lib/pullRequestInbox.ts";
import { SessionInbox } from "./SessionInbox.tsx";
import { AttentionFilterControl } from "./AttentionFilterControl.tsx";
import {
  DEFAULT_ATTENTION_FILTERS,
  type AttentionFilters,
} from "../lib/attentionFilters.ts";
import { ListGroupSection } from "./ListGroupSection.tsx";
import { BacklogList } from "./BacklogList.tsx";
import {
  ProjectTreePane,
  type SelectedWorktreeFile,
} from "./ProjectTreePane.tsx";
import {
  WorktreeFileTree,
  useWorktreeFileTree,
} from "./worktree/WorktreeFileTree.tsx";
import { navigableSettingsGroups } from "./settingsSections.tsx";
import { PRIMARY_NAV_SLOTS } from "./primaryNavSections.tsx";
import { UnreadIcon } from "./UnreadDot.tsx";
import { SchedulesBrowser } from "./schedules/SchedulesBrowser.tsx";
import { needsAttentionCount } from "../lib/schedules.ts";
import type { ScheduleSummary } from "@assistant/shared/schedules";
import type { WatchSummary } from "@assistant/shared/watches";
import {
  NAV_CARD_INSET,
  PrimaryNav,
  type PrimaryNavSection,
} from "./shell/PrimaryNav.tsx";
import type { Task, TaskPlacement } from "../lib/backlogTree.ts";
import type { AssistantActions } from "../hooks/useAssistant.ts";
import type { BacklogState } from "../hooks/useBacklog.ts";
import type { BacklogDensity } from "../lib/backlogTreeModel.ts";
import type { LoadState } from "../lib/loadState.ts";
import type { WorktreeHostingMap } from "../lib/worktreeHosting.ts";
import type {
  ProjectListView,
  ProjectWorktreeFacts,
} from "../lib/projectListView.ts";
import { ProjectListToolbar } from "./ProjectListToolbar.tsx";
import type { DirtyWorktrees } from "../lib/worktreeDirty.ts";
import {
  NO_WORKTREE_STATUSES,
  rowWorktreeStatus,
} from "../lib/worktreeRowStatuses.ts";
import type { WorkflowIndicators } from "../lib/workflowIndicator.ts";
import { useListScroll } from "../hooks/useListScroll.ts";
import { useWorktreeWatches } from "../hooks/useWorktreeWatches.ts";
import { usePerfRenderCount } from "../lib/perfStats.ts";
import { createSessionInboxBarStore } from "../lib/sessionInboxBarStore.ts";
import { SessionInboxBarSlot } from "./SessionInboxBar.tsx";
import { BacklogListToolbar } from "./BacklogListToolbar.tsx";
import type { Prefs } from "../hooks/usePrefs.ts";
import { browserRowDensity, type RowDensity } from "../lib/rowDensity.ts";
import {
  initiativePath,
  type SettingsSection,
} from "../hooks/useSessionRouting.ts";
import {
  isNavAction,
  type NavAction,
  type NavSlot,
  type SidebarSection,
} from "../hooks/useSidebarSection.ts";

interface Props {
  sessions: SessionListItem[];
  archivedSessionCount: number;
  archivedSessionsLoaded: boolean;
  currentId: string | undefined;
  /** The viewed session after the app-level read dwell has elapsed. */
  readCurrentId: string | undefined;
  onSelect: (id: string) => void;
  /** Archive (archived=true) or restore (archived=false) a session. */
  onArchive: (id: string, archived: boolean) => void;
  /**
   * Settle a session out of the Sessions inbox working set (`settled=true`) or
   * bring it back. Distinct from archive: the session stays in the list.
   */
  onSettleSession: (id: string, settled: boolean) => void;
  /** Dismiss a session's rendered failure identity without settling it. */
  onDismissSessionFailure: (
    id: string,
    errorAt: number | undefined,
    outcomeRevision: number,
  ) => void;
  /** Close a stalled request from a card's owed-reply chip. */
  onWithdrawPeerRequest?: (requesterId: string, key: string) => void;
  /** Rename a session from the inbox card's overflow menu. The caller prompts. */
  onRenameSession: (id: string) => void;
  /** Delete a session from the focused row (`#` / Delete). The caller confirms. */
  onDeleteSession: (id: string) => void;
  /** Fetch archived session rows when the archived section is expanded. */
  onLoadArchivedSessions: () => void;
  /**
   * Bumping this token moves keyboard focus into the session list (active row
   * if any, otherwise the first row). Used when the user opens the Sessions
   * surface via the header Sessions button.
   */
  focusToken?: number;
  /** The selected primary section; owned by the app shell (useSidebarSection). */
  section: SidebarSection;
  /** User selected a primary section. */
  onSectionChange: (section: SidebarSection) => void;
  /**
   * User picked one of the app-level actions that share the navigation bar with
   * the sections (New Session, the Personal Assistant, Usage). They just navigate;
   * the sidebar itself does not change (ui-shell.md).
   */
  onNavAction: (action: NavAction) => void;
  /** Open the background-work registry from the inbox's global running line. */
  onOpenBackgroundTasks: () => void;
  /** Configured name of the singleton Personal Assistant, used as its slot label. */
  assistantLabel: string;
  assistantUnread?: boolean;
  /**
   * First run and its guided setup (`docs/onboarding.md`): the nav bar offers
   * only New Session (which shows the welcome screen, or leads back to the
   * setup chat) and Settings. The saved slot order is untouched.
   */
  firstRunNav?: boolean;
  /** Mobile (single-pane) layout: the sidebar renders as a full-screen overlay. */
  mobile: boolean;
  /** Hover "+" on task rows: start a session with that task as context. */
  /** Hover "+" on project rows: start a session with that project as context. */
  onStartSessionForProject: (id: string) => void;
  /** Whether each cached-capable list answered in this socket episode. */
  tasksFresh: boolean;
  projectsFresh: boolean;
  worktreesFresh: boolean;
  /** Task id currently open in the Task detail route, for highlighting. */
  selectedTaskId?: string | null;
  /** Fetch the Backlog list when no active topic subscription owns the read. */
  onLoadBacklog: () => void;
  /** A fresh tasks/projects/worktrees subscription is already reading these slots. */
  domainListsSubscribed?: boolean;
  /** Open a Task's detail (navigates to the Task detail route). */
  onOpenTask: (id: string) => void;
  /** A Task row's gutter action: open the session its work happens in. */
  onOpenSessionForTask: (sessionId: string) => void;
  /** Follow one of the links a Task row's second line draws (`TaskRowBody`). */
  onNavigate: (path: string) => void;
  /** …or start one, for a Task that has none yet. */
  onStartSessionForTask: (taskId: string, title: string) => void;
  /** Advance a Task's status (task → doing → done → task). */
  onCycleTaskStatus: (item: Task) => void;
  /** Persist a Backlog reorder (drag-and-drop in the Tasks section). */
  onReorderTasks: (orderedIds: string[], placements: TaskPlacement[]) => void;
  /** Project registry records for the Projects section. */
  projects: ProjectRecord[];
  /** Whether the Projects list has been fetched at least once. */
  projectsLoaded: boolean;
  projectMutations?: Record<string, LoadState<true>>;
  /** Project id currently open in the Project detail route, for highlighting. */
  selectedProjectId?: string | null;
  /** Fetch the Project registry list (called when the Projects section is shown and unloaded). */
  onLoadProjects: () => void;
  /** Persist a Project reorder/nesting change. */
  onReorderProjects: (
    orderedIds: string[],
    placements: { id: string; parentId?: string | null }[],
  ) => void;
  /** Open a Project's detail route. */
  onOpenProject: (id: string) => void;
  /** Live Initiative summaries, for the session cards' Initiative markers. */
  initiatives: readonly InitiativeSummary[];
  /** All known worktrees; null until first fetched. */
  worktrees: WorktreeRecord[] | null;
  /** Live git status per worktree id: what THIS socket episode observed. */
  worktreeStatuses: Record<string, WorktreeGitStatus>;
  /**
   * What git last said about each worktree, from the shell cache. Read by the
   * Projects tree's rows ALONE, so they paint at their real height on a cold
   * open; no surface that decides an ACTION from a status may read it
   * (`lib/worktreeRowStatuses.ts`).
   */
  lastKnownWorktreeStatuses?: Record<string, WorktreeGitStatus>;
  /**
   * The app's per-worktree PR/CI projection (`hooks/useWorktreeHosting.ts`): a
   * `comfortable` Task row states it as one delivery chip. It is app state
   * rather than this browser's own fetch — two pollers for one projection would
   * double the provider traffic and let the surfaces disagree.
   */
  worktreeHosting: WorktreeHostingMap;
  /**
   * The worktrees with uncommitted changes (`hooks/useDirtyWorktrees.ts`), for
   * the dirty dot on a two-line Task row. A DERIVED slice rather than the
   * statuses record this component already takes for its other browsers: those
   * re-render with the sidebar, while the Backlog under it is memoized and must
   * not repaint 226 rows every time a watcher reports a file count.
   */
  dirtyWorktrees: DirtyWorktrees;
  /** Active/paused Workflow Run markers per Task. */
  workflowIndicators: WorkflowIndicators;
  /**
   * Every Workflow Run, for the Sessions inbox's run items; null before the
   * first snapshot. The Backlog's own rows read the narrower
   * {@link Props.workflowIndicators} instead, which is what keeps 226 memoized
   * Task rows off every run broadcast.
   */
  workflowRuns: WorkflowRunSummary[] | null;
  /** The recipe projections by run id, as the server broadcasts them. */
  workflowCards: Record<string, WorkflowRunCard>;
  /** Open one Workflow Run on its Task, anchored at that run's own card. */
  onOpenWorkflowRun: (taskId: string, runId: string) => void;
  /** Settle one Workflow Run out of the Sessions inbox working set. */
  onSettleWorkflowRun: (runId: string, throughRevision: number) => void;
  /** Place Sessions inbox items where the user dragged them. */
  onSetInboxPositions: (positions: InboxPositionEntry[]) => void;
  /** The app's pull-request inventory (`hooks/usePullRequestInventory.ts`). */
  pullRequestInventory: LoadState<PullRequestInventoryItem[]>;
  /** Retry that read, behind the browser's inline failure. */
  onReloadPullRequests: () => void;
  /** Every retained Start review job, for the rows' status. */
  pullRequestReviewJobs?: readonly PullRequestReviewJob[];
  /** Retry a refused or failed Start review job from its row. */
  onRetryPullRequestReviewJob?: (jobId: string) => void;
  /** When the shown inventory was read from the providers. */
  pullRequestsFetchedAt: number | undefined;
  /** An explicit provider refresh is running. */
  pullRequestsRefreshing: boolean;
  /** Why the inventory needs an explicit refresh, if known. */
  pullRequestInventoryNotice?: PullRequestInventoryNotice | undefined;
  /** Why, for a failed notice. */
  pullRequestInventoryNoticeDetail?: string | undefined;
  /** What the answered lists could not read, whatever the notice. */
  pullRequestInventoryLimitation?: string | undefined;
  /** The Pull Requests bar's Refresh: read the providers now. */
  onRefreshPullRequests: () => void;
  /** The cleanup queue, under the pull requests. */
  worktreeCleanup?: WorktreeCleanupProps | undefined;
  /** The pull request open in the detail route, for highlighting. */
  selectedPullRequest?: PullRequestTarget | null;
  /** Open one pull request's detail route. */
  onOpenPullRequest: (target: PullRequestTarget) => void;
  /** A row's Review: open the draft and prepare its checkout. */
  onReviewPullRequest?: ((item: PullRequestInventoryItem) => void) | undefined;
  /** The row id whose review draft is staged ("Open review"). */
  reviewingPullRequest?: string | null | undefined;
  /** Worktree id currently open in the detail route, for highlighting. */
  selectedWorktreeId?: string | null;
  selectedWorktreeFile?: SelectedWorktreeFile | undefined;
  /** The Knowledge Base is turned on; off, its section is not offered. */
  knowledgeEnabled?: boolean;
  /** The Knowledge Base view the route is on, for highlighting. */
  knowledgeView?: KnowledgeView | null;
  /** Files with uncommitted edits in the Knowledge Base folder. */
  knowledgeUncommitted?: number;
  /** Open the Knowledge Base's files or its uncommitted changes. */
  onOpenKnowledge: (view: KnowledgeView) => void;
  /** The Knowledge Base file open in the route, for highlighting. */
  knowledgeFilePath?: string | null | undefined;
  /** The KB checkout status's `updatedAt`: a watcher push re-reads the tree. */
  knowledgeRefreshToken?: number;
  /** Open one Knowledge Base file in the main pane. */
  onOpenKnowledgeFile: (path: string) => void;
  /** The live Schedules (`docs/schedules.md`, Web): browser rows and nav count. */
  schedules: readonly ScheduleSummary[];
  /** The `schedules` topic has answered, so an empty list is really empty. */
  schedulesAnswered: boolean;
  scheduleListError: string | null;
  onRetrySchedules: () => void;
  /** The Schedule open in the detail route, for highlighting. */
  selectedScheduleId?: string | null;
  onOpenSchedule: (id: string) => void;
  /** Watch summaries for the Schedules browser's "All Watches" row. */
  watches: readonly WatchSummary[];
  /** A Watches route is open, for highlighting that row. */
  watchesSelected: boolean;
  onOpenWatches: () => void;
  /**
   * On a phone, the Schedules browser screen IS the page (`docs/schedules.md`,
   * Web): rendered in place of the minimal browser, with its own header and
   * scroll. Undefined on a wide layout, where the browser stays minimal.
   */
  schedulesScreen?: ReactNode;
  /** Fetch the worktree list (called when a section that joins worktrees is shown). */
  onLoadWorktrees: () => void;
  /** Open a worktree's detail route. */
  onOpenWorktree: (id: string) => void;
  /** Hover "+" on worktree rows: start a session executing in that worktree. */
  onStartSessionInWorktree: (id: string) => void;
  onRemoveWorktree?: ((id: string) => void) | undefined;
  /** Settings section currently active, for highlighting in the settings list. */
  activeSection?: SettingsSection | null;
  /** Called when a settings section is selected from the sidebar. */
  onOpenSection?: (section: SettingsSection) => void;
  /** The Backlog slices the Tasks section's shared list/controls read. */
  state: BacklogState;
  actions: AssistantActions;
  prefs: Prefs;
  onUpdatePrefs: (patch: Partial<Prefs>) => void;
}

/**
 * One destination in a section browser that lists views rather than objects
 * (Knowledge Base, Settings). `current` marks the open page for
 * assistive technology; `selected` only highlights.
 */
function BrowserRow({
  icon,
  label,
  current = false,
  selected = current,
  count = 0,
  density = "tight",
  onClick,
}: {
  icon: ReactNode;
  label: string;
  current?: boolean;
  selected?: boolean;
  count?: number;
  density?: RowDensity;
  onClick: () => void;
}) {
  return (
    <ListRow
      active={selected}
      density={density}
      render={<button type="button" />}
      aria-current={current ? "page" : undefined}
      onOpen={onClick}
      leading={icon}
      title={label}
      trailing={
        count > 0 ? <Badge variant="secondary">{count}</Badge> : undefined
      }
    />
  );
}

type KnowledgeView = "files" | "changes";

/**
 * The Knowledge Base section: the folder's own file tree, so the KB is browsed
 * right here and a file opens in the main pane. The edits not yet committed
 * sit above it as one row, only while there are any (or while it is open).
 */
function KnowledgeBrowser({
  active,
  filePath,
  refreshToken,
  uncommitted,
  onOpen,
  onOpenFile,
}: {
  active: KnowledgeView | null;
  filePath: string | undefined;
  refreshToken: number;
  uncommitted: number;
  onOpen: (view: KnowledgeView) => void;
  onOpenFile: (path: string) => void;
}) {
  const tree = useWorktreeFileTree({
    worktreeId: KNOWLEDGE_WORKTREE_ID,
    filePath,
    refreshToken,
  });
  return (
    <div className="flex flex-col gap-1">
      {uncommitted > 0 || active === "changes" ? (
        <BrowserRow
          icon={<FileDiff />}
          label="Uncommitted changes"
          current={active === "changes"}
          count={uncommitted}
          onClick={() => onOpen("changes")}
        />
      ) : null}
      <WorktreeFileTree
        tree={tree}
        selectedPath={active === "files" ? filePath : undefined}
        onSelectFile={(entry) => onOpenFile(entry.path)}
        ariaLabel="Knowledge Base files"
      />
    </div>
  );
}

/**
 * Which worktrees the visible browser needs live git status for: every listed
 * worktree in the Projects browser, and only the ones the Sessions inbox's own
 * cards reference. Sorted so the set has a stable identity.
 *
 * The Pull Requests browser is absent on purpose: its rows say only THAT a
 * local checkout exists, which is on the inventory already. The detail page is
 * what states that checkout's dirt and drift, and App holds the one watch it
 * needs beside the route that opened it.
 *
 * The Backlog is absent on purpose. Its Task rows carry a dirty marker too, but
 * the SAME rows are also on a project page, which this component never renders
 * — so App holds those watches beside the projection they belong with
 * (`hooks/useWorktreeWatches.ts`), and a phone with the sidebar closed keeps
 * them.
 */
export function sidebarWorktreeWatchIds(
  section: SidebarSection,
  sessions: SessionListItem[],
  visibleProjectWorktreeIds: string[],
): string[] {
  if (section === "projects") return visibleProjectWorktreeIds;
  // The Knowledge section's uncommitted count is the KB checkout's status.
  if (section === "knowledge") return [KNOWLEDGE_WORKTREE_ID];
  if (section !== "sessions") return [];
  const ids = new Set<string>();
  for (const session of sessions) {
    if (!session.archived && session.worktreeId && !isShelvedSession(session)) {
      ids.add(session.worktreeId);
    }
  }
  return [...ids].sort();
}

function SettingsSectionList({
  activeSection,
  onOpenSection,
  density,
}: {
  density: RowDensity;
  activeSection?: SettingsSection | null | undefined;
  onOpenSection?: ((section: SettingsSection) => void) | undefined;
}) {
  return (
    <div className="flex flex-col">
      {navigableSettingsGroups().map((group) => (
        <ListGroupSection
          key={group.id}
          id={`settings:${group.id}`}
          title={group.label}
          icon={group.icon}
          containsSelected={group.sections.some(
            (section) => section.id === activeSection,
          )}
        >
          <div className="flex flex-col">
            {group.sections.map((section) => (
              <BrowserRow
                key={section.id}
                icon={section.icon}
                label={section.label}
                selected={activeSection === section.id}
                density={density}
                onClick={() => onOpenSection?.(section.id)}
              />
            ))}
          </div>
        </ListGroupSection>
      ))}
    </div>
  );
}

/**
 * @component Sidebar
 * @purpose Global left navigation surface, split per app/web/docs/ui-shell.md into
 * the selected section's object browser and, pinned below it, the primary
 * navigation bar (Sessions/Tasks/Pull Requests/Projects/Knowledge/Settings).
 * @useWhen The app shell needs the left navigation rail (desktop inline panel or mobile full-screen overlay).
 * @avoidWhen Showing active-session context; use the session inspector for that. Not a layout decoration — it is a destination surface.
 * @intent Single scroll owner for the browser zone, which takes all the height the
 * nav bar does not need; the bar sits at the bottom so it is thumb-reachable on
 * mobile. Section selection is owned by the app shell (useSidebarSection) and
 * decoupled from the route; this component only renders and reports selection.
 * @perf Memoized, and it must stay that way: this is the left pane of EVERY
 * screen, so without it the Backlog's ~220 rows and every other browser
 * re-render on each streamed transcript token. That only holds while its props
 * are referentially stable — App keeps its handlers `useCallback`ed and hands
 * over the narrow `BacklogState` instead of the whole `UIState`.
 */
function SidebarImpl({
  sessions,
  archivedSessionCount,
  archivedSessionsLoaded,
  currentId,
  readCurrentId,
  onSelect,
  onArchive,
  onSettleSession,
  onDismissSessionFailure,
  onWithdrawPeerRequest,
  onRenameSession,
  onDeleteSession,
  onLoadArchivedSessions,
  focusToken,
  section,
  onSectionChange,
  onNavAction,
  onOpenBackgroundTasks,
  assistantLabel,
  assistantUnread = false,
  firstRunNav = false,
  mobile,
  onStartSessionForProject,
  tasksFresh,
  projectsFresh,
  worktreesFresh,
  selectedTaskId,
  onLoadBacklog,
  domainListsSubscribed = false,
  onOpenTask,
  onOpenSessionForTask,
  onStartSessionForTask,
  onNavigate,
  projects,
  projectsLoaded,
  projectMutations = {},
  selectedProjectId,
  onLoadProjects,
  onReorderProjects,
  onOpenProject,
  initiatives,
  worktrees,
  worktreeStatuses,
  lastKnownWorktreeStatuses = NO_WORKTREE_STATUSES,
  worktreeHosting,
  dirtyWorktrees,
  workflowIndicators,
  workflowRuns,
  workflowCards,
  onOpenWorkflowRun,
  onSettleWorkflowRun,
  onSetInboxPositions,
  pullRequestInventory,
  onReloadPullRequests,
  pullRequestReviewJobs,
  onRetryPullRequestReviewJob,
  pullRequestsFetchedAt,
  pullRequestsRefreshing,
  pullRequestInventoryNotice,
  pullRequestInventoryNoticeDetail,
  pullRequestInventoryLimitation,
  onRefreshPullRequests,
  worktreeCleanup,
  selectedPullRequest,
  onOpenPullRequest,
  onReviewPullRequest,
  reviewingPullRequest,
  selectedWorktreeId,
  selectedWorktreeFile,
  knowledgeEnabled = true,
  knowledgeView,
  knowledgeUncommitted = 0,
  onOpenKnowledge,
  knowledgeFilePath,
  knowledgeRefreshToken = 0,
  onOpenKnowledgeFile,
  schedules,
  schedulesAnswered,
  scheduleListError,
  onRetrySchedules,
  selectedScheduleId,
  onOpenSchedule,
  watches,
  watchesSelected,
  onOpenWatches,
  schedulesScreen,
  onLoadWorktrees,
  onOpenWorktree,
  onStartSessionInWorktree,
  onRemoveWorktree,
  activeSection,
  onOpenSection,
  state,
  actions,
  prefs,
  onUpdatePrefs,
}: Props) {
  usePerfRenderCount("Sidebar");
  const containerRef = useRef<HTMLElement | null>(null);
  // One scroll container serves every browser, so the reading position is
  // remembered PER SECTION: switching sections would otherwise open the next one
  // at the offset the last one was left at, and on a phone the whole sidebar is
  // unmounted the moment an object screen opens.
  const browserScrollRef = useListScroll({ listKey: `sidebar:${section}` });
  // The counts the attention list publishes for its bar, which this column
  // draws above the scroll container (`SessionInboxBarSlot`). One store for the
  // sidebar's life, so the prop the list gets never changes.
  const [inboxBarStore] = useState(createSessionInboxBarStore);
  const attentionFilters = prefs.attentionFilters ?? DEFAULT_ATTENTION_FILTERS;
  const updateAttentionFilters = useCallback(
    (filters: AttentionFilters) => onUpdatePrefs({ attentionFilters: filters }),
    [onUpdatePrefs],
  );
  const clearAttentionFilters = useCallback(
    () =>
      updateAttentionFilters({
        ...DEFAULT_ATTENTION_FILTERS,
        groupBy: attentionFilters.groupBy,
        sort: attentionFilters.sort,
      }),
    [updateAttentionFilters, attentionFilters.groupBy, attentionFilters.sort],
  );
  const attentionFilterControl = (
    <AttentionFilterControl
      filters={attentionFilters}
      onChange={updateAttentionFilters}
      projects={projects}
      projectsLoaded={projectsLoaded}
      sessions={sessions}
      worktrees={worktrees}
      workflowRuns={workflowRuns}
    />
  );
  // The Backlog's filters are a row of chips, so what they are short of is
  // WIDTH: on the rail they wrap into four lines at page sizing and two at the
  // rail's own, above rows that are two-line either way.
  const backlogToolbarDensity: BacklogDensity = browserRowDensity(mobile);

  // Fetch Backlog Tasks, Projects, or Worktrees the first time the matching
  // section is shown. The Projects browser also embeds worktrees, so it needs
  // the worktree list and live statuses too, and the Sessions inbox joins both
  // to resolve each card's Project/Worktree metadata without per-card requests.
  const requestedLists = useRef({
    tasks: false,
    projects: false,
    worktrees: false,
  });
  useEffect(() => {
    if (!state.connected) {
      requestedLists.current = {
        tasks: false,
        projects: false,
        worktrees: false,
      };
      return;
    }
    // A fresh topic subscription is the read and will replace cached lists in
    // place; sending these one-off commands too would duplicate the payloads.
    if (domainListsSubscribed) return;
    // The Sessions inbox joins Tasks too (a card names the ONE Task it
    // belongs to), so it takes the same one-off load — not a subscription.
    // The Pull Requests browser resolves its Task joins against the same list,
    // so it takes the same ONE-OFF load the Tasks and Sessions sections make.
    if (
      (section === "tasks" ||
        section === "sessions" ||
        section === "pull-requests") &&
      !tasksFresh &&
      !requestedLists.current.tasks
    ) {
      requestedLists.current.tasks = true;
      onLoadBacklog();
    }
    if (
      (section === "tasks" ||
        section === "projects" ||
        section === "pull-requests" ||
        section === "sessions") &&
      !projectsFresh &&
      !requestedLists.current.projects
    ) {
      requestedLists.current.projects = true;
      onLoadProjects();
    }
    if (
      (section === "projects" ||
        section === "pull-requests" ||
        section === "sessions") &&
      !worktreesFresh &&
      !requestedLists.current.worktrees
    ) {
      requestedLists.current.worktrees = true;
      onLoadWorktrees();
    }
  }, [
    section,
    state.connected,
    domainListsSubscribed,
    tasksFresh,
    onLoadBacklog,
    projectsFresh,
    onLoadProjects,
    worktreesFresh,
    onLoadWorktrees,
  ]);

  const activeProjects = useMemo(
    () => projects.filter((project) => project.status !== "archived"),
    [projects],
  );
  // The Projects browser's grouping and filters, browser-local like the
  // other lists': the bar above the tree writes them, the tree reads them.
  const projectListView = useMemo<ProjectListView>(
    () => ({
      groupBy: prefs.projectGroupBy,
      projectId: prefs.projectFilterId,
      showArchived: prefs.projectShowArchived,
      worktrees: prefs.projectWorktreeFilter,
    }),
    [
      prefs.projectGroupBy,
      prefs.projectFilterId,
      prefs.projectShowArchived,
      prefs.projectWorktreeFilter,
    ],
  );
  const setProjectListView = useCallback(
    (patch: Partial<ProjectListView>) =>
      onUpdatePrefs({
        ...(patch.groupBy !== undefined
          ? { projectGroupBy: patch.groupBy }
          : {}),
        ...(patch.projectId !== undefined
          ? { projectFilterId: patch.projectId }
          : {}),
        ...(patch.showArchived !== undefined
          ? { projectShowArchived: patch.showArchived }
          : {}),
        ...(patch.worktrees !== undefined
          ? { projectWorktreeFilter: patch.worktrees }
          : {}),
      }),
    [onUpdatePrefs],
  );
  const shownProjects = projectListView.showArchived
    ? projects
    : activeProjects;
  // The one place in this file the remembered statuses are read: a tree row
  // falls back to what git last said until its own watch answers, so a cold
  // Projects tab does not grow row by row (`lib/worktreeRowStatuses.ts`).
  const remembered = lastKnownWorktreeStatuses;
  const projectRowStatus = useCallback(
    (id: string) => rowWorktreeStatus(worktreeStatuses, remembered, id),
    [worktreeStatuses, remembered],
  );
  // Every worktree's facts, not only the rows on screen: a filter decides
  // which Projects rows those are, from the same row status.
  const projectWorktreeFacts = useCallback(
    (worktree: WorktreeRecord): ProjectWorktreeFacts => {
      const status = projectRowStatus(worktree.id);
      return {
        changed: Boolean(status && (status.dirty || status.ahead > 0)),
        pullRequest: worktreeHosting[worktree.id]?.pr?.state === "open",
        changedAt: status?.changedAt,
      };
    },
    [projectRowStatus, worktreeHosting],
  );
  const [visibleProjectWorktreeIds, setVisibleProjectWorktreeIds] = useState<
    string[]
  >([]);
  // `ProjectTreePane` rebuilds this list on every tree rebuild, so a list
  // rebroadcast hands back the same ids in a fresh array. Keep the PREVIOUS
  // array when the ids are unchanged: React then bails out of the re-render
  // entirely, and the set below stays referentially stable for its consumers.
  // A card's Initiative marker opens its page, the map, by its canonical route.
  const openInitiative = useCallback(
    (initiativeId: string) => onNavigate(initiativePath(initiativeId)),
    [onNavigate],
  );
  const onVisibleProjectWorktreeIds = useCallback((ids: string[]) => {
    setVisibleProjectWorktreeIds((current) =>
      current.length === ids.length && current.every((id, i) => id === ids[i])
        ? current
        : ids,
    );
  }, []);
  const visibleBrowserWorktreeIds = useMemo(
    () => [...new Set(visibleProjectWorktreeIds)].sort(),
    [visibleProjectWorktreeIds],
  );
  const visibleBrowserWorktreeSet = useMemo(
    () => new Set(visibleBrowserWorktreeIds),
    [visibleBrowserWorktreeIds],
  );
  const projectSessionCache = useRef<{
    key: string;
    value: SessionListItem[];
  }>({ key: "", value: [] });
  const activeProjectIds = new Set(shownProjects.map((project) => project.id));
  const projectWorktrees = (worktrees ?? []).filter((worktree) =>
    activeProjectIds.has(worktree.projectId),
  );
  const projectWorktreeIds = new Set(
    projectWorktrees.map((worktree) => worktree.id),
  );
  const projectSessionIds = new Set(
    projectWorktrees.flatMap((worktree) => worktree.sessionIds),
  );
  const projectSessions = sessions.filter(
    (session) =>
      projectSessionIds.has(session.id) ||
      (session.projectId && activeProjectIds.has(session.projectId)) ||
      (session.worktreeId && projectWorktreeIds.has(session.worktreeId)),
  );
  const projectSessionKey = JSON.stringify(projectSessions);
  if (projectSessionCache.current.key !== projectSessionKey)
    projectSessionCache.current = {
      key: projectSessionKey,
      value: projectSessions,
    };
  const projectStatusCache = useRef<{
    key: string;
    value: Record<string, WorktreeGitStatus>;
  }>({ key: "", value: {} });
  const projectStatusKey = (worktrees ?? [])
    .filter((worktree) => visibleBrowserWorktreeSet.has(worktree.id))
    .map((worktree) => [worktree.id, projectRowStatus(worktree.id)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, status]) => `${id}:${JSON.stringify(status ?? null)}`)
    .join("|");
  if (projectStatusCache.current.key !== projectStatusKey) {
    projectStatusCache.current = {
      key: projectStatusKey,
      value: Object.fromEntries(
        (worktrees ?? [])
          .filter((worktree) => visibleBrowserWorktreeSet.has(worktree.id))
          .flatMap((worktree) => {
            const status = projectRowStatus(worktree.id);
            return status ? [[worktree.id, status] as const] : [];
          }),
      ),
    };
  }

  // While the Projects or Worktrees browser is visible, subscribe to every
  // listed worktree so dirty-file indicators stay current instead of only
  // updating for the currently open worktree detail page. The Sessions inbox
  // watches only the DISTINCT worktrees its unsettled working-set cards
  // reference. Settled history renders compact rows with no dirty marker and
  // must not turn every reconnect into one forced git scan per old worktree.
  useWorktreeWatches({
    ids:
      section === "knowledge" && !knowledgeEnabled
        ? []
        : sidebarWorktreeWatchIds(section, sessions, visibleBrowserWorktreeIds),
    connected: state.connected,
    actions,
  });

  // Desktop only, like every producer of the token. This effect also runs on
  // MOUNT, and a phone mounts the browser afresh each time its screen opens:
  // focusing the first row there scrolls it into view (WebKit honours that
  // even for an off-screen row) and wipes out the position `useListScroll`
  // has just restored.
  useEffect(() => {
    if (mobile || focusToken === undefined || section !== "sessions") return;
    const container = containerRef.current;
    if (!container) return;
    // Prefer the active row so keyboard users land on what they were viewing.
    const active = container.querySelector<HTMLElement>(
      '[data-session-row][data-session-row-active="true"]',
    );
    const target =
      active ?? container.querySelector<HTMLElement>("[data-session-row]");
    if (target) target.focus({ preventScroll: false });
  }, [focusToken, section, mobile]);

  // Sections and actions are one flat, user-ordered row: same slot width, same
  // treatment. Only the handler differs, and only the assistant's label is dynamic.
  // The Pull Requests list's grouping and filters, browser-local like the
  // Backlog's: the bar above the list writes them, the list reads them.
  const pullRequestListView = useMemo<PullRequestListView>(
    () => ({
      groupBy: prefs.pullRequestGroupBy,
      projectId: prefs.pullRequestProjectFilter,
      reasons: prefs.pullRequestShownReasons,
      hideDrafts: prefs.pullRequestHideDrafts,
    }),
    [
      prefs.pullRequestGroupBy,
      prefs.pullRequestProjectFilter,
      prefs.pullRequestShownReasons,
      prefs.pullRequestHideDrafts,
    ],
  );
  const setPullRequestListView = useCallback(
    (patch: Partial<PullRequestListView>) =>
      onUpdatePrefs({
        ...(patch.groupBy !== undefined
          ? { pullRequestGroupBy: patch.groupBy }
          : {}),
        ...(patch.projectId !== undefined
          ? { pullRequestProjectFilter: patch.projectId }
          : {}),
        ...(patch.reasons !== undefined
          ? { pullRequestShownReasons: [...patch.reasons] }
          : {}),
        ...(patch.hideDrafts !== undefined
          ? { pullRequestHideDrafts: patch.hideDrafts }
          : {}),
      }),
    [onUpdatePrefs],
  );
  const scheduleAttention = needsAttentionCount(schedules);
  const navSlots: Array<PrimaryNavSection<NavSlot>> = prefs.navSlots
    .filter((id) => !firstRunNav || id === "new-session" || id === "settings")
    .filter((id) => id !== "knowledge" || knowledgeEnabled)
    .map((id) => ({
      id,
      ...PRIMARY_NAV_SLOTS[id],
      ...(id === "assistant"
        ? {
            label: assistantLabel,
            icon: (
              <UnreadIcon
                icon={PRIMARY_NAV_SLOTS[id].icon}
                unread={assistantUnread}
              />
            ),
          }
        : {}),
      // The one counted slot (U1): the nav draws it where it cannot cover
      // the label, and the slot keeps its width.
      ...(id === "schedules" && scheduleAttention > 0
        ? {
            count: scheduleAttention,
            accessibleLabel: `Schedules, ${scheduleAttention} need attention`,
          }
        : {}),
    }));

  return (
    // `relative` because on a phone the nav bar is a `BottomCard` positioned in
    // this box rather than a row in this column, and the browser then has to keep
    // its own last rows clear of it.
    <aside
      ref={containerRef}
      className="relative flex h-full w-full shrink-0 flex-col overflow-hidden surface-sidebar border-border desktop:border-r"
    >
      {/* The attention list's counts bar (or the Tasks toolbar), above the
          scroll container: it stays put without the scrollbar running through
          it. */}
      {section === "sessions" ? (
        <div className="shrink-0">
          <SessionInboxBarSlot
            store={inboxBarStore}
            filterControl={attentionFilterControl}
            onOpenBackgroundTasks={onOpenBackgroundTasks}
          />
        </div>
      ) : section === "pull-requests" ? (
        <div className="shrink-0">
          <PullRequestListToolbar
            view={pullRequestListView}
            onChange={setPullRequestListView}
            inventory={pullRequestInventory}
            projects={projects}
            fetchedAt={pullRequestsFetchedAt}
            refreshing={pullRequestsRefreshing}
            onRefresh={onRefreshPullRequests}
          />
        </div>
      ) : section === "projects" ? (
        <div className="shrink-0">
          <ProjectListToolbar
            view={projectListView}
            projects={shownProjects}
            onChange={setProjectListView}
          />
        </div>
      ) : section === "tasks" ? (
        <div className="shrink-0">
          <BacklogListToolbar
            state={state}
            prefs={prefs}
            onUpdatePrefs={onUpdatePrefs}
            density={backlogToolbarDensity}
            bar
          />
        </div>
      ) : null}
      {mobile && section === "schedules" && schedulesScreen ? (
        <div
          className="flex min-h-0 flex-1 flex-col"
          style={{ paddingBottom: NAV_CARD_INSET }}
        >
          {schedulesScreen}
        </div>
      ) : (
        <div
          ref={browserScrollRef}
          // The shared inset every browser reads its first row in — except the
          // attention list, Settings groups and the Tasks and Projects trees,
          // which run edge to
          // edge: their
          // rows are divided by hairlines, which a side inset would leave
          // hanging in empty space. `isolate` keeps the rows' z-indexes inside this
          // box, which holds them under its scrollbar in WebKit: there a row or
          // sticky band stacked outside the box can paint over an overlay one.
          className={`isolate min-h-0 flex-1 overflow-y-auto pb-2 ${
            section === "sessions" || section === "settings"
              ? ""
              : section === "pull-requests" ||
                  section === "projects" ||
                  (section === "tasks" &&
                    (prefs.backlogView === "focus" ||
                      (prefs.backlogView === "backlog" &&
                        prefs.backlogViewMode === "project")))
                ? // Flush under its bar: a group band meets the bar's hairline
                  // the way a row meets the one above it. A top padding would
                  // also hold a sticky band that far below the edge, leaving a
                  // strip for rows to scroll through above it.
                  ""
                : section === "tasks"
                  ? "pt-1"
                  : "px-1 pt-2 sm:px-2"
          }`}
          style={mobile ? { paddingBottom: NAV_CARD_INSET } : undefined}
        >
          {section === "settings" ? (
            <SettingsSectionList
              density={browserRowDensity(mobile)}
              activeSection={activeSection}
              onOpenSection={onOpenSection}
            />
          ) : section === "tasks" ? (
            <BacklogList
              state={state}
              actions={actions}
              prefs={prefs}
              onUpdatePrefs={onUpdatePrefs}
              selectedId={selectedTaskId ?? null}
              onOpenTask={onOpenTask}
              onOpenSession={onOpenSessionForTask}
              onStartSessionForTask={onStartSessionForTask}
              onNavigate={onNavigate}
              hosting={worktreeHosting}
              dirtyWorktrees={dirtyWorktrees}
              workflowIndicators={workflowIndicators}
              density={browserRowDensity(mobile)}
              flush
              externalToolbar
            />
          ) : section === "projects" ? (
            <>
              <ProjectTreePane
                projects={shownProjects}
                view={projectListView}
                worktreeFacts={projectWorktreeFacts}
                selectedId={selectedProjectId}
                density={browserRowDensity(mobile)}
                loading={!projectsLoaded}
                reorderState={projectMutations["registry:reorder"]}
                relationsLoading={worktrees === null}
                sessions={projectSessionCache.current.value}
                currentSessionId={currentId}
                worktrees={worktrees}
                worktreeStatuses={projectStatusCache.current.value}
                selectedWorktreeId={selectedWorktreeId}
                selectedFile={selectedWorktreeFile}
                onReorder={onReorderProjects}
                onOpenProject={onOpenProject}
                onOpenSession={onSelect}
                onOpenWorktree={onOpenWorktree}
                onStartSession={onStartSessionForProject}
                onStartSessionInWorktree={onStartSessionInWorktree}
                onRemoveWorktree={onRemoveWorktree}
                onVisibleWorktreeIdsChange={onVisibleProjectWorktreeIds}
                onNavigate={onNavigate}
                flush
              />
            </>
          ) : section === "pull-requests" ? (
            <PullRequestBrowser
              inventory={pullRequestInventory}
              providerRefresh={{
                notice: pullRequestInventoryNotice,
                detail: pullRequestInventoryNoticeDetail,
                limitation: pullRequestInventoryLimitation,
                refreshing: pullRequestsRefreshing,
                onRefresh: onRefreshPullRequests,
              }}
              showInventoryStatus={!selectedPullRequest}
              onReload={onReloadPullRequests}
              projects={projects}
              selected={selectedPullRequest}
              onOpen={onOpenPullRequest}
              // The host's call, as everywhere else: a phone screen gets
              // thumb-sized rows, the rail keeps its tight ones.
              density={browserRowDensity(mobile)}
              cleanup={worktreeCleanup}
              listView={pullRequestListView}
              onReview={onReviewPullRequest}
              reviewing={reviewingPullRequest}
              reviewJobs={pullRequestReviewJobs}
              onRetryReviewJob={onRetryPullRequestReviewJob}
              onOpenSession={onSelect}
            />
          ) : section === "schedules" ? (
            <SchedulesBrowser
              schedules={schedules}
              answered={schedulesAnswered}
              listError={scheduleListError}
              onRetry={onRetrySchedules}
              selectedId={selectedScheduleId ?? null}
              density={browserRowDensity(mobile)}
              onOpen={onOpenSchedule}
              watches={watches}
              watchesSelected={watchesSelected}
              onOpenWatches={onOpenWatches}
            />
          ) : section === "knowledge" && !knowledgeEnabled ? (
            <p className="px-2.5 py-2 text-sm text-muted-foreground">
              The Knowledge Base is turned off in Settings.
            </p>
          ) : section === "knowledge" ? (
            <KnowledgeBrowser
              active={knowledgeView ?? null}
              filePath={knowledgeFilePath ?? undefined}
              refreshToken={knowledgeRefreshToken}
              uncommitted={knowledgeUncommitted}
              onOpen={onOpenKnowledge}
              onOpenFile={onOpenKnowledgeFile}
            />
          ) : (
            <SessionInbox
              barStore={inboxBarStore}
              filters={attentionFilters}
              filterControl={attentionFilterControl}
              onClearFilters={clearAttentionFilters}
              sessions={sessions}
              archivedSessionCount={archivedSessionCount}
              archivedSessionsLoaded={archivedSessionsLoaded}
              currentId={currentId}
              readCurrentId={readCurrentId}
              projects={projects}
              worktrees={worktrees}
              tasks={state.taskList?.items ?? []}
              workflowRuns={workflowRuns}
              workflowCards={workflowCards}
              worktreeStatuses={worktreeStatuses}
              animateListChanges={prefs.animateListChanges}
              // The host's call, like the Backlog toolbar's: a phone screen gets
              // thumb-sized rows, the rail keeps its tight ones.
              density={browserRowDensity(mobile)}
              onSelect={onSelect}
              onSettle={onSettleSession}
              onDismissFailure={onDismissSessionFailure}
              onWithdrawPeerRequest={onWithdrawPeerRequest}
              onArchive={onArchive}
              onDeleteSession={onDeleteSession}
              onRenameSession={onRenameSession}
              onLoadArchivedSessions={onLoadArchivedSessions}
              onOpenBackgroundTasks={onOpenBackgroundTasks}
              onOpenProject={onOpenProject}
              onOpenTask={onOpenTask}
              onOpenWorkflowRun={onOpenWorkflowRun}
              onSettleWorkflowRun={onSettleWorkflowRun}
              initiatives={initiatives}
              onOpenInitiative={openInitiative}
              onSetInboxPositions={onSetInboxPositions}
              onOpenWorktree={onOpenWorktree}
            />
          )}
        </div>
      )}

      <PrimaryNav
        sections={navSlots}
        activeId={section}
        onSelect={(id) =>
          isNavAction(id) ? onNavAction(id) : onSectionChange(id)
        }
        mobile={mobile}
        onCustomizeOrder={
          onOpenSection ? () => onOpenSection("appearance") : undefined
        }
      />
    </aside>
  );
}

export const Sidebar = memo(SidebarImpl);
