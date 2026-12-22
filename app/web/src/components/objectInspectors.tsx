import { runtimeLabel } from "./common/runtimeLabel.ts";
import { useId, useMemo, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  Cpu,
  BookOpen,
  Check,
  CheckCircle2,
  Circle,
  ClipboardList,
  ExternalLink,
  Eye,
  FolderKanban,
  FolderX,
  GitBranch,
  GitBranchPlus,
  GitFork,
  GitMerge,
  House,
  ListChecks,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  SearchCheck,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Undo2,
  UserCheck,
  Waypoints,
  Workflow,
  RefreshCw,
} from "lucide-react";
import {
  isSubscriptionAccountKind,
  providerLabel,
  MIN_SESSION_PEER_TURN_CAP,
  MAX_SESSION_PEER_TURN_CAP,
  DEFAULT_SESSION_PEER_TURN_CAP,
  type ProjectRecord,
  type ProjectStatus,
  type PullRequestInventoryItem,
  type SessionForkOrigin,
  type PeerPromptPeerSummary,
  type PeerPromptState,
  type SessionListItem,
  type SettableSpawnOwnership,
  type TaskBackRef,
  type TaskInitiativeRef,
  type TaskStatus,
  type TaskSummary,
  type ThinkingLevel,
  type CredentialProfileProvider,
  type WorktreeComment,
  type WorktreeGitStatus,
  type WorktreeRecord,
  type WorktreeReviewSet,
} from "@assistant/shared";
import { ownedBySessionTree } from "@assistant/shared/sessionTreeWorktrees";
import type { Task } from "../lib/backlogTree.ts";
import { taskWorktreeIds } from "../lib/taskActivity.ts";
import type { WorktreeHostingMap } from "../lib/worktreeHosting.ts";
import {
  Inspector,
  InspectorFacts,
  InspectorSection,
  useInspectorAct,
  type InspectorAction,
  type InspectorRelationGroup,
} from "./shell/Inspector.tsx";
import { TranscriptViewRows, type ChatViewPrefs } from "./ChatHeaderMenu.tsx";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "./ui/select.tsx";
import { THINKING_LABELS } from "./common/ModelThinkingSelect.tsx";
import { ProviderIcon } from "./common/ProviderIcon.tsx";
import {
  SessionRuntimeSection,
  type SessionRuntimeControl,
} from "./SessionRuntimeSection.tsx";
import { Button } from "./ui/button.tsx";
import { useDialogs } from "./common/dialogs.tsx";
import { ProjectTreePane } from "./ProjectTreePane.tsx";
import {
  PROPERTY_TRIGGER,
  PropertyLabel,
  PropertyList,
  PropertyText,
} from "./common/PropertyList.tsx";
import {
  EmptyBox,
  ErrorNote,
  RefreshIndicator,
  Skeleton,
  Spinner,
} from "./common/load.tsx";
import {
  dataOf,
  errorOf,
  isPending,
  type LoadState,
} from "../lib/loadState.ts";
// Free of the `diff/` stack on purpose (see worktree/CLAUDE.md), so the review
// roster can live in this main-bundle module.
import { worktreeReviewThreads } from "./worktree/worktreeReview.tsx";
import { ReviewCommentList } from "./review/ReviewCommentList.tsx";
import { Badge } from "@/components/ui/badge";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item";
import { ProjectSettingsFields } from "./ProjectSettingsFields.tsx";
import { ProjectLocalPathsSection } from "./ProjectLocalPaths.tsx";
import {
  WorktreeDeliverySection,
  useWorktreeDelivery,
} from "./worktree/WorktreeDelivery.tsx";
import { usePullRequestActions } from "./pullRequest/PullRequestActions.tsx";
import {
  PullRequestInventoryStatus,
  type PullRequestRefreshProps,
} from "./pullRequest/PullRequestInventoryStatus.tsx";
import {
  hostingProviderLabel,
  pullRequestMergeBlockedReason,
  pullRequestRowId,
  pullRequestSessionIds,
  resolveJoinRows,
  type JoinSource,
  type PullRequestJoinSources,
} from "../lib/pullRequestInbox.ts";
import {
  classifySessionStatus,
  tierForStatus,
  waitingForSlotLabel,
  type SessionInboxCard,
} from "../lib/sessionInbox.ts";
import {
  SpawnedSessionLedgeRow,
  type SessionRowFact,
} from "./SpawnedSessionsLedge.tsx";
import { WorktreeLineDelta, WorktreeList } from "./worktreeRowParts.tsx";
import { TaskLinkList, type TaskLinkItem } from "./TaskLinkList.tsx";
import { TaskInitiativeList } from "./TaskInitiativeList.tsx";
import { projectColor } from "../lib/projectDisplay.ts";
import { relativeTime } from "../lib/sessionRows.ts";
import { useElapsedNow } from "./useElapsedNow.ts";

/** A resolved reference to another work-graph object. */
export interface ObjectRef {
  kind: "task" | "project" | "session" | "worktree" | "knowledge";
  id: string;
  title: string;
  subtitle?: string;
  counters?: { additions: number; deletions: number };
  /** Task status shown as the relation icon when kind is task. */
  taskStatus?: TaskStatus;
  /** Open Tasks a task ref waits on (`TaskSummary.openBlockerCount`). */
  taskOpenBlockerCount?: number;
  /** True when a linked session is currently running. */
  running?: boolean;
  /**
   * How a SESSION is tied to the inspected object, for its row's details
   * (`SpawnedSessionLedgeRow`), which carry no subtitle.
   */
  facts?: ObjectRefFact[];
  /** A project's identity, so its row reads as it does everywhere else. */
  project?: Pick<ProjectRecord, "id" | "key" | "name" | "color">;
  /** A worktree's full record, so a group of them is drawn as `WorktreeList`. */
  worktree?: { record: WorktreeRecord; status?: WorktreeGitStatus | undefined };
  children?: ObjectRef[];
}

/** A session row fact; one naming a Task (`taskId`) links to it. */
type ObjectRefFact = Omit<SessionRowFact, "onOpen"> & { taskId?: string };

function projectObjectRef(
  project: Pick<ProjectRecord, "id" | "key" | "name" | "color">,
  subtitle?: string,
): ObjectRef {
  return {
    kind: "project",
    id: project.id,
    title: `${project.key} · ${project.name}`,
    ...(subtitle !== undefined ? { subtitle } : {}),
    project,
  };
}

export type WorktreeRelationSource = Pick<WorktreeRecord, "id" | "branch"> &
  Partial<Pick<WorktreeRecord, "projectId" | "path" | "isMain">>;

function basename(path: string | undefined): string | undefined {
  const cleaned = path?.replace(/[\\/]+$/, "");
  if (!cleaned) return undefined;
  return cleaned.split(/[\\/]/).pop() || undefined;
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function worktreeStatusSummary(
  status: WorktreeGitStatus | undefined,
): string[] {
  if (!status) return [];
  return [
    ...(status.filesChanged > 0 ? [plural(status.filesChanged, "file")] : []),
    ...(status.untracked > 0 ? [plural(status.untracked, "untracked")] : []),
  ];
}

function worktreeCounters(
  status: WorktreeGitStatus | undefined,
): ObjectRef["counters"] {
  if (
    !status ||
    (status.filesChanged === 0 &&
      status.untracked === 0 &&
      status.additions === 0 &&
      status.deletions === 0)
  )
    return undefined;
  return { additions: status.additions, deletions: status.deletions };
}

function worktreeDisplayName(
  worktree: WorktreeRelationSource,
  status?: WorktreeGitStatus,
): string {
  if (worktree.isMain) return status?.branch ?? worktree.branch;
  return basename(worktree.path) ?? status?.branch ?? worktree.branch;
}

function worktreeObjectRef(
  worktree: WorktreeRelationSource,
  _projects: ProjectRecord[],
  status?: WorktreeGitStatus,
): ObjectRef {
  const branch = status?.branch ?? worktree.branch;
  const subtitle = [`branch ${branch}`, ...worktreeStatusSummary(status)].join(
    " · ",
  );
  const countersValue = worktreeCounters(status);
  return {
    kind: "worktree",
    id: worktree.id,
    title: worktreeDisplayName(worktree, status),
    subtitle,
    ...(countersValue !== undefined ? { counters: countersValue } : {}),
    ...(isWorktreeRecord(worktree)
      ? { worktree: { record: worktree, status } }
      : {}),
  };
}

/** Whether a relation source is the full record (not a stand-in by id). */
function isWorktreeRecord(
  worktree: WorktreeRelationSource,
): worktree is WorktreeRecord {
  return "baseBranch" in worktree && "updatedAt" in worktree;
}

export function worktreeObjectTreeRefs(
  worktree: WorktreeRelationSource,
  projects: ProjectRecord[],
  status?: WorktreeGitStatus,
): ObjectRef[] {
  const worktreeRef = worktreeObjectRef(worktree, projects, status);
  const project = worktree.projectId
    ? projects.find((candidate) => candidate.id === worktree.projectId)
    : undefined;
  if (!project) return [worktreeRef];
  return [{ ...projectObjectRef(project), children: [worktreeRef] }];
}

export interface ObjectRefGroup {
  id?: string;
  label: string;
  icon?: ReactNode;
  summary?: string;
  /** Top-level rows shown before a "Show more" (see InspectorRelationGroup). */
  maxVisibleItems?: number;
  refs: ObjectRef[];
}

function sessionTitle(sessions: SessionListItem[], sessionId: string): string {
  return (
    sessions.find((session) => session.id === sessionId)?.title ?? "Session"
  );
}

function sessionRuntimeSubtitle(session: SessionListItem): string | undefined {
  const model = session.model;
  const parts = [
    session.isStreaming ? "Running" : undefined,
    model ? providerLabel(model.provider) : undefined,
    runtimeLabel({
      model: model ? (model.name ?? model.id) : undefined,
      thinkingLevel: session.thinkingLevel,
    }),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function sessionObjectRef(
  id: string,
  session: SessionListItem | undefined,
  fallbackTitle: string,
  /**
   * Ownership qualifier shown ahead of the runtime detail. Read from the wire
   * field, never from a title or a role word in the transcript.
   */
  marker?: string,
): ObjectRef {
  const runtime = session ? sessionRuntimeSubtitle(session) : undefined;
  const subtitle = [marker, runtime].filter(Boolean).join(" · ") || undefined;
  const waiting = session ? waitingForSlotLabel(session) : undefined;
  const facts = [
    ...(waiting ? [{ label: "Status", value: waiting }] : []),
    ...(marker ? [{ label: "Control", value: marker }] : []),
  ];
  return {
    kind: "session",
    id,
    title: session?.title ?? fallbackTitle,
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(facts.length > 0 ? { facts } : {}),
    ...(session?.isStreaming ? { running: true } : {}),
  };
}

function taskStatusSummary(
  tasks: Array<Pick<TaskSummary, "status">>,
): string | undefined {
  if (tasks.length === 0) return undefined;
  const counts = tasks.reduce(
    (acc, task) => ({ ...acc, [task.status]: acc[task.status] + 1 }),
    { todo: 0, doing: 0, done: 0 } as Record<TaskStatus, number>,
  );
  return `${counts.doing} doing · ${counts.todo} task · ${counts.done} done`;
}

function taskStatusIcon(status: TaskStatus): ReactNode {
  if (status === "done")
    return <CheckCircle2 size={16} className="text-success" />;
  if (status === "doing")
    return <Circle size={16} className="fill-primary text-primary" />;
  return <Circle size={16} className="text-muted-foreground" />;
}

function taskObjectRef(
  task: Pick<
    TaskSummary,
    | "id"
    | "title"
    | "status"
    | "parentId"
    | "sortOrder"
    | "createdAt"
    | "openBlockerCount"
  >,
  subtitle?: string,
): ObjectRef {
  return {
    kind: "task",
    id: task.id,
    title: task.title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    taskStatus: task.status,
    ...(task.openBlockerCount
      ? { taskOpenBlockerCount: task.openBlockerCount }
      : {}),
  };
}

function orderTaskRefs<
  T extends Pick<TaskSummary, "title" | "status" | "sortOrder" | "createdAt">,
>(tasks: T[]): T[] {
  const statusRank: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };
  return [...tasks].sort(
    (a, b) =>
      statusRank[a.status] - statusRank[b.status] ||
      (a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
        (b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
      a.createdAt - b.createdAt ||
      a.title.localeCompare(b.title),
  );
}

function taskTreeRefs(tasks: TaskSummary[]): ObjectRef[] {
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const childrenByParent = new Map<string, TaskSummary[]>();
  for (const task of tasks) {
    if (!task.parentId || !tasksById.has(task.parentId)) continue;
    childrenByParent.set(task.parentId, [
      ...(childrenByParent.get(task.parentId) ?? []),
      task,
    ]);
  }
  const build = (task: TaskSummary): ObjectRef => {
    const children = orderTaskRefs(childrenByParent.get(task.id) ?? []).map(
      build,
    );
    return {
      ...taskObjectRef(task),
      ...(children.length > 0 ? { children } : {}),
    };
  };
  return orderTaskRefs(
    tasks.filter((task) => !task.parentId || !tasksById.has(task.parentId)),
  ).map(build);
}

function mergeSessionTasks(
  originTask: TaskBackRef | undefined,
  relatedTasks: TaskSummary[],
  sessionTasks: TaskSummary[] = [],
): TaskSummary[] {
  const byId = new Map<string, TaskSummary>();
  for (const task of [...sessionTasks, ...relatedTasks])
    byId.set(task.id, task);
  if (originTask && !byId.has(originTask.id)) {
    byId.set(originTask.id, {
      id: originTask.id,
      title: originTask.title,
      status: originTask.status,
      source: { createdBy: "user" },
      createdAt: 0,
      updatedAt: 0,
    });
  }
  return [...byId.values()];
}

/**
 * Resolve a Task's linked sessions and the worktrees used by its work sessions.
 * Neither its PROJECT (TaskContextSections owns that) nor its parent and
 * subtasks (the Task page's "Part of" line and subtasks list) are relation rows
 * here: the panel does not repeat what the page beside it shows.
 * Pure so the shape is unit-testable.
 */
export function taskRelationGroups(
  task: Task,
  sessions: SessionListItem[],
  worktrees: readonly WorktreeRecord[] | null = null,
  worktreeStatuses: Record<string, WorktreeGitStatus> = {},
): ObjectRefGroup[] {
  const worktreeIds = new Set(
    taskWorktreeIds(
      [task],
      new Map(sessions.map((session) => [session.id, session])),
      worktrees ? new Set(worktrees.map((worktree) => worktree.id)) : undefined,
    ),
  );
  const relatedWorktrees = (worktrees ?? []).filter((worktree) =>
    worktreeIds.has(worktree.id),
  );
  const sessionRefs = new Map<string, ObjectRef>();
  for (const ref of task.sessionRefs ?? []) {
    sessionRefs.set(ref.sessionId, {
      kind: "session",
      id: ref.sessionId,
      title: sessionTitle(sessions, ref.sessionId),
      subtitle:
        ref.origin === "task-start" ? "Started from this task" : "Referenced",
      facts: [
        {
          label: "Link",
          value:
            ref.origin === "task-start"
              ? "Started from this task"
              : "Referenced",
        },
      ],
    });
  }
  return [
    {
      id: "sessions",
      label: "Sessions",
      icon: <MessageSquare size={13} />,
      refs: [...sessionRefs.values()],
    },
    {
      id: "task-worktrees",
      label: "Worktrees",
      icon: <GitBranch size={13} />,
      ...(relatedWorktrees.length
        ? { summary: `${relatedWorktrees.length}` }
        : {}),
      refs: relatedWorktrees.map((worktree) =>
        worktreeObjectRef(worktree, [], worktreeStatuses[worktree.id]),
      ),
    },
  ];
}

/**
 * A group's refs as task links when they are all Tasks (their subtrees too),
 * else `null` and the group keeps the generic relation rows.
 */
function taskLinkItems(refs: ObjectRef[]): TaskLinkItem[] | null {
  if (refs.length === 0) return null;
  const items: TaskLinkItem[] = [];
  for (const ref of refs) {
    if (ref.kind !== "task" || !ref.taskStatus) return null;
    const children = ref.children ? taskLinkItems(ref.children) : undefined;
    if (children === null) return null;
    items.push({
      id: ref.id,
      title: ref.title,
      status: ref.taskStatus,
      ...(ref.taskOpenBlockerCount
        ? { openBlockerCount: ref.taskOpenBlockerCount }
        : {}),
      ...(children ? { children } : {}),
    });
  }
  return items;
}

/** A Task group's body in every inspector: `TaskLinkList`, the page's rows. */
function InspectorTaskRows({
  items,
  maxVisible,
  onOpenTask,
}: {
  items: TaskLinkItem[];
  maxVisible?: number | undefined;
  onOpenTask: (id: string) => void;
}) {
  const onAct = useInspectorAct();
  return (
    <TaskLinkList
      items={items}
      maxVisible={maxVisible}
      onOpen={(id) => {
        onOpenTask(id);
        onAct?.();
      }}
    />
  );
}

/**
 * A worktree group's body in every inspector: `WorktreeList`, the rows of the
 * sidebar and the Project page, run out to the panel's edges.
 */
function InspectorWorktreeRows({
  rows,
  hosting,
  onOpenWorktree,
}: {
  rows: Array<{
    record: WorktreeRecord;
    status?: WorktreeGitStatus | undefined;
  }>;
  onOpenWorktree: (id: string) => void;
  hosting?: WorktreeHostingMap | undefined;
}) {
  const onAct = useInspectorAct();
  const statuses: Record<string, WorktreeGitStatus> = {};
  for (const row of rows) if (row.status) statuses[row.record.id] = row.status;
  return (
    <div className="-mx-3">
      <WorktreeList
        worktrees={rows.map((row) => row.record)}
        statuses={statuses}
        hosting={hosting}
        onOpen={(id) => {
          onOpenWorktree(id);
          onAct?.();
        }}
      />
    </div>
  );
}

/**
 * A session group's body in every inspector, drawn with the composer strip's
 * session rows (`SpawnedSessionLedgeRow`): edge to edge, hairline-divided, each
 * row unfolding the session's agent, model and worktree, with its age and
 * Open. Newest activity first. ONE rendering of a session in the panel —
 * `toInspectorGroups` routes every all-session group here.
 */
function InspectorSessionRows({
  rows,
  onOpenSession,
}: {
  rows: Array<{ session: SessionListItem; facts?: SessionRowFact[] }>;
  onOpenSession: (id: string) => void;
}) {
  const cards = useMemo(
    () =>
      [...rows]
        .sort((a, b) => b.session.updatedAt - a.session.updatedAt)
        .map(({ session, facts }) => {
          const status = classifySessionStatus(session);
          const card: SessionInboxCard = {
            session,
            status,
            tier: tierForStatus(status),
          };
          return { card, facts };
        }),
    [rows],
  );
  const working = cards.some(({ card }) => card.status === "running");
  const now = useElapsedNow(working);
  const onAct = useInspectorAct();
  return (
    // Out to the panel's edges, as the strip runs to the shelf's.
    <ul className="-mx-3 divide-y">
      {cards.map(({ card, facts }) => (
        <SpawnedSessionLedgeRow
          key={card.session.id}
          card={card}
          facts={facts}
          now={now}
          // The chevron on the Details labels' line: the panel's 0.75rem and
          // the property list's 0.25rem, less the toggle's own 1px border and
          // 0.625rem padding.
          inset={0.3125}
          onOpen={(id) => {
            onOpenSession(id);
            onAct?.();
          }}
        />
      ))}
    </ul>
  );
}

/**
 * Resolve a Project's references into inspector groups: project hierarchy and
 * the sessions attached to its tasks. Neither its TASKS nor its WORKTREES appear
 * here — both are sections of the Project page itself, and the panel does not
 * repeat what the surface beside it already lists. What is left is what the page
 * cannot show: the projects around this one, and the sessions its tasks pulled
 * in. Pure so the shape is unit-testable.
 */
export function projectRelationGroups(
  project: ProjectRecord,
  projects: ProjectRecord[],
  tasks: Task[],
  sessions: SessionListItem[],
): ObjectRefGroup[] {
  const parent = project.parentId
    ? projects.find((candidate) => candidate.id === project.parentId)
    : undefined;
  const subprojects = projects.filter(
    (candidate) => candidate.parentId === project.id,
  );
  const projectTasks = tasks.filter((task) => task.projectId === project.id);

  const sessionRefs = new Map<string, ObjectRef>();
  for (const task of projectTasks) {
    for (const ref of task.sessionRefs ?? []) {
      if (sessionRefs.has(ref.sessionId)) continue;
      sessionRefs.set(ref.sessionId, {
        kind: "session",
        id: ref.sessionId,
        title: sessionTitle(sessions, ref.sessionId),
        subtitle: `Via task: ${task.title}`,
        facts: [{ label: "Via task", value: task.title, taskId: task.id }],
      });
    }
  }

  return [
    {
      id: "related-projects",
      label: "Related projects",
      icon: <FolderKanban size={13} />,
      refs: [
        ...(parent ? [projectObjectRef(parent, "Parent project")] : []),
        ...subprojects.map((sub) => projectObjectRef(sub, "Subproject")),
      ],
    },
    {
      id: "sessions",
      label: "Sessions",
      icon: <MessageSquare size={13} />,
      ...(sessionRefs.size ? { summary: `${sessionRefs.size}` } : {}),
      refs: [...sessionRefs.values()],
    },
  ];
}

/**
 * The worktrees this session's spawn tree owns (`docs/worktree-ownership.md`),
 * by the server's membership on each record (`treeSessionIds`) — never by a
 * walk of this browser's session list, which leaves out the archived peers
 * retention puts away. A checkout the session shares with its peers is listed
 * like any other; only when the one worktree the session runs in is ALL its
 * tree owns is there nothing to add to Details, which already names it.
 */
export function sessionTreeWorktreeRecords(
  sessionId: string | undefined,
  worktrees: readonly WorktreeRecord[] | null | undefined,
): WorktreeRecord[] {
  if (!sessionId || !worktrees) return [];
  const owned = worktrees.filter((worktree) =>
    ownedBySessionTree(worktree, sessionId),
  );
  const onlyItsOwn =
    owned.length === 1 && owned[0]!.sessionIds.includes(sessionId);
  return onlyItsOwn ? [] : owned;
}

const TREE_WORKTREES_LABEL = "Worktrees from this session";
const NO_WORKTREE_STATUSES: Record<string, WorktreeGitStatus> = {};

/**
 * The tree group as the sidebar draws worktrees: each row unfolds into its
 * uncommitted changes, its branch against the base, its files and its
 * sessions, and a file picked there opens on the worktree page.
 */
function withTreeWorktreesTree(
  groups: InspectorRelationGroup[],
  tree: {
    worktreeIds: string[];
    projects: ProjectRecord[];
    sessions: SessionListItem[];
    worktrees: readonly WorktreeRecord[] | null | undefined;
    worktreeStatuses: Record<string, WorktreeGitStatus> | undefined;
    openers: ObjectOpeners;
    onNavigate: ((path: string) => void) | undefined;
    onStartSessionInWorktree: ((id: string) => void) | undefined;
    onRemoveWorktree: ((id: string) => void) | undefined;
  },
): InspectorRelationGroup[] {
  if (tree.worktreeIds.length === 0 || !tree.worktrees) return groups;
  // Out to the panel's edges like the session rows beside it, with their
  // hairlines and hover, and the chevrons on their line.
  const content = (
    <div className="-mx-3 [--tree-row-inset:7px] [&_[role=tree]>li:last-child_.border-b]:border-b-0 [&_.tree-row-indent]:border-border dark:[&_.tree-row-indent:hover]:bg-muted/50">
      <ProjectTreePane
        rootWorktreeIds={tree.worktreeIds}
        storageScope="session-inspector"
        projects={tree.projects}
        loading={false}
        sessions={tree.sessions}
        worktrees={tree.worktrees as WorktreeRecord[]}
        worktreeStatuses={tree.worktreeStatuses ?? NO_WORKTREE_STATUSES}
        onOpenSession={tree.openers.onOpenSession}
        onNavigate={tree.onNavigate}
        onStartSessionInWorktree={tree.onStartSessionInWorktree}
        onRemoveWorktree={tree.onRemoveWorktree}
        flush
      />
    </div>
  );
  return groups.map((group) =>
    group.id === "tree-worktrees"
      ? { ...group, alwaysShown: true, content }
      : group,
  );
}

/**
 * The tree group's load states (`docs/loading-states.md`). The group is drawn
 * from the worktree list, so until that list answers it cannot say what the
 * tree owns: for a session with a peer — a tree there is evidence of — it
 * RESERVES the group (R1/R4) or states the failure with its retry, instead of
 * appearing late. A session with no such evidence reserves nothing, so the
 * ordinary conversation's panel does not flash a placeholder. A refresh, or a
 * failed one, keeps the retained rows and says so beside them (R2).
 */
function withTreeWorktreesLoadState(
  groups: InspectorRelationGroup[],
  state: {
    awaited: boolean;
    answered: boolean;
    refreshing: boolean;
    error: string | null;
    onRetry?: () => void;
    groupId?: string;
    label?: string;
  },
): InspectorRelationGroup[] {
  const groupId = state.groupId ?? "tree-worktrees";
  const label = state.label ?? TREE_WORKTREES_LABEL;
  const note = state.error ? (
    <ErrorNote message={state.error} onRetry={state.onRetry} />
  ) : state.refreshing ? (
    <RefreshIndicator label="Refreshing worktrees" />
  ) : null;
  if (!state.answered) {
    if (!state.awaited) return groups;
    return [
      ...groups,
      {
        id: groupId,
        label,
        icon: <GitBranch size={13} />,
        items: [],
        alwaysShown: true,
        content: note ?? (
          <div role="status" aria-label="Loading worktrees">
            <Skeleton className="h-10" />
          </div>
        ),
      },
    ];
  }
  if (!note) return groups;
  return groups.map((group) =>
    group.id === groupId
      ? {
          ...group,
          alwaysShown: true,
          content: (
            <>
              {group.content}
              {note}
            </>
          ),
        }
      : group,
  );
}

/** Task rows the session inspector shows before its "Show more". */
const SESSION_TASKS_PREVIEW = 5;

/**
 * Resolve a Session's references into inspector groups: the Task it works on,
 * explicitly linked tasks, durable spawn parentage, and its fork lineage. Pure
 * so the shape is unit-testable.
 */
export function sessionRelationGroups(args: {
  sessionId: string | undefined;
  originTask?: TaskBackRef;
  relatedTasks: TaskSummary[];
  /** Session-scoped task progress for this session, merged into the single Tasks section. */
  sessionTasks?: TaskSummary[];
  forkOrigin?: SessionForkOrigin;
  sessions: SessionListItem[];
  /** The worktree this session executes in, if any. */
  worktree?: WorktreeRelationSource;
  /** Project records used to render worktree ownership. */
  projects?: ProjectRecord[];
  /** Live git status for the session worktree, when subscribed. */
  worktreeStatus?: WorktreeGitStatus;
  /**
   * Every worktree record this browser holds, for the worktrees the session's
   * spawn tree owns; `null` while the list has not answered, which draws no
   * group rather than claiming the tree owns none.
   */
  worktrees?: readonly WorktreeRecord[] | null;
  /** Live git status by worktree id, for those rows. */
  worktreeStatuses?: Record<string, WorktreeGitStatus>;
}): ObjectRefGroup[] {
  const {
    sessionId,
    originTask,
    relatedTasks,
    sessionTasks = [],
    forkOrigin,
    sessions,
  } = args;
  const treeWorktrees = sessionTreeWorktreeRecords(
    sessionId,
    args.worktrees,
  ).map((worktree) =>
    worktreeObjectRef(
      worktree,
      args.projects ?? [],
      args.worktreeStatuses?.[worktree.id],
    ),
  );
  const current = sessionId
    ? sessions.find((session) => session.id === sessionId)
    : undefined;
  const spawnedById = current?.spawnedBySessionId;
  const spawnedBy = spawnedById
    ? sessions.find((session) => session.id === spawnedById)
    : undefined;
  const spawnedSessions = sessionId
    ? sessions.filter((session) => session.spawnedBySessionId === sessionId)
    : [];
  const parentId = forkOrigin?.parentSessionId;
  const parent = parentId
    ? sessions.find((session) => session.id === parentId)
    : undefined;
  const forks = sessionId
    ? sessions.filter(
        (session) => session.forkOrigin?.parentSessionId === sessionId,
      )
    : [];
  const tasks = mergeSessionTasks(originTask, relatedTasks, sessionTasks);
  const summaryValue = taskStatusSummary(tasks);
  return [
    // Where it runs (project, worktree) is not a relation group: it is the
    // first rows of the inspector's Details (`SessionDetails`).
    {
      id: "tasks",
      label: "Tasks",
      icon: <ListChecks size={13} />,
      ...(summaryValue !== undefined ? { summary: summaryValue } : {}),
      // A long-running session accumulates tasks; the sections under this one
      // (context, memory, tools) must stay reachable without a long scroll.
      maxVisibleItems: SESSION_TASKS_PREVIEW,
      refs: taskTreeRefs(tasks),
    },
    {
      id: "spawned-by",
      label: "Spawned by",
      icon: <MessageSquare size={13} />,
      refs: spawnedById
        ? [sessionObjectRef(spawnedById, spawnedBy, "Coordinator session")]
        : [],
    },
    {
      id: "spawned-sessions",
      label: "Spawned sessions",
      icon: <MessageSquare size={13} />,
      ...(spawnedSessions.length > 0
        ? { summary: `${spawnedSessions.length}` }
        : {}),
      // "Taken over" marks a child the user has explicitly taken over, so a
      // coordinator's delegates stay distinguishable from the ones the user now
      // drives. Only that state is labelled: an untracked (`unknown`) edge is
      // not evidence of anything.
      refs: spawnedSessions.map((session) =>
        sessionObjectRef(
          session.id,
          session,
          "Spawned session",
          session.spawnOwnership === "taken-over" ? "Taken over" : undefined,
        ),
      ),
    },
    {
      id: "tree-worktrees",
      label: TREE_WORKTREES_LABEL,
      icon: <GitBranch size={13} />,
      ...(treeWorktrees.length > 0
        ? { summary: `${treeWorktrees.length}` }
        : {}),
      refs: treeWorktrees,
    },
    // Two groups, not one "lineage": a group of sessions is drawn with the
    // session rows, which carry no per-row "forked from" / "fork of" note.
    {
      id: "forked-from",
      label: "Forked from",
      icon: <GitFork size={13} />,
      refs: parentId
        ? [
            {
              kind: "session" as const,
              id: parentId,
              title: parent?.title ?? "Parent session",
            },
          ]
        : [],
    },
    {
      id: "forks",
      label: "Forks",
      icon: <GitFork size={13} />,
      ...(forks.length > 0 ? { summary: `${forks.length}` } : {}),
      refs: forks.map((fork) => ({
        kind: "session" as const,
        id: fork.id,
        title: fork.title,
      })),
    },
  ];
}

const REF_ICONS: Record<ObjectRef["kind"], ReactNode> = {
  task: <ClipboardList size={14} />,
  project: <FolderKanban size={14} />,
  session: <MessageSquare size={14} />,
  worktree: <GitBranch size={14} />,
  knowledge: <BookOpen size={14} />,
};

/** Callbacks that open an object in the main pane (sidebar state untouched). */
export interface ObjectOpeners {
  onOpenTask: (id: string) => void;
  onOpenProject: (id: string) => void;
  onOpenSession: (id: string) => void;
  onOpenWorktree: (id: string) => void;
  onOpenKnowledge: (id: string) => void;
}

function toInspectorGroups(
  groups: ObjectRefGroup[],
  open: ObjectOpeners,
  /** The session list, to draw a group of sessions with their own rows. */
  sessions: SessionListItem[],
  hosting?: WorktreeHostingMap,
): InspectorRelationGroup[] {
  const opener = (ref: ObjectRef) =>
    ref.kind === "task"
      ? () => open.onOpenTask(ref.id)
      : ref.kind === "project"
        ? () => open.onOpenProject(ref.id)
        : ref.kind === "worktree"
          ? () => open.onOpenWorktree(ref.id)
          : ref.kind === "knowledge"
            ? () => open.onOpenKnowledge(ref.id)
            : () => open.onOpenSession(ref.id);
  const toRelation = (
    ref: ObjectRef,
  ): InspectorRelationGroup["items"][number] => {
    const childrenValue = ref.children?.map(toRelation);
    return {
      key: `${ref.kind}:${ref.id}`,
      icon:
        ref.kind === "session" && ref.running ? (
          <Spinner size="sm" />
        ) : ref.kind === "task" && ref.taskStatus ? (
          taskStatusIcon(ref.taskStatus)
        ) : ref.project ? (
          // The project's own coloured folder, as in every project picker.
          <FolderKanban
            size={14}
            style={{ color: projectColor(ref.project).dot }}
          />
        ) : (
          REF_ICONS[ref.kind]
        ),
      title: ref.title,
      ...(ref.project
        ? {
            titleContent: (
              <>
                <span className="font-mono text-xs">{ref.project.key}</span>
                <span className="text-muted-foreground">
                  {" "}
                  · {ref.project.name}
                </span>
              </>
            ),
          }
        : {}),
      ...(ref.subtitle !== undefined ? { subtitle: ref.subtitle } : {}),
      ...(ref.counters !== undefined ? { counters: ref.counters } : {}),
      onOpen: opener(ref),
      ...(childrenValue !== undefined ? { children: childrenValue } : {}),
    };
  };
  const byId = new Map(sessions.map((session) => [session.id, session]));
  return groups.map((group) => {
    const base = {
      ...(group.id !== undefined ? { id: group.id } : {}),
      label: group.label,
      icon: group.icon,
      ...(group.summary !== undefined ? { summary: group.summary } : {}),
      ...(group.maxVisibleItems !== undefined
        ? { maxVisibleItems: group.maxVisibleItems }
        : {}),
    };
    const worktreeRows = group.refs.flatMap((ref) =>
      ref.kind === "worktree" && ref.worktree && !ref.children
        ? [ref.worktree]
        : [],
    );
    if (group.refs.length > 0 && worktreeRows.length === group.refs.length)
      // A group of worktrees is drawn with the app's worktree list.
      return {
        ...base,
        items: group.refs.map(toRelation),
        content: (
          <InspectorWorktreeRows
            rows={worktreeRows}
            hosting={hosting}
            onOpenWorktree={open.onOpenWorktree}
          />
        ),
      };
    const taskItems = taskLinkItems(group.refs);
    if (taskItems)
      // A group of Tasks is drawn with the app's task links.
      return {
        ...base,
        items: group.refs.map(toRelation),
        content: (
          <InspectorTaskRows
            items={taskItems}
            maxVisible={group.maxVisibleItems}
            onOpenTask={open.onOpenTask}
          />
        ),
      };
    const sessionGroup =
      group.refs.length > 0 &&
      group.refs.every((ref) => ref.kind === "session" && !ref.children);
    if (!sessionGroup) return { ...base, items: group.refs.map(toRelation) };
    // A group of sessions is drawn with the session rows, not relation rows.
    // Sessions this browser does not hold yet are left out rather than drawn
    // as an id.
    const known = group.refs.filter((ref) => byId.has(ref.id));
    return {
      ...base,
      items: known.map(toRelation),
      content: (
        <InspectorSessionRows
          rows={known.map((ref) => ({
            session: byId.get(ref.id)!,
            ...(ref.facts
              ? {
                  facts: ref.facts.map(
                    ({ taskId, ...fact }): SessionRowFact => ({
                      ...fact,
                      ...(taskId
                        ? { onOpen: () => open.onOpenTask(taskId) }
                        : {}),
                    }),
                  ),
                }
              : {}),
          }))}
          onOpenSession={open.onOpenSession}
        />
      ),
    };
  });
}

/**
 * @component TaskInspector
 * @purpose Right-sidebar inspector for the Task open in the main pane: related
 * tasks/sessions/worktrees, editable context via children (TaskContextSections), task
 * actions, and the quick composer.
 * @useWhen The main pane shows a Task detail route.
 * @related Inspector, TaskContextSections, ProjectInspector, SessionInspector.
 */
export function TaskInspector({
  task,
  sessions,
  worktrees = null,
  worktreeStatuses = {},
  worktreeHosting,
  worktreesError,
  worktreesFresh,
  onReloadWorktrees,
  openers,
  onStartSession,
  onRunWorkflow,
  onArchive,
  onUnarchive,
  onDelete,
  noSessionRefs = false,
  initiatives,
  onNavigate,
  taskTitle,
  children,
}: {
  task: Task | undefined;
  sessions: SessionListItem[];
  worktrees?: WorktreeRecord[] | null;
  worktreeStatuses?: Record<string, WorktreeGitStatus>;
  worktreeHosting?: WorktreeHostingMap;
  worktreesError?: string | null | undefined;
  worktreesFresh?: boolean | undefined;
  onReloadWorktrees?: (() => void) | undefined;
  openers: ObjectOpeners;
  onStartSession: (taskId: string, title: string) => void;
  /**
   * The Initiatives holding the Task, from its full read (`getTask`); a
   * summary never carries them. Left out where the Task detail beside this
   * inspector already lists them (an Initiative page's panel).
   */
  initiatives?: readonly TaskInitiativeRef[] | undefined;
  /** Open an in-app path, here an Initiative's page. */
  onNavigate?: ((path: string) => void) | undefined;
  /** A Task's live title, when the Backlog holds it. */
  taskTitle?: ((id: string) => string | undefined) | undefined;
  /**
   * The server has answered that the Task has no session references at all:
   * the Sessions group stays on screen saying so, with a way to start one. A
   * surface whose main pane is NOT this Task (an Initiative page's panel) has
   * no other place stating its sessions. Rows this browser does not hold (an
   * archived session) are not an answer: the group is then left out, as on
   * the Task's own route, rather than claiming there are none.
   */
  noSessionRefs?: boolean;
  /**
   * Open the Run-workflow start sheet for this Task. Passed only when the Task
   * has a Project a run's worktree could be provisioned from.
   */
  onRunWorkflow?: ((taskId: string) => void) | undefined;
  onArchive?: (taskId: string) => void;
  /** Bring an archived Task back; offered instead of Archive when it is one. */
  onUnarchive?: (taskId: string) => void;
  onDelete?: (taskId: string) => void;
  children?: ReactNode;
}) {
  const archived = task?.archivedAt !== undefined;
  const actions: InspectorAction[] = task
    ? [
        {
          key: "start-session",
          primary: true,
          icon: <MessageSquarePlus size={14} />,
          label: "Start session for this task",
          onRun: () => onStartSession(task.id, task.title),
        },
        ...(onRunWorkflow
          ? [
              {
                key: "run-workflow",
                icon: <Workflow size={14} />,
                label: "Run workflow…",
                onRun: () => onRunWorkflow(task.id),
              },
            ]
          : []),
        ...(archived
          ? onUnarchive
            ? [
                {
                  key: "unarchive",
                  icon: <ArchiveRestore size={14} />,
                  label: "Restore task",
                  onRun: () => onUnarchive(task.id),
                },
              ]
            : []
          : onArchive
            ? [
                {
                  key: "archive",
                  icon: <Archive size={14} />,
                  label: "Archive task",
                  onRun: () => onArchive(task.id),
                },
              ]
            : []),
        ...(onDelete
          ? [
              {
                key: "delete",
                icon: <Trash2 size={14} />,
                label: "Delete task",
                onRun: () => onDelete(task.id),
              },
            ]
          : []),
      ]
    : [];
  return (
    <Inspector
      loading={!task}
      relations={
        task
          ? withTreeWorktreesLoadState(
              toInspectorGroups(
                taskRelationGroups(task, sessions, worktrees, worktreeStatuses),
                openers,
                sessions,
                worktreeHosting,
              ),
              {
                groupId: "task-worktrees",
                label: "Worktrees",
                awaited:
                  taskWorktreeIds(
                    [task],
                    new Map(sessions.map((session) => [session.id, session])),
                  ).length > 0,
                answered: worktrees !== null,
                refreshing: worktrees !== null && worktreesFresh === false,
                error: worktreesError ?? null,
                ...(onReloadWorktrees ? { onRetry: onReloadWorktrees } : {}),
              },
            ).map((group) =>
              noSessionRefs &&
              group.id === "sessions" &&
              (task.sessionRefs ?? []).length === 0
                ? {
                    ...group,
                    alwaysShown: true,
                    content: (
                      <EmptyBox
                        variant="inline"
                        action={
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => onStartSession(task.id, task.title)}
                          >
                            <MessageSquarePlus />
                            Start session for this task
                          </Button>
                        }
                      >
                        No sessions on this Task yet.
                      </EmptyBox>
                    ),
                  }
                : group,
            )
          : []
      }
      actions={actions}
      sectionStorageScope={`task:${task?.id ?? "loading"}`}
    >
      {task && initiatives?.length ? (
        <InspectorSection
          id="initiatives"
          storageScope={`task:${task.id}`}
          title="Initiatives"
          icon={<Waypoints size={13} />}
          summary={`${initiatives.length}`}
        >
          <TaskInitiativeList
            initiatives={initiatives}
            onNavigate={onNavigate}
            taskTitle={taskTitle}
          />
        </InspectorSection>
      ) : null}
      {children}
    </Inspector>
  );
}

/**
 * The Take over / Hand back action for a spawned session, or nothing for a
 * session no other session spawned. A session the user took over offers to
 * hand it back to its coordinator — only while that coordinator is in the
 * list, since handing a peer to a session that is gone would leave nobody to
 * run it; any other spawned session (coordinator-run, or an `unknown` edge)
 * offers to take it over.
 */
function spawnOwnershipAction(
  sessionId: string | undefined,
  sessions: SessionListItem[],
  onSet: ((ownership: SettableSpawnOwnership) => void) | undefined,
): InspectorAction[] | undefined {
  if (!onSet || !sessionId) return undefined;
  const session = sessions.find((item) => item.id === sessionId);
  if (!session?.spawnedBySessionId) return undefined;
  const coordinator = sessions.find(
    (item) => item.id === session.spawnedBySessionId,
  );
  const coordinatorTitle = coordinator?.title.trim() || undefined;
  if (session.spawnOwnership === "taken-over" && !coordinator) return undefined;
  return session.spawnOwnership === "taken-over"
    ? [
        {
          key: "hand-back",
          icon: <Undo2 size={14} />,
          // The coordinator's title is part of the label, not a hint: a hint
          // does not shrink, and a long title would crush "Hand back" itself.
          label: coordinatorTitle
            ? `Hand back to ${coordinatorTitle}`
            : "Hand back",
          onRun: () => onSet("coordinator"),
        },
      ]
    : [
        {
          key: "take-over",
          icon: <UserCheck size={14} />,
          label: "Take over",
          onRun: () => onSet("taken-over"),
        },
      ];
}

/** What the session's actions need: the session and the handlers its host offers. */
export interface SessionActionInputs {
  sessionId: string | undefined;
  sessions: SessionListItem[];
  /**
   * Settle this session out of the Sessions inbox working set, or bring it
   * back. The panel's lead action: it is what you do with a session you are
   * finished reading.
   */
  onSettle?: (() => void) | undefined;
  /** This session is already out of the working set, so the action brings it back. */
  settled?: boolean;
  /**
   * Why settling is refused right now (`settleBlockedReason` from the shared
   * protocol). Disables the action with the same wording the inbox card uses.
   */
  settleBlockedReason?: string;
  onRename?: (() => void) | undefined;
  onArchive?: (() => void) | undefined;
  onDelete?: (() => void) | undefined;
  /**
   * Open the session worktree's changes. Also reachable from the header's
   * title block, which states the branch and its uncommitted counts.
   */
  onOpenWorktreeChanges?: (() => void) | undefined;
  /**
   * Open the verified "Remove worktree…" dialog for the session's own
   * worktree, which also settles the sessions working in it. The host passes
   * it only for a managed worktree, never the main checkout.
   */
  onRemoveWorktree?: (() => void) | undefined;
  /**
   * Start a NEW session staged to code-review this session's work (the
   * /review handoff). The host passes it only when there is work to review
   * and the session is not streaming — this must not be the one unguarded
   * way to put a second agent on a live working tree.
   */
  onReviewWork?: (() => void) | undefined;
  /**
   * Take this spawned session over, or hand it back to the coordinator that
   * spawned it. Offered only for a session with a spawn edge; messaging a
   * peer never moves ownership, so this is the one way it changes.
   */
  onSetSpawnOwnership?:
    ((ownership: SettableSpawnOwnership) => void) | undefined;
}

/**
 * The session's actions, in the order the ⋯ menu lists them. Built apart from
 * `SessionInspector` because the session header publishes them on every layout
 * — on a phone the inspector only mounts while its sheet is open.
 */
export function sessionInspectorActions({
  sessionId,
  sessions,
  onSettle,
  settled = false,
  settleBlockedReason,
  onRename,
  onArchive,
  onDelete,
  onOpenWorktreeChanges,
  onRemoveWorktree,
  onReviewWork,
  onSetSpawnOwnership,
}: SessionActionInputs): InspectorAction[] {
  // Every label is the bare verb: the panel already says which session this is,
  // so "Archive session" only repeated its own heading.
  return [
    // Settling is what you do with the session you just finished reading, so it
    // leads; reviewing its work is the next thing you reach for.
    ...(onSettle
      ? [
          {
            key: "settle",
            icon: settled ? <RotateCcw size={14} /> : <Check size={14} />,
            label: settled ? "Bring back" : "Settle",
            onRun: onSettle,
            // Unsettling is never blocked — it only adds work back.
            disabled: !settled && Boolean(settleBlockedReason),
            ...(!settled && settleBlockedReason
              ? { disabledReason: `Cannot settle: ${settleBlockedReason}` }
              : {}),
          },
        ]
      : []),
    ...(onReviewWork
      ? [
          {
            key: "review-work",
            icon: <SearchCheck size={14} />,
            label: "Review",
            onRun: onReviewWork,
          },
        ]
      : []),
    // Who runs a spawned session is the user's explicit decision: a message
    // is a poke, and the coordinator stays in charge until the user takes over.
    ...(spawnOwnershipAction(sessionId, sessions, onSetSpawnOwnership) ?? []),
    // The worktree glyph, not a diff one: this leaves the session for that
    // worktree's screen, and an action's icon should say where it lands.
    ...(onOpenWorktreeChanges
      ? [
          {
            key: "worktree-changes",
            icon: <GitBranch size={14} />,
            label: "View worktree changes",
            onRun: onOpenWorktreeChanges,
          },
        ]
      : []),
    // The same dialog as the worktree page's Remove: finishing with a session
    // and its checkout should not need a detour through the worktree.
    ...(onRemoveWorktree
      ? [
          {
            key: "remove-worktree",
            icon: <FolderX size={14} />,
            label: "Remove worktree…",
            onRun: onRemoveWorktree,
          },
        ]
      : []),
    ...(onRename
      ? [
          {
            key: "rename",
            icon: <Pencil size={14} />,
            label: "Rename",
            onRun: onRename,
          },
        ]
      : []),
    ...(onArchive
      ? [
          {
            key: "archive",
            icon: <Archive size={14} />,
            label: "Archive",
            onRun: onArchive,
          },
        ]
      : []),
    ...(onDelete
      ? [
          {
            key: "delete",
            icon: <Trash2 size={14} />,
            label: "Delete",
            onRun: onDelete,
          },
        ]
      : []),
  ];
}

/**
 * @component SessionInspector
 * @purpose Right-sidebar inspector for the Session open in the main pane:
 * summary, related objects (workspace, a unified task tree, durable spawn and
 * fork lineage, staged draft context), and feature content via children
 * (SessionContextSections).
 * @useWhen The main pane shows a session or the new-session landing.
 * @related Inspector, SessionContextSections, TaskInspector, ProjectInspector.
 */
export function SessionInspector({
  sessionId,
  onSetPeerTurnCap,
  onRequireEnterprise,
  runtime,
  enterpriseAccountAvailable = false,
  originTask,
  relatedTasks,
  sessionTasks,
  forkOrigin,
  credentialProfile,
  model,
  thinkingLevel,
  sessions,
  projects,
  worktree,
  worktreeStatus,
  worktrees,
  worktreeStatuses,
  worktreeHosting,
  worktreesError,
  worktreesFresh,
  onReloadWorktrees,
  peerPromptPeers,
  stagedRefs = [],
  openers,
  onNavigate,
  onStartSessionInWorktree,
  onRemoveWorktree,
  view,
  scheduleBacklink,
  compactionRows,
  children,
}: {
  sessionId: string | undefined;
  onSetPeerTurnCap?:
    ((sessionId: string, cap: number | null) => void) | undefined;
  /** One-way "Require enterprise account"; absent where the session has no row yet. */
  onRequireEnterprise?: ((sessionId: string) => void) | undefined;
  /** An enabled enterprise account of the session's account provider exists. */
  enterpriseAccountAvailable?: boolean | undefined;
  /**
   * The Runtime section of a started session: the model, effort and account
   * its next turn starts on. Undefined for a session that has not started.
   */
  runtime?: (SessionRuntimeControl & { revealNonce?: number }) | undefined;
  originTask?: TaskBackRef | undefined;
  relatedTasks: TaskSummary[];
  /** Session-scoped task progress merged into the inspector's single Tasks section. */
  sessionTasks?: TaskSummary[];
  forkOrigin?: SessionForkOrigin | undefined;
  /** Current account binding; only a live account switch replaces it. */
  credentialProfile?:
    { name: string; provider: CredentialProfileProvider } | undefined;
  /** The model this session runs on (staged selection while it is still a draft). */
  model?: { id: string; name?: string; provider: string } | undefined;
  /** The session's thinking level, alongside the model it applies to. */
  thinkingLevel?: ThinkingLevel | undefined;
  sessions: SessionListItem[];
  /** Projects used to render worktree ownership hierarchy. */
  projects: ProjectRecord[];
  /** The worktree this session executes in, if any. */
  worktree?: WorktreeRelationSource | undefined;
  /** Live git status for the session worktree, when subscribed. */
  worktreeStatus?: WorktreeGitStatus | undefined;
  /** Every worktree record held, for the spawn tree's worktrees; `null` = not answered. */
  worktrees?: readonly WorktreeRecord[] | null | undefined;
  /** Live git status of the tree's worktrees, which the app watches while shown. */
  worktreeStatuses?: Record<string, WorktreeGitStatus> | undefined;
  worktreeHosting?: WorktreeHostingMap;
  /** The worktree list's last read failed (`worktreeListError`). */
  worktreesError?: string | null | undefined;
  /**
   * The held list answered in THIS socket episode (`worktreesFresh`); a held
   * list that has not is being re-read, which the group states (R2).
   */
  worktreesFresh?: boolean | undefined;
  /** Retry that read, from the group's inline failure. */
  onReloadWorktrees?: (() => void) | undefined;
  /**
   * The peer prompts this session sent and received, summed up per peer over
   * the whole history: facts on that peer's session row (`peerPromptFacts`).
   */
  peerPromptPeers?: PeerPromptPeerSummary[] | undefined;
  /** Draft-session staged context (task/project/worktree refs before the first send). */
  stagedRefs?: ObjectRef[];
  openers: ObjectOpeners;
  /** Opens a file picked in a tree worktree's sections. */
  onNavigate?: ((path: string) => void) | undefined;
  /** A tree worktree row's `…` actions, as the sidebar's rows offer them. */
  onStartSessionInWorktree?: ((id: string) => void) | undefined;
  onRemoveWorktree?: ((id: string) => void) | undefined;
  /**
   * Transcript view toggles, rendered as a **View** section. Passed only where
   * this inspector is the session's control centre (the mobile object dock);
   * on desktop they live in the chat header's `⋯` menu.
   */
  view?:
    | (ChatViewPrefs & { onChange: (patch: Partial<ChatViewPrefs>) => void })
    | undefined;
  /**
   * `Started by Schedule {name}` (`ScheduleBacklink`), built by the host only
   * for a session a Schedule started; it leads Details.
   */
  scheduleBacklink?: ReactNode;
  /**
   * The compaction window's property rows (`CompactionWindowRows`, or a
   * draft's `NewSessionCompactionWindowRows`), placed under the model: in
   * Runtime when that section shows, else in Details.
   */
  compactionRows?: ReactNode;
  children?: ReactNode;
}) {
  const relationGroups: ObjectRefGroup[] = [
    {
      id: "staged-context",
      label: "Staged context",
      icon: <ClipboardList size={13} />,
      ...(stagedRefs.length > 0 ? { summary: `${stagedRefs.length}` } : {}),
      refs: stagedRefs,
    },
    ...sessionRelationGroups({
      sessionId,
      ...(originTask !== undefined ? { originTask } : {}),
      relatedTasks,
      ...(sessionTasks !== undefined ? { sessionTasks } : {}),
      ...(forkOrigin !== undefined ? { forkOrigin } : {}),
      sessions,
      projects,
      ...(worktree !== undefined ? { worktree } : {}),
      ...(worktreeStatus !== undefined ? { worktreeStatus } : {}),
      ...(worktrees !== undefined ? { worktrees } : {}),
      ...(worktreeStatuses !== undefined ? { worktreeStatuses } : {}),
    }),
  ];
  const groups = withPeerPrompts(relationGroups, peerPromptPeers, sessions);
  const listItem = sessions.find((item) => item.id === sessionId);
  const requiresEnterprise = listItem?.requiresEnterprise === true;
  const running = listItem?.isStreaming === true;
  const requireEnterprise =
    sessionId &&
    onRequireEnterprise &&
    credentialProfile &&
    // Only a subscription login ever moves; any other account alone serves
    // its models (the server refuses those too).
    isSubscriptionAccountKind(credentialProfile.provider) &&
    enterpriseAccountAvailable &&
    !requiresEnterprise
      ? () => onRequireEnterprise(sessionId)
      : undefined;
  // The account shows once: in Runtime when that section shows it, with its
  // enterprise rows under it; otherwise in Details.
  const runtimeShowsAccount = Boolean(runtime?.current.accountName);
  return (
    <Inspector
      relations={[
        // What the session IS, first: where it runs and on what, as one
        // property list — the Task inspector's Details shape.
        {
          id: "details",
          label: "Details",
          icon: <SlidersHorizontal size={13} />,
          items: [],
          alwaysShown: true,
          content: (
            <>
              {scheduleBacklink}
              <SessionDetails
                waiting={waitingForSlotLabel(listItem ?? {})}
                peerTurnCap={listItem?.peerTurnCap}
                onSetPeerTurnCap={
                  sessionId && onSetPeerTurnCap
                    ? (cap) => onSetPeerTurnCap(sessionId, cap)
                    : undefined
                }
                project={
                  worktree?.projectId
                    ? projects.find(
                        (candidate) => candidate.id === worktree.projectId,
                      )
                    : undefined
                }
                worktree={worktree}
                worktreeStatus={worktreeStatus}
                credentialProfile={
                  runtimeShowsAccount ? undefined : credentialProfile
                }
                requiresEnterprise={requiresEnterprise}
                running={running}
                onRequireEnterprise={requireEnterprise}
                model={runtime ? undefined : model}
                thinkingLevel={runtime ? undefined : thinkingLevel}
                compactionRows={runtime ? undefined : compactionRows}
                openers={openers}
              />
            </>
          ),
        },
        ...(runtime
          ? [
              {
                id: "runtime",
                label: "Runtime",
                icon: <Cpu size={13} />,
                items: [],
                alwaysShown: true,
                ...(runtime.revealNonce !== undefined
                  ? { revealNonce: runtime.revealNonce }
                  : {}),
                content: (
                  <SessionRuntimeSection
                    control={runtime}
                    compactionRows={compactionRows}
                    accountRows={
                      <EnterpriseAccountRows
                        marker={requiresEnterprise}
                        running={running}
                        onRequireEnterprise={requireEnterprise}
                      />
                    }
                  />
                ),
              },
            ]
          : []),
        ...withTreeWorktreesLoadState(
          withTreeWorktreesTree(
            toInspectorGroups(groups, openers, sessions, worktreeHosting),
            {
              worktreeIds: sessionTreeWorktreeRecords(sessionId, worktrees).map(
                (item) => item.id,
              ),
              projects,
              sessions,
              worktrees,
              worktreeStatuses,
              openers,
              onNavigate,
              onStartSessionInWorktree,
              onRemoveWorktree,
            },
          ),
          {
            awaited:
              sessionId !== undefined &&
              sessions.some(
                (session) => session.spawnedBySessionId === sessionId,
              ),
            answered: worktrees != null,
            refreshing: worktrees != null && worktreesFresh === false,
            error: worktreesError ?? null,
            ...(onReloadWorktrees ? { onRetry: onReloadWorktrees } : {}),
          },
        ),
      ]}
      // The session header's ⋯ holds the session's actions on every layout
      // (`sessionInspectorActions`, published by the header itself), so this
      // panel neither lists nor publishes any.
      actions={[]}
      ownsHeaderActions={false}
      sectionStorageScope={`session:${sessionId ?? "draft"}`}
    >
      {children}
      {view ? (
        <InspectorSection
          id="view"
          storageScope={`session:${sessionId ?? "draft"}`}
          title="View"
          icon={<Eye size={13} />}
          defaultOpen={false}
        >
          <TranscriptViewRows view={view} />
        </InspectorSection>
      ) : null}
    </Inspector>
  );
}

const PEER_PROMPT_STATE_LABEL: Record<PeerPromptState, string> = {
  queued: "Queued",
  delivered: "Delivered",
  acknowledged: "Acknowledged",
  completed: "Completed",
  awaiting_response: "Awaiting response",
  replied: "Replied",
  settled: "Settled",
  withdrawn: "Withdrawn",
  retrying: "Retrying",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
  expired: "Expired",
  failed: "Failed",
};

/**
 * A turn someone stopped on purpose is no failure: it reads "Stopped", and a
 * request it left owed says its turn was stopped.
 */
function lastStateLabel(peer: PeerPromptPeerSummary): string {
  const label = PEER_PROMPT_STATE_LABEL[peer.lastState];
  if (peer.lastInterruption !== "stopped") return label;
  return peer.lastState === "interrupted"
    ? "Stopped"
    : `${label} (turn stopped)`;
}

/**
 * One peer's summary as its session row's details: how many each way, where
 * the latest one stands, and the latest failure's reason (in red). The
 * messages themselves are cards in the transcripts.
 */
function peerPromptFacts(peer: PeerPromptPeerSummary): ObjectRefFact[] {
  return [
    {
      label: "Prompts",
      value: [
        peer.sent ? `${peer.sent} sent` : undefined,
        peer.received ? `${peer.received} received` : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    },
    {
      label: "Last",
      value: `${lastStateLabel(peer)} · ${relativeTime(peer.lastAt)}`,
    },
    ...(peer.lastFailureReason
      ? [
          {
            label: "Failed",
            value: peer.lastFailureReason,
            tone: "danger" as const,
          },
        ]
      : []),
  ];
}

/**
 * The peer-prompt summary on every session row it concerns, and a "Peers"
 * group for the sessions it talked to that no other group lists (neither its
 * coordinator nor one it spawned), most recent first.
 */
function withPeerPrompts(
  groups: ObjectRefGroup[],
  peers: PeerPromptPeerSummary[] | undefined,
  sessions: SessionListItem[],
): ObjectRefGroup[] {
  if (!peers?.length) return groups;
  const byPeer = new Map(peers.map((peer) => [peer.peerSessionId, peer]));
  const listed = new Set<string>();
  const withFacts = groups.map((group) => ({
    ...group,
    refs: group.refs.map((ref) => {
      if (ref.kind !== "session") return ref;
      listed.add(ref.id);
      const peer = byPeer.get(ref.id);
      return peer
        ? { ...ref, facts: [...(ref.facts ?? []), ...peerPromptFacts(peer)] }
        : ref;
    }),
  }));
  const others = peers.filter((peer) => !listed.has(peer.peerSessionId));
  return [
    ...withFacts,
    {
      id: "peers",
      label: "Peers",
      icon: <MessageSquare size={13} />,
      ...(others.length ? { summary: `${others.length}` } : {}),
      refs: others.map((peer) => ({
        ...sessionObjectRef(
          peer.peerSessionId,
          sessions.find((session) => session.id === peer.peerSessionId),
          peer.title,
        ),
        facts: peerPromptFacts(peer),
      })),
    },
  ];
}

/**
 * A session's Details: where it runs (its project and worktree, each opening
 * its object) and on what (the account fixed at the first prompt, the model
 * and thinking level it runs on now), as the Task inspector's property list.
 * A started session's Runtime section owns the model and thinking level, and
 * the account whenever it shows one; the inspector then omits them here.
 */
function SessionDetails({
  requiresEnterprise,
  running,
  onRequireEnterprise,
  waiting,
  peerTurnCap,
  onSetPeerTurnCap,
  project,
  worktree,
  worktreeStatus,
  credentialProfile,
  model,
  thinkingLevel,
  compactionRows,
  openers,
}: {
  /** "Waiting for a slot (position N)" while its opening prompt is held. */
  waiting: string | undefined;
  peerTurnCap: number | undefined;
  onSetPeerTurnCap: ((cap: number | null) => void) | undefined;
  project: ProjectRecord | undefined;
  worktree: WorktreeRelationSource | undefined;
  worktreeStatus: WorktreeGitStatus | undefined;
  credentialProfile: { name: string } | undefined;
  /** Only enterprise accounts may run it; nothing clears this. */
  requiresEnterprise: boolean;
  /** A turn is running: the server refuses the requirement until it ends. */
  running: boolean;
  /** Offered only when it would change something and could be honored. */
  onRequireEnterprise: (() => void) | undefined;
  model: { id: string; name?: string; provider: string } | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  /** The compaction window's rows, under the model when Details shows it. */
  compactionRows?: ReactNode;
  openers: ObjectOpeners;
}) {
  const onAct = useInspectorAct();
  const open = (run: () => void) => () => {
    run();
    onAct?.();
  };
  const branch = worktreeStatus?.branch ?? worktree?.branch;
  return (
    <PropertyList>
      {waiting ? (
        <>
          <PropertyLabel>Status</PropertyLabel>
          <PropertyText>{waiting}</PropertyText>
        </>
      ) : null}
      {onSetPeerTurnCap ? (
        <>
          <PropertyLabel>Peer turns</PropertyLabel>
          <Select
            value={peerTurnCap?.toString() ?? "default"}
            onValueChange={(value) => {
              if (value !== null)
                onSetPeerTurnCap(value === "default" ? null : Number(value));
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label="Peer turns at once"
              className={PROPERTY_TRIGGER}
            >
              <SelectValue>
                {peerTurnCap === undefined ? (
                  <>
                    {DEFAULT_SESSION_PEER_TURN_CAP} at once
                    <span className="text-muted-foreground"> · default</span>
                  </>
                ) : (
                  `${peerTurnCap} at once`
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value="default">
                Default ({DEFAULT_SESSION_PEER_TURN_CAP})
              </SelectItem>
              {Array.from(
                {
                  length:
                    MAX_SESSION_PEER_TURN_CAP - MIN_SESSION_PEER_TURN_CAP + 1,
                },
                (_, i) => i + MIN_SESSION_PEER_TURN_CAP,
              ).map((cap) => (
                <SelectItem key={cap} value={String(cap)}>
                  {cap}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      ) : null}
      <PropertyLabel>Project</PropertyLabel>
      {project ? (
        <Button
          variant="ghost"
          size="sm"
          className={`${PROPERTY_TRIGGER} justify-start`}
          onClick={open(() => openers.onOpenProject(project.id))}
        >
          <FolderKanban
            style={{ color: projectColor(project).dot }}
            aria-hidden
          />
          <span className="min-w-0 truncate">
            <span className="font-mono text-xs">{project.key}</span>
            <span className="text-muted-foreground"> · {project.name}</span>
          </span>
        </Button>
      ) : (
        <PropertyText className="text-muted-foreground">None</PropertyText>
      )}
      <PropertyLabel>Worktree</PropertyLabel>
      {worktree ? (
        <Button
          variant="ghost"
          size="sm"
          className={`${PROPERTY_TRIGGER} justify-start`}
          title={worktree.path}
          onClick={open(() => openers.onOpenWorktree(worktree.id))}
        >
          {worktree.isMain ? (
            <House className="text-muted-foreground" aria-hidden />
          ) : (
            <GitBranch className="text-muted-foreground" aria-hidden />
          )}
          <span className="min-w-0 truncate font-mono text-xs">{branch}</span>
          <WorktreeLineDelta status={worktreeStatus} />
        </Button>
      ) : (
        <PropertyText className="text-muted-foreground">None</PropertyText>
      )}
      {credentialProfile ? (
        <>
          <PropertyLabel>Account</PropertyLabel>
          <PropertyText className="truncate">
            {credentialProfile.name}
            {requiresEnterprise ? (
              <span className="text-muted-foreground"> · enterprise only</span>
            ) : null}
          </PropertyText>
          <EnterpriseAccountRows
            marker={false}
            running={running}
            onRequireEnterprise={onRequireEnterprise}
          />
        </>
      ) : null}
      {model ? (
        <>
          <PropertyLabel>Model</PropertyLabel>
          <PropertyText className="flex items-center gap-2">
            <ProviderIcon provider={model.provider} size={14} />
            <span className="min-w-0 truncate">{model.name ?? model.id}</span>
          </PropertyText>
        </>
      ) : null}
      {thinkingLevel ? (
        <>
          <PropertyLabel>Thinking</PropertyLabel>
          <PropertyText>{THINKING_LABELS[thinkingLevel]}</PropertyText>
        </>
      ) : null}
      {compactionRows}
    </PropertyList>
  );
}

/**
 * The property rows under a session's Account row about enterprise accounts:
 * the "Enterprise only" marker as its own row (Details writes it beside the
 * name instead), or the one-way "Require enterprise account" with its hint
 * while a turn runs. Renders nothing when neither applies.
 */
function EnterpriseAccountRows({
  marker,
  running,
  onRequireEnterprise,
}: {
  /** Show the requirement as a row. */
  marker: boolean;
  /** A turn is running: the server refuses the requirement until it ends. */
  running: boolean;
  /** Offered only when it would change something and could be honored. */
  onRequireEnterprise: (() => void) | undefined;
}) {
  const dialogs = useDialogs();
  const runningHintId = useId();
  const requireEnterprise = async (require: () => void) => {
    const confirmed = await dialogs.confirm({
      title: "Require an enterprise account?",
      body: "From now on only enterprise accounts run this session. Its next turn moves it to an enterprise account first. This cannot be undone.",
      confirmLabel: "Require enterprise account",
    });
    if (confirmed) require();
  };
  return (
    <>
      {marker ? (
        <>
          <span aria-hidden />
          <PropertyText className="text-xs text-muted-foreground">
            Enterprise only
          </PropertyText>
        </>
      ) : null}
      {onRequireEnterprise ? (
        <>
          <span aria-hidden />
          <Button
            variant="ghost"
            size="sm"
            className={`${PROPERTY_TRIGGER} justify-start text-muted-foreground`}
            disabled={running}
            aria-describedby={running ? runningHintId : undefined}
            onClick={() => void requireEnterprise(onRequireEnterprise)}
          >
            <ShieldCheck aria-hidden />
            Require enterprise account
          </Button>
          {running ? (
            <>
              <span aria-hidden />
              <PropertyText className="text-xs text-muted-foreground">
                <span id={runningHintId}>
                  Available once the current turn ends.
                </span>
              </PropertyText>
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/**
 * @component ProjectInspector
 * @purpose Right-sidebar inspector for the Project open in the main pane:
 * everything the page beside it does NOT show — the projects around this one,
 * the sessions its tasks pulled in, its local-path mappings, its settings and
 * its lifecycle actions.
 * @useWhen The main pane shows a Project detail route.
 * @avoidWhen Listing the project's tasks or worktrees: both are sections of the
 *   Project page, and the panel used to repeat them beside it.
 * @related Inspector, TaskInspector, ProjectDetailPage.
 */
export function ProjectInspector({
  project,
  projects,
  tasks,
  sessions,
  worktrees = [],
  worktreeState,
  onReloadWorktrees,
  openers,
  onStartSession,
  onSave,
  mutationStates = {},
  onArchive,
  onDelete,
  children,
}: {
  project: ProjectRecord | undefined;
  projects: ProjectRecord[];
  tasks: Task[];
  sessions: SessionListItem[];
  worktrees?: WorktreeRecord[];
  worktreeState?: LoadState<WorktreeRecord[]>;
  onReloadWorktrees?: () => void;
  openers: ObjectOpeners;
  onStartSession: (projectId: string) => void;
  /** Key/color edits and the archived↔active flip; the panel owns both. */
  onSave?: (patch: Partial<ProjectRecord>) => void;
  mutationStates?: Record<string, LoadState<true>>;
  onArchive?: () => void;
  onDelete?: () => void;
  children?: ReactNode;
}) {
  const archived = project?.status === "archived";
  const worktreeRows = worktreeState
    ? (dataOf(worktreeState) ?? [])
    : worktrees;
  const worktreeError = worktreeState ? errorOf(worktreeState) : undefined;
  const worktreesPending = worktreeState ? isPending(worktreeState) : false;
  const mutation = (operation: string) =>
    project ? mutationStates[`${project.id}:${operation}`] : undefined;
  const restoreMutation = mutation("field:status");
  const archiveMutation = mutation("archive");
  const deleteMutation = mutation("delete");
  const restoreError = restoreMutation ? errorOf(restoreMutation) : undefined;
  const archiveError = archiveMutation ? errorOf(archiveMutation) : undefined;
  const deleteError = deleteMutation ? errorOf(deleteMutation) : undefined;
  // The managed clone states itself in the page's Repository section, so the
  // panel's Local paths list holds only manually mapped extras.
  const mainCheckoutPath = worktreeRows.find(
    (worktree) => worktree.isMain && worktree.projectId === project?.id,
  )?.mainRepoRoot;
  const actions: InspectorAction[] = project
    ? [
        {
          key: "start-session",
          primary: true,
          icon: <MessageSquarePlus size={14} />,
          label: "Start session in this project",
          onRun: () => onStartSession(project.id),
        },
        // Archiving replaced a status dropdown on the page, so restoring has to
        // be here too: the Projects browser hides archived projects, making the
        // panel of a directly-opened project the only way back to active.
        ...(archived
          ? onSave
            ? [
                {
                  key: "unarchive",
                  icon: <ArchiveRestore size={14} />,
                  label: "Restore to active",
                  onRun: () => onSave({ status: "active" as ProjectStatus }),
                  keepOpen: true,
                  busy: mutation("field:status")
                    ? isPending(mutation("field:status")!)
                    : false,
                },
              ]
            : []
          : onArchive
            ? [
                {
                  key: "archive",
                  icon: <Archive size={14} />,
                  label: "Archive project",
                  onRun: onArchive,
                  busy: archiveMutation ? isPending(archiveMutation) : false,
                },
              ]
            : []),
        ...(onDelete
          ? [
              {
                key: "delete",
                icon: <Trash2 size={14} />,
                label: "Delete project",
                onRun: onDelete,
                busy: deleteMutation ? isPending(deleteMutation) : false,
              },
            ]
          : []),
      ]
    : [];
  return (
    <Inspector
      loading={!project}
      relations={
        project
          ? toInspectorGroups(
              projectRelationGroups(project, projects, tasks, sessions),
              openers,
              sessions,
            )
          : []
      }
      actions={actions}
      sectionStorageScope={`project:${project?.id ?? "loading"}`}
    >
      {children}
      {worktreeError ? (
        <ErrorNote message={worktreeError} onRetry={onReloadWorktrees} />
      ) : worktreesPending ? (
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Spinner size="sm" /> Refreshing Project worktrees…
        </div>
      ) : null}
      {restoreError ? (
        <ErrorNote
          message={restoreError}
          onRetry={() => onSave?.({ status: "active" })}
        />
      ) : null}
      {archiveError ? (
        <ErrorNote message={archiveError} onRetry={onArchive} />
      ) : null}
      {deleteError ? (
        <ErrorNote message={deleteError} onRetry={onDelete} />
      ) : null}
      {project && onSave ? (
        <>
          {/* Everything the Project page used to carry as config: the key/color
              chips row, the worktree-root override under the worktree list, and
              the local-paths card. All rare, all edited here now. */}
          <ProjectLocalPathsSection
            project={project}
            hidePath={mainCheckoutPath}
            onSave={(localPaths) => onSave({ localPaths })}
            mutationState={mutation("field:localPaths")}
          />
          <InspectorSection
            id="project-settings"
            storageScope={`project:${project.id}`}
            title="Settings"
            icon={<SlidersHorizontal size={13} />}
            defaultOpen={false}
          >
            <ProjectSettingsFields
              project={project}
              onSave={onSave}
              mutationStates={mutationStates}
            />
          </InspectorSection>
        </>
      ) : null}
    </Inspector>
  );
}

/**
 * Resolve a worktree's references into inspector groups: the owning project
 * and the sessions executing in it. Pure so the shape is unit-testable.
 */
export function worktreeRelationGroups(
  worktree: WorktreeRecord,
  projects: ProjectRecord[],
  sessions: SessionListItem[],
): ObjectRefGroup[] {
  const project = projects.find(
    (candidate) => candidate.id === worktree.projectId,
  );
  const sessionsById = new Map(
    sessions.map((session) => [session.id, session]),
  );
  const relatedSessionIds = new Set<string>(worktree.sessionIds);
  for (const session of sessions) {
    if (session.worktreeId === worktree.id) relatedSessionIds.add(session.id);
  }
  const sessionRefs = [...relatedSessionIds]
    .map((sessionId) => sessionsById.get(sessionId))
    .filter((session): session is SessionListItem => Boolean(session))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((session): ObjectRef => {
      const subtitleValue = sessionRuntimeSubtitle(session);
      return {
        kind: "session",
        id: session.id,
        title: session.title,
        ...(subtitleValue !== undefined ? { subtitle: subtitleValue } : {}),
        running: Boolean(session.isStreaming),
      };
    });
  return [
    {
      id: "project",
      label: "Project",
      icon: <FolderKanban size={13} />,
      refs: project ? [projectObjectRef(project)] : [],
    },
    {
      id: "sessions",
      label: "Sessions",
      icon: <MessageSquare size={13} />,
      ...(sessionRefs.length ? { summary: `${sessionRefs.length}` } : {}),
      refs: sessionRefs,
    },
  ];
}

/**
 * The worktree's review roster, as an INDEX — the same section a Knowledge
 * entry's panel carries, over the same list component in the same link mode. It
 * is the ONE place a worktree's comments are listed: a diff comment is read and
 * answered on the LINE it annotates, while the route-level CommentBar owns the
 * pending review action.
 */
function WorktreeReviewSection({
  comments,
  reviewSets,
  storageScope,
  onOpenComment,
}: {
  comments: WorktreeComment[];
  reviewSets: WorktreeReviewSet[];
  storageScope: string;
  onOpenComment?: ((commentId: string) => void) | undefined;
}) {
  const rows = useMemo(() => worktreeReviewThreads(comments), [comments]);
  const open = rows.filter((row) => row.state === "open").length;
  return (
    <InspectorSection
      id="comments"
      storageScope={storageScope}
      title="Comments"
      icon={<MessageSquare size={13} />}
      summary={rows.length ? `${open}/${rows.length}` : undefined}
    >
      {reviewSets.length ? (
        <ItemGroup className="mb-2 gap-1.5">
          {reviewSets.map((set) => (
            <Item key={set.id} role="listitem" variant="outline" size="xs">
              <ItemContent>
                <ItemTitle>
                  <Badge variant="secondary">
                    {set.authorModel ?? "agent"} ·{" "}
                    {set.authorSessionId.slice(0, 8)}
                  </Badge>
                  {set.verdict ?? "review in progress"}
                </ItemTitle>
                {set.summary ? (
                  <ItemDescription>{set.summary}</ItemDescription>
                ) : null}
              </ItemContent>
              <ItemActions className="self-start">
                <span className="text-xs text-muted-foreground">
                  {set.openCount} open · {set.addressedCount} addressed
                </span>
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      ) : null}
      <ReviewCommentList
        threads={rows}
        emptyLabel="No review comments in this worktree yet."
        onOpen={(commentId) => onOpenComment?.(commentId)}
      />
    </InspectorSection>
  );
}

/**
 * @component WorktreeInspector
 * @purpose Right-sidebar inspector for the worktree open in the main pane:
 * status summary, owning project + sessions, and every action on the worktree
 * (lifecycle and delivery) in ONE Actions section. The changed files are NOT
 * here: the main pane already lists them.
 * @useWhen The main pane shows a worktree detail route.
 * @related Inspector, WorktreeDetailPage, TaskInspector, ProjectInspector.
 */
export function WorktreeInspector({
  worktree,
  status,
  projects,
  sessions,
  openers,
  comments = [],
  reviewSets = [],
  onOpenComment,
}: {
  worktree: WorktreeRecord | undefined;
  status?: WorktreeGitStatus | undefined;
  projects: ProjectRecord[];
  sessions: SessionListItem[];
  openers: ObjectOpeners;
  /** This worktree's review comments (server-synced, loaded by the page). */
  comments?: WorktreeComment[];
  reviewSets?: WorktreeReviewSet[];
  /** Cross-pane: land on a comment's thread in the diff the main pane shows. */
  onOpenComment?: (commentId: string) => void;
}) {
  const delivery = useWorktreeDelivery({
    worktree,
    ...(status !== undefined ? { status } : {}),
  });
  const liveBranch = status?.branch ?? worktree?.branch;
  return (
    <Inspector
      loading={!worktree && !liveBranch}
      relations={
        worktree
          ? toInspectorGroups(
              worktreeRelationGroups(worktree, projects, sessions),
              openers,
              sessions,
            )
          : []
      }
      // The worktree page's header menu holds every action, on every layout:
      // this panel keeps the facts and the links.
      actions={[]}
      ownsHeaderActions={false}
      // The worktree page's header draws Add comment beside its menu.
      commentActuationInHeader
      sectionStorageScope={`worktree:${worktree?.id ?? "loading"}`}
    >
      {worktree ? (
        <div className="space-y-4 text-sm">
          <InspectorSection
            id="checkout"
            storageScope={`worktree:${worktree.id}`}
            title="Checkout"
            icon={<GitBranch size={13} />}
            summary={liveBranch}
            // Where the checkout LIVES is reference material: the branch is
            // already in the panel's title and this section's summary, so it
            // opens closed and the sections that change stay in view.
            defaultOpen={false}
          >
            <InspectorFacts
              facts={[
                {
                  label: "Branch",
                  value: liveBranch,
                  mono: true,
                  ...(liveBranch !== undefined ? { title: liveBranch } : {}),
                },
                {
                  label: "Path",
                  value: worktree.path,
                  mono: true,
                  title: worktree.path,
                  // Every worktree of a project shares the prefix; the tail is
                  // the one that names THIS checkout.
                  truncate: "start" as const,
                },
                ...(worktree.isMain
                  ? []
                  : [
                      {
                        label: "Base",
                        value: worktree.baseBranch,
                        mono: true,
                        title: worktree.baseBranch,
                      },
                    ]),
              ]}
            />
          </InspectorSection>
          {/* Delivery: where the work stands. Its ACTS are up in the panel's
              one Actions section — a second list of actions under the facts
              gave the same reader two places to look. */}
          <WorktreeDeliverySection
            worktree={worktree}
            delivery={delivery}
            storageScope={`worktree:${worktree.id}`}
          />
          <WorktreeReviewSection
            comments={comments}
            reviewSets={reviewSets}
            storageScope={`worktree:${worktree.id}`}
            onOpenComment={onOpenComment}
          />
          {delivery.dialogs}
        </div>
      ) : null}
    </Inspector>
  );
}

/* ------------------------------- pull request ------------------------------ */

/** The rows a join's ids resolve to; a pending or absent id contributes none. */
function resolvedJoinRows<T>(
  ids: readonly string[],
  source: JoinSource<T>,
  identify: (row: T) => string,
): T[] {
  return resolveJoinRows(ids, source, identify).flatMap((row) =>
    row.kind === "resolved" ? [row.row] : [],
  );
}

/**
 * What a pull request is joined to on this machine, as links. Only what the
 * lists RESOLVE is listed: the page states the four answers a join can have
 * (`pullRequest/PullRequestDetailPage.tsx`), and a group with nothing resolved
 * is simply not drawn — this panel never claims an id is absent.
 */
export function pullRequestRelationGroups(
  item: PullRequestInventoryItem,
  projects: ProjectRecord[],
  joins: PullRequestJoinSources,
  /** Live git status per worktree, for the joined checkout's row. */
  worktreeStatuses: Record<string, WorktreeGitStatus> = {},
): ObjectRefGroup[] {
  const project = projects.find((candidate) => candidate.id === item.projectId);
  const worktrees = resolvedJoinRows(
    item.worktreeId ? [item.worktreeId] : [],
    joins.worktrees,
    (row) => row.id,
  );
  const sessions = resolvedJoinRows(
    pullRequestSessionIds(item, joins.sessions.rows),
    joins.sessions,
    (row) => row.id,
  );
  const tasks = resolvedJoinRows(item.taskIds, joins.tasks, (row) => row.id);
  return [
    {
      id: "project",
      label: "Project",
      icon: <FolderKanban size={13} />,
      refs: project ? [projectObjectRef(project)] : [],
    },
    {
      id: "worktree",
      label: "Worktree",
      icon: <GitBranch size={13} />,
      refs: worktrees.map((worktree) =>
        worktreeObjectRef(worktree, projects, worktreeStatuses[worktree.id]),
      ),
    },
    {
      id: "sessions",
      label: "Sessions",
      icon: <MessageSquare size={13} />,
      ...(sessions.length ? { summary: `${sessions.length}` } : {}),
      refs: sessions
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((session) => sessionObjectRef(session.id, session, session.id)),
    },
    {
      id: "tasks",
      label: "Tasks",
      icon: <ClipboardList size={13} />,
      ...(tasks.length ? { summary: `${tasks.length}` } : {}),
      refs: tasks.map((task) => taskObjectRef(task)),
    },
  ];
}

/**
 * Inspector actions for a pull request: what you do WITH it, in the order the
 * other panels use — the session first, then the work, then the act that ends
 * it, then Refresh (read the providers now, for this page and the list), then
 * the link out.
 *
 * Nothing that cannot do what it says is offered. A terminal pull request has
 * normally had its head branch deleted, so Review and Create worktree exist
 * only while it is OPEN — a control whose only possible answer is "that branch
 * is gone" is not an offer — and a terminal one with no checkout left has
 * nothing to clean up either. Start session is the one action listed
 * DISABLED: it is the reason to create the worktree, and hiding it would hide
 * the reason. A merge the pull request itself blocks (draft, a KNOWN
 * conflict, unreadable capabilities) is disabled with the same sentence the
 * page's Status block states as text (`pullRequestMergeBlockedReason`).
 */
export function pullRequestInspectorActions(
  item: PullRequestInventoryItem,
  handlers: {
    onStartSession: (worktreeId: string) => void;
    /** Customize…: the Review draft. */
    onReview: () => void;
    reviewBusy?: boolean;
    /** Start review: the one-click job with the saved defaults. */
    onStartReview: () => void;
    startReviewBusy?: boolean;
    onCheckout: () => void;
    checkoutBusy?: boolean;
    onMerge: () => void;
    mergeBusy?: boolean;
    /**
     * The last merge attempt's outcome is unknown, so the act is not on offer:
     * the row asks what happened instead (`usePullRequestMergeCleanup`).
     */
    mergeSuspended?: boolean;
    /** Read the providers now: the inventory and this page's conversation. */
    onRefresh: () => void;
    refreshBusy?: boolean;
    onOpenExternal: () => void;
  },
): InspectorAction[] {
  const open = item.state === "open";
  const worktreeId = item.worktreeId;
  const blocked = pullRequestMergeBlockedReason(item);
  return [
    {
      key: "start-session",
      primary: true,
      icon: <MessageSquarePlus size={14} />,
      label: "Start session in worktree",
      ...(worktreeId
        ? { onRun: () => handlers.onStartSession(worktreeId) }
        : {
            onRun: () => {},
            disabled: true,
            disabledReason: "Create a worktree for this pull request first.",
            // The reason as VISIBLE row text too: a disabled row's tooltip
            // reaches neither a keyboard nor a phone.
            hint: "needs a worktree",
          }),
    },
    ...(open
      ? [
          {
            key: "start-review",
            icon: <Eye size={14} />,
            label: "Start review",
            busy: handlers.startReviewBusy ?? false,
            // The job runs on the server; its state shows on the pull
            // request, so the panel stays where it is.
            keepOpen: true,
            onRun: handlers.onStartReview,
          },
          {
            key: "review",
            icon: <SlidersHorizontal size={14} />,
            label: "Customize review…",
            busy: handlers.reviewBusy ?? false,
            // Its outcome is a NAVIGATION, which closes the dock itself; a
            // collapse on act would unmount the hook mid-flight and turn the
            // hand-off into a toast for a surface that is still there.
            keepOpen: true,
            onRun: handlers.onReview,
          },
          {
            key: "checkout",
            icon: <GitBranchPlus size={14} />,
            // The same convergent act either way: the label says which of
            // the two this click is.
            label: worktreeId ? "Update worktree" : "Create worktree",
            hint: item.headBranch,
            busy: handlers.checkoutBusy ?? false,
            // The row's busy state is its only progress report until the
            // toast; a collapse would drop it.
            keepOpen: true,
            onRun: handlers.onCheckout,
          },
        ]
      : []),
    ...(open || worktreeId
      ? [
          {
            key: "merge",
            icon: <GitMerge size={14} />,
            label: handlers.mergeSuspended
              ? "Check again"
              : open
                ? "Merge & clean up…"
                : "Clean up…",
            busy: handlers.mergeBusy ?? false,
            // Opens a DIALOG that lives in this panel's body; collapsing on
            // act would destroy the very dialog the act just opened.
            keepOpen: true,
            // While the last attempt's outcome is unknown the row stops
            // offering the act and offers the only thing that can answer it.
            // It stays ENABLED even where the pull request itself blocks a
            // merge: asking what happened is never the blocked thing.
            ...(blocked && !handlers.mergeSuspended
              ? { disabled: true, disabledReason: blocked }
              : {}),
            onRun: handlers.onMerge,
          },
        ]
      : []),
    {
      key: "refresh",
      icon: <RefreshCw size={14} />,
      label: "Refresh",
      busy: handlers.refreshBusy ?? false,
      // The rows it refreshes are the surface underneath; collapsing would
      // hide the very update it was pressed for.
      keepOpen: true,
      onRun: handlers.onRefresh,
    },
    {
      key: "open-external",
      icon: <ExternalLink size={14} />,
      label: `Open on ${hostingProviderLabel(item.provider)}`,
      hint: `#${item.number}`,
      // Changes nothing on the surface underneath.
      keepOpen: true,
      onRun: handlers.onOpenExternal,
    },
  ];
}

/**
 * @component PullRequestInspector
 * @purpose Right-sidebar inspector for the pull request open in the main pane:
 * its actions (start a session in its checkout, review, create the checkout,
 * merge & clean up, open on the provider) and what it is joined to here.
 * @useWhen The main pane shows a pull request detail route.
 * @avoidWhen The route is the section's index — there is no object to inspect.
 * @intent The one Actions list every object type has. The flows behind the
 * acts — the merge dialog, the checkout and review — are owned by
 * `PullRequestActionsProvider`, keyed by the pull request, because the detail
 * page offers the same acts inline where it states what they would change
 * ("no worktree" beside Create worktree); this panel and the page read ONE
 * busy state and open ONE dialog.
 * @related Inspector, PullRequestDetailPage, WorktreeInspector.
 */
export function PullRequestInspector({
  state,
  projects,
  joins,
  worktreeStatuses,
  openers,
  onStartSession,
  onReload,
  onRefresh,
  refreshing,
  inventoryNotice,
  inventoryNoticeDetail,
  inventoryLimitation,
  showInventoryStatus = true,
}: {
  /** This pull request out of the app's inventory, including retained data. */
  state: LoadState<PullRequestInventoryItem | null>;
  projects: ProjectRecord[];
  joins: PullRequestJoinSources;
  worktreeStatuses?: Record<string, WorktreeGitStatus>;
  openers: ObjectOpeners;
  onStartSession: (worktreeId: string) => void;
  onReload: () => void;
  /** The Refresh action: read the providers now. */
  onRefresh: () => void;
  /** That refresh is running. */
  refreshing: boolean;
  inventoryNotice?: PullRequestRefreshProps["notice"];
  inventoryNoticeDetail?: PullRequestRefreshProps["detail"];
  inventoryLimitation?: PullRequestRefreshProps["limitation"];
  /** The mobile dock owns inventory status only while it covers the page. */
  showInventoryStatus?: boolean;
}) {
  const data = dataOf(state);
  const item = data ?? null;
  const error = errorOf(state);
  const loading = showInventoryStatus && state.status === "loading";
  const acts = usePullRequestActions(item);
  const actions: InspectorAction[] =
    item && acts
      ? pullRequestInspectorActions(item, {
          onStartSession,
          onReview: acts.review.start,
          reviewBusy: acts.review.busy,
          onStartReview: acts.startReview.start,
          startReviewBusy: acts.startReview.busy,
          onCheckout: acts.checkout.start,
          checkoutBusy: acts.checkout.busy,
          onMerge: acts.merge.open,
          mergeBusy: acts.merge.busy,
          mergeSuspended: acts.merge.suspended,
          onRefresh,
          refreshBusy: refreshing,
          onOpenExternal: () => window.open(item.url, "_blank", "noreferrer"),
        })
      : [];
  return (
    <Inspector
      loading={loading}
      relations={
        item
          ? toInspectorGroups(
              pullRequestRelationGroups(
                item,
                projects,
                joins,
                worktreeStatuses,
              ),
              openers,
              resolvedJoinRows(
                pullRequestSessionIds(item, joins.sessions.rows),
                joins.sessions,
                (row) => row.id,
              ),
            )
          : []
      }
      actions={actions}
      sectionStorageScope={`pull-request:${item ? pullRequestRowId(item) : "loading"}`}
    >
      {showInventoryStatus ? (
        <PullRequestInventoryStatus
          refresh={{
            notice: inventoryNotice,
            detail: inventoryNoticeDetail,
            limitation: inventoryLimitation,
            refreshing,
            onRefresh,
          }}
          hasSnapshot={data !== undefined}
          readError={error}
          onReload={onReload}
        />
      ) : null}
      {showInventoryStatus &&
      data === null &&
      !error &&
      inventoryNotice !== "failed" ? (
        <EmptyBox>This pull request is not in your inventory.</EmptyBox>
      ) : null}
    </Inspector>
  );
}
