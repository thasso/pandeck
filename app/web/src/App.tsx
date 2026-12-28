import {
  accountTargetsRefreshKey,
  handoffEstimateRefreshKey,
  runtimeAccountChoices,
  sessionRuntimeControl,
} from "./lib/sessionRuntimeControl.ts";
import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import {
  Check,
  ClipboardList,
  FolderKanban,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  MessageSquarePlus,
  MessageSquareQuote,
  PanelLeft,
  SendHorizontal,
} from "lucide-react";
import {
  ACCOUNT_KINDS,
  CLAUDE_SDK_PROVIDER,
  type AccountModelOption,
  type AccountPickPreviewResult,
  accountServesModel,
  isHarness,
  type AgentType,
  clampThinkingLevelForModel,
  claudeSdkModelOption,
  type Harness,
  type InboxPositionEntry,
  executableHarnessForModelProvider,
  unavailableHarnessReason,
  isCodingAgentType,
  KNOWLEDGE_WORKTREE_ID,
  modelKey,
  type ModelOption,
  type PromptAttachment,
  type PullRequestInventoryItem,
  type SessionListItem,
  type SettableSpawnOwnership,
  type SessionMode,
  type SessionState,
  type TaskInitiativeRef,
  taskSummaryOf,
  type ThinkingLevel,
  UNLABELED_SESSION_TITLE,
  isSubscriptionAccountKind,
  type WorktreeChangeFile,
  type WorktreeChangesResponse,
  type WorktreeComment,
  type WorktreeRecord,
  type WorktreeReviewSet,
} from "@assistant/shared";
import {
  approvalCardHref,
  extractPaObjectLinkUris,
  formatPaObjectLink,
  paObjectHref,
  paObjectKey,
  paObjectTypeLabel,
  parsePaObjectLink,
  paWorktreeTitle,
  type PaObjectLinkResolution,
  type PaObjectType,
} from "@assistant/shared/objectLinks";
import { paObjectReferenceKey } from "./lib/transcriptKeys.ts";
import { approvalCardsOf, approvalStatusDetail } from "./lib/approvalCards.ts";
import { mentionedPaUris } from "./lib/transcriptMentions.ts";
import { backlogSessionsKey } from "./lib/sessionRows.ts";
import { chatRouteFailure, chatRoutePending } from "./lib/chatRouteStage.ts";
import {
  backgroundInspectorSubscribes,
  meteringUsageSurface,
  topicsForSurface,
} from "./lib/broadcastTopics.ts";
import {
  notifyWindowReady,
  onNativeOpenUrl,
  ownsScreenEdgeGestures,
} from "./lib/nativeShell.ts";
import {
  backEntryHref,
  canGoBack,
  canGoForward,
  goBack,
  goForward,
  historyNavVersion,
  subscribeHistoryNav,
} from "./lib/historyNav.ts";
import { pathFromOpenTarget } from "./lib/openTarget.ts";
import { onPushOpenTarget } from "./lib/webPush.ts";
import { PerfHud } from "./components/PerfHud.tsx";
import { usePerfRenderCount } from "./lib/perfStats.ts";
import {
  useAssistant,
  taskMutationKey,
  WORKTREE_PROVISION_MESSAGE_ID,
  type AssistantActions,
  type HarnessSendInput,
  type UIState,
} from "./hooks/useAssistant.ts";
import { useMemory } from "./hooks/useMemory.ts";
import { usePageVisible } from "./hooks/usePageVisible.ts";
import { useSessionReadDwell } from "./hooks/useSessionReadDwell.ts";
import {
  useBackgroundStopPending,
  useComposerDictation,
  useSessionChat,
  useTranscriptPin,
  type SessionChatHost,
} from "./hooks/useSessionChat.tsx";
import { useTranscriptFocus } from "./hooks/useTranscriptFocus.ts";
import { loadMessageList, SessionChat } from "./components/SessionChat.tsx";
import { useSessionPanelTarget } from "./components/shell/SessionPanel.tsx";
import { fileSessionStart } from "./lib/fileSessionStart.ts";
import {
  knowledgeCheckoutRecord,
  knowledgeCommentDocument,
  knowledgeUncommittedCount,
} from "./lib/knowledgeCheckout.ts";
import { LoadedMemorySection } from "./components/LoadedMemorySection.tsx";
import { BackgroundWorkSection } from "./components/BackgroundWorkSection.tsx";
import {
  StagedDocumentLedge,
  StagedTaskLedge,
} from "./components/StagedContextLedges.tsx";
import {
  PendingCommentsLedge,
  type CommentLedgeItem,
} from "./components/PendingCommentsLedge.tsx";
import { SessionRowDetailsContext } from "./components/SpawnedSessionsLedge.tsx";
import { sessionSettleCascade } from "./lib/sessionInbox.ts";
import { SessionTitleText } from "./components/SessionTitleText.tsx";
import {
  PendingSessionPanel,
  UnavailableSessionPanel,
  SessionBootstrapNarration,
  SessionRefreshMark,
} from "./components/SessionStage.tsx";
import { usePrefs } from "./hooks/usePrefs.ts";
import { useLocationHash } from "./hooks/useLocationHash.ts";
import { workflowRunPath } from "./lib/workflowRunRoutes.ts";
import { finishOnboarding } from "./lib/onboarding.ts";
import {
  backgroundTasksPath,
  initiativePath,
  INITIATIVES_PATH,
  isSectionIndexRoute,
  schedulePath,
  WATCHES_PATH,
  knowledgePath,
  parseRoute,
  PERMANENT_ASSISTANT_PATH,
  projectPath,
  pullRequestPath,
  worktreeCleanupPath,
  routeInspectsSession,
  settingsPath,
  taskPath,
  usagePath,
  useSessionRouting,
  viewedSessionIdentity,
  worktreePath,
  type Route,
  type SettingsSection,
} from "./hooks/useSessionRouting.ts";
import {
  SESSIONS_CREATE_PATH,
  SESSIONS_PATH,
  entryIdFromHash,
  messageHash,
  sessionIdFromPathname,
  sessionPath,
} from "./lib/sessionRoutes.ts";
import { appendLiveMessagesAfterPreview } from "./lib/sessionPreview.ts";
import {
  loadBootSessionPreview,
  previewForSessionRoute,
  saveSessionPreview,
  spendBootRouteIdentity,
  type SessionPreview,
} from "./lib/sessionPreviewStore.ts";
import { resolveSessionDockContext } from "./lib/sessionDockContext.ts";
import {
  carryOverRuntimeSelection,
  composerDraftStorageKey,
  firstPromptRuntimeSelection,
  newSessionRuntimeDefaults,
  reviewHandoffSessionTarget,
  routeComposerSend,
} from "./lib/newSessionRuntime.ts";
import { newSessionShell, stagedTranscript } from "./lib/newSessionShell.ts";
import {
  appendReviewReportConvention,
  buildPullRequestReviewPrompt,
  buildSessionReviewPrompt,
  pullRequestLinkedTask,
  pullRequestReviewContext,
  reviewAgentType,
  reviewContextForSession,
  sessionContextForWorktree,
} from "./lib/sessionHandoff.ts";
import type { BacklogState } from "./hooks/useBacklog.ts";
import { UserTimeZoneContext } from "./hooks/useUserTimeZone.ts";
import {
  chatDriveRefusal,
  isOptimisticHarness,
  startedModelDisabled,
} from "./lib/sessionCapabilities.ts";
import { createClientId } from "./lib/clientId.ts";
import { copyWithToast } from "./lib/clipboard.ts";
import { showToast, TOAST_DWELL_MS } from "./lib/toast.ts";
import { setFailureHomes } from "./lib/messageArrival.ts";
import { visibleModels } from "./lib/models.ts";
import {
  accountModelOptions,
  automaticModels,
  previewAutomaticAccount,
  limitedAccountDescription,
} from "./lib/credentialProfiles.ts";
import {
  credentialProfileProjectionBlockReason,
  credentialProfileProjectionBlocksSend,
} from "./lib/credentialProfileProjection.ts";
import { useCredentialProfileProjection } from "./hooks/useCredentialProfileProjection.ts";
import {
  dataOf,
  errorOf,
  failed,
  loading,
  ready,
  refreshing,
  type LoadState,
} from "./lib/loadState.ts";
import { fetchWorktreeChanges, worktreeForTask } from "./lib/worktrees.ts";
import { useFetchState, useReloadOnToken } from "./hooks/useFetchState.ts";
import { hostingSurfaces } from "./lib/worktreeHosting.ts";
import { rowWorktreeStatus } from "./lib/worktreeRowStatuses.ts";
import { taskRowsHaveMeta } from "./lib/taskRowMeta.ts";
import { useWorktreeHosting } from "./hooks/useWorktreeHosting.ts";
import { useWorktreeCleanup } from "./hooks/useWorktreeCleanup.ts";
import { cleanupStateLabel } from "./lib/worktreeCleanup.ts";
import { usePullRequestInventory } from "./hooks/usePullRequestInventory.ts";
import {
  pullRequestDetailState,
  pullRequestJoinSources,
  type PullRequestTarget,
} from "./lib/pullRequestInbox.ts";
import { useDirtyWorktrees } from "./hooks/useDirtyWorktrees.ts";
import { useWorkflowIndicators } from "./hooks/useWorkflowIndicators.ts";
import { useWorktreeWatches } from "./hooks/useWorktreeWatches.ts";
import { useApnsRegistration } from "./hooks/useApnsRegistration.ts";
import { useStagedAgentReconcile } from "./hooks/useStagedAgentReconcile.ts";
import { taskStartSession, taskWorktreeIds } from "./lib/taskActivity.ts";
import { nextStatus, type Task } from "./lib/backlogTree.ts";
import type { ArchiveContext } from "./lib/taskArchive.ts";
import { runTaskArchive } from "./lib/taskArchiveRun.ts";
import { deleteConfirmation, deleteSet } from "./lib/taskDelete.ts";
import {
  canonicalSidebarSection,
  sectionIndexPath,
  useSidebarSection,
  type NavAction,
  type SidebarSection,
} from "./hooks/useSidebarSection.ts";
import { PRIMARY_NAV_SLOTS } from "./components/primaryNavSections.tsx";
import { Topbar } from "./components/Topbar.tsx";
import type { HeaderUsageAccount } from "./components/HeaderUsageMeters.tsx";
import {
  ProjectInspector,
  PullRequestInspector,
  SessionInspector,
  sessionTreeWorktreeRecords,
  sessionInspectorActions,
  TaskInspector,
  WorktreeInspector,
  worktreeObjectTreeRefs,
  type ObjectOpeners,
  type ObjectRef,
  type SessionActionInputs,
} from "./components/objectInspectors.tsx";
import { PullRequestActionsProvider } from "./components/pullRequest/PullRequestActions.tsx";
import { PullRequestInventoryStatus } from "./components/pullRequest/PullRequestInventoryStatus.tsx";
import { PullRequestReviewPreparationNote } from "./components/pullRequest/PullRequestReviewPreparationNote.tsx";
import { usePullRequestReviewPreparation } from "./components/pullRequest/usePullRequestReviewPreparation.ts";
import {
  reviewDefaultsFromDraft,
  usePullRequestReviewJobs,
} from "./components/pullRequest/usePullRequestReviewJobs.ts";
import type { ReadyCheckout } from "./lib/pullRequestReviewPreparation.ts";
import type { SendCommentsTarget } from "./components/review/SessionTargetSheet.tsx";
import {
  DocumentCommentHostProvider,
  type DocumentCommentHost,
} from "./components/DocumentComments.tsx";
import { moveTrayToOutbox } from "./lib/pendingCommentStore.ts";
import type { PendingChatComment } from "./lib/chatCommentPrompt.ts";
import {
  sendCommentsToSession,
  type CommentSendResult,
} from "./lib/commentSends.ts";
import {
  CommentActuationProvider,
  useCommentActuation,
  useSelectionCommentShortcut,
} from "./components/review/CommentActuation.tsx";
import type { CommentActions } from "./components/diff/comments.tsx";
import { WorktreeReviewSubmitSheet } from "./components/worktree/worktreeReview.tsx";
import { TaskContextSections } from "./components/TaskContextSections.tsx";
import {
  buildProjectsById,
  projectColor,
  projectDisplayKey,
  resolveProjectDisplay,
} from "./lib/projectDisplay.ts";
import {
  initiativeTaskFragment,
  liveTaskIndex,
  selectedTaskFromHash,
} from "./lib/initiativeView.ts";
import { InitiativeInspectorSummary } from "./components/initiative/InitiativeInspectorSummary.tsx";
import { AppShell } from "./components/shell/AppShell.tsx";
import { historyEdgeSwipe } from "./lib/historyEdgeSwipe.ts";
import {
  DocumentNavigationMarker,
  useDocumentNavigationRegistration,
} from "./components/DocumentNavigationShell.tsx";
import { DockAction, type DockPeek } from "./components/shell/ObjectDock.tsx";
import { openedFromOutsideWorktree } from "./components/worktree/worktreeViews.tsx";
import { DocumentZoomSection } from "./components/DocumentZoom.tsx";
import { documentDockPeek } from "./components/DocumentDockRow.tsx";
import { WorktreeActionsHostProvider } from "./components/worktree/WorktreeActionsHost.tsx";
import {
  primarySlotShowsReview,
  PublishRouteSecondaryActions,
  RoutePrimaryActionProvider,
  type RoutePrimaryAction,
} from "./components/shell/RoutePrimaryAction.tsx";
import {
  SessionDockActions,
  type SessionDockContextSlot,
} from "./components/SessionDockActions.tsx";
import {
  TASK_STATUS_LABEL,
  TaskStatusIcon,
} from "./components/TaskStatusIcon.tsx";
import {
  Inspector,
  InspectorChromeProvider,
} from "./components/shell/Inspector.tsx";
import {
  RightPanelTabs,
  type PanelId,
} from "./components/shell/RightPanelTabs.tsx";
import {
  KnowledgeOpenTargetsProvider,
  type KnowledgeOpenTargets,
} from "./components/KnowledgeOpenTargets.tsx";
import { KnowledgeInspector } from "./components/KnowledgeInspector.tsx";
import { PaObjectLinkSourceProvider } from "./components/PaObjectLinks.tsx";
import { useTaskLiveSourceValue } from "./components/TaskLiveState.tsx";
import { useWorktreeCommentWatch } from "./hooks/useCommentWatch.ts";
import { useMobileLayout } from "./components/shell/useMobileLayout.ts";
import { LayoutProvider } from "./components/shell/LayoutProvider.tsx";
import {
  decodeBoolean,
  useSessionStorageState,
} from "./hooks/useSessionStorageState.ts";
import type { BranchPanelInfo } from "./components/Composer.tsx";
import type { MarkdownPaObjectReference } from "./components/Markdown.tsx";
import {
  NewSessionQuickStart,
  orderProjectsByActivity,
  orderWorktreesByActivity,
} from "./components/NewSessionQuickStart.tsx";
import { chatViewMenuGroups } from "./components/ChatHeaderMenu.tsx";
import type { TranscriptViewPrefs } from "./components/transcriptView.ts";
import {
  PageHeader,
  sessionHeaderIcon,
  type PageHeaderBack,
} from "./components/PageHeader.tsx";
import { SessionContextSections } from "./components/SessionContextSections.tsx";
import { SessionWatchesSection } from "./components/SessionWatchesSection.tsx";
import { WatchHeaderChip } from "./components/watches/WatchHeaderChip.tsx";
import { activeWatchesForSession } from "./lib/watches.ts";
import { SessionSchedulesSection } from "./components/schedules/SessionSchedulesSection.tsx";
import { ScheduleBacklink } from "./components/schedules/ScheduleBacklink.tsx";
import { ScheduleHeaderChip } from "./components/schedules/ScheduleHeaderChip.tsx";
import {
  NO_SCHEDULE_CLAIMS,
  nextRepeatingForSession,
  scheduleClaimedKeys,
  schedulesForSession,
  withScheduleClaim,
  type ScheduleClaimSurface,
} from "./lib/schedules.ts";
import { ToastViewport } from "./components/ToastViewport.tsx";
import { AppStatus } from "./components/AppStatus.tsx";
import { WorkflowRunStartSheet } from "./components/WorkflowRunStartSheet.tsx";
import { settleBackgroundWorkflowStarts } from "./lib/workflowStart.ts";
import {
  useShortcuts,
  type ShortcutGroup,
} from "./components/common/shortcuts.tsx";
import { EmptyBox, PaneLoading } from "./components/common/load.tsx";
import { Button } from "@/components/ui/button";
import { useDialogs } from "./components/common/dialogs.tsx";
import { IconButton } from "./components/common/IconButton.tsx";
import { SessionQuickSelect } from "./components/SessionQuickSelect.tsx";
import {
  CompactionWindowRows,
  NewSessionCompactionWindowRows,
} from "./components/CompactionWindowRows.tsx";
import {
  agentAcrossPersonaSwitch,
  agentDraft,
  agentWindowDefault,
  offersNewSessionWindow,
  type DraftRuntime,
  leftNewSessionPage,
  reissuedFirstSend,
  stagedSessionRecord,
  withoutAgent,
  type StagedSessionRecord,
} from "./lib/stagedSession.ts";

const SIDEBAR_MIN_WIDTH = 220;

// Always-present shortcuts shown at the bottom of the `?` help overlay. The key
// is handled by its owning surface (the ShortcutsProvider owns `?`); listing it
// here keeps the overlay complete.
const GENERAL_SHORTCUTS: ShortcutGroup = {
  title: "General",
  shortcuts: [{ keys: ["?"], label: "Show keyboard shortcuts", keyHint: "?" }],
};
const TASK_DRAWER_MIN_WIDTH = 260;
/** How often a VISIBLE usage surface nudges the server to revalidate its cache. */
const USAGE_HEARTBEAT_MS = 60_000;
/** One shared empty list, so "no Backlog worktrees" is a stable identity. */
const NO_WORKTREE_IDS: string[] = [];
/** Ditto for an unanswered/clean workspace: the transcript memoizes on this prop. */
const NO_CHANGED_FILES: WorktreeChangeFile[] = [];
const NO_CREDENTIAL_PROFILES: import("@assistant/shared").CredentialProfileSummary[] =
  [];
const NO_CREDENTIAL_PROFILE_MODELS: Record<string, ModelOption[]> = {};
/** And for a worktree with no review comments: the diff surfaces memoize on it. */
const NO_WORKTREE_COMMENTS: WorktreeComment[] = [];
// The Knowledge Base checkout takes no line comments (`lineComments={false}`),
// so these are never called; module scope keeps them referentially stable.
const noopKnowledgeComments = () => {};
const NO_KNOWLEDGE_COMMENT_ACTIONS = {} as CommentActions;
const NO_WORKTREE_REVIEW_SETS: WorktreeReviewSet[] = [];
const DEFAULT_WORKTREE_REVIEW_PROMPT =
  "Review the selected comments, apply the appropriate changes, and reply to or resolve each thread.";
const REVIEW_SET_CLAIMS_PROMPT = `Findings are claims, not orders. Verify each against the code before acting.
Fix real findings at the root cause — not the narrowest patch that silences the
wording. If a finding is wrong, do NOT change the code for it: reply on the
thread with concrete evidence and leave it unresolved for the reviewer. Resolve
a thread only when the finding is fixed or explicitly withdrawn.`;

function isReviewSetSelection(
  comments: WorktreeComment[],
  commentIds: string[],
): boolean {
  const selected = comments.filter(
    (comment) => !comment.parentId && commentIds.includes(comment.id),
  );
  const selectedSetIds = [
    ...new Set(selected.map((comment) => comment.reviewSetId).filter(Boolean)),
  ];
  return (
    selected.length > 0 &&
    selectedSetIds.length === 1 &&
    selected.every((comment) => comment.reviewSetId === selectedSetIds[0])
  );
}
// The third review draft — /review's "an agent reviews this session's work" —
// is lib/sessionHandoff.ts's buildSessionReviewPrompt, because it interpolates
// the source session id.

type PendingWorktreeReview = {
  worktreeId: string;
  commentIds: string[];
  commentCount: number;
  /**
   * What the composer's strip shows of each thread, copied when the review is
   * staged: the worktree's comment list is only held while its page watches
   * it, so on the new-session route it is usually gone.
   */
  comments: {
    id: string;
    body: string;
    source?: string;
    code?: { before: string; exact: string; after: string };
  }[];
  draft: { sessionId: string; text: string; token: number };
};

/**
 * A first send dispatched from a staging route, recorded by `armStagedSend` for
 * as long as the session it creates has not been adopted.
 */
type StagedFirstSend = {
  /**
   * Every session id that EXISTED when the send left — the sidebar list plus
   * the id then viewed. The session this send creates is necessarily absent
   * from it, which is the only positive evidence the surface has that the
   * session now in view is its own answer rather than one that drifted in.
   *
   * It is the same set, captured the same way, as `useSessionRouting`'s
   * `knownIdsAtArm`: the URL and the surface must adopt the SAME session, and
   * a weaker test here than the router uses is how the transcript ends up
   * showing a conversation the URL correctly refused to follow.
   */
  knownSessionIds: ReadonlySet<string>;
  /**
   * Re-dispatch this exact send. Every first send has one; only the plain
   * `harnessSend` kinds also carry `input`, because a review handoff's bundle
   * cannot be rebuilt into a `harnessSend` the composer could re-issue.
   */
  resend: () => void;
  /** The held `harnessSend`, re-issued verbatim by the composer's next send. */
  input: HarnessSendInput | null;
};

const SettingsPage = lazy(() =>
  import("./components/SettingsPage.tsx").then((module) => ({
    default: module.SettingsPage,
  })),
);
// Only a first run shows it, so it never weighs on an established install's boot.
const FirstRunSetup = lazy(() =>
  import("./components/FirstRunSetup.tsx").then((module) => ({
    default: module.FirstRunSetup,
  })),
);
// Likewise only the guided setup that follows it (`docs/onboarding.md`).
const GuidedSetupGreeting = lazy(() =>
  import("./components/GuidedSetup.tsx").then((module) => ({
    default: module.GuidedSetupGreeting,
  })),
);
const GuidedSetupHeader = lazy(() =>
  import("./components/GuidedSetup.tsx").then((module) => ({
    default: module.GuidedSetupHeader,
  })),
);
const TaskManagementPage = lazy(() =>
  import("./components/TaskManagementPage.tsx").then((module) => ({
    default: module.TaskManagementPage,
  })),
);
const ProjectDetailPage = lazy(() =>
  import("./components/ProjectDetailPage.tsx").then((module) => ({
    default: module.ProjectDetailPage,
  })),
);
const InitiativeDetailPage = lazy(() =>
  import("./components/initiative/InitiativeDetailPage.tsx").then((module) => ({
    default: module.InitiativeDetailPage,
  })),
);
const InitiativesIndexPage = lazy(() =>
  import("./components/initiative/InitiativesIndexPage.tsx").then((module) => ({
    default: module.InitiativesIndexPage,
  })),
);
const SchedulesPage = lazy(() =>
  import("./components/schedules/SchedulesPage.tsx").then((module) => ({
    default: module.SchedulesPage,
  })),
);
const WatchesPage = lazy(() =>
  import("./components/watches/WatchesPage.tsx").then((module) => ({
    default: module.WatchesPage,
  })),
);
const WatchDetailPage = lazy(() =>
  import("./components/watches/WatchDetailPage.tsx").then((module) => ({
    default: module.WatchDetailPage,
  })),
);
const ScheduleDetailPage = lazy(() =>
  import("./components/schedules/ScheduleDetailPage.tsx").then((module) => ({
    default: module.ScheduleDetailPage,
  })),
);
const SessionStatusPanel = lazy(() =>
  import("./components/sessionStatus/SessionStatusPanel.tsx").then(
    (module) => ({ default: module.SessionStatusPanel }),
  ),
);
const KnowledgePanel = lazy(() =>
  import("./components/shell/KnowledgePanel.tsx").then((module) => ({
    default: module.KnowledgePanel,
  })),
);
const UsagePage = lazy(() =>
  import("./components/UsagePage.tsx").then((module) => ({
    default: module.UsagePage,
  })),
);
const BackgroundTasksPage = lazy(() =>
  import("./components/BackgroundTasksPage.tsx").then((module) => ({
    default: module.BackgroundTasksPage,
  })),
);
const FileViewerPage = lazy(() =>
  import("./components/FileViewerPage.tsx").then((module) => ({
    default: module.FileViewerPage,
  })),
);
const SessionArtifactViewer = lazy(() =>
  import("./components/SessionArtifactViewer.tsx").then((module) => ({
    default: module.SessionArtifactViewer,
  })),
);
const PullRequestDetailPage = lazy(() =>
  import("./components/pullRequest/PullRequestDetailPage.tsx").then(
    (module) => ({ default: module.PullRequestDetailRoute }),
  ),
);
const WorktreeCleanupReportScreen = lazy(() =>
  import("./components/worktree/WorktreeCleanupReportPage.tsx").then(
    (module) => ({ default: module.WorktreeCleanupReportScreen }),
  ),
);
const WorktreeDetailPage = lazy(
  () => import("./components/worktree/WorktreeDetailPage.tsx"),
);
// The panel draws the same page, so it lands in the same lazy chunk: the
// pierre diff stack stays out of the main bundle either way.
const WorktreePanel = lazy(() =>
  import("./components/shell/WorktreePanel.tsx").then((module) => ({
    default: module.WorktreePanel,
  })),
);
let worktreeOverlaysPreload: Promise<
  typeof import("./components/worktree/WorktreeOverlays.tsx")
> | null = null;
function loadWorktreeOverlays() {
  worktreeOverlaysPreload ??=
    import("./components/worktree/WorktreeOverlays.tsx");
  return worktreeOverlaysPreload;
}
const WorktreeOverlays = lazy(() =>
  loadWorktreeOverlays().then((module) => ({
    default: module.WorktreeOverlays,
  })),
);
const Sidebar = lazy(() =>
  import("./components/Sidebar.tsx").then((module) => ({
    default: module.Sidebar,
  })),
);

if (typeof window !== "undefined") {
  const initialPath = window.location.pathname.replace(/\/$/, "") || "/";
  if (
    sessionIdFromPathname(initialPath) ||
    initialPath === "/" ||
    initialPath === SESSIONS_CREATE_PATH ||
    initialPath === SESSIONS_PATH
  ) {
    // Direct transcript and new-session routes need the renderer for their
    // first meaningful action. Fetch the split chunk during module evaluation:
    // cached previews paint immediately, and first send never crosses a lazy
    // whole-pane fallback.
    void loadMessageList();
  }
}

function objectLinkCoveredByReferences(
  uri: string,
  refs: readonly PaObjectLinkResolution[],
): boolean {
  const parsed = parsePaObjectLink(uri);
  if (!parsed) return false;
  const key = paObjectKey(parsed);
  return refs.some((ref) => ref.uri === uri || paObjectKey(ref) === key);
}

function appObjectLink(
  type: PaObjectType,
  id: string,
  title: string,
  existence: PaObjectLinkResolution["existence"] = "exists",
): PaObjectLinkResolution {
  return {
    uri: formatPaObjectLink({ objectType: type, id }),
    objectType: type,
    knownType: true,
    id,
    href: paObjectHref({ objectType: type, id }),
    title,
    typeLabel: paObjectTypeLabel(type),
    existence,
  };
}

/**
 * One key per addressed object, so "the route changed" means the app is showing
 * a DIFFERENT thing — not that the router re-parsed the same URL (a reconnect
 * canonicalization, a same-path tap).
 */
function routeIdentityOf(route: Route): string {
  return route.name === "session" ? `session:${route.id}` : route.name;
}

/** Stable fetcher: `useFetchState` re-runs on key change, not on identity. */
function loadWorkspaceChanges(
  worktreeId: string,
): Promise<WorktreeChangesResponse> {
  return fetchWorktreeChanges(worktreeId, { kind: "workingTree" });
}

function pendingSessionState(
  route: { id: string } | null,
  sessions: SessionListItem[],
  fallback: SessionState | null,
): SessionState | null {
  if (!route) return fallback;
  const item = sessions.find((session) => session.id === route.id);
  return {
    sessionId: route.id,
    ...(fallback?.sessionId === route.id
      ? { sessionFile: fallback.sessionFile }
      : {}),
    // `harness`/`agentType` come from the list item when known; default to the
    // always-available pi assistant for an unknown/not-yet-listed session.
    harness: item?.harness ?? "pi",
    agentType: item?.agentType ?? "assistant",
    ...(item?.forkOrigin !== undefined ? { forkOrigin: item?.forkOrigin } : {}),
    ...(fallback?.model !== undefined ? { model: fallback?.model } : {}),
    thinkingLevel: fallback?.thinkingLevel ?? "off",
  };
}

function useMobileKeyboardInset() {
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;

    const root = document.documentElement;
    const viewport = window.visualViewport;
    const mobileMedia = window.matchMedia("(max-width: 767px)");

    // `data-keyboard-open` is the same estimate as a flag, for chrome that
    // should step aside while the user types (the `keyboard-open:` variant).
    const reset = () => {
      root.style.removeProperty("--app-keyboard-inset-bottom");
      root.style.removeProperty("--app-composer-bottom-padding");
      root.removeAttribute("data-keyboard-open");
    };

    const isTextInputFocused = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return false;
      if (active.isContentEditable) return true;
      return active.matches(
        "input:not([type='button']):not([type='checkbox']):not([type='radio']):not([type='range']):not([type='submit']), textarea, select",
      );
    };

    const update = () => {
      if (!mobileMedia.matches) {
        reset();
        return;
      }

      const layoutHeight =
        window.innerHeight || document.documentElement.clientHeight;
      const visibleBottom = viewport.height + viewport.offsetTop;
      const keyboardOverlap = Math.max(0, layoutHeight - visibleBottom);
      const keyboardLikelyOpen = isTextInputFocused() && keyboardOverlap > 120;

      if (!keyboardLikelyOpen) {
        reset();
        return;
      }

      root.style.setProperty(
        "--app-keyboard-inset-bottom",
        `${Math.round(keyboardOverlap)}px`,
      );
      root.style.setProperty("--app-composer-bottom-padding", "0.25rem");
      root.setAttribute("data-keyboard-open", "");
      window.scrollTo(0, 0);
    };

    const requestUpdate = () => window.requestAnimationFrame(update);

    update();
    viewport.addEventListener("resize", requestUpdate);
    viewport.addEventListener("scroll", requestUpdate);
    window.addEventListener("resize", requestUpdate);
    window.addEventListener("orientationchange", requestUpdate);
    window.addEventListener("focusin", requestUpdate);
    window.addEventListener("focusout", requestUpdate);
    mobileMedia.addEventListener("change", requestUpdate);
    return () => {
      viewport.removeEventListener("resize", requestUpdate);
      viewport.removeEventListener("scroll", requestUpdate);
      window.removeEventListener("resize", requestUpdate);
      window.removeEventListener("orientationchange", requestUpdate);
      window.removeEventListener("focusin", requestUpdate);
      window.removeEventListener("focusout", requestUpdate);
      mobileMedia.removeEventListener("change", requestUpdate);
      reset();
    };
  }, []);
}

/**
 * The boot screen, before anything is hydrated: the full viewport framing the
 * app's own pane load, so the first thing drawn is the same spinner and the
 * same label geometry every pane uses afterwards. The label is the caller's —
 * "Connecting…" before the socket answers, "Loading session…" after.
 */
function LoadingShell({ label = "Loading session…" }: { label?: string }) {
  return (
    <div className="flex h-full min-h-dvh flex-col bg-background text-foreground">
      <PaneLoading label={label} />
    </div>
  );
}

/**
 * A lazy chunk arriving. It is a pane load like any other (R4 has no silhouette
 * to reserve here: which surface is opening is exactly what is not loaded yet),
 * so it looks like one instead of the bare centred word it used to be.
 */
function LazySurfaceFallback({ label = "Opening…" }: { label?: string }) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <PaneLoading label={label} />
    </div>
  );
}

/**
 * Main-pane surface for a worktree id that no longer resolves. There is no
 * `/worktrees` index any more — a worktree is browsed on its Project page — so
 * this is the one case left. It still owns a real page header so the mobile
 * back control has a home.
 */
function WorktreePlaceholder({
  detail,
  back,
}: {
  detail: string;
  back?: PageHeaderBack | undefined;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        back={back}
        icon={<GitBranch size={16} />}
        title="Worktrees"
      />
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-8 text-center text-sm text-muted-foreground">
        {detail}
      </div>
    </div>
  );
}

/**
 * The Pull Requests index in the main pane. The list itself is the browser
 * (sidebar panel on desktop, browser screen on a phone), so the index route
 * renders a real surface that says what this section is for rather than a
 * blank pane.
 */
function PullRequestIndexPlaceholder({
  back,
}: {
  back?: PageHeaderBack | undefined;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        back={back}
        icon={<GitPullRequest size={16} />}
        title="Pull Requests"
      />
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-8 text-center text-sm text-muted-foreground">
        Pick a pull request to see its checks, its review and what it is joined
        to on this machine.
      </div>
    </div>
  );
}

/**
 * The Worktree tab's own git-status watch, mounted with the tab's body. The
 * tab can show a checkout other than the session's (its picker, a file opened
 * from the inspector), and its page refreshes on that checkout's status pushes,
 * which nothing else is asking for.
 */
function WorktreePanelWatch({
  worktreeId,
  connected,
  actions,
}: {
  worktreeId: string | undefined;
  connected: boolean;
  actions: AssistantActions;
}) {
  const ids = useMemo(
    () => (worktreeId ? [worktreeId] : NO_WORKTREE_IDS),
    [worktreeId],
  );
  useWorktreeWatches({ ids, connected, actions });
  return null;
}

const DiffPoolKeepAlive = lazy(
  () => import("./components/diff/DiffPoolKeepAlive.tsx"),
);

/**
 * Start the diff highlighter once the app is idle, so the first diff or file
 * shows its text at once and the colours follow (`DiffPoolKeepAlive`).
 */
function IdleDiffPool() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // Absent only where there are no workers to start (jsdom).
    if (typeof window.Worker !== "function") return;
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(() => setReady(true), {
        timeout: 5_000,
      });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(() => setReady(true), 2_000);
    return () => window.clearTimeout(handle);
  }, []);
  return ready ? (
    <Suspense fallback={null}>
      <DiffPoolKeepAlive />
    </Suspense>
  ) : null;
}

export default function App() {
  const preferences = usePrefs();
  return (
    <LayoutProvider mode={preferences.prefs.layoutMode}>
      <CommentActuationProvider>
        <AppContent {...preferences} />
      </CommentActuationProvider>
      <IdleDiffPool />
    </LayoutProvider>
  );
}

function AppContent({ prefs, update }: ReturnType<typeof usePrefs>) {
  usePerfRenderCount("App");
  const mobileLayout = useMobileLayout();
  useMobileKeyboardInset();
  // The app's own confirm/prompt surface. Native dialogs are banned: the Tauri
  // shell's webview never shows them, so the action they guard silently does
  // nothing (`components/common/dialogs.tsx`). Both members are stable, so the
  // handlers below stay referentially stable for memoized rows.
  const dialogs = useDialogs();
  // Register the always-present General group last (lowest priority) so it sorts
  // to the bottom of the help overlay beneath context-specific groups.
  useShortcuts(GENERAL_SHORTCUTS, -1);
  const commentActuation = useCommentActuation();
  const documentNavigation = useDocumentNavigationRegistration();

  const { state, actions, socket } = useAssistant();
  const credentialProfileFetch = useCredentialProfileProjection({
    connected: state.connected,
    ...(state.credentialProfileProjection != null
      ? { initialData: state.credentialProfileProjection }
      : {}),
    onProjection: actions.setCredentialProfileProjection,
  });
  const credentialProfileProjection = dataOf(credentialProfileFetch.state);
  const credentialProfiles =
    credentialProfileProjection?.profiles ?? NO_CREDENTIAL_PROFILES;
  // Account names by id, for surfaces that name an account a run or role uses.
  const accountNames = useMemo(
    () =>
      Object.fromEntries(
        credentialProfiles.map((profile) => [profile.id, profile.name]),
      ),
    [credentialProfiles],
  );
  const activeCredentialProfiles = useMemo(
    () => credentialProfiles.filter((profile) => profile.enabled),
    [credentialProfiles],
  );
  const credentialProfileModels =
    credentialProfileProjection?.modelsByProfile ??
    NO_CREDENTIAL_PROFILE_MODELS;
  // First run (`docs/onboarding.md`) is the server's call, made once per
  // install: only a live `pending` shows it. Unknown (before `ready`, or a
  // cached boot) never does, and the account projection only fills the card.
  const firstRun = state.onboarding === "pending";
  // Guided setup follows it: the Personal Assistant's chat, focused, until
  // the user (or the assistant on their word) finishes it.
  const guidedSetup = state.onboarding === "setup";
  // Settings configures agents as account/model combinations, so its pickers
  // list every enabled account's models rather than the default account's.
  const settingsAccountModels = useMemo(
    () => accountModelOptions(credentialProfiles, credentialProfileModels),
    [credentialProfiles, credentialProfileModels],
  );
  // A new-session Schedule's runtime editor: the account/model list as its
  // read stands. The data is `settingsAccountModels` itself, once answered;
  // the retry is `credentialProfileFetch.reload`, passed beside it.
  const scheduleModelsState = useMemo<
    LoadState<readonly AccountModelOption[]>
  >(() => {
    const answered = credentialProfileProjection !== undefined;
    const error = errorOf(credentialProfileFetch.state);
    if (error !== undefined)
      return failed(error, answered ? settingsAccountModels : undefined);
    if (!answered) return loading();
    return credentialProfileFetch.state.status === "refreshing"
      ? refreshing(settingsAccountModels)
      : ready(settingsAccountModels);
  }, [
    credentialProfileFetch.state,
    credentialProfileProjection,
    settingsAccountModels,
  ]);

  // The new session's account: null is Automatic (the server's account router
  // picks one at the first send), a string an explicit pick. Both it and
  // "requires enterprise" belong to the ONE session being staged, so every fresh
  // entry point resets them (`resetStagedAccount`) and neither is remembered.
  const [credentialProfileId, setCredentialProfileId] = useState<string | null>(
    null,
  );
  const [requiresEnterprise, setRequiresEnterprise] = useState(false);
  // A new-session profile picker change also picks that family’s first model.
  // Carry its explicit account through the same event instead of consulting a
  // stale render closure in the model handler.
  const explicitProfileForNextModel = useRef<string | null>(null);
  const resetStagedAccount = useCallback(() => {
    explicitProfileForNextModel.current = null;
    setCredentialProfileId(null);
    setRequiresEnterprise(false);
  }, []);
  // An explicit pick that stops being usable while staged (disabled, deleted,
  // or not an enterprise account under the requirement) is NOT converted to
  // Automatic behind the user's back: it stays selected and the first send is
  // refused with a reason (`credentialProfileProjectionBlockReason`) until the
  // user chooses again. Only a fresh entry point resets it.
  // Models the new session can run: the explicit account's own, or for
  // Automatic every model an eligible account offers (`automaticModels`).
  const newSessionAccountModels = useMemo(
    () =>
      credentialProfileId === null
        ? credentialProfileProjection
          ? automaticModels(credentialProfiles, credentialProfileModels, {
              requiresEnterprise,
            })
          : undefined
        : credentialProfileModels[credentialProfileId],
    [
      credentialProfileId,
      credentialProfileProjection,
      credentialProfiles,
      credentialProfileModels,
      requiresEnterprise,
    ],
  );
  // A definition's suggested account never turns Automatic into an implicit pin.
  const setAgentAccount = useCallback(
    (id: string) => {
      const suggested = credentialProfiles.find((profile) => profile.id === id);
      setCredentialProfileId((current) => {
        const selected = credentialProfiles.find(
          (profile) => profile.id === current,
        );
        // Only a definition changing providers clears a compatible draft pin.
        // Missing, disabled, or demoted pins remain visible and are refused.
        return selected && suggested && selected.provider !== suggested.provider
          ? null
          : current;
      });
    },
    [credentialProfiles],
  );
  const memory = useMemory(socket);
  const [sidebarOpen, setSidebarOpen] = useSessionStorageState(
    "assistant.shell.sidebar-open.v1",
    !mobileLayout,
    decodeBoolean,
  );
  /**
   * Bumping this token tells the rendered Sidebar to move keyboard focus into
   * the session list. Used when the user opens the Sessions surface via the
   * header Sessions button (toggle→open or direct navigation to /sessions).
   */
  const [sidebarFocusToken, setSidebarFocusToken] = useState(0);
  // The right panel (inspector) mirrors the left sidebar: pure user state,
  // never disabled by the route, at most empty (ui-shell.md).
  const [inspectorOpen, setInspectorOpen] = useSessionStorageState(
    "assistant.shell.right-panel-open.v1",
    !mobileLayout,
    decodeBoolean,
  );
  // The desktop tab host owns which panel is actually visible; mobile has no
  // tab host, so `inspectorOpen` is the complete gate there.
  const [activeRightPanel, setActiveRightPanel] = useState<PanelId | null>(
    null,
  );
  const reportActiveRightPanel = useCallback((panel: PanelId | null) => {
    setActiveRightPanel(panel);
  }, []);
  const inspectorTabVisible = activeRightPanel === "inspector";
  const [composerFocusToken, setComposerFocusToken] = useState(0);
  // Mobile: the composer has no collapsed bar there, so it either occupies the
  // bottom edge or the object dock's action row does (ui-shell.md, Small Screens).
  // `composerVisible` is what the composer reports; `openComposerRef` is how the
  // dock's compose control focuses it INSIDE its own tap, which is the only way
  // iOS raises the keyboard without a second one.
  const [composerVisible, setComposerVisible] = useState(false);
  // The session a right-panel chat has on screen, for the failure claim below.
  const [panelChatOnScreen, setPanelChatOnScreen] = useState<string | null>(
    null,
  );
  // The composer's background ledge, expanded: the one state that subscribes
  // this browser to the registry topic from the session screen itself.
  const [backgroundLedgeOpen, setBackgroundLedgeOpen] = useState(false);
  const toggleBackgroundLedge = useCallback(
    () => setBackgroundLedgeOpen((value) => !value),
    [],
  );
  // The draft as the dock's field shows it while the composer is closed. Only the
  // composer knows it, and it only reports it while hidden (see `Composer`).
  const [composerDraft, setComposerDraft] = useState("");
  const openComposerRef = useRef<(() => void) | null>(null);
  const attachComposerRef = useRef<(() => void) | null>(null);
  const submitComposerRef = useRef<(() => void) | null>(null);
  // Dictation on mobile lives in the dock's action row (it renders the trace, so it
  // owns the recorder). App only carries what has to cross between the two: the
  // hand-over from the expanded composer's mic, whether the row is currently the
  // audio's, and the finished transcript on its way to the composer's caret.
  const [dictationRequest, setDictationRequest] = useState<{
    at: number;
  } | null>(null);
  const [dictationActive, setDictationActive] = useState(false);
  const [dictationTranscript, setDictationTranscript] = useState<{
    spoken: string;
    token: number;
  } | null>(null);
  /** The `#m-` address already acted on, so staying at it does not re-ask. */
  const revealedHashRef = useRef<string | null>(null);
  /** Changes whenever the URL's fragment moves, which no route change reports. */
  const locationHash = useLocationHash();
  const [sessionIdCopied, setSessionIdCopied] = useState(false);
  // The boot route's cached transcript, read synchronously so a reload or deep
  // link paints in the first frame. It is never re-read for a later route:
  // `previewForSessionRoute` below drops it the moment the app navigates, so an
  // in-app switch shows `PendingSessionPanel` instead of a stale transcript.
  const [bootPreview] = useState<SessionPreview | null>(() =>
    loadBootSessionPreview(location.pathname),
  );
  const [previewInteracted, setPreviewInteracted] = useState(false);
  const transcriptPin = useTranscriptPin();
  const pinTranscriptToBottom = transcriptPin.pinToBottom;
  // A single staged non-pi harness session: created optimistically on the client
  // and only realized server-side by its first prompt's harnessSend.
  const [pendingStart, setPendingStart] = useState<StagedSessionRecord | null>(
    null,
  );
  // Only this exact, untouched record is a project default. A runtime restage
  // replaces it; a manual worktree pick explicitly spends it below.
  const projectDefaultRef = useRef<{
    record: StagedSessionRecord;
    worktreeId: string;
  } | null>(null);
  /**
   * A first send is armed and the server has not answered yet.
   *
   * Explicit rather than inferred from "the transcript has a user prompt": the
   * worktree review handoff (`attachWorktreeComments`) creates
   * its session server-side and echoes nothing locally, so without this the
   * quick-start hero and the send-blocked hint stayed on screen for the whole
   * round trip — the reported "select a workspace" flicker.
   */
  const [sendInFlight, setSendInFlight] = useState(false);
  /** A Backlog Task queued to be attached (hidden) to the next fresh session's first prompt. */
  const [pendingTaskAttach, setPendingTaskAttach] = useState<{
    taskId: string;
    title: string;
  } | null>(null);
  /** Primary Project context staged for a standalone new Session's first prompt. */
  const [pendingProjectContext, setPendingProjectContext] = useState<
    string | null
  >(null);
  /** A document staged as context on the next fresh session (its viewer route). */
  const [pendingFileContext, setPendingFileContext] = useState<{
    href: string;
    title: string;
  } | null>(null);
  /** Pending "follow this comment" request from the worktree panel's roster to the detail page. */
  const [worktreeCommentToOpen, setWorktreeCommentToOpen] = useState<{
    worktreeId: string;
    commentId: string;
    nonce: number;
  } | null>(null);
  /** Worktree staged as the next new session's execution context (first send commits it). */
  const [pendingWorktreeContext, setPendingWorktreeContext] = useState<
    string | null
  >(null);
  /**
   * "+ New worktree" staged instead of an existing one: the checkout does not
   * exist yet, so this is a FLAG beside `pendingWorktreeContext` rather than a
   * sentinel inside it — a fake id would have to be excluded again in every
   * place that resolves a worktree (project derivation, labels, review
   * bundles, the wire). It is provisioned by the first send, in the project
   * staged at that moment.
   */
  const [pendingNewWorktree, setPendingNewWorktree] = useState(false);
  /** The Task whose Run-workflow start sheet is open, if any. */
  const [workflowStartTaskId, setWorkflowStartTaskId] = useState<string | null>(
    null,
  );
  /**
   * EVERY start request whose sheet was closed with "Run in background": those
   * sheets can no longer deliver their outcomes, so App does, as toasts. A SET,
   * not a slot — provisioning takes minutes and a Task may run several
   * workflows, so a second backgrounded start must not overwrite the first
   * request's pending outcome. Each id leaves the set on its own terminal
   * phase (`lib/workflowStart.ts`), which also clears its consumed entry.
   */
  const [backgroundWorkflowStarts, setBackgroundWorkflowStarts] = useState<
    string[]
  >([]);
  useEffect(() => {
    if (backgroundWorkflowStarts.length === 0) return;
    const { settled, toasts } = settleBackgroundWorkflowStarts(
      backgroundWorkflowStarts,
      state.workflowRunStarts,
    );
    if (settled.length === 0) return;
    for (const toast of toasts)
      showToast(toast.message, {
        tone: toast.tone,
        ...(toast.tone === "error" ? { durationMs: TOAST_DWELL_MS } : {}),
      });
    for (const requestId of settled) actions.clearWorkflowRunStart(requestId);
    setBackgroundWorkflowStarts((current) =>
      current.filter((requestId) => !settled.includes(requestId)),
    );
  }, [state.workflowRunStarts, backgroundWorkflowStarts, actions]);
  /**
   * The dispatched first send of a staged session, held until the URL lands on
   * the session it creates. It is the surface's bootstrap latch (set at the
   * send, cleared by the route change that adopts the created session), the
   * baseline the staged transcript compares the viewed session against, and the
   * retry: a first send can fail with NO session to send into — provisioning
   * that never produced a checkout, a model the account cannot run — and the
   * prompt is not a composer draft anybody could get back.
   *
   * ONE record for every kind of first send, written by `armStagedSend` and by
   * nothing else. A second way to arm meant a send that recorded no baseline
   * (the review handoffs, which echo no prompt of their own), and the staged
   * surface then adopted the previously viewed session's rows AND identity —
   * the one thing `stagedTranscript` promises never to do.
   */
  const [stagedSend, setStagedSend] = useState<StagedFirstSend | null>(null);
  /**
   * What every fresh-draft starter does first (`startNewChat`, the
   * `startSessionFor*`/`In*` and review-draft starters; `appAudit.test.ts`
   * holds them to it): a first send held for retry belongs to the draft being
   * left, and re-issuing it would carry that draft's Task, worktree and
   * project into the new one.
   */
  /**
   * The compaction window picked on the new-session page: the DRAFT's, held
   * through a failed first send so a retry sends what the inspector shows,
   * and spent with the draft (a fresh draft, leaving the page). It holds for
   * the model it was picked on: another model starts from its own default.
   */
  const [newSessionWindowPick, setNewSessionWindowPick] = useState<
    { key: string; tokens: number | null } | undefined
  >();
  const beginFreshDraft = useCallback(() => {
    projectDefaultRef.current = null;
    setStagedSend(null);
    setNewSessionWindowPick(undefined);
  }, []);
  /** Structured review threads staged for the new-session composer; the first send performs the handoff. */
  const [pendingWorktreeReview, setPendingWorktreeReview] =
    useState<PendingWorktreeReview | null>(null);
  /**
   * The `/review` handoff's prefilled composer draft. Deliberately NOT another
   * pending-state type: the source session id lives only in this prose, and
   * the Task/worktree/project ride the ordinary staged-context states, so the
   * first send needs no structured handoff and no new wire message.
   */
  const [sessionReviewDraft, setSessionReviewDraft] = useState<{
    sessionId: string;
    text: string;
    token: number;
  } | null>(null);
  /** The last review draft token handed out; tokens only ever increase. */
  const reviewDraftTokenRef = useRef(0);
  /**
   * The project a pull request's review draft is locked to while its checkout
   * prepares or has failed (`usePullRequestReviewPreparation`'s `lock`). The
   * staging callbacks below are declared before that hook, so they read it
   * here, at the moment of the pick.
   */
  const reviewLockRef = useRef<{ projectId: string } | null>(null);
  const pendingPreviewSaveRef = useRef<SessionPreview | null>(null);
  const previewSaveTimerRef = useRef<number | null>(null);
  const requestedObjectLinkUris = useRef(new Set<string>());

  const flushSessionPreviewSave = useCallback(() => {
    if (previewSaveTimerRef.current !== null) {
      window.clearTimeout(previewSaveTimerRef.current);
      previewSaveTimerRef.current = null;
    }
    const preview = pendingPreviewSaveRef.current;
    if (!preview) return;
    pendingPreviewSaveRef.current = null;
    saveSessionPreview(preview);
  }, []);

  const scheduleSessionPreviewSave = useCallback((preview: SessionPreview) => {
    pendingPreviewSaveRef.current = preview;
    if (previewSaveTimerRef.current !== null)
      window.clearTimeout(previewSaveTimerRef.current);
    previewSaveTimerRef.current = window.setTimeout(() => {
      previewSaveTimerRef.current = null;
      const next = pendingPreviewSaveRef.current;
      if (!next) return;
      pendingPreviewSaveRef.current = null;
      saveSessionPreview(next);
    }, 800);
  }, []);

  // The inspector is still a user-opened overlay on mobile, and a full-screen one
  // — never inherit a desktop "open" into the phone layout.
  useEffect(() => {
    if (mobileLayout) setInspectorOpen(false);
  }, [mobileLayout, setInspectorOpen]);

  const currentId = state.session?.sessionId;
  const hasMessages = state.messages.length > 0;
  const availableAgentTypes = useMemo(
    () => state.agents.map((a) => a.agentType),
    [state.agents],
  );
  // The coding persona to default worktree/coding chats to. Workshop is dev-only
  // (filtered out of the advertised agents in production), so prefer it when
  // available and fall back to the generic Developer persona otherwise. Never
  // default to a persona the picker won't offer, or the label sticks on an agent
  // the user can no longer reselect.
  const defaultCodingAgentType = useMemo<AgentType>(
    () =>
      availableAgentTypes.includes("workshop")
        ? "workshop"
        : availableAgentTypes.includes("developer")
          ? "developer"
          : (availableAgentTypes[0] ?? "assistant"),
    [availableAgentTypes],
  );
  // The same snapshot `currentId` comes from, so it describes that session.
  const viewedIdentity = viewedSessionIdentity(state.session);
  const { route, navigate, notifyStagedFirstSend, reopenPermanentAssistant } =
    useSessionRouting({
      connected: state.connected,
      hydrated: state.hydrated,
      sessions: state.sessions,
      currentId,
      hasMessages,
      sessionListFresh: state.sessionListFresh,
      viewedIdentity,
      loadSession: actions.loadSession,
      openPermanentAssistant: actions.openPermanentAssistant,
    });
  useEffect(() => {
    if (!state.hydrated || (route.name !== "new" && route.name !== "sessions"))
      return;
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleWindow.requestIdleCallback) {
      const handle = idleWindow.requestIdleCallback(
        () => void loadMessageList(),
      );
      return () => idleWindow.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(() => void loadMessageList(), 0);
    return () => window.clearTimeout(timer);
  }, [route.name, state.hydrated]);
  /**
   * Something outside the page asked for a place inside it: a clicked
   * notification, or a `pa://` link opened anywhere on the machine. The shell
   * raises both as one event (`lib/nativeShell.ts`); resolving the target to a
   * route is `lib/openTarget.ts`, which DROPS anything it does not recognise —
   * any program on the machine can hand us a `pa://` URL.
   *
   * The subscription owns its pending drain: the shell parks every target, and
   * the page takes it only after its listener has finished registering.
   */
  useEffect(() => {
    const open = (target: string) => {
      const path = pathFromOpenTarget(target);
      if (path) navigate(path);
    };
    // A browser push tapped while this window is open arrives from the push
    // service worker instead (`lib/webPush.ts`), through the same gate.
    const stopNative = onNativeOpenUrl(open);
    const stopPush = onPushOpenTarget(open);
    return () => {
      stopNative();
      stopPush();
    };
  }, [navigate]);
  /**
   * A native shell window is created hidden, so this is what reveals it — and
   * the condition is `hydrated` rather than "mounted" on purpose: hydrated is the
   * first render that draws the app instead of `LoadingShell`, which is the whole
   * point of opening the window already looking like the app. A warm start
   * hydrates from cache, so that is usually the first render there is.
   *
   * The theme rides along because the shell paints the next window's frame before
   * any page exists to ask; re-reporting it on a change keeps that value fresh,
   * and the shell only ever reveals a window on the first report.
   */
  useEffect(() => {
    if (!state.hydrated) return;
    void notifyWindowReady(prefs.theme);
  }, [state.hydrated, prefs.theme]);
  useApnsRegistration();
  const userTimeZone = state.settings.profile.effectiveTimeZone;

  // Sidebar section selection is shell UI state, decoupled from the route
  // (ui-shell.md navigation rules). The entry route only seeds it when nothing
  // is persisted.
  const [sidebarSection, setSidebarSection] = useSidebarSection(() =>
    canonicalSidebarSection(route),
  );

  // Small screens collapse to SCREENS, not overlays (ui-shell.md, Small Screens):
  // a section index route is the browser screen, every other route is an object
  // screen. Only the browser's visibility is route-driven — the selected section
  // stays UI state, so navigation rule 2 still holds.
  const browserScreenRoute = isSectionIndexRoute(route);
  const browserScreen = mobileLayout && browserScreenRoute;
  const assistantViewed =
    route.name === "permanentAssistant" ||
    (!mobileLayout &&
      inspectorOpen &&
      activeRightPanel === "personal-assistant");
  const assistantUnread = state.permanentAssistantUnread && !assistantViewed;
  const permanentAssistantSessionId =
    state.session?.agentType === "personal-assistant"
      ? state.session.sessionId
      : undefined;
  const routedAssistantVisible =
    route.name === "permanentAssistant" ||
    (route.name === "session" && route.id === permanentAssistantSessionId);
  useEffect(() => {
    if (!routedAssistantVisible && permanentAssistantSessionId)
      actions.releaseSessionView(permanentAssistantSessionId);
  }, [routedAssistantVisible, permanentAssistantSessionId, actions]);
  const sidebarPanelOpen = mobileLayout ? browserScreen : sidebarOpen;

  // Which domain lists this browser is SHOWING (`lib/broadcastTopics.ts`): the
  // main pane's route always counts, the SELECTED section only while its browser
  // is actually on screen. The rule lives there because getting the second half
  // wrong is invisible — everything still renders, the quiet surfaces just keep
  // paying for broadcasts they never show.
  const backgroundStopPending = useBackgroundStopPending(state);
  // The session inspector is on screen for the routed session — the gate for
  // what its spawn-tree group reads (the worktree topic, the git watches).
  const routedSessionInspectorShown =
    inspectorOpen &&
    (mobileLayout
      ? !composerVisible && !commentActuation?.composerOpen
      : inspectorTabVisible) &&
    route.name === "session" &&
    state.session?.sessionId === route.id;
  const routedTaskInspectorShown =
    inspectorOpen &&
    (mobileLayout
      ? !composerVisible && !commentActuation?.composerOpen
      : inspectorTabVisible) &&
    ((route.name === "tasks" && Boolean(route.id)) ||
      (route.name === "initiatives" &&
        Boolean(route.id) &&
        selectedTaskFromHash(locationHash) !== null));
  // A new-session Schedule's detail reads definitions, Projects and Tasks;
  // the Schedules page names a new-session target's Project.
  const newSessionScheduleOpen =
    route.name === "schedules" &&
    route.id !== undefined &&
    state.schedules.find((item) => item.id === route.id)?.target.kind ===
      "newSession";
  const newSessionSchedulesListed =
    route.name === "schedules" &&
    state.schedules.some((item) => item.target.kind === "newSession");
  // How many chats on screen (the main one and the side panel's) DRAW a
  // new-session Schedule change card, pending or resolved. Each reports from
  // its own render (`SessionChat`), so a hidden panel or a session not shown
  // holds nothing, and the main connection holds the Projects and agent
  // library every such card reads (a panel's connection holds neither).
  const [scheduleCardChats, setScheduleCardChats] = useState(0);
  const reportScheduleChangeCard = useCallback(
    (shown: boolean) =>
      setScheduleCardChats((count) => count + (shown ? 1 : -1)),
    [],
  );
  const scheduleChangeCardVisible = scheduleCardChats > 0;
  // The desktop header meters every enabled subscription account; with none
  // to meter (or the preference off) it holds nothing.
  const headerUsageAccounts = useMemo(
    (): HeaderUsageAccount[] =>
      activeCredentialProfiles.flatMap((profile) =>
        isSubscriptionAccountKind(profile.provider)
          ? [{ id: profile.id, name: profile.name, provider: profile.provider }]
          : [],
      ),
    [activeCredentialProfiles],
  );
  const headerUsageVisible =
    !mobileLayout && prefs.headerUsage && headerUsageAccounts.length > 0;
  // The host metrics hold a topic that keeps the server sampling, so they let
  // go while the tab is hidden (`docs/host-metrics.md`).
  const pageVisible = usePageVisible();
  const headerHostMetricsVisible =
    !mobileLayout && prefs.headerHostMetrics && pageVisible;
  const headerUsage = useMemo(
    () =>
      headerUsageVisible
        ? {
            accounts: headerUsageAccounts,
            indicators: state.usageIndicators,
          }
        : undefined,
    [headerUsageVisible, headerUsageAccounts, state.usageIndicators],
  );
  const activeTopics = useMemo(
    () =>
      topicsForSurface({
        sidebarVisible: sidebarPanelOpen,
        sidebarSection,
        routeName: route.name,
        sessionsQuickStartVisible: route.name === "sessions" && !mobileLayout,
        // The workflow start sheet meters accounts and offers Project branches.
        workflowStartOpen: workflowStartTaskId !== null,
        headerUsageVisible,
        headerHostMetricsVisible,
        projectSelected: route.name === "projects" && Boolean(route.id),
        initiativeTaskSelected:
          route.name === "initiatives" &&
          Boolean(route.id) &&
          selectedTaskFromHash(locationHash) !== null,
        // Only a surface that renders a domain list reads it. The session
        // inspector needs the current skills scan for its loaded/unloaded rows.
        settingsSection: route.name === "settings" ? route.section : undefined,
        newSessionScheduleOpen,
        newSessionSchedulesListed,
        scheduleChangeCardVisible,
        sessionInspectorVisible:
          inspectorOpen &&
          (mobileLayout
            ? !composerVisible && !commentActuation?.composerOpen
            : inspectorTabVisible) &&
          route.name === "session" &&
          state.session?.sessionId === route.id &&
          state.session.activeSkills !== undefined,
        // The composer's `/<skill>` rows read descriptions and argument hints
        // from the current library scan.
        composerSkillsVisible:
          route.name === "session" &&
          state.session?.sessionId === route.id &&
          (state.session.activeSkills?.length ?? 0) > 0,
        // The inspector lists the worktrees the session's spawn tree owns,
        // with their pull requests. It holds the topic whenever it shows a
        // session: gating on the held list would gate on the very collection
        // the subscription keeps fresh, and a session's FIRST worktree, made
        // after an empty read, would never arrive.
        sessionTreeWorktreesVisible: routedSessionInspectorShown,
        taskWorktreesVisible: routedTaskInspectorShown,
        // The ledge only exists on a session screen whose session owns work,
        // so an open flag left over from another session subscribes nothing.
        backgroundLedgeOpen:
          backgroundLedgeOpen &&
          route.name === "session" &&
          state.sessions.some(
            (item) => item.id === route.id && item.backgroundActivity,
          ),
        // Read the predicate, never the data: gating this on held rows or on
        // `backgroundActivity` would make a cold load of a session whose work
        // has FINISHED show no history at all (`lib/broadcastTopics.ts`).
        // `sessionExists` is the separate question of whether the id in the
        // address bar names a session at all — `/sessions/anything` parses, and
        // an arbitrary bad URL must not be handed the global snapshot.
        backgroundInspectorVisible: backgroundInspectorSubscribes({
          routeName: route.name,
          ...(route.name === "session" ? { sessionId: route.id } : {}),
          // The authoritative session LIST only. The loaded-session snapshot is
          // not a membership answer: the server answers a view of an unknown id
          // with a placeholder carrying that id, so reading it here would let
          // /sessions/<anything> subscribe again.
          sessionExists:
            route.name === "session" &&
            state.sessions.some((item) => item.id === route.id),
          inspectorVisible:
            inspectorOpen &&
            (mobileLayout
              ? !composerVisible && !commentActuation?.composerOpen
              : inspectorTabVisible),
        }),
      }),
    [
      sidebarPanelOpen,
      sidebarSection,
      route,
      locationHash,
      workflowStartTaskId,
      inspectorOpen,
      mobileLayout,
      inspectorTabVisible,
      composerVisible,
      commentActuation?.composerOpen,
      state.session,
      state.sessions,
      routedSessionInspectorShown,
      routedTaskInspectorShown,
      backgroundLedgeOpen,
      newSessionScheduleOpen,
      newSessionSchedulesListed,
      scheduleChangeCardVisible,
      headerUsageVisible,
      headerHostMetricsVisible,
    ],
  );
  useEffect(() => {
    actions.setTopics(activeTopics);
  }, [actions, activeTopics]);

  // PR/CI for every worktree, polled ONCE for the whole app. It is not reducer
  // state — it comes from a provider through `GET /api/worktrees/hosting`, not
  // from the socket — but it is app state all the same, because two surfaces
  // read it now: the Worktrees inbox's cards and a Backlog row's delivery chip.
  // `hostingSurfaces` decides when it is worth asking for: the sidebar's Backlog
  // states it on every row's second line now, so it counts whenever that browser
  // is the one on screen — and a window parked on a conversation still asks for
  // nothing.
  // A project's PAGE has a Tasks section; the projects index has none.
  const projectPageOpen = route.name === "projects" && Boolean(route.id);
  useEffect(() => {
    if (!projectPageOpen) return;
    const timer = window.setTimeout(() => void loadWorktreeOverlays(), 0);
    return () => window.clearTimeout(timer);
  }, [projectPageOpen]);
  const projectPageWorktreeIds = useMemo(
    () =>
      projectPageOpen && route.name === "projects" && route.id
        ? (state.worktrees ?? [])
            .filter((worktree) => worktree.projectId === route.id)
            .map((worktree) => worktree.id)
            .sort()
        : NO_WORKTREE_IDS,
    [projectPageOpen, route, state.worktrees],
  );
  useWorktreeWatches({
    ids: projectPageWorktreeIds,
    connected: state.connected,
    actions,
  });
  // The inspector's spawn-tree rows state each checkout's dirt and drift, so
  // the app watches exactly the ones it shows, while it shows them.
  const sessionTreeWorktreeIds = useMemo(
    () =>
      routedSessionInspectorShown && route.name === "session"
        ? sessionTreeWorktreeRecords(route.id, state.worktrees)
            .map((worktree) => worktree.id)
            .sort()
        : NO_WORKTREE_IDS,
    [routedSessionInspectorShown, route, state.worktrees],
  );
  useWorktreeWatches({
    ids: sessionTreeWorktreeIds,
    connected: state.connected,
    actions,
  });
  const hostingActive = useMemo(
    () =>
      hostingSurfaces({
        sidebarVisible: sidebarPanelOpen,
        sidebarSection,
        routeName: route.name,
        projectOpen: projectPageOpen,
        // Browser rows keep metadata at either spacing density; pickers do not.
        sidebarTaskRowsHaveMeta: taskRowsHaveMeta("browser"),
      }),
    [sidebarPanelOpen, sidebarSection, route.name, projectPageOpen],
  );
  const worktreeHosting = useWorktreeHosting({
    worktrees: state.worktrees,
    statuses: state.worktreeStatuses,
    active:
      hostingActive.hosting ||
      routedTaskInspectorShown ||
      sessionTreeWorktreeIds.length > 0,
  });

  // The Pull Requests view's own projection, polled ONCE for the whole app: the
  // section's browser and the detail page read the same answer, so the list and
  // the page can never disagree about the same pull request. It is a different
  // read from the per-worktree hosting map above — that one is keyed by
  // checkout, this one by pull request — and it runs only while a Pull Requests
  // surface is actually on screen.
  const pullRequestTarget = useMemo<PullRequestTarget | null>(
    () =>
      route.name === "pullRequests" &&
      route.projectId !== undefined &&
      route.provider !== undefined &&
      route.repositoryKey !== undefined &&
      route.number !== undefined
        ? {
            projectId: route.projectId,
            provider: route.provider,
            repositoryKey: route.repositoryKey,
            number: route.number,
          }
        : null,
    [route],
  );
  const cleanupReportId =
    route.name === "pullRequests" ? route.cleanupId : undefined;
  const cleanupRegistryEntry = cleanupReportId
    ? state.worktrees?.find(
        (row) => row.id === cleanupReportId && row.status === "active",
      )
    : undefined;
  const pullRequestsActive =
    route.name === "pullRequests" ||
    (sidebarPanelOpen && sidebarSection === "pull-requests");
  const pullRequestInventory = usePullRequestInventory(pullRequestsActive);
  const cleanupInventoryLinks = useMemo(
    () =>
      cleanupReportId
        ? dataOf(pullRequestInventory.state)?.filter(
            (item) =>
              item.worktreeId === cleanupReportId && item.state !== "open",
          )
        : undefined,
    [cleanupReportId, pullRequestInventory.state],
  );
  // A worktree created or removed changes what the inventory joins (a merged
  // pull request leaves Needs cleanup with its checkout), and the server
  // already pruned its snapshot — so ask again now, not at the next poll.
  const activeWorktreeKey = useMemo(
    () =>
      (state.worktrees ?? [])
        .filter((row) => row.status === "active")
        .map((row) => row.id)
        .sort()
        .join(","),
    [state.worktrees],
  );
  // The cleanup queue, polled exactly while the inventory is.
  const worktreeCleanupQueue = useWorktreeCleanup(pullRequestsActive);
  const reloadInventoryOnWorktreeChange = pullRequestInventory.reload;
  const reloadCleanupOnWorktreeChange = worktreeCleanupQueue.reload;
  const seenWorktreeKey = useRef(activeWorktreeKey);
  useEffect(() => {
    if (seenWorktreeKey.current === activeWorktreeKey) return;
    seenWorktreeKey.current = activeWorktreeKey;
    if (!pullRequestsActive) return;
    // A removal from a cleanup report lands here too: its row leaves now.
    reloadInventoryOnWorktreeChange();
    reloadCleanupOnWorktreeChange();
  }, [
    activeWorktreeKey,
    pullRequestsActive,
    reloadInventoryOnWorktreeChange,
    reloadCleanupOnWorktreeChange,
  ]);
  const pullRequestDetail = useMemo(
    () => pullRequestDetailState(pullRequestInventory.state, pullRequestTarget),
    [pullRequestInventory.state, pullRequestTarget],
  );
  // The detail page states the joined checkout's dirt and drift, so the app
  // holds ONE live watch for it while that page is open — through the same
  // refcounting registry as every other watch (`hooks/useWorktreeWatches.ts`).
  const pullRequestWorktreeId = dataOf(pullRequestDetail)?.worktreeId ?? null;
  const pullRequestJoins = useMemo(
    () => pullRequestJoinSources(state),
    [state],
  );
  const pullRequestWorktreeIds = useMemo(
    () => (pullRequestWorktreeId ? [pullRequestWorktreeId] : NO_WORKTREE_IDS),
    [pullRequestWorktreeId],
  );
  useWorktreeWatches({
    ids: pullRequestWorktreeIds,
    connected: state.connected,
    actions,
  });
  // Uncommitted changes, for those same rows. Their reach into worktree state
  // is ONE list — the worktrees the loaded Tasks have work in — and everything
  // below hangs off it: what the app watches git status for, and what may move
  // the memoized Backlog's props. Held here rather than in `Sidebar` because
  // TWO surfaces show those rows and the sidebar knows nothing about the other
  // one: a project page open with the sidebar closed (every phone) would
  // otherwise render markers nobody was keeping current.
  const backlogWorktreeIds = useMemo(() => {
    if (!hostingActive.taskRows) return NO_WORKTREE_IDS;
    const sessionById = new Map(
      state.sessions.map((session) => [session.id, session]),
    );
    return taskWorktreeIds(
      state.taskList?.items ?? [],
      sessionById,
      new Set((state.worktrees ?? []).map((worktree) => worktree.id)),
    );
  }, [hostingActive.taskRows, state.sessions, state.taskList, state.worktrees]);
  // Watching is not free — the server answers each id with a coalesced git scan
  // and then keeps a watcher on it — so this is the set of ids the rows can
  // actually mark, and nothing while no such row is on screen.
  useWorktreeWatches({
    ids: backlogWorktreeIds,
    connected: state.connected,
    actions,
  });
  // The slice itself IS reducer state, but the record it comes from is
  // rewritten by every watcher push, so what the memoized Backlog takes is the
  // derived set of dirty ids within that scope — one identity per dirty SET,
  // not per scan (`hooks/useDirtyWorktrees.ts`).
  const dirtyWorktrees = useDirtyWorktrees(
    state.worktreeStatuses,
    backlogWorktreeIds,
  );
  const workflowIndicators = useWorkflowIndicators(state.workflowRuns ?? []);

  // Usage heartbeat: while meters or a Settings slot preview render AND this tab is
  // visible, nudge the server to revalidate. A metering page asks for anything
  // no longer fresh; the header's meters alone ask only AMBIENTLY. A hidden tab
  // stops, and a nudge costs nothing while the cache is fresh — the server owns
  // freshness, min interval and backoff (`docs/usage.md`).
  const usageVisible = activeTopics.includes("usage");
  const usageMetering =
    usageVisible &&
    meteringUsageSurface({
      routeName: route.name,
      sessionsQuickStartVisible: route.name === "sessions" && !mobileLayout,
      workflowStartOpen: workflowStartTaskId !== null,
      settingsSection: route.name === "settings" ? route.section : undefined,
    });
  useEffect(() => {
    if (!usageVisible) return;
    const ping = () => {
      if (document.visibilityState === "visible")
        actions.refreshUsage(usageMetering ? undefined : { ambient: true });
    };
    const timer = setInterval(ping, USAGE_HEARTBEAT_MS);
    document.addEventListener("visibilitychange", ping);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", ping);
    };
  }, [actions, usageVisible, usageMetering]);
  // A metering surface asks for the full rule at once — on arrival, on moving
  // to ANOTHER metering surface, and on every reconnect — because the header
  // may already hold the topic, and its subscribe answers only ambiently.
  const usageMeteringKey = usageMetering
    ? [
        route.name,
        route.name === "settings" ? (route.section ?? "") : "",
        workflowStartTaskId ?? "",
      ].join(":")
    : null;
  useEffect(() => {
    if (usageMeteringKey === null || !state.connected) return;
    if (document.visibilityState === "visible") actions.refreshUsage();
  }, [actions, usageMeteringKey, state.connected]);

  // Which screens get an object dock: every object screen except the two with
  // nothing to inspect. Session screens included — their dock's action row is the
  // resting bottom edge, and the composer replaces it while composing.
  const documentRoute =
    route.name === "files" ||
    route.name === "artifacts" ||
    (route.name === "knowledge" && Boolean(route.path)) ||
    (route.name === "worktrees" && Boolean(route.id && route.path));
  // Published outside lazy route bodies so document navigation is present in
  // the first committed frame; source renderers replace this registration with
  // the same id plus their typed actions when they mount.
  const routeDocumentTarget = useMemo(() => {
    if (route.name === "files")
      return {
        kind: "hostFile" as const,
        path: route.path,
        ...(route.anchor ? { anchor: route.anchor } : {}),
      };
    if (route.name === "artifacts")
      return {
        kind: "sessionArtifact" as const,
        sessionId: route.sessionId,
        path: route.path,
        ...(route.anchor ? { anchor: route.anchor } : {}),
      };
    if (route.name === "knowledge" && route.path)
      return {
        kind: "worktreeFile" as const,
        worktreeId: KNOWLEDGE_WORKTREE_ID,
        path: route.path,
        view: route.view === "changes" ? ("diff" as const) : ("file" as const),
        ...(route.anchor ? { anchor: route.anchor } : {}),
      };
    if (route.name === "worktrees" && route.id && route.path)
      return {
        kind: "worktreeFile" as const,
        worktreeId: route.id,
        path: route.path,
        view: route.view === "changes" ? ("diff" as const) : ("file" as const),
        ...(route.anchor ? { anchor: route.anchor } : {}),
      };
    return null;
  }, [route]);
  const dockSuppressed =
    browserScreen ||
    route.name === "settings" ||
    route.name === "usage" ||
    route.name === "backgroundTasks" ||
    // The Initiatives and Watches indexes inspect nothing; their Back sits in
    // their header.
    (route.name === "initiatives" && !route.id) ||
    (route.name === "watches" && !route.id);
  const sessionScreen =
    route.name === "session" ||
    route.name === "new" ||
    route.name === "sessions" ||
    route.name === "permanentAssistant";
  // The bottom edge is ONE slot: while the mobile composer is up (expanded, or
  // recording in its bar) the dock stands down entirely rather than stacking a
  // second row under it. A commentable surface takes the same slot with its own
  // composer — the Knowledge entry's, in the same card — and says so through the
  // actuation channel.
  const composerOwnsBottomEdge =
    mobileLayout &&
    ((sessionScreen && composerVisible) ||
      Boolean(commentActuation?.composerOpen));
  // A resting dock's action row carries back: the bottom edge is thumb-reachable
  // and the header's top-left corner is the opposite of that. Screens without a
  // dock at all (Settings, Usage) keep back in their header.
  const dockCarriesBack = mobileLayout && !dockSuppressed;
  // The inspector overlay stacks over the main pane, so it would also cover the
  // browser screen — reaching the browser means leaving the inspector behind.
  useEffect(() => {
    if (browserScreen) setInspectorOpen(false);
  }, [browserScreen, setInspectorOpen]);

  // Select a section and show its browser — on desktop by opening the panel, on
  // mobile by going to the browser screen (there is no panel to open there).
  // What still needs it is the object that STOPPED existing: archiving or
  // deleting the inspected Task/Project, and back-to-list from a detail page,
  // all have to land the reader on the section's browser rather than on the
  // route of something that is gone.
  const openSidebarSection = useCallback(
    (section: SidebarSection) => {
      setSidebarSection(section);
      if (mobileLayout) {
        navigate(sectionIndexPath(section));
        return;
      }
      setSidebarOpen(true);
    },
    [mobileLayout, navigate, setSidebarOpen, setSidebarSection],
  );

  // Index routes (nav-bar taps, back from an object screen, typed URLs) address a
  // section itself, so they reveal it; Settings reveals from any of its
  // routes because its browser is the section's own view list. Object
  // detail links deliberately do NOT move the sidebar (navigation rule 2:
  // content links preserve sidebar state).
  const revealedSection: SidebarSection | null =
    browserScreenRoute || route.name === "settings"
      ? canonicalSidebarSection(route)
      : null;
  useEffect(() => {
    if (revealedSection) setSidebarSection(revealedSection);
  }, [revealedSection, setSidebarSection]);

  // Desktop: an index route addresses the browser, so show the panel. This also
  // covers rotating out of a mobile browser screen into the three-pane layout.
  useEffect(() => {
    if (!mobileLayout && browserScreenRoute) setSidebarOpen(true);
  }, [mobileLayout, browserScreenRoute, setSidebarOpen]);

  // Back goes to the SELECTED section's browser screen rather than history.back(),
  // so a deep link with no history behaves like a tap from the browser and a
  // followed content link returns to the browser the user left. ONE definition,
  // rendered either in the dock's action row or — on the screens that have no
  // dock — in the surface's own header (`screenBack`).
  const backSection = cleanupReportId ? "pull-requests" : sidebarSection;
  const backToSection = useMemo(
    () => ({
      label: PRIMARY_NAV_SLOTS[backSection].label,
      onClick: () => navigate(sectionIndexPath(backSection)),
    }),
    [backSection, navigate],
  );
  const screenBack: PageHeaderBack | undefined =
    mobileLayout && !dockCarriesBack ? backToSection : undefined;
  // History Back and Forward as pulls from the screen edges, native shell only
  // (a browser's edges are the platform's, and it already does this with them).
  // Unlike the Back above these retrace steps; `historyEdgeSwipe` owns the rules.
  useSyncExternalStore(
    subscribeHistoryNav,
    historyNavVersion,
    historyNavVersion,
  );
  const historyBack = canGoBack();
  const historyForward = canGoForward();
  const backHref = backEntryHref();
  const backIsObjectScreen =
    backHref !== undefined && !isSectionIndexRoute(parseRoute(backHref));
  const sectionPath = sectionIndexPath(backSection);
  const documentClose = documentNavigation?.close;
  const edgeSwipe = useMemo(
    () =>
      historyEdgeSwipe({
        ownsEdges: ownsScreenEdgeGestures(),
        canBack: historyBack,
        canForward: historyForward,
        backHref,
        backIsObjectScreen,
        sectionPath,
        browserScreen,
        documentRoute,
        documentClose,
        back: goBack,
        forward: goForward,
        toSection: () => navigate(sectionPath),
      }),
    [
      historyBack,
      historyForward,
      backHref,
      backIsObjectScreen,
      sectionPath,
      browserScreen,
      documentRoute,
      documentClose,
      navigate,
    ],
  );

  // Worktree and Project routes receive the authoritative worktree list from
  // their topic subscription. Do not issue a duplicate list command here; the
  // explicit reads below remain for session/staged-context surfaces that need
  // worktree metadata without displaying a subscribed domain browser.

  // Live change watching follows the open worktree view. Through the same
  // refcounted registry as every other watch: the Worktrees browser lists this
  // worktree too, and whichever of the two let go first used to take the
  // other's watch with it.
  // Off in Settings, the app offers no Knowledge Base: no section, no panel
  // tab, and the route says so instead of reading a checkout that is not there.
  const knowledgeEnabled = state.settings.knowledgeBase.enabled;
  const watchedWorktreeId =
    route.name === "worktrees"
      ? (route.id ?? null)
      : route.name === "knowledge" && knowledgeEnabled
        ? KNOWLEDGE_WORKTREE_ID
        : null;
  // The right panel's Knowledge tab reads the KB checkout beside the route,
  // and needs its live status as much as the route does.
  const knowledgePanelVisible =
    knowledgeEnabled &&
    !mobileLayout &&
    inspectorOpen &&
    activeRightPanel === "knowledge";
  const routeWorktreeIds = useMemo(
    () =>
      [
        ...new Set(
          [
            watchedWorktreeId,
            knowledgePanelVisible ? KNOWLEDGE_WORKTREE_ID : null,
          ].filter((id): id is string => Boolean(id)),
        ),
      ].sort(),
    [watchedWorktreeId, knowledgePanelVisible],
  );
  useWorktreeWatches({
    ids: routeWorktreeIds,
    connected: state.connected,
    actions,
  });

  useEffect(() => {
    if (
      !state.hydrated ||
      !state.session ||
      state.historySessionId !== state.session.sessionId
    )
      return;
    scheduleSessionPreviewSave({
      sessionId: state.session.sessionId,
      session: state.session,
      messages: state.messages,
      contextInfo: state.contextInfo,
      savedAt: Date.now(),
    });
  }, [
    state.hydrated,
    state.session,
    state.historySessionId,
    state.messages,
    state.contextInfo,
    scheduleSessionPreviewSave,
  ]);

  useEffect(() => {
    const flushIfHidden = () => {
      if (document.visibilityState === "hidden") flushSessionPreviewSave();
    };
    document.addEventListener("visibilitychange", flushIfHidden);
    window.addEventListener("pagehide", flushSessionPreviewSave);
    return () => {
      document.removeEventListener("visibilitychange", flushIfHidden);
      window.removeEventListener("pagehide", flushSessionPreviewSave);
      flushSessionPreviewSave();
    };
  }, [flushSessionPreviewSave]);

  // Clear the staged optimistic session once the server confirms the real one.
  useEffect(() => {
    if (!pendingStart) return;
    if (state.session?.sessionId === pendingStart.id) setPendingStart(null);
  }, [pendingStart, state.session?.sessionId]);

  // The app shell only receives runtime settings on ready; fetch the full settings
  // object when the Settings route is actually opened.
  useEffect(() => {
    if (route.name === "settings" && state.connected) actions.requestSettings();
  }, [route.name, state.connected, actions]);

  // New-session models come from the selected profile's isolated runtime; an
  // established session keeps the global list so its immutable model remains
  // inspectable even when another new-session profile is remembered.
  const pickerModels = useMemo(() => {
    if (route.name === "session")
      return visibleModels(state.models, state.settings);
    return visibleModels(
      newSessionAccountModels ?? state.models,
      state.settings,
    );
  }, [state.models, state.settings, newSessionAccountModels, route.name]);
  const messageModels = useMemo(
    () => visibleModels(state.models, state.settings),
    [state.models, state.settings],
  );
  const currentSessionModel = state.session?.model
    ? (pickerModels.find(
        (m) =>
          m.provider === state.session?.model?.provider &&
          m.id === state.session?.model?.id,
      ) ?? (route.name === "session" ? state.session.model : undefined))
    : undefined;
  // New chats default to the model/thinking level the user last explicitly
  // picked (remembered locally via prefs), when it's still an available model.
  // Falls back to the currently viewed session, then the first picker model.
  const rememberedModel = prefs.lastModelKey
    ? pickerModels.find((m) => modelKey(m) === prefs.lastModelKey)
    : undefined;
  const defaultNewSessionModel =
    rememberedModel ??
    (unavailableHarnessReason(undefined, currentSessionModel?.provider)
      ? undefined
      : currentSessionModel) ??
    pickerModels[0];
  const defaultNewSessionThinking = clampThinkingLevelForModel(
    defaultNewSessionModel,
    prefs.lastThinkingLevel ?? state.session?.thinkingLevel ?? "off",
  );

  const routeSessionItem =
    route.name === "session"
      ? state.sessions.find((session) => session.id === route.id)
      : undefined;
  // A non-empty list item means the transcript is still loading.
  const routeHistoryPending =
    route.name === "session" &&
    state.historySessionId !== route.id &&
    (routeSessionItem?.messageCount ?? 0) > 0;
  // A staged non-pi harness renders optimistically while we wait for its first
  // prompt. The URL stays on the staging route (`/sessions/create` or
  // `/sessions`) through the send; the armed staged advance in useSessionRouting
  // adopts the created session once its snapshot lands, for BOTH harnesses. The
  // synthetic state carries the staged harness/agentType identity pair.
  // Memoized because five hooks below take it as a dependency: as a bare object
  // literal it was a new identity on every render, so all five recomputed on
  // every render of the app's hottest component.
  const stagedStart = useMemo(
    () =>
      pendingStart ??
      (route.name === "new" || route.name === "sessions"
        ? {
            id: "pending-pi-session",
            ...newSessionRuntimeDefaults(
              defaultNewSessionModel,
              defaultNewSessionThinking,
            ),
            agentType: "assistant" as AgentType,
            agent: undefined as string | undefined,
          }
        : null),
    [
      pendingStart,
      route.name,
      defaultNewSessionModel,
      defaultNewSessionThinking,
    ],
  );
  // Bound with its own null guard so it is evaluated under exactly the same
  // condition as the object below, where `model` may be omitted entirely.
  const optimisticModel = !stagedStart
    ? undefined
    : stagedStart.harness === "claude-sdk"
      ? // The live catalog first: it knows the families a listing added.
        (pickerModels.find(
          (m) =>
            m.provider === CLAUDE_SDK_PROVIDER &&
            m.id === (stagedStart.modelId ?? "sonnet"),
        ) ?? claudeSdkModelOption(stagedStart.modelId ?? "sonnet"))
      : stagedStart.provider && stagedStart.modelId
        ? (pickerModels.find(
            (m) =>
              m.provider === stagedStart.provider &&
              m.id === stagedStart.modelId,
          ) ??
          ({
            provider: stagedStart.provider,
            id: stagedStart.modelId,
          } as ModelOption))
        : defaultNewSessionModel;
  const stagedModelKey = optimisticModel ? modelKey(optimisticModel) : null;
  const newSessionWindow =
    newSessionWindowPick?.key === stagedModelKey
      ? newSessionWindowPick.tokens
      : undefined;
  const optimisticSession: SessionState | null =
    stagedStart &&
    state.session?.sessionId !== stagedStart.id &&
    (route.name === "new" ||
      route.name === "sessions" ||
      (route.name === "session" && route.id === stagedStart.id))
      ? {
          sessionId: stagedStart.id,
          sessionFile: stagedStart.id,
          harness: stagedStart.harness,
          agentType: stagedStart.agentType,
          ...(optimisticModel !== undefined ? { model: optimisticModel } : {}),
          thinkingLevel: stagedStart.thinkingLevel,
          ...(stagedStart.mode !== undefined ? { mode: stagedStart.mode } : {}),
          // The staged "Requires enterprise" switch, shown on the session the
          // way the server's record carries it once the session exists, so
          // what reads the session (prompt refinement) honours it before then.
          ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
        }
      : null;
  const routeIdentity = routeIdentityOf(route);
  const routeSessionPending = chatRoutePending({
    route,
    viewedSessionId: state.session?.sessionId ?? null,
    viewedAgentType: state.session?.agentType,
    hasOptimisticSession: Boolean(optimisticSession),
    transcriptPending: routeHistoryPending,
  });
  // The route this app run started on, SPENT by the first navigation away from
  // it — a one-way latch, so coming back to the boot session is an in-app
  // arrival like any other and gets the pending panel. Held in a ref rather than
  // state because it may never lag a frame behind the route: the frame it lagged
  // would be the one painting a cached transcript under a live session. A render
  // React discards can only spend the latch EARLY, which costs a cached paint
  // and can never show the wrong session.
  const bootRouteIdentityRef = useRef<string | null>(routeIdentity);
  bootRouteIdentityRef.current = spendBootRouteIdentity(
    bootRouteIdentityRef.current,
    routeIdentity,
  );
  const sessionPreview = previewForSessionRoute(
    bootPreview,
    {
      identity: routeIdentity,
      sessionId: route.name === "session" ? route.id : null,
    },
    bootRouteIdentityRef.current,
  );
  // The server said the route's session cannot be opened: nothing is on its way,
  // so neither the pending panel nor a cached preview may claim otherwise.
  const routeSessionFailure = routeSessionPending
    ? chatRouteFailure(route, state.unopenableSessions)
    : null;
  const usePreview =
    routeSessionPending && sessionPreview !== null && !routeSessionFailure;
  const preservePreviewMessages =
    !routeSessionPending &&
    !optimisticSession &&
    previewInteracted &&
    sessionPreview;
  const pendingRoute = route.name === "session" ? { id: route.id } : null;
  const pendingSession = routeSessionPending
    ? pendingSessionState(pendingRoute, state.sessions, state.session)
    : null;
  const showLoadingShell = !state.hydrated;
  const showPendingSessionPanel = routeSessionPending && !usePreview;
  // A staged send has no server session yet, so the transcript shows the rows
  // this browser already dispatched for it — the optimistic `creq-*` prompt —
  // rather than nothing (which used to make the quick-start hero and the
  // send-blocked hint linger for the whole round trip) and rather than the
  // previously viewed session's transcript.
  // The live worktree-provisioning card belongs to THIS browser's staged send,
  // matched by the clientRequestId the send returned — never to whatever
  // transcript happens to be on screen.
  const provisionCardOwned =
    state.worktreeProvision !== null &&
    state.worktreeProvision.clientRequestId ===
      stagedSend?.input?.clientRequestId;
  // A first send is out and its session has not been adopted yet: the whole
  // bootstrap window, from the send to the URL landing on what it created. The
  // record IS the latch, so a send can never be pending without the baseline
  // the handoff below reads.
  const firstSendPending = stagedSend !== null;
  const staged = useMemo(
    () =>
      stagedTranscript({
        stagedSessionId: optimisticSession?.sessionId ?? null,
        optimistic: state.optimistic,
        messages: state.messages,
        provisionMessageId: WORKTREE_PROVISION_MESSAGE_ID,
        provisionOwned: provisionCardOwned,
        firstSendPending,
        viewedSessionId: state.session?.sessionId ?? null,
        knownSessionIdsAtSend: stagedSend?.knownSessionIds ?? null,
      }),
    [
      optimisticSession?.sessionId,
      state.optimistic,
      state.messages,
      provisionCardOwned,
      firstSendPending,
      state.session?.sessionId,
      stagedSend?.knownSessionIds,
    ],
  );
  // Account intent belongs to this draft only. The held send owns retries;
  // once its real transcript takes over, the next fresh start is unrestricted.
  useEffect(() => {
    if (staged.adopted) resetStagedAccount();
  }, [staged.adopted, resetStagedAccount]);
  // The staged phase is over the moment the created session's transcript takes
  // the prompt over, one commit before the route follows it there: the identity
  // the shell shows switches with the rows, so nothing remounts on the advance.
  const shownOptimisticSession = staged.adopted ? null : optimisticSession;
  const displaySession =
    shownOptimisticSession ??
    (usePreview ? sessionPreview!.session : (pendingSession ?? state.session));
  // Only the list that belongs to the session on screen. The transcript gets
  // the OWN grants alone; what it inherits is for the inspector.
  const shownApprovalGrants =
    state.approvalGrants?.sessionId === displaySession?.sessionId
      ? state.approvalGrants
      : undefined;
  const approvalGrants = shownApprovalGrants?.grants;
  // …and it is only ever a STAGED surface's row: a real session's transcript
  // never carries it, so it cannot end up on top of an unrelated conversation.
  const sessionMessages = useMemo(
    () =>
      state.messages.some(
        (message) => message.id === WORKTREE_PROVISION_MESSAGE_ID,
      )
        ? state.messages.filter(
            (message) => message.id !== WORKTREE_PROVISION_MESSAGE_ID,
          )
        : state.messages,
    [state.messages],
  );
  // Memoized because two transcript memos take it as a dependency, and both of
  // its `appendLiveMessagesAfterPreview` branches build a fresh array: as a bare
  // conditional it re-derived the whole transcript projection every render.
  const displayMessages = useMemo(
    () =>
      shownOptimisticSession
        ? staged.messages
        : usePreview
          ? // A reconnect preview can lag behind the in-memory transcript (notably
            // when /commit triggers a dev reload before the debounced preview save).
            // Keep its stable prefix for instant paint, but append any newer live rows
            // already held by the client instead of temporarily hiding them until the
            // replacement snapshot settles.
            appendLiveMessagesAfterPreview(
              sessionPreview!.messages,
              sessionMessages,
            )
          : routeSessionPending
            ? []
            : preservePreviewMessages
              ? appendLiveMessagesAfterPreview(
                  sessionPreview.messages,
                  sessionMessages,
                )
              : sessionMessages,
    [
      shownOptimisticSession,
      staged.messages,
      usePreview,
      sessionPreview,
      sessionMessages,
      routeSessionPending,
      preservePreviewMessages,
    ],
  );
  const displayContextInfo = shownOptimisticSession
    ? null
    : usePreview
      ? sessionPreview!.contextInfo
      : routeSessionPending
        ? null
        : state.contextInfo;
  const previewHasStreamingMessage =
    usePreview &&
    displayMessages.some(
      (message) => message.role === "assistant" && message.streaming,
    );
  const displayCurrentId = displaySession?.sessionId;
  // Read dwell follows the viewed route, not the Sessions browser: that browser
  // unmounts when another sidebar section is selected and on mobile object
  // screens, while the session itself stays open through both.
  const readCurrentSessionId = useSessionReadDwell(displayCurrentId);
  const chatDraftStorageKey = composerDraftStorageKey(
    displayCurrentId,
    Boolean(shownOptimisticSession),
  );
  const displayStreaming = shownOptimisticSession ? false : state.streaming;
  // The windowed transcript's two halves: what precedes the rendered rows (the
  // server-computed turn-stats seed) and whether anything precedes them at all.
  // Both belong to the LIVE timeline only — a preview or a staged new-session
  // transcript renders rows this session state does not describe.
  const transcriptIsLiveTimeline = !shownOptimisticSession && !usePreview;
  const transcriptTurnStatsSeed = transcriptIsLiveTimeline
    ? state.turnStatsSeed
    : undefined;
  const hasOlderTimelineEntries =
    transcriptIsLiveTimeline && state.timelineStart > 0;
  const displayHasMessages = displayMessages.length > 0;
  // A live windowed transcript that projects to ZERO rows still has a session
  // behind it, and "Load earlier messages" is the only way back into it. Mounting
  // the transcript for it keeps that door open instead of dropping the reader on
  // the new-session surface (Task 450 — how a poisoned timeline cache became
  // unrecoverable from inside the app).
  const transcriptOnlyHasOlderMessages =
    !displayHasMessages && !routeSessionPending && hasOlderTimelineEntries;
  const displayHasUserPrompt = displayMessages.some(
    (message) => message.role === "user",
  );
  // The armed send is over once the conversation actually shows a prompt, once
  // the route lands on the created session, or once the server rejects it — at
  // which point the new-session surfaces must come back rather than stay hidden.
  useEffect(() => {
    setSendInFlight(false);
    // A staged send belongs to the surface it was dispatched from: leaving it —
    // which is what landing on the session it created looks like — is the end
    // of the bootstrap and of the retry that went with it.
    setStagedSend(null);
    // Plan is picked for ONE session, so leaving the staging surface spends it.
    // The rest of the staged record survives (the model and persona are
    // remembered picks, and a pi send never clears it — the server mints its own
    // id), but a Plan restored on a later landing puts the next session under a
    // tool policy nobody chose for it.
    if (route.name !== "new" && route.name !== "sessions") {
      // A picked agent definition goes the same way, and so does a picked
      // compaction window.
      setPendingStart(leftNewSessionPage);
      setNewSessionWindowPick(undefined);
    } else if (route.name === "sessions") {
      // The Sessions list shows the draft without the agents list (subscribing
      // there would resolve every definition on each visit), so a picked
      // definition cannot be kept current there and is dropped.
      setPendingStart((record) => record && withoutAgent(record));
    }
  }, [routeIdentity, route.name]);
  useEffect(() => {
    if (displayHasUserPrompt || state.error) setSendInFlight(false);
  }, [displayHasUserPrompt, state.error]);
  // PendingSessionPanel may be opening an ordinary deep link before the list
  // lands; a missing row is unknown, not evidence that naming is in progress.
  const pendingSessionTitle =
    route.name === "permanentAssistant"
      ? state.settings.permanentAssistant.name || "Personal Assistant"
      : route.name === "session"
        ? (state.sessions.find((session) => session.id === route.id)?.title ??
          "session")
        : "session";
  const displaySessionListItem = displayCurrentId
    ? state.sessions.find((session) => session.id === displayCurrentId)
    : undefined;
  const displayDriveRefusal = chatDriveRefusal(
    displaySession,
    displaySessionListItem,
  );

  // Primary-nav selection. On mobile the nav bar lives on the browser screen, so
  // picking a section stays in the browser: it navigates to that section's index
  // route. On desktop the sidebar and main pane are decoupled, so Settings
  // navigates and object sections only change
  // what the sidebar browses; leaving Settings (or the sectionless Usage surface)
  // returns to the chat we were in.
  const handleSidebarSectionChange = useCallback(
    (section: SidebarSection) => {
      setSidebarSection(section);
      if (mobileLayout) {
        navigate(sectionIndexPath(section));
      } else if (section === "settings") {
        if (route.name !== "settings") navigate(settingsPath("appearance"));
      } else if (section === "knowledge") {
        if (route.name === "settings" || route.name === "usage")
          navigate(knowledgePath());
      } else if (route.name === "settings" || route.name === "usage") {
        navigate(
          displayHasMessages && displayCurrentId
            ? sessionPath(displayCurrentId)
            : SESSIONS_CREATE_PATH,
        );
      }
    },
    [
      mobileLayout,
      route,
      navigate,
      displayHasMessages,
      displayCurrentId,
      setSidebarSection,
    ],
  );

  // The viewed session's worktree drives its change chips + "View changes"
  // link. Refetches on watcher status pushes (updatedAt), clears otherwise.
  const displayWorktreeId = displaySession?.worktreeId;
  const displayWorktreeStatus = displayWorktreeId
    ? state.worktreeStatuses[displayWorktreeId]
    : undefined;
  const worktreesSubscribed = activeTopics.includes("worktrees");
  const projectsSubscribed = activeTopics.includes("projects");
  // Cached rows paint immediately, but only an answer in THIS socket episode
  // is fresh. A visible topic subscription owns that answer when present;
  // otherwise this session surface performs one canonical read per slot. Keep
  // the effects separate so one list answering cannot re-request the other.
  useEffect(() => {
    if (
      !displayWorktreeId ||
      !state.connected ||
      worktreesSubscribed ||
      state.worktreesFresh
    )
      return;
    actions.listWorktrees();
  }, [
    displayWorktreeId,
    state.connected,
    worktreesSubscribed,
    state.worktreesFresh,
    actions,
  ]);
  useEffect(() => {
    if (
      !displayWorktreeId ||
      !state.connected ||
      projectsSubscribed ||
      state.projectListFresh
    )
      return;
    actions.listProjects({ includeArchived: true });
  }, [
    displayWorktreeId,
    state.connected,
    projectsSubscribed,
    state.projectListFresh,
    actions,
  ]);

  const taskIntakeSettingsOpen =
    route.name === "settings" && route.section === "task-intake";
  useEffect(() => {
    if (
      !state.connected ||
      !taskIntakeSettingsOpen ||
      projectsSubscribed ||
      state.projectListFresh
    )
      return;
    actions.listProjects({ includeArchived: true });
  }, [
    actions,
    projectsSubscribed,
    taskIntakeSettingsOpen,
    state.connected,
    state.projectListFresh,
  ]);

  // The worktree the open session runs in, for the header's dirty dot. Through
  // the registry like the rest: this is the same worktree a Task row and the
  // Worktrees browser may be showing, and the wire cannot tell three demands
  // apart.
  const displayWorktreeIds = useMemo(
    () => (displayWorktreeId ? [displayWorktreeId] : NO_WORKTREE_IDS),
    [displayWorktreeId],
  );
  useWorktreeWatches({
    ids: displayWorktreeIds,
    connected: state.connected,
    actions,
  });

  // The viewed worktree's uncommitted files, which turn paths inside the
  // transcript into openable diffs. The KEY is the worktree (a different
  // worktree's file list may never sit under this session, R3); a dirty-status
  // push is an invalidation of the same key, so the list is refetched without
  // being blanked first (R2). It decorates rows rather than owning a region, so
  // it has no placeholder of its own: until it answers there is simply nothing
  // to link, and the header's dirty dot is the surface's narration.
  const workspaceChangesKey =
    displayWorktreeId && displayWorktreeStatus?.dirty
      ? displayWorktreeId
      : null;
  const { state: workspaceChanges, reload: reloadWorkspaceChanges } =
    useFetchState<WorktreeChangesResponse>(
      workspaceChangesKey,
      loadWorkspaceChanges,
    );
  useReloadOnToken(
    workspaceChangesKey,
    displayWorktreeStatus?.updatedAt ?? 0,
    reloadWorkspaceChanges,
  );
  const workspaceChangedFiles =
    dataOf(workspaceChanges)?.files ?? NO_CHANGED_FILES;

  // The session list and the viewed session are read by row callbacks that must
  // stay referentially stable (the sidebar's rows are memoized, and the list
  // itself is rebroadcast up to ~4x/second): a `useCallback` over `state` would
  // hand every row a new identity on each broadcast.
  // `routeId` as well as `currentId`: a session the URL names but that is still
  // loading (clicked a moment ago) is left the same way as one on show, or the
  // route would wait forever for a session that is gone.
  const routeId = route.name === "session" ? route.id : undefined;
  const sessionListRef = useRef({
    sessions: state.sessions,
    currentId,
    routeId,
  });
  sessionListRef.current = { sessions: state.sessions, currentId, routeId };

  const deleteSession = useCallback(
    (id: string) => {
      const { sessions, currentId: viewed, routeId } = sessionListRef.current;
      if (!sessions.some((s) => s.id === id)) return;
      if (id === viewed || id === routeId) navigate(SESSIONS_CREATE_PATH);
      actions.deleteSession(id);
    },
    [actions, navigate],
  );

  // The server took a session away — deleted from another client while this one
  // showed it, or a load of it superseded by its deletion or archive. The URL
  // now names nothing; leave it for the staged new-session surface. Once per
  // arrival: a later deliberate open of an archived session must not bounce.
  const viewClearedHandledRef = useRef<UIState["viewCleared"]>(null);
  useEffect(() => {
    const cleared = state.viewCleared;
    if (!cleared || viewClearedHandledRef.current === cleared) return;
    viewClearedHandledRef.current = cleared;
    if (route.name === "session" && route.id === cleared.sessionId)
      navigate(SESSIONS_CREATE_PATH);
  }, [state.viewCleared, route, navigate]);

  // Every caller is a `() => void` action slot, so the ask runs detached rather
  // than returning a promise nobody waits for; `dialogs` settles on cancel
  // instead of rejecting, so there is nothing to catch.
  const confirmDeleteSession = useCallback(
    (id: string): void => {
      const target = sessionListRef.current.sessions.find((s) => s.id === id);
      if (chatDriveRefusal(target)) return;
      const label = target?.title ? `“${target.title}”` : "this session";
      void dialogs
        .confirm({
          title: `Delete session ${label}?`,
          body: "This cannot be undone.",
          confirmLabel: "Delete",
          danger: true,
        })
        .then((confirmed) => {
          if (
            confirmed &&
            !chatDriveRefusal(
              sessionListRef.current.sessions.find((s) => s.id === id),
            )
          )
            deleteSession(id);
        });
    },
    [deleteSession, dialogs],
  );

  const archiveSession = useCallback(
    (id: string, archived = true) => {
      const { sessions, currentId: viewed, routeId } = sessionListRef.current;
      if (!sessions.some((s) => s.id === id)) return;
      if (archived && (id === viewed || id === routeId))
        navigate(SESSIONS_CREATE_PATH);
      actions.archiveSession(id, archived);
    },
    [actions, navigate],
  );

  // Opening a chat starts the read of its cached timeline prefix BEFORE the
  // navigation commits: `loadSession` needs that descriptor to be answered
  // tail-only, and this is the one moment where the wait costs nothing.
  const openSession = useCallback(
    (id: string) => {
      actions.warmSessionTimeline(id);
      navigate(sessionPath(id));
    },
    [actions, navigate],
  );
  // A link on a Backlog row's second line: it names an OBJECT and carries the
  // route to it, so one handler answers for the Task, the session, the worktree
  // and the Project alike. The session case still warms the timeline, exactly as
  // `openSession` does — the row's gutter and its chip lead to the same place and
  // must not arrive differently.
  const openBacklogRowLink = useCallback(
    (path: string) => {
      const sessionId = sessionIdFromPathname(path);
      if (sessionId) actions.warmSessionTimeline(sessionId);
      // The sidebar browses: a file opened here has nothing to Close back to.
      navigate(path, { asPage: true });
    },
    [actions, navigate],
  );
  // The sidebar is memoized, so every handler it takes must be stable — an
  // inline arrow re-renders the whole left pane on each App render, which
  // during a streaming turn means up to ~60 times a second.
  const openProject = useCallback(
    (id: string) => navigate(projectPath(id)),
    [navigate],
  );
  /** One Knowledge Base file in the main pane. */
  const openKnowledgeFile = useCallback(
    (path: string) =>
      navigate(worktreePath(KNOWLEDGE_WORKTREE_ID, "files", { path })),
    [navigate],
  );
  const openKnowledge = useCallback(
    (view: "files" | "changes") =>
      navigate(
        view === "files"
          ? knowledgePath()
          : worktreePath(KNOWLEDGE_WORKTREE_ID, view),
      ),
    [navigate],
  );
  /**
   * Where a `pa://knowledge/<id>` entry named in the app opens: its file, as
   * the server's link resolution addresses it, else the Knowledge Base itself.
   */
  const knowledgeEntryHref = useCallback(
    (entryId: string) =>
      state.objectLinks[`pa://knowledge/${entryId}`]?.href ?? knowledgePath(),
    [state.objectLinks],
  );
  /**
   * A file a card asked the right panel's Knowledge tab to show. The tab keeps
   * its own location; the nonce makes a second request for the same file
   * bring it forward again.
   */
  const [knowledgePanelOpenRequest, setKnowledgePanelOpenRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  /** The panel a card elsewhere in the app asked the right panel to show. */
  const [rightPanelOpenRequest, setRightPanelOpenRequest] = useState<{
    panel: PanelId;
    nonce: number;
  } | null>(null);
  const openKnowledgeInSidePanel = useCallback(
    (path: string) => {
      setKnowledgePanelOpenRequest((current) => ({
        path,
        nonce: (current?.nonce ?? 0) + 1,
      }));
      setInspectorOpen(true);
      // The nonce counts requests rather than reading the clock: two cards
      // opened inside one millisecond are two requests, and the second must
      // still bring the tab forward if the user has since selected another.
      setRightPanelOpenRequest((current) => ({
        panel: "knowledge",
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [setInspectorOpen],
  );
  /**
   * Where a Knowledge file a card names opens. The side panel is a desktop
   * surface (`app/web/docs/ui-shell.md`, Small Screens): on a phone the right
   * panel is the object dock and has no tabs, so a card there offers the
   * route alone rather than an action that would go nowhere.
   */
  const knowledgeOpenTargets = useMemo<KnowledgeOpenTargets>(
    () => ({
      openInMain: openKnowledgeFile,
      ...(mobileLayout ? {} : { openInPanel: openKnowledgeInSidePanel }),
    }),
    [mobileLayout, openKnowledgeFile, openKnowledgeInSidePanel],
  );
  /**
   * The composer's runtime chip and `/model`, `/effort`, `/account` without an
   * argument open the inspector at its Runtime section: the right panel's
   * Inspector tab on a desktop, the object dock on a phone. Each request is a
   * new nonce, so asking again scrolls to it again.
   */
  const [runtimeRevealNonce, setRuntimeRevealNonce] = useState(0);
  const openRuntimeSection = useCallback(() => {
    setInspectorOpen(true);
    setRightPanelOpenRequest((current) => ({
      panel: "inspector",
      nonce: (current?.nonce ?? 0) + 1,
    }));
    setRuntimeRevealNonce((current) => current + 1);
  }, [setInspectorOpen]);
  // What a transcript Task card reads to learn whether its recorded status
  // suggestion has been answered since (`TaskLiveState.tsx`).
  const taskLiveSource = useTaskLiveSourceValue(
    state,
    actions.requestTaskDetail,
  );
  const openSettingsSection = useCallback(
    (section: SettingsSection) => navigate(settingsPath(section)),
    [navigate],
  );

  const renameSession = useCallback(
    (id: string, title: string) => {
      if (!sessionListRef.current.sessions.some((s) => s.id === id)) return;
      actions.renameSession(id, title);
    },
    [actions],
  );

  /**
   * The one rename flow for a session, wherever it is asked for: list row,
   * inspector, chat header menu. The sidebar's rows are memoized, so this and
   * `settleSession` below must stay referentially stable — see `sessionListRef`
   * above.
   */
  const promptRenameSession = useCallback(
    (id: string): void => {
      const target = sessionListRef.current.sessions.find((s) => s.id === id);
      if (!target || chatDriveRefusal(target)) return;
      // As with `confirmDeleteSession`: a `() => void` slot, and the ask
      // settles rather than rejecting.
      void dialogs
        .promptText({
          title: "Rename session",
          label: "Session name",
          defaultValue: target.title,
        })
        .then((title) => {
          if (
            title &&
            title !== target.title &&
            !chatDriveRefusal(
              sessionListRef.current.sessions.find((s) => s.id === id),
            )
          )
            renameSession(id, title);
        });
    },
    [dialogs, renameSession],
  );

  /**
   * Settle a session out of the Sessions inbox working set (or bring it back).
   * Deliberately does NOT navigate: unlike archive, a settled session stays
   * readable and stays visible in the shelf, so settling what you are reading
   * must not throw you out of it.
   */
  const settleSession = useCallback(
    (id: string, settled: boolean) => {
      if (!sessionListRef.current.sessions.some((s) => s.id === id)) return;
      actions.settleSession(id, settled);
    },
    [actions],
  );

  /**
   * Dismiss a session's failure without settling it; same stability contract.
   * The session stays where it is, so this neither navigates nor animates.
   */
  const dismissSessionFailure = useCallback(
    (id: string, errorAt: number | undefined, outcomeRevision: number) =>
      actions.dismissSessionFailure(id, errorAt, outcomeRevision),
    [actions],
  );

  /**
   * Close a stalled request from its owed-reply chip, as its requester's
   * withdraw would; same stability contract. Nobody is prompted.
   */
  const withdrawPeerRequest = useCallback(
    (requesterId: string, key: string) =>
      actions.withdrawPeerRequest(requesterId, key),
    [actions],
  );

  /** Settle a Workflow Run out of the inbox; same stability contract. */
  const settleWorkflowRun = useCallback(
    (runId: string, throughRevision: number) =>
      actions.settleWorkflowRun(runId, throughRevision),
    [actions],
  );

  /** Place dragged Sessions inbox items; same stability contract. */
  const setInboxPositions = useCallback(
    (positions: InboxPositionEntry[]) => actions.setInboxPositions(positions),
    [actions],
  );

  // Backlog data for the sidebar's Backlog tab. The list can be unloaded (null)
  // until the tab or a Task detail route requests it.
  const backlogTasks = useMemo(
    () => state.taskList?.items ?? [],
    [state.taskList],
  );
  const backlogLoaded = state.taskList !== null;
  const selectedTaskId = route.name === "tasks" ? (route.id ?? null) : null;
  // One Initiative's page: the member Task the fragment selects opens in the
  // object panel (`lib/initiativeView.ts`).
  const selectedInitiativeId =
    route.name === "initiatives" ? (route.id ?? null) : null;
  // The Schedules surfaces (`docs/schedules.md`, Web). The list has answered
  // once this hook instance applied a `schedules` answer: only then is an
  // empty list or an absent id a fact.
  const selectedScheduleId =
    route.name === "schedules" ? (route.id ?? null) : null;
  const schedulesAnswered = state.stateEventRevisions.schedules !== undefined;
  const watchesAnswered = state.stateEventRevisions.watches !== undefined;
  const openSchedule = useCallback(
    (id: string) => navigate(schedulePath(id)),
    [navigate],
  );
  const openWatches = useCallback(() => navigate(WATCHES_PATH), [navigate]);
  // The Schedule controls on screen, by mutation key, PER SURFACE: the
  // arrival rules show a refusal for one of these in place. Each surface
  // reports only its own keys, so the inspector beside the page or a detail
  // neither overwrites nor clears the other's claims.
  const [scheduleClaims, setScheduleClaims] =
    useState<Readonly<Record<ScheduleClaimSurface, string>>>(
      NO_SCHEDULE_CLAIMS,
    );
  const claimPhonePageControls = useCallback(
    (keys: readonly string[]) =>
      setScheduleClaims((claims) => withScheduleClaim(claims, "phone", keys)),
    [],
  );
  const claimPageControls = useCallback(
    (keys: readonly string[]) =>
      setScheduleClaims((claims) => withScheduleClaim(claims, "page", keys)),
    [],
  );
  const claimDetailControls = useCallback(
    (keys: readonly string[]) =>
      setScheduleClaims((claims) => withScheduleClaim(claims, "detail", keys)),
    [],
  );
  const claimInspectorControls = useCallback(
    (keys: readonly string[]) =>
      setScheduleClaims((claims) =>
        withScheduleClaim(claims, "inspector", keys),
      ),
    [],
  );
  const scheduleControlsKey = useMemo(
    () => scheduleClaimedKeys(scheduleClaims).join("\n"),
    [scheduleClaims],
  );
  // The Settings controls that draw their own refusal (a gateway override
  // row, About's Replace dialog), as one joined key so a same-list report
  // renders nothing.
  const [settingsControlsKey, setSettingsControlsKey] = useState("");
  const claimSettingsControls = useCallback(
    (controls: readonly string[]) =>
      setSettingsControlsKey(controls.join("\n")),
    [],
  );
  const archivedTargets = useMemo(
    () => ({
      sessions: state.archivedSessions,
      loaded: state.archivedSessionsLoaded,
      pending: state.archivedReadQueued || state.archivedReadFlight !== null,
      error: state.archivedReadError,
    }),
    [
      state.archivedSessions,
      state.archivedSessionsLoaded,
      state.archivedReadQueued,
      state.archivedReadFlight,
      state.archivedReadError,
    ],
  );
  // A phone's Schedules browser screen is the whole page, so the Done filter,
  // Pause all and each Schedule's switch and delete stay reachable there; the
  // wide sidebar keeps the minimal browser (`docs/schedules.md`, Web). The main
  // pane does not mount a second page behind it.
  const phoneSchedulesScreen = useMemo(
    () =>
      mobileLayout ? (
        <Suspense fallback={<LazySurfaceFallback />}>
          <SchedulesPage
            schedules={state.schedules}
            answered={schedulesAnswered}
            listError={state.scheduleListError}
            onRetry={actions.retrySchedules}
            paused={state.settings.schedules.paused}
            scheduleWake={state.scheduleWake}
            mutations={state.scheduleMutations}
            attempts={state.scheduleAttempts}
            onSetPaused={actions.setSchedulesPaused}
            onSetEnabled={actions.setScheduleEnabled}
            onDelete={actions.deleteSchedule}
            onOpen={navigate}
            onClaimControls={claimPhonePageControls}
            projects={state.projectList?.projects}
          />
        </Suspense>
      ) : undefined,
    [
      mobileLayout,
      state.schedules,
      schedulesAnswered,
      state.scheduleListError,
      state.settings.schedules.paused,
      state.scheduleWake,
      state.scheduleMutations,
      state.scheduleAttempts,
      actions,
      navigate,
      claimPhonePageControls,
      state.projectList,
    ],
  );
  const initiativeSelectedTaskId = selectedInitiativeId
    ? selectedTaskFromHash(locationHash)
    : null;
  // The ONE Task whose full detail is open: the Task route's, or the one an
  // Initiative page shows in its panel. Its body pin, its mutations and its
  // runs follow this id, and so does the claim on its failures while its
  // detail is on screen (`failureHomeTaskId`), so the panel's Task detail
  // behaves exactly as the Task page does.
  const openTaskId = selectedTaskId ?? initiativeSelectedTaskId;
  const selectedStatusMutation = openTaskId
    ? state.taskMutations[taskMutationKey(openTaskId, "status")]
    : undefined;
  const selectedRenameMutation = openTaskId
    ? state.taskMutations[taskMutationKey(openTaskId, "rename")]
    : undefined;
  const selectedDescriptionMutation = openTaskId
    ? state.taskMutations[taskMutationKey(openTaskId, "description")]
    : undefined;
  const selectedTaskMutations = useMemo(() => {
    const projection: UIState["taskMutations"] = {};
    if (!openTaskId) return projection;
    if (selectedStatusMutation)
      projection[taskMutationKey(openTaskId, "status")] =
        selectedStatusMutation;
    if (selectedRenameMutation)
      projection[taskMutationKey(openTaskId, "rename")] =
        selectedRenameMutation;
    if (selectedDescriptionMutation)
      projection[taskMutationKey(openTaskId, "description")] =
        selectedDescriptionMutation;
    return projection;
  }, [
    openTaskId,
    selectedStatusMutation,
    selectedRenameMutation,
    selectedDescriptionMutation,
  ]);
  const selectedTaskWorkflowRuns = useMemo(
    () =>
      state.workflowRuns?.filter((run) => run.taskId === openTaskId) ??
      state.workflowRuns,
    [openTaskId, state.workflowRuns],
  );
  const selectedTaskWorkflowCards = useMemo(() => {
    if (!selectedTaskWorkflowRuns) return {};
    return Object.fromEntries(
      selectedTaskWorkflowRuns.flatMap((run) => {
        const card = state.workflowCards[run.id];
        return card ? [[run.id, card]] : [];
      }),
    );
  }, [selectedTaskWorkflowRuns, state.workflowCards]);
  const projects = useMemo(
    () => state.projectList?.projects ?? [],
    [state.projectList],
  );
  // A Schedule change card's target lines name Projects. Keyed on the names
  // themselves: a Project broadcast that renames nothing keeps the card's row.
  const projectNamesKey = JSON.stringify(
    projects.map((project) => [project.id, project.name]),
  );
  const projectNames = useMemo<Readonly<Record<string, string>>>(
    () => Object.fromEntries(JSON.parse(projectNamesKey) as [string, string][]),
    [projectNamesKey],
  );
  const projectsLoaded = state.projectList !== null;
  /**
   * The slices the Backlog surfaces read, as one object whose identity changes
   * only when one of them does. `Sidebar` is memoized, and it is the left pane
   * of every screen: handing it the whole `UIState` would re-render its browser
   * (and the Backlog's ~220 rows) on every streamed token.
   */
  // Gated on the facts a Backlog row reads (`lib/sessionRows.ts`): which
  // sessions exist, stream, are archived, where they run, and what they are
  // called. The list itself is rebroadcast up to ~4x/second and almost never
  // changes any of them.
  const backlogSessionKey = useMemo(
    () => backlogSessionsKey(state.sessions),
    [state.sessions],
  );
  // oxlint-disable-next-line react/exhaustive-deps -- `backlogSessionKey` IS the Backlog-visible content of `state.sessions` (`lib/sessionRows.ts` enumerates it); depending on the array would re-render the memoized Sidebar (~220 rows) on every rebroadcast, which is the whole point of the gate
  const backlogSessions = useMemo(() => state.sessions, [backlogSessionKey]);
  // Archiving from the inspector answers to the same rules (and produces the
  // same Undo receipt) as archiving from the list; `useBacklog` builds the
  // identical context for its own surfaces. It reads the GATED session array
  // for the same reason that array exists: the ungated one is rebroadcast
  // ~4x/second, and this asks it one question that rarely changes.
  const taskArchiveContext = useMemo<ArchiveContext>(
    () => ({
      tasks: backlogTasks,
      sessionById: new Map(backlogSessions.map((s) => [s.id, s])),
    }),
    [backlogTasks, backlogSessions],
  );
  const backlogWorktreeNamesKey = useMemo(
    () =>
      JSON.stringify(
        (state.worktrees ?? [])
          .map((worktree) => [worktree.id, worktree.branch] as const)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    [state.worktrees],
  );
  const backlogWorktreeNames = useMemo<Readonly<Record<string, string>>>(
    () => Object.fromEntries(JSON.parse(backlogWorktreeNamesKey)),
    [backlogWorktreeNamesKey],
  );
  const backlogState = useMemo<BacklogState>(
    () => ({
      connected: state.connected,
      taskList: state.taskList,
      taskListError: state.taskListError,
      projectList: state.projectList,
      taskMutations: state.taskMutations,
      taskProjectsAssignedSeq: state.taskProjectsAssignedSeq,
      worktreeMerge: state.worktreeMerge,
      sessions: backlogSessions,
      worktreeNames: backlogWorktreeNames,
    }),
    [
      state.connected,
      state.taskList,
      state.taskListError,
      state.projectList,
      state.taskMutations,
      state.taskProjectsAssignedSeq,
      state.worktreeMerge,
      backlogSessions,
      backlogWorktreeNames,
    ],
  );
  const projectIdForWorktree = useCallback(
    (worktreeId: string | null | undefined): string | null => {
      if (!worktreeId) return null;
      return (
        state.worktrees?.find((worktree) => worktree.id === worktreeId)
          ?.projectId ?? null
      );
    },
    [state.worktrees],
  );
  const projectIdForTask = useCallback(
    (taskId: string | null | undefined): string | null => {
      if (!taskId) return null;
      return backlogTasks.find((task) => task.id === taskId)?.projectId ?? null;
    },
    [backlogTasks],
  );
  const selectedProjectId =
    route.name === "projects" ? (route.id ?? null) : null;
  const selectedWorktreeId =
    route.name === "worktrees" ? (route.id ?? null) : null;
  // The open worktree file, for the sidebar to highlight and unfold to.
  const worktreeRouteView = route.name === "worktrees" ? route.view : undefined;
  const worktreeRoutePath = route.name === "worktrees" ? route.path : undefined;
  const worktreeRouteFrom = route.name === "worktrees" ? route.from : undefined;
  const selectedWorktreeFile = useMemo(
    () =>
      worktreeRoutePath && worktreeRouteView
        ? {
            view: worktreeRouteView,
            path: worktreeRoutePath,
            ...(worktreeRouteFrom ? { from: worktreeRouteFrom } : {}),
          }
        : undefined,
    [worktreeRouteView, worktreeRoutePath, worktreeRouteFrom],
  );
  const selectedDeleteState = selectedProjectId
    ? state.projectMutations[`${selectedProjectId}:delete`]
    : undefined;
  useEffect(() => {
    if (
      !selectedProjectId ||
      !selectedDeleteState ||
      dataOf(selectedDeleteState) !== true ||
      projects.some((project) => project.id === selectedProjectId)
    )
      return;
    openSidebarSection("projects");
  }, [openSidebarSection, projects, selectedDeleteState, selectedProjectId]);
  const activeSettingsSection =
    route.name === "settings" ? (route.section ?? null) : null;
  // Includes archived so stale assignments still resolve names in badges/selectors.
  const projectsById = useMemo(() => buildProjectsById(projects), [projects]);
  // One Initiative's page: the member Task the fragment selects opens in the
  // object panel, and the live Tasks topic recolours its map
  // (`lib/initiativeView.ts`).
  const initiativeLiveTasks = useMemo(
    () => liveTaskIndex(state.taskList?.items, state.taskListFresh),
    [state.taskList, state.taskListFresh],
  );
  const selectInitiativeTask = useCallback(
    (taskId: string) => {
      if (!selectedInitiativeId) return;
      navigate(
        `${initiativePath(selectedInitiativeId)}${initiativeTaskFragment(taskId)}`,
      );
      // Selecting is the user asking to see that Task, so the panel opens; it
      // never closes for navigation.
      setInspectorOpen(true);
    },
    [navigate, selectedInitiativeId, setInspectorOpen],
  );
  const initiativeProjectLabel = useCallback(
    (projectId: string | undefined) =>
      projectId
        ? resolveProjectDisplay(projectId, projectsById).label
        : "No Project",
    [projectsById],
  );
  const openInitiativesIndex = useCallback(
    () => navigate(INITIATIVES_PATH),
    [navigate],
  );
  // The selected Task's summary, for its panel's sessions and actions: its
  // Backlog row, else the body the embedded Task detail reads for it (an
  // archived member, an outside blocker). A body that says the Task does not
  // exist, or a failed read with nothing retained, yields none, so the panel
  // states that instead of offering actions on nothing.
  const initiativeSelectedDetail = initiativeSelectedTaskId
    ? state.taskDetails[initiativeSelectedTaskId]
    : undefined;
  // Its session references are the server's answer only from a list or a body
  // this connection answered: a list hydrated from the shell cache, or a body
  // being read again, may be older. Only an answered, empty list of references
  // lets the panel say the Task has no sessions (`EmptyBox`, R1).
  const initiativeSelected = useMemo(() => {
    if (!initiativeSelectedTaskId) return undefined;
    const body = initiativeSelectedDetail
      ? dataOf(initiativeSelectedDetail)
      : undefined;
    if (body === null) return undefined;
    const listed = backlogTasks.find(
      (task) => task.id === initiativeSelectedTaskId,
    );
    if (listed) return { task: listed, answered: state.taskListFresh };
    return body
      ? {
          task: taskSummaryOf(body),
          answered: initiativeSelectedDetail?.status === "ready",
        }
      : undefined;
  }, [
    backlogTasks,
    initiativeSelectedDetail,
    initiativeSelectedTaskId,
    state.taskListFresh,
  ]);
  const initiativeSelectedTask = initiativeSelected?.task;
  const selectedTaskDetailState = openTaskId
    ? state.taskDetails[openTaskId]
    : undefined;
  const selectedProjectDetailState = selectedProjectId
    ? state.projectDetails[selectedProjectId]
    : undefined;
  const objectLinkUrisToResolve = useMemo(() => {
    // The Task list carries summaries only, so the body to scan for pa:// links
    // is the on-demand detail the open Task page fetched (absent until it lands).
    const selectedTaskDetail = selectedTaskDetailState;
    const selectedTaskBody = selectedTaskDetail
      ? dataOf(selectedTaskDetail)?.description
      : undefined;
    const selectedProject = selectedProjectDetailState
      ? dataOf(selectedProjectDetailState)
      : undefined;
    return [
      ...new Set([
        ...mentionedPaUris(displayMessages),
        ...extractPaObjectLinkUris(selectedTaskBody ?? ""),
        ...extractPaObjectLinkUris(selectedProject?.description ?? ""),
      ]),
    ];
  }, [displayMessages, selectedTaskDetailState, selectedProjectDetailState]);

  const builtPaObjectReferences = useMemo(() => {
    const refs = new Map<string, PaObjectLinkResolution>();
    const add = (ref: PaObjectLinkResolution) => refs.set(ref.uri, ref);
    for (const session of state.sessions)
      add(appObjectLink("session", session.id, session.title));
    for (const task of backlogTasks)
      add(appObjectLink("task", task.id, task.title));
    for (const project of projects)
      add(appObjectLink("project", project.id, project.name));
    for (const worktree of state.worktrees ?? [])
      add(
        appObjectLink(
          "worktree",
          worktree.id,
          paWorktreeTitle(worktree, projectsById.get(worktree.projectId)?.name),
        ),
      );
    for (const resolved of Object.values(state.objectLinks)) add(resolved);
    // After the server's answers, so the viewed session's own cards win: those
    // are live, where a resolved answer is a cached copy of a changing status.
    for (const card of approvalCardsOf(state.approvals))
      add({
        ...appObjectLink("approval", card.id, card.title),
        href: approvalCardHref(card.sessionId, card.id),
        detail: approvalStatusDetail(card.status),
      });
    return Array.from(refs.values());
  }, [
    state.sessions,
    backlogTasks,
    projects,
    state.worktrees,
    projectsById,
    state.objectLinks,
    state.approvals,
  ]);
  // Everything a rendered `pa://` link is made of. Rebuilding this list is cheap;
  // letting its IDENTITY change is not. It feeds `Markdown`, whose memo it
  // breaks — re-running the whole remark → rehype → sanitize pipeline for every
  // message in the transcript — and the session list alone is rebroadcast up to
  // ~4x/second while any agent runs, with brand-new row objects that almost
  // never change a title. So gate identity on the content, exactly as
  // `MessageList`'s `sessionReferences` does.
  //
  // Narrowed to the objects the rendered text actually MENTIONS first, because
  // the content gate alone still has every session, Task, project and worktree
  // in it: naming one new session — which the server does from the first prompt
  // of every session anyone starts — was a content change, and re-rendered every
  // message in the open transcript for a title no rendered link asks for. The
  // scan is `objectLinkUrisToResolve`, already computed above with the SAME
  // extractor the renderer resolves with, so a link that will be looked up is a
  // link that survives this filter.
  const mentionedObjectKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const uri of objectLinkUrisToResolve) {
      const parsed = parsePaObjectLink(uri);
      if (parsed) keys.add(paObjectKey(parsed));
    }
    return keys;
  }, [objectLinkUrisToResolve]);
  const mentionedPaObjectReferences = useMemo(
    () =>
      builtPaObjectReferences.filter((ref) =>
        mentionedObjectKeys.has(paObjectKey(ref)),
      ),
    [builtPaObjectReferences, mentionedObjectKeys],
  );
  const referenceKey = useMemo(
    () => paObjectReferenceKey(mentionedPaObjectReferences),
    [mentionedPaObjectReferences],
  );
  const paObjectReferences = useMemo(
    () => mentionedPaObjectReferences,
    // oxlint-disable-next-line react/exhaustive-deps -- `referenceKey` IS the content of `mentionedPaObjectReferences`; depending on the array would hand the transcript new link props on every broadcast that touched a mentioned object
    [referenceKey],
  );

  const selectedProjectWorktreeCache = useRef<{
    key: string;
    value: WorktreeRecord[];
  }>({ key: "", value: [] });
  const selectedProjectWorktreeRows = selectedProjectId
    ? (state.worktrees ?? []).filter(
        (worktree) => worktree.projectId === selectedProjectId,
      )
    : [];
  const selectedProjectWorktreeKey = JSON.stringify(
    selectedProjectWorktreeRows,
  );
  if (selectedProjectWorktreeCache.current.key !== selectedProjectWorktreeKey)
    selectedProjectWorktreeCache.current = {
      key: selectedProjectWorktreeKey,
      value: selectedProjectWorktreeRows,
    };
  const projectWorktreesLoaded = state.worktrees !== null;
  // The CACHED array, not the key: its identity already changes exactly when
  // the key does (the write just above), so it is a dependency the rule can
  // check — where the key was one the memo never read.
  const selectedProjectWorktreeItems =
    selectedProjectWorktreeCache.current.value;
  const selectedProjectWorktreeState = useMemo(() => {
    const rows = selectedProjectWorktreeItems;
    if (state.worktreeListError)
      return failed(
        state.worktreeListError,
        projectWorktreesLoaded ? rows : undefined,
      );
    if (!projectWorktreesLoaded) return loading<WorktreeRecord[]>();
    return state.worktreesFresh ? ready(rows) : refreshing(rows);
  }, [
    selectedProjectWorktreeItems,
    state.worktreeListError,
    projectWorktreesLoaded,
    state.worktreesFresh,
  ]);
  useEffect(() => {
    if (!state.connected || objectLinkUrisToResolve.length === 0) return;
    const missing = objectLinkUrisToResolve.filter(
      (uri) =>
        !state.objectLinks[uri] &&
        !objectLinkCoveredByReferences(uri, paObjectReferences) &&
        !requestedObjectLinkUris.current.has(uri),
    );
    if (missing.length === 0) return;
    for (const uri of missing) requestedObjectLinkUris.current.add(uri);
    actions.resolveObjectLinks(createClientId(), missing);
  }, [
    actions,
    objectLinkUrisToResolve,
    paObjectReferences,
    state.connected,
    state.objectLinks,
  ]);
  // The same resolution for text App never sees — a document a viewer fetched
  // itself (`useMentionedPaObjectReferences`). Read through a ref so the asking
  // callback keeps one identity while the lookups behind it change.
  const objectLinkLookup = useRef({
    connected: state.connected,
    objectLinks: state.objectLinks,
    references: builtPaObjectReferences,
  });
  objectLinkLookup.current = {
    connected: state.connected,
    objectLinks: state.objectLinks,
    references: builtPaObjectReferences,
  };
  const requestObjectLinks = useCallback(
    (uris: string[]) => {
      const { connected, objectLinks, references } = objectLinkLookup.current;
      if (!connected) return;
      const missing = uris.filter(
        (uri) =>
          !objectLinks[uri] &&
          !objectLinkCoveredByReferences(uri, references) &&
          !requestedObjectLinkUris.current.has(uri),
      );
      if (missing.length === 0) return;
      for (const uri of missing) requestedObjectLinkUris.current.add(uri);
      actions.resolveObjectLinks(createClientId(), missing);
    },
    [actions],
  );
  const loadBacklog = useCallback(() => actions.listTasks({}), [actions]);
  const loadProjects = useCallback(
    () => actions.listProjects({ includeArchived: true }),
    [actions],
  );
  const cycleTaskStatus = useCallback(
    (item: Task) =>
      actions.saveTask({
        id: item.id,
        status: nextStatus(item.status),
      }),
    [actions],
  );
  const reorderBacklog = useCallback(
    (
      orderedIds: string[],
      placements: { id: string; parentId?: string | null }[],
    ) => actions.reorderTasks(orderedIds, placements),
    [actions],
  );
  const reorderProjects = useCallback(
    (
      orderedIds: string[],
      placements: { id: string; parentId?: string | null }[],
    ) => actions.reorderProjects(orderedIds, placements),
    [actions],
  );

  // The transcript's display flags as ONE memoized object: every message row is
  // memoized, so a flip costs one referential comparison per row instead of five
  // (see components/transcriptView.ts).
  const transcriptView = useMemo<TranscriptViewPrefs>(
    () => ({
      showThinking: prefs.showThinking,
      showTools: prefs.showTools,
      expandThinking: prefs.expandThinking,
      expandTools: prefs.expandTools,
      wrapToolLines: prefs.wrapToolLines,
    }),
    [
      prefs.showThinking,
      prefs.showTools,
      prefs.expandThinking,
      prefs.expandTools,
      prefs.wrapToolLines,
    ],
  );

  // The transcript's own hold on the reading position, registered by
  // `MessageList` while it is mounted (`hooks/useTranscriptScroll.ts`). It lives
  // up here because only the party that CHANGES a display preference knows a
  // change is coming, and the layout the hold measures is gone once it renders.
  const transcriptViewHold = useRef<(() => void) | null>(null);
  const registerTranscriptViewHold = useCallback(
    (hold: (() => void) | null) => {
      transcriptViewHold.current = hold;
    },
    [],
  );

  // Expanding every block in a long transcript is heavy even after the viewport
  // gate; as a transition React can interrupt it, so the menu keeps responding
  // and the toggle's own checkmark paints immediately. The hold runs FIRST, in
  // this event and outside the transition: every one of these flags mounts,
  // unmounts or re-measures rows, and the reader is somewhere in the middle of
  // them (Task-351).
  const updateTranscriptView = useCallback(
    (patch: Partial<TranscriptViewPrefs>) => {
      transcriptViewHold.current?.();
      startTransition(() => update(patch));
    },
    [update],
  );

  // Stable, because the dock row's own "new session" control hangs off it: an identity
  // that changed every render would recompute that row's memo on every render with it.
  const startNewChat = useCallback(() => {
    setPendingProjectContext(null);
    setPendingFileContext(null);
    setPendingWorktreeContext(null);
    setPendingWorktreeReview(null);
    setSessionReviewDraft(null);
    setPendingStart(null);
    beginFreshDraft();
    resetStagedAccount();
    navigate(SESSIONS_CREATE_PATH);
    setComposerFocusToken((token) => token + 1);
  }, [beginFreshDraft, navigate, resetStagedAccount]);

  // Stage or restage a session optimistically. Fresh entry points reset account
  // intent before calling this; same-draft model/persona/effort changes keep it.
  // No server session is created and the
  // URL is NOT changed yet; the real session is established by the first prompt's
  // harnessSend. For pi the server mints the final id, while non-pi keeps the
  // staged client id.
  const startStagedSession = useCallback(
    (opts: {
      id?: string;
      harness: Harness;
      agentType: AgentType;
      provider?: string | undefined;
      modelId?: string | undefined;
      thinkingLevel?: ThinkingLevel | undefined;
      /**
       * Build/Plan, stated by every caller (undefined = Build). A RESTAGE for one
       * axis (model, thinking, persona, account) passes the record's own mode on;
       * a fresh entry point — a Task, a worktree, the `/review` handoff — passes
       * none, because Plan belongs to the session it was picked for and must not
       * travel to the next one behind the user's back.
       */
      mode: SessionMode | undefined;
      /** Only a restage that keeps the agent's runtime passes it on. */
      agent?: string | undefined;
    }) => {
      flushSync(() => {
        setPendingStart(
          stagedSessionRecord({ ...opts, id: opts.id ?? createClientId() }),
        );
      });
      // Only pull focus back to the composer on desktop. On mobile every staging
      // control (agent type / model / thinking) is changed from inside the Runtime
      // dock sheet, so focusing the textarea there just pops the virtual keyboard
      // over the sheet the user is still interacting with.
      if (!mobileLayout) setComposerFocusToken((token) => token + 1);
    },
    [mobileLayout],
  );

  // Switch the new-chat agent type (hero row + composer pickers). Client
  // staging only; the server session is created on the first prompt. A
  // Developer pick without a staged worktree needs no extra nudge here — the
  // send-blocked hint above the composer carries it.
  const switchStagedAgentType = useCallback(
    (
      agentType: AgentType,
      opts?: {
        /**
         * This staging BEGINS a session rather than editing the one being
         * staged, so nothing is carried over from the record on screen.
         *
         * A fresh entry point (`startSessionForTask`) clears `pendingStart` and
         * then reaches this helper through `stageWorktreeContext`; its clear is
         * still queued, so `current` below is the record it just replaced — and
         * the `flushSync` here would write that record's Plan back AFTER the
         * clear lands. The flag is how the caller says which of the two this is.
         */
        fresh?: boolean;
        /**
         * The user picked this persona: that leaves a staged role, whichever
         * persona it runs as. Staging context (a worktree) keeps it.
         */
        leaveAgent?: boolean;
      },
    ) => {
      if (opts?.fresh) resetStagedAccount();
      const current = opts?.fresh ? undefined : (pendingStart ?? stagedStart);
      // Off the new-session route there is no staged record yet (the route
      // fallback below only exists on `new`/`sessions`), so a persona switch
      // made WHILE staging — `startSessionForTask` staging the Task's worktree,
      // say — used to invent a record with the bare "pi" harness and no model
      // while the pickers went on showing the remembered (possibly Claude)
      // default. Stage that visible default instead of a contradiction, which
      // also keeps its thinking level rather than resetting to "off".
      const runtime =
        current?.provider && current.modelId
          ? {
              harness: current.harness,
              provider: current.provider,
              modelId: current.modelId,
              thinkingLevel: current.thinkingLevel,
            }
          : newSessionRuntimeDefaults(
              defaultNewSessionModel,
              defaultNewSessionThinking,
            );
      startStagedSession({
        ...(!(current?.id === "pending-pi-session")
          ? { ...(current?.id !== undefined ? { id: current?.id } : {}) }
          : {}),
        agentType,
        ...runtime,
        // Restage of the SAME staged session: the mode picked for it survives a
        // persona switch (`startStagedSession` drops it where the axis is gone).
        // A fresh start has no `current`, so it stages Build.
        mode: current?.mode,
        agent: opts?.leaveAgent
          ? undefined
          : agentAcrossPersonaSwitch(current, agentType),
      });
    },
    [
      pendingStart,
      stagedStart,
      resetStagedAccount,
      startStagedSession,
      defaultNewSessionModel,
      defaultNewSessionThinking,
    ],
  );
  // A persona picked by the user (the Agent row, the composer) leaves a
  // staged role: the plain persona is the choice.
  const pickStagedAgentType = useCallback(
    (agentType: AgentType) =>
      switchStagedAgentType(agentType, { leaveAgent: true }),
    [switchStagedAgentType],
  );

  // Composable staged-context derivation (project ⊃ worktree, project ⊃ task):
  // picking a worktree/task fills in the project, and re-picking the project
  // drops a worktree/task that no longer belongs to it. Knowledge context is a
  // separate entry start path, so explicitly picking a project/worktree/task
  // clears any staged Knowledge entry/review.
  const stageProjectContext = useCallback(
    (projectId: string | null) => {
      const norm = projectId?.trim() || null;
      // A review draft waiting on its checkout runs in that checkout's project.
      if (reviewLockRef.current && norm !== reviewLockRef.current.projectId)
        return;
      setPendingFileContext(null);
      setPendingProjectContext(norm);
      // Re-picking the project can drop the staged worktree; a staged Developer
      // must fall back to Assistant with it (same rule as removing the chip).
      const dropsWorktree = Boolean(
        pendingWorktreeContext &&
        (!norm || projectIdForWorktree(pendingWorktreeContext) !== norm),
      );
      if (dropsWorktree) setPendingWorktreeReview(null);
      // A staged NEW worktree has no identity yet, so switching the project
      // RETARGETS it (you still want a fresh checkout, now over there) rather
      // than cancelling and bouncing the persona. Only clearing the project
      // cancels it: there is then no repository to create it in.
      const dropsNewWorktree = pendingNewWorktree && !norm;
      if (dropsNewWorktree) setPendingNewWorktree(false);
      const dropsProjectDefault =
        dropsWorktree &&
        pendingStart === projectDefaultRef.current?.record &&
        pendingWorktreeContext === projectDefaultRef.current?.worktreeId;
      if (dropsProjectDefault) {
        // Changing projects discards our default, not a user pick. Leave the
        // next project-only draft eligible for its own main checkout.
        projectDefaultRef.current = null;
        setPendingStart(null);
      } else if (
        (dropsWorktree || dropsNewWorktree) &&
        (pendingStart ?? stagedStart)?.agentType === "developer"
      )
        switchStagedAgentType("assistant");
      if (!norm) {
        setPendingWorktreeContext(null);
        return;
      }
      setPendingWorktreeContext((cur) =>
        cur && projectIdForWorktree(cur) !== norm ? null : cur,
      );
      setPendingTaskAttach((cur) =>
        cur && projectIdForTask(cur.taskId) !== norm ? null : cur,
      );
    },
    [
      projectIdForWorktree,
      projectIdForTask,
      pendingWorktreeContext,
      pendingNewWorktree,
      pendingStart,
      stagedStart,
      switchStagedAgentType,
    ],
  );
  const stageWorktreeContext = useCallback(
    (
      worktreeId: string | null,
      /** Passed straight to `switchStagedAgentType` — see its `fresh`. */
      opts?: { fresh?: boolean },
    ) => {
      // A review draft waiting on its checkout runs in that checkout and in
      // no other worktree. A fresh start replaces that draft, so it may.
      if (reviewLockRef.current && !opts?.fresh) return;
      projectDefaultRef.current = null;
      setPendingFileContext(null);
      if (
        pendingWorktreeReview &&
        pendingWorktreeReview.worktreeId !== worktreeId
      )
        setPendingWorktreeReview(null);
      setPendingWorktreeContext(worktreeId);
      setPendingNewWorktree(false);
      const pid = projectIdForWorktree(worktreeId);
      if (pid) setPendingProjectContext(pid);
      // Worktree ⇒ coding persona: staging one switches the new chat to the
      // coding agent, and removing it drops a staged Developer back to the
      // Assistant so a worktree-less Developer session can never be sent. A
      // fresh start compares against the persona a fresh record HAS, not the one
      // on screen: reading the record it is replacing (whose clear is queued)
      // both skipped the switch it needs and carried that record's mode.
      const stagedAgent = opts?.fresh
        ? "assistant"
        : ((pendingStart ?? stagedStart)?.agentType ?? "assistant");
      if (worktreeId && !isCodingAgentType(stagedAgent))
        switchStagedAgentType(defaultCodingAgentType, opts);
      else if (!worktreeId && stagedAgent === "developer")
        switchStagedAgentType("assistant", opts);
    },
    [
      projectIdForWorktree,
      pendingStart,
      stagedStart,
      switchStagedAgentType,
      defaultCodingAgentType,
      pendingWorktreeReview,
    ],
  );
  /**
   * Stage (or unstage) "+ New worktree". It replaces a staged worktree and
   * satisfies the Developer guard exactly as a real one does — the checkout is
   * simply created by the first send instead of beforehand — so it takes the
   * same persona coupling: staging switches to the coding agent, unstaging
   * takes a Developer back to the Assistant.
   */
  const stageNewWorktree = useCallback(
    (staged: boolean) => {
      if (reviewLockRef.current) return;
      projectDefaultRef.current = null;
      setPendingFileContext(null);
      setPendingWorktreeReview(null);
      setPendingWorktreeContext(null);
      setPendingNewWorktree(staged);
      const stagedAgent =
        (pendingStart ?? stagedStart)?.agentType ?? "assistant";
      if (staged && !isCodingAgentType(stagedAgent))
        switchStagedAgentType(defaultCodingAgentType);
      else if (!staged && stagedAgent === "developer")
        switchStagedAgentType("assistant");
    },
    [pendingStart, stagedStart, switchStagedAgentType, defaultCodingAgentType],
  );
  // Which worktree a Task is being implemented in. ONE helper for every entry
  // point, so the Task page and the quick-start's Task row cannot drift — they
  // used to disagree, the row staging a worktree and the page clearing one.
  const worktreeIdForTask = useCallback(
    (taskId: string): string | undefined =>
      worktreeForTask(
        taskId,
        state.worktrees,
        sessionListRef.current.sessions,
        backlogTasks,
      ),
    [state.worktrees, backlogTasks],
  );
  const stageTaskContext = useCallback(
    (task: { taskId: string; title: string } | null) => {
      const pid = task ? projectIdForTask(task.taskId) : null;
      // A review draft waiting on its checkout keeps its project and worktree:
      // a Task of that project may still ride along, and none of another.
      const lock = reviewLockRef.current;
      if (lock && pid && pid !== lock.projectId) return;
      setPendingFileContext(null);
      if (task) setPendingWorktreeReview(null);
      setPendingTaskAttach(task);
      if (lock) return;
      if (pid) setPendingProjectContext(pid);
      // One-tap resume: a Task already being worked somewhere stages that
      // worktree too, and with it the coding persona. It never CLEARS one —
      // picking a Task must not undo a worktree the picker's own field set.
      if (!task) return;
      const derived = worktreeIdForTask(task.taskId);
      if (derived && derived !== pendingWorktreeContext)
        stageWorktreeContext(derived);
    },
    [
      projectIdForTask,
      worktreeIdForTask,
      pendingWorktreeContext,
      stageWorktreeContext,
    ],
  );

  // After starting a session from an object, land the user on the new-session
  // page: collapse the dock sheet ON MOBILE, where it is a full-screen overlay
  // that would otherwise hide the create surface entirely, and pull focus to the
  // composer. On a wide layout the panel covers nothing, so it stays exactly as
  // the user left it (ui-shell.md: the object panel is pure user state). The
  // `/sessions/create` route itself takes care of leaving the browser screen on
  // mobile.
  const revealNewSessionSurface = useCallback(() => {
    if (mobileLayout) setInspectorOpen(false);
    setComposerFocusToken((token) => token + 1);
  }, [mobileLayout, setInspectorOpen]);

  // Start a fresh session to work on a Backlog Task: stage the Task exactly like
  // tapping it in the new-session page (which also derives its Project so the
  // Worktree row scopes to it), then land on the new-session page.
  const startSessionForTask = useCallback(
    (taskId: string, title: string) => {
      beginFreshDraft();
      setPendingFileContext(null);
      setPendingWorktreeReview(null);
      setSessionReviewDraft(null);
      setPendingStart(null);
      resetStagedAccount();
      setPendingTaskAttach({ taskId, title });
      // Derive the Task's Project (same as stageTaskContext) so worktrees/tasks
      // narrow to it; a Task with no project leaves the scope global.
      setPendingProjectContext(projectIdForTask(taskId));
      // …and the worktree it is being implemented in, through the same helper the
      // quick-start's Task row uses. `stageWorktreeContext` rather than a bare
      // setter, so the Developer coupling applies exactly as it does there —
      // `fresh`, because this start REPLACES the staged record cleared above
      // rather than editing it (a Plan staged for the previous one would
      // otherwise be written back after that clear).
      stageWorktreeContext(worktreeIdForTask(taskId) ?? null, { fresh: true });
      navigate(SESSIONS_CREATE_PATH);
      revealNewSessionSurface();
    },
    [
      beginFreshDraft,
      projectIdForTask,
      worktreeIdForTask,
      stageWorktreeContext,
      resetStagedAccount,
      navigate,
      revealNewSessionSurface,
    ],
  );

  // Start a fresh session with a Project staged as initial context for the
  // first prompt (the composer shows it as removable staged context).
  const startSessionForProject = useCallback(
    (projectId: string) => {
      beginFreshDraft();
      setPendingTaskAttach(null);
      setPendingFileContext(null);
      setPendingStart(null);
      resetStagedAccount();
      setPendingWorktreeContext(null);
      setPendingWorktreeReview(null);
      setSessionReviewDraft(null);
      setPendingProjectContext(projectId);
      navigate(SESSIONS_CREATE_PATH);
      revealNewSessionSurface();
    },
    [beginFreshDraft, navigate, revealNewSessionSurface, resetStagedAccount],
  );

  // Start a fresh session with a document staged as initial context (the
  // composer shows it as a removable chip; every viewer's "Start session with
  // this file" routes here). `href` is the document's canonical viewer route.
  const startSessionForFile = useCallback(
    (href: string, title: string) => {
      beginFreshDraft();
      setPendingTaskAttach(null);
      setPendingProjectContext(null);
      setPendingWorktreeContext(null);
      setPendingWorktreeReview(null);
      setSessionReviewDraft(null);
      setPendingStart(null);
      resetStagedAccount();
      setPendingFileContext({ href, title });
      navigate(SESSIONS_CREATE_PATH);
      revealNewSessionSurface();
    },
    [beginFreshDraft, navigate, revealNewSessionSurface, resetStagedAccount],
  );

  // Following a comment link from the worktree panel's roster: the panel is the
  // one place the comments are listed now (mirroring Knowledge), so it is
  // cross-pane — collapse the dock sheet on
  // mobile (it covers the diff) and hand the page the comment to land on.
  const openWorktreeComment = useCallback(
    (worktreeId: string, commentId: string) => {
      if (mobileLayout) setInspectorOpen(false);
      setWorktreeCommentToOpen({ worktreeId, commentId, nonce: Date.now() });
    },
    [mobileLayout, setInspectorOpen],
  );

  const openWorktree = useCallback(
    (id: string) => {
      navigate(worktreePath(id));
    },
    [navigate],
  );
  const reloadWorktreeCleanup = worktreeCleanupQueue.reload;
  // The user's Refresh, from the list's bar or the detail page's menu: the
  // providers are read again, and the cleanup queue with them.
  const refreshPullRequestInventory = pullRequestInventory.refresh;
  const refreshPullRequests = useCallback(() => {
    refreshPullRequestInventory();
    reloadWorktreeCleanup();
  }, [refreshPullRequestInventory, reloadWorktreeCleanup]);
  const openPullRequest = useCallback(
    (target: PullRequestTarget) => navigate(pullRequestPath(target)),
    [navigate],
  );

  // One `CommentActions` object per worktree, held for as long as the app runs.
  // It reaches pierre through the review surfaces' comment config, which they
  // compare by identity — an object literal built in this render would re-render
  // every open diff for every broadcast, which is what made the gutter's comment
  // affordance blink under the reader's pointer.
  const worktreeCommentActionsCache = useRef(new Map<string, CommentActions>());
  const worktreeCommentActionsFor = useCallback(
    (worktreeId: string): CommentActions => {
      const held = worktreeCommentActionsCache.current.get(worktreeId);
      if (held) return held;
      const made: CommentActions = {
        onAddComment: ({ body, path, line, parentId, ref, selectors }) =>
          actions.addWorktreeComment({
            worktreeId,
            body,
            ...(parentId
              ? { parentId }
              : {
                  anchor: {
                    path,
                    side: "new",
                    line,
                    ...(ref ? { ref } : {}),
                    ...(selectors ? { selectors } : {}),
                  },
                }),
          }),
        onResolveComment: (commentId, resolved) =>
          actions.resolveWorktreeComment(commentId, resolved),
        onDeleteComment: (commentId) =>
          actions.deleteWorktreeComment(commentId),
      };
      worktreeCommentActionsCache.current.set(worktreeId, made);
      return made;
    },
    [actions],
  );

  // Stage a fresh session whose first prompt executes in the worktree: the
  // create-on-first-prompt flow (harnessSend) carries the worktreeId; until
  // then the worktree shows as removable staged context in the inspector.
  // Project AND the checkout's single implementing Task come from the shared
  // derivation rule (lib/sessionHandoff.ts), so starting here lands with the
  // same context the work already has instead of a bare worktree.
  const startSessionInWorktree = useCallback(
    (worktreeId: string) => {
      beginFreshDraft();
      resetStagedAccount();
      const context = sessionContextForWorktree(
        worktreeId,
        state.worktrees,
        sessionListRef.current.sessions,
        backlogTasks,
      );
      setPendingTaskAttach(context.task ?? null);
      setPendingFileContext(null);
      setPendingWorktreeReview(null);
      setSessionReviewDraft(null);
      setPendingProjectContext(context.projectId ?? null);
      setPendingWorktreeContext(worktreeId);
      navigate(SESSIONS_CREATE_PATH);
      // Mobile only: the sheet is a full-screen overlay over the surface we are
      // landing on. A wide layout leaves the panel exactly as the user set it.
      if (mobileLayout) setInspectorOpen(false);
      startStagedSession({
        ...newSessionRuntimeDefaults(
          defaultNewSessionModel,
          defaultNewSessionThinking,
        ),
        agentType: defaultCodingAgentType,
      });
    },
    [
      beginFreshDraft,
      state.worktrees,
      backlogTasks,
      navigate,
      mobileLayout,
      setInspectorOpen,
      resetStagedAccount,
      startStagedSession,
      defaultNewSessionModel,
      defaultNewSessionThinking,
      defaultCodingAgentType,
    ],
  );

  /**
   * The Pull Requests view's Review: the editable draft, staged at once, while
   * its checkout is still being prepared (`usePullRequestReviewPreparation`).
   *
   * The SAME staging path as the worktree review below and the `/review`
   * handoff — staged project/Task plus a prefilled, editable draft — because a
   * second one would drift from it. Nothing is sent: the composer lands with
   * the prompt in it and runtime, persona and the text itself are the user's.
   * The worktree is NOT staged here: only the server's verified checkout may
   * be, by `bindPullRequestReviewCheckout`, and Send waits for it. The
   * navigation IS the confirmation, so nothing announces it.
   */
  const startPullRequestReviewDraft = useCallback(
    (item: PullRequestInventoryItem) => {
      beginFreshDraft();
      resetStagedAccount();
      // Until the checkout answers, only the pull request's OWN links can name
      // a Task. The checkout's edges outrank them, so this one is provisional:
      // `bindPullRequestReviewCheckout` re-decides it from the answer.
      const task = pullRequestLinkedTask(item.taskIds, {
        sessions: {
          rows: sessionListRef.current.sessions,
          fresh: state.sessionListFresh,
        },
        tasks: { rows: backlogTasks, fresh: state.taskListFresh },
      });
      setPendingTaskAttach(task ?? null);
      setPendingFileContext(null);
      setPendingWorktreeReview(null);
      setPendingNewWorktree(false);
      setPendingProjectContext(item.projectId);
      setPendingWorktreeContext(null);
      // Strictly increasing: the token names THIS draft to the preparation, so
      // two presses in one millisecond must not share one.
      const draftToken = Math.max(Date.now(), reviewDraftTokenRef.current + 1);
      reviewDraftTokenRef.current = draftToken;
      setSessionReviewDraft({
        sessionId: "pending-pull-request-review",
        text: buildPullRequestReviewPrompt(item),
        token: draftToken,
      });
      navigate(SESSIONS_CREATE_PATH);
      // Mobile only: the sheet is a full-screen overlay over the surface we are
      // landing on. A wide layout leaves the panel exactly as the user set it.
      if (mobileLayout) setInspectorOpen(false);
      // The coding persona from the start: the draft is ABOUT a checkout, and
      // Send stays disabled until that checkout is staged.
      startStagedSession({
        ...newSessionRuntimeDefaults(
          defaultNewSessionModel,
          defaultNewSessionThinking,
        ),
        agentType: defaultCodingAgentType,
      });
      return { draftToken, provisionalTaskId: task?.taskId ?? null };
    },
    [
      beginFreshDraft,
      backlogTasks,
      state.sessionListFresh,
      state.taskListFresh,
      navigate,
      mobileLayout,
      setInspectorOpen,
      resetStagedAccount,
      startStagedSession,
      defaultNewSessionModel,
      defaultNewSessionThinking,
      defaultCodingAgentType,
    ],
  );

  /**
   * The review checkout exists on the server: stage it into the draft that
   * `startPullRequestReviewDraft` opened, exactly as the old wait-then-stage
   * path staged it, so the first send runs in that checkout.
   *
   * WHICH Task is decided by server ids only — the checkout's own edges from
   * this very answer, then the pull request's links — so a cold or stale
   * browser list can never be read as "there is no Task". The lists travel
   * WITH their currency for what they alone can answer
   * (`lib/sessionHandoff.ts`). A Task the user picked while the checkout was
   * being prepared is theirs and stays.
   */
  const bindPullRequestReviewCheckout = useCallback(
    (
      item: PullRequestInventoryItem,
      outcome: ReadyCheckout,
      provisionalTaskId: string | null,
    ) => {
      const worktreeId = outcome.worktreeId;
      const context = pullRequestReviewContext(
        {
          worktreeId,
          projectId: item.projectId,
          checkoutTaskIds: outcome.taskIds,
          pullRequestTaskIds: item.taskIds,
        },
        {
          sessions: {
            rows: sessionListRef.current.sessions,
            fresh: state.sessionListFresh,
          },
          tasks: { rows: backlogTasks, fresh: state.taskListFresh },
        },
      );
      setPendingTaskAttach((current) =>
        (current?.taskId ?? null) === provisionalTaskId
          ? (context.task ?? null)
          : current,
      );
      setPendingWorktreeContext(worktreeId);
    },
    [backlogTasks, state.sessionListFresh, state.taskListFresh],
  );
  /**
   * "Cancel review checkout": the draft stops being the pull request's review.
   * Its text stays in the composer, editable; the review convention is no
   * longer appended and the worktree is the user's to pick. The provisional
   * Task stays: it is the pull request's own link, and removable like any.
   */
  const releasePullRequestReviewDraft = useCallback(() => {
    setSessionReviewDraft(null);
  }, []);
  const openStagedDraft = useCallback(() => {
    navigate(SESSIONS_CREATE_PATH);
    if (mobileLayout) setInspectorOpen(false);
  }, [navigate, mobileLayout, setInspectorOpen]);
  const pullRequestReview = usePullRequestReviewPreparation({
    view: {
      draftToken: sessionReviewDraft?.token ?? null,
      worktreeId: pendingWorktreeContext,
      newWorktree: pendingNewWorktree,
      projectId: pendingProjectContext,
    },
    onDraftRoute: route.name === "new" || route.name === "sessions",
    stage: startPullRequestReviewDraft,
    bind: bindPullRequestReviewCheckout,
    openDraft: openStagedDraft,
    inventoryChanged: pullRequestInventory.reload,
    release: releasePullRequestReviewDraft,
  });
  reviewLockRef.current = pullRequestReview.lock
    ? { projectId: pullRequestReview.lock.item.projectId }
    : null;
  // Start review: the one-click job beside the draft above, which is its
  // Customize… and its fallback while no review defaults are saved.
  const pullRequestReviewJobs = usePullRequestReviewJobs({
    jobs: state.pullRequestReviewJobs,
    defaultsSaved: state.settings.pullRequestReview.defaultsSaved,
    onCustomize: pullRequestReview.review,
    onOpenSession: openSession,
  });

  // A review handoff is a normal, editable new-session draft rather than an
  // immediate server-side spawn. The structured thread ids stay staged beside
  // the worktree while the standard landing owns model/thinking/persona choice.
  const startWorktreeReviewDraft = useCallback(
    (worktreeId: string, commentIds: string[]) => {
      beginFreshDraft();
      resetStagedAccount();
      // Shared context-derivation rule (lib/sessionHandoff.ts, also behind
      // /review and a plain start in a worktree): the draft inherits the
      // worktree's project AND its single implementing Task, so the review
      // session gets the Task context injected and shows on the Task's trace
      // instead of hanging off nothing.
      const context = sessionContextForWorktree(
        worktreeId,
        state.worktrees,
        sessionListRef.current.sessions,
        backlogTasks,
      );
      setPendingTaskAttach(context.task ?? null);
      setPendingFileContext(null);
      setSessionReviewDraft(null);
      setPendingProjectContext(context.projectId ?? null);
      setPendingWorktreeContext(worktreeId);
      const reviewSetSelection = isReviewSetSelection(
        state.worktreeComments[worktreeId] ?? [],
        commentIds,
      );
      const threads = state.worktreeComments[worktreeId] ?? [];
      setPendingWorktreeReview({
        worktreeId,
        commentIds,
        commentCount: commentIds.length,
        comments: commentIds.map((id) => {
          const thread = threads.find((comment) => comment.id === id);
          const at = thread?.current ?? thread?.anchor;
          const quote = thread?.anchor?.selectors.quote;
          return {
            id,
            body: thread?.body ?? "Review comment",
            ...(at ? { source: `${at.path}:${at.line}` } : {}),
            ...(quote?.exact
              ? {
                  code: {
                    before: quote.prefix,
                    exact: quote.exact,
                    after: quote.suffix,
                  },
                }
              : {}),
          };
        }),
        draft: {
          sessionId: "pending-worktree-review",
          text: reviewSetSelection
            ? `${DEFAULT_WORKTREE_REVIEW_PROMPT}\n\n${REVIEW_SET_CLAIMS_PROMPT}`
            : DEFAULT_WORKTREE_REVIEW_PROMPT,
          token: Date.now(),
        },
      });
      navigate(SESSIONS_CREATE_PATH);
      // Mobile only: the sheet is a full-screen overlay over the surface we are
      // landing on. A wide layout leaves the panel exactly as the user set it.
      if (mobileLayout) setInspectorOpen(false);
      startStagedSession({
        ...newSessionRuntimeDefaults(
          defaultNewSessionModel,
          defaultNewSessionThinking,
        ),
        agentType: defaultCodingAgentType,
      });
    },
    [
      beginFreshDraft,
      state.worktrees,
      state.worktreeComments,
      backlogTasks,
      navigate,
      mobileLayout,
      setInspectorOpen,
      resetStagedAccount,
      startStagedSession,
      defaultNewSessionModel,
      defaultNewSessionThinking,
      defaultCodingAgentType,
    ],
  );

  /**
   * The `/review` handoff — the OTHER DIRECTION of the review loop from
   * `submitWorktreeReview` (an agent reviews the work, rather than my comments
   * going to an agent): land on the new-session page with a short code-review
   * draft naming the source session and its Task/worktree/project staged,
   * while the standard landing keeps model/provider/thinking pickable. Runtime
   * is the normal new-session default, NOT the source session's — a review
   * wants an independent look. Returns an inline error for the composer, or
   * null when the handoff landed.
   */
  const startReviewSessionForSession = useCallback(
    (extraText = ""): string | null => {
      const sourceId = displayCurrentId;
      if (!sourceId || !displayHasUserPrompt)
        return "Nothing to review yet — this session has no work to look at.";
      // Only once a draft does start: a refused review leaves a held first
      // send, and its Retry, where they were.
      beginFreshDraft();
      resetStagedAccount();
      const context = reviewContextForSession(
        {
          sessionId: sourceId,
          ...(displaySession?.worktreeId !== undefined
            ? { worktreeId: displaySession?.worktreeId }
            : {}),
          ...(displaySessionListItem?.projectId !== undefined
            ? { projectId: displaySessionListItem?.projectId }
            : {}),
          ...(displaySession?.originTask !== undefined
            ? { originTask: displaySession?.originTask }
            : {}),
        },
        state.worktrees,
        sessionListRef.current.sessions,
        backlogTasks,
      );
      setPendingTaskAttach(context.task ?? null);
      setPendingFileContext(null);
      setPendingWorktreeReview(null);
      setPendingProjectContext(context.projectId ?? null);
      setPendingWorktreeContext(context.worktreeId ?? null);
      setSessionReviewDraft({
        sessionId: "pending-session-review",
        text: buildSessionReviewPrompt(sourceId, extraText),
        token: Date.now(),
      });
      navigate(SESSIONS_CREATE_PATH);
      // Mobile only: the sheet is a full-screen overlay over the surface we are
      // landing on. A wide layout leaves the panel exactly as the user set it.
      if (mobileLayout) setInspectorOpen(false);
      startStagedSession({
        ...newSessionRuntimeDefaults(
          defaultNewSessionModel,
          defaultNewSessionThinking,
        ),
        agentType: reviewAgentType(context, defaultCodingAgentType),
      });
      return null;
    },
    [
      beginFreshDraft,
      displayCurrentId,
      displayHasUserPrompt,
      displaySession?.worktreeId,
      displaySession?.originTask,
      displaySessionListItem?.projectId,
      resetStagedAccount,
      state.worktrees,
      backlogTasks,
      navigate,
      mobileLayout,
      setInspectorOpen,
      startStagedSession,
      defaultNewSessionModel,
      defaultNewSessionThinking,
      defaultCodingAgentType,
    ],
  );

  /**
   * Client-executed slash commands (`SlashCommandInfo.execution === "client"`)
   * from the main chat composer. One registry, one help list — only the
   * dispatch point differs from host commands.
   */

  /**
   * Threads the worktree dock's submit action hands over, once a target is
   * picked — WITH the worktree they were written on. Two surfaces submit now
   * (the route's page and the right panel's Worktree tab, which follows the
   * session rather than the route), so the sheet cannot read its target off the
   * address bar: beside a session it would find no worktree at all, and beside
   * another worktree's page it would find the wrong one.
   */
  const [worktreeSubmission, setWorktreeSubmission] = useState<{
    worktreeId: string;
    commentIds: string[];
  } | null>(null);

  /**
   * Sending a document's comment tray (`components/DocumentComments.tsx`): its
   * comments MOVE into the chosen session's composer, and the reader follows
   * them there to add a message and send. A new session receives them on the
   * new-session page. The phone's dock sheet collapses, since both land on a
   * different screen than the one it is covering. A move storage refused
   * leaves the tray as it was and stays put: the tray reports it in place.
   */
  const sendDocumentComments = useCallback(
    async (
      trayKey: string,
      target: SendCommentsTarget,
    ): Promise<string | null> => {
      const refusal =
        target.kind === "existing"
          ? chatDriveRefusal(
              sessionListRef.current.sessions.find(
                (row) => row.id === target.sessionId,
              ),
            )
          : undefined;
      if (refusal) return refusal;
      const moved = await moveTrayToOutbox(
        trayKey,
        target.kind === "existing"
          ? composerDraftStorageKey(target.sessionId, false)
          : composerDraftStorageKey(null, true),
      );
      if ("error" in moved) return moved.error;
      if (mobileLayout) setInspectorOpen(false);
      if (target.kind === "existing") {
        navigate(sessionPath(target.sessionId));
        return null;
      }
      resetStagedAccount();
      setPendingStart(null);
      setNewSessionWindowPick(undefined);
      // Retire a failed first send even when the new draft keeps the same route.
      if (stagedSend) startNewChat();
      else navigate(SESSIONS_CREATE_PATH);
      revealNewSessionSurface();
      return null;
    },
    [
      mobileLayout,
      navigate,
      resetStagedAccount,
      revealNewSessionSurface,
      setInspectorOpen,
      stagedSend,
      startNewChat,
    ],
  );

  /**
   * Submit a document's comment tray straight to an existing session: the
   * comments (and an optional message) become its next prompt through the
   * server's prompt queue — at once when it is idle, after the running turn
   * otherwise. The sheet waits for the server's answer; only a confirmed send
   * removes the comments it sent (`lib/commentSends.ts`), and the reader stays
   * where they are.
   */
  const submitDocumentComments = useCallback(
    async (
      trayKey: string,
      sessionId: string,
      message: string,
      comments: readonly PendingChatComment[],
      clientRequestId: string,
    ): Promise<CommentSendResult> => {
      const refusal = chatDriveRefusal(
        sessionListRef.current.sessions.find((row) => row.id === sessionId),
      );
      if (refusal) return { ok: false, error: refusal };
      const result = await sendCommentsToSession({
        trayKey,
        sessionId,
        message,
        comments,
        clientRequestId,
      });
      if (result.ok) {
        const title =
          state.sessions.find((session) => session.id === sessionId)?.title ||
          "the session";
        showToast(
          `Sent ${comments.length} comment${comments.length === 1 ? "" : "s"} to ${title}.`,
        );
      }
      return result;
    },
    [state.sessions],
  );

  /**
   * Submitting a worktree review: the ONE path, shared by the page's roster and the
   * dock's action.
   */
  const submitWorktreeReview = useCallback(
    (worktreeId: string, commentIds: string[], target: SendCommentsTarget) => {
      if (target.kind === "new") {
        startWorktreeReviewDraft(worktreeId, commentIds);
        return;
      }
      if (
        chatDriveRefusal(
          sessionListRef.current.sessions.find(
            (row) => row.id === target.sessionId,
          ),
        )
      )
        return;
      const claims = isReviewSetSelection(
        state.worktreeComments[worktreeId] ?? [],
        commentIds,
      )
        ? REVIEW_SET_CLAIMS_PROMPT
        : "";
      const additionalPrompt = [target.additionalPrompt, claims]
        .filter(Boolean)
        .join("\n\n");
      actions.attachWorktreeComments({
        worktreeId,
        commentIds,
        target: {
          kind: "existing",
          sessionId: target.sessionId,
          ...(additionalPrompt ? { additionalPrompt } : {}),
        },
      });
    },
    [actions, startWorktreeReviewDraft, state.worktreeComments],
  );

  // Worktree lifecycle dialogs (create / merge / remove) live in one lazy
  // overlay mount driven by this state.
  const [worktreeOverlay, setWorktreeOverlay] = useState<{
    createForProjectId: string | null;
    mergeWorktreeId: string | null;
    removeWorktreeId: string | null;
  }>({
    createForProjectId: null,
    mergeWorktreeId: null,
    removeWorktreeId: null,
  });

  const requestMergeWorktree = useCallback((id: string) => {
    setWorktreeOverlay({
      createForProjectId: null,
      mergeWorktreeId: id,
      removeWorktreeId: null,
    });
  }, []);

  const requestRemoveWorktree = useCallback((id: string) => {
    setWorktreeOverlay({
      createForProjectId: null,
      mergeWorktreeId: null,
      removeWorktreeId: id,
    });
  }, []);

  const openCleanupReport = useCallback(
    (id: string) => navigate(worktreeCleanupPath(id)),
    [navigate],
  );
  const queueReportRow = cleanupReportId
    ? dataOf(worktreeCleanupQueue.state)?.find(
        (item) => item.worktree.id === cleanupReportId,
      )
    : undefined;
  const worktreeCleanupProps = useMemo(
    () => ({
      state: worktreeCleanupQueue.state,
      fetchedAt: worktreeCleanupQueue.fetchedAt,
      onReload: reloadWorktreeCleanup,
      onOpenReport: openCleanupReport,
      selectedId: cleanupReportId,
    }),
    [
      worktreeCleanupQueue.state,
      worktreeCleanupQueue.fetchedAt,
      reloadWorktreeCleanup,
      openCleanupReport,
      cleanupReportId,
    ],
  );

  const createWorktreeForProject = useCallback((projectId: string) => {
    setWorktreeOverlay({
      createForProjectId: projectId,
      mergeWorktreeId: null,
      removeWorktreeId: null,
    });
  }, []);

  const forkParentSessionId = displaySession?.forkOrigin?.parentSessionId;
  const forkParentEntryId = displaySession?.forkOrigin?.parentEntryId;
  // Both halves of the jump go through the reveal: the server answers where the
  // entry sits, which is what lets the transcript load back to it rather than
  // landing at the parent's tail whenever the origin is older than its window.
  const openForkOrigin = useCallback(() => {
    if (forkParentSessionId && forkParentEntryId)
      actions.revealTimelineEntry(forkParentSessionId, forkParentEntryId);
    else if (forkParentSessionId) navigate(sessionPath(forkParentSessionId));
  }, [actions, forkParentEntryId, forkParentSessionId, navigate]);

  // The transcript's fork-boundary marker: the parent's title, and the same
  // "open the source message" jump the branch panel offers. Kept off
  // `state.sessions` identity so an unrelated session-list update does not hand
  // the transcript a new object (see `src/CLAUDE.md`).
  const forkParentTitle = forkParentSessionId
    ? state.sessions.find((s) => s.id === forkParentSessionId)?.title
    : undefined;

  const transcriptFocus = useTranscriptFocus({
    actions,
    sessionId: displaySession?.sessionId,
    onOpenDocument: navigate,
  });
  const { setMessageFocus } = transcriptFocus;
  const transcriptForkBoundary = useMemo(
    () =>
      forkParentSessionId
        ? {
            parentTitle: forkParentTitle ?? "parent session",
            onOpen: openForkOrigin,
          }
        : undefined,
    [forkParentSessionId, forkParentTitle, openForkOrigin],
  );

  const branchInfo = useMemo<BranchPanelInfo | null>(() => {
    const current = displaySession;
    if (!current) return null;
    const currentItem = state.sessions.find((s) => s.id === current.sessionId);
    const currentTitle = currentItem?.title ?? "Current session";
    const origin = current.forkOrigin;
    const parentItem = origin
      ? state.sessions.find(
          (s) => origin.parentSessionId && s.id === origin.parentSessionId,
        )
      : undefined;
    const children = state.sessions
      .filter((s) => {
        const childOrigin = s.forkOrigin;
        if (!childOrigin) return false;
        return childOrigin.parentSessionId === current.sessionId;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((child) => ({
        id: child.id,
        title: child.title,
        subtitle: "Forked from this session",
        onOpen: () => navigate(sessionPath(child.id)),
      }));

    const parentId = origin
      ? (origin.parentSessionId ?? origin.parentSessionFile)
      : undefined;
    if (!origin && children.length === 0) return null;
    return {
      currentTitle,
      ...(parentId !== undefined
        ? {
            parent: {
              id: parentId,
              title: parentItem?.title ?? "Parent session",
              subtitle: origin?.parentEntryId
                ? "Open source message"
                : "Open parent session",
              onOpen: openForkOrigin,
            },
          }
        : {}),
      children,
    };
  }, [displaySession, state.sessions, navigate, openForkOrigin]);

  const currentContextInfo =
    displayContextInfo?.sessionId === displayCurrentId
      ? displayContextInfo
      : null;
  const currentThinkingLevel = displaySession?.thinkingLevel ?? "off";
  // The displayed session's harness/agentType (server-populated, or staged on the
  // optimistic session). Defaults to a fresh pi assistant on the new-chat landing.
  const displayHarness =
    displaySession?.harness ?? displaySessionListItem?.harness ?? "pi";
  const displayAgentType: AgentType = displaySession?.agentType ?? "assistant";
  // On the new-chat landing, show the agent-type picker in the Composer top-left.
  // It stays visible for a staged (optimistic) non-pi session too — staging a
  // Claude model must not look like the chat already started; the picker only
  // disappears once the session actually has messages (i.e. after the first
  // prompt, which also navigates to /sessions/<id> off this route).
  const isNewChatRoute = route.name === "new" || route.name === "sessions";
  // The first-run welcome stands in for the New Session screen and focuses the
  // shell on it: no side panels, top bar or edge-back while it shows.
  const welcomeScreen = firstRun && isNewChatRoute;
  // Guided setup is the Personal Assistant's chat in the same focused shell.
  const setupScreen = guidedSetup && route.name === "permanentAssistant";
  const focusedShell = welcomeScreen || setupScreen;
  // Setup begins where the welcome screen was (or wherever the account was
  // finished, Settings included) and lives at the assistant: New Session leads
  // back to it while setup lasts, replacing the redirecting entry.
  const onboardingSeen = useRef(state.onboarding);
  // Finishing rotates the assistant, but `/assistant` keeps showing the setup
  // conversation, which runs nothing more. Once its turn has ended (so the
  // closing reply is not cut off), the current conversation replaces it.
  const reopenAfterSetup = useRef(false);
  useEffect(() => {
    const before = onboardingSeen.current;
    onboardingSeen.current = state.onboarding;
    if (
      before === "setup" &&
      state.onboarding === "complete" &&
      route.name === "permanentAssistant"
    )
      reopenAfterSetup.current = true;
    if (state.onboarding !== "setup") return;
    if (isNewChatRoute) navigate(PERMANENT_ASSISTANT_PATH, { replace: true });
    else if (before === "pending" && route.name !== "permanentAssistant")
      navigate(PERMANENT_ASSISTANT_PATH);
  }, [state.onboarding, isNewChatRoute, route.name, navigate]);
  useEffect(() => {
    if (!reopenAfterSetup.current) return;
    if (route.name !== "permanentAssistant") {
      // Coming back opens the current conversation anyway.
      reopenAfterSetup.current = false;
      return;
    }
    if (state.streaming) return;
    reopenAfterSetup.current = false;
    reopenPermanentAssistant();
  }, [state.onboarding, state.streaming, route.name, reopenPermanentAssistant]);
  // A send the server refused because it went to the finished setup
  // conversation (a retained view or a deep link) lands on the current one.
  const setupRefusalsSeen = useRef(state.setupFinishedRefusals);
  useEffect(() => {
    if (state.setupFinishedRefusals === setupRefusalsSeen.current) return;
    setupRefusalsSeen.current = state.setupFinishedRefusals;
    reopenPermanentAssistant();
  }, [state.setupFinishedRefusals, reopenPermanentAssistant]);
  // The app's greeting above the setup transcript; stable while the name is,
  // so the transcript does not redraw for it.
  const setupAssistantName = state.settings.permanentAssistant.name;
  const setupGreeting = useMemo(
    () =>
      setupScreen ? (
        <Suspense fallback={null}>
          <GuidedSetupGreeting assistantName={setupAssistantName} />
        </Suspense>
      ) : undefined,
    [setupScreen, setupAssistantName],
  );
  // The account Automatic would land on for the staged model, as the server's
  // router sees it now (`previewAutomaticAccount`). Refetched when the model,
  // effort, enterprise requirement, accounts or their usage change.
  const automaticPreviewModel =
    isNewChatRoute &&
    credentialProfileId === null &&
    credentialProfileProjection &&
    displaySession?.model
      ? displaySession.model
      : undefined;
  const automaticPreviewFetch = useFetchState<AccountPickPreviewResult>(
    automaticPreviewModel
      ? JSON.stringify([
          automaticPreviewModel.provider,
          automaticPreviewModel.id,
          currentThinkingLevel,
          requiresEnterprise,
          credentialProfiles.map(
            (profile) =>
              `${profile.id}:${profile.enabled}:${profile.enterprise}:${JSON.stringify(profile.health)}`,
          ),
          (state.usageIndicators ?? []).map(
            (indicator) => `${indicator.profileId}:${indicator.fetchedAt}`,
          ),
        ])
      : null,
    (_key, signal) =>
      previewAutomaticAccount(
        {
          model: {
            provider: automaticPreviewModel!.provider,
            modelId: automaticPreviewModel!.id,
          },
          thinkingLevel: currentThinkingLevel,
          requiresEnterprise,
        },
        signal,
      ),
  );
  const automaticPreviewName = (() => {
    const preview = dataOf(automaticPreviewFetch.state);
    const name = credentialProfiles.find(
      (profile) => profile.id === preview?.profileId,
    )?.name;
    const limited = limitedAccountDescription(preview?.limited);
    return name && limited ? `${name} · ${limited}` : name;
  })();
  /** This browser's own worktree-provisioning card reports a failed checkout. */
  const provisionFailed =
    provisionCardOwned && state.worktreeProvision?.state === "failed";
  const showAgentTypePicker =
    isNewChatRoute &&
    !welcomeScreen &&
    !displayHasMessages &&
    availableAgentTypes.length > 1;
  // The composable staged-context bar (Project + Worktree + Task, plus a staged
  // Knowledge entry / comment-review bundle) shows on a fresh new-chat surface.
  const showContextPicker =
    isNewChatRoute && !welcomeScreen && !displayHasUserPrompt && !sendInFlight;
  // A project-only draft starts in its main checkout as Developer. Wait for
  // the worktree subscription if necessary, but never replace a staged runtime
  // or object handoff. Writing the record also makes this a one-time default:
  // removing the worktree or changing persona afterwards remains the user's pick.
  useEffect(() => {
    if (
      !showContextPicker ||
      stagedSend ||
      !pendingProjectContext ||
      pendingStart ||
      pendingWorktreeContext ||
      pendingNewWorktree ||
      pendingTaskAttach ||
      pendingFileContext ||
      pendingWorktreeReview ||
      sessionReviewDraft ||
      !availableAgentTypes.includes("developer") ||
      !stagedStart
    )
      return;
    const main = state.worktrees?.find(
      (worktree) =>
        worktree.projectId === pendingProjectContext &&
        worktree.isMain &&
        !worktree.removedAt,
    );
    if (!main) return;
    const record = stagedSessionRecord({
      ...stagedStart,
      id: createClientId(),
      agentType: "developer",
      mode: stagedStart.mode,
    });
    projectDefaultRef.current = { record, worktreeId: main.id };
    setPendingWorktreeContext(main.id);
    setPendingStart(record);
  }, [
    showContextPicker,
    stagedSend,
    pendingProjectContext,
    pendingStart,
    pendingWorktreeContext,
    pendingNewWorktree,
    pendingTaskAttach,
    pendingFileContext,
    pendingWorktreeReview,
    sessionReviewDraft,
    availableAgentTypes,
    stagedStart,
    state.worktrees,
  ]);
  // Developer sessions require a worktree (server-enforced): while one is
  // staged without it, sending is blocked and the composer hint/auto-open
  // steer to the Worktree picker. A staged "+ New worktree" satisfies it — the
  // first send provisions one before the session exists.
  const newSessionNeedsWorktree =
    isNewChatRoute &&
    !displayHasUserPrompt &&
    !sendInFlight &&
    displayAgentType === "developer" &&
    !pendingWorktreeContext &&
    !pendingNewWorktree;
  // A pull request's review draft opens before its checkout exists: Send waits
  // for the server's verified checkout, so the session can only start in it.
  // The draft's preparation line says why, so no hint repeats it.
  const reviewCheckoutPending =
    isNewChatRoute &&
    !displayHasUserPrompt &&
    !sendInFlight &&
    pullRequestReview.blocksSend;
  const showReviewPreparation =
    isNewChatRoute && !displayHasUserPrompt && !sendInFlight;
  // The quick start's worktree row shows the checkout the draft is locked to.
  const reviewLock = pullRequestReview.lock;
  const reviewCheckout = reviewLock
    ? {
        number: reviewLock.item.number,
        branch: reviewLock.item.headBranch,
        failed: reviewLock.phase.status === "error",
        onRetry: pullRequestReview.retry,
      }
    : null;
  // The worktree an EXISTING session ran in is gone (Task 321). The server
  // refuses every run until the user acknowledges running in the app directory,
  // so the composer stays disabled behind the banner that offers exactly that.
  const worktreeMissing = Boolean(displaySession?.worktreeMissing);
  const firstPromptRuntime = firstPromptRuntimeSelection(
    displaySession,
    stagedStart,
  );
  const draftRuntimeRefusal =
    isNewChatRoute && "refused" in firstPromptRuntime
      ? firstPromptRuntime.refused
      : undefined;
  // The welcome screen's composer is inert and says why itself; the "no
  // visible models" reason would only repeat that as an error.
  const credentialProfileSendBlockedReason =
    isNewChatRoute && !welcomeScreen && !displayHasUserPrompt && !sendInFlight
      ? credentialProfileProjectionBlockReason(
          credentialProfileFetch.state,
          { profileId: credentialProfileId, requiresEnterprise },
          newSessionAccountModels !== undefined ? pickerModels : undefined,
          displaySession?.model,
          (pendingStart ?? stagedStart)?.agent !== undefined,
        )
      : undefined;
  const credentialProfileSendBlocked =
    isNewChatRoute &&
    !displayHasUserPrompt &&
    !sendInFlight &&
    credentialProfileProjectionBlocksSend(credentialProfileFetch.state);
  // Worktrees for the new-session pickers (hero row + context sheet), most
  // recently worked-on first (session activity, falling back to the record).
  const orderedWorktrees = useMemo(
    () => orderWorktreesByActivity(state.worktrees ?? [], state.sessions),
    [state.worktrees, state.sessions],
  );
  // Projects share the picker-only recency rule: the browser keeps its stable
  // registry order, while selection surfaces lead with recently active work.
  const orderedPickerProjects = useMemo(
    () => orderProjectsByActivity(projects, state.sessions, backlogTasks),
    [projects, state.sessions, backlogTasks],
  );
  // The optimistic session shell (`lib/newSessionShell.ts`): from the first send
  // until the URL lands on the session it created, this surface renders as if
  // that session existed. Its context comes from the HELD send once the pickers
  // have been cleared by that send — the staged values are gone by then, and
  // rebuilding the identity from empty pickers would blank the header mid-boot.
  const stagedWorktreeId =
    stagedSend?.input?.worktreeId ?? pendingWorktreeContext;
  const stagedProjectId = stagedSend?.input
    ? (stagedSend.input.projectId ?? stagedSend.input.createWorktreeInProjectId)
    : pendingProjectContext;
  const modelNameValue =
    displaySession?.model?.name ?? displaySession?.model?.id;
  const worktreeNameValue = orderedWorktrees.find(
    (worktree) => worktree.id === stagedWorktreeId,
  )?.branch;
  const projectNameValue = projects.find(
    (project) => project.id === stagedProjectId,
  )?.name;
  const sessionShell = newSessionShell({
    isNewChatRoute,
    firstSendPending,
    ...(displaySessionListItem?.title !== undefined
      ? {
          sessionTitle: displaySessionListItem.title,
          sessionTitleGenerationPending:
            displaySessionListItem.titleGenerationPending === true,
        }
      : {}),
    autoNamingEnabled: state.settings.sessionNaming.enabled,
    ...(modelNameValue !== undefined ? { modelName: modelNameValue } : {}),
    ...(stagedWorktreeId
      ? {
          ...(worktreeNameValue !== undefined
            ? { worktreeName: worktreeNameValue }
            : {}),
        }
      : {}),
    newWorktree: stagedSend?.input
      ? Boolean(stagedSend.input.createWorktreeInProjectId)
      : pendingNewWorktree,
    ...(stagedProjectId
      ? {
          ...(projectNameValue !== undefined
            ? { projectName: projectNameValue }
            : {}),
        }
      : {}),
    agentResponding:
      displayStreaming ||
      // The provisioning card is an assistant row that is not the agent talking.
      displayMessages.some(
        (message) =>
          message.role === "assistant" &&
          message.id !== WORKTREE_PROVISION_MESSAGE_ID,
      ),
    worktreeNarrationVisible: provisionCardOwned,
    provisionFailed,
    error: state.error,
    sendLanded: staged.landed,
  });
  /**
   * The staged send reported a blocker AND created nothing (`retryable`). Both
   * halves matter: a failure claim is also a claim that this send can be run
   * again, and once its session exists running it again makes a second one.
   * Only `landed` settles that — the error itself cannot, since a plain server
   * error carries nothing to correlate it with this send.
   */
  const firstSendFailed = sessionShell.retryable;
  /**
   * A failed first send may have created NO session at all — provisioning that
   * never produced a checkout, a model the account cannot run. The surface must
   * therefore stay in first-send mode: an ordinary `prompt` would be driven into
   * whichever session this connection still views (there is no detach message),
   * silently starting a turn somewhere else entirely. The next composer send
   * re-issues the held first send instead, carrying the new text under its
   * original clientRequestId so the prompt shows once.
   *
   * Only a `harnessSend` can be re-issued that way. A review handoff has no
   * such input, so the composer's next send falls through to an ordinary first
   * send — which creates its own session and therefore cannot misdeliver
   * either; its own Retry (the narration's) is what re-runs the handoff.
   */
  const firstSendRetryPending = firstSendFailed && stagedSend?.input != null;
  // The new-session screen needs no header on any layout: it said "New Session"
  // over a screen that is visibly a new session, offered nothing to comment on,
  // and its subtitle described a session that does not exist yet (down to a
  // Copy session ID for a draft); on a phone back is in the dock's row. Once the
  // first prompt is sent that stops being true — the screen is a session being
  // created, and the row carries the identity the transcript never states plus
  // the bootstrap's progress.
  const chatHeaderHidden =
    focusedShell || (route.name === "new" && !sessionShell.bootstrapping);
  const displaySessionTitle =
    route.name === "permanentAssistant"
      ? state.settings.permanentAssistant.name || "Personal Assistant"
      : isNewChatRoute
        ? sessionShell.title
        : (displaySessionListItem?.title ??
          (route.name === "session" ? UNLABELED_SESSION_TITLE : "New Session"));
  const displaySessionTitleGenerationPending =
    route.name !== "permanentAssistant" &&
    (isNewChatRoute
      ? sessionShell.titleGenerationPending
      : displaySessionListItem?.titleGenerationPending === true);
  // The header's one compact row holds a second, smaller line when the session
  // works in a worktree: its branch and uncommitted changes, so the space
  // beside the title says where the work lands without opening the inspector.
  const displayWorktreeBranch = displayWorktreeId
    ? (displayWorktreeStatus?.branch ??
      state.worktrees?.find((worktree) => worktree.id === displayWorktreeId)
        ?.branch)
    : undefined;
  const sessionTitleText = (
    <SessionTitleText
      title={displaySessionTitle}
      pending={displaySessionTitleGenerationPending}
    />
  );
  // The project the session works for: its own, else its worktree's.
  const displayProjectId =
    displaySessionListItem?.projectId ??
    (displayWorktreeId
      ? state.worktrees?.find((worktree) => worktree.id === displayWorktreeId)
          ?.projectId
      : undefined);
  const displayProject = displayProjectId
    ? projectsById.get(displayProjectId)
    : undefined;
  // The Task it works on: the one it was started from, else the first it links.
  const displayTask =
    displaySession?.originTask ?? displaySession?.relatedGlobalTasks?.[0];
  // The title is a heading; the line under it says where the work lives —
  // its project and its worktree (branch and uncommitted changes) — and each
  // of those is a link of its own.
  // The header chip's Schedule (AC12): the replica's own row, so the memoized
  // chip redraws only when that Schedule changes.
  const displaySessionId = displaySession?.sessionId;
  const headerSchedule = useMemo(
    () =>
      displaySessionId
        ? nextRepeatingForSession(state.schedules, displaySessionId)
        : undefined,
    [state.schedules, displaySessionId],
  );
  // The header chip's active Watches (`docs/watches.md`).
  const headerWatches = useMemo(() => {
    if (!displaySessionId) return undefined;
    const active = activeWatchesForSession(state.watches, displaySessionId);
    return active.length ? active : undefined;
  }, [state.watches, displaySessionId]);
  const sessionTitleLine =
    headerSchedule || headerWatches ? (
      <div className="flex min-w-0 items-center gap-1.5">
        <h2 className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground">
          {sessionTitleText}
        </h2>
        {headerSchedule ? (
          <ScheduleHeaderChip schedule={headerSchedule} onOpen={navigate} />
        ) : null}
        {headerWatches ? (
          <WatchHeaderChip watches={headerWatches} onOpen={navigate} />
        ) : null}
      </div>
    ) : (
      <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
        {sessionTitleText}
      </h2>
    );
  const titleLink =
    "h-auto min-w-0 cursor-pointer justify-start gap-1 p-0 text-left text-xs font-normal text-muted-foreground hover:text-foreground hover:no-underline";
  const sessionTitleHeading =
    displayProject || displayWorktreeBranch || displayTask ? (
      <div className="flex min-w-0 flex-col">
        {sessionTitleLine}
        {/* Responsive by its own width (`@container`): the project gives way
            to its key first, then the branch shortens with an ellipsis — the
            line never runs into the header's buttons. */}
        <div className="@container flex min-w-0 items-center justify-start gap-1.5">
          {[
            displayProject ? (
              <Button
                key="project"
                variant="link"
                className={`${titleLink} max-w-1/2 shrink-0`}
                title={`Open project ${displayProject.name}`}
                onClick={() => navigate(projectPath(displayProject.id))}
              >
                <FolderKanban
                  aria-hidden
                  className="size-3 shrink-0"
                  style={{ color: projectColor(displayProject).dot }}
                />
                <span className="hidden min-w-0 truncate @[22rem]:inline">
                  {displayProject.name}
                </span>
                <span className="min-w-0 truncate @[22rem]:hidden">
                  {projectDisplayKey(displayProject)}
                </span>
              </Button>
            ) : null,
            displayWorktreeBranch && displayWorktreeId ? (
              <Button
                key="worktree"
                variant="link"
                className={`${titleLink} shrink`}
                title="Open this session's worktree changes"
                onClick={() =>
                  navigate(worktreePath(displayWorktreeId, "changes"))
                }
              >
                <GitBranch className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 truncate font-mono">
                  {displayWorktreeBranch}
                </span>
                {displayWorktreeStatus &&
                (displayWorktreeStatus.additions > 0 ||
                  displayWorktreeStatus.deletions > 0) ? (
                  <span
                    className="shrink-0 tabular-nums"
                    title="Uncommitted line changes in the worktree"
                  >
                    <span className="text-success">
                      +{displayWorktreeStatus.additions}
                    </span>{" "}
                    <span className="text-destructive">
                      −{displayWorktreeStatus.deletions}
                    </span>
                  </span>
                ) : null}
              </Button>
            ) : null,
            displayTask ? (
              <Button
                key="task"
                variant="link"
                className={`${titleLink} max-w-1/3 shrink`}
                title={`Open task: ${displayTask.title}`}
                onClick={() => navigate(taskPath(displayTask.id))}
              >
                <ClipboardList aria-hidden className="size-3 shrink-0" />
                {/* The id first: it is what a prompt or a commit names. */}
                <span className="shrink-0 font-mono">
                  Task-{displayTask.id}
                </span>
                <span className="min-w-0 truncate">{displayTask.title}</span>
              </Button>
            ) : null,
          ]
            .filter(Boolean)
            // Project, worktree, task — left to right, a quiet dot between.
            .flatMap((item, index) =>
              index === 0
                ? [item]
                : [
                    <span
                      key={`separator-${index}`}
                      aria-hidden
                      className="shrink-0 text-xs text-muted-foreground/60"
                    >
                      ·
                    </span>,
                    item,
                  ],
            )}
        </div>
      </div>
    ) : (
      sessionTitleLine
    );
  // The agentType applied to whatever harness the new chat picks (the top-left
  // agent picker drives this for ALL harnesses now).
  const agentTypeForPicker: AgentType = displayAgentType;

  // Model/provider locking is scoped to the displayed session's own first user
  // prompt. Fresh new-chat routes and unprompted sessions must remain free to
  // switch provider, regardless of any other session that was previously active.
  const runtimeHasStarted = isNewChatRoute ? false : displayHasUserPrompt;
  // Full option (capabilities included) behind a provider/model pair. The picker
  // list alone is not enough on an account switch: the pair being staged comes
  // from the profile the user is switching TO, whose models are not in
  // `pickerModels` until `credentialProfileId` state catches up.
  const findModelOption = useCallback(
    (provider: string, id: string): ModelOption | undefined => {
      const matches = (model: ModelOption) =>
        model.provider === provider && model.id === id;
      return (
        pickerModels.find(matches) ??
        Object.values(credentialProfileModels).flat().find(matches) ??
        state.models.find(matches)
      );
    },
    [pickerModels, credentialProfileModels, state.models],
  );
  const runtimeActions = useMemo<AssistantActions>(
    () => ({
      ...actions,
      setModel: (provider, id) => {
        if (displayDriveRefusal) return;
        const harness = executableHarnessForModelProvider(provider);
        if (!harness) return;
        // A started session changes from its next turn: the pick becomes its
        // pending selection (`docs/session-runtime-switching.md`), and nothing
        // here touches what new chats default to.
        if (runtimeHasStarted && displayCurrentId) {
          actions.setPendingRuntime(displayCurrentId, {
            model: { provider, id },
          });
          return;
        }
        // Keep the new-session account aligned even when this was an existing
        // session's model picker: an explicit account that does not serve this
        // model cannot run it, so the staged choice goes back to Automatic. An
        // account picked in this same event was already set by its handler
        // (this closure may still hold the previous one).
        const explicitProfileId = explicitProfileForNextModel.current;
        explicitProfileForNextModel.current = null;
        if (
          explicitProfileId === null &&
          credentialProfileId !== null &&
          !activeCredentialProfiles.some(
            (profile) =>
              profile.id === credentialProfileId &&
              accountServesModel(profile, provider),
          )
        )
          setCredentialProfileId(null);
        // Remember this explicit model pick as the default for future new
        // chats. The account is not remembered: each new session starts on
        // Automatic.
        update({ lastModelKey: modelKey({ provider, id }) });
        if (isNewChatRoute && !runtimeHasStarted) {
          startStagedSession({
            // Keep the staged identity across a harness switch too: it keys the
            // composer's per-session state, so minting a fresh id here threw
            // away an already-typed prompt (or a staged /review draft) the
            // moment the user moved from Claude to OpenAI or back.
            ...(pendingStart?.id !== undefined ? { id: pendingStart?.id } : {}),
            harness,
            agentType: agentTypeForPicker,
            provider,
            modelId: id,
            // Levels are not portable between models (Claude has no
            // minimal/max, some Claude models no off): keep the user's level
            // where the target accepts it and map it to the nearest one it does.
            thinkingLevel: clampThinkingLevelForModel(
              findModelOption(provider, id),
              currentThinkingLevel,
            ),
            // Restage: changing the model does not change the staged mode,
            // nor the role; what runs a role is the user's choice.
            mode: (pendingStart ?? stagedStart)?.mode,
            agent: (pendingStart ?? stagedStart)?.agent,
          });
          return;
        }

        if (isOptimisticHarness(harness)) {
          actions.setModel(provider, id);
          return;
        }

        actions.setModel(provider, id);
      },
      setThinkingLevel: (level) => {
        if (displayDriveRefusal || !isHarness(displayHarness)) return;
        if (runtimeHasStarted && displayCurrentId) {
          actions.setPendingRuntime(displayCurrentId, { thinkingLevel: level });
          return;
        }
        // Remember this explicit pick as the default for future new chats.
        update({ lastThinkingLevel: level });
        if (isNewChatRoute && !runtimeHasStarted) {
          const current = pendingStart ?? stagedStart;
          startStagedSession({
            ...(!(current?.id === "pending-pi-session")
              ? { ...(current?.id !== undefined ? { id: current?.id } : {}) }
              : {}),
            harness: displayHarness,
            agentType: agentTypeForPicker,
            ...(current?.provider !== undefined
              ? { provider: current?.provider }
              : {}),
            ...(current?.modelId !== undefined
              ? { modelId: current?.modelId }
              : {}),
            thinkingLevel: level,
            // Restage: changing the thinking level changes neither the mode
            // nor the role.
            mode: current?.mode,
            agent: current?.agent,
          });
        } else {
          actions.setThinkingLevel(level);
        }
      },
      setSessionMode: (mode) => {
        if (displayDriveRefusal || !isHarness(displayHarness)) return;
        // Staged: mode is client state until the first send creates the
        // session. Live: the server record is authoritative and echoes back
        // through the session state broadcast.
        if (isNewChatRoute && !runtimeHasStarted) {
          const current = pendingStart ?? stagedStart;
          startStagedSession({
            ...(!(current?.id === "pending-pi-session")
              ? { ...(current?.id !== undefined ? { id: current?.id } : {}) }
              : {}),
            harness: displayHarness,
            agentType: agentTypeForPicker,
            ...(current?.provider !== undefined
              ? { provider: current?.provider }
              : {}),
            ...(current?.modelId !== undefined
              ? { modelId: current?.modelId }
              : {}),
            thinkingLevel: current?.thinkingLevel ?? currentThinkingLevel,
            mode,
            // Build/Plan is not what runs the session: the agent stays.
            agent: current?.agent,
          });
        } else {
          actions.setSessionMode(mode);
        }
      },
    }),
    [
      actions,
      isNewChatRoute,
      runtimeHasStarted,
      displayCurrentId,
      displayHarness,
      displayDriveRefusal,
      currentThinkingLevel,
      startStagedSession,
      pendingStart,
      stagedStart,
      agentTypeForPicker,
      activeCredentialProfiles,
      credentialProfileId,
      findModelOption,
      update,
    ],
  );

  /**
   * Stage a fresh session as the agent definition `name` (or drop it): its
   * persona and a pre-filled model and effort in one restage, on an account
   * of that model's provider. The pickers stay free afterwards: the first
   * send runs the role on whatever they show then.
   */
  const stageAgent = (name: string | null) => {
    // A review handoff creates its session without a first send, so it cannot
    // start as an agent: the row is not offered for that draft.
    if (route.name !== "new" || runtimeHasStarted || pendingWorktreeReview)
      return;
    if (name === null) {
      // Back to a plain session on the same runtime. Only a staged record can
      // carry an agent.
      if (pendingStart) setPendingStart(withoutAgent(pendingStart));
      return;
    }
    const draft = agentDraft(
      dataOf(state.agentLibrary),
      name,
      activeCredentialProfiles,
      credentialProfileId,
    );
    if (!draft) return;
    const { accountId, ...runtime } = draft;
    setAgentAccount(accountId);
    const current = pendingStart ?? stagedStart;
    startStagedSession({
      ...(current?.id !== undefined && current.id !== "pending-pi-session"
        ? { id: current.id }
        : {}),
      ...runtime,
      mode: current?.mode,
    });
  };
  useStagedAgentReconcile({
    active: route.name === "new",
    list: dataOf(state.agentLibrary),
    pendingStart,
    setPendingStart,
  });
  /**
   * The draft as the pickers show it this render: what a re-issued first send
   * runs (`reissuedFirstSend`), whichever control re-issues it.
   */
  const draftId = (pendingStart ?? stagedStart)?.id;
  const draftRuntime =
    displayDriveRefusal || "refused" in firstPromptRuntime
      ? null
      : ({
          ...(draftId !== undefined && draftId !== "pending-pi-session"
            ? { id: draftId }
            : {}),
          ...firstPromptRuntime,
          agentType: displayAgentType,
          ...(credentialProfileId !== null ? { credentialProfileId } : {}),
          requiresEnterprise,
          agent: (pendingStart ?? stagedStart)?.agent,
          ...(newSessionWindow !== undefined
            ? { compactionWindow: newSessionWindow }
            : {}),
        } satisfies DraftRuntime);
  const draftRuntimeRef = useRef(draftRuntime);
  draftRuntimeRef.current = draftRuntime;
  // "Remember these choices" on the review draft: the runtime, persona and
  // agent the draft shows become Start review's saved defaults. The prompt is
  // not taken — the draft's text is this pull request's, not a template.
  const reviewChoices = draftRuntime
    ? reviewDefaultsFromDraft(draftRuntime)
    : null;
  const savedReview = state.settings.pullRequestReview;
  const reviewChoicesRemembered =
    reviewChoices !== null &&
    savedReview.defaultsSaved &&
    savedReview.provider === reviewChoices.provider &&
    savedReview.modelId === reviewChoices.modelId &&
    savedReview.thinkingLevel === reviewChoices.thinkingLevel &&
    (savedReview.credentialProfileId ?? "") ===
      reviewChoices.credentialProfileId &&
    savedReview.agentType === reviewChoices.agentType &&
    savedReview.agent === reviewChoices.agent;
  const rememberReviewChoices = useCallback(() => {
    const runtime = draftRuntimeRef.current;
    if (!runtime) return;
    const choices = reviewDefaultsFromDraft(runtime);
    if (!choices) return;
    actions.writeSettings(
      Object.entries({ ...choices, defaultsSaved: true }).map(
        ([key, value]) => ({ path: `pullRequestReview.${key}`, value }),
      ),
    );
  }, [actions]);
  // The account the shown session runs on: fixed at its first prompt, the
  // staged pick before that. The inspector's Profile and the composer's
  // runtime line both state it.
  const displayCredentialProfileId = displayDriveRefusal
    ? undefined
    : (displaySessionListItem?.credentialProfileId ??
      (!runtimeHasStarted ? credentialProfileId : undefined));
  const displayCredentialProfile = credentialProfiles.find(
    (item) => item.id === displayCredentialProfileId,
  );
  // A staged Automatic session has no account until the server picks one at the
  // first send; the composer's runtime line says so instead of naming none.
  const displayAccountName =
    displayCredentialProfile?.name ??
    (displayCredentialProfileId === null
      ? requiresEnterprise
        ? "Automatic · enterprise"
        : "Automatic"
      : undefined);
  // Stage WHO runs the new session: an explicit account or Automatic (null),
  // and whether only enterprise accounts may run it. Switching keeps WHAT runs
  // it as far as the new choice allows, instead of snapping back to its first
  // model at "off" thinking.
  const selectNewSessionAccount = (id: string | null, enterprise: boolean) => {
    const profile =
      id === null
        ? undefined
        : activeCredentialProfiles.find((item) => item.id === id);
    const { model } = carryOverRuntimeSelection({
      model: displaySession?.model,
      thinkingLevel: currentThinkingLevel,
      fromModels: pickerModels,
      toModels: visibleModels(
        (id === null
          ? automaticModels(credentialProfiles, credentialProfileModels, {
              requiresEnterprise: enterprise,
            })
          : credentialProfileModels[id]) ?? [],
        state.settings,
      ),
    });
    explicitProfileForNextModel.current = id;
    // Before staging, so the flushSync in `startStagedSession` commits the new
    // account and its models together — otherwise the carried model is
    // momentarily absent from `pickerModels` and the rows render it stripped of
    // its capabilities.
    setCredentialProfileId(id);
    setRequiresEnterprise(enterprise);
    if (model) {
      // The carried thinking level is not passed on: `setModel` clamps the
      // current level against this very model, which is the same mapping.
      runtimeActions.setModel(model.provider, model.id);
    } else if (profile && isNewChatRoute && !runtimeHasStarted) {
      startStagedSession({
        harness: ACCOUNT_KINDS[profile.provider].harness,
        agentType: agentTypeForPicker,
        thinkingLevel: "off",
        // Restage: switching WHO runs the session keeps its mode and role.
        mode: (pendingStart ?? stagedStart)?.mode,
        agent: (pendingStart ?? stagedStart)?.agent,
      });
    }
  };
  // A started session changes model only on its harness and bound account.
  const displayAccountModels =
    displayCredentialProfileId != null
      ? credentialProfileModels[displayCredentialProfileId]
      : undefined;
  const isModelDisabled = useCallback(
    (model: ModelOption) =>
      startedModelDisabled(
        {
          harness: displayHarness,
          started: runtimeHasStarted,
          account: displayCredentialProfile,
          accountModels: displayAccountModels,
        },
        model,
      ),
    [
      displayHarness,
      runtimeHasStarted,
      displayCredentialProfile,
      displayAccountModels,
    ],
  );
  const sessionTasks = displaySession?.tasks ?? [];
  const relatedGlobalTasks = displaySession?.relatedGlobalTasks ?? [];
  const sessionOriginTask = displaySession?.originTask;
  const chatHeaderGlyph = sessionHeaderIcon("session", {
    harness: displayHarness,
    agentType: displayAgentType,
  }).icon;
  // A staged session has no durable id to fingerprint and no plan to count: the
  // second line carries the identity the user picked instead (model, and where
  // the session will run), and the copy affordance waits for a real id.
  const copySessionId =
    displayCurrentId && !shownOptimisticSession
      ? () => {
          void copyWithToast(displayCurrentId, {
            successMessage: "Session ID copied",
          }).then((ok) => {
            if (!ok) return;
            setSessionIdCopied(true);
            window.setTimeout(() => setSessionIdCopied(false), 1200);
          });
        }
      : undefined;
  const sessionArtifacts = displaySession?.artifacts ?? [];
  const pendingPostReloadContinuation =
    displaySession?.pendingPostReloadContinuation;
  const browserRuntimes = displaySession?.browserRuntimes ?? [];

  // The inspector resolves related objects from the Backlog and Project lists;
  // make sure both are loaded when an object detail route is open.
  const inspectorObjectRoute =
    ((route.name === "tasks" ||
      route.name === "projects" ||
      route.name === "worktrees") &&
      !!route.id) ||
    pullRequestTarget !== null;
  useEffect(() => {
    if (!state.connected || !inspectorObjectRoute) return;
    if (!backlogLoaded) loadBacklog();
    if (!projectsLoaded) loadProjects();
  }, [
    state.connected,
    inspectorObjectRoute,
    backlogLoaded,
    loadBacklog,
    projectsLoaded,
    loadProjects,
  ]);

  // Always switch to a freshly forked session as soon as the server confirms it.
  // The reducer already swaps in the fork's state/messages, so this navigation is
  // just an in-app route transition (no extra load) that keeps the URL in sync.
  // Consumed BY TOKEN, like `messageReveal` below and as `useAssistant`'s
  // `ForkSwitch` documents: it names a navigation the app performs once, not a
  // state it stays in. So the TOKEN is the only trigger and the id is read when
  // it moves — listing the id would make a fork's arrival and its id two
  // separate reasons to navigate, and listing the token without reading it is a
  // dependency the linter drops.
  const forkSwitchToken = state.forkSwitch?.token;
  const forkSwitchIdRef = useRef(state.forkSwitch?.sessionId);
  forkSwitchIdRef.current = state.forkSwitch?.sessionId;
  useEffect(() => {
    if (forkSwitchToken === undefined) return;
    const id = forkSwitchIdRef.current;
    if (id) navigate(sessionPath(id));
  }, [forkSwitchToken, navigate]);

  // A resolved jump: go to the session holding the message and address the
  // message itself in the URL, so the position survives a reload or a shared
  // link. The hash is the ADDRESS only — the transcript owns its own scrollTop
  // (see `useTranscriptScroll`), so `focusEntry` below is what performs the jump
  // once `useAssistant` has loaded the row into the window.
  const revealToken = state.messageReveal?.token;
  const revealSessionId = state.messageReveal?.sessionId;
  const revealEntryId = state.messageReveal?.entryId;
  // The viewed session decides only WHETHER to warm a timeline, so it is read
  // through a ref: as a dependency it would re-run this effect the moment its
  // own navigation landed, and `navigate` compares without the hash — so the
  // same jump would push a second history entry.
  const viewedForRevealRef = useRef(state.session?.sessionId);
  viewedForRevealRef.current = state.session?.sessionId;
  useEffect(() => {
    if (revealToken === undefined || !revealSessionId || !revealEntryId) return;
    setMessageFocus({
      sessionId: revealSessionId,
      entryId: revealEntryId,
      token: revealToken,
    });
    revealedHashRef.current = messageHash(revealSessionId, revealEntryId);
    if (revealSessionId !== viewedForRevealRef.current)
      actions.warmSessionTimeline(revealSessionId);
    navigate(
      `${sessionPath(revealSessionId)}#m-${encodeURIComponent(revealEntryId)}`,
    );
  }, [
    revealToken,
    revealSessionId,
    revealEntryId,
    setMessageFocus,
    actions,
    navigate,
  ]);

  // The other direction: a `#m-<entryId>` the browser arrived on — a reload, a
  // shared link, or the back/forward arrows walking onto one. Its row can be
  // anywhere in the session, so it asks the server where it is exactly as a
  // click does, and every later step is shared.
  //
  // The trigger is the ADDRESS changing, not the route: a fragment moves under
  // an unchanged route, so the observed hash is what says the URL moved. The ref
  // holds the address already acted on and is CLEARED by leaving it, so
  // returning to the same deep link later reveals again rather than being
  // suppressed by a stale key.
  // Extracted once and shared with the staged-context effect below: an inline
  // conditional in a dependency array is not statically checkable.
  const routeSessionId = route.name === "session" ? (route.id ?? null) : null;
  useEffect(() => {
    const entryId = routeSessionId ? entryIdFromHash(location.hash) : null;
    const address =
      routeSessionId && entryId ? messageHash(routeSessionId, entryId) : null;
    if (revealedHashRef.current === address) return;
    revealedHashRef.current = address;
    if (routeSessionId && entryId)
      actions.revealTimelineEntry(routeSessionId, entryId);
  }, [routeSessionId, locationHash, actions]);

  // Fresh topic subscriptions are the read for staged-context lists. The `new`
  // route keeps projects/worktrees live for its visible quick start; the Task
  // field adds Tasks only while expanded. Each answer replaces shell cache, so
  // explicit list commands here would duplicate payloads and race projections.

  // NB: attaching a Task must NOT clear the staged project — `stageTaskContext`
  // derives the project FROM the task and the chip bar shows it as the implied
  // (dimmed) project. The send path already ignores `pendingProjectContext` when a
  // Task is attached, so the derived project is display-only. Both task-attach
  // entry points (`stageTaskContext`, `startSessionForTask`) already clear the
  // mutually-exclusive Knowledge context themselves.
  useEffect(() => {
    // A non-null `routeSessionId` IS "the route names a session", so it stands
    // in for `route.name` here and stays the trigger when one session's chat is
    // opened straight from another's.
    if (routeSessionId && displayHasUserPrompt) {
      setPendingProjectContext(null);
      setPendingFileContext(null);
      setPendingWorktreeContext(null);
      setPendingWorktreeReview(null);
    }
  }, [routeSessionId, displayHasUserPrompt]);

  // Land keyboard focus inside the session list when the route addresses the
  // Sessions surface directly. Desktop only: on a phone this is a browser screen
  // reached by tapping, and focusing a row there just scrolls it under the thumb.
  useEffect(() => {
    if (!mobileLayout && route.name === "sessions")
      setSidebarFocusToken((token) => token + 1);
  }, [mobileLayout, route.name]);

  // Header left-panel toggle (desktop only — on small screens the browser is a
  // screen reached by back or the nav bar, so the header carries no toggle).
  const toggleSidebarPanel = useCallback(() => {
    setSidebarOpen((open) => {
      if (!open) setSidebarFocusToken((token) => token + 1);
      return !open;
    });
  }, [setSidebarOpen]);

  /**
   * What this shell renders failures IN PLACE for, stated to the announcer so
   * an arrival it owns is never also said in passing (`docs/messaging.md`).
   *
   * A claim, not a suppression rule: the announcement itself is raised where the
   * message lands (`useAssistant`'s socket handler), and only the view layer can
   * answer whether the object it names is in front of the user. Everything else
   * about ownership is a wire fact now — a list that could not be read names its
   * COLLECTION, so the pane's `ErrorNote` needs no claim here at all.
   */
  const stagedSendSessionId = stagedSend?.input?.id ?? null;
  // The Task route's detail is the main pane, on screen whatever the panel
  // does. An Initiative page's selected Task draws its failures only in the
  // object panel, so it has a home only while that panel actually shows it:
  // wide, open with its Inspector tab in front; a phone, the dock expanded and
  // not stood down. Shut, behind another tab or the panel home, closed, or
  // collapsed, its note is hidden or gone, and the failure is announced.
  const failureHomeTaskId =
    selectedTaskId ??
    (initiativeSelectedTaskId &&
    inspectorOpen &&
    (mobileLayout
      ? !dockSuppressed && !composerOwnsBottomEdge
      : inspectorTabVisible)
      ? initiativeSelectedTaskId
      : null);
  useEffect(() => {
    setFailureHomes({
      viewedSessionId: displayCurrentId ?? null,
      panelSessionId: panelChatOnScreen,
      // The id the staged send would be NAMED by, so the claim stays on its own
      // failure: a claude-sdk send supplies the session id the server uses, a pi
      // send does not (the server mints the durable one) and a review handoff
      // carries no `input` at all — in both of those the blockers that reach
      // this surface name nothing, which is what the claim then covers.
      stagedSend: sessionShell.ownsFailure
        ? { sessionId: stagedSendSessionId }
        : null,
      // One id per type, because the app opens one of each at a time. A member
      // that is merely a row in a list is NOT claimed: a row draws a title and a
      // status, so a failure about it would be suppressed into nothing.
      openObjects: {
        project: selectedProjectId ? [selectedProjectId] : [],
        task: failureHomeTaskId ? [failureHomeTaskId] : [],
        schedule: selectedScheduleId ? [selectedScheduleId] : [],
        pullRequest: pullRequestTarget
          ? [
              `${pullRequestTarget.projectId}#${pullRequestTarget.provider}#${pullRequestTarget.repositoryKey}#${pullRequestTarget.number}`,
            ]
          : [],
      },
      controls: [
        ...(scheduleControlsKey ? scheduleControlsKey.split("\n") : []),
        ...(settingsControlsKey ? settingsControlsKey.split("\n") : []),
      ],
    });
  }, [
    displayCurrentId,
    panelChatOnScreen,
    sessionShell.ownsFailure,
    stagedSendSessionId,
    selectedProjectId,
    failureHomeTaskId,
    selectedScheduleId,
    pullRequestTarget,
    scheduleControlsKey,
    settingsControlsKey,
  ]);

  // Leaving settings returns to the chat we were in, or to /sessions/create for a fresh start.
  const closeSettings = () =>
    navigate(
      displayHasMessages && displayCurrentId
        ? sessionPath(displayCurrentId)
        : SESSIONS_CREATE_PATH,
    );

  /**
   * Arm the staged first send: the URL advances when the created session's
   * snapshot lands, and the new-session surfaces stand down NOW rather than
   * when the server answers.
   *
   * This is also where the send is RECORDED — the baseline for the staged
   * transcript's handoff and the retry — so arming and recording cannot drift
   * apart. The chat error channel is cleared with it: a send is a new outcome,
   * and an error that has already been announced (which leaves `state.error`
   * set) would otherwise be narrated as this bootstrap failing. The ordinary prompt path clears it through its optimistic echo;
   * the review handoffs echo nothing, so nothing else would.
   */
  const armStagedSend = useCallback(
    (send: Omit<StagedFirstSend, "knownSessionIds">) => {
      setSendInFlight(true);
      // Captured here rather than read later, and captured exactly as
      // `notifyStagedFirstSend` captures it one line down: both layers have to
      // recognise the SAME created session.
      const knownSessionIds = new Set(state.sessions.map((row) => row.id));
      if (state.session?.sessionId)
        knownSessionIds.add(state.session.sessionId);
      setStagedSend({ ...send, knownSessionIds });
      // No session id: a staged send CREATES a session, and `state.session` is
      // whatever was viewed before it — retiring that would silence an
      // unrelated chat's live failure. The send's own target is retired by the
      // send itself once it has one.
      actions.clearChatError();
      notifyStagedFirstSend();
    },
    [notifyStagedFirstSend, actions, state.sessions, state.session?.sessionId],
  );

  const sendPromptWithRuntime = (
    text: string,
    attachments: PromptAttachment[] = [],
  ) => {
    // Belt for the composer's disabled Send: a Developer session without its
    // required worktree — or one whose worktree disappeared — must never reach
    // the server (which would reject it).
    if (
      displayDriveRefusal ||
      routeSessionPending ||
      reviewCheckoutPending ||
      newSessionNeedsWorktree ||
      credentialProfileSendBlockedReason ||
      draftRuntimeRefusal ||
      worktreeMissing
    )
      return;
    // Whatever this send turns into, the transcript follows it to the end.
    pinTranscriptToBottom();
    const allAttachments = attachments;
    // `/review` drafts remain short and editable. Inject the shared convention
    // at this first dispatch so the exact message sent is visible and auditable.
    const sentText =
      !displayHasUserPrompt && sessionReviewDraft
        ? appendReviewReportConvention(text)
        : text;
    // A Task started from the Backlog rides along (hidden) with the first prompt
    // of the fresh session, then the pending attach is cleared.
    const attachTaskId =
      pendingTaskAttach && !displayHasUserPrompt
        ? pendingTaskAttach.taskId
        : undefined;
    const fileContext =
      !attachTaskId && !displayHasUserPrompt
        ? pendingFileContext?.href
        : undefined;
    const projectId =
      !attachTaskId && !fileContext && !displayHasUserPrompt
        ? pendingProjectContext?.trim() || undefined
        : undefined;
    const worktreeId = !displayHasUserPrompt
      ? (pendingWorktreeContext ?? undefined)
      : undefined;
    // "+ New worktree": the send carries the PROJECT to provision in, and the
    // server creates the checkout before the session so it is born with the
    // right cwd. Provisioning reports back through `state.worktreeProvision`.
    const createWorktreeInProjectId =
      !displayHasUserPrompt && !worktreeId && pendingNewWorktree
        ? pendingProjectContext?.trim() || undefined
        : undefined;
    const review = !displayHasUserPrompt ? pendingWorktreeReview : null;
    if (isNewChatRoute && review) {
      if (!draftRuntime) return;
      const handoff = {
        worktreeId: review.worktreeId,
        commentIds: review.commentIds,
        target: reviewHandoffSessionTarget({
          runtime: draftRuntime,
          agentType: displayAgentType,
          ...(credentialProfileId !== null ? { credentialProfileId } : {}),
          requiresEnterprise,
          additionalPrompt: sentText,
          attachments: allAttachments,
        }),
      };
      const resend = () => actions.attachWorktreeComments(handoff);
      resend();
      // attachWorktreeComments creates and views the session server-side for
      // both harnesses, so the staged router follows that new non-empty view.
      armStagedSend({ resend, input: null });
      setPendingWorktreeReview(null);
      setPendingProjectContext(null);
      setPendingWorktreeContext(null);
      return;
    }
    const routing = routeComposerSend({
      isNewChatRoute,
      hasUserPrompt: displayHasUserPrompt,
      firstSendRetryPending,
    });
    if (routing !== "prompt") {
      const staged = pendingStart ?? stagedStart;
      const id =
        staged?.id && staged.id !== "pending-pi-session"
          ? staged.id
          : createClientId();
      // The optimistic session is the source of truth for the visible pickers.
      // Send that exact runtime — model AND the harness derived from it —
      // rather than trusting a possibly incomplete staging record (notably
      // sessions started from a worktree or a Task).
      const runtime = draftRuntime;
      if (!runtime) return;
      // Re-sending after a failed first send reuses the HELD send: its staged
      // context (project to provision in, Task, worktree) was already consumed
      // and cleared, so rebuilding it from the pickers would silently drop it.
      // What runs it is the pickers' NOW (`reissuedFirstSend`): a pick made
      // after the failure is what the user sees, so it is what is sent. The
      // text/attachments are the composer's, and the clientRequestId
      // rides along so the visible prompt is replaced rather than duplicated.
      const input: HarnessSendInput =
        routing === "reissue-first-send"
          ? reissuedFirstSend(stagedSend!.input!, runtime, {
              text: sentText,
              attachments: allAttachments,
            })
          : {
              id,
              harness: runtime.harness,
              agentType: displayAgentType,
              text: sentText,
              attachments: allAttachments,
              ...(runtime.provider ? { modelProvider: runtime.provider } : {}),
              ...(runtime.modelId !== undefined
                ? { modelId: runtime.modelId }
                : {}),
              ...(runtime.thinkingLevel !== undefined
                ? { thinkingLevel: runtime.thinkingLevel }
                : {}),
              ...(runtime.mode !== undefined ? { mode: runtime.mode } : {}),
              // Automatic sends no account: the server's router picks one.
              ...(credentialProfileId !== null ? { credentialProfileId } : {}),
              ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
              ...(attachTaskId !== undefined ? { attachTaskId } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
              ...(worktreeId !== undefined ? { worktreeId } : {}),
              ...(createWorktreeInProjectId !== undefined
                ? { createWorktreeInProjectId }
                : {}),
              ...(fileContext !== undefined ? { fileContext } : {}),
              ...(staged?.agent !== undefined ? { agent: staged.agent } : {}),
              ...(newSessionWindow !== undefined
                ? { compactionWindow: newSessionWindow }
                : {}),
            };
      const clientRequestId = actions.harnessSend(input);
      // Hold the send verbatim for the whole bootstrap: it is what the shell
      // renders the staged identity from, and if it fails there is no session
      // and no turn — the card's Retry, the bootstrap narration's and the next
      // composer send all re-issue exactly this, under the same
      // clientRequestId, so the prompt shows once.
      const held = { ...input, clientRequestId };
      // Both harnesses advance the URL through the armed staged advance once the
      // created session's snapshot lands (the server views the new session as
      // part of harnessSend for pi AND claude-sdk). Navigating to the staged
      // client id here instead would put a session id in the route that is not
      // in the sidebar list yet, tripping the pending-unknown-session fallback
      // in useSessionRouting — which canonicalizes the URL back to the
      // previously viewed session and steers the server off the new one.
      armStagedSend({ resend: () => actions.harnessSend(held), input: held });
    } else {
      actions.prompt(
        sentText,
        allAttachments,
        attachTaskId,
        projectId,
        fileContext,
      );
    }
    if (attachTaskId) setPendingTaskAttach(null);
    if (fileContext) setPendingFileContext(null);
    if (projectId) setPendingProjectContext(null);
    if (worktreeId) setPendingWorktreeContext(null);
    if (createWorktreeInProjectId) setPendingNewWorktree(false);
    // The /review draft was consumed by the composer; dropping it here keeps a
    // later fork draft from being masked in the composer's draft slot.
    if (sessionReviewDraft) setSessionReviewDraft(null);
  };

  // The composer is memoized, and a send reads about twenty pieces of this
  // render's state — a dependency list nobody could keep exact, and one missed
  // entry there is a prompt sent with stale context. So the identity handed
  // down is fixed and the ref carries this render's real function; the composer
  // only ever calls it from an event, never during render.
  const sendPromptRef = useRef(sendPromptWithRuntime);
  sendPromptRef.current = sendPromptWithRuntime;
  const submitPrompt = useCallback(
    (text: string, attachments?: PromptAttachment[]) =>
      sendPromptRef.current(text, attachments),
    [],
  );
  const composerDictation = useComposerDictation(state);

  // A worktree can be open on its route and in the side panel at once, and
  // `unwatchComments` is not refcounted on the wire: the counting happens here
  // so the panel closing cannot take the route's comment projection with it
  // (`hooks/useCommentWatch.ts`).
  const worktreeCommentWatch = useWorktreeCommentWatch(actions);
  /**
   * Where any document's comment tray can go: every session row, with the
   * session on screen named so the picker can mark it.
   */
  const documentCommentHost = useMemo<DocumentCommentHost>(
    () => ({
      sessions: state.sessions,
      currentSessionId: displayCurrentId ?? null,
      archived: archivedTargets,
      onRequestArchived: actions.loadArchivedSessions,
      send: sendDocumentComments,
      submit: submitDocumentComments,
      composer: { refine: {}, dictation: composerDictation },
    }),
    [
      actions.loadArchivedSessions,
      archivedTargets,
      composerDictation,
      displayCurrentId,
      sendDocumentComments,
      submitDocumentComments,
      state.sessions,
    ],
  );
  const openWorkspaceFile = useCallback(
    (path: string) => {
      const worktreeId = displaySession?.worktreeId;
      if (worktreeId) navigate(worktreePath(worktreeId, "files", { path }));
    },
    [displaySession?.worktreeId, navigate],
  );

  /**
   * Re-run the failed first send, exactly as it was dispatched — a
   * `harnessSend` under its original clientRequestId (the prompt is already the
   * visible, still optimistic first message, so the retry replaces that echo
   * rather than adding a second one) or the review handoff that carried no
   * prompt of its own. It is offered from the provisioning card when a checkout
   * failed and from the bootstrap narration for every other blocker; re-arming
   * rebaselines the send, since a failed attempt may have moved the view.
   */
  const retryFirstSend = useCallback(() => {
    const send = stagedSend;
    const runtime = draftRuntimeRef.current;
    if (!send || !runtime) return;
    pinTranscriptToBottom();
    if (!send.input) {
      // A review handoff: its bundle is re-run as it was.
      send.resend();
      armStagedSend(send);
      return;
    }
    // A held first send runs what the pickers show NOW, like a composer
    // retry: a pick made after the failure, or an agent the draft dropped
    // since, must not be overruled by the copy held from before it.
    const input = reissuedFirstSend(send.input, runtime, {
      text: send.input.text,
      ...(send.input.attachments !== undefined
        ? { attachments: send.input.attachments }
        : {}),
    });
    actions.harnessSend(input);
    armStagedSend({ resend: () => actions.harnessSend(input), input });
  }, [stagedSend, pinTranscriptToBottom, armStagedSend, actions]);
  const onRetryWorktreeProvision =
    firstSendFailed && provisionFailed ? retryFirstSend : undefined;
  const onRetryFirstSend = firstSendFailed ? retryFirstSend : undefined;

  // Transcript callbacks are memoized because every message row is memoized: an
  // inline arrow here is a new prop on every App render, which defeats those
  // rows unconditionally and takes the `Markdown` memo down with them.
  // A card link REVEALS rather than navigates: its href addresses the card's
  // row, and following the same address twice would not jump a second time.
  const openPaObject = useCallback(
    (link: PaObjectLinkResolution) => {
      if (link.objectType === "approval") actions.revealApproval(link.id);
      else navigate(link.href);
    },
    [actions, navigate],
  );
  const paObjectLinkSource = useMemo(
    () => ({
      references: builtPaObjectReferences,
      request: requestObjectLinks,
      open: openPaObject,
    }),
    [builtPaObjectReferences, requestObjectLinks, openPaObject],
  );
  const openTaskById = useCallback(
    (taskId: string) => navigate(taskPath(taskId)),
    [navigate],
  );
  // A Workflow Run opens where it can be acted on: its own card, on its Task.
  // The fragment is what makes it the RUN rather than the Task's list of them
  // (`lib/workflowRunRoutes.ts`).
  const openWorkflowRun = useCallback(
    (taskId: string, runId: string) => navigate(workflowRunPath(taskId, runId)),
    [navigate],
  );

  const markPreviewInteracted = useCallback(
    () => setPreviewInteracted(true),
    [],
  );

  // The app-level actions that share the nav bar with the sections. They just
  // navigate — the sidebar section stays where it is (navigation rule 2), and on
  // mobile the object screen they open is what replaces the browser.
  const openBackgroundTasks = useCallback(
    () => navigate(backgroundTasksPath()),
    [navigate],
  );
  const openBackgroundWork = useCallback(
    (taskId: string) => navigate(backgroundTasksPath(taskId)),
    [navigate],
  );
  // A spawned peer's account and branch, for its expanded row in the strip. The
  // branch comes from the worktree status cache first (held without the
  // worktrees topic, as the Sessions inbox reads it), the list second.
  const describeSpawnedSession = useCallback(
    (session: SessionListItem) => {
      const worktreeId = session.worktreeId;
      return {
        account: credentialProfiles.find(
          (profile) => profile.id === session.credentialProfileId,
        )?.name,
        branch: worktreeId
          ? (state.worktreeStatuses[worktreeId]?.branch ??
            state.worktrees?.find((worktree) => worktree.id === worktreeId)
              ?.branch)
          : undefined,
        // Only once the list has answered: a session whose worktree is not in
        // it ran in one that has since been removed.
        worktreeGone: Boolean(
          worktreeId &&
          state.worktrees &&
          !state.worktreeStatuses[worktreeId] &&
          !state.worktrees.some((worktree) => worktree.id === worktreeId),
        ),
      };
    },
    [credentialProfiles, state.worktreeStatuses, state.worktrees],
  );
  // A worktree review staged for a new session rides the same strip as chat
  // comments: its threads, by file and line, each removable from the handoff.
  const stagedReview = isNewChatRoute ? pendingWorktreeReview : null;
  const reviewCommentItems = useMemo<CommentLedgeItem[]>(
    () =>
      stagedReview
        ? stagedReview.comments.filter((comment) =>
            stagedReview.commentIds.includes(comment.id),
          )
        : [],
    [stagedReview],
  );
  const removeReviewComment = useCallback((id: string) => {
    setPendingWorktreeReview((review) => {
      if (!review) return review;
      const commentIds = review.commentIds.filter((value) => value !== id);
      return commentIds.length > 0
        ? { ...review, commentIds, commentCount: commentIds.length }
        : null;
    });
  }, []);
  const clearReviewComments = useCallback(
    () => setPendingWorktreeReview(null),
    [],
  );
  const reviewCommentsLedge = useMemo(
    () =>
      reviewCommentItems.length > 0 ? (
        <PendingCommentsLedge
          items={reviewCommentItems}
          noun="review comment"
          onRemove={removeReviewComment}
          onClear={clearReviewComments}
        />
      ) : undefined,
    [reviewCommentItems, removeReviewComment, clearReviewComments],
  );
  // A session started from a document says so on the shelf until it is sent:
  // the composer carries no context chips.
  const stagedDocument = isNewChatRoute ? pendingFileContext : null;
  const stagedDocumentLedge = useMemo(
    () =>
      stagedDocument ? (
        <StagedDocumentLedge
          document={stagedDocument}
          onOpen={() => navigate(stagedDocument.href)}
          onRemove={() => setPendingFileContext(null)}
        />
      ) : undefined,
    [stagedDocument, navigate],
  );
  // The Task a new session will work on, stated the same way as a document.
  const stagedTask = isNewChatRoute ? pendingTaskAttach : null;
  const stagedTaskDetail = stagedTask
    ? state.taskDetails[stagedTask.taskId]
    : undefined;
  const requestTaskDetail = actions.requestTaskDetail;
  const stagedTaskLedge = useMemo(
    () =>
      stagedTask ? (
        <StagedTaskLedge
          task={stagedTask}
          detail={stagedTaskDetail}
          onRequestDetail={() => requestTaskDetail(stagedTask.taskId)}
          onOpen={() => navigate(taskPath(stagedTask.taskId))}
          onRemove={() => stageTaskContext(null)}
        />
      ) : undefined,
    [
      stagedTask,
      stagedTaskDetail,
      requestTaskDetail,
      navigate,
      stageTaskContext,
    ],
  );
  const stagedLedges = useMemo(
    () =>
      stagedTaskLedge || stagedDocumentLedge || reviewCommentsLedge ? (
        <>
          {stagedTaskLedge}
          {stagedDocumentLedge}
          {reviewCommentsLedge}
        </>
      ) : undefined,
    [stagedTaskLedge, stagedDocumentLedge, reviewCommentsLedge],
  );
  const chatHost = useMemo<SessionChatHost>(
    () => ({
      sessions: state.sessions,
      workflowRuns: state.workflowRuns,
      workflowCards: state.workflowCards,
      view: transcriptView,
      accountModels: settingsAccountModels,
      accountModelsState: scheduleModelsState,
      onRetryAccountModels: credentialProfileFetch.reload,
      agentLibrary: state.agentLibrary,
      projectNames,
      onScheduleChangeCardShown: reportScheduleChangeCard,
      taskLiveSource,
      credentialProfiles,
      describeSession: describeSpawnedSession,
      onNavigate: navigate,
      onOpenSession: openSession,
      onOpenTask: openTaskById,
      onOpenBackgroundWork: openBackgroundWork,
      onOpenSchedule: openSchedule,
      onOpenWorktree: openWorktree,
      onDismissSessionFailure: dismissSessionFailure,
      onForkSession: actions.forkSession,
      onPanelSessionChange: setPanelChatOnScreen,
    }),
    [
      state.sessions,
      state.workflowRuns,
      state.workflowCards,
      transcriptView,
      settingsAccountModels,
      scheduleModelsState,
      credentialProfileFetch.reload,
      state.agentLibrary,
      projectNames,
      reportScheduleChangeCard,
      taskLiveSource,
      credentialProfiles,
      describeSpawnedSession,
      navigate,
      openSession,
      openTaskById,
      openBackgroundWork,
      openSchedule,
      openWorktree,
      dismissSessionFailure,
      actions.forkSession,
    ],
  );
  const backgroundStrip = useMemo(
    () => ({ open: backgroundLedgeOpen, onToggle: toggleBackgroundLedge }),
    [backgroundLedgeOpen, toggleBackgroundLedge],
  );
  // The Runtime section's control for the started session on screen, shared
  // by the inspector and the composer's chip and `/model` `/effort` `/account`.
  const displayPendingRuntime = displaySession?.pendingRuntime;
  // A boolean, not the row: the row changes on every list broadcast, and the
  // control reaches the composer, whose props stay stable by content.
  const runtimeListed = displaySessionListItem !== undefined;
  // This session's slices only: the maps are replaced for any session's change.
  const runtimeTargets =
    state.accountMoveTargets &&
    state.accountMoveTargets.sessionId === displayCurrentId
      ? state.accountMoveTargets
      : undefined;
  const runtimeHandoff =
    state.handoffEstimate &&
    state.handoffEstimate.sessionId === displayCurrentId
      ? state.handoffEstimate.estimate
      : undefined;
  const runtimeBusy =
    displayCurrentId !== undefined &&
    displayCurrentId in state.runtimeChangePending;
  const sessionRuntime = useMemo(
    () =>
      sessionRuntimeControl({
        sessionId: displayCurrentId,
        started: !displayDriveRefusal && runtimeHasStarted && runtimeListed,
        harness: displayHarness,
        model: displaySession?.model,
        thinkingLevel: displaySession?.thinkingLevel,
        pending: displayPendingRuntime,
        account: displayCredentialProfile,
        accounts: credentialProfiles,
        models: pickerModels,
        targets: runtimeTargets?.targets,
        handoff: runtimeHandoff,
        busy: runtimeBusy,
        actions,
      }),
    [
      displayCurrentId,
      runtimeHasStarted,
      runtimeListed,
      displayDriveRefusal,
      displayHarness,
      displaySession?.model,
      displaySession?.thinkingLevel,
      displayPendingRuntime,
      displayCredentialProfile,
      credentialProfiles,
      pickerModels,
      runtimeTargets?.targets,
      runtimeHandoff,
      runtimeBusy,
      actions,
    ],
  );
  const runtimeCommands = useMemo(
    () =>
      sessionRuntime
        ? {
            control: sessionRuntime,
            // The server's judgement of the next turn's target, the same
            // list the inspector's account picker shows.
            accountChoices: runtimeAccountChoices(
              displayCredentialProfile,
              displayPendingRuntime?.model ?? displaySession?.model,
              sessionRuntime.accounts ? runtimeTargets : undefined,
            ),
            open: openRuntimeSection,
          }
        : undefined,
    [
      sessionRuntime,
      displayCredentialProfile,
      displayPendingRuntime?.model,
      displaySession?.model,
      runtimeTargets,
      openRuntimeSection,
    ],
  );
  // `/account`'s choices come from that server list, so it is asked for
  // whenever anything it judges changes (`accountTargetsRefreshKey`).
  const requestAccountTargets = sessionRuntime?.accounts?.onOpen;
  const accountTargetsKey = requestAccountTargets
    ? accountTargetsRefreshKey({
        sessionId: displayCurrentId,
        boundAccountId: displayCredentialProfile?.id,
        model: displayPendingRuntime?.model ?? displaySession?.model,
        thinkingLevel:
          displayPendingRuntime?.thinkingLevel ?? displaySession?.thinkingLevel,
        requiresEnterprise: displaySession?.requiresEnterprise === true,
        profiles: credentialProfiles,
        modelListings: credentialProfileModels,
      })
    : undefined;
  const requestAccountTargetsRef = useRef(requestAccountTargets);
  requestAccountTargetsRef.current = requestAccountTargets;
  useEffect(() => {
    if (accountTargetsKey !== undefined) requestAccountTargetsRef.current?.();
  }, [accountTargetsKey]);
  // The handoff estimate, while a change that switches engines is pending:
  // asked again when what it measures changes, the log once per turn
  // (`handoffEstimateRefreshKey`).
  const requestHandoffEstimate = sessionRuntime?.engineSwitch?.onEstimate;
  const handoffEstimateKey = requestHandoffEstimate
    ? handoffEstimateRefreshKey({
        sessionId: displayCurrentId,
        pending: displayPendingRuntime,
        messageCount: displaySessionListItem?.messageCount,
        streaming: displaySessionListItem?.isStreaming === true,
        profiles: credentialProfiles,
      })
    : undefined;
  const requestHandoffEstimateRef = useRef(requestHandoffEstimate);
  requestHandoffEstimateRef.current = requestHandoffEstimate;
  useEffect(() => {
    if (handoffEstimateKey !== undefined) requestHandoffEstimateRef.current?.();
  }, [handoffEstimateKey]);
  const chat = useSessionChat({
    state,
    actions,
    host: chatHost,
    surface:
      route.name === "session"
        ? "session"
        : route.name === "permanentAssistant"
          ? "assistant"
          : "staged",
    session: displaySession,
    sessionRow: displaySessionListItem,
    messages: displayMessages,
    streaming: displayStreaming,
    hasOlderMessages: hasOlderTimelineEntries,
    draftStorageKey: chatDraftStorageKey,
    models: messageModels,
    backgroundStrip,
    backgroundStopPending,
    dictation: composerDictation,
    focus: transcriptFocus,
    transcriptPin,
    onSend: submitPrompt,
    stagedLedges,
    stagedDraft:
      pendingWorktreeReview?.draft ?? sessionReviewDraft ?? undefined,
    failureShownElsewhere: routeSessionFailure !== null,
    onReviewCommand: startReviewSessionForSession,
    runtimeCommands,
  });
  const { queuePrompt, sessionCanSteer } = chat;
  const chatCommentSelection = chat.commentSelection;
  useEffect(() => {
    if (!chat.driveRefusal) return;
    setComposerVisible(false);
    setDictationRequest(null);
  }, [chat.driveRefusal]);

  const runNavAction = useCallback(
    (action: NavAction) => {
      if (action === "new-session") {
        startNewChat();
        return;
      }
      navigate(
        action === "assistant"
          ? PERMANENT_ASSISTANT_PATH
          : action === "background-tasks"
            ? backgroundTasksPath()
            : usagePath(),
      );
    },
    [navigate, startNewChat],
  );

  // The dock's compose control. It collapses the sheet first — composing replaces
  // the surface the sheet is covering — and then focuses the composer through the
  // live ref, synchronously, so iOS raises the keyboard in this same tap.
  //
  // These four are dock controls, so the collapse IS the user's own tap and only
  // a phone ever reaches them. They still ask, because the rule is not "the dock
  // is mobile" but "nothing closes a panel the user opened on a wide layout" —
  // and a rule with an exception is one nobody can check.
  const openComposer = useCallback(() => {
    if (mobileLayout) setInspectorOpen(false);
    openComposerRef.current?.();
  }, [mobileLayout, setInspectorOpen]);

  // The dock row's paperclip, for a session with no object to jump to. Like compose,
  // it reaches into the composer through a live ref so the picker opens inside this
  // tap; a chosen file stages an attachment, which opens the composer by itself.
  const attachFromDock = useCallback(() => {
    if (mobileLayout) setInspectorOpen(false);
    attachComposerRef.current?.();
  }, [mobileLayout, setInspectorOpen]);

  // The dock row's Send. The draft lives in the composer, so this reaches into it the
  // same way compose and the paperclip do; the composer decides what a press means
  // (send it, or open on the hint saying why it cannot).
  const submitFromDock = useCallback(() => {
    if (mobileLayout) setInspectorOpen(false);
    submitComposerRef.current?.();
  }, [mobileLayout, setInspectorOpen]);

  // The session header's Comment press, on a captured transcript selection.
  // Capturing the anchor alone leaves nothing on screen on a phone: the comment
  // box lives in the composer, which is HIDDEN there until something opens it. So
  // the composer is opened inside this tap — synchronously, like compose and the
  // paperclip, or iOS keeps the keyboard down — and the anchor is captured after,
  // since opening focuses the textarea and comment mode wants that caret.
  // On desktop the composer is always on screen, so the press only captures the
  // anchor and comment mode focuses its own field: focusing it here first would
  // hand the caret to the transcript's `removeAllRanges` and lose it.
  const commentOnSelection = useCallback(() => {
    if (mobileLayout) setInspectorOpen(false);
    if (mobileLayout) openComposerRef.current?.();
    chatCommentSelection?.onComment();
  }, [chatCommentSelection, mobileLayout, setInspectorOpen]);
  useSelectionCommentShortcut(
    Boolean(chatCommentSelection),
    commentOnSelection,
  );

  // The expanded composer's mic hands over to the dock's row: it has already
  // remembered its caret and dropped focus, so closing it reveals the row and this
  // token starts the recording there. One recorder, one recording UI, either way in.
  // Held until the dock's row consumes it: the composer's mic closes the composer,
  // and THAT is what mounts the row which owns the recorder, so the hand-over has to
  // survive a mount rather than being a change only an already-mounted row could see.
  const requestDictation = useCallback(
    () => setDictationRequest({ at: Date.now() }),
    [],
  );
  const clearDictationRequest = useCallback(
    () => setDictationRequest(null),
    [],
  );
  const receiveTranscript = useCallback((spoken: string) => {
    setDictationTranscript((current) => ({
      spoken,
      token: (current?.token ?? 0) + 1,
    }));
  }, []);

  // Mobile: the object panel rests showing the dock's header row and slides up
  // into a sheet (`inspectorOpen` means EXPANDED there). That row is the object's
  // action home AND, on the screens that have it, the screen's back control.
  // Kept ABOVE the loading-shell guard below, like every other hook here: App
  // returns early until the first snapshot hydrates, and a hook after that point
  // changes the hook count on the render that hydrates (React error #310).
  // The dock row's context slot: which object this session is about (the tier order
  // lives in `lib/sessionDockContext.ts`, with its tests), turned into the navigation
  // and the one indicator worth a dot — a dirty worktree.
  const dockSessionContext = useMemo<SessionDockContextSlot | undefined>(() => {
    const target = resolveSessionDockContext({
      ...(displayWorktreeId !== undefined
        ? { worktreeId: displayWorktreeId }
        : {}),
      ...(sessionOriginTask?.id !== undefined
        ? { originTaskId: sessionOriginTask.id }
        : {}),
      hasUserPrompt: displayHasUserPrompt,
      staged: {
        ...(pendingWorktreeContext !== undefined
          ? { worktreeId: pendingWorktreeContext }
          : {}),
        ...(pendingTaskAttach?.taskId !== undefined
          ? { taskId: pendingTaskAttach?.taskId }
          : {}),
        ...(pendingFileContext?.href !== undefined
          ? { fileHref: pendingFileContext?.href }
          : {}),
        projectId: pendingProjectContext,
      },
    });
    if (!target) return undefined;
    switch (target.kind) {
      case "worktree":
        return {
          kind: target.kind,
          dirty: Boolean(state.worktreeStatuses[target.id]?.dirty),
          onOpen: () => navigate(worktreePath(target.id, "changes")),
        };
      case "task":
        return {
          kind: target.kind,
          onOpen: () => navigate(taskPath(target.id)),
        };
      case "file":
        return {
          kind: target.kind,
          onOpen: () => navigate(target.id),
        };
      case "project":
        return {
          kind: target.kind,
          onOpen: () => navigate(projectPath(target.id)),
        };
    }
  }, [
    displayWorktreeId,
    displayHasUserPrompt,
    pendingWorktreeContext,
    state.worktreeStatuses,
    sessionOriginTask?.id,
    pendingTaskAttach?.taskId,
    pendingFileContext?.href,
    pendingProjectContext,
    navigate,
  ]);

  /**
   * What the object on this route leads with. ONE definition, read by the wide
   * page header, by the dock's action row below, and by the object panel (which
   * drops its own `primary` while this is published, so the same button is not
   * offered twice).
   */
  const routePrimaryAction = useMemo<RoutePrimaryAction | null>(() => {
    const icon = <MessageSquarePlus size={18} />;
    if (route.name === "tasks" && route.id) {
      const task = backlogTasks.find((item) => item.id === route.id);
      if (!task) return null;
      return {
        label: "Start session for this task",
        icon,
        onRun: () => startSessionForTask(task.id, task.title),
      };
    }
    // An Initiative page leads with nothing: agents manage the Initiative, and
    // the member Task it selects leads only in the panel showing that Task
    // (`initiativeTaskPrimaryAction`), never in the Initiative's own header.
    if (route.name === "projects" && route.id) {
      const projectId = route.id;
      return {
        label: "Start session in this project",
        icon,
        onRun: () => startSessionForProject(projectId),
      };
    }
    // A document on screen leads with itself. One in a checkout also runs the
    // session IN that checkout, the file staged on top of it.
    if (routeDocumentTarget) {
      const { href, title, worktreeId } = fileSessionStart(routeDocumentTarget);
      return {
        label: "Start session with this file",
        icon,
        onRun: () => {
          if (!worktreeId) return startSessionForFile(href, title);
          startSessionInWorktree(worktreeId);
          setPendingFileContext({ href, title });
        },
      };
    }
    if (route.name === "worktrees" && route.id) {
      const worktreeId = route.id;
      return {
        label: "Start session in this worktree",
        icon,
        onRun: () => startSessionInWorktree(worktreeId),
      };
    }
    // A pull request leads with its checkout's session ONLY once the checkout
    // exists: without one the panel lists the action disabled, with creating
    // the worktree as the reason, rather than the slot offering nothing.
    if (route.name === "pullRequests" && pullRequestWorktreeId) {
      const worktreeId = pullRequestWorktreeId;
      return {
        label: "Start session in this pull request's worktree",
        icon,
        onRun: () => startSessionInWorktree(worktreeId),
      };
    }
    return null;
  }, [
    route,
    routeDocumentTarget,
    backlogTasks,
    pullRequestWorktreeId,
    startSessionForTask,
    startSessionForProject,
    startSessionInWorktree,
    startSessionForFile,
  ]);
  // The Task an Initiative page shows in its panel leads with its own Start,
  // published only inside that panel: its Task header draws it on a wide
  // layout, and the dock's row (that panel's resting header) on a phone.
  const initiativeTaskPrimaryAction = useMemo<RoutePrimaryAction | null>(
    () =>
      initiativeSelectedTask
        ? {
            label: "Start session for this task",
            icon: <MessageSquarePlus size={18} />,
            onRun: () =>
              startSessionForTask(
                initiativeSelectedTask.id,
                initiativeSelectedTask.title,
              ),
          }
        : null,
    [initiativeSelectedTask, startSessionForTask],
  );

  const dockPeek = useMemo<DockPeek | undefined>(() => {
    if (!dockCarriesBack) return undefined;
    const back = (
      <DockAction
        icon={<PanelLeft size={18} />}
        label={`Back to ${backToSection.label}`}
        onRun={backToSection.onClick}
      />
    );
    const pendingCommentCount = Math.max(
      0,
      commentActuation?.pendingCount ?? 0,
    );
    // The row's own tail: what you can say about this object, then the one slot
    // that holds what to do with it. The slot is the rightmost control — the
    // thumb's — so it carries the object's primary action, and Submit review
    // while comments are waiting to go (`shell/RoutePrimaryAction.tsx`).
    const submitInSlot =
      commentActuation?.onSubmitReview &&
      primarySlotShowsReview(pendingCommentCount)
        ? commentActuation.onSubmitReview
        : undefined;
    // The dock is the object panel, so on an Initiative page its row is the
    // selected Task's header and leads with that Task's Start.
    const primaryAction = routePrimaryAction ?? initiativeTaskPrimaryAction;
    const objectDockActions =
      commentActuation?.onComment || submitInSlot || primaryAction ? (
        <>
          {commentActuation?.onComment ? (
            <DockAction
              icon={<MessageSquareQuote size={18} />}
              label="Add comment"
              onRun={commentActuation.onComment}
              disabled={commentActuation.canComment !== true}
              disabledReason="Select text to comment"
              commentActuation
            />
          ) : null}
          {submitInSlot ? (
            <DockAction
              icon={<SendHorizontal size={18} />}
              label={commentActuation?.submitLabel ?? "Submit review"}
              onRun={submitInSlot}
              badge={pendingCommentCount}
              commentActuation
            />
          ) : primaryAction ? (
            <DockAction
              icon={primaryAction.icon}
              label={primaryAction.label}
              onRun={primaryAction.onRun}
            />
          ) : null}
        </>
      ) : null;
    // A worktree page leaves Add comment to its header, beside the actions
    // menu; its row carries Submit review or the primary action.
    const worktreeRouteId = route.name === "worktrees" ? route.id : undefined;
    const rowActions = worktreeRouteId ? (
      submitInSlot ? (
        <DockAction
          icon={<SendHorizontal size={18} />}
          label={commentActuation?.submitLabel ?? "Submit review"}
          onRun={submitInSlot}
          badge={pendingCommentCount}
          commentActuation
        />
      ) : primaryAction ? (
        <DockAction
          icon={primaryAction.icon}
          label={primaryAction.label}
          onRun={primaryAction.onRun}
        />
      ) : null
    ) : (
      objectDockActions
    );
    if (documentRoute && documentNavigation) {
      // `DocumentDockRow` owns the order — Back, Forward, Close, then the
      // source's and the object's actions, and no zoom controls at all.
      const peek = documentDockPeek(documentNavigation, rowActions);
      if (!worktreeRouteId || openedFromOutsideWorktree(worktreeRouteId))
        return peek;
      // A worktree file opened from its own sidebar has nowhere to close to:
      // Close only returns to where it came from outside the worktree.
      const { trailing: _close, ...withoutClose } = peek;
      return withoutClose;
    }
    // A session screen's row IS the resting composer, bookended two controls a side
    // around the field (`SessionDockActions` owns that arrangement). It always
    // `fill`s: the field has to be as wide as what the clusters leave, and a row whose
    // width changed between states would read as a different bar.
    if (sessionScreen) {
      if (displayDriveRefusal) return { back };
      return {
        back,
        // Dictation happens inside the field now, so the row keeps its controls
        // through it — but the SHEET still cannot open over a recording: nothing may
        // cover the Stop button the thumb is aiming for mid-sentence.
        expandBlocked: dictationActive,
        fill: true,
        actions: (
          <>
            <SessionDockActions
              disabled={!state.connected || routeSessionPending}
              streaming={displayStreaming}
              acceptsInputWhileRunning={sessionCanSteer || Boolean(queuePrompt)}
              onAbort={() => actions.abort()}
              draft={composerDraft}
              onCompose={openComposer}
              onSubmit={submitFromDock}
              // Beside back: what this conversation is about; a session that
              // hangs off nothing (including one not sent yet) falls back to the
              // composer's paperclip.
              contextSlot={
                dockSessionContext ?? {
                  kind: "attach",
                  onRun: attachFromDock,
                }
              }
              dictation={{
                enabled: state.settings.speechToText.enabled,
                status: state.speechToText,
              }}
              startRequest={dictationRequest}
              onStartHandled={clearDictationRequest}
              onTranscript={receiveTranscript}
              onActiveChange={setDictationActive}
            />
          </>
        ),
      };
    }
    // Every agent-enabled object type leads with the same primary action
    // (ui-shell.md, Object panel), which `routePrimaryAction` resolves once for
    // every surface that draws it. What a TYPE adds sits before that tail.
    if (route.name === "tasks" && route.id) {
      const task = backlogTasks.find((item) => item.id === route.id);
      if (!task) return { back };
      // The Task's own session, by the same rule the tree row's gutter action
      // uses (`lib/taskActivity.ts`'s `taskStartSession`): streaming first,
      // otherwise the most recently touched, and never an archived one — so
      // this action never leads nowhere.
      const session = taskStartSession(
        task,
        new Map(state.sessions.map((s) => [s.id, s])),
      );
      // Status is a dock action here, not a header control: the glyph shows the state
      // and cycling it is what you most often come to a Task to do. The page's own
      // title block therefore shows the state without offering to change it.
      return {
        back,
        actions: (
          <>
            <DockAction
              icon={<TaskStatusIcon status={task.status} size={18} />}
              label={`Status: ${TASK_STATUS_LABEL[task.status]}. Mark as ${TASK_STATUS_LABEL[nextStatus(task.status)].toLowerCase()}`}
              onRun={() => cycleTaskStatus(task)}
            />
            {session ? (
              <DockAction
                icon={<MessageSquare size={18} />}
                label={
                  session.isStreaming
                    ? `Open the session running on “${task.title}”`
                    : `Open the session started from “${task.title}”`
                }
                onRun={() => openSession(session.id)}
              />
            ) : null}
            {objectDockActions}
          </>
        ),
      };
    }
    return {
      back,
      actions: rowActions ?? undefined,
    };
  }, [
    dockCarriesBack,
    documentRoute,
    documentNavigation,
    commentActuation,
    backToSection,
    sessionScreen,
    route,
    backlogTasks,
    state.sessions,
    openSession,
    cycleTaskStatus,
    displayStreaming,
    displayDriveRefusal,
    sessionCanSteer,
    queuePrompt,
    composerDraft,
    openComposer,
    submitFromDock,
    actions,
    dockSessionContext,
    attachFromDock,
    state.connected,
    routeSessionPending,
    state.settings.speechToText.enabled,
    state.speechToText,
    dictationActive,
    dictationRequest,
    clearDictationRequest,
    receiveTranscript,
    routePrimaryAction,
    initiativeTaskPrimaryAction,
  ]);

  // Navigating from inside the object panel changes the main pane — which on a
  // phone this panel is sitting on top of, so the dock collapses to reveal the
  // result. Same rule the `Inspector` frame applies to its own relations and
  // actions; this covers the links its section CHILDREN render.
  const navigateFromInspector = useCallback(
    (path: string) => {
      if (mobileLayout) setInspectorOpen(false);
      navigate(path);
    },
    [mobileLayout, navigate, setInspectorOpen],
  );
  // The inspector's Schedules section (AC11), only when the session has any.
  const sessionSchedules = useMemo(
    () =>
      displaySessionId
        ? schedulesForSession(state.schedules, displaySessionId)
        : [],
    [state.schedules, displaySessionId],
  );
  const sessionSchedulesSection = useMemo(
    () =>
      displaySessionId && sessionSchedules.length > 0 ? (
        <SessionSchedulesSection
          sessionId={displaySessionId}
          schedules={sessionSchedules}
          mutations={state.scheduleMutations}
          attempts={state.scheduleAttempts}
          onSetEnabled={actions.setScheduleEnabled}
          onOpen={navigateFromInspector}
          onClaimControls={claimInspectorControls}
        />
      ) : undefined,
    [
      displaySessionId,
      sessionSchedules,
      state.scheduleMutations,
      state.scheduleAttempts,
      actions.setScheduleEnabled,
      navigateFromInspector,
      claimInspectorControls,
    ],
  );
  // The inspector's `Started by Schedule {name}` line, only for a session a
  // Schedule started (`startedBySchedule`).
  const startedByScheduleId = displaySession?.startedBySchedule?.scheduleId;
  const sessionScheduleBacklink = useMemo(
    () =>
      displaySessionId && startedByScheduleId ? (
        <ScheduleBacklink
          sessionId={displaySessionId}
          startedBy={{ scheduleId: startedByScheduleId }}
          schedule={state.schedules.find(
            (item) => item.id === startedByScheduleId,
          )}
          history={state.scheduleHistory[startedByScheduleId]}
          onOpenHistory={actions.openScheduleHistory}
          onCloseHistory={actions.closeScheduleHistory}
          onOpen={navigateFromInspector}
        />
      ) : undefined,
    [
      displaySessionId,
      startedByScheduleId,
      state.schedules,
      state.scheduleHistory,
      actions.openScheduleHistory,
      actions.closeScheduleHistory,
      navigateFromInspector,
    ],
  );
  /**
   * A worktree file picked in the session inspector opens in the right
   * panel's Worktree tab, beside the chat, pointed at that worktree until the
   * session changes; the tab's own picker points it the same way. A phone has
   * no tabs: the file opens as a page.
   */
  const [worktreePanelRequest, setWorktreePanelRequest] = useState<{
    sessionId: string | undefined;
    worktreeId: string;
    path: string;
    nonce: number;
  } | null>(null);
  const openWorktreeFileBeside = useCallback(
    (path: string) => {
      const target = parseRoute(path);
      if (mobileLayout || target.name !== "worktrees" || !target.id) {
        navigateFromInspector(path);
        return;
      }
      const worktreeId = target.id;
      setWorktreePanelRequest((current) => ({
        sessionId: displayCurrentId,
        worktreeId,
        path,
        nonce: (current?.nonce ?? 0) + 1,
      }));
      setInspectorOpen(true);
      setRightPanelOpenRequest((current) => ({
        panel: "worktree",
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [mobileLayout, navigateFromInspector, displayCurrentId, setInspectorOpen],
  );
  // Another session forgets the pick: the tab follows that session again.
  const [panelRequestSession, setPanelRequestSession] =
    useState(displayCurrentId);
  if (panelRequestSession !== displayCurrentId) {
    setPanelRequestSession(displayCurrentId);
    setWorktreePanelRequest(null);
  }
  const panelWorktreeRequest =
    worktreePanelRequest?.sessionId === displayCurrentId
      ? worktreePanelRequest
      : null;
  // What the tab may show: the session's own worktree, then those its spawn
  // tree owns.
  const panelWorktreeChoices = useMemo(() => {
    const seen = new Set<string>();
    return [
      displayWorktreeId,
      ...sessionTreeWorktreeRecords(displayCurrentId, state.worktrees).map(
        (worktree) => worktree.id,
      ),
    ].flatMap((id) => {
      if (!id || seen.has(id)) return [];
      seen.add(id);
      const worktree = state.worktrees?.find((item) => item.id === id);
      return worktree ? [worktree] : [];
    });
  }, [displayWorktreeId, displayCurrentId, state.worktrees]);
  const panelWorktreeId =
    panelWorktreeRequest?.worktreeId ??
    displayWorktreeId ??
    panelWorktreeChoices[0]?.id;
  const selectPanelWorktree = useCallback(
    (worktreeId: string) =>
      setWorktreePanelRequest((current) => ({
        sessionId: displayCurrentId,
        worktreeId,
        // No view: the panel reopens that worktree where it was left.
        path: worktreePath(worktreeId),
        nonce: (current?.nonce ?? 0) + 1,
      })),
    [displayCurrentId],
  );

  // A session asked for beside the main pane: the Session tab shows it.
  const [sessionPanelId, setSessionPanelId] = useSessionPanelTarget();
  const openSessionBeside = useCallback(
    (sessionId: string) => {
      setSessionPanelId(sessionId);
      setInspectorOpen(true);
      setRightPanelOpenRequest((current) => ({
        panel: "session",
        nonce: (current?.nonce ?? 0) + 1,
      }));
    },
    [setSessionPanelId, setInspectorOpen],
  );

  // Session rows in the object panel resolve their account and worktree the
  // way the composer strip's do, and open the worktree as the panel opens
  // anything (`SessionRowDetailsContext`).
  const sessionRowDetails = useMemo(
    () => ({
      describe: describeSpawnedSession,
      onOpenWorktree: (id: string) => navigateFromInspector(worktreePath(id)),
      // A phone has no tabs to open it in.
      ...(mobileLayout ? {} : { onOpenBeside: openSessionBeside }),
    }),
    [
      describeSpawnedSession,
      navigateFromInspector,
      mobileLayout,
      openSessionBeside,
    ],
  );

  // Every hook the Project page needs is derived HERE, above the loading
  // shell's early return: a hook below it does not run on the hydrating
  // render, and the connected render that follows then trips React #310 and
  // blanks the app (app/web/src/CLAUDE.md).
  const projectPageMutationCache = useRef<{
    key: string;
    value: typeof state.projectMutations;
  }>({ key: "", value: {} });
  const projectMutationEntries = selectedProjectId
    ? Object.entries(state.projectMutations).filter(([key]) =>
        key.startsWith(`${selectedProjectId}:`),
      )
    : [];
  const projectMutationKey = JSON.stringify(projectMutationEntries);
  if (projectPageMutationCache.current.key !== projectMutationKey)
    projectPageMutationCache.current = {
      key: projectMutationKey,
      value: Object.fromEntries(projectMutationEntries),
    };
  const projectPageStatusCache = useRef<{
    key: string;
    value: typeof state.worktreeStatuses;
  }>({ key: "", value: {} });
  // One of the two places the remembered statuses are read: a Project page row
  // falls back to what git last said so the section paints at its real height
  // instead of growing each row as its watch answers. Nothing that decides from
  // a status may be built from this map (`lib/worktreeRowStatuses.ts`).
  const projectStatusEntries = selectedProjectId
    ? selectedProjectWorktreeCache.current.value.flatMap((worktree) => {
        const status = rowWorktreeStatus(
          state.worktreeStatuses,
          state.cachedWorktreeStatuses,
          worktree.id,
        );
        return status ? ([[worktree.id, status]] as const) : [];
      })
    : [];
  const projectStatusKey = JSON.stringify(projectStatusEntries);
  if (projectPageStatusCache.current.key !== projectStatusKey)
    projectPageStatusCache.current = {
      key: projectStatusKey,
      value: Object.fromEntries(projectStatusEntries),
    };
  const projectBackToList = useCallback(
    () => openSidebarSection("projects"),
    [openSidebarSection],
  );
  const saveProject = useCallback(
    (id: string, patch: Parameters<AssistantActions["saveProject"]>[1]) =>
      actions.saveProject(id, patch),
    [actions],
  );
  const cloneProjectRepo = useCallback(
    (id: string) => actions.provisionProjectRepo(id),
    [actions],
  );
  const removeProjectRepo = useCallback(
    (id: string) => actions.removeProjectRepo(id),
    [actions],
  );
  const reloadWorktrees = useCallback(() => actions.listWorktrees(), [actions]);
  const openProjectPaObject = useCallback(
    (link: MarkdownPaObjectReference) => navigate(link.href),
    [navigate],
  );
  const enableClaudeSdk = useCallback(
    () => actions.writeSettings([{ path: "claudeSdk.enabled", value: true }]),
    [actions],
  );
  if (showLoadingShell) {
    return (
      <LoadingShell
        label={state.connected ? "Loading session…" : "Connecting…"}
      />
    );
  }

  // The chat surface includes the composer, transcript and pending/hero states.
  const chatSurface = (
    <SessionChat
      chat={chat}
      showTranscript={displayHasMessages || transcriptOnlyHasOlderMessages}
      onScheduleChangeCardShown={reportScheduleChangeCard}
      pendingPanel={
        showPendingSessionPanel ? (
          routeSessionFailure ? (
            <UnavailableSessionPanel
              title={pendingSessionTitle}
              message={routeSessionFailure}
            />
          ) : (
            <PendingSessionPanel title={pendingSessionTitle} />
          )
        ) : undefined
      }
      // The bootstrap's one line, under the prompt it belongs to: the session the
      // surface is already rendering does not exist yet.
      //
      // Before that send, a pull request's review draft uses the same line for
      // the checkout it waits on.
      dockLead={
        sessionShell.narration ? (
          <SessionBootstrapNarration
            narration={sessionShell.narration}
            onRetry={onRetryFirstSend}
          />
        ) : showReviewPreparation && pullRequestReview.preparation ? (
          <PullRequestReviewPreparationNote
            preparation={pullRequestReview.preparation}
            onRetry={pullRequestReview.retry}
            onCancel={pullRequestReview.cancel}
            remember={
              reviewChoices
                ? {
                    remembered: reviewChoicesRemembered,
                    onRemember: rememberReviewChoices,
                  }
                : undefined
            }
          />
        ) : null
      }
      composer={{
        actions: runtimeActions,
        disabled: !state.connected || routeSessionPending || worktreeMissing,
        contextInfo: currentContextInfo,
        models: pickerModels,
        focusToken: composerFocusToken,
        // Never on mobile: the screen rests on the dock's action row, so autofocus
        // would open the keyboard over the quick-start rows before anything is picked.
        draftAutoFocus: !mobileLayout,
        branchInfo,
        reserveHintSlot: showContextPicker,
        sendBlockedReason: reviewCheckoutPending
          ? undefined
          : newSessionNeedsWorktree
            ? "Developer sessions run in a worktree — pick one to continue."
            : (draftRuntimeRefusal ?? credentialProfileSendBlockedReason),
        sendBlocked:
          Boolean(draftRuntimeRefusal) ||
          credentialProfileSendBlocked ||
          reviewCheckoutPending,
        inertPlaceholder: welcomeScreen
          ? "Connect an account to start chatting"
          : undefined,
        mobile: mobileLayout,
        // Mobile has no collapsed bar: the composer reports when it takes over the
        // bottom edge (so the dock's row stands down) and when a draft is waiting in
        // it (so the dock's field can show it), and hands back the three reaches the
        // dock's row makes into it — the synchronous open the keyboard needs, the
        // file picker, and Send.
        onVisibilityChange: setComposerVisible,
        onDraftPreviewChange: setComposerDraft,
        attachRef: attachComposerRef,
        openRef: openComposerRef,
        submitRef: submitComposerRef,
        // Mobile dictation belongs to the dock's row, so the toolbar mic hands over
        // to it and the finished text comes back as data, inserted at the caret the
        // composer remembered when it handed over.
        onRequestDictation: mobileLayout ? requestDictation : undefined,
        transcript: dictationTranscript,
        isModelDisabled,
        accountName: displayAccountName,
        selectedAgentType: showAgentTypePicker ? agentTypeForPicker : undefined,
        availableAgentTypes: showAgentTypePicker
          ? availableAgentTypes
          : undefined,
        onAgentTypeChange: showAgentTypePicker
          ? pickStagedAgentType
          : undefined,
      }}
      transcript={{
        intro: setupGreeting,
        runProgress: shownOptimisticSession ? null : state.runProgress,
        changedFiles: workspaceChangedFiles,
        paObjectReferences,
        onOpenPaObject: openPaObject,
        onOpenChangedFile: openWorkspaceFile,
        onRetryWorktreeProvision,
        turnStatsSeed: transcriptTurnStatsSeed,
        forkBoundary: transcriptForkBoundary,
        onRegisterViewHold: registerTranscriptViewHold,
        loadingPreview: usePreview,
        onPreviewInteraction: markPreviewInteracted,
      }}
      // New session: composer anchored at the bottom (same as an active chat) so
      // it uses the full width/height instead of floating in the middle. The
      // quick-start rows fill the space above it (no hero line — a stable layout
      // beats a greeting; the composer placeholder carries the same message).
      // No horizontal padding here: the quick-start rows own their own inset so
      // they can scroll edge-to-edge instead of being clipped by a page gutter.
      emptySurface={
        setupScreen ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="mx-auto w-full max-w-3xl px-4 py-6">
              {setupGreeting}
            </div>
          </div>
        ) : welcomeScreen ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <Suspense
              fallback={<LazySurfaceFallback label="Opening welcome…" />}
            >
              <FirstRunSetup
                assistantName={state.settings.permanentAssistant.name}
                profiles={credentialProfiles}
                modelsByProfile={credentialProfileModels}
                onEnableClaude={enableClaudeSdk}
                onNavigate={navigate}
              />
            </Suspense>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto py-6">
            {showContextPicker ? (
              <NewSessionQuickStart
                credentialProfiles={activeCredentialProfiles}
                credentialProfileModels={credentialProfileModels}
                credentialProfilesLoaded={
                  credentialProfileProjection !== undefined
                }
                credentialProfilesError={errorOf(credentialProfileFetch.state)}
                onRetryCredentialProfiles={credentialProfileFetch.reload}
                usageIndicators={state.usageIndicators}
                selectedCredentialProfileId={credentialProfileId}
                automaticAccountName={automaticPreviewName}
                requiresEnterprise={requiresEnterprise}
                onRequiresEnterpriseChange={(enterprise) =>
                  selectNewSessionAccount(
                    // An explicit account the requirement excludes falls back to
                    // Automatic rather than silently running elsewhere.
                    enterprise &&
                      !activeCredentialProfiles.some(
                        (item) =>
                          item.id === credentialProfileId && item.enterprise,
                      )
                      ? null
                      : credentialProfileId,
                    enterprise,
                  )
                }
                onSelectCredentialProfile={(id) =>
                  selectNewSessionAccount(id, requiresEnterprise)
                }
                agentTypes={availableAgentTypes}
                selectedAgentType={agentTypeForPicker}
                onSelectAgentType={pickStagedAgentType}
                worktrees={orderedWorktrees}
                worktreesLoaded={state.worktrees !== null}
                projects={orderedPickerProjects}
                projectsLoaded={projectsLoaded}
                selectedProjectId={pendingProjectContext}
                onSelectProject={stageProjectContext}
                selectedWorktreeId={pendingWorktreeContext}
                onSelectWorktree={stageWorktreeContext}
                newWorktreeStaged={pendingNewWorktree}
                onSelectNewWorktree={stageNewWorktree}
                reviewCheckout={reviewCheckout}
                models={pickerModels}
                selectedModel={displaySession?.model}
                onSelectModel={(m) => runtimeActions.setModel(m.provider, m.id)}
                thinkingLevel={currentThinkingLevel}
                onSelectThinking={(level) =>
                  runtimeActions.setThinkingLevel(level)
                }
                // A comment-review draft starts through the review handoff,
                // which carries no agent definition.
                // Offered on /sessions/create only, where the `agents` topic is
                // held.
                agents={
                  route.name === "new" && !pendingWorktreeReview
                    ? state.agentLibrary
                    : undefined
                }
                selectedAgent={(pendingStart ?? stagedStart)?.agent ?? null}
                onSelectAgent={stageAgent}
              />
            ) : null}
          </div>
        )
      }
    />
  );

  // The left sidebar's navigation callbacks. Opening an object just navigates: on
  // mobile that object route IS what replaces the browser screen (ui-shell.md,
  // Small Screens), and on desktop the panel stays open beside it.
  const sidebarContent = (
    <Suspense fallback={<LazySurfaceFallback label="Opening sidebar…" />}>
      {/* The sidebar's worktree rows open the same action list as the
          worktree page's menu, with its dialogs. */}
      <WorktreeActionsHostProvider
        worktrees={state.worktrees}
        statuses={state.worktreeStatuses}
        sessions={state.sessions}
        sessionsFresh={state.sessionListFresh}
        onStartSession={startSessionInWorktree}
        onMerge={requestMergeWorktree}
      >
        <Sidebar
          sessions={state.sessions}
          archivedSessionCount={state.archivedSessionCount}
          archivedSessionsLoaded={state.archivedSessionsLoaded}
          currentId={displayCurrentId}
          readCurrentId={readCurrentSessionId}
          onSelect={openSession}
          onNavAction={runNavAction}
          onOpenBackgroundTasks={openBackgroundTasks}
          assistantUnread={assistantUnread}
          assistantLabel={
            state.settings.permanentAssistant.name || "Personal Assistant"
          }
          firstRunNav={firstRun || guidedSetup}
          onArchive={archiveSession}
          onSettleSession={settleSession}
          onDismissSessionFailure={dismissSessionFailure}
          onWithdrawPeerRequest={withdrawPeerRequest}
          onRenameSession={promptRenameSession}
          onDeleteSession={confirmDeleteSession}
          onLoadArchivedSessions={actions.loadArchivedSessions}
          focusToken={sidebarFocusToken}
          section={sidebarSection}
          onSectionChange={handleSidebarSectionChange}
          mobile={mobileLayout}
          onStartSessionForProject={startSessionForProject}
          tasksFresh={state.taskListFresh}
          projectsFresh={state.projectListFresh}
          worktreesFresh={state.worktreesFresh}
          domainListsSubscribed={activeTopics.some(
            (topic) =>
              topic === "tasks" ||
              topic === "projects" ||
              topic === "worktrees",
          )}
          selectedTaskId={selectedTaskId}
          onLoadBacklog={loadBacklog}
          onOpenTask={openTaskById}
          onOpenSessionForTask={openSession}
          onStartSessionForTask={startSessionForTask}
          onNavigate={openBacklogRowLink}
          onCycleTaskStatus={cycleTaskStatus}
          onReorderTasks={reorderBacklog}
          projects={projects}
          projectsLoaded={projectsLoaded}
          projectMutations={state.projectMutations}
          selectedProjectId={selectedProjectId}
          onLoadProjects={loadProjects}
          onReorderProjects={reorderProjects}
          onOpenProject={openProject}
          initiatives={state.initiatives}
          worktrees={state.worktrees}
          worktreeStatuses={state.worktreeStatuses}
          lastKnownWorktreeStatuses={state.cachedWorktreeStatuses}
          worktreeHosting={worktreeHosting.hosting}
          dirtyWorktrees={dirtyWorktrees}
          workflowIndicators={workflowIndicators}
          workflowRuns={state.workflowRuns}
          workflowCards={state.workflowCards}
          onOpenWorkflowRun={openWorkflowRun}
          onSettleWorkflowRun={settleWorkflowRun}
          onSetInboxPositions={setInboxPositions}
          pullRequestInventory={pullRequestInventory.state}
          pullRequestReviewJobs={state.pullRequestReviewJobs}
          onRetryPullRequestReviewJob={pullRequestReviewJobs.retry}
          onReloadPullRequests={pullRequestInventory.reload}
          pullRequestsFetchedAt={pullRequestInventory.fetchedAt}
          pullRequestsRefreshing={pullRequestInventory.refreshing}
          pullRequestInventoryNotice={pullRequestInventory.notice}
          pullRequestInventoryNoticeDetail={pullRequestInventory.noticeDetail}
          pullRequestInventoryLimitation={pullRequestInventory.limitation}
          onRefreshPullRequests={refreshPullRequests}
          worktreeCleanup={worktreeCleanupProps}
          selectedPullRequest={pullRequestTarget}
          onOpenPullRequest={openPullRequest}
          onReviewPullRequest={pullRequestReview.review}
          reviewingPullRequest={pullRequestReview.preparation?.key ?? null}
          selectedWorktreeId={selectedWorktreeId}
          selectedWorktreeFile={selectedWorktreeFile}
          knowledgeView={
            route.name === "knowledge" ? (route.view ?? "files") : null
          }
          knowledgeEnabled={knowledgeEnabled}
          knowledgeUncommitted={knowledgeUncommittedCount(
            state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID],
          )}
          onOpenKnowledge={openKnowledge}
          knowledgeFilePath={route.name === "knowledge" ? route.path : null}
          knowledgeRefreshToken={
            state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID]?.updatedAt ?? 0
          }
          onOpenKnowledgeFile={openKnowledgeFile}
          schedules={state.schedules}
          schedulesAnswered={schedulesAnswered}
          scheduleListError={state.scheduleListError}
          onRetrySchedules={actions.retrySchedules}
          selectedScheduleId={selectedScheduleId}
          onOpenSchedule={openSchedule}
          watches={state.watches}
          watchesSelected={route.name === "watches"}
          onOpenWatches={openWatches}
          schedulesScreen={phoneSchedulesScreen}
          onLoadWorktrees={actions.listWorktrees}
          onOpenWorktree={openWorktree}
          onStartSessionInWorktree={startSessionInWorktree}
          onRemoveWorktree={requestRemoveWorktree}
          activeSection={activeSettingsSection}
          onOpenSection={openSettingsSection}
          state={backlogState}
          actions={actions}
          prefs={prefs}
          onUpdatePrefs={update}
        />
      </WorktreeActionsHostProvider>
    </Suspense>
  );

  // Draft-session staged context (task attach / project / worktree context
  // queued for the first prompt), surfaced in the inspector as object references.
  const stagedContextRefs: ObjectRef[] = displayHasUserPrompt
    ? []
    : [
        ...(pendingWorktreeContext
          ? worktreeObjectTreeRefs(
              state.worktrees?.find(
                (worktree) => worktree.id === pendingWorktreeContext,
              ) ?? {
                id: pendingWorktreeContext,
                branch: pendingWorktreeContext,
                ...(pendingProjectContext != null
                  ? { projectId: pendingProjectContext }
                  : {}),
              },
              projects,
              state.worktreeStatuses[pendingWorktreeContext],
            )
          : []),
        ...(pendingTaskAttach
          ? [
              {
                kind: "task" as const,
                id: pendingTaskAttach.taskId,
                title: pendingTaskAttach.title,
                subtitle: "Attached to first prompt",
              },
            ]
          : []),
        ...(pendingProjectContext &&
        !pendingWorktreeContext &&
        !pendingFileContext
          ? [
              {
                kind: "project" as const,
                id: pendingProjectContext,
                title: (() => {
                  const project = projects.find(
                    (p) => p.id === pendingProjectContext,
                  );
                  return project
                    ? `${project.key} · ${project.name}`
                    : pendingProjectContext;
                })(),
                subtitle: "Project context",
              },
            ]
          : []),
      ];

  // Open an object in the main pane from the inspector; the sidebar stays put
  // (navigation rule 2).
  const inspectorOpeners: ObjectOpeners = {
    onOpenTask: (id) => navigateFromInspector(taskPath(id)),
    onOpenProject: (id) => navigateFromInspector(projectPath(id)),
    onOpenSession: (id) => navigateFromInspector(sessionPath(id)),
    onOpenWorktree: (id) => navigateFromInspector(worktreePath(id)),
    onOpenKnowledge: (id) => navigateFromInspector(knowledgeEntryHref(id)),
  };

  // An archived Task has no Backlog row; its page is drawn from its body, and
  // so is its inspector (`TaskManagementPage`'s routing does the same).
  const inspectedBody = selectedTaskDetailState
    ? dataOf(selectedTaskDetailState)
    : null;
  const inspectedTask =
    route.name === "tasks" && route.id
      ? (backlogTasks.find((t) => t.id === route.id) ??
        (inspectedBody?.id === route.id
          ? taskSummaryOf(inspectedBody)
          : undefined))
      : undefined;
  // The session's actions (`sessionInspectorActions`): published by the
  // session header into its ⋯ on every layout, since on a phone the inspector
  // only mounts while its sheet is open.
  const sessionActionInputs: SessionActionInputs = {
    sessionId: displayCurrentId,
    sessions: state.sessions,
    // Settling is the same command the inbox card sends, guarded by the same
    // shared reason — the CLUSTER's, since the command shelves the peers this
    // session coordinates along with it.
    onSettle: displaySessionListItem
      ? () =>
          settleSession(
            displaySessionListItem.id,
            displaySessionListItem.settledAt === undefined,
          )
      : undefined,
    settled: displaySessionListItem?.settledAt !== undefined,
    ...(displaySessionListItem
      ? (() => {
          const { blocked } = sessionSettleCascade(
            displaySessionListItem.id,
            state.sessions,
            state.workflowRuns,
            state.workflowCards,
          );
          return blocked ? { settleBlockedReason: blocked } : {};
        })()
      : {}),
    onRename:
      displaySessionListItem && !displayDriveRefusal
        ? () => promptRenameSession(displaySessionListItem.id)
        : undefined,
    onArchive: displaySessionListItem
      ? () => archiveSession(displaySessionListItem.id)
      : undefined,
    onDelete:
      displaySessionListItem && !displayDriveRefusal
        ? () => confirmDeleteSession(displaySessionListItem.id)
        : undefined,
    onOpenWorktreeChanges: displayWorktreeId
      ? () => navigate(worktreePath(displayWorktreeId, "changes"))
      : undefined,
    // Only a managed checkout the list still knows: never the main one, and
    // the dialog reads its branch and status from that record.
    onRemoveWorktree:
      displayWorktreeId &&
      state.worktrees?.some(
        (worktree) =>
          worktree.id === displayWorktreeId &&
          !worktree.isMain &&
          worktree.status !== "removed",
      )
        ? () => requestRemoveWorktree(displayWorktreeId)
        : undefined,
    // Mirrors the composer's /review guards: something to review, and never
    // while the agent is streaming (a second agent on a live working tree).
    onReviewWork:
      displayHasUserPrompt && !displayStreaming && !displayDriveRefusal
        ? () => {
            const error = startReviewSessionForSession();
            if (error) showToast(error);
          }
        : undefined,
    // Taking a spawned peer over is explicit: messaging it is a poke and
    // leaves its coordinator in charge.
    onSetSpawnOwnership: displaySessionListItem?.spawnedBySessionId
      ? (ownership: SettableSpawnOwnership) =>
          actions.setSpawnOwnership(displaySessionListItem.id, ownership)
      : undefined,
  };
  // The Task inspector: the Task's sessions, its actions and its context, ONE
  // composition for the Task route and for the Task an Initiative page shows in
  // its panel. Only what follows a removal differs: the Task route goes back to
  // the Backlog, an Initiative page stays where it is.
  const taskInspectorFor = (
    task: Task | undefined,
    options: {
      afterRemove?: () => void;
      noSessionRefs?: boolean;
      initiatives?: readonly TaskInitiativeRef[] | undefined;
    } = {},
  ) => (
    <TaskInspector
      task={task}
      sessions={state.sessions}
      worktrees={state.worktrees}
      worktreeStatuses={state.worktreeStatuses}
      worktreeHosting={worktreeHosting.hosting}
      worktreesError={state.worktreeListError}
      worktreesFresh={state.worktreesFresh}
      onReloadWorktrees={actions.listWorktrees}
      openers={inspectorOpeners}
      onStartSession={startSessionForTask}
      noSessionRefs={options.noSessionRefs ?? false}
      initiatives={options.initiatives}
      onNavigate={navigateFromInspector}
      taskTitle={(id) => backlogTasks.find((t) => t.id === id)?.title}
      // Only a Task with a Project can have a run worktree provisioned; the
      // server still owns the real git-backed check and refuses with a
      // readable error inside the sheet.
      onRunWorkflow={
        task?.projectId ? (taskId) => setWorkflowStartTaskId(taskId) : undefined
      }
      onArchive={(taskId) => {
        if (runTaskArchive([taskId], taskArchiveContext, actions))
          options.afterRemove?.();
      }}
      onUnarchive={(taskId) => actions.archiveTask(taskId, false)}
      onDelete={(taskId) => {
        if (!task) return;
        // The same act as the Backlog's, through the same rules: subtree-shaped
        // and deepest first, with the count declared in the question
        // (`lib/taskDelete.ts`). Deleting the head alone from here would scatter
        // the subtasks the tree's own delete removes. An archived Task is not
        // in that list, so it joins it for the count.
        const tasks = taskArchiveContext.tasks.some(
          (candidate) => candidate.id === taskId,
        )
          ? taskArchiveContext.tasks
          : [...taskArchiveContext.tasks, task];
        const doomed = deleteSet(tasks, [taskId]);
        const { title, body } = deleteConfirmation(tasks, [taskId], doomed);
        void dialogs
          .confirm({ title, body, confirmLabel: "Delete", danger: true })
          .then((confirmed) => {
            if (!confirmed) return;
            for (const id of doomed) actions.deleteTask(id);
            options.afterRemove?.();
          });
      }}
    >
      {task && (
        <TaskContextSections
          task={task}
          projects={projects.filter((p) => p.status !== "archived")}
          projectsById={projectsById}
          jiraHost={state.settings.jira.jiraHost}
          forgejoBaseUrl={state.settings.forgejo.baseUrl}
          onPatch={(patch) =>
            actions.saveTask({
              id: task.id,
              status: task.status,
              ...patch,
            })
          }
          onOpenProject={(id) => navigateFromInspector(projectPath(id))}
        />
      )}
    </TaskInspector>
  );
  // The expanded mobile dock covers the PR page. Only the visible surface
  // announces inventory failures and offers the inline retry.
  const pullRequestStatusInDock =
    mobileLayout &&
    inspectorOpen &&
    !dockSuppressed &&
    !composerOwnsBottomEdge &&
    !focusedShell;
  const rightPanelContent =
    route.name === "tasks" && route.id ? (
      taskInspectorFor(inspectedTask, {
        afterRemove: () => openSidebarSection("tasks"),
        // The Initiatives come with the full Task, like its links. On an
        // Initiative page's panel the Task detail above lists them instead.
        ...(inspectedBody?.id === route.id
          ? { initiatives: inspectedBody.initiatives }
          : {}),
      })
    ) : route.name === "initiatives" && route.id ? (
      initiativeSelectedTaskId ? (
        // The selected Task in full, the same composition the Task route shows
        // across its page and its panel: the Task detail (title, status with
        // its busy and failure, description, links, runs) over the Task
        // inspector (sessions, Start session, context). The detail owns the
        // body read, its refresh, not-found and failure. One scroll column,
        // keyed by the Task, so nothing carries over to the next selection.
        //
        // Its own action scope, like the Knowledge and Worktree panels': the
        // Task's Start and the Task inspector's menu belong to the Task header
        // drawn here, so the Initiative's page header never wears them.
        <RoutePrimaryActionProvider
          key={initiativeSelectedTaskId}
          action={initiativeTaskPrimaryAction}
        >
          <div className="flex h-full min-h-0 flex-col overflow-y-auto">
            <Suspense fallback={<LazySurfaceFallback label="Opening Task…" />}>
              <TaskManagementPage
                backlogState={backlogState}
                connected={state.connected}
                detailState={selectedTaskDetailState}
                failure={state.objectFailures.task[initiativeSelectedTaskId]}
                onDismissFailure={() =>
                  actions.dismissObjectFailure("task", initiativeSelectedTaskId)
                }
                workflowRuns={selectedTaskWorkflowRuns}
                workflowCards={selectedTaskWorkflowCards}
                accountNames={accountNames}
                sessions={backlogSessions}
                taskMutations={selectedTaskMutations}
                actions={actions}
                prefs={prefs}
                onUpdatePrefs={update}
                selectedId={initiativeSelectedTaskId}
                detailOnly
                // The panel is the object's own surface on every layout, so its
                // status control stays in the detail rather than the dock.
                mobile={false}
                onSelect={(id) => navigateFromInspector(taskPath(id))}
                onNavigate={navigateFromInspector}
                onCloseDetail={() => {}}
                onClose={() => {}}
                paObjectReferences={paObjectReferences}
                onOpenPaObject={(link) => navigateFromInspector(link.href)}
                onOpenSession={(id) => navigateFromInspector(sessionPath(id))}
                workflowIndicators={workflowIndicators}
              />
            </Suspense>
            {initiativeSelected
              ? taskInspectorFor(initiativeSelected.task, {
                  noSessionRefs:
                    initiativeSelected.answered &&
                    (initiativeSelected.task.sessionRefs ?? []).length === 0,
                })
              : null}
          </div>
        </RoutePrimaryActionProvider>
      ) : (
        <Inspector relations={[]} actions={[]}>
          <InitiativeInspectorSummary
            summary={state.initiatives.find((item) => item.id === route.id)}
          />
        </Inspector>
      )
    ) : route.name === "projects" && route.id ? (
      <ProjectInspector
        project={
          selectedProjectDetailState
            ? (dataOf(selectedProjectDetailState) ?? undefined)
            : undefined
        }
        projects={projects}
        tasks={backlogTasks}
        sessions={state.sessions}
        worktreeState={selectedProjectWorktreeState}
        onReloadWorktrees={reloadWorktrees}
        openers={inspectorOpeners}
        onStartSession={startSessionForProject}
        onSave={(patch) => actions.saveProject(route.id!, patch)}
        mutationStates={projectPageMutationCache.current.value}
        onArchive={() => {
          actions.archiveProject(route.id!);
        }}
        onDelete={() => {
          const project = projects.find(
            (candidate) => candidate.id === route.id,
          );
          void dialogs
            .confirm({
              title: `Delete Project “${project?.name ?? route.id}”?`,
              body: "This removes it from the registry and cannot be undone.",
              confirmLabel: "Delete",
              danger: true,
            })
            .then((confirmed) => {
              if (confirmed) actions.deleteProject(route.id!);
            });
        }}
      />
    ) : route.name === "worktrees" && route.id ? (
      <WorktreeInspector
        // Keyed by the worktree it inspects. The panel survives navigation
        // otherwise, and its flows hold per-worktree state — a retirement's
        // consent-bearing refusal above all, which under another branch would
        // enable a forced retirement there (`worktree/useWorktreeRetire.tsx`).
        key={route.id}
        worktree={state.worktrees?.find((item) => item.id === route.id)}
        status={state.worktreeStatuses[route.id]}
        projects={projects}
        sessions={state.sessions}
        comments={state.worktreeComments[route.id] ?? NO_WORKTREE_COMMENTS}
        reviewSets={
          state.worktreeReviewSets[route.id] ?? NO_WORKTREE_REVIEW_SETS
        }
        onOpenComment={(commentId) => openWorktreeComment(route.id!, commentId)}
        openers={inspectorOpeners}
      />
    ) : route.name === "pullRequests" ? (
      pullRequestTarget ? (
        <PullRequestInspector
          // Keyed by the pull request it inspects: the merge flow's refusal is
          // consent-bearing, and under another pull request it would arm a
          // forced checkout removal there
          // (`pullRequest/usePullRequestMergeCleanup.tsx`).
          key={`${pullRequestTarget.projectId}#${pullRequestTarget.provider}#${pullRequestTarget.repositoryKey}#${pullRequestTarget.number}`}
          state={pullRequestDetail}
          projects={projects}
          joins={pullRequestJoins}
          worktreeStatuses={state.worktreeStatuses}
          openers={inspectorOpeners}
          onStartSession={startSessionInWorktree}
          onReload={pullRequestInventory.reload}
          onRefresh={refreshPullRequests}
          refreshing={pullRequestInventory.refreshing}
          inventoryNotice={pullRequestInventory.notice}
          inventoryNoticeDetail={pullRequestInventory.noticeDetail}
          inventoryLimitation={pullRequestInventory.limitation}
          showInventoryStatus={pullRequestStatusInDock}
        />
      ) : (
        <Inspector relations={[]} actions={[]} />
      )
    ) : route.name === "knowledge" && knowledgeEnabled ? (
      <KnowledgeInspector
        status={state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID]}
      />
    ) : !routeInspectsSession(route) ? (
      <Inspector relations={[]} actions={[]} />
    ) : (
      <SessionInspector
        sessionId={displayCurrentId}
        scheduleBacklink={sessionScheduleBacklink}
        onSetPeerTurnCap={
          displaySessionListItem ? actions.setSessionPeerTurnCap : undefined
        }
        onRequireEnterprise={
          displaySessionListItem ? actions.requireSessionEnterprise : undefined
        }
        runtime={
          sessionRuntime
            ? {
                ...sessionRuntime,
                ...(runtimeRevealNonce
                  ? { revealNonce: runtimeRevealNonce }
                  : {}),
              }
            : undefined
        }
        enterpriseAccountAvailable={
          displayCredentialProfile !== undefined &&
          credentialProfiles.some(
            (profile) =>
              profile.enabled &&
              profile.enterprise &&
              profile.provider === displayCredentialProfile.provider,
          )
        }
        originTask={sessionOriginTask}
        relatedTasks={relatedGlobalTasks}
        sessionTasks={sessionTasks}
        forkOrigin={displaySession?.forkOrigin}
        credentialProfile={
          displayCredentialProfile
            ? {
                name: displayCredentialProfile.name,
                provider: displayCredentialProfile.provider,
              }
            : undefined
        }
        // Before the first prompt the runtime is still the staged selection, the
        // same one the composer's pickers show.
        model={
          displaySession?.model ??
          (runtimeHasStarted || displayDriveRefusal
            ? undefined
            : defaultNewSessionModel)
        }
        thinkingLevel={
          displaySession?.thinkingLevel ??
          (runtimeHasStarted || displayDriveRefusal
            ? undefined
            : defaultNewSessionThinking)
        }
        sessions={state.sessions}
        projects={projects}
        worktree={(() => {
          const id = displaySession?.worktreeId;
          if (!id) return undefined;
          return (
            state.worktrees?.find((item) => item.id === id) ?? {
              id,
              branch: displayWorktreeStatus?.branch ?? "worktree",
            }
          );
        })()}
        worktreeStatus={displayWorktreeStatus}
        worktrees={state.worktrees}
        worktreeStatuses={state.worktreeStatuses}
        worktreeHosting={worktreeHosting.hosting}
        worktreesError={state.worktreeListError}
        worktreesFresh={state.worktreesFresh}
        onReloadWorktrees={actions.listWorktrees}
        peerPromptPeers={displaySession?.peerPromptPeers}
        stagedRefs={stagedContextRefs}
        openers={inspectorOpeners}
        onNavigate={openWorktreeFileBeside}
        onStartSessionInWorktree={startSessionInWorktree}
        onRemoveWorktree={requestRemoveWorktree}
        compactionRows={
          !displayDriveRefusal && displaySession?.compactionWindow ? (
            <CompactionWindowRows
              sessionId={displaySession.sessionId}
              harness={displaySession.harness}
              window={displaySession.compactionWindow}
              edit={state.compactionWindowEdits[displaySession.sessionId]}
              onSave={(tokens) =>
                actions.setCompactionWindow(displaySession.sessionId, tokens)
              }
            />
          ) : !displayDriveRefusal &&
            stagedStart &&
            optimisticModel &&
            offersNewSessionWindow({
              started: runtimeHasStarted,
              staged: true,
              reviewStaged: pendingWorktreeReview !== null,
              held: stagedSend,
            }) ? (
            <NewSessionCompactionWindowRows
              draftId={stagedStart.id}
              model={optimisticModel}
              agentDefault={
                stagedStart.agent !== undefined
                  ? agentWindowDefault(
                      dataOf(state.agentLibrary),
                      stagedStart.agent,
                    )
                  : undefined
              }
              modelDefault={
                state.settings.models.compactionWindows[
                  modelKey(optimisticModel)
                ]
              }
              picked={newSessionWindow}
              onPick={(tokens) =>
                setNewSessionWindowPick(
                  tokens === undefined
                    ? undefined
                    : { key: modelKey(optimisticModel), tokens },
                )
              }
            />
          ) : undefined
        }
      >
        <SessionContextSections
          sessionId={displaySession?.sessionId}
          toolExposure={displaySession?.toolExposure}
          agent={displaySession?.agent}
          schedulesSection={sessionSchedulesSection}
          watchesSection={
            displaySessionId &&
            route.name === "session" &&
            displaySessionId === state.session?.sessionId ? (
              <SessionWatchesSection
                key={displaySessionId}
                sessionId={displaySessionId}
                connected={state.connected}
                watches={state.watches}
                answered={watchesAnswered}
                listError={state.watchListError}
                onRetry={actions.retryWatches}
                mutations={state.watchMutations}
                actions={actions}
                onOpen={navigate}
              />
            ) : undefined
          }
          onOpenAgent={(name) =>
            navigateFromInspector(
              `${settingsPath("agents")}?entry=${encodeURIComponent(name)}`,
            )
          }
          activeSkills={displaySession?.activeSkills}
          skillInvocations={displaySession?.skillInvocations}
          skillLibrary={state.skillLibrary}
          artifacts={sessionArtifacts}
          pendingPostReloadContinuation={pendingPostReloadContinuation}
          browserRuntimes={browserRuntimes}
          onCancelPostReloadContinuation={actions.cancelPostReloadContinuation}
          approvalGrants={approvalGrants}
          inheritedApprovalGrants={shownApprovalGrants?.inherited}
          approvalGrantInheritance={shownApprovalGrants?.inheritance}
          sessions={state.sessions}
          onOpenSession={(id) => {
            actions.warmSessionTimeline(id);
            navigateFromInspector(sessionPath(id));
          }}
          onRevokeApprovalGrant={actions.revokeApprovalGrant}
          onGrantApproval={actions.grantApprovalForSession}
          onSetApprovalGrantScope={actions.setApprovalGrantScope}
        />
        <BackgroundWorkSection
          sessionId={displaySessionListItem?.id}
          items={state.backgroundWorkItems}
          activity={displaySessionListItem?.backgroundActivity}
          artifacts={sessionArtifacts}
          stopPending={backgroundStopPending}
          onStop={actions.stopBackgroundWork}
          onStopAll={actions.stopAllBackgroundWork}
          onOpenRegistry={(itemId) =>
            navigateFromInspector(backgroundTasksPath(itemId))
          }
          protectedTurnWait={
            displaySessionListItem
              ? state.backgroundHostCloseWaiting.includes(
                  displaySessionListItem.id,
                )
              : false
          }
        />
        <LoadedMemorySection
          sessionId={displaySession?.sessionId}
          hasAcceptedUserTurn={runtimeHasStarted}
          stagedScope={{
            persona: displayAgentType,
            ...(pendingProjectContext
              ? { projectId: pendingProjectContext }
              : pendingTaskAttach
                ? (() => {
                    // Resolve the ACTUAL project from the authoritative task list rather
                    // than just showing the Task's title (a title is not a scope).
                    const task = backlogTasks.find(
                      (t) => t.id === pendingTaskAttach.taskId,
                    );
                    if (!task)
                      return {
                        pendingTaskTitle: pendingTaskAttach.title,
                        projectUnresolved: true as const,
                      };
                    return task.projectId
                      ? {
                          projectId: task.projectId,
                          pendingTaskTitle: pendingTaskAttach.title,
                        }
                      : {
                          projectIsGlobal: true as const,
                          pendingTaskTitle: pendingTaskAttach.title,
                        };
                  })()
                : {}),
          }}
          memory={memory}
          loadingEnabled={state.settings.memory.loadingEnabled}
          maxCards={state.settings.memory.maxCards}
          onOpenManager={() => navigateFromInspector(settingsPath("memory"))}
        />
      </SessionInspector>
    );

  // Desktop right-panel surfaces live in a closeable tab host. The mobile dock
  // deliberately receives the Inspector directly, preserving its existing flip-up
  // interaction and action sheet.
  const desktopRightPanelContent = (
    <InspectorChromeProvider header={false} desktopTabs>
      <RightPanelTabs
        assistantUnread={assistantUnread}
        chatHost={chatHost}
        sessionPanelId={sessionPanelId}
        onSelectPanelSession={setSessionPanelId}
        inspector={
          <SessionRowDetailsContext.Provider value={sessionRowDetails}>
            {rightPanelContent}
          </SessionRowDetailsContext.Provider>
        }
        knowledge={
          knowledgeEnabled ? (
            <Suspense fallback={<PaneLoading label="Opening Knowledge…" />}>
              <KnowledgePanel
                status={state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID]}
                prefs={prefs}
                onUpdatePrefs={update}
                openRequest={knowledgePanelOpenRequest}
                onNavigate={navigate}
              />
            </Suspense>
          ) : undefined
        }
        worktree={
          <Suspense fallback={<PaneLoading label="Opening worktree…" />}>
            <WorktreePanelWatch
              worktreeId={panelWorktreeId}
              connected={state.connected}
              actions={actions}
            />
            <WorktreePanel
              worktree={
                panelWorktreeId
                  ? state.worktrees?.find((item) => item.id === panelWorktreeId)
                  : undefined
              }
              worktreeId={panelWorktreeId}
              worktreesLoaded={state.worktrees !== null}
              status={
                panelWorktreeId
                  ? state.worktreeStatuses[panelWorktreeId]
                  : undefined
              }
              openRequest={panelWorktreeRequest ?? undefined}
              choices={panelWorktreeChoices}
              onSelectWorktree={selectPanelWorktree}
              worktreeActions={{
                sessions: state.sessions,
                sessionsFresh: state.sessionListFresh,
                onMergeWorktree: requestMergeWorktree,
                onStartSessionInWorktree: startSessionInWorktree,
              }}
              prefs={prefs}
              onUpdatePrefs={update}
              commentsByWorktreeId={state.worktreeComments}
              commentWatch={worktreeCommentWatch}
              commentActionsFor={worktreeCommentActionsFor}
              onSubmitReview={(worktreeId, commentIds) =>
                setWorktreeSubmission({ worktreeId, commentIds })
              }
              onNavigate={navigate}
            />
          </Suspense>
        }
        status={
          <Suspense fallback={<PaneLoading label="Loading status…" />}>
            <SessionStatusPanel
              sessionId={routeSessionItem?.id}
              sessionUpdatedAt={routeSessionItem?.updatedAt}
            />
          </Suspense>
        }
        // A tab nobody has looked at yet must not start fetching behind a shut
        // panel: this host stays mounted while it is closed, because the
        // Inspector publishes the page header's overflow actions from in here.
        visible={inspectorOpen}
        openRequest={rightPanelOpenRequest ?? undefined}
        onActivePanelChange={reportActiveRightPanel}
      />
    </InspectorChromeProvider>
  );

  return (
    // One definition of "what this object leads with", read by the wide page
    // header, the dock's action row and the object panel alike.
    <UserTimeZoneContext.Provider value={userTimeZone}>
      <RoutePrimaryActionProvider action={routePrimaryAction}>
        <DocumentCommentHostProvider host={documentCommentHost}>
          {/* Where a Knowledge entry named in a transcript card opens. A card is
          rendered by both chat surfaces — the main pane and the Personal
          Assistant panel — so the two targets are published, not threaded. */}
          <KnowledgeOpenTargetsProvider targets={knowledgeOpenTargets}>
            <PaObjectLinkSourceProvider value={paObjectLinkSource}>
              {import.meta.env.DEV ? (
                <PerfHud hotkey={prefs.perfHudHotkey} />
              ) : null}
              <PullRequestActionsProvider
                // The routed pull request's acts, owned once for the page's
                // inline buttons and the object panel alike.
                item={
                  pullRequestTarget ? (dataOf(pullRequestDetail) ?? null) : null
                }
                onReload={pullRequestInventory.reload}
                onStartSession={startSessionInWorktree}
                onReview={pullRequestReview.review}
                onStartReview={pullRequestReviewJobs.start}
                onRetryReviewJob={pullRequestReviewJobs.retry}
                reviewJobs={state.pullRequestReviewJobs}
              >
                <AppShell
                  mobile={mobileLayout}
                  // No app header on small screens: its actions are nav-bar slots now and its
                  // panel toggles never existed there, so the bar had nothing left to hold
                  // (ui-shell.md, Small Screens). On wide layouts it survives as the home of
                  // the two pane toggles, which have nowhere better yet.
                  // The first-run welcome and guided setup omit the top bar,
                  // both panels and edge-back without touching the saved
                  // layout preferences: they are all the install does yet.
                  header={
                    mobileLayout || focusedShell ? undefined : (
                      <Topbar
                        prefs={prefs}
                        updatePrefs={update}
                        sidebarOpen={sidebarPanelOpen}
                        inspectorOpen={inspectorOpen}
                        onToggleSidebar={toggleSidebarPanel}
                        onToggleInspector={() =>
                          setInspectorOpen((open) => !open)
                        }
                        connected={state.connected}
                        reloading={state.reloading}
                        hydrationSource={state.hydrationSource}
                        accountLoginAlerts={state.accountLoginAlerts}
                        gatewayStatus={state.gatewayStatus}
                        onNavigate={navigate}
                        usage={headerUsage}
                        hostMetrics={headerHostMetricsVisible}
                      />
                    )
                  }
                  left={
                    focusedShell
                      ? undefined
                      : {
                          open: sidebarPanelOpen,
                          width: prefs.sidebarWidth,
                          minWidth: SIDEBAR_MIN_WIDTH,
                          onResize: (width) => update({ sidebarWidth: width }),
                          animate: prefs.animateLeftSidebar,
                          // On mobile the browser is a route-driven screen, so it has no dismiss.
                          mobilePresentation: "screen",
                          onDismiss: () => setSidebarOpen(false),
                          label: "sidebar",
                          content: sidebarContent,
                        }
                  }
                  right={
                    focusedShell
                      ? undefined
                      : {
                          open: inspectorOpen,
                          width: prefs.taskDrawerWidth,
                          minWidth: TASK_DRAWER_MIN_WIDTH,
                          onResize: (width) =>
                            update({ taskDrawerWidth: width }),
                          animate: prefs.animateRightDrawer,
                          // On mobile the object panel is a bottom dock: peek at rest, sheet when
                          // expanded. `open` therefore means expanded there.
                          mobilePresentation: "dock",
                          ...(dockPeek !== undefined ? { peek: dockPeek } : {}),
                          mobileDockSuppressed:
                            dockSuppressed || composerOwnsBottomEdge,
                          onExpand: () => setInspectorOpen(true),
                          onDismiss: () => setInspectorOpen(false),
                          label: "inspector",
                          // The page header owns the inspector's overflow actions on wide layouts,
                          // so keep their publisher alive even when the panel itself is closed.
                          keepMountedWhenClosed: true,
                          // The expanded sheet is where a document's detailed zoom controls
                          // live on a phone; the desktop keeps them in the viewer's header.
                          content: mobileLayout ? (
                            <>
                              {documentRoute && documentNavigation?.zoom ? (
                                <DocumentZoomSection
                                  zoom={documentNavigation.zoom}
                                />
                              ) : null}
                              <SessionRowDetailsContext.Provider
                                value={sessionRowDetails}
                              >
                                {rightPanelContent}
                              </SessionRowDetailsContext.Provider>
                            </>
                          ) : (
                            desktopRightPanelContent
                          ),
                        }
                  }
                  edgeSwipe={focusedShell ? undefined : edgeSwipe}
                >
                  {routeDocumentTarget ? (
                    <DocumentNavigationMarker
                      target={routeDocumentTarget}
                      title={
                        routeDocumentTarget.path.split("/").pop() ??
                        routeDocumentTarget.path
                      }
                    />
                  ) : null}
                  {route.name === "tasks" ? (
                    <Suspense
                      fallback={<LazySurfaceFallback label="Opening Task…" />}
                    >
                      <TaskManagementPage
                        backlogState={backlogState}
                        connected={state.connected}
                        detailState={selectedTaskDetailState}
                        failure={
                          selectedTaskId
                            ? state.objectFailures.task[selectedTaskId]
                            : undefined
                        }
                        onDismissFailure={() =>
                          selectedTaskId &&
                          actions.dismissObjectFailure("task", selectedTaskId)
                        }
                        workflowRuns={selectedTaskWorkflowRuns}
                        workflowCards={selectedTaskWorkflowCards}
                        accountNames={accountNames}
                        sessions={backlogSessions}
                        taskMutations={selectedTaskMutations}
                        actions={actions}
                        prefs={prefs}
                        onUpdatePrefs={update}
                        selectedId={route.id ?? null}
                        detailOnly
                        back={screenBack}
                        mobile={mobileLayout}
                        onSelect={(id) => navigate(taskPath(id))}
                        onNavigate={openBacklogRowLink}
                        onCloseDetail={() => openSidebarSection("tasks")}
                        onClose={closeSettings}
                        paObjectReferences={paObjectReferences}
                        onOpenPaObject={(link) => navigate(link.href)}
                        onOpenSession={openSession}
                        workflowIndicators={workflowIndicators}
                      />
                    </Suspense>
                  ) : route.name === "schedules" ? (
                    <Suspense fallback={<LazySurfaceFallback />}>
                      {route.id ? (
                        <ScheduleDetailPage
                          // Another Schedule is another draft.
                          key={route.id}
                          back={screenBack}
                          id={route.id}
                          schedule={state.schedules.find(
                            (item) => item.id === route.id,
                          )}
                          answered={schedulesAnswered}
                          listError={state.scheduleListError}
                          onRetry={actions.retrySchedules}
                          history={state.scheduleHistory[route.id]}
                          mutations={state.scheduleMutations}
                          attempts={state.scheduleAttempts}
                          failure={state.objectFailures.schedule[route.id]}
                          liveSessions={state.liveSessions}
                          archived={archivedTargets}
                          onRequestArchived={actions.loadArchivedSessions}
                          onSave={actions.updateSchedule}
                          onDelete={actions.deleteSchedule}
                          onOpenHistory={actions.openScheduleHistory}
                          onCloseHistory={actions.closeScheduleHistory}
                          onRetryHistory={actions.retryScheduleHistory}
                          onOpen={navigate}
                          onClaimControls={claimDetailControls}
                          agentTypes={availableAgentTypes}
                          agentLibrary={state.agentLibrary}
                          projects={orderedPickerProjects}
                          tasks={backlogTasks}
                          accountModelsState={scheduleModelsState}
                          onRetryAccountModels={credentialProfileFetch.reload}
                        />
                      ) : browserScreen ? null : (
                        <SchedulesPage
                          back={screenBack}
                          schedules={state.schedules}
                          answered={schedulesAnswered}
                          listError={state.scheduleListError}
                          onRetry={actions.retrySchedules}
                          paused={state.settings.schedules.paused}
                          scheduleWake={state.scheduleWake}
                          mutations={state.scheduleMutations}
                          attempts={state.scheduleAttempts}
                          onSetPaused={actions.setSchedulesPaused}
                          onSetEnabled={actions.setScheduleEnabled}
                          onDelete={actions.deleteSchedule}
                          onOpen={navigate}
                          onClaimControls={claimPageControls}
                          projects={projects}
                        />
                      )}
                    </Suspense>
                  ) : route.name === "watches" ? (
                    <Suspense fallback={<LazySurfaceFallback />}>
                      {route.id ? (
                        <WatchDetailPage
                          key={route.id}
                          back={screenBack}
                          id={route.id}
                          watch={state.watches.find(
                            (item) => item.id === route.id,
                          )}
                          revision={
                            state.stateEventRevisions.watches?.[route.id]
                          }
                          answered={watchesAnswered}
                          listError={state.watchListError}
                          onRetry={actions.retryWatches}
                          detail={state.watchDetails[route.id]}
                          connected={state.connected}
                          mutations={state.watchMutations}
                          actions={actions}
                          onOpen={navigate}
                        />
                      ) : (
                        <WatchesPage
                          back={screenBack}
                          watches={state.watches}
                          answered={watchesAnswered}
                          listError={state.watchListError}
                          onRetry={actions.retryWatches}
                          connected={state.connected}
                          mutations={state.watchMutations}
                          actions={actions}
                          onOpen={navigate}
                        />
                      )}
                    </Suspense>
                  ) : route.name === "initiatives" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Initiatives…" />
                      }
                    >
                      {route.id ? (
                        <InitiativeDetailPage
                          // R3: another Initiative is another object, with its
                          // own loading state.
                          key={route.id}
                          initiativeId={route.id}
                          back={screenBack}
                          mobile={mobileLayout}
                          connected={state.connected}
                          summary={state.initiatives.find(
                            (item) => item.id === route.id,
                          )}
                          detailState={state.initiativeDetails[route.id]}
                          onLoadDetail={actions.requestInitiativeDetail}
                          onOpenInitiative={actions.setOpenInitiative}
                          liveTasks={initiativeLiveTasks}
                          sessions={state.sessions}
                          projectLabel={initiativeProjectLabel}
                          selectedTaskId={initiativeSelectedTaskId}
                          onSelectTask={selectInitiativeTask}
                          onOpenIndex={openInitiativesIndex}
                        />
                      ) : (
                        <InitiativesIndexPage
                          back={screenBack}
                          initiatives={state.initiatives}
                          fresh={state.initiativesFresh}
                          refreshing={state.initiativesRefreshing}
                          error={state.initiativeListError}
                          onRetry={actions.retryInitiatives}
                          onOpen={navigate}
                        />
                      )}
                    </Suspense>
                  ) : route.name === "projects" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Projects…" />
                      }
                    >
                      <ProjectDetailPage
                        key={selectedProjectId ?? "projects-index"}
                        back={screenBack}
                        projects={projects}
                        loaded={projectsLoaded}
                        listError={state.projectListError}
                        // The failure this project is CARRYING, for the writes no control
                        // on the page tracks. Retired by its own dismiss, or by this
                        // project's next write (`docs/messaging.md`).
                        failure={
                          selectedProjectId
                            ? state.objectFailures.project[selectedProjectId]
                            : undefined
                        }
                        onDismissFailure={() =>
                          selectedProjectId &&
                          actions.dismissObjectFailure(
                            "project",
                            selectedProjectId,
                          )
                        }
                        selectedId={selectedProjectId}
                        onLoad={loadProjects}
                        detailState={selectedProjectDetailState}
                        onLoadDetail={actions.requestProjectDetail}
                        onOpenProjection={actions.setOpenProjectProjection}
                        mutationStates={projectPageMutationCache.current.value}
                        onBackToList={projectBackToList}
                        onSave={saveProject}
                        onCloneRepo={cloneProjectRepo}
                        onRemoveClone={removeProjectRepo}
                        worktreeState={selectedProjectWorktreeState}
                        onLoadWorktrees={reloadWorktrees}
                        worktreeStatuses={projectPageStatusCache.current.value}
                        onOpenWorktree={openWorktree}
                        onCreateWorktree={createWorktreeForProject}
                        onStartSessionInWorktree={startSessionInWorktree}
                        onOpenProject={openProject}
                        sessions={state.sessions}
                        currentSessionId={displayCurrentId}
                        onOpenSession={openSession}
                        paObjectReferences={paObjectReferences}
                        onOpenPaObject={openProjectPaObject}
                      />
                    </Suspense>
                  ) : route.name === "pullRequests" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Pull Requests…" />
                      }
                    >
                      {cleanupReportId ? (
                        <WorktreeCleanupReportScreen
                          key={cleanupReportId}
                          back={screenBack}
                          worktreeId={cleanupReportId}
                          inventoryLinks={cleanupInventoryLinks}
                          observedHead={queueReportRow?.facts.head}
                          observedHeadAt={worktreeCleanupQueue.fetchedAt}
                          inventoryStatus={
                            !focusedShell &&
                            sidebarPanelOpen &&
                            sidebarSection === "pull-requests" ? null : (
                              <PullRequestInventoryStatus
                                refresh={{
                                  notice: pullRequestInventory.notice,
                                  detail: pullRequestInventory.noticeDetail,
                                  limitation: pullRequestInventory.limitation,
                                  refreshing: pullRequestInventory.refreshing,
                                  onRefresh: refreshPullRequests,
                                }}
                                hasSnapshot={
                                  dataOf(pullRequestInventory.state) !==
                                  undefined
                                }
                                readError={errorOf(pullRequestInventory.state)}
                                onReload={pullRequestInventory.reload}
                              />
                            )
                          }
                          advisory={
                            queueReportRow
                              ? cleanupStateLabel(queueReportRow.state)
                              : undefined
                          }
                          registryMarker={
                            cleanupRegistryEntry
                              ? JSON.stringify([
                                  cleanupRegistryEntry.path,
                                  cleanupRegistryEntry.branch,
                                  cleanupRegistryEntry.baseBranch,
                                ])
                              : state.worktrees === null
                                ? "loading"
                                : "absent"
                          }
                          sessions={state.sessions}
                          sessionsFresh={state.sessionListFresh}
                          navigate={navigate}
                        />
                      ) : pullRequestTarget ? (
                        // The page lists sessions with the inspector's rows,
                        // which read their worktree and account from here.
                        <SessionRowDetailsContext.Provider
                          value={sessionRowDetails}
                        >
                          <PullRequestDetailPage
                            // R3: the page is keyed by what it addresses, so switching pull
                            // requests mounts the new one's own loading state rather than
                            // leaving the previous body under a new number.
                            key={`${pullRequestTarget.projectId}#${pullRequestTarget.provider}#${pullRequestTarget.repositoryKey}#${pullRequestTarget.number}`}
                            back={screenBack}
                            target={pullRequestTarget}
                            state={pullRequestDetail}
                            onReload={pullRequestInventory.reload}
                            showInventoryStatus={!pullRequestStatusInDock}
                            providerRefresh={{
                              notice: pullRequestInventory.notice,
                              detail: pullRequestInventory.noticeDetail,
                              limitation: pullRequestInventory.limitation,
                              refreshing: pullRequestInventory.refreshing,
                              onRefresh: refreshPullRequests,
                            }}
                            refreshCount={pullRequestInventory.refreshCount}
                            projects={projects}
                            // ONE mapping, in a tested pure function: the lists AND what is
                            // known about their currency travel together, so a later tidy
                            // cannot quietly turn "not answered yet" into "there are none"
                            // (`lib/pullRequestInbox.ts`).
                            joins={pullRequestJoins}
                            status={
                              pullRequestWorktreeId
                                ? state.worktreeStatuses[pullRequestWorktreeId]
                                : undefined
                            }
                            onOpenWorktree={(id) =>
                              navigate(worktreePath(id, "changes"))
                            }
                            onOpenSession={openSession}
                            onOpenTask={openTaskById}
                          />
                        </SessionRowDetailsContext.Provider>
                      ) : (
                        <PullRequestIndexPlaceholder back={screenBack} />
                      )}
                    </Suspense>
                  ) : route.name === "worktrees" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Worktree…" />
                      }
                    >
                      {(() => {
                        const worktree = state.worktrees?.find(
                          (item) => item.id === route.id,
                        );
                        if (!worktree) {
                          return (
                            <WorktreePlaceholder
                              back={screenBack}
                              detail={
                                state.worktrees === null
                                  ? "Loading worktrees…"
                                  : "This worktree no longer exists."
                              }
                            />
                          );
                        }
                        return (
                          <WorktreeDetailPage
                            back={screenBack}
                            worktree={worktree}
                            status={state.worktreeStatuses[worktree.id]}
                            narrow={mobileLayout}
                            view={route.view ?? "changes"}
                            sessions={state.sessions}
                            sessionsFresh={state.sessionListFresh}
                            onMergeWorktree={requestMergeWorktree}
                            onStartSessionInWorktree={startSessionInWorktree}
                            filePath={route.path}
                            from={route.from}
                            to={route.to}
                            anchor={route.anchor}
                            navigate={navigate}
                            prefs={prefs}
                            onUpdatePrefs={update}
                            comments={
                              state.worktreeComments[worktree.id] ??
                              NO_WORKTREE_COMMENTS
                            }
                            onLoadComments={() =>
                              worktreeCommentWatch.list(worktree.id)
                            }
                            onUnloadComments={() =>
                              worktreeCommentWatch.unwatch(worktree.id)
                            }
                            onSubmitReview={(commentIds) =>
                              setWorktreeSubmission({
                                worktreeId: worktree.id,
                                commentIds,
                              })
                            }
                            commentActions={worktreeCommentActionsFor(
                              worktree.id,
                            )}
                            openComment={
                              worktreeCommentToOpen &&
                              worktreeCommentToOpen.worktreeId === worktree.id
                                ? {
                                    commentId: worktreeCommentToOpen.commentId,
                                    nonce: worktreeCommentToOpen.nonce,
                                  }
                                : undefined
                            }
                          />
                        );
                      })()}
                    </Suspense>
                  ) : route.name === "knowledge" && !knowledgeEnabled ? (
                    <EmptyBox
                      className="m-6"
                      action={
                        <Button
                          variant="outline"
                          onClick={() => openSettingsSection("knowledge-base")}
                        >
                          Open Knowledge Base settings
                        </Button>
                      }
                    >
                      The Knowledge Base is turned off.
                    </EmptyBox>
                  ) : route.name === "knowledge" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Knowledge…" />
                      }
                    >
                      <WorktreeDetailPage
                        back={screenBack}
                        worktree={knowledgeCheckoutRecord(
                          state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID],
                        )}
                        status={state.worktreeStatuses[KNOWLEDGE_WORKTREE_ID]}
                        title="Knowledge Base"
                        lineComments={false}
                        markdownPreviewFirst
                        // The sidebar's Knowledge section is the file tree.
                        browseAsDocuments
                        documentComments={knowledgeCommentDocument}
                        narrow={mobileLayout}
                        view={route.view ?? "files"}
                        filePath={route.path}
                        from={route.from}
                        to={route.to}
                        anchor={route.anchor}
                        navigate={navigate}
                        prefs={prefs}
                        onUpdatePrefs={update}
                        comments={NO_WORKTREE_COMMENTS}
                        onLoadComments={noopKnowledgeComments}
                        onUnloadComments={noopKnowledgeComments}
                        commentActions={NO_KNOWLEDGE_COMMENT_ACTIONS}
                        onSubmitReview={noopKnowledgeComments}
                      />
                    </Suspense>
                  ) : route.name === "settings" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening Settings…" />
                      }
                    >
                      <SettingsPage
                        back={screenBack}
                        models={state.models}
                        accountModels={settingsAccountModels}
                        credentialProfiles={credentialProfiles}
                        usageIndicators={state.usageIndicators}
                        onOpenSection={(section) =>
                          navigate(settingsPath(section))
                        }
                        projects={projects}
                        settings={state.settings}
                        gatewayChecks={state.gatewayChecks}
                        connected={state.connected}
                        memory={memory}
                        skills={state.skillLibrary}
                        agents={state.agentLibrary}
                        prefs={prefs}
                        speechToText={state.speechToText}
                        serverBuild={state.serverBuild}
                        coderActivity={state.coderActivity}
                        onWrite={actions.writeSettings}
                        settingSources={state.settingSources}
                        settingOverrideActions={state.settingOverrideActions}
                        onSetSettingOverride={actions.setSettingOverride}
                        onClearSettingOverride={actions.clearSettingOverride}
                        onReplaceGatewaySettings={
                          actions.replaceGatewaySettings
                        }
                        onClaimControls={claimSettingsControls}
                        onToggleSkill={actions.setSkillEnabled}
                        onUpdatePrefs={update}
                        onRefreshModels={actions.refreshModels}
                        modelsRefreshing={state.modelsRefreshRequestId !== null}
                        section={route.section}
                        onSaveAndTestJira={actions.saveAndTestJiraSettings}
                        onTestJira={actions.testJiraSettings}
                        jiraStatus={state.jiraStatus}
                        onSaveAndTestConfluence={
                          actions.saveAndTestConfluenceSettings
                        }
                        onTestConfluence={actions.testConfluenceSettings}
                        confluenceStatus={state.confluenceStatus}
                        onUpdateTempo={actions.updateTempoSettings}
                        onSaveAndTestTempo={actions.saveAndTestTempoSettings}
                        onTestTempo={actions.testTempoSettings}
                        tempoStatus={state.tempoStatus}
                        onUpdateGoogle={actions.updateGoogleSettings}
                        onSaveAndTestGoogle={actions.saveAndTestGoogleSettings}
                        onTestGoogle={actions.testGoogleSettings}
                        googleStatus={state.googleStatus}
                        onSaveAndTestSlack={actions.saveAndTestSlackSettings}
                        onTestSlack={actions.testSlackSettings}
                        slackStatus={state.slackStatus}
                        onSaveAndTestBrave={actions.saveAndTestBraveSettings}
                        onTestBrave={actions.testBraveSettings}
                        braveStatus={state.braveStatus}
                        onSaveAndTestContext7={
                          actions.saveAndTestContext7Settings
                        }
                        onTestContext7={actions.testContext7Settings}
                        context7Status={state.context7Status}
                        onSaveAndTestGithub={actions.saveAndTestGithubSettings}
                        onTestGithub={actions.testGithubSettings}
                        githubStatus={state.githubStatus}
                        onSaveAndTestForgejo={
                          actions.saveAndTestForgejoSettings
                        }
                        onTestForgejo={actions.testForgejoSettings}
                        forgejoStatus={state.forgejoStatus}
                      />
                    </Suspense>
                  ) : route.name === "usage" ? (
                    <Suspense
                      fallback={<LazySurfaceFallback label="Opening Usage…" />}
                    >
                      <UsagePage
                        back={screenBack}
                        openAiResetAutoRedeemHours={
                          state.settings.accountRouting
                            .openAiResetAutoRedeemHours
                        }
                      />
                    </Suspense>
                  ) : route.name === "files" ? (
                    <Suspense
                      fallback={<LazySurfaceFallback label="Opening file…" />}
                    >
                      <FileViewerPage path={route.path} anchor={route.anchor} />
                    </Suspense>
                  ) : route.name === "artifacts" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening artifact…" />
                      }
                    >
                      <SessionArtifactViewer
                        sessionId={route.sessionId}
                        path={route.path}
                        anchor={route.anchor}
                      />
                    </Suspense>
                  ) : route.name === "backgroundTasks" ? (
                    <Suspense
                      fallback={
                        <LazySurfaceFallback label="Opening background work…" />
                      }
                    >
                      <BackgroundTasksPage
                        back={screenBack}
                        items={state.backgroundWorkItems}
                        truncated={state.backgroundWorkTruncated}
                        sessions={state.sessions}
                        anchoredId={route.taskId}
                        stopPending={backgroundStopPending}
                        onStop={actions.stopBackgroundWork}
                        onStopAllForOwner={actions.stopAllBackgroundWork}
                        onOpenSession={openSession}
                      />
                    </Suspense>
                  ) : (
                    <>
                      {setupScreen ? (
                        <Suspense fallback={null}>
                          <GuidedSetupHeader onFinish={finishOnboarding} />
                        </Suspense>
                      ) : null}
                      {chatHeaderHidden ? null : (
                        <PageHeader
                          back={screenBack}
                          {...sessionHeaderIcon("session", {
                            harness: displayHarness,
                            agentType: displayAgentType,
                          })}
                          // The session header is always one compact identity row. Counts have a
                          // richer home in the right panel's Tasks and Tools sections; the glyph
                          // carries the session-id copy action on every viewport.
                          density="compact"
                          icon={
                            sessionIdCopied ? (
                              <Check size={16} strokeWidth={2.5} />
                            ) : (
                              chatHeaderGlyph
                            )
                          }
                          onIconClick={copySessionId}
                          iconLabel={
                            sessionIdCopied ? "Copied!" : "Copy session ID"
                          }
                          title={sessionTitleHeading}
                          menu={{
                            label: "Chat options",
                            groups: displayHasMessages
                              ? chatViewMenuGroups({
                                  ...transcriptView,
                                  onChange: updateTranscriptView,
                                })
                              : [],
                          }}
                          // Exactly two actions, on every layout: Comment on the
                          // transcript selection, and ⋯ for the rest. The worktree
                          // is reached through the title block itself.
                          actions={
                            <div className="flex items-center gap-1">
                              <IconButton
                                label="Add comment"
                                title={
                                  chatCommentSelection
                                    ? "Add comment"
                                    : "Select text to comment"
                                }
                                // Keep the transcript selection the comment anchors to.
                                onPointerDown={(event) =>
                                  event.preventDefault()
                                }
                                onClick={commentOnSelection}
                                data-comment-actuation
                                disabled={!chatCommentSelection}
                              >
                                <MessageSquareQuote />
                              </IconButton>
                              <PublishRouteSecondaryActions
                                actions={sessionInspectorActions(
                                  sessionActionInputs,
                                )}
                              />
                            </div>
                          }
                        />
                      )}

                      {/* A cached boot paint is the one case where the stage shows a
                transcript nobody has revalidated yet; a streaming row narrates
                that itself, and two narrations for one source is exactly what
                the model forbids. */}
                      {usePreview && !previewHasStreamingMessage && (
                        <SessionRefreshMark />
                      )}

                      {chatSurface}
                    </>
                  )}
                </AppShell>
              </PullRequestActionsProvider>
              {worktreeOverlay.createForProjectId ||
              worktreeOverlay.mergeWorktreeId ||
              worktreeOverlay.removeWorktreeId ? (
                <Suspense
                  fallback={
                    <LazySurfaceFallback label="Opening worktree tools…" />
                  }
                >
                  <WorktreeOverlays
                    overlay={worktreeOverlay}
                    onChange={setWorktreeOverlay}
                    state={state}
                    projects={projects}
                    actions={actions}
                    onOpenSession={(id) => navigate(sessionPath(id))}
                  />
                </Suspense>
              ) : null}
              {worktreeSubmission
                ? (() => {
                    const worktree = (state.worktrees ?? []).find(
                      (candidate) =>
                        candidate.id === worktreeSubmission.worktreeId,
                    );
                    if (!worktree) return null;
                    return (
                      <WorktreeReviewSubmitSheet
                        worktree={worktree}
                        commentIds={worktreeSubmission.commentIds}
                        sessions={state.sessions}
                        archived={archivedTargets}
                        onRequestArchived={actions.loadArchivedSessions}
                        onClose={() => setWorktreeSubmission(null)}
                        onSubmit={(commentIds, target) => {
                          submitWorktreeReview(worktree.id, commentIds, target);
                          setWorktreeSubmission(null);
                        }}
                      />
                    );
                  })()
                : null}
              {workflowStartTaskId
                ? (() => {
                    const task = backlogTasks.find(
                      (candidate) => candidate.id === workflowStartTaskId,
                    );
                    if (!task) return null;
                    return (
                      <WorkflowRunStartSheet
                        task={task}
                        tasks={backlogTasks}
                        models={settingsAccountModels}
                        worktrees={state.worktrees ?? []}
                        usageIndicators={state.usageIndicators}
                        storedRuntimes={prefs.workflowRoleRuntimes}
                        storedLimits={prefs.workflowRunLimits}
                        startStates={state.workflowRunStarts}
                        onStart={actions.startWorkflowRun}
                        onRemember={({ runtimes, limits }) =>
                          update({
                            workflowRoleRuntimes: runtimes,
                            workflowRunLimits: limits,
                          })
                        }
                        onContinueInBackground={(requestId) =>
                          setBackgroundWorkflowStarts((current) =>
                            current.includes(requestId)
                              ? current
                              : [...current, requestId],
                          )
                        }
                        onClearStart={actions.clearWorkflowRunStart}
                        onClose={() => setWorkflowStartTaskId(null)}
                      />
                    );
                  })()
                : null}
              {/* The app status slot's narrow-layout placement; the wide one lives in
          `Topbar`. Mounted unconditionally and gating itself: it owns the grace
          period before a dropped socket is worth saying out loud, so the
          decision has to survive the state changing. Its hooks are its own —
          the `App` hook rule in `CLAUDE.md` is not in play. */}
              <AppStatus
                connected={state.connected}
                reloading={state.reloading}
                hydrationSource={state.hydrationSource}
                accountLoginAlerts={state.accountLoginAlerts}
                gatewayStatus={state.gatewayStatus}
                onNavigate={navigate}
                placement="floating"
              />
              <SessionQuickSelect
                sessions={state.sessions}
                archivedSessionsLoaded={state.archivedSessionsLoaded}
                archivedReadPending={archivedTargets.pending}
                archivedReadError={archivedTargets.error}
                onLoadArchivedSessions={actions.loadArchivedSessions}
                projects={state.projectList?.projects}
                worktrees={state.worktrees}
                onSelect={openSession}
                chatHost={chatHost}
              />
              <ToastViewport />
            </PaObjectLinkSourceProvider>
          </KnowledgeOpenTargetsProvider>
        </DocumentCommentHostProvider>
      </RoutePrimaryActionProvider>
    </UserTimeZoneContext.Provider>
  );
}
