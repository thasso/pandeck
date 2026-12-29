import {
  dismissBackgroundHandling,
  requestBackgroundRecovery,
} from "./backgroundCompletionNotices.ts";
import type { WebSocket } from "ws";
import {
  SESSION_READ_DWELL_MS,
  WORKTREE_MISSING_BLOCKED_REASON,
  backgroundWorkBlockedReason,
  slashCommandApplies,
  isSafeEntryName,
  parseSlashLine,
  isOrdinarilyCreatableAgentType,
  isClaudeSdkModel,
  isHarness,
  HARNESSES,
  type SavedHarness,
  SESSION_MODES,
  unavailableHarnessReason,
  type AgentType,
  type AgentQuestionResponse,
  type BroadcastTopic,
  type AppSettings,
  type BraveSettingsPatch,
  type ClientMessage,
  type ConfluenceSettingsPatch,
  type Context7SettingsPatch,
  type ForgejoSettingsPatch,
  type GithubSettingsPatch,
  type GoogleSettingsPatch,
  type JiraSettingsPatch,
  type SlackSettingsPatch,
  type TempoSettingsPatch,
  type PromptQueueCommand,
  type CodeDeliveryWorkflowConfig,
  type CommentTarget,
  commentTargetKey,
  MAX_OPEN_COMMENT_TARGETS,
  type Harness,
  type MessageTarget,
  type SettableSpawnOwnership,
  messageTargetForComment,
  type WorktreeMergeStrategy,
  type WorktreeProvisionDisplay,
  type ProjectListRequest,
  type ProjectRecord,
  type ServerMessage,
  type SelectorBundle,
  type SessionMode,
  type SessionState,
  type ThinkingLevel,
  type TimelineCacheDescriptor,
  type TaskListRequest,
  type TaskSummary,
  type TaskProjectAssignmentUpdate,
  type InboxPositionEntry,
  type TaskReorderPlacement,
  type TaskSaveRequest,
  type TaskSessionRef,
  type TaskStatus,
  type TimelineAnchor,
  type TimelineAnchorTarget,
  type WorkflowRunLimits,
  type PromptAttachment,
  type SettingsWrite,
} from "@assistant/shared";
import { TIMELINE_RANGE_MAX_LIMIT } from "@assistant/shared/runtime";
import type {
  ScheduleSummary,
  ScheduleUserPatch,
} from "@assistant/shared/schedules";
import {
  drainRecipient,
  peerPromptAnchorFor,
  sendQueuedPeerPromptNow,
  withdrawPeerRequestByUser,
  withdrawQueuedPeerPrompt,
} from "./peerPrompt.ts";
import {
  cancelHeldForArchivedSessions,
  cancelHeldForDeletedSession,
} from "./heldDirectPeers.ts";
import {
  availableAgents,
  isAgentAvailable,
  isAgentSessionAvailable,
} from "./agents.ts";
import { testBraveSettings } from "./braveSettings.ts";
import { testContext7Settings } from "./context7Settings.ts";
import { testForgejoSettings } from "./forgejoSettings.ts";
import { testGithubSettings } from "./githubSettings.ts";
import { testGoogleSettings } from "./googleSettings.ts";
import { getAppSections, getSettings } from "./settings.ts";
import { encodeServerFrame } from "./serverFrames.ts";
import {
  saveSettings,
  settingsPatchForWrites,
  type SettingsChange,
} from "./settingsService.ts";
import {
  saveFailureText,
  SettingsActionError,
  sharedSettingsProjection,
} from "./gatewaySettingsResolution.ts";
import {
  clearSettingOverrides,
  replaceGatewaySettings,
  setSettingOverrides,
} from "./gatewaySettingsSync.ts";
import { describeSttAvailability } from "./speech/sttConfig.ts";
import { describeConversationAvailability } from "./speech/streamingSttConfig.ts";
import { describeTtsAvailability } from "./speech/ttsConfig.ts";
import { testSlackSettings } from "./slackSettings.ts";
import {
  settingsCheckClientMode,
  settingsStatusReply,
} from "./settingsStatusReply.ts";
import { remoteIntegrationPort } from "./remoteIntegrations.ts";
import { githubGatewayCoverage } from "./remoteGithub.ts";
import { testTempoSettings } from "./tempoSettings.ts";
import { testConfluenceSettings } from "./confluenceSettings.ts";
import { testJiraSettings } from "./jiraSettings.ts";
import { hub } from "./hub.ts";
import { sessionListHiddenProbe } from "./permanentAssistantVisibility.ts";
import { sendAccountLoginAlertsTo } from "./accountHealth.ts";
import { sendGatewayStatusTo } from "./gatewayStatus.ts";
import { sendCoderActivityTo } from "./coder/coderActivityReporter.ts";
import { sendScheduleWakeTo } from "./schedules/scheduleWakeStatus.ts";
import { onboardingState, SetupFinishedError } from "./onboarding.ts";
import {
  isLiveSession,
  type HarnessDriver,
  type LiveSession,
  type Viewer,
} from "./harness.ts";
import { randomUUID } from "node:crypto";
import { createSession } from "./harnesses/create.ts";
import {
  existingSessionRefusal,
  sessionViewRefusal,
} from "./harnesses/availability.ts";
import {
  assertSessionDrive,
  sessionDriveRefusal,
} from "./harnesses/sessionDrive.ts";
import { prepareFork } from "./harnesses/fork.ts";
import { setSessionCompactionWindow } from "./sessionCompactionWindow.ts";
import { handoffEngine } from "./harnesses/handoffSession.ts";
import { harnessRegistry } from "./harnesses/registry.ts";
import { buildSessionState } from "./sessionState.ts";
import { activeEngine, activeNativeRef } from "./harnesses/activeEngine.ts";
import { sessionRefFile } from "./harnesses/storage.ts";
import {
  pickerModels,
  piModelForAccount,
  refreshAllModels,
} from "./harnesses/models.ts";
import {
  firstSendEngine,
  type FirstSendRefusal,
  type FirstSendRequest,
} from "./harnesses/firstSend.ts";
import { developerWorktreeRefusal, runFirstSend } from "./firstSendFlow.ts";
import { sessionRuntime } from "./session/runtimeInstance.ts";
import {
  attachRuntimeView as attachRuntimeViewToTransport,
  type RuntimeBackedView,
} from "./session/attach.ts";
import { historyOnlyEntry } from "./session/transport/gateway.ts";
import {
  ensureRuntimeSessionWithRuntime as ensureRuntimeSession,
  promptRuntimeSession,
} from "./session/runtimePrompt.ts";
import { deliverAgentHandoff } from "./agentHandoffs.ts";
import { deliverPostReloadContinuation } from "./postReloadContinuation.ts";
import {
  captureHumanResume,
  deleteAutomaticTurnHold,
  holdAutomaticTurns,
  resumeAutomaticTurns,
} from "./automaticTurnHold.ts";
import { forgetPlanHintState } from "./session/planHint.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { liveUserSession } from "./delegationFailureNotice.ts";
import { backgroundDeliveryOutboxStore } from "./db/backgroundDeliveryOutboxStore.ts";
import { delegationFailureNoticeStore } from "./db/delegationFailureNoticeStore.ts";
import { getRun as getWorkflowRun } from "./db/workflowStore.ts";
import {
  BackgroundWorkValidationError,
  backgroundWorkStore,
} from "./db/backgroundWorkStore.ts";
import { isStateTopicInvariant } from "./stateTopicKernel.ts";
import {
  publishSessionRowsNow,
  publishWatchRowsNow,
  stateTopicFor,
} from "./stateTopics.ts";
import { accountMoveChoices } from "./sessionAccountMove.ts";
import {
  clearSessionPendingRuntime,
  PendingRuntimeHeldError,
  pendingSwitchHandoffTokens,
  setSessionPendingRuntime,
} from "./sessionPendingRuntime.ts";
import {
  backgroundWorkHumanStopDeps,
  stopAllBackgroundWorkForHuman,
  stopBackgroundWorkForHuman,
} from "./backgroundWorkHumanStop.ts";
import { backgroundCompletionTurns } from "./backgroundWork/completionDelivery.ts";
import {
  requireSessionEnterprise,
  resolveSessionAccount,
} from "./sessionAccount.ts";
import { revalidateUsage, usageIndicators } from "./usageCache.ts";
import {
  subscribeHostMetrics,
  unsubscribeHostMetrics,
} from "./hostMetrics/index.ts";
import {
  broadcastWorkflowRuns,
  workflowRunCardFor,
  workflowRunListMessage,
} from "./workflowRuns.ts";
import { settleWorkflowRun } from "./workflow/runSettlement.ts";
import { parseInboxPlacement } from "./inboxPositions.ts";
import { setInboxPositions } from "./db/inboxPositionStore.ts";
import {
  cleanUpWorkflowRunCheckout,
  mergeWorkflowRunPullRequest,
} from "./workflow/deliveryActions.ts";
import { startCodeDeliveryRun } from "./workflow/runStart.ts";
import {
  answerCeilingDecision,
  answerCommitCheckDecision,
  cancelRun,
  pauseRun,
  rebaseAndReviewRun,
  resumeRun,
  retryRun,
} from "./workflow/engine.ts";
import { deleteCancelledWorkflowRun } from "./workflow/runCleanup.ts";
import {
  applySessionContext,
  resolveSessionContext,
  type SessionContextRequest,
} from "./sessionContext.ts";
import { publishSkillLibrary } from "./skills/skillLibrary.ts";
import { publishAgentLibrary } from "./agents/agentLibraryList.ts";
import { projectStore } from "./db/projectStore.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { WatchCapacityError, watchStore } from "./db/watchStore.ts";
import {
  changeWatch,
  WatchCommandError,
  watchDetailForUser,
} from "./watches/watchCommands.ts";
import {
  deleteScheduleAsUser,
  scheduleHistoryForUser,
  setScheduleEnabledAsUser,
  setSchedulesPausedAsUser,
  updateScheduleAsUser,
} from "./schedules/scheduleUserCommands.ts";
// Registers the scheduleChange executor at startup, so a card raised before a
// restart can still be decided; `schedule_manage` loads it late (hub cycle).
import "./schedules/scheduleChangeExecutor.ts";
import "./watches/watchChangeApproval.ts";
import { findSlashCommand, slashCommands } from "./slashCommands.ts";
import { retitleSession } from "./sessionRetitle.ts";
import { cancelSessionRetitle } from "./sessionRetitlePending.ts";
import { SteerWithdrawnError } from "./session/runtime/index.ts";

/** A held message whose provider never confirmed it was dropped unread. */
const STEER_MAY_HAVE_BEEN_READ =
  "Send it again only if the response did not pick it up.";
import {
  clearPromptQueue,
  deleteSessionPromptQueue,
  moveQueuedPrompt,
  pausePromptQueueForStop,
  queuePrompt,
  removeQueuedPrompt,
  holdInput,
  removeHeldInput,
  resumePromptQueue,
  resumePromptQueueForHumanPrompt,
  sendQueuedPromptNow,
  updateQueuedPrompt,
} from "./promptQueue.ts";
import { setSessionPeerTurnCap } from "./peerSpawnRuntimes.ts";
import { settleSessionWithPeers } from "./sessionActivity.ts";
import {
  setSpawnOwnership,
  type SpawnOwnershipResult,
} from "./spawnOwnership.ts";
import {
  CONTEXT_ONLY_SLASH_COMMANDS,
  hostSlashCommandRunner,
  recordWorktreeProvisionForHost,
} from "./hostSlashCommands.ts";
import {
  archiveTask,
  createTask,
  deleteTask,
  listTasks,
  markTaskProcessed,
  readTask,
  taskListMessage,
  taskRevision,
  reorderTasks,
  unarchiveTask,
  unlinkSessionEverywhere,
  updateTask,
} from "./tasks.ts";
import {
  coerceMemoryListFilter,
  coerceMemoryMutateOperation,
  getMemoryLineage,
  listMemory,
  mutateMemory,
  recentMemoryLoads,
} from "./memory/memoryApi.ts";
import { processorConfigStatus } from "./memory/memoryProcessor.ts";
import {
  clearPendingQuestion,
  submitAgentQuestionResponse,
} from "./tools/core/questionTool.ts";
import {
  cancelPostReloadContinuation,
  deleteToolGroupSessionData,
} from "./mcp/toolGroups/registry.ts";
import { deleteSessionStatusCard } from "./sessionStatus/statusAgent.ts";
import {
  archiveProject,
  deleteProject,
  getProject,
  reorderProjects,
  updateProject,
  projectListMessage,
  projectRevision,
} from "./projectRegistry.ts";
import { readInitiativeMap } from "./initiativeLayout.ts";
import {
  cloneAndRegisterProjectRepo,
  deleteProjectRepoFolder,
  isManagedRepoDir,
} from "./projectProvision.ts";
import {
  broadcastWorktreeList,
  createWorktree,
  listWorktreeRecords,
} from "./worktrees/worktrees.ts";
import {
  canonicalWorktreeId,
  invalidateMainRepo,
} from "./worktrees/worktreeResolve.ts";
import {
  generateWorktreeSuffix,
  sanitizeWorktreeSuffix,
  taskWorktreeName,
} from "./worktrees/worktreeNaming.ts";
import { worktreeIdForSession } from "./db/worktreeStore.ts";
import { WorktreeBeingRemovedError } from "./db/worktreeAdmission.ts";
import {
  acknowledgeMissingSessionWorktree,
  checkSessionCheckoutRefused,
  resolveUsableWorktree,
  sessionWorktreeMissing,
} from "./worktrees/sessionCwd.ts";
import { readableWorktreeStatus } from "./worktrees/worktreeStatus.ts";
import {
  addWorktreeViewer,
  removeWorktreeViewer,
} from "./worktrees/worktreeWatcher.ts";
import { markCommentsAttached } from "./worktrees/worktreeComments.ts";
import { buildReviewHandoffPrompt } from "./worktrees/reviewHandoff.ts";
import { mergeWorktree } from "./worktrees/worktreeMerge.ts";
import {
  approvalForId,
  approvalGrantsPayload,
  approvalsForSession,
  rejectApprovals,
  resolveApproval,
  revokeApprovalGrant,
  grantApprovalForSession,
  setApprovalGrantScope,
} from "./pendingApprovals.ts";
import { approvalAnchorFor } from "./approvalAnchor.ts";
import { cardsForSession, pullRequestCardById } from "./pullRequestCards.ts";
import {
  finalizePullRequestCard,
  pullRequestOutcomePrompt,
} from "./prWorkflow.ts";
import {
  PULL_REQUEST_REBASE_OUTCOME,
  recordRebaseHandoff,
  runPullRequestCardAction,
} from "./pullRequestActions.ts";
import { continueOnModel } from "./sessionContinueOffer.ts";
import { errorText } from "./errors.ts";
import { serverBuildInfo } from "./buildInfo.ts";
import { resolvePaObjectLinks } from "./objectLinkResolver.ts";
import {
  enqueuePermanentAssistant,
  isPermanentAssistantSession,
  permanentAssistantSessionId,
  permanentAssistantViewableId,
  subscribePermanentAssistant,
} from "./permanentAssistant.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { commentStoreFor } from "./comments/commentStores.ts";
import {
  commentOwnership,
  commentsSnapshot,
  rememberCommentOwnership,
} from "./comments/commentEvents.ts";

/**
 * The mutation a connection is currently answering, carried in async context.
 *
 * Correlated commands interleave (the socket does not await `handle`), so this
 * cannot be connection state: each `handle` runs its dispatch inside its own
 * scope, and `send` reads whichever scope its call stack belongs to. `failed`
 * makes the outcome exactly one message — an error carrying the id, or a
 * settle.
 */
interface MutationScope {
  connection: Connection;
  /** Absent for an uncorrelated command: nothing to stamp, but still an outcome. */
  requestId?: string;
  failed: boolean;
}

const mutationScope = new AsyncLocalStorage<MutationScope>();

/** Bounds one untrusted digest catch-up read without forcing per-row requests. */
const MAX_STATE_ITEM_IDS = 2_000;

/** Conservative id allow-list for session ids before any side effect. */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id);
}

/**
 * Whether a value can be awaited, by SHAPE. A `void | Promise<void>` seam is a
 * declaration about the contract, not about the object that arrives, so an
 * `instanceof Promise` test would miss a thenable minted in another realm or
 * returned by a wrapped SDK client — and a missed rejection here is an
 * unhandled one. See {@link Connection.applySessionConfig}.
 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

/**
 * Which Task(s) a browser command means the user has PROCESSED.
 *
 * This is the ONE place the "any user decision triages" invariant lives, and it
 * is deliberately a total switch over every Task-related client message rather
 * than a call sprinkled through each handler: threading an actor by hand kept
 * producing holes (assigning a project, archiving, commenting), each of which is
 * plainly a user decision and each of which silently left the Task waiting in
 * the Inbox.
 *
 * `connection.ts` applies it centrally after a command SUCCEEDS, so a new Task
 * command is covered by adding its case here — and `taskTriageCoverage.test.ts`
 * fails if one is added without a decision either way.
 *
 * The `[]` cases are the deliberate exclusions:
 *  - reads (`listTasks`, `getTask`) — an inbox that empties
 *    itself when you glance at a row cannot track what you owe an answer to;
 *  - `deleteTask` — the Task is gone, there is nothing to triage;
 *  - `reorderTasks` — a drop renumbers every sibling, so `tasks.ts`
 *    `reorderTasks(..., byUser)` triages only the Tasks whose PARENT moved.
 */
export function tasksProcessedByUserCommand(msg: ClientMessage): string[] {
  switch (msg.type) {
    case "saveTask":
      // An explicit state choice outranks the implicit "any edit processes it"
      // rule: `triaged: false` IS the put-it-back operation, so processing the
      // Task afterwards would undo the only thing the save asked for.
      if (msg.request.triaged === false) return [];
      // A create is typed straight into the Backlog and triaged at birth; an
      // update is the user acting on an existing Task.
      return msg.request.id ? [msg.request.id] : [];
    case "assignTaskProjects":
      return msg.updates.map((update) => update.id);
    case "archiveTask":
      return [msg.id];
    case "listTasks":
    case "getTask":
    case "deleteTask":
    case "reorderTasks":
      return [];
    default:
      return [];
  }
}

function markProcessedTasksFor(msg: ClientMessage): void {
  for (const id of tasksProcessedByUserCommand(msg)) {
    try {
      markTaskProcessed(id);
    } catch (err) {
      // Triage is bookkeeping ABOUT a command that already succeeded; it must
      // never turn a completed user action into a reported failure.
      console.warn(`[tasks] Task ${id} was not triaged:`, errorText(err));
    }
  }
}

export function isRunStartingMessage(msg: ClientMessage): boolean {
  switch (msg.type) {
    case "prompt":
    case "harnessSend":
    case "newSession":
    case "createDraftSession":
    case "runSlashCommand":
    case "acceptCommitDryRun":
    // Resolving an approval executes server-side and then resumes the idle
    // session with a hidden outcome prompt — a fresh run, like a question answer.
    case "resolveApproval":
    case "rejectApprovals":
    // Answering a `choosing-task` pull-request card drafts and creates the PR,
    // then resumes the idle session the same way.
    case "resolvePullRequestCardTask":
    // A card action can resume the session too (a conflicted update-with-main
    // hands the rebase to the agent), and the rest — merging, removing a
    // worktree — is precisely the work a drain must not start either.
    case "pullRequestCardAction":
    // The run-level aliases for two of those same card actions.
    case "mergeWorkflowRun":
    case "cleanUpWorkflowRun":
    // Answering a pending question resumes the session with a fresh (hidden) run.
    // During a reload/shutdown drain that would push runningCount back above zero
    // and reset the settle timer, so the deploy hangs until the force timeout.
    // Reject it like any other run-starting message; the pending question persists
    // across the restart, so the card reappears and the user re-answers on reconnect.
    case "respondToQuestion":
      return true;
    default:
      return false;
  }
}

/**
 * One WebSocket connection: a thin *view* onto a `LiveSession` (`harness.ts`)
 * owned by the {@link hub}. Switching, closing or reconnecting only
 * attaches/detaches — the underlying agent run lives on in the hub, so no
 * in-flight work is lost.
 */
interface SessionRef {
  harness: SavedHarness;
  kind: AgentType;
  file?: string;
  scope?: "user";
}

interface InitialSessionRoute {
  /** OUR session id from a deep link `/sessions/<id>`. */
  sessionId: string;
  timelineCache?: TimelineCacheDescriptor;
}

/**
 * The context a send asks for, in the shared request shape.
 *
 * `worktree` is passed only by the FIRST-SEND paths: a session born in a
 * checkout adopts that checkout's Project, while a later send into a running
 * session attaches only what the composer staged.
 */
function sessionContextRequest(
  msg: {
    attachTaskId?: string;
    projectId?: string;
    fileContext?: string;
  },
  worktree?: { projectId?: string } | null,
): SessionContextRequest {
  return {
    ...(msg.attachTaskId ? { taskId: msg.attachTaskId } : {}),
    ...(msg.projectId ? { projectId: msg.projectId } : {}),
    ...(msg.fileContext ? { fileContext: msg.fileContext } : {}),
    ...(worktree?.projectId ? { worktreeProjectId: worktree.projectId } : {}),
  };
}

export class Connection implements Viewer {
  /** The session this connection is currently displaying (pi or Claude SDK). */
  private viewing: HarnessDriver | undefined;
  /** The client's last `clientPresence`; unknown until it reports. */
  private presence: { visible: boolean; focused: boolean } | undefined;
  /**
   * The connection renders viewed sessions through the normalized runtime +
   * transport. Holds the prompt/abort/model handle for the active view.
   */
  private runtimeView: RuntimeBackedView | undefined;
  /**
   * The newest intent about what this connection views, as a ticket. Socket
   * messages are handled concurrently, and a view request acquires its session
   * asynchronously: in a rapid A→B→A a slow B acquisition can finish LAST, and
   * without this it would attach B, send B's snapshot and route every later
   * command to B while the address bar names A. A request claims a ticket
   * before it awaits and attaches only if no newer intent — another request,
   * or a session created/forked and viewed meanwhile — has claimed one since.
   */
  private viewRequestSeq = 0;
  /**
   * The session the newest claim is for, when its claimant knows it: a load,
   * the deep link, a send into an existing session, and every attach. A
   * creation or fork has no id yet and claims for no session. A leave
   * (`clearSessionView`) supersedes the newest claim only when it is for the
   * session being left.
   */
  private viewRequestTarget: string | undefined;
  /**
   * On the runtime path the connection is NOT a direct engine viewer, so the
   * engine's non-chat `broadcastState`/`contextInfo`/`notice` envelopes would not
   * reach the client through adapter-native events. This filtered viewer forwards
   * exactly those — so live `SessionState` changes the runtime doesn't drive
   * (pendingQuestions cleared, tasks/toolGroups, the live token meter, notices)
   * still update the UI. Detached on session switch / close.
   */
  private engineStateViewer:
    { live: HarnessDriver; viewer: Viewer } | undefined;
  private disposed = false;
  /** Bounded per-object comment subscriptions. */
  private readonly openComments = new Map<string, CommentTarget>();
  /** Latest list generation per target; unwatch cancels an in-flight read. */
  private readonly commentListGenerations = new Map<string, string>();
  /**
   * Domain lists this connection is currently showing. Empty until the client
   * subscribes, so a browser sitting in a conversation receives no list traffic
   * at all (see `BroadcastTopic`).
   */
  private readonly topics = new Set<BroadcastTopic>();
  /** Worktrees this connection is live-watching (refcounted in the watcher). */
  private readonly watchedWorktrees = new Set<string>();
  /**
   * The pending read mark for the session this connection is viewing (see
   * {@link armReadDwell}). At most one: viewing another session replaces it, and
   * the session it was armed for stays unread.
   */
  private readDwell:
    { sessionId: string; timer: ReturnType<typeof setTimeout> } | undefined;
  private permanentAssistantOff: (() => void) | undefined;
  /**
   * Server-minted identity for THIS connection instance — never client-supplied,
   * unlike the WebSocket message `requestId`. Combined with `requestId` and a hash
   * of the validated operation to form a trusted memory-mutation idempotency key
   * (see `onMemoryMutate`): a bare client `requestId` alone is tab-local and
   * caller-chosen, so it could collide across connections or be crafted to replay
   * an unrelated operation's cached ledger result.
   */
  private readonly connectionId = randomUUID();

  constructor(
    private readonly ws: WebSocket,
    private readonly initialRoute?: InitialSessionRoute,
    private readonly publicBaseUrl?: string,
    private readonly webBuildId?: string,
    private readonly noteDeliberateInteraction?: () => void,
  ) {}

  private settings(): AppSettings {
    return getSettings(this.publicBaseUrl);
  }

  viewingSessionId(): string | undefined {
    return this.viewing?.id;
  }

  attendedSessionId(): string | undefined {
    return this.presence?.visible && this.presence.focused
      ? this.viewing?.id
      : undefined;
  }

  wantsTopic(topic: BroadcastTopic): boolean {
    return this.topics.has(topic);
  }

  wantsComments(target: CommentTarget): boolean {
    return this.openComments.has(commentTargetKey(target));
  }

  wantsWorktree(worktreeId: string): boolean {
    return this.watchedWorktrees.has(canonicalWorktreeId(worktreeId));
  }

  async init(): Promise<void> {
    hub.register(this);
    // This must be the FIRST production frame. A tab can remain open across a
    // deploy; detecting the new browser build before snapshots/events prevents
    // its old reducer from consuming a newer wire shape before it reloads.
    if (this.webBuildId)
      this.send({ type: "webBuild", webBuildId: this.webBuildId });
    this.permanentAssistantOff = subscribePermanentAssistant((delivery) => {
      if (delivery.item.source !== "web") return;
      const requestId = delivery.item.sourceMetadata.clientRequestId;
      const sessionId = delivery.item.sourceMetadata.sessionId;
      if (
        typeof requestId !== "string" ||
        typeof sessionId !== "string" ||
        sessionId !== this.viewing?.id
      )
        return;
      this.send({
        type: "permanentAssistantQueue",
        sessionId,
        clientRequestId: requestId,
        state: delivery.state,
        ...(delivery.error ? { error: delivery.error } : {}),
      });
    });
    // The deep link is this connection's FIRST view intent, and it acquires
    // asynchronously like any other: a client that paints its sidebar from the
    // shell cache can send `loadSession` before `ready`, and that newer intent
    // must win over a slow deep-link reopen (or the route would stick on the
    // row the reader left). Same ticket discipline as `onLoadSession`.
    const ticket = this.claimViewRequest(this.initialRoute?.sessionId);
    const initial = this.initialView();
    if (initial.view && this.viewRequestIsCurrent(ticket)) {
      this.view(initial.view, this.initialRoute?.timelineCache);
      this.armReadDwell(initial.view);
    }
    // `state` and `contextInfo` must describe the same session as the snapshot
    // the client already holds — captured together, synchronously, at send
    // time. The session list arrives by the `sessions` topic subscribe.
    const viewing = this.viewing;
    this.send({
      type: "ready",
      ...(this.webBuildId ? { webBuildId: this.webBuildId } : {}),
      state: viewing ? this.stateFor(viewing) : null,
      models: pickerModels(),
      agents: availableAgents(),
      settings: readySettings(this.settings()),
      serverBuild: serverBuildInfo(),
      speechToText: {
        ...describeSttAvailability(this.settings().speechToText),
        tts: describeTtsAvailability(),
        conversation: describeConversationAvailability(
          this.settings().speechConversation,
        ),
      },
      slashCommands,
      contextInfo: viewing?.contextInfo() ?? null,
      onboarding: onboardingState(),
    });
    if (initial.unavailable) this.send(initial.unavailable);
    hub.sendReloadStateTo(this);
    sendAccountLoginAlertsTo(this);
    sendGatewayStatusTo(this);
    sendCoderActivityTo(this);
    sendScheduleWakeTo(this);
    await hub.sendPermanentAssistantUnreadTo(this);
    await this.deliverInitialPendingAgentRelays();
    await this.maybeStartPostReloadContinuation();
  }

  private initialView(): {
    view?: HarnessDriver;
    /** The error for a deep-linked session that exists but cannot be shown. */
    unavailable?: Extract<ServerMessage, { type: "error" }>;
  } {
    const route = this.initialRoute;
    if (route?.sessionId) {
      // Deep link `/sessions/<id>`: resolve by OUR id against the metadata
      // store. Honor each Claude harness's settings gate, then SHOW it —
      // reading a session opens no harness (`viewSession.ts`), so a reload onto
      // a long conversation paints as fast as a short one. A brand-new
      // optimistic id with no record resolves to nothing and falls through.
      const ref = this.resolveSessionRef(route.sessionId);
      // Gate the deep-linked session by harness (claude-sdk → setting; pi →
      // persona availability). `guardSessionRef` also emits an error message, but
      // on the initial load we stay silent and simply fall through, so inline the
      // predicate instead.
      const gated = ref !== undefined && this.viewRefusal(ref) !== undefined;
      if (!gated) {
        const view = hub.viewById(route.sessionId);
        // Deep-linked too: the read mark waits for the dwell (armed in `init`
        // once the view is attached), so the listed row is still unread here.
        if (view) return { view };
        // Nothing to show. The connection still becomes ready; a record that
        // exists but cannot be read is reported after `ready`, below.
        const unreadable = this.unopenableSession(route.sessionId, ref);
        if (unreadable) return { unavailable: unreadable };
      }
    }

    // New-session routes are client-staged: do not create an empty server
    // session, attach a runtime, or send an empty chat snapshot until the first
    // prompt arrives via harnessSend.
    return {};
  }

  private async deliverInitialPendingAgentRelays(): Promise<void> {
    const viewing = this.viewing;
    if (viewing) await this.deliverPendingAgentRelays(viewing.sessionId);
  }

  /* -------------------------------- commands ------------------------------- */

  /**
   * Answer a `requestId`-carrying mutation exactly once, so an optimistic
   * client knows which of its pending changes this outcome belongs to.
   *
   * Handlers stay untouched: every `error` they send while one is in flight is
   * stamped with its id (see {@link send}), and a command that produced no
   * error settles when its handler resolves. Correlating on the authoritative
   * broadcast instead would consume the wrong pending change the moment an
   * agent or another tab touched the same domain.
   *
   * The scope is carried in async CONTEXT, not in a field on this connection:
   * the socket does not await `handle`, so two correlated commands overlap
   * freely (both of them await the coalesced session broadcast, for one real
   * example). A saved-and-restored field would let the first to finish clear the
   * second's id and leave its errors unstamped or stamped with the wrong
   * request. The scope also records the connection it belongs to, since a
   * mutation can synchronously drive sends to OTHER connections through the hub.
   */
  async handle(msg: ClientMessage): Promise<void> {
    const requestId =
      "requestId" in msg && typeof msg.requestId === "string"
        ? msg.requestId
        : undefined;
    // EVERY command runs in a scope, not just a correlated one. The scope has
    // two jobs and only the first needs an id: stamping a failure so the client
    // can recover that exact change, and recording THAT it failed. Triage reads
    // the second — and most Task commands carry no `requestId` at all, so
    // dispatching those outside a scope meant a refused command (the reload
    // gate, or any handler that reports by sending an `error`) still processed
    // the Task out of the Inbox.
    const scope: MutationScope = {
      connection: this,
      ...(requestId !== undefined ? { requestId } : {}),
      failed: false,
    };
    await mutationScope.run(scope, () => this.dispatch(msg));
    // A command that FAILED processed nothing, so it must not triage: a refused
    // save is not a decision about the Task.
    if (scope.failed) return;
    markProcessedTasksFor(msg);
    if (requestId !== undefined)
      this.send({ type: "mutationSettled", requestId });
  }

  private async dispatch(msg: ClientMessage): Promise<void> {
    const runStarting = isRunStartingMessage(msg);
    // During drain an existing socket can still report deliberate input. It
    // must protect the build even if the command itself cannot start a turn.
    if (runStarting || msg.type === "userInteraction")
      this.noteDeliberateInteraction?.();
    if (msg.type === "userInteraction") return;
    if (hub.isReloadQueued() && runStarting) {
      this.send({
        type: "error",
        message:
          "The server is restarting. Wait for the reconnect before starting another run.",
      });
      return;
    }
    switch (msg.type) {
      case "prompt": {
        // Every viewed session is runtime-backed: drive the run through the
        // runtime (run gate + log + ingest). The adapter (pi and claude-sdk) saves +
        // forwards attachments and the runtime records attachment blocks on the
        // durable user entry. Task/project links are recorded so back-links work.
        //
        // The user's authority to resume a stopped session is read NOW, as they
        // send: a Stop that lands while this send is admitted is newer, and wins
        // (`automaticTurnHold.ts`).
        const resumeHold = this.viewing
          ? captureHumanResume(this.viewing.sessionId)
          : undefined;
        // A `/<skill>` invocation is checked before any effect: it is the typed
        // line itself, and it carries nothing else.
        const viewedId = this.viewing?.sessionId;
        const skillRefusal = (message: string): void =>
          this.send({
            type: "error",
            message,
            ...(viewedId ? { target: { type: "session", id: viewedId } } : {}),
            ...(msg.clientRequestId !== undefined
              ? { failedPromptClientRequestId: msg.clientRequestId }
              : {}),
          });
        let skillInvocation: { name: string; args: string } | undefined;
        if (msg.skill !== undefined) {
          const line = parseSlashLine(msg.text);
          if (
            typeof msg.skill !== "string" ||
            !isSafeEntryName(msg.skill) ||
            line?.name !== msg.skill
          )
            return skillRefusal("This skill command is not valid.");
          if (
            msg.attachments?.length ||
            msg.attachTaskId ||
            msg.projectId ||
            msg.fileContext
          )
            return skillRefusal(
              "Skill commands do not support attachments or attached context.",
            );
          skillInvocation = { name: msg.skill, args: line.rawArgs };
        }
        if (viewedId && !this.guardSessionDrive(viewedId, skillRefusal)) return;
        // The Assistant queue checks the saved profile before acquiring a
        // driver. Queue intake must not open the viewed binding first.
        if (viewedId && isPermanentAssistantSession(viewedId)) {
          if (!this.guardMissingWorktree(viewedId)) return;
          if (skillInvocation)
            return skillRefusal(
              `/${skillInvocation.name} is not available in this session.`,
            );
          if (msg.attachments?.length) {
            this.send({
              type: "notice",
              severity: "warning",
              message:
                "Attachments are not supported in the permanent Assistant queue yet.",
            });
          }
          enqueuePermanentAssistant(
            {
              dedupeKey: `web:${msg.clientRequestId ?? crypto.randomUUID()}`,
              source: "web",
              sourceMetadata: {
                sessionId: viewedId,
                clientRequestId: msg.clientRequestId,
              },
              text: msg.text,
            },
            // A new message resumes a stopped Assistant once its intake row
            // is stored; a resend of one already stored does not.
            resumeHold?.sessionId === viewedId ? { resumeHold } : {},
          );
          return;
        }
        const driver = await this.ensureViewingDriver(skillRefusal);
        if (!driver || !this.guardSessionDrive(driver.sessionId, skillRefusal))
          return;
        // A session whose worktree is gone would run in the app CWD — the wrong
        // repository. Refuse before anything is linked, attached or appended.
        if (!this.guardMissingWorktree(driver.sessionId)) return;
        // Never a steer: a skill command is a turn of its own.
        if (skillInvocation && driver.isRunning)
          return skillRefusal(
            `/${skillInvocation.name} starts a new turn; send it when the current one finishes.`,
          );
        const attachments = msg.attachments ? [...msg.attachments] : [];
        // A send into a RUNNING session attaches only what the user staged —
        // no worktree fallback: the session already has its checkout, and
        // adopting its Project mid-conversation is not what the composer asked.
        const stagedContext = resolveSessionContext(sessionContextRequest(msg));
        const staged = await applySessionContext(stagedContext, {
          agentType: driver.agentType,
          sessionId: driver.sessionId,
        });
        if (!this.guardSessionDrive(driver.sessionId, skillRefusal)) return;
        attachments.push(...staged.attachments);
        if (stagedContext.kind === "task" && staged.taskId) {
          this.viewing?.broadcastState();
        }
        if (stagedContext.kind === "project")
          this.send({
            type: "contextInfo",
            sessionId: driver.sessionId,
            info: driver.contextInfo(),
          });
        // Queued peer prompts drain via the runtime running→idle hook (see
        // index.ts setSessionIdleHook), so no browser-dependent drain is needed here.
        // A message of the user's own lifts a Stop's hold on their queue.
        resumePromptQueueForHumanPrompt(driver.sessionId);
        void promptRuntimeSession(driver, msg.text, {
          ...(msg.clientRequestId !== undefined
            ? { clientRequestId: msg.clientRequestId }
            : {}),
          attachments,
          ...(skillInvocation ? { skillInvocation } : {}),
          ...(driver.isRunning && driver.canSteer && !skillInvocation
            ? { steer: true }
            : {}),
          ...(resumeHold?.sessionId === driver.sessionId ? { resumeHold } : {}),
        }).catch((err: unknown) => {
          // A steer the turn ended before reading is the user's own words: it
          // goes back to them, held in their queue, rather than being lost.
          // Held either way; one the CLI never confirmed dropping says it may
          // have been read, so sending it again is the user's call.
          const withdrawn =
            err instanceof SteerWithdrawnError ? err : undefined;
          // Held by a pending runtime selection that cannot apply yet: the
          // message waits in the user's queue, offered again once the
          // selection can apply or is changed or reset (`sessionPendingRuntime.ts`).
          // A skill invocation cannot be queued (Task-1023): its exact text
          // is kept as a HELD input beside the queue instead, stored with the
          // session, on every device, until the user puts it back or
          // discards it. Nothing typed is lost, and nothing runs unasked.
          const pendingHeld =
            err instanceof PendingRuntimeHeldError ? err : undefined;
          const held =
            pendingHeld && !skillInvocation ? pendingHeld : undefined;
          if (held)
            queuePrompt(driver.sessionId, {
              text: msg.text,
              ...(attachments.length ? { attachments } : {}),
            });
          if (pendingHeld && skillInvocation)
            holdInput(driver.sessionId, msg.text);
          if (withdrawn)
            queuePrompt(
              driver.sessionId,
              {
                text: msg.text,
                ...(attachments.length ? { attachments } : {}),
              },
              {
                paused: true,
                ...(withdrawn.uncertain
                  ? { note: STEER_MAY_HAVE_BEEN_READ }
                  : {}),
              },
            );
          const setupFinished = err instanceof SetupFinishedError;
          this.send({
            type: "error",
            message: held
              ? `${held.message} Your message is waiting in your queue.`
              : pendingHeld && skillInvocation
                ? `${pendingHeld.message} /${skillInvocation.name} did not run; it is waiting above your message box to put back once the change applies or is reset.`
                : withdrawn
                  ? withdrawn.uncertain
                    ? `The response stopped, and Claude may already have read your message. It is held in your queue: ${STEER_MAY_HAVE_BEEN_READ.toLowerCase()}`
                    : "The response ended before it read your message. It is waiting in your queue."
                  : setupFinished
                    ? errorText(err)
                    : `Failed to send prompt: ${errorText(err)}`,
            target: { type: "session", id: driver.id },
            ...(msg.clientRequestId !== undefined
              ? { failedPromptClientRequestId: msg.clientRequestId }
              : {}),
            ...(setupFinished ? { setupFinished: true as const } : {}),
          });
        });
        return;
      }
      case "runSlashCommand":
        return this.onRunSlashCommand(msg.name, msg.rawArgs);
      case "acceptCommitDryRun":
        return this.onAcceptCommitDryRun(msg.entryId);
      case "respondToQuestion":
        return this.onRespondToQuestion(msg.response);
      case "abort": {
        // Stop stays stopped: automatic turns are held before anything is
        // awaited, so neither the turn's idle edge nor a delivery that was
        // already waiting on it can start another (`automaticTurnHold.ts`).
        const stopped = this.viewing?.sessionId;
        if (stopped && !this.guardSessionDrive(stopped)) return;
        if (stopped) holdAutomaticTurns(stopped);
        // Aborting needs the harness this view may not have opened yet; a
        // detached session has nothing running, so the upgrade is what makes
        // the abort meaningful at all. A Stop holds the user's queue BEFORE the
        // turn ends, so the idle edge it produces sends nothing from it.
        return this.withViewedSession((driver, view) => {
          if (driver.isRunning) pausePromptQueueForStop(driver.sessionId);
          return view?.abort();
        });
      }
      case "queuePrompt":
      case "updateQueuedPrompt":
      case "removeQueuedPrompt":
      case "moveQueuedPrompt":
      case "clearPromptQueue":
      case "sendQueuedPromptNow":
      case "resumePromptQueue":
      case "sendQueuedPeerPromptNow":
      case "withdrawQueuedPeerPrompt":
      case "recoverBackgroundUpdates":
      case "dismissBackgroundUpdates":
        return this.onPromptQueueCommand(msg);
      case "removeHeldInput":
        return this.onRemoveHeldInput(msg);
      case "withdrawPeerRequest":
        return this.onWithdrawPeerRequest(msg.sessionId, msg.id);
      case "loadTimelineBlock":
        return this.onLoadTimelineBlock(msg.entryId, msg.blockIndex, msg.kind);
      case "setLiveBodySubscriptions":
        // Scoped to the VIEWED session: a set that names another one is a
        // stale send from before a switch, and the new view starts with none.
        if (this.viewing?.id === msg.sessionId)
          this.runtimeView?.setLiveBodySubscriptions(msg.bodies);
        return;
      case "loadTimelineRange":
        return this.onLoadTimelineRange(
          msg.sessionId,
          msg.beforeSeq,
          msg.limit,
        );
      case "setModel":
        return this.onSetModel(msg.provider, msg.id);
      case "setThinkingLevel":
        if (this.refuseStartedRuntimeConfig()) return;
        return this.withViewedSession((_driver, view) => {
          if (view) this.applySessionConfig(() => view.setReasoning(msg.level));
        });
      case "setSessionMode":
        return this.onSetSessionMode(msg.mode);
      case "refreshModels":
        return this.onRefreshModels(msg.requestId);
      case "newSession":
        return this.onNewSession(
          msg.agentType,
          msg.model,
          msg.thinkingLevel,
          msg.mode,
          msg.worktreeId,
        );
      case "loadSession":
        return this.onLoadSession(msg.id, msg.timelineCache);
      case "openPermanentAssistant":
        return this.onOpenPermanentAssistant(msg.timelineCache);
      // `leaveSessionView` already ignores an id this connection neither shows
      // nor is opening, so a late release cannot detach a newer view.
      case "releaseSessionView":
        this.leaveSessionView(msg.sessionId);
        return;
      case "loadArchivedSessions":
        return this.onLoadArchivedSessions(msg.requestId);
      case "ping":
        this.send({ type: "pong", id: msg.id });
        return;
      case "clientPresence":
        this.presence = { visible: msg.visible, focused: msg.focused };
        return;
      case "resolveObjectLinks":
        return this.onResolveObjectLinks(msg.requestId, msg.uris);
      case "deleteSession":
        return this.onDeleteSession(msg.id);
      case "archiveSession":
        return this.onArchiveSession(msg.id, msg.archived ?? true);
      case "settleSession":
        return this.onSettleSession(
          msg.id,
          msg.settled ?? true,
          msg.throughRevision,
        );
      case "dismissSessionFailure":
        return this.onDismissSessionFailure(
          msg.id,
          msg.errorAt,
          msg.outcomeRevision,
        );
      case "settleWorkflowRun":
        return this.onSettleWorkflowRun(msg.runId, msg.throughRevision);
      case "setInboxPositions":
        return this.onSetInboxPositions(msg.positions);
      case "renameSession":
        return this.onRenameSession(msg.id, msg.title);
      case "setCompactionWindow":
        return this.onSetCompactionWindow(msg.sessionId, msg.tokens);
      case "regenerateSessionTitle":
        return this.onRegenerateSessionTitle(msg.id, msg.guidance);
      case "setSpawnOwnership":
        return this.onSetSpawnOwnership(msg.id, msg.ownership);
      case "acknowledgeMissingWorktree":
        return this.onAcknowledgeMissingWorktree(msg.id);
      case "forkSession":
        return this.onForkSession(msg.id, msg.entryId, msg.position);
      case "createDraftSession":
        return this.onCreateDraftSession(
          msg.agentType,
          msg.draftText,
          msg.notice,
        );

      case "resolveTimelineAnchor":
        return this.onResolveTimelineAnchor(msg.requestId, msg.target);
      case "requestSettings":
        this.sendSettings(this.settings());
        return;
      case "writeSettings":
        return this.onWriteSettings(msg.writes);
      case "setSettingOverride":
        return this.onGatewaySettingsAction(() =>
          setSettingOverrides(msg.paths),
        );
      case "clearSettingOverride":
        return this.onGatewaySettingsAction(() =>
          clearSettingOverrides(msg.paths),
        );
      case "replaceGatewaySettings":
        return this.onGatewaySettingsAction(replaceGatewaySettings);
      case "updateJiraSettings":
        return this.onUpdateJiraSettings(msg.patch);
      case "saveAndTestJiraSettings":
        return this.onSaveAndTestJiraSettings(msg.patch);
      case "testJiraSettings":
        return this.onTestJiraSettings();
      case "updateConfluenceSettings":
        return this.onUpdateConfluenceSettings(msg.patch);
      case "saveAndTestConfluenceSettings":
        return this.onSaveAndTestConfluenceSettings(msg.patch);
      case "testConfluenceSettings":
        return this.onTestConfluenceSettings();
      case "updateTempoSettings":
        return this.onUpdateTempoSettings(msg.patch);
      case "saveAndTestTempoSettings":
        return this.onSaveAndTestTempoSettings(msg.patch);
      case "testTempoSettings":
        return this.onTestTempoSettings();
      case "updateGoogleSettings":
        return this.onUpdateGoogleSettings(msg.patch);
      case "saveAndTestGoogleSettings":
        return this.onSaveAndTestGoogleSettings(msg.patch, msg.checkId);
      case "testGoogleSettings":
        return this.onTestGoogleSettings(msg.checkId);
      case "updateSlackSettings":
        return this.onUpdateSlackSettings(msg.patch);
      case "saveAndTestSlackSettings":
        return this.onSaveAndTestSlackSettings(msg.patch, msg.checkId);
      case "testSlackSettings":
        return this.onTestSlackSettings(msg.checkId);
      case "updateBraveSettings":
        return this.onUpdateBraveSettings(msg.patch);
      case "saveAndTestBraveSettings":
        return this.onSaveAndTestBraveSettings(msg.patch, msg.checkId);
      case "testBraveSettings":
        return this.onTestBraveSettings(msg.checkId);
      case "updateContext7Settings":
        return this.onUpdateContext7Settings(msg.patch);
      case "saveAndTestContext7Settings":
        return this.onSaveAndTestContext7Settings(msg.patch, msg.checkId);
      case "testContext7Settings":
        return this.onTestContext7Settings(msg.checkId);
      case "updateGithubSettings":
        return this.onUpdateGithubSettings(msg.patch);
      case "saveAndTestGithubSettings":
        return this.onSaveAndTestGithubSettings(msg.patch, msg.checkId);
      case "testGithubSettings":
        return this.onTestGithubSettings(msg.checkId);
      case "updateForgejoSettings":
        return this.onUpdateForgejoSettings(msg.patch);
      case "saveAndTestForgejoSettings":
        return this.onSaveAndTestForgejoSettings(msg.patch, msg.checkId);
      case "testForgejoSettings":
        return this.onTestForgejoSettings(msg.checkId);
      case "memoryList":
        return this.onMemoryList(msg.requestId, msg.filter);
      case "memoryGet":
        return this.onMemoryGet(msg.requestId, msg.id);
      case "memoryMutate":
        return this.onMemoryMutate(msg.requestId, msg.operation);
      case "memoryLoads":
        return this.onMemoryLoads(msg.requestId, msg.sessionId, msg.limit);
      case "memoryStatus":
        return this.onMemoryStatus(msg.requestId);
      case "subscribe":
        return this.onSubscribe(msg.topics, msg.digests);
      case "stopBackgroundWork":
        return this.onStopBackgroundWork(msg.itemId, msg.requestId);
      case "stopAllBackgroundWork":
        return this.onStopAllBackgroundWork(msg.ownerSessionId, msg.requestId);
      case "unsubscribe": {
        for (const topic of msg.topics) this.topics.delete(topic);
        if (msg.topics.includes("hostMetrics")) unsubscribeHostMetrics(this);
        return;
      }
      case "refreshUsage":
        return revalidateUsage(msg.ambient ? { ambient: true } : {});
      case "listTasks":
        return this.onListTasks(msg.request);
      case "getStateItems":
        return this.onGetStateItems(msg.topic, msg.ids, msg.requestId);
      case "saveTask":
        return this.onSaveTask(msg.request, msg.requestId);
      case "assignTaskProjects":
        return this.onAssignTaskProjects(msg.updates);
      case "listProjects":
        return this.onListProjects(msg.request ?? {});
      case "getProject":
        return this.onGetProject(msg.id, msg.requestId);
      case "getInitiative":
        return this.onGetInitiative(msg.id, msg.requestId, msg.collapsed);
      case "saveProject":
        return this.onSaveProject(msg.id, msg.patch, msg.requestId);
      case "provisionProjectRepo":
        return this.onProvisionProjectRepo(msg.id);
      case "removeProjectRepo":
        return this.onRemoveProjectRepo(msg.id);
      case "archiveProject":
        return this.onArchiveProject(msg.id);
      case "deleteProject":
        return this.onDeleteProject(msg.id);
      case "reorderProjects":
        return this.onReorderProjects(msg.orderedIds, msg.placements);
      case "archiveTask":
        return this.onArchiveTask(msg.id, msg.archived ?? true);
      case "deleteTask":
        return this.onDeleteTask(msg.id);
      case "getTask":
        return this.onGetTask(msg.id, msg.requestId);
      case "updateSchedule":
        return this.onUpdateSchedule(msg.id, msg.patch, msg.requestId);
      case "setScheduleEnabled":
        return this.onSetScheduleEnabled(msg.id, msg.enabled, msg.requestId);
      case "deleteSchedule":
        return this.onDeleteSchedule(msg.id);
      case "setSchedulesPaused":
        return this.onSetSchedulesPaused(msg.paused);
      case "getScheduleHistory":
        return this.onGetScheduleHistory(msg.id, msg.requestId);
      case "getWatchDetail": {
        const { id, requestId } = msg;
        try {
          this.send({
            type: "watchDetail",
            id,
            requestId,
            detail: watchDetailForUser(id),
          });
        } catch {
          this.send({
            type: "watchDetail",
            id,
            requestId,
            error: "Couldn't open this Watch. Try again.",
          });
        }
        return;
      }
      case "changeWatch": {
        const { command } = msg;
        try {
          const saved = await changeWatch(
            command,
            (sessionId) =>
              !this.disposed && this.viewingSessionId() === sessionId,
          );
          if (saved && command.kind === "update")
            this.send({
              type: "watchSaved",
              requestId: msg.requestId,
              id: command.id,
              version: saved.version,
            });
          publishWatchRowsNow();
        } catch (error) {
          // Unstamped: `send` adds the scope's id and the command doesn't settle.
          this.send({
            type: "error",
            watchChange: true,
            message:
              error instanceof WatchCommandError ||
              error instanceof WatchCapacityError
                ? error.message
                : "Couldn't save this Watch. Try again.",
          });
        }
        return;
      }
      case "listComments":
        return this.onListComments(msg.target, msg.requestId);
      case "unwatchComments": {
        const key = commentTargetKey(msg.target);
        this.commentListGenerations.delete(key);
        this.openComments.delete(key);
        return;
      }
      case "addComment":
        return this.onAddComment(msg.target, msg.body, msg.selectors);
      case "replyComment":
        return this.onReplyComment(msg.threadId, msg.body, msg.parentId);
      case "resolveComment":
        return this.onResolveComment(msg.threadId, msg.resolved);
      case "editComment":
        return this.onEditComment(msg.commentId, msg.body);
      case "deleteComment":
        return this.onDeleteComment(msg.threadId, msg.commentId);
      case "attachComments":
        return this.onAttachComments(msg.threadIds, msg.sessionId, msg.session);
      case "reorderTasks":
        return this.onReorderTasks(msg.orderedIds, msg.placements);
      case "cancelPostReloadContinuation":
        // The pending-continuation card disappearing IS the receipt.
        cancelPostReloadContinuation();
        return;
      case "harnessSend":
        return this.handleFirstSend(msg);
      case "resolveApproval":
        return this.onResolveApproval(
          msg.approvalId,
          msg.decision,
          msg.edits,
          msg.forSession === true,
          msg.grantInheritable === true,
        );
      case "rejectApprovals":
        return this.onRejectApprovals(msg.sessionId, msg.approvalIds);
      case "setSessionPeerTurnCap":
        try {
          setSessionPeerTurnCap(msg.sessionId, msg.cap);
          // Delivery failures stay in the topic (Task-1310), so only the
          // write itself can report an error here.
          publishSessionRowsNow();
        } catch (err) {
          this.send({
            type: "error",
            message: errorText(err),
            target: { type: "session", id: msg.sessionId },
          });
        }
        return;

      case "setSessionRequiresEnterprise":
        try {
          // Refused while the session runs; its next turn moves first.
          requireSessionEnterprise(msg.sessionId, sessionRuntime);
          publishSessionRowsNow();
        } catch (err) {
          this.send({
            type: "error",
            message: errorText(err),
            target: { type: "session", id: msg.sessionId },
          });
        }
        return;

      case "listSessionAccountMoveTargets":
        return this.onListSessionAccountMoveTargets(
          msg.sessionId,
          msg.requestId,
        );
      case "estimateSessionHandoff":
        return this.onEstimateSessionHandoff(msg.sessionId, msg.requestId);
      case "setPendingRuntime":
      case "clearPendingRuntime":
        return this.onPendingRuntime(msg);
      case "continueOnModel":
        return this.onContinueOnModel(msg);

      case "grantApprovalForSession":
        grantApprovalForSession(
          msg.sessionId,
          msg.key,
          msg.inheritable === true,
        );
        return;
      case "setApprovalGrantScope":
        setApprovalGrantScope(msg.sessionId, msg.keys, msg.inheritable);
        return;
      case "revokeApprovalGrant":
        revokeApprovalGrant(msg.sessionId, msg.key);
        return;
      case "resolvePullRequestCardTask":
        return this.onResolvePullRequestCardTask(msg.cardId, msg.taskId);
      case "pullRequestCardAction":
        return this.onPullRequestCardAction(msg.cardId, msg.action, {
          ...(msg.mergeMethod ? { mergeMethod: msg.mergeMethod } : {}),
          ...(msg.deleteBranch === false ? { deleteBranch: false } : {}),
          ...(msg.baseBranch ? { expectedBaseBranch: msg.baseBranch } : {}),
        });
      case "listWorktrees":
        return this.onListWorktrees(msg.projectId);
      case "proposeWorktreeName":
        return this.onProposeWorktreeName(
          msg.projectId,
          msg.requestId,
          msg.taskId,
          msg.context,
        );
      case "createWorktree":
        return this.onCreateWorktree(
          msg.projectId,
          msg.name,
          msg.taskId,
          msg.sessionId,
        );
      case "startWorkflowRun":
        return this.onStartWorkflowRun(
          msg.taskId,
          msg.config,
          msg.baseBranch,
          msg.limits,
          msg.requestId,
        );
      case "answerWorkflowCeiling":
        return this.onWorkflowRunControl(msg.runId, () =>
          answerCeilingDecision(
            Number(msg.runId),
            msg.choice === "raise"
              ? { choice: "raise", adjustment: msg.raise! }
              : msg.choice === "deliver"
                ? { choice: "deliver" }
                : msg.choice === "re-evaluate"
                  ? { choice: "re-evaluate" }
                  : { choice: "cancel" },
            { kind: "user" },
          ),
        );
      case "answerWorkflowCommitCheck":
        return this.onWorkflowRunControl(msg.runId, () =>
          answerCommitCheckDecision(Number(msg.runId), msg.choice, {
            kind: "user",
          }),
        );
      case "pauseWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          pauseRun(Number(msg.runId), msg.reason?.trim() || "paused by user", {
            kind: "user",
          }),
        );
      case "resumeWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          resumeRun(Number(msg.runId), { kind: "user" }),
        );
      case "cancelWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          cancelRun(Number(msg.runId), { kind: "user" }),
        );
      case "deleteWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          deleteCancelledWorkflowRun(Number(msg.runId), {
            deleteWorktree: msg.deleteWorktree,
            archiveSessions: msg.archiveSessions,
          }),
        );
      case "retryWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          retryRun(Number(msg.runId), { kind: "user" }),
        );
      case "rebaseAndReviewWorkflowRun":
        return this.onWorkflowRunControl(msg.runId, () =>
          rebaseAndReviewRun(Number(msg.runId), { kind: "user" }),
        );
      // The two delivery controls the Task's Workflow card carries. Their
      // outcomes — including their failures — are written to the pull-request
      // card the run names and reach the Task on the run list, so this path
      // says nothing the card already says ({@link onWorkflowDeliveryAction}).
      case "mergeWorkflowRun":
        return this.onWorkflowDeliveryAction(msg.runId, () =>
          mergeWorkflowRunPullRequest(
            Number(msg.runId),
            {
              mergeMethod: msg.mergeMethod,
              ...(msg.deleteBranch === false ? { deleteBranch: false } : {}),
            },
            { kind: "user" },
          ),
        );
      case "cleanUpWorkflowRun":
        return this.onWorkflowDeliveryAction(msg.runId, () =>
          cleanUpWorkflowRunCheckout(Number(msg.runId), { kind: "user" }),
        );
      case "watchWorktree": {
        // Canonicalize so aliased ids (`main:PROJ` vs `main:proj`) dedupe onto
        // one refcount for this connection.
        const watchId = canonicalWorktreeId(msg.worktreeId);
        if (!this.watchedWorktrees.has(watchId)) {
          this.watchedWorktrees.add(watchId);
          void (async () => {
            await addWorktreeViewer(watchId);
            if (!this.watchedWorktrees.has(watchId)) return;
            const status = await readableWorktreeStatus(watchId);
            if (!status) return;
            if (this.watchedWorktrees.has(watchId))
              this.send({ type: "worktreeStatus", status });
          })().catch(() => undefined);
        }
        return;
      }
      case "unwatchWorktree": {
        const watchId = canonicalWorktreeId(msg.worktreeId);
        if (this.watchedWorktrees.delete(watchId))
          removeWorktreeViewer(watchId);
        return;
      }
      case "mergeWorktree":
        return this.onMergeWorktree(msg.worktreeId, msg.strategy);
    }
  }

  /** Reject a client message whose session/attachment id failed {@link isSafeId},
   *  before any filesystem, tmux, or task-link side effect. */
  private rejectBadId(): void {
    this.send({
      type: "notice",
      severity: "warning",
      message: "Rejected request: invalid session id.",
    });
  }

  /**
   * Answer a windowed transcript's "load earlier" with the entries preceding the
   * reader's current first one. Scoped to the VIEWED session: an answer for any
   * other id would splice foreign rows into the open transcript.
   */
  private onLoadTimelineRange(
    sessionId: string,
    beforeSeq: number,
    limit?: number,
  ): void {
    if (!this.viewing || this.viewing.id !== sessionId) return;
    if (
      !Number.isInteger(beforeSeq) ||
      beforeSeq < 0 ||
      (limit !== undefined &&
        (!Number.isInteger(limit) ||
          limit < 1 ||
          limit > TIMELINE_RANGE_MAX_LIMIT))
    ) {
      this.rejectBadId();
      return;
    }
    try {
      const range = sessionRuntime.loadTimelineRange(
        sessionId,
        beforeSeq,
        limit,
      );
      // An anchor that is not in this timeline is a stale request (the entry was
      // forked away, or the client is a step behind). Answer with NO entries
      // rather than a slice that would not join up: the client drops it, and the
      // echoed anchor is what releases its pending request.
      this.send({
        type: "timelineRange",
        sessionId,
        beforeSeq,
        entries: sessionDriveRefusal(sessionId)
          ? (range?.entries ?? []).map(historyOnlyEntry)
          : (range?.entries ?? []),
        timelineStart: range?.timelineStart ?? 0,
        totalEntryCount: range?.totalEntryCount ?? 0,
        ...(range?.turnStatsSeed ? { turnStatsSeed: range.turnStatsSeed } : {}),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to load earlier messages: ${errorText(err)}`,
        target: { type: "session", id: sessionId },
      });
    }
  }

  /**
   * Answer where a jump target lives (see {@link TimelineAnchorTarget}). Both
   * kinds address a session the client is NOT viewing yet — that is the point of
   * the jump — so the lookup goes through the runtime's log-store read rather
   * than the viewed session. An unknown target is answered with no anchor, never
   * with an error the UI would have to translate.
   */
  private onResolveTimelineAnchor(
    requestId: string,
    target: TimelineAnchorTarget,
  ): void {
    const answer = (anchor?: TimelineAnchor): void => {
      this.send({
        type: "timelineAnchor",
        requestId,
        ...(anchor ? { anchor } : {}),
      });
    };
    if (target.kind === "peerPrompt") {
      const sessionId = this.viewing?.sessionId;
      if (!sessionId || !isSafeId(target.messageKey)) {
        answer();
        return;
      }
      answer(peerPromptAnchorFor(sessionId, target.messageKey));
      return;
    }
    if (target.kind === "approval") {
      if (!isSafeId(target.approvalId)) {
        this.rejectBadId();
        return;
      }
      answer(approvalAnchorFor(target.approvalId));
      return;
    }
    if (!isSafeId(target.sessionId) || !isSafeId(target.entryId)) {
      this.rejectBadId();
      return;
    }
    const located = sessionRuntime.locateAnchor(
      target.sessionId,
      (entry) => entry.id === target.entryId,
    );
    answer(
      located
        ? {
            sessionId: target.sessionId,
            entryId: located.entryId,
            index: located.index,
          }
        : undefined,
    );
  }

  private onLoadTimelineBlock(
    entryId: string,
    blockIndex: number,
    kind: import("@assistant/shared/session").LazyBlockKind,
  ): void {
    if (!this.viewing) return;
    if (!isSafeId(entryId) || !Number.isInteger(blockIndex) || blockIndex < 0) {
      this.rejectBadId();
      return;
    }
    // Captured once: nothing here awaits today, so `this.viewing` cannot move
    // under it, but the target must name the session the READ was for whatever
    // this method grows into.
    const viewedSessionId = this.viewing.sessionId;
    try {
      const content = sessionRuntime.loadTimelineBlock(
        viewedSessionId,
        entryId,
        blockIndex,
        kind,
      );
      if (content === undefined) {
        this.send({
          type: "timelineBlockFailed",
          sessionId: viewedSessionId,
          entryId,
          blockIndex,
          kind,
          reason: "unavailable",
          message: "That timeline block is no longer available.",
        });
        if (kind !== "toolCardPayload") {
          this.send({
            type: "notice",
            severity: "warning",
            message: "That timeline block is no longer available.",
          });
        }
        return;
      }
      this.send({
        type: "timelineBlockLoaded",
        sessionId: viewedSessionId,
        entryId,
        blockIndex,
        kind,
        content,
      });
    } catch (err) {
      this.send({
        type: "timelineBlockFailed",
        sessionId: viewedSessionId,
        entryId,
        blockIndex,
        kind,
        reason: "error",
        message: errorText(err),
      });
      // The card owns its correlated failure. A session error would also
      // clear the browser's running transcript for an unrelated turn.
      if (kind !== "toolCardPayload") {
        this.send({
          type: "error",
          message: `Failed to load timeline block: ${errorText(err)}`,
          target: { type: "session", id: viewedSessionId },
        });
      }
    }
  }

  private async onResolveObjectLinks(
    requestId: string,
    uris: string[],
  ): Promise<void> {
    try {
      this.send({
        type: "objectLinksResolved",
        requestId,
        links: await resolvePaObjectLinks(uris),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to resolve object links: ${errorText(err)}`,
      });
    }
  }

  /**
   * A session's first send: it creates the session and prompts it, for either
   * engine. The flow is one, the persona guard included; the session's engine
   * answers only what differs (`harnesses/firstSend.ts`): whether it is
   * switched off, whether the send's id is the session's and may be taken,
   * which persona gate applies, the account, what it resolves before a
   * worktree is provisioned, and how it brings the session live. The
   * session comes into existence with its first prompt, so model, thinking and
   * mode are fixed exactly when the conversation starts.
   */
  private async handleFirstSend(msg: FirstSendRequest): Promise<void> {
    const harness = msg.harness;
    const unavailable = unavailableHarnessReason(harness, msg.modelProvider);
    // Reject a bad id before ANY side effect, even where the engine mints the
    // session's own: the message shape stays constrained.
    if (!isSafeId(msg.id)) {
      this.rejectBadId();
      return;
    }
    const refusal = sessionDriveRefusal(msg.id) ?? unavailable;
    if (refusal) {
      this.refuseFirstSend(msg, { message: refusal, onSession: true });
      return;
    }
    // A switched-off executable engine's ordinary sends are ignored outright.
    if (firstSendEngine(harness).disabled()) return;
    let ticket: ReturnType<Connection["claimViewRequest"]> | undefined;
    const live = await runFirstSend(msg, {
      // The client is already on this session's surface: the send commits
      // this connection to viewing it, in arrival order — claimed before the
      // FIRST await (the model lookup included), never after one.
      claimView: (clientId) => {
        ticket = this.claimViewRequest(clientId);
      },
      refuse: (refusal) => this.refuseFirstSend(msg, refusal),
      stagedWorktree: (worktreeId) => this.resolveWorktreeContext(worktreeId),
      provisionWorktree: (send) => this.provisionFirstSendWorktree(send),
      admitWorktree: (agentType, worktree) =>
        this.guardDeveloperWorktree(agentType, worktree),
      // The client learns of the session from `created` and its turn; a
      // refusal after creation names it on the session (`onSession`).
      creating: () => undefined,
      sessionExists: () => undefined,
      created: (session, provision) => {
        // The prompt below runs whether or not this connection still views
        // the session: a newer navigation keeps its view, the send is not lost.
        if (ticket) this.viewIfCurrent(ticket, session);
        // The genesis card goes in before the first prompt: the checkout
        // really did precede the session, and live + durable then render the
        // same order.
        if (provision) recordWorktreeProvisionForHost(session, provision);
      },
      contextApplied: (session, context, taskLinked) => {
        if (context.kind === "task" && taskLinked)
          this.viewing?.broadcastState();
        if (context.kind === "project") {
          session.broadcastState();
          this.send({
            type: "contextInfo",
            sessionId: session.sessionId,
            info: session.contextInfo(),
          });
        }
      },
      prompted: () => undefined,
      promptFailed: (session, err) =>
        this.send({
          type: "error",
          message: `Failed to send prompt: ${errorText(err)}`,
          target: { type: "session", id: session.id },
          ...(msg.clientRequestId !== undefined
            ? { failedPromptClientRequestId: msg.clientRequestId }
            : {}),
        }),
    });
    // Now that the session has a turn, refresh the sidebar so it appears.
    if (live) publishSessionRowsNow();
  }

  /**
   * Tell the client why its first send was refused: on the session it named
   * when the refusal is about that id, retiring the optimistic prompt.
   */
  private refuseFirstSend(
    msg: FirstSendRequest,
    refusal: FirstSendRefusal,
  ): void {
    this.send({
      type: "error",
      message: refusal.message,
      ...(refusal.onSession
        ? {
            target: { type: "session" as const, id: msg.id },
            ...(msg.clientRequestId !== undefined
              ? { failedPromptClientRequestId: msg.clientRequestId }
              : {}),
          }
        : {}),
    });
  }

  private async maybeStartPostReloadContinuation(): Promise<void> {
    const continuation = hub.consumePostReloadContinuation();
    if (!continuation) return;
    if (!this.guardExistingKind(continuation.kind)) return;
    // The continuation views its session, but a navigation the client made
    // while it reopened is newer and keeps the view; the prompt runs either way.
    const ticket = this.claimViewRequest();
    try {
      // Durable before the reopen is awaited: a Stop meanwhile holds it as a
      // queued handoff rather than failing it (`postReloadContinuation.ts`).
      await deliverPostReloadContinuation(continuation, async () => {
        const live = await harnessRegistry.reopenTranscript(
          continuation.kind,
          continuation.sessionFile,
        );
        this.viewIfCurrent(ticket, live);
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to start post-reload continuation: ${errorText(err)}`,
      });
    }
  }

  /**
   * Subscribing is also the authoritative read: a warm migrated topic receives
   * its digest while cold and non-migrated topics receive a snapshot, so first
   * visit and reconnect converge through one path and `ready` no longer carries
   * every domain list to every browser. Worktrees are read as the complete app
   * list here: the web
   * client only uses that shape, and a snapshot is required after reconnecting
   * or re-subscribing because broadcasts intentionally go only to active
   * subscribers. Purely event-shaped Knowledge invalidations have no snapshot
   * here; their mounted surfaces issue HTTP reads.
   */
  private onSubscribe(
    topics: BroadcastTopic[],
    digests: BroadcastTopic[] = [],
  ): void {
    const digestTopics = new Set(digests);
    for (const topic of topics) {
      const fresh = !this.topics.has(topic);
      this.topics.add(topic);
      if (!fresh) continue;
      // A topic on the state topic kernel answers through it: a digest when it
      // declares one and the client asked, else its snapshot.
      const kernel = stateTopicFor(topic);
      if (kernel) {
        this.onSubscribeStateTopic(topic, kernel, digestTopics.has(topic));
        continue;
      }
      if (topic === "worktrees") void this.onListWorktrees();
      // A library (skills, agents) is hand-authored on disk, so a subscribe is
      // a fresh SCAN, never a cached index. It answers through the topic
      // broadcast: the scan is authoritative for everyone already showing the
      // library too, and a second shape addressed at this one connection is
      // exactly how browse and injection start disagreeing.
      if (topic === "skills") void publishSkillLibrary();
      if (topic === "agents") void publishAgentLibrary();
      if (topic === "workflow") this.send(workflowRunListMessage());
      if (topic === "usage") {
        // Subscribe = the cached numbers, immediately. The desktop header holds
        // this topic on every route, so subscribing alone refreshes only by the
        // AMBIENT rule; a metering page asks for the full one with its own
        // `refreshUsage` when it mounts. Nothing here blocks on a provider.
        this.send({ type: "usageIndicators", indicators: usageIndicators() });
        revalidateUsage({ ambient: true });
      }
      if (topic === "hostMetrics") void this.onSubscribeHostMetrics();
    }
  }

  /**
   * Holding `hostMetrics` keeps the server's sampler running; the answer is
   * the host and the retained history, then each sample arrives as a topic
   * broadcast. A release before the answer lands drops the answer.
   */
  private async onSubscribeHostMetrics(): Promise<void> {
    const snapshot = await subscribeHostMetrics(this);
    if (!this.disposed && this.topics.has("hostMetrics")) this.send(snapshot);
  }

  private onListTasks(request: TaskListRequest): void {
    try {
      this.send(
        taskListMessage(
          request,
          this.taskListItems(request),
          stateTopicFor("tasks")!.seq(),
        ),
      );
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to list tasks: ${errorText(err)}`,
        // The COLLECTION, not a member: the Backlog that could not load owns
        // this and renders it in place, the same way the project and worktree
        // lists already do.
        target: { type: "task" },
      });
    }
  }

  /**
   * A kernel topic's subscribe answer. A collection that could not load says
   * which one, so the pane that owns it renders the failure in place; a topic
   * with no such pane lets the failure propagate.
   */
  private onSubscribeStateTopic(
    topic: BroadcastTopic,
    kernel: NonNullable<ReturnType<typeof stateTopicFor>>,
    digestRequested: boolean,
  ): void {
    try {
      const answer = kernel.subscribeAnswer(digestRequested);
      // A digest carries no archived count; the snapshot does. Send it to this
      // connection right after, without touching the hub's broadcast marker.
      const count =
        topic === "sessions" && answer.type === "stateDigest"
          ? hub.archivedSessionCount()
          : undefined;
      this.send(answer);
      if (count !== undefined)
        this.send({ type: "archivedSessionCount", count });
    } catch (err) {
      // A missed-reporter invariant is a test failure, never a collection
      // error (`docs/state-sync.md`, "Failure boundary").
      if (isStateTopicInvariant(err)) throw err;
      if (topic === "sessions")
        this.send({
          type: "error",
          message: `Failed to list sessions: ${errorText(err)}`,
          target: { type: "session" },
        });
      else if (topic === "tasks")
        this.send({
          type: "error",
          message: `Failed to list tasks: ${errorText(err)}`,
          target: { type: "task" },
        });
      else if (topic === "projects")
        this.send({
          type: "error",
          message: `Failed to list projects: ${errorText(err)}`,
          target: { type: "project" },
        });
      else if (topic === "initiatives")
        this.send({
          type: "error",
          message: `Failed to list Initiatives: ${errorText(err)}`,
          target: { type: "initiative" },
        });
      else if (topic === "schedules")
        this.send({
          type: "error",
          message: `Failed to list Schedules: ${errorText(err)}`,
          target: { type: "schedule" },
        });
      else if (topic === "watches")
        this.send({
          type: "error",
          message: `Failed to list Watches: ${errorText(err)}`,
          watchList: true,
        });
      else throw err;
    }
  }

  private onGetStateItems(
    topic: Extract<ClientMessage, { type: "getStateItems" }>["topic"],
    ids: string[],
    requestId: string,
  ): void {
    try {
      if (ids.length > MAX_STATE_ITEM_IDS)
        throw new Error(`Too many state item ids (max ${MAX_STATE_ITEM_IDS})`);
      this.send({
        type: "stateItems",
        topic,
        requestId,
        events: stateTopicFor(topic)!.items(ids),
      } as ServerMessage);
    } catch (err) {
      const label = {
        tasks: "Task",
        projects: "Project",
        initiatives: "Initiative",
        sessions: "Session",
        schedules: "Schedule",
        watches: "Watch",
      }[topic];
      this.send({
        type: "error",
        requestId,
        message: `Failed to fetch ${label} state items: ${errorText(err)}`,
      });
    }
  }

  private onMemoryList(requestId: string, filter: unknown): void {
    try {
      this.send({
        type: "memoryListResult",
        requestId,
        result: listMemory(coerceMemoryListFilter(filter)),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to list memory: ${errorText(err)}`,
      });
    }
  }

  private onMemoryGet(requestId: string, id: string): void {
    try {
      this.send({
        type: "memoryGetResult",
        requestId,
        lineage: getMemoryLineage(id),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to read memory: ${errorText(err)}`,
      });
    }
  }

  private onMemoryMutate(requestId: string, operation: unknown): void {
    const coerced = coerceMemoryMutateOperation(operation);
    if (!coerced) {
      this.send({
        type: "memoryMutateResult",
        requestId,
        result: {
          ok: false,
          error: "invalid",
          message: "malformed memory operation",
        },
      });
      return;
    }
    try {
      // The lifecycle change event broadcasts a targeted `memoryInvalidated` to
      // every client (via memoryEvents), so concurrent tabs/agents converge. The
      // connection identity + requestId thread trusted idempotency so a retried
      // browser mutation is a no-op (see `connectionId` and `mutateMemory`).
      this.send({
        type: "memoryMutateResult",
        requestId,
        result: mutateMemory(coerced, {
          connectionId: this.connectionId,
          requestId,
        }),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to update memory: ${errorText(err)}`,
      });
    }
  }

  private onMemoryLoads(
    requestId: string,
    sessionId: string,
    limit?: number,
  ): void {
    try {
      this.send({
        type: "memoryLoadsResult",
        requestId,
        sessionId,
        batches: recentMemoryLoads(sessionId, limit ?? 20),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to read memory loads: ${errorText(err)}`,
      });
    }
  }

  private async onMemoryStatus(requestId: string): Promise<void> {
    try {
      this.send({
        type: "memoryStatusResult",
        requestId,
        processor: await processorConfigStatus(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to read memory status: ${errorText(err)}`,
      });
    }
  }

  private onListProjects(request: ProjectListRequest): void {
    try {
      this.send(projectListMessage(request, stateTopicFor("projects")!.seq()));
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to list projects: ${errorText(err)}`,
        // The COLLECTION, not a member: the pane that could not load owns this
        // and renders it in place, and saying which collection is what lets the
        // client route it there without reading the sentence.
        target: { type: "project" },
      });
    }
  }

  private onGetProject(id: string, requestId: string): void {
    try {
      this.send({
        type: "projectDetail",
        id,
        item: getProject(id),
        revision: projectRevision(id),
        requestId,
      });
    } catch (err) {
      this.send({
        type: "projectDetail",
        id,
        item: null,
        requestId,
        error: `Failed to read Project: ${errorText(err)}`,
      });
    }
  }

  /**
   * The graph and its map layout. The layout is computed off the event loop
   * and may take a while; the answer carries the graph as read once it is done.
   */
  private async onGetInitiative(
    id: string,
    requestId: string,
    collapsed: readonly string[] = [],
  ): Promise<void> {
    try {
      const read = await readInitiativeMap(id, collapsed);
      this.send({
        type: "initiativeDetail",
        id,
        item: read.item,
        ...(read.revision !== undefined ? { revision: read.revision } : {}),
        ...(read.layout ? { layout: read.layout } : {}),
        ...(read.layoutError !== undefined
          ? { layoutError: read.layoutError }
          : {}),
        ...(read.layoutTooLarge ? { layoutTooLarge: read.layoutTooLarge } : {}),
        requestId,
      });
    } catch (err) {
      this.send({
        type: "initiativeDetail",
        id,
        item: null,
        requestId,
        error: `Failed to read Initiative: ${errorText(err)}`,
      });
    }
  }

  private onSaveProject(
    id: string,
    patch: Partial<ProjectRecord>,
    requestId?: string,
  ): void {
    try {
      const result = updateProject(id, patch);
      // localPaths / worktreeRoot edits change main-checkout resolution — drop
      // the cached probe so the next Worktrees list reflects it immediately.
      invalidateMainRepo(result.project.id);
      this.send({
        type: "projectSaved",
        item: result.project,
        revision: projectRevision(result.project.id),
        ...(requestId ? { requestId } : {}),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to save project: ${errorText(err)}`,
        // The id is this handler's own parameter, so it names the project that
        // failed however long the write took. Reading `this.viewing` in a catch
        // is what named the wrong object once already.
        target: { type: "project", id },
      });
    }
  }

  /**
   * Clone + register the project's managed checkout. Setup only: KEEPING a
   * checkout up to date is the worktree surface's job (that is where a working
   * copy, its branch and its dirty state live), so there is no pull here.
   */
  private async onProvisionProjectRepo(id: string): Promise<void> {
    try {
      const project = getProject(id);
      if (!project) {
        this.send({
          type: "error",
          message: `Unknown project: ${id}`,
          target: { type: "project", id },
        });
        return;
      }
      if (!project.repoUrl?.trim()) {
        this.send({
          type: "error",
          message: "Set a repository URL on the project first.",
          target: { type: "project", id },
        });
        return;
      }
      await cloneAndRegisterProjectRepo(id);
      invalidateMainRepo(id);
      void broadcastWorktreeList();
    } catch (err) {
      console.error(
        `[provisionProjectRepo] clone failed for project ${id}:`,
        err,
      );
      this.send({
        type: "error",
        message: `Failed to clone project repo: ${errorText(err)}`,
        target: { type: "project", id },
      });
    }
  }

  /**
   * Delete the project's managed clone: unregister it and remove the folder.
   * This is the ONE destructive repository action, and it refuses while spawned
   * worktrees exist — it used to force-remove them for you, which made "remove
   * the checkout" quietly the most destructive button on the page. Removing a
   * worktree is a worktree-level decision (it may hold unmerged work), so the
   * order is explicit: clean up the worktrees, then drop the clone.
   */
  private async onRemoveProjectRepo(id: string): Promise<void> {
    try {
      const project = getProject(id);
      if (!project) {
        this.send({
          type: "error",
          message: `Unknown project: ${id}`,
          target: { type: "project", id },
        });
        return;
      }
      const spawned = (await listWorktreeRecords(id)).filter(
        (record) => !record.isMain,
      );
      if (spawned.length > 0) {
        this.send({
          type: "error",
          message: `Remove this project's ${spawned.length} worktree${spawned.length === 1 ? "" : "s"} first, then remove the clone.`,
          target: { type: "project", id },
        });
        return;
      }
      // Unregister only the managed clone local path; leave external paths alone.
      const localPaths = project.localPaths ?? [];
      const remaining = localPaths.filter(
        (p) => !p.path || !isManagedRepoDir(id, p.path),
      );
      const unregistered = remaining.length !== localPaths.length;
      if (unregistered) updateProject(id, { localPaths: remaining });
      const deleted = await deleteProjectRepoFolder(id);
      if (!unregistered && !deleted) {
        this.send({
          type: "error",
          message:
            "This project's checkout is not a managed clone. Remove its path in Local paths instead.",
          target: { type: "project", id },
        });
        return;
      }
      invalidateMainRepo(id);
      void broadcastWorktreeList();
    } catch (err) {
      console.error(`[removeProjectRepo] failed for project ${id}:`, err);
      this.send({
        type: "error",
        message: `Failed to remove project repo: ${errorText(err)}`,
        target: { type: "project", id },
      });
    }
  }

  private onArchiveProject(id: string): void {
    try {
      archiveProject(id);
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to archive project: ${errorText(err)}`,
        target: { type: "project", id },
      });
    }
  }

  private onDeleteProject(id: string): void {
    try {
      deleteProject(id);
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to delete project: ${errorText(err)}`,
        target: { type: "project", id },
      });
    }
  }

  private async onListWorktrees(projectId?: string): Promise<void> {
    try {
      const worktrees = await listWorktreeRecords(cleanOptional(projectId));
      this.send({ type: "worktreeList", worktrees, updatedAt: Date.now() });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to list worktrees: ${errorText(err)}`,
        target: { type: "worktree" },
      });
    }
  }

  private async onProposeWorktreeName(
    projectId: string,
    requestId: string,
    taskId?: string,
    context?: string,
  ): Promise<void> {
    try {
      const name = await generateWorktreeSuffix(
        this.worktreeNamingContext(taskId, context, projectId),
        getSettings().worktrees.namingAgent,
      );
      this.send({ type: "worktreeNameProposal", requestId, name });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to propose a worktree name: ${errorText(err)}`,
      });
    }
  }

  private async onCreateWorktree(
    projectId: string,
    name: string,
    taskId?: string,
    sessionId?: string,
  ): Promise<void> {
    try {
      const suffix = sanitizeWorktreeSuffix(name);
      if (!suffix)
        throw new Error("Worktree name must contain letters or digits.");
      if (sessionId && !isSafeId(sessionId)) {
        this.rejectBadId();
        return;
      }
      const task = taskId ? readTask(taskId) : undefined;
      const finalName = taskId
        ? taskWorktreeName(task ?? { id: taskId }, suffix)
        : suffix;
      await createWorktree({
        projectId,
        name: finalName,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        purpose: { kind: "user", source: "dialog" },
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to create worktree: ${errorText(err)}`,
      });
    }
  }

  /**
   * Start a code-delivery Workflow Run for a Task (`workflow/runStart.ts`).
   * Progress streams back as `workflowRunStart` phases keyed by `requestId`;
   * a refusal BEFORE the run row exists arrives as a `failed` phase with no
   * `runId`, meaning nothing was created.
   */
  private async onStartWorkflowRun(
    taskId: string,
    config: CodeDeliveryWorkflowConfig,
    baseBranch: string | undefined,
    limits: WorkflowRunLimits | undefined,
    requestId: string,
  ): Promise<void> {
    try {
      await startCodeDeliveryRun({
        taskId,
        config,
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(limits ? { limits } : {}),
        actor: { kind: "user" },
        report: ({ phase, runId, branch, error }) =>
          this.send({
            type: "workflowRunStart",
            requestId,
            phase,
            ...(runId !== undefined ? { runId: String(runId) } : {}),
            ...(branch ? { branch } : {}),
            ...(error ? { error } : {}),
          }),
      });
    } catch (err) {
      this.send({
        type: "workflowRunStart",
        requestId,
        phase: "failed",
        error: errorText(err),
      });
    }
  }

  /** Validate an untrusted wire id before any Workflow Run control side effect. */
  /**
   * Settle a formal Workflow Run (Task-677): the run's own acknowledgement,
   * cascading to the role sessions it structurally owns. Refused with the
   * shared reason while the run waits on an unresolved user decision, so the
   * item's disabled Settle and this error say the same thing.
   */
  private async onSettleWorkflowRun(
    rawRunId: string,
    throughRevision: number,
  ): Promise<void> {
    const runId = Number(rawRunId);
    const run =
      Number.isSafeInteger(runId) && runId > 0 ? getWorkflowRun(runId) : null;
    if (!run) {
      this.send({
        type: "error",
        message: `Failed to settle workflow run: run ${JSON.stringify(rawRunId)} does not exist.`,
      });
      return;
    }
    try {
      await settleWorkflowRun(runId, throughRevision);
    } catch (err) {
      // Re-send the authoritative list first, so a stale client cannot stay on
      // a false settled state after its optimistic update is rejected.
      broadcastWorkflowRuns();
      this.send({
        type: "error",
        target: { type: "task", id: String(run.taskId) },
        message: `Failed to settle workflow run: ${errorText(err)}`,
      });
    }
  }

  /**
   * Place Sessions inbox items where the user dragged them. Checked whole and
   * written all-or-nothing. The browser has already moved the cards, so a
   * refusal re-broadcasts the run list, and its stamped `error` makes the
   * browser re-read its sessions.
   */
  private async onSetInboxPositions(
    positions: readonly InboxPositionEntry[],
  ): Promise<void> {
    const refuse = (reason: string) => {
      broadcastWorkflowRuns();
      this.send({
        type: "error",
        message: `Failed to reorder the Sessions inbox: ${reason}.`,
      });
    };
    const placement = parseInboxPlacement(positions);
    if ("error" in placement) return refuse(placement.error);
    if (!setInboxPositions(placement))
      return refuse("a session or run no longer exists");
    if (placement.runs.length > 0) broadcastWorkflowRuns();
    if (placement.sessions.length > 0) publishSessionRowsNow();
  }

  /**
   * One of the run's two DELIVERY controls (merge, cleanup).
   *
   * Not `onWorkflowRunControl`, because these two do not own their own failure:
   * they delegate to the live pull-request card, which persists what went wrong
   * as `actionError` and broadcasts it, and the Task's Workflow card renders
   * exactly that beside the button that failed. A Task-targeted error here as
   * well would put the SAME sentence in the page's failure note too — the
   * duplicate the `/pr` handler already refuses to produce (`docs/messaging.md`).
   *
   * So the divergence decides: a failure the card is now carrying is left to
   * the card, and anything else — a stale gate this seam refused before
   * touching the card, a card that is missing or already busy — is said here,
   * because nothing else will say it. Either way the run list goes out first,
   * so a client that rendered an offer the server refused sees why.
   *
   * "The card is carrying it" means a failure THIS attempt wrote, not merely
   * that the card carries some failure. A card keeps the last action's
   * `actionError` until the next action dequeues it, so a click refused at the
   * gate — which never reaches the card, and so never clears that sentence —
   * would otherwise be answered with silence, and the previous failure standing
   * on the Task would read as this click's explanation.
   *
   * Which is why the sentence is read BEFORE the attempt as well as after: the
   * card has to be carrying this failure AND have changed to it. The seam
   * cannot be told directly — the card action throws the same way whether it
   * refused before touching the card or failed at the provider — so this is the
   * one honest signal available, and it errs towards speaking: two identical
   * failures in a row (a retry of something that fails the same way) are
   * reported here as well as on the card, which repeats a sentence rather than
   * swallowing one.
   */
  private async onWorkflowDeliveryAction(
    rawRunId: string,
    action: () => Promise<string>,
  ): Promise<void> {
    const runId = Number(rawRunId);
    const run =
      Number.isSafeInteger(runId) && runId > 0 ? getWorkflowRun(runId) : null;
    if (!run) {
      this.send({
        type: "error",
        message: `Workflow run ${JSON.stringify(rawRunId)} does not exist.`,
      });
      return;
    }
    const failureBefore = this.workflowDeliveryFailure(runId);
    try {
      await action();
    } catch (err) {
      broadcastWorkflowRuns();
      const message = errorText(err);
      const failure = this.workflowDeliveryFailure(runId);
      if (failure === message && failure !== failureBefore) return;
      this.send({
        type: "error",
        target: { type: "task", id: String(run.taskId) },
        message: `Workflow delivery failed: ${message}`,
      });
    }
  }

  /** What the run's delivery projection currently states as its failure. */
  private workflowDeliveryFailure(runId: number): string | undefined {
    const run = getWorkflowRun(runId);
    const card = run ? workflowRunCardFor(run) : undefined;
    return card?.pullRequest?.delivery?.error;
  }

  private async onWorkflowRunControl(
    rawRunId: string,
    control: () => void | Promise<void>,
  ): Promise<void> {
    const runId = Number(rawRunId);
    const run =
      Number.isSafeInteger(runId) && runId > 0 ? getWorkflowRun(runId) : null;
    if (!run) {
      this.send({
        type: "error",
        message: `Workflow run ${JSON.stringify(rawRunId)} does not exist.`,
      });
      return;
    }
    try {
      await control();
    } catch (err) {
      this.send({
        type: "error",
        // A run has no object type of its own; its card is drawn by the Task
        // page, so the Task is where this belongs. Read BEFORE the control is
        // awaited, so it names the run that failed.
        target: { type: "task", id: String(run.taskId) },
        message: `Failed to control workflow run ${runId}: ${errorText(err)}`,
      });
    }
  }

  private async onMergeWorktree(
    worktreeId: string,
    strategy?: WorktreeMergeStrategy,
  ): Promise<void> {
    try {
      const valid =
        strategy === undefined ||
        strategy === "squash" ||
        strategy === "merge" ||
        strategy === "rebase";
      if (!valid) throw new Error("Unknown merge strategy.");
      await mergeWorktree(worktreeId, strategy);
    } catch (err) {
      this.send({
        type: "error",
        target: { type: "worktree", id: worktreeId },
        message: `Failed to merge worktree: ${errorText(err)}`,
      });
    }
  }

  private holdComments(target: CommentTarget): void {
    const key = commentTargetKey(target);
    this.openComments.delete(key);
    this.openComments.set(key, target);
    while (this.openComments.size > MAX_OPEN_COMMENT_TARGETS) {
      const oldest = this.openComments.keys().next().value;
      if (oldest) this.openComments.delete(oldest);
    }
  }

  private ownershipForComment(commentId: string) {
    const ownership = commentOwnership(commentId);
    if (!ownership) throw new Error("Unknown comment.");
    return ownership;
  }

  private async onListComments(
    target: CommentTarget,
    requestId?: string,
  ): Promise<void> {
    const key = commentTargetKey(target);
    const generation = requestId ?? randomUUID();
    this.commentListGenerations.set(key, generation);
    try {
      const message = await commentsSnapshot(target, requestId);
      if (this.commentListGenerations.get(key) !== generation) return;
      this.commentListGenerations.delete(key);
      this.holdComments(target);
      this.send(message);
    } catch (err) {
      if (this.commentListGenerations.get(key) !== generation) return;
      this.commentListGenerations.delete(key);
      this.send({
        type: "commentsSnapshot",
        target,
        threads: [],
        revisions: [],
        ...(requestId ? { requestId } : {}),
        error: `Failed to list comments: ${errorText(err)}`,
      });
    }
  }

  private async onAddComment(
    target: CommentTarget,
    body: string,
    selectors?: SelectorBundle,
  ): Promise<void> {
    try {
      this.holdComments(target);
      const result = await commentStoreFor(target).add({
        target,
        body,
        ...(selectors !== undefined ? { selectors } : {}),
      });
      for (const threadId of result.threadIds)
        rememberCommentOwnership(target, threadId);
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to add comment: ${errorText(err)}`,
        target: messageTargetForComment(target),
      });
    }
  }

  /**
   * The object a comment write names when it fails: the one the thread hangs
   * off, resolved from the thread id BEFORE the write is attempted.
   *
   * Held in a local for the catch rather than re-derived there — the ownership
   * record can be evicted while the write is in flight, and a catch that has to
   * look it up again would report an unnamed failure exactly when the store is
   * the thing that went wrong.
   */
  private async writeComment(
    threadId: string,
    describe: (message: string) => string,
    write: (
      ownership: ReturnType<Connection["ownershipForComment"]>,
    ) => Promise<unknown>,
  ): Promise<void> {
    let named: MessageTarget | undefined;
    try {
      const ownership = this.ownershipForComment(threadId);
      named = messageTargetForComment(ownership.target);
      await write(ownership);
    } catch (err) {
      this.send({
        type: "error",
        message: describe(errorText(err)),
        ...(named ? { target: named } : {}),
      });
    }
  }

  private async onReplyComment(
    threadId: string,
    body: string,
    parentId?: string,
  ): Promise<void> {
    await this.writeComment(
      threadId,
      (reason) => `Failed to reply to comment: ${reason}`,
      ({ target, threadId: rootId }) =>
        commentStoreFor(target).reply({
          target,
          threadId: rootId,
          body,
          ...(parentId ? { parentId } : {}),
        }),
    );
  }

  private async onResolveComment(
    threadId: string,
    resolved: boolean,
  ): Promise<void> {
    await this.writeComment(
      threadId,
      (reason) => `Failed to update comment: ${reason}`,
      ({ target, threadId: rootId }) =>
        commentStoreFor(target).resolve({ target, threadId: rootId, resolved }),
    );
  }

  private async onEditComment(commentId: string, body: string): Promise<void> {
    await this.writeComment(
      commentId,
      (reason) => `Failed to edit comment: ${reason}`,
      ({ target, threadId }) =>
        commentStoreFor(target).edit({ target, threadId, commentId, body }),
    );
  }

  private async onDeleteComment(
    threadId: string,
    commentId?: string,
  ): Promise<void> {
    await this.writeComment(
      threadId,
      (reason) => `Failed to delete comment: ${reason}`,
      ({ target, threadId: rootId }) =>
        commentStoreFor(target).delete({
          target,
          threadId: rootId,
          ...(commentId ? { commentId } : {}),
        }),
    );
  }

  private async onAttachComments(
    threadIds: string[],
    sessionId?: string,
    session?:
      | { kind: "existing"; sessionId: string; additionalPrompt?: string }
      | {
          kind: "new";
          harness: Harness;
          agentType?: AgentType;
          modelProvider?: string;
          modelId?: string;
          thinkingLevel?: ThinkingLevel;
          mode?: SessionMode;
          credentialProfileId?: string;
          requiresEnterprise?: boolean;
          additionalPrompt?: string;
          attachments?: PromptAttachment[];
        },
  ): Promise<void> {
    if (!threadIds.length) {
      this.send({ type: "error", message: "Select at least one comment." });
      return;
    }
    // The object the selected threads hang off, captured before the handoff so
    // the catch names it whatever happened to the ownership record meanwhile.
    // Set only once EVERY selection has resolved to that same object: a mixed or
    // unresolvable selection is explicitly not about one object, so naming the
    // first thread's would be the ambiguous target this rule exists to refuse.
    let named: MessageTarget | undefined;
    try {
      const target = this.ownershipForComment(threadIds[0]!).target;
      if (
        !threadIds.every(
          (id) =>
            commentTargetKey(this.ownershipForComment(id).target) ===
            commentTargetKey(target),
        )
      )
        throw new Error("All comments must belong to one target.");
      named = messageTargetForComment(target);
      const sessionTarget =
        session ??
        (sessionId ? { kind: "existing" as const, sessionId } : undefined);
      if (!sessionTarget) throw new Error("A session is required.");
      if (target.kind === "worktree") {
        await this.onAttachWorktreeComments(
          target.worktreeId,
          threadIds,
          sessionTarget as Parameters<
            Connection["onAttachWorktreeComments"]
          >[2],
        );
      } else {
        throw new Error("This comment target cannot be attached.");
      }
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to attach comments: ${errorText(err)}`,
        ...(named ? { target: named } : {}),
      });
    }
  }

  private async onAttachWorktreeComments(
    worktreeId: string,
    commentIds: string[],
    selection:
      | { kind: "existing"; sessionId: string; additionalPrompt?: string }
      | {
          kind: "new";
          harness: Harness;
          agentType: AgentType;
          modelProvider?: string;
          modelId?: string;
          thinkingLevel?: ThinkingLevel;
          mode?: SessionMode;
          credentialProfileId?: string;
          requiresEnterprise?: boolean;
          additionalPrompt: string;
          attachments?: PromptAttachment[];
        },
  ): Promise<void> {
    const target =
      selection.kind === "new"
        ? {
            ...selection,
            engine: handoffEngine(selection.harness, selection.modelProvider),
          }
        : selection;
    // A handoff views the session it prompts: claimed on arrival (see
    // `onAttachComments`).
    const ticket = this.claimViewRequest(
      target.kind === "existing" ? target.sessionId : undefined,
    );
    // Words of the user's own resume a stopped session as they hand them off,
    // unless a newer Stop lands first (`automaticTurnHold.ts`).
    const resumeHold =
      target.kind === "existing"
        ? captureHumanResume(target.sessionId)
        : undefined;
    try {
      const usable = await resolveUsableWorktree(worktreeId);
      if (!usable) throw new Error("That worktree is no longer available.");
      // The path is the resolver's own check, not `row.path`: a cached main
      // root it found absent was replaced by the checkout its scan chose.
      const { row, path } = usable;
      if (commentIds.length === 0)
        throw new Error("Select at least one comment.");
      // Canonical id (spawned id, or `main:<canonical projectId>`): comments and
      // edges must key off it, not the possibly-aliased client-supplied id.
      const canonicalId = row.id;
      const prompt = await buildReviewHandoffPrompt({
        worktreeId: canonicalId,
        commentIds,
      });
      if (!prompt) throw new Error("Those comments are no longer available.");

      let driver: LiveSession | undefined;
      if (target.kind === "existing") {
        // The socket is untrusted: only sessions actually linked to THIS
        // worktree may receive its comments (the review tools resolve the
        // worktree from that edge, so a mismatched target could not act on
        // them anyway).
        if (worktreeIdForSession(target.sessionId) !== canonicalId) {
          throw new Error("That session does not run in this worktree.");
        }
        assertSessionDrive(target.sessionId);
        driver = await hub.acquireById(target.sessionId);
        assertSessionDrive(target.sessionId);
        if (!driver) throw new Error("That session is not available.");
      } else {
        if (!isOrdinarilyCreatableAgentType(target.agentType))
          throw new Error(
            `The "${String(target.agentType)}" agent cannot be created.`,
          );
        if (!this.guardDeveloperWorktree(target.agentType, row)) return;
        if (target.engine.guardsPersona && !this.guardKind(target.agentType))
          return;
        driver = await target.engine.create(target, { id: canonicalId, path });
      }

      markCommentsAttached(commentIds, driver.sessionId);
      this.viewIfCurrent(ticket, driver);
      // The generic dispatcher emits the selected threads as comment events.
      const additionalPrompt = target.additionalPrompt?.trim();
      // Same split as the Knowledge handoff above: a new session takes the
      // prompt (and attachments) directly, an existing one takes it through the
      // queue so a running turn delays the comments instead of refusing them.
      void (
        target.kind === "new"
          ? promptRuntimeSession(
              driver,
              additionalPrompt ?? prompt,
              additionalPrompt
                ? {
                    contextBlock: prompt,
                    ...(target.attachments?.length
                      ? { attachments: target.attachments }
                      : {}),
                  }
                : { origin: { kind: "system", source: "worktree-review" } },
            )
          : deliverAgentHandoff({
              sessionId: driver.sessionId,
              driver,
              text: additionalPrompt ?? prompt,
              ...(additionalPrompt
                ? {
                    origin: { kind: "human" as const },
                    contextBlock: prompt,
                    visible: true,
                    ...(resumeHold ? { resume: resumeHold } : {}),
                  }
                : {
                    origin: {
                      kind: "system" as const,
                      source: "worktree-review",
                    },
                    visible: true,
                  }),
            })
      ).catch((err) =>
        this.send({
          type: "error",
          message: `Failed to send review comments: ${errorText(err)}`,
          target: { type: "session", id: driver.sessionId },
        }),
      );
      publishSessionRowsNow();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to attach comments: ${errorText(err)}`,
        target: { type: "worktree", id: worktreeId },
      });
    }
  }

  private onReorderProjects(
    orderedIds: string[],
    placements?: Array<{ id: string; parentId?: string | null }>,
  ): void {
    try {
      reorderProjects(orderedIds, placements);
    } catch (err) {
      // No target: a reorder is about the ARRANGEMENT of many projects, so no
      // one of them is the object that failed — and the collection target means
      // "the list could not be read", which is a different condition with a
      // different repair. The drag's own surface reports this one.
      this.send({
        type: "error",
        message: `Failed to reorder projects: ${errorText(err)}`,
      });
    }
  }

  private onReorderTasks(
    orderedIds: string[],
    placements?: TaskReorderPlacement[],
  ): void {
    try {
      // As with projects: an arrangement of many Tasks has no single object to
      // name, so this failure carries no target and the drag's surface says it.
      reorderTasks(orderedIds, placements, true);
      // The moved rows reach every subscriber (this connection included) as the
      // broadcast event batch; a reply carrying the list would be the snapshot
      // this model exists to remove.
      if (this.viewing) this.viewing.broadcastState();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to reorder tasks: ${errorText(err)}`,
      });
    }
  }

  private onAssignTaskProjects(updates: TaskProjectAssignmentUpdate[]): void {
    try {
      if (!Array.isArray(updates) || updates.length === 0)
        throw new Error("At least one task update is required.");
      const normalized = new Map<string, string | null>();
      for (const update of updates) {
        if (!update || typeof update.id !== "string" || !update.id.trim())
          throw new Error("Each update needs a task id.");
        const id = update.id.trim();
        const projectId =
          typeof update.projectId === "string" && update.projectId.trim()
            ? update.projectId.trim()
            : null;
        const existing = normalized.get(id);
        if (normalized.has(id) && existing !== projectId)
          throw new Error(`Conflicting project updates for task ${id}.`);
        normalized.set(id, projectId);
      }
      for (const id of normalized.keys()) {
        const item = readTask(id);
        if (!item) throw new Error(`Task not found: ${id}`);
      }
      for (const [id, projectId] of normalized.entries()) {
        updateTask(id, { projectId, actor: { kind: "user" } });
      }
      this.send({ type: "taskProjectsAssigned" });
      if (this.viewing) this.viewing.broadcastState();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to assign task projects: ${errorText(err)}`,
      });
    }
  }

  private onSaveTask(request: TaskSaveRequest, requestId?: string): void {
    try {
      // An update may omit the title entirely, which leaves the stored one
      // alone; a save that carries one must still carry a real one, and a
      // create has nothing to fall back to.
      const title = request.title?.trim();
      if (title === "" || (!request.id && !title))
        throw new Error("Title is required.");
      const shouldLinkCurrentSession = request.linkCurrentSession === true;
      const sessionRef =
        shouldLinkCurrentSession && this.viewing
          ? [
              {
                harness: this.viewing.harness,
                agentType: this.viewing.agentType,
                sessionId: this.viewing.sessionId,
              },
            ]
          : [];
      const sourceSession = shouldLinkCurrentSession ? this.viewing : undefined;
      const item = request.id
        ? updateTask(request.id, {
            ...(title !== undefined ? { title } : {}),
            ...(request.description !== undefined
              ? { description: request.description }
              : {}),
            status: normalizeTaskStatus(request.status),
            actor: { kind: "user" },
            ...(request.projectId !== undefined
              ? {
                  projectId:
                    request.projectId === "" ? null : request.projectId,
                }
              : {}),
            ...(request.ticket !== undefined ? { ticket: request.ticket } : {}),
            ...(request.externalLinks !== undefined
              ? { externalLinks: request.externalLinks }
              : {}),
            ...taskSchedulingForUpdate(request),
            clearStatusSuggestion: request.clearStatusSuggestion === true,
            ...(request.triaged !== undefined
              ? { triaged: request.triaged }
              : {}),
            ...(request.parentId !== undefined
              ? { parentId: request.parentId === "" ? null : request.parentId }
              : {}),
            ...(request.linkCurrentSession
              ? {
                  sessionRefs: mergeSessionRefs(
                    readTask(request.id)?.sessionRefs,
                    sessionRef,
                  ),
                }
              : {}),
          })
        : createTask({
            title: title ?? "",
            description: request.description ?? "",
            status: normalizeTaskStatus(request.status),
            ...(request.projectId != null
              ? { projectId: request.projectId }
              : {}),
            ...(request.ticket ? { ticket: request.ticket } : {}),
            ...(request.externalLinks !== undefined
              ? { externalLinks: request.externalLinks }
              : {}),
            ...taskSchedulingForCreate(request),
            ...(request.parentId ? { parentId: request.parentId } : {}),
            sessionRefs: sessionRef,
            // Typed here, so there is nothing to triage. Every OTHER creation
            // path (agent tools, Slack intake) is an arrival
            // and lands in the Inbox.
            triaged: true,
            source: {
              createdBy: "user",
              ...(sourceSession?.agentType !== undefined
                ? { agentType: sourceSession?.agentType }
                : {}),
              ...(sourceSession?.sessionId !== undefined
                ? { sessionId: sourceSession?.sessionId }
                : {}),
            },
          });
      // The FULL item, and only it: the detail view adopts the stored body from
      // here, and a create settles its optimistic row against it (`requestId`).
      const revision = taskRevision(item.id);
      this.send({
        type: "taskSaved",
        item,
        ...(revision !== undefined ? { revision } : {}),
        ...(requestId ? { requestId } : {}),
      });
      if (this.viewing) this.viewing.broadcastState();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to save task: ${errorText(err)}`,
        // Only an UPDATE has an object to name. A create's Task does not exist
        // yet, so naming the id the request carried (there is none) or the one
        // it would have got (unknown) would both be inventions; that failure
        // belongs to the control that was refused.
        ...(request.id
          ? { target: { type: "task" as const, id: request.id } }
          : {}),
      });
    }
  }

  private onArchiveTask(id: string, archived: boolean): void {
    try {
      if (archived) archiveTask(id, { kind: "user" });
      else unarchiveTask(id, { kind: "user" });
      if (this.viewing) this.viewing.broadcastState();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to ${archived ? "archive" : "restore"} task: ${errorText(err)}`,
        target: { type: "task", id },
      });
    }
  }

  private onDeleteTask(id: string): void {
    try {
      deleteTask(id);
      if (this.viewing) this.viewing.broadcastState();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to delete task: ${errorText(err)}`,
        target: { type: "task", id },
      });
    }
  }

  private onGetTask(id: string, requestId: string): void {
    try {
      const item = readTask(id);
      const revision = item ? taskRevision(id) : undefined;
      this.send({
        type: "taskDetail",
        id,
        item,
        ...(revision !== undefined ? { revision } : {}),
        requestId,
      });
    } catch (err) {
      this.send({
        type: "taskDetail",
        id,
        item: null,
        requestId,
        error: `Failed to load Task: ${errorText(err)}`,
      });
    }
  }

  /**
   * Record that this session was started from a Task (origin link + metadata)
   * and return the Task AS IT NOW STANDS — after the `doing` nudge below.
   *
   * The caller builds the context attachment from what comes back, so the
   * injected status can never contradict the stored one: building it from a
   * pre-nudge read is what used to open a Task-attached session on a stale
   * `Status: todo`.
   */
  private taskListItems(request: TaskListRequest): TaskSummary[] {
    const session =
      request.sessionId && this.viewing
        ? { kind: this.viewing.kind, sessionId: request.sessionId }
        : undefined;
    const projectIdValue = cleanOptional(request.projectId);
    const queryValue = cleanOptional(request.query);
    return listTasks({
      ...(request.status !== undefined ? { status: request.status } : {}),
      ...(projectIdValue !== undefined ? { projectId: projectIdValue } : {}),
      ...(request.priority !== undefined ? { priority: request.priority } : {}),
      ...(request.due !== undefined ? { due: request.due } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(queryValue !== undefined ? { query: queryValue } : {}),
      includeArchived: Boolean(request.includeArchived),
    });
  }

  /**
   * Approve/reject a pending approval card. The action executes server-side in
   * the store; then the decision is handed to the agent as a hidden outcome
   * prompt (mirrors the question flow). A session that is mid-turn behind a
   * provider that cannot be steered does not lose it: `agentHandoffs.ts` queues
   * the handoff and delivers it on that session's next idle edge.
   */
  private async onResolveApproval(
    approvalId: string,
    decision: import("@assistant/shared").ApprovalDecision,
    edits: import("@assistant/shared").ApprovalResolutionEdits | undefined,
    forSession: boolean,
    grantInheritable: boolean,
  ): Promise<void> {
    try {
      const current = approvalForId(approvalId);
      if (current && !this.guardSessionDrive(current.sessionId)) return;
      const { card, outcomePrompt } = await resolveApproval(
        approvalId,
        decision,
        edits,
        { forSession, grantInheritable },
      );
      if (outcomePrompt)
        this.handOffApprovalDecision(card.sessionId, outcomePrompt);
    } catch (err) {
      // A reconnecting/stale client may re-submit a decision for a card the
      // server already resolved. Re-send its authoritative state so the card
      // leaves "pending" and its local button spinner can recover.
      const current = approvalForId(approvalId);
      if (current)
        this.send({
          type: "approvalUpdate",
          sessionId: current.sessionId,
          approval: current,
        });
      this.send({
        type: "error",
        // Named where the card is still readable; a card the server no longer
        // knows leaves nothing unambiguous to name, so it names nothing.
        ...(current
          ? { target: { type: "session" as const, id: current.sessionId } }
          : {}),
        message: `Failed to resolve approval: ${errorText(err)}`,
      });
    }
  }

  /** Reject the listed waiting cards, and tell the agent once for all of them. */
  private async onRejectApprovals(
    sessionId: string,
    approvalIds: string[],
  ): Promise<void> {
    const { outcomePrompt, error } = await rejectApprovals(
      sessionId,
      approvalIds,
    );
    if (outcomePrompt) this.handOffApprovalDecision(sessionId, outcomePrompt);
    if (error !== undefined)
      this.send({
        type: "error",
        target: { type: "session", id: sessionId },
        message: `Failed to reject every approval: ${errorText(error)}`,
      });
  }

  /** Tell the cards' own session, which may not be the viewed one, what the user decided. */
  private handOffApprovalDecision(sessionId: string, text: string): void {
    const live = this.viewing;
    const driver =
      live && live.sessionId === sessionId
        ? this.asRuntimePromptDriver(live)
        : undefined;
    void deliverAgentHandoff({
      sessionId,
      text,
      origin: { kind: "system", source: "approval-decision" },
      ...(driver ? { driver } : {}),
    }).catch((err) =>
      this.send({
        type: "error",
        target: { type: "session", id: sessionId },
        message: `Failed to notify the agent of the approval decision: ${errorText(err)}`,
      }),
    );
  }

  /**
   * Answer a `choosing-task` pull-request card's disambiguation prompt: draft
   * and create the pull request against the chosen Task (or none), then hand
   * the outcome back as a hidden prompt — queued behind a running turn when it
   * has to be, exactly like {@link onResolveApproval}.
   */
  private async onResolvePullRequestCardTask(
    cardId: string,
    taskId: string | null,
  ): Promise<void> {
    try {
      const before = pullRequestCardById(cardId);
      if (!before)
        throw new Error("Pull request card not found or already resolved.");
      if (before.status !== "choosing-task")
        throw new Error(`This pull request card is already ${before.status}.`);
      if (!this.guardSessionDrive(before.sessionId)) return;
      const updated = await finalizePullRequestCard(cardId, taskId);
      const live = this.viewing;
      const driver =
        live && live.sessionId === updated.sessionId
          ? this.asRuntimePromptDriver(live)
          : undefined;
      void deliverAgentHandoff({
        sessionId: updated.sessionId,
        text: pullRequestOutcomePrompt(updated),
        origin: { kind: "system", source: "pull-request-task-decision" },
        ...(driver ? { driver } : {}),
      }).catch((err) =>
        this.send({
          type: "error",
          // The card's own session, resolved before the prompt was issued —
          // the same shape as the approval-decision notify above, and nothing
          // else records this failure.
          target: { type: "session", id: updated.sessionId },
          message: `Failed to notify the agent of the pull request outcome: ${errorText(err)}`,
        }),
      );
    } catch (err) {
      // A reconnecting/stale client may re-submit a decision for a card the
      // server already resolved; re-send its authoritative state so the local
      // button spinner can recover.
      //
      // The send below STAYS, unlike the one in `onPullRequestCardAction`: a
      // creation failure never reaches here (`finalizePullRequestCard` returns
      // a `failed` card with `error` on it), so everything that does is a
      // stale-resubmit refusal that writes nothing to the card. This send is
      // their only report.
      const current = pullRequestCardById(cardId);
      if (current)
        this.send({
          type: "pullRequestCardUpdate",
          sessionId: current.sessionId,
          card: current,
        });
      this.send({
        type: "error",
        message: `Failed to create the pull request: ${errorText(err)}`,
      });
    }
  }

  /**
   * Run one of a live pull-request card's actions (merge, update-with-main,
   * cleanup, mark the linked Task done). The action itself, with its refusals
   * and its ordering, lives in `pullRequestActions.ts`; this layer only decides
   * WHERE a resulting agent prompt goes.
   *
   * The conflict handoff targets the CARD's session rather than the viewed one:
   * the rebase was asked for on that session's work, so the prompt belongs
   * there even if the user has since switched tabs. Its outcome — accepted or
   * refused — is written back onto the card, because that is the copy the user
   * still has tomorrow.
   */
  private async onPullRequestCardAction(
    cardId: string,
    action: import("@assistant/shared").PullRequestCardAction,
    options: import("@assistant/shared").PullRequestCardActionOptions,
  ): Promise<void> {
    try {
      const { card, agentPrompt, actionToken } = await runPullRequestCardAction(
        cardId,
        action,
        options,
      );
      if (!agentPrompt) return;
      // Every outcome of the handoff is written back to the CARD, not only to
      // this socket: a session that cannot be reached or a rejected prompt
      // would otherwise leave a durable card claiming the agent took the
      // rebase, with the truth in a toast the user may never see.
      //
      // The action's own token correlates that late write with the action it
      // belongs to. Success lands on the prompt receipt's APPEND,
      // not when the turn ends minutes later, and an outcome for an action the
      // card has since moved past is dropped rather than overwriting the newer
      // one.
      // The card IS the home, so this says nothing else: `actionError` on a
      // broadcast, persisted card is an in-place condition found by going to the
      // object, on screen or not (`docs/messaging.md`), and it survives a reload
      // in a way a composer note or a toast does not. A second copy would also
      // be the worse-written one — the card's reason names both branches.
      const fail = (reason: string) => {
        recordRebaseHandoff(card.id, { ok: false, reason }, actionToken);
      };
      let driver: LiveSession | undefined;
      try {
        assertSessionDrive(card.sessionId);
        driver = await hub.acquireById(card.sessionId);
        assertSessionDrive(card.sessionId);
      } catch (err) {
        fail(errorText(err));
        return;
      }
      if (!driver) {
        fail("that session is not available.");
        return;
      }
      // No separate worktree probe here: `promptRuntimeSession` runs the same
      // check at the run boundary and REJECTS, which routes through `fail`
      // below — one code path, and no way for a throwing probe to skip the
      // durable record.
      //
      // A session that is mid-turn does not refuse the rebase, it waits for it
      // (`agentHandoffs.ts`); the card records the handoff when the prompt is
      // appended, whether that happens now or at the next idle edge.
      void deliverAgentHandoff({
        sessionId: card.sessionId,
        driver,
        text: agentPrompt,
        origin: { kind: "system", source: "pull-request-rebase" },
        visible: true,
        // The CARD is told what became of this, by the handler registered
        // beside `recordRebaseHandoff` — durably, because a queued rebase may
        // land after a restart and a card still offering an action the agent is
        // already carrying out invites a second click.
        outcomeRef: {
          kind: PULL_REQUEST_REBASE_OUTCOME,
          id: card.id,
          token: actionToken,
        },
      }).catch((err) => fail(errorText(err)));
    } catch (err) {
      // The card already carries the failure (`actionError`) and was broadcast;
      // re-send its authoritative state so a stale client's local spinner
      // recovers. That card is the failure's home, so nothing is said beside it.
      const current = pullRequestCardById(cardId);
      if (current) {
        this.send({
          type: "pullRequestCardUpdate",
          sessionId: current.sessionId,
          card: current,
        });
        return;
      }
      // No card left to render it and no id to name: this is the one shape that
      // has to be said bare, and it belongs to the known divergence rather than
      // to a home it does not have.
      this.send({
        type: "error",
        message: `Pull request ${action} failed: ${errorText(err)}`,
      });
    }
  }

  /**
   * Run a slash command. Slash commands are a UNIVERSAL concept: they are always
   * intercepted and handled here (never forwarded to the model), independent of
   * the session's harness/provider. Applicability is validated against the
   * command registry (agentType + harness); inapplicable commands surface a clear
   * error rather than being sent on as a prompt.
   */
  private async onRunSlashCommand(
    name: string,
    rawArgs: string,
  ): Promise<void> {
    // Captured BEFORE the runner is awaited: `this.viewing` is mutable, and
    // /commit, /push and /pr take long enough for the user to switch sessions
    // underneath them. Reading it in the catch would name whichever session is
    // in view when the failure lands, and a failure rendered above the WRONG
    // session's composer is worse than one with no object at all.
    const commandSessionId = this.viewing?.sessionId;
    try {
      // Nothing in view is a stale or foreign client and is told so; a reader
      // who navigated away mid-command is not, which is why that case is the
      // silent one below.
      if (!this.viewing) throw new Error("No active session for this command.");
      // A host command opens a synthetic TURN in the session, so it needs the
      // harness a storage-backed view has not opened yet — and it runs against
      // the session it was ISSUED against, or not at all: a reader who
      // navigated away while that harness opened is not running /commit here.
      await this.withViewedSession(async (viewing) => {
        // Same hazard as an ordinary prompt: /commit, /push, /pr and /compact
        // act on the session's cwd. /pr chains /commit and /push through this
        // same runner seam (Task 325), so it is covered here too, not just
        // incidentally. A context-only command is exempt — see the set.
        // Decided from the command's own Worker check; a Worker failure
        // rejects into the failure below.
        if (
          !CONTEXT_ONLY_SLASH_COMMANDS.has(name) &&
          (await checkSessionCheckoutRefused(viewing.sessionId, (err) =>
            console.warn("Failed to check session worktree:", errorText(err)),
          ))
        ) {
          this.sendMissingWorktree();
          return;
        }

        if (!this.guardSessionDrive(viewing.sessionId)) return;
        const cmd = findSlashCommand(name);
        if (!cmd) throw new Error(`Unknown slash command: /${name}`);
        // Client-executed commands (e.g. /review) are handled entirely in the
        // web app; a dispatch that reaches here is a stale or foreign client.
        if (cmd.execution === "client") {
          throw new Error(`/${name} runs in the web app, not on the server.`);
        }
        if (!slashCommandApplies(cmd, viewing.agentType, viewing.harness)) {
          throw new Error(`/${name} is not available for this session.`);
        }

        // Host-driven commands share one harness-neutral runner inventory. The
        // viewed pi/Claude session IS the SyntheticToolHost; `/pr` chains three
        // separate synthetic turns through that same seam.
        const runner = hostSlashCommandRunner(name);
        if (!runner)
          throw new Error(`/${name} is not available for this session.`);
        await runner(viewing, rawArgs);
      });
    } catch (err) {
      const setupFinished = err instanceof SetupFinishedError;
      this.send({
        type: "error",
        message: setupFinished
          ? errorText(err)
          : `Failed to run /${name}: ${errorText(err)}`,
        ...(commandSessionId
          ? { target: { type: "session" as const, id: commandSessionId } }
          : {}),
        ...(setupFinished ? { setupFinished: true as const } : {}),
      });
    }
  }

  /**
   * The user closes a request the session sent from its sent card: the same
   * withdraw the requester's own `session_send_prompt` row makes.
   */
  private onWithdrawPeerRequest(sessionId: string, key: string): void {
    const target = { type: "session" as const, id: sessionId };
    if (!this.resolveSessionRef(sessionId)) {
      this.send({ type: "error", message: "Unknown session.", target });
      return;
    }
    try {
      withdrawPeerRequestByUser(sessionId, key);
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to withdraw the request: ${errorText(err)}`,
        target,
      });
    }
  }

  /**
   * The user's own queue for one session (`promptQueue.ts`), and the peer
   * prompts waiting beside it (`peerPrompt.ts`). Addressed by id, not by the
   * view, so a phone and a desktop edit the same queue; the permanent
   * Assistant has its own intake queue and takes none of these.
   */
  private async onPromptQueueCommand(msg: PromptQueueCommand): Promise<void> {
    const { sessionId } = msg;
    const target = { type: "session" as const, id: sessionId };
    if (!this.resolveSessionRef(sessionId)) {
      this.send({ type: "error", message: "Unknown session.", target });
      return;
    }
    if (
      msg.type === "queuePrompt" ||
      msg.type === "sendQueuedPromptNow" ||
      msg.type === "resumePromptQueue" ||
      msg.type === "sendQueuedPeerPromptNow" ||
      msg.type === "recoverBackgroundUpdates"
    ) {
      if (!this.guardSessionDrive(sessionId)) return;
    }
    // Background updates a turn did not finish handling belong to any
    // session, the permanent Assistant's included.
    if (msg.type === "recoverBackgroundUpdates") {
      const refused = await requestBackgroundRecovery(sessionId, msg.items);
      if (refused) this.send({ type: "error", message: refused, target });
      return;
    }
    if (msg.type === "dismissBackgroundUpdates") {
      dismissBackgroundHandling(sessionId, msg.items);
      return;
    }
    if (isPermanentAssistantSession(sessionId)) {
      // It has no draft queue, but a Stop holds it like any session, and
      // Resume is the one queue command that means something there.
      if (msg.type === "resumePromptQueue") {
        resumeAutomaticTurns(sessionId);
        return;
      }
      this.send({
        type: "error",
        message: "The Assistant queues messages on its own.",
        target,
      });
      return;
    }
    try {
      switch (msg.type) {
        case "queuePrompt":
          return queuePrompt(sessionId, {
            text: msg.text,
            ...(msg.attachments?.length
              ? { attachments: msg.attachments }
              : {}),
            ...(msg.command ? { command: msg.command } : {}),
          });
        case "updateQueuedPrompt":
          return updateQueuedPrompt(sessionId, msg.id, msg.text);
        case "removeQueuedPrompt":
          return removeQueuedPrompt(sessionId, msg.id);
        case "moveQueuedPrompt":
          return moveQueuedPrompt(sessionId, msg.id, msg.toIndex);
        case "clearPromptQueue":
          return clearPromptQueue(sessionId);
        case "sendQueuedPromptNow":
          return await sendQueuedPromptNow(sessionId, msg.id);
        case "resumePromptQueue":
          return resumePromptQueue(sessionId);
        case "sendQueuedPeerPromptNow":
          return await sendQueuedPeerPromptNow(sessionId, msg.id);
        case "withdrawQueuedPeerPrompt":
          return withdrawQueuedPeerPrompt(sessionId, msg.id);
      }
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to update the queue: ${errorText(err)}`,
        target,
      });
    }
  }

  /**
   * Put back or Discard of a held input. Answered to this request alone
   * (`heldInputAnswer`): the row that asked settles from it, and a refusal is
   * that row's, never the session's failure (`docs/messaging.md`).
   */
  private onRemoveHeldInput(
    msg: Extract<ClientMessage, { type: "removeHeldInput" }>,
  ): void {
    const { sessionId, id, requestId } = msg;
    const answer = {
      type: "heldInputAnswer" as const,
      requestId,
      sessionId,
      id,
    };
    try {
      if (!this.resolveSessionRef(sessionId))
        throw new Error("Unknown session.");
      removeHeldInput(sessionId, id);
      this.send(answer);
    } catch (err) {
      this.send({ ...answer, error: errorText(err) });
    }
  }

  private async onAcceptCommitDryRun(entryId: string): Promise<void> {
    // The dry-run card is accepted INTO the session, so it needs the harness;
    // only pi produces dry-run cards.
    return this.withViewedSession(async (driver) => {
      // Named from the driver this ran against, not from `this.viewing`: the
      // accept runs a commit, which is long enough for the user to switch
      // sessions underneath it, and the failure belongs to THIS session.
      if (!isLiveSession(driver) || !driver.acceptCommitDryRun) return;
      try {
        await driver.acceptCommitDryRun(entryId);
      } catch (err) {
        this.send({
          type: "error",
          target: { type: "session" as const, id: driver.sessionId },
          message: `Failed to accept dry-run commit: ${errorText(err)}`,
        });
      }
    });
  }

  /**
   * Record the user's answers and resume the session with them.
   *
   * Answering used to be REFUSED while the session was running behind a
   * provider that cannot be steered ("stop the response or wait"), which asked
   * the user to babysit a panel they had already filled in. The answers are
   * recorded either way now, and the resume they produce is a handoff like any
   * other: delivered mid-turn where the provider takes it, queued for the next
   * idle edge where it does not.
   */
  private async onRespondToQuestion(
    response: AgentQuestionResponse,
  ): Promise<void> {
    const id = this.viewing?.sessionId;
    const ticket = this.viewRequestSeq;
    const refuse = (message: string) =>
      this.send({
        type: "error",
        message,
        ...(id ? { target: { type: "session", id } } : {}),
      });
    try {
      if (!id) throw new Error("No active session for question response.");
      // An unavailable owner can already explain why the open returned no
      // driver. Keep that reason without also sending the generic open error.
      let openRefusal: string | undefined;
      const driver = await this.ensureViewingDriver((message) => {
        openRefusal = message;
      });
      if (openRefusal) return refuse(openRefusal);
      if (!this.guardSessionDrive(id, refuse)) return;
      const viewing = this.viewing;
      if (!this.viewRequestIsCurrent(ticket) || viewing?.sessionId !== id)
        throw new Error(
          "The viewed session changed before the answer could be submitted.",
        );
      if (!driver) throw new Error("Active session cannot be prompted.");
      const { resumePrompt } = submitAgentQuestionResponse(id, response);
      viewing.broadcastState();
      if (resumePrompt) {
        void deliverAgentHandoff({
          sessionId: id,
          driver,
          text: resumePrompt,
          origin: { kind: "system", source: "agent-question-response" },
        }).catch((err) =>
          this.send({
            type: "error",
            // `id` is the session the answers were submitted to, captured
            // above; the resume settles long after the user may have moved on.
            target: { type: "session", id },
            message: `Failed to resume session with answers: ${errorText(err)}`,
          }),
        );
      }
    } catch (err) {
      refuse(`Failed to submit question responses: ${errorText(err)}`);
    }
  }

  /* ------------------------------- Schedules ------------------------------- */

  /**
   * The user's Schedule writes (`docs/schedules.md`, Web). An edit and an
   * on/off answer with ONE authoritative Schedule before `handle()` settles;
   * no write replies with the collection, whose rows travel as state events.
   * A refusal names the Schedule.
   *
   * Every error here leaves `requestId` OFF on purpose: `send` stamps the
   * scope's id onto it, and only an unstamped error marks the scope failed,
   * which is what keeps `handle()` from also sending `mutationSettled`. Setting
   * the id here would settle a refused write (`scheduleUserConnection.test.ts`
   * asserts both the stamp and the missing settle).
   */
  private async onUpdateSchedule(
    id: string,
    patch: ScheduleUserPatch,
    requestId: string,
  ): Promise<void> {
    try {
      this.sendScheduleSaved(await updateScheduleAsUser(id, patch), requestId);
    } catch (err) {
      this.sendScheduleRefusal("update", id, err);
    }
  }

  private onSetScheduleEnabled(
    id: string,
    enabled: boolean,
    requestId: string,
  ): void {
    try {
      this.sendScheduleSaved(setScheduleEnabledAsUser(id, enabled), requestId);
    } catch (err) {
      this.sendScheduleRefusal("switch", id, err);
    }
  }

  private onDeleteSchedule(id: string): void {
    try {
      deleteScheduleAsUser(id);
    } catch (err) {
      this.sendScheduleRefusal("delete", id, err);
    }
  }

  /**
   * Pause all settles only once its save has completed: `handle()` awaits this.
   * A failure is stamped with the request alone, by `send` as above; a
   * `{ type: "schedule" }` target would name the collection's list failure,
   * which this is not.
   */
  private async onSetSchedulesPaused(paused: boolean): Promise<void> {
    try {
      await setSchedulesPausedAsUser(paused);
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Schedules settings", err),
      });
    }
  }

  /** A read outside the live projection; a failure answers in `error`. */
  private onGetScheduleHistory(id: string, requestId: string): void {
    try {
      this.send({
        type: "scheduleHistory",
        id,
        requestId,
        ...scheduleHistoryForUser(id),
      });
    } catch (err) {
      this.send({
        type: "scheduleHistory",
        id,
        requestId,
        items: null,
        error: errorText(err),
      });
    }
  }

  private sendScheduleSaved(
    saved: { item: ScheduleSummary; revision: number },
    requestId: string,
  ): void {
    this.send({ type: "scheduleSaved", ...saved, requestId });
  }

  private sendScheduleRefusal(
    verb: "update" | "switch" | "delete",
    id: string,
    err: unknown,
  ): void {
    this.send({
      type: "error",
      message: `Failed to ${verb} Schedule: ${errorText(err)}`,
      target: { type: "schedule", id },
    });
  }

  /**
   * The Settings page's path-addressed save (Task-1657): only what its action
   * changes, applied to the settings current when the save runs. The patch is
   * built and handed to `saveSettings` in one step, so a local save persists
   * against the values it was built from; a queued one rebuilds itself.
   */
  private async onWriteSettings(writes: SettingsWrite[]): Promise<void> {
    try {
      // App sections only: one unreadable integration file never blocks it.
      await saveSettings(
        settingsPatchForWrites(writes, getAppSections(), { settingsUi: true }),
      );
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save settings", err),
      });
    }
  }

  /**
   * A gateway settings action (Task-1652 PR3): `handle` settles its
   * `requestId`, and a failure is the one `error` it stamps. A refusal with
   * fixed text shows as it is; anything else as a failed save, with only its
   * code logged.
   */
  private async onGatewaySettingsAction(
    run: () => Promise<void>,
  ): Promise<void> {
    try {
      await run();
    } catch (err) {
      // Only a code: the internal text may name a setting's value.
      if (!(err instanceof SettingsActionError))
        console.warn(
          `[gateway-settings] a settings action failed (${(err as NodeJS.ErrnoException | undefined)?.code ?? "error"})`,
        );
      this.send({
        type: "error",
        message:
          err instanceof SettingsActionError
            ? err.message
            : "Failed to save settings",
      });
    }
  }

  /** The settings, with gateway client mode's sources when linked. */
  private sendSettings(settings: AppSettings): void {
    this.send({ type: "settings", settings, ...sharedSettingsProjection() });
  }

  modelsChanged(): void {
    this.send({ type: "models", models: pickerModels(this.settings()) });
  }

  /** Any settings write, from any client or agent, lands here for every connection. */
  settingsChanged(change: SettingsChange): void {
    const settings = this.settings();
    this.sendSettings(settings);
    if (change.sections.includes("claudeSdk"))
      this.send({ type: "models", models: pickerModels(settings) });
    // Availability depends on the settings just saved (`modelId` selects among
    // installed models), so recompute it — otherwise the Settings health line
    // and the mic button's reason keep reporting the pre-save answer until the
    // next reconnect.
    if (
      change.sections.includes("speechToText") ||
      change.sections.includes("speechConversation") ||
      change.sections.includes("speechSynthesis")
    )
      this.send({
        type: "speechToTextStatus",
        status: {
          ...describeSttAvailability(settings.speechToText),
          tts: describeTtsAvailability(),
          conversation: describeConversationAvailability(
            settings.speechConversation,
          ),
        },
      });
  }

  private async onUpdateJiraSettings(patch: JiraSettingsPatch): Promise<void> {
    try {
      await saveSettings({ jira: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Jira settings", err),
      });
    }
  }

  private async onSaveAndTestJiraSettings(
    patch: JiraSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ jira: patch });
      this.send({
        type: "jiraStatus",
        status: await testJiraSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save/test Jira settings", err),
      });
    }
  }

  private async onTestJiraSettings(): Promise<void> {
    try {
      this.send({
        type: "jiraStatus",
        status: await testJiraSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to test Jira settings: ${errorText(err)}`,
      });
    }
  }

  private async onUpdateConfluenceSettings(
    patch: ConfluenceSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ confluence: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Confluence settings", err),
      });
    }
  }

  private async onSaveAndTestConfluenceSettings(
    patch: ConfluenceSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ confluence: patch });
      this.send({
        type: "confluenceStatus",
        status: await testConfluenceSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText(
          "Failed to save/test Confluence settings",
          err,
        ),
      });
    }
  }

  private async onTestConfluenceSettings(): Promise<void> {
    try {
      this.send({
        type: "confluenceStatus",
        status: await testConfluenceSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to test Confluence settings: ${errorText(err)}`,
      });
    }
  }

  private async onUpdateTempoSettings(
    patch: TempoSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ tempo: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Tempo settings", err),
      });
    }
  }

  private async onSaveAndTestTempoSettings(
    patch: TempoSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ tempo: patch });
      this.send({
        type: "tempoStatus",
        status: await testTempoSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save/test Tempo settings", err),
      });
    }
  }

  private async onTestTempoSettings(): Promise<void> {
    try {
      this.send({
        type: "tempoStatus",
        status: await testTempoSettings(),
        settings: this.settings(),
      });
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to test Tempo settings: ${errorText(err)}`,
      });
    }
  }

  private async onUpdateGoogleSettings(
    patch: GoogleSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ google: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText(
          "Failed to save Google Workspace settings",
          err,
        ),
      });
    }
  }

  private async onSaveAndTestGoogleSettings(
    patch: GoogleSettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "google",
        async () => {
          await saveSettings({ google: patch });
          return testGoogleSettings();
        },
        {
          clientMode: remoteIntegrationPort() !== undefined,
          settings: () => this.settings(),
          failure: "Failed to save/test Google Workspace settings",
          checkId,
        },
      ),
    );
  }

  private async onTestGoogleSettings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("google", testGoogleSettings, {
        clientMode: remoteIntegrationPort() !== undefined,
        settings: () => this.settings(),
        failure: "Failed to test Google Workspace settings",
        checkId,
      }),
    );
  }

  private async onUpdateSlackSettings(
    patch: SlackSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ slack: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Slack settings", err),
      });
    }
  }

  private async onSaveAndTestSlackSettings(
    patch: SlackSettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "slack",
        async () => {
          await saveSettings({ slack: patch });
          return testSlackSettings();
        },
        {
          clientMode: remoteIntegrationPort() !== undefined,
          settings: getSettings,
          failure: "Failed to save/test Slack settings",
          checkId,
        },
      ),
    );
  }

  private async onTestSlackSettings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("slack", testSlackSettings, {
        clientMode: remoteIntegrationPort() !== undefined,
        settings: getSettings,
        failure: "Failed to test Slack settings",
        checkId,
      }),
    );
  }

  private async onUpdateBraveSettings(
    patch: BraveSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ brave: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save web search settings", err),
      });
    }
  }

  private async onSaveAndTestBraveSettings(
    patch: BraveSettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "brave",
        async () => {
          await saveSettings({ brave: patch });
          return testBraveSettings();
        },
        {
          clientMode: settingsCheckClientMode("brave"),
          settings: getSettings,
          failure: "Failed to save/test web search settings",
          checkId,
        },
      ),
    );
  }

  private async onTestBraveSettings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("brave", testBraveSettings, {
        clientMode: settingsCheckClientMode("brave"),
        settings: getSettings,
        failure: "Failed to test web search settings",
        checkId,
      }),
    );
  }

  private async onUpdateContext7Settings(
    patch: Context7SettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ context7: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Context7 settings", err),
      });
    }
  }

  private async onSaveAndTestContext7Settings(
    patch: Context7SettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "context7",
        async () => {
          await saveSettings({ context7: patch });
          return testContext7Settings();
        },
        {
          clientMode: settingsCheckClientMode("context7"),
          settings: getSettings,
          failure: "Failed to save/test Context7 settings",
          checkId,
        },
      ),
    );
  }

  private async onTestContext7Settings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("context7", testContext7Settings, {
        clientMode: settingsCheckClientMode("context7"),
        settings: getSettings,
        failure: "Failed to test Context7 settings",
        checkId,
      }),
    );
  }

  private async onUpdateGithubSettings(
    patch: GithubSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ github: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save GitHub settings", err),
      });
    }
  }

  private async onSaveAndTestGithubSettings(
    patch: GithubSettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "github",
        async () => {
          // Saving settles the package proxy first, so the status line
          // reports its real state.
          await saveSettings({ github: patch });
          return testGithubSettings();
        },
        {
          clientMode: githubGatewayCoverage() !== null,
          settings: getSettings,
          failure: "Failed to save/test GitHub settings",
          checkId,
        },
      ),
    );
  }

  private async onTestGithubSettings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("github", () => testGithubSettings(), {
        clientMode: githubGatewayCoverage() !== null,
        settings: getSettings,
        failure: "Failed to test GitHub settings",
        checkId,
      }),
    );
  }

  private async onUpdateForgejoSettings(
    patch: ForgejoSettingsPatch,
  ): Promise<void> {
    try {
      await saveSettings({ forgejo: patch });
    } catch (err) {
      this.send({
        type: "error",
        message: saveFailureText("Failed to save Forgejo settings", err),
      });
    }
  }

  private async onSaveAndTestForgejoSettings(
    patch: ForgejoSettingsPatch,
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply(
        "forgejo",
        async () => {
          await saveSettings({ forgejo: patch });
          return testForgejoSettings();
        },
        {
          clientMode: settingsCheckClientMode("forgejo"),
          settings: getSettings,
          failure: "Failed to save/test Forgejo settings",
          checkId,
        },
      ),
    );
  }

  private async onTestForgejoSettings(
    checkId: number | undefined,
  ): Promise<void> {
    this.send(
      await settingsStatusReply("forgejo", testForgejoSettings, {
        clientMode: settingsCheckClientMode("forgejo"),
        settings: getSettings,
        failure: "Failed to test Forgejo settings",
        checkId,
      }),
    );
  }

  private async onRefreshModels(requestId: string): Promise<void> {
    try {
      const { error } = await refreshAllModels();
      const models = pickerModels();
      this.send({ type: "models", models, requestId });
      // The refreshed list is the receipt; only a broken models.json or an
      // account whose catalog could not be fetched is worth saying out loud,
      // and that is a CONDITION rather than an outcome.
      if (error)
        this.send({
          type: "notice",
          severity: "warning",
          message: `Reloaded ${models.length} available models, but a provider catalog has an error: ${error}`,
        });
    } catch (err) {
      // The reply is what retires the client's busy state, so it goes out even
      // when the refresh threw — with the list the client already had.
      this.send({ type: "models", models: pickerModels(), requestId });
      this.send({
        type: "error",
        message: `Failed to refresh models: ${errorText(err)}`,
      });
    }
  }

  /**
   * `setModel` / `setThinkingLevel` serve a session that has not started (a
   * draft on the server). A started session's change is a pending selection
   * (`setPendingRuntime`); refused here with the reason, targeted at it.
   */
  private refuseStartedRuntimeConfig(): boolean {
    const sessionId = this.viewing?.sessionId;
    if (!sessionId) return false;
    if (!this.guardSessionDrive(sessionId)) return true;
    if ((sessionStore.get(sessionId)?.messageCount ?? 0) === 0) return false;
    this.send({
      type: "error",
      target: { type: "session", id: sessionId },
      message:
        "This session has started: change its model or effort in the Runtime section, from its next turn.",
    });
    return true;
  }

  private async onSetModel(provider: string, id: string): Promise<void> {
    const unavailable = unavailableHarnessReason(undefined, provider);
    if (unavailable) {
      this.applySessionConfig(() => {
        throw new Error(unavailable);
      });
      return;
    }
    if (this.refuseStartedRuntimeConfig()) return;
    // Route model changes through the runtime view (the pi adapter resolves the
    // model via the profile registry; the claude-sdk adapter takes the alias).
    // The harness owns the selection, so a storage-backed view opens it first.
    return this.withViewedSession((_driver, view) => {
      if (view) this.applySessionConfig(() => view.setModel({ provider, id }));
    });
  }

  /**
   * Apply a session-config change (`setModel`, `setReasoning`) and report its
   * refusal to the user. Both seams answer synchronously on one adapter and
   * with a promise on another, so a bare try/catch would miss half the
   * refusals — and the missed rejection is not merely lost: unhandled, it
   * reaches `index.ts`'s `uncaughtException` guard and exits the process.
   *
   * That is not hypothetical. `PiAdapter.setModel` throws for a model the
   * profile registry cannot resolve, inside the async `LiveRuntimeSession.setModel`,
   * so picking an unavailable model in a pi session took the whole server down
   * instead of drawing "model is not available" on that session's picker.
   */
  private applySessionConfig(apply: () => void | PromiseLike<void>): void {
    // Read before the call, and nothing here awaits before `report` closes over
    // it: the refusal is about the session whose picker was used, not whichever
    // is in view when it lands.
    const sessionId = this.viewing?.sessionId;
    const report = (err: unknown): void => {
      this.send({
        type: "error",
        ...(sessionId
          ? { target: { type: "session" as const, id: sessionId } }
          : {}),
        message: errorText(err),
      });
    };
    try {
      // Duck-typed, not `instanceof Promise`: the declared return is the seam's
      // CONTRACT, not a guarantee about the object — a thenable that is not a
      // native Promise (another realm, a wrapped SDK client) would slip past an
      // identity check and float again, which is the crash this exists to stop.
      const settled: unknown = apply();
      if (isThenable(settled)) settled.then(undefined, report);
    } catch (err) {
      report(err);
    }
  }

  /**
   * Switch the viewed session between Build and Plan. The mode is a HARNESS
   * capability, not a runtime-adapter one (it is the next turn's tool policy),
   * so it goes straight to the live harness session rather than through
   * `runtimeView.setReasoning`'s config seam.
   */
  private async onSetSessionMode(mode: SessionMode): Promise<void> {
    if (!SESSION_MODES.includes(mode)) {
      this.send({ type: "error", message: `Unknown session mode "${mode}".` });
      return;
    }
    // Mode is the next turn's tool policy, which only the harness can hold.
    return this.withViewedSession(async (driver) => {
      const session = isLiveSession(driver) ? driver : undefined;
      if (!session) return;
      try {
        await session.setMode(mode);
      } catch (err) {
        this.send({
          type: "error",
          target: { type: "session", id: session.sessionId },
          message: errorText(err),
        });
      }
    });
  }

  /** Narrow a resolved driver to one that can be prompted through the runtime. */
  private asRuntimePromptDriver(
    view: HarnessDriver | undefined,
  ): LiveSession | undefined {
    return isLiveSession(view) ? view : undefined;
  }

  private async onNewSession(
    agentType: AgentType,
    selectedModel?: { provider: string; id: string },
    selectedThinkingLevel?: ThinkingLevel,
    mode?: SessionMode,
    worktreeId?: string,
  ): Promise<void> {
    // The validator checks the advisory harness. Bootstrap is still pi-only.
    const unavailable = unavailableHarnessReason(
      undefined,
      selectedModel?.provider,
    );
    if (unavailable) {
      this.send({ type: "error", message: unavailable });
      return;
    }
    // newSession is the pi bootstrap only. Claude harnesses are created on
    // first prompt via harnessSend, never here.
    const kind = agentType;
    if (!this.guardKind(kind)) return;
    // Carry the current model/thinking level into the fresh session (pi only),
    // unless the client is explicitly creating a fresh runtime with a picked
    // model. That keeps model selection scoped to the new session instead of
    // briefly mutating whichever older session is still active while routing
    // catches up.
    const carried = this.viewedModelSelection();
    let thinkingLevel = carried.thinkingLevel;
    const parent = sessionStore.getIncludingDeleted(
      this.viewing?.sessionId ?? "",
    );
    const requiresEnterprise = parent?.requiresEnterprise;
    const selection = selectedModel
      ? {
          model: selectedModel,
          ...(selectedThinkingLevel !== undefined
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }
      : carried;
    // Committed to viewing the new session: intent order is this arrival,
    // claimed before the FIRST await (the model lookup and the worktree
    // resolution included), never after one.
    const ticket = this.claimViewRequest();
    const credentialProfileId = await resolveSessionAccount(
      "pi",
      {
        modelProvider: selection.model?.provider,
        modelId: selection.model?.id,
        thinkingLevel: selection.thinkingLevel,
        requiresEnterprise,
        credentialProfileId:
          parent && isHarness(activeEngine(parent).harness)
            ? parent.credentialProfileId
            : undefined,
      },
      { inheritedPin: true },
    );
    let model = selectedModel
      ? undefined
      : await this.resolveViewedModel(carried, credentialProfileId);
    if (selectedModel) {
      const found = await piModelForAccount(
        credentialProfileId,
        selectedModel.provider,
        selectedModel.id,
      );
      if (!found) {
        this.send({
          type: "error",
          message: `Model ${selectedModel.provider}/${selectedModel.id} is not available.`,
        });
        return;
      }
      model = found;
      thinkingLevel = selectedThinkingLevel;
    }
    const worktree = await this.resolveWorktreeContext(worktreeId);
    if (worktree === undefined) return;
    if (!this.guardDeveloperWorktree(agentType, worktree)) return;
    // view() attaches the runtime transport, which sends the atomic native
    // snapshot (state + empty timeline + context) for the fresh session.
    const live = await createSession({
      harness: "pi",
      agentType: kind,
      model,
      thinkingLevel,
      mode,
      ...(worktree
        ? { worktree: { id: worktree.id, path: worktree.path } }
        : {}),
      credentialProfileId,
      requiresEnterprise,
    });
    if (worktree)
      projectStore.setSessionProject(live.sessionId, worktree.projectId);
    if (this.viewIfCurrent(ticket, live) && worktree)
      this.send({
        type: "contextInfo",
        sessionId: live.sessionId,
        info: live.contextInfo(),
      });
    publishSessionRowsNow();
  }

  /**
   * Developer sessions must run in a worktree (the main checkout counts): with
   * no `in_worktree` edge, `sessionCwd` would silently fall back to the app CWD
   * — the server's home directory in production. Workshop stays exempt: running
   * in the app CWD is its purpose, and it is dev-only. Returns false (after
   * reporting) when session creation must be rejected.
   */
  private guardDeveloperWorktree(
    agentType: AgentType,
    worktree: { id: string } | null,
  ): boolean {
    const refusal = developerWorktreeRefusal(agentType, worktree);
    if (!refusal) return true;
    this.send({ type: "error", message: refusal.message });
    return false;
  }

  /**
   * The resume half of {@link guardDeveloperWorktree} (Task 321): a session
   * whose `in_worktree` worktree was REMOVED would resume in the app CWD — a
   * different repository than every earlier turn in its transcript ran against.
   * Creating such a session is already rejected; running one must be too.
   *
   * Refuses every run-starting path (prompt, host slash command) until the user
   * acknowledges it from the session view's banner. Viewing/loading such a
   * session stays allowed on purpose: the banner that offers the
   * acknowledgement lives there, and reading a transcript starts no turn.
   */
  private guardMissingWorktree(sessionId: string): boolean {
    let missing = false;
    try {
      missing = sessionWorktreeMissing(sessionId);
    } catch (err) {
      console.warn("Failed to check session worktree:", errorText(err));
    }
    if (!missing) return true;
    this.sendMissingWorktree();
    return false;
  }

  private sendMissingWorktree(): void {
    this.send({
      type: "error",
      message: `${WORKTREE_MISSING_BLOCKED_REASON} Acknowledge the banner to run it there anyway.`,
    });
  }

  /**
   * Take a spawned peer over, or hand it back to its coordinator, on the
   * user's explicit word (`spawnOwnership.ts`). Every refusal — a session the
   * user cannot act on, one with no spawn edge, any store failure, including
   * the first read — is an error targeted at the session, so the browser
   * recovers its optimistic change; a request that changes nothing broadcasts
   * nothing. The metadata change does not require a runnable harness: a disabled
   * harness must not stop the user taking a peer over. A changed Hand back also
   * tells the coordinator through the durable handoff queue.
   */
  private async onSetSpawnOwnership(
    id: string,
    ownership: SettableSpawnOwnership,
  ): Promise<void> {
    const target: MessageTarget = { type: "session", id };
    let result: SpawnOwnershipResult;
    try {
      result = setSpawnOwnership(id, ownership);
    } catch (err) {
      console.warn(`[spawn] failed to set ownership of ${id}:`, errorText(err));
      this.send({
        type: "error",
        message: "Could not change who runs this session. Try again.",
        target,
      });
      return;
    }
    if (result !== "changed" && result !== "unchanged") {
      this.send({
        type: "error",
        message:
          result === "unavailable"
            ? "That session is not available."
            : result === "not-spawned"
              ? "Only a spawned session has an owner to change."
              : "Its coordinator was deleted, so there is no one to hand it back to.",
        target,
      });
      return;
    }
    if (result === "unchanged") return;
    if (ownership === "coordinator") {
      try {
        const spawn = sessionStore.spawnedParentsByChildIds([id]).get(id)!;
        if (liveUserSession(spawn.parentSessionId)) {
          const title = JSON.stringify(sessionStore.get(id)?.title ?? id);
          await deliverAgentHandoff({
            sessionId: spawn.parentSessionId,
            text: `Session ${id} (${title}) was handed back to you by the user. You now own it. Hand back adds no reporting instruction or awaited reply; send it a peer prompt if you need its results.`,
            origin: { kind: "system", source: "spawn-hand-back" },
            visible: true,
          });
        }
      } catch (err) {
        console.warn(
          `[spawn] failed to notify coordinator for ${id}:`,
          errorText(err),
        );
        this.send({
          type: "error",
          message:
            "Session handed back, but its coordinator could not be notified. Send it a message if you need it to continue.",
          target,
        });
      }
    }
    publishSessionRowsNow();
  }

  /**
   * The user accepted running a session in the app CWD after its worktree
   * disappeared. Re-broadcast the session state and list so the banner clears
   * and `worktreeMissing` drops everywhere, not just in this browser.
   */
  private async onAcknowledgeMissingWorktree(id: string): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (ref && !this.guardSessionRef(ref)) return;
    // From its own Worker check; a Worker failure rejects.
    if (!(await acknowledgeMissingSessionWorktree(id))) return; // nothing to acknowledge
    if (this.viewing?.sessionId === id) this.viewing.broadcastState();
    publishSessionRowsNow();
  }

  /**
   * Resolve an optional client-supplied worktree id for session creation.
   * Returns `null` when no worktree was requested, the active row when it is
   * usable, and `undefined` (after reporting) when it is unknown or gone.
   */
  private async resolveWorktreeContext(
    worktreeId?: string,
  ): Promise<
    { id: string; path: string; projectId: string } | null | undefined
  > {
    const id = worktreeId?.trim();
    if (!id) return null;
    // resolveUsableWorktree canonicalizes a `main:<projectId>` id AND proves the
    // project actually resolves to a git checkout (no phantom mains); it exact-
    // matches spawned rows. row.id is therefore the canonical edge target. Its
    // own Worker check proves the checkout is there; a failure is not absence.
    let usable: Awaited<ReturnType<typeof resolveUsableWorktree>>;
    try {
      usable = await resolveUsableWorktree(id);
    } catch (err) {
      this.send({ type: "error", message: errorText(err) });
      return undefined;
    }
    if (!usable) {
      this.send({
        type: "error",
        message: "That worktree is no longer available.",
      });
      return undefined;
    }
    const { row, path } = usable;
    return { id: row.id, path, projectId: row.projectId };
  }

  /**
   * Provision the worktree a first send staged with "+ New worktree", BEFORE the
   * session is created: a session's cwd is fixed at construction in both
   * harnesses, so the checkout has to exist first. Returns the same shape as
   * {@link resolveWorktreeContext} plus the card the session records as its
   * genesis entry — `null` when nothing was requested, `undefined` (after
   * reporting the blocker) when provisioning failed, in which case the caller
   * creates no session and runs no turn.
   *
   * The naming agent gets the best context this app has: the user's actual first
   * prompt AND the staged Task. A Task also puts its primary Jira key, or its
   * internal id as fallback, in front of the branch name.
   */
  private async provisionFirstSendWorktree(msg: {
    createWorktreeInProjectId?: string;
    text: string;
    attachTaskId?: string;
    clientRequestId?: string;
    requiresEnterprise?: boolean;
  }): Promise<
    | {
        worktree: { id: string; path: string; projectId: string };
        provision: WorktreeProvisionDisplay;
      }
    | null
    | undefined
  > {
    const projectId = msg.createWorktreeInProjectId?.trim();
    if (!projectId) return null;
    const requiresEnterprise = msg.requiresEnterprise === true;
    const taskId = msg.attachTaskId?.trim() || undefined;
    const report = (provision: WorktreeProvisionDisplay) => {
      if (msg.clientRequestId)
        this.send({
          type: "worktreeProvision",
          clientRequestId: msg.clientRequestId,
          provision,
        });
      return provision;
    };
    const base: WorktreeProvisionDisplay = {
      state: "naming",
      projectId,
      ...(taskId ? { taskId } : {}),
    };
    try {
      // `createWorktree` checks the project too; this one runs FIRST so a
      // hopeless request fails before the naming agent, instead of flashing a
      // naming phase the user cannot act on. Keep it.
      if (!getProject(projectId))
        throw new Error(`Unknown project: ${projectId}`);
      report(base);
      // Naming never blocks creation (worktrees/CLAUDE.md): generateWorktreeSuffix
      // falls back to a timestamp suffix on every failure path.
      const proposed = await generateWorktreeSuffix(
        this.worktreeNamingContext(taskId, msg.text),
        getSettings().worktrees.namingAgent,
        { ...(requiresEnterprise ? { requiresEnterprise: true } : {}) },
      );
      const task = taskId ? readTask(taskId) : undefined;
      const name = taskId
        ? taskWorktreeName(task ?? { id: taskId }, proposed)
        : proposed;
      report({ ...base, state: "creating", branch: name });
      const record = await createWorktree({
        projectId,
        name,
        ...(taskId !== undefined ? { taskId } : {}),
        purpose: { kind: "feature", source: "first-send" },
        // The submodule clone is network-bound and can take minutes; report it
        // rather than leaving "creating…" on screen for the whole checkout.
        onSubmodules: () =>
          void report({ ...base, state: "submodules", branch: name }),
      });
      const provision = report({
        ...base,
        state: "created",
        branch: record.branch,
        baseBranch: record.baseBranch,
        worktreeId: record.id,
      });
      return {
        worktree: {
          id: record.id,
          path: record.path,
          projectId: record.projectId,
        },
        provision,
      };
    } catch (err) {
      report({ ...base, state: "failed", error: errorText(err) });
      // The card carries the blocker, but only a send that asked to be tracked
      // gets one. Without a clientRequestId this path would otherwise end in
      // silence — no session, no turn, no message — unlike every other early
      // return in the send handlers.
      if (!msg.clientRequestId)
        this.send({
          type: "error",
          message: `Failed to create the worktree: ${errorText(err)}`,
        });
      return undefined;
    }
  }

  /**
   * Free-text context for the worktree naming agent, shared by the dialog's
   * `proposeWorktreeName` and the first-send provisioning path so both name from
   * the same evidence: the caller's text, the staged Task's title + body, and
   * the project name as the last resort.
   */
  private worktreeNamingContext(
    taskId?: string,
    context?: string,
    projectId?: string,
  ): string {
    const parts: string[] = [];
    if (context?.trim()) parts.push(context.trim());
    if (taskId) {
      const task = readTask(taskId);
      if (task)
        parts.push(
          `Task: ${task.title}`,
          task.description?.slice(0, 2000) ?? "",
        );
    }
    if (!parts.length && projectId) {
      const project = getProject(projectId);
      if (project) parts.push(`Project: ${project.name}`);
    }
    return parts.filter(Boolean).join("\n");
  }

  /**
   * Load (view) a session addressed by OUR session id only. The metadata-backed
   * {@link hub.acquireById} reopens/acquires the right backing (pi reopen from
   * its canonical id-derived path, or Claude SDK) — view-if-exists, so a
   * brand-new optimistic id with no record simply no-ops (the client keeps its
   * optimistic placeholder until the first prompt creates it via harnessSend).
   */
  /**
   * The archived slice (`docs/session-list.md`, "Archived sessions"): an
   * explicit read beside the `sessions` topic, answered with the archived rows
   * only, or with an error carrying the same `requestId` the client's single
   * flight waits for.
   */
  private onLoadArchivedSessions(requestId: string): void {
    let answer: Extract<ServerMessage, { type: "archivedSessions" }>;
    try {
      answer = {
        type: "archivedSessions",
        requestId,
        sessions: hub
          .listSessions({ includeArchived: true })
          .filter((session) => session.archived),
        archivedSessionCount: hub.archivedSessionCount(),
      };
    } catch (err) {
      if (isStateTopicInvariant(err)) throw err;
      this.send({
        type: "error",
        requestId,
        message: `Failed to load archived sessions: ${errorText(err)}`,
        target: { type: "session" },
      });
      return;
    }
    this.send(answer);
  }

  private async onLoadSession(
    id: string,
    timelineCache?: TimelineCacheDescriptor,
  ): Promise<void> {
    const ref = this.resolveSessionRef(id);
    const refusal = ref && this.viewRefusal(ref);
    if (refusal) {
      this.send({
        type: "error",
        message: refusal,
        target: { type: "session", id },
      });
      return;
    }
    this.claimViewRequest(id);
    // SYNCHRONOUS: reading a session needs its log and its metadata row, not
    // its harness (`viewSession.ts`). Nothing is awaited between the claim and
    // the attach, so no newer navigation can be overtaken here — and the reader
    // waits for storage rather than for a provider transcript to be parsed.
    const view = hub.viewById(id);
    if (!view) {
      // An optimistic/unknown id has nothing to view yet. A record that is
      // there but cannot be read says so, on that session.
      const unreadable = this.unopenableSession(id, ref);
      if (unreadable) this.send(unreadable);
      return;
    }
    // view() attaches the runtime transport, which sends one atomic snapshot
    // (state + history + context) so the client swaps in the whole session at once.
    this.view(view, timelineCache);
    // Viewing it marks it read only when there is actually an unread response to
    // clear, and only once the user has STAYED here (see `armReadDwell`). Avoid
    // rebroadcasting the whole session list on ordinary navigation.
    this.armReadDwell(view);
    await this.deliverPendingAgentRelays(view.sessionId);
  }

  /**
   * Open the server-owned singleton Personal Assistant: resolve (creating if
   * needed) its session, view it, then tell the client to switch to it. Mirrors
   * {@link onStartTaskRole} — the view() snapshot carries the timeline while the
   * `permanentAssistantOpened` message carries state/sessions and drives client
   * navigation, so the address bar follows the switch instead of reloading the
   * previously-viewed session.
   */
  private async onOpenPermanentAssistant(
    timelineCache?: TimelineCacheDescriptor,
  ): Promise<void> {
    const viewableId = permanentAssistantViewableId();
    // A hidden retained panel can cancel a reopen before its snapshot arrives.
    const ticket = this.claimViewRequest(viewableId ?? undefined);
    // A stored Personal Assistant opens from storage. Only creation and
    // supported binding repair need acquisition; null is an inaccessible
    // saved-only owner, not a missing binding.
    const id =
      viewableId === undefined
        ? await permanentAssistantSessionId()
        : viewableId;
    if (!this.viewRequestIsCurrent(ticket)) return;
    const view = id === null ? undefined : hub.viewById(id);
    if (!view) {
      this.send({
        type: "error",
        message: "The Personal Assistant session is not available.",
      });
      return;
    }
    // The snapshot and the message that moves the client to it leave back to
    // back with no await between them: a competing load completing in such a
    // gap would put its own snapshot between the two, and the client would
    // wear this session's state over that session's timeline. Pending rows are
    // published first, so the session is in the client's list before the
    // route message names it.
    publishSessionRowsNow();
    if (!this.viewRequestIsCurrent(ticket)) return;
    this.view(view, timelineCache);
    this.armReadDwell(view);
    this.send({
      type: "permanentAssistantOpened",
      state: this.stateFor(view),
      contextInfo: view.contextInfo(),
    });
  }

  private async deliverPendingAgentRelays(sessionId: string): Promise<void> {
    // Draining is durable/self-broadcasting; delivery no longer emits a notice.
    // It takes an ID, not a driver: a session opened for READING has none, and
    // the drain acquires one itself only when something is actually queued.
    if (sessionDriveRefusal(sessionId)) return;
    try {
      await drainRecipient(sessionId);
    } catch (err) {
      console.warn(
        "[peer-prompt] drain on session open failed:",
        errorText(err),
      );
    }
  }

  private async onCreateDraftSession(
    agentType: AgentType,
    draftText: string,
    notice?: string,
  ): Promise<void> {
    // Draft sessions are always pi: the pi kind IS the persona.
    const kind: AgentType = agentType;
    if (!this.guardKind(kind)) return;
    // Drafts carry no worktree, so a developer draft would run in the app CWD.
    if (!this.guardDeveloperWorktree(agentType, null)) return;
    const text = draftText.trim();
    if (!text) {
      this.send({ type: "error", message: "Draft prompt cannot be empty." });
      return;
    }
    // Committed to viewing the draft: intent order is this arrival, not the
    // moment creation completes.
    const ticket = this.claimViewRequest();
    try {
      const carried = this.viewedModelSelection();
      const thinkingLevel = carried.thinkingLevel;
      const parent = sessionStore.getIncludingDeleted(
        this.viewing?.sessionId ?? "",
      );
      const requiresEnterprise = parent?.requiresEnterprise;
      const credentialProfileId = await resolveSessionAccount(
        "pi",
        {
          modelProvider: carried.model?.provider,
          modelId: carried.model?.id,
          thinkingLevel: carried.thinkingLevel,
          requiresEnterprise,
          credentialProfileId:
            parent && isHarness(activeEngine(parent).harness)
              ? parent.credentialProfileId
              : undefined,
        },
        { inheritedPin: true },
      );
      const model = await this.resolveViewedModel(carried, credentialProfileId);
      const live = await createSession({
        harness: "pi",
        agentType: kind,
        model,
        thinkingLevel,
        credentialProfileId,
        requiresEnterprise,
        purpose: "draft",
      });
      // Published before attaching (see `onOpenPermanentAssistant`). A newer
      // navigation meanwhile keeps the draft unviewed: it exists, and the
      // client is where it went.
      publishSessionRowsNow();
      if (!this.viewIfCurrent(ticket, live)) return;
      this.send({
        type: "draftSession",
        state: this.stateFor(live),
        contextInfo: live.contextInfo(),
        draftText: text,
        notice:
          notice?.trim() ||
          "Draft session created — review model/thinking and edit the prompt before sending.",
      });
      sessionStore.markRead(live.key, Date.now());
      publishSessionRowsNow();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to create draft session: ${errorText(err)}`,
      });
    }
  }

  private async onDeleteSession(id: string): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (!ref) return; // unknown/optimistic id — nothing persisted to delete.
    if (!this.guardSessionDrive(id)) return;
    const harness = activeEngine(ref).harness;
    if (!isHarness(harness)) return;
    // Deleting the viewed session is a leave, but one that claims nothing until
    // the delete is known to happen (`hub.clearSessionViews` below): a blocked
    // or no-op delete views nothing, and a load acquiring meanwhile — arrived
    // before or during the blocker check — is the newer intent either way.
    // Deleting a session with live background work would leave a real process
    // or retained query running with no owner to show or stop it, so this one
    // blocker is checked before any destructive step. It is the SAME predicate
    // settlement uses, and unlike settlement's other reasons it is not a
    // judgement about tidiness: the user is told to stop the work first.
    const projected = hub
      .listSessions({ includeArchived: true })
      .find((item) => item.id === id);
    const backgroundBlocked = backgroundWorkBlockedReason(
      projected?.backgroundActivity,
    );
    const refuseForBackgroundWork = (reason: string): void => {
      hub.republishSessionRow(id);
      this.send({
        type: "error",
        message: `Failed to delete session: ${reason} Stop it first.`,
        target: { type: "session", id },
      });
    };
    if (backgroundBlocked) return refuseForBackgroundWork(backgroundBlocked);
    // SECURITY: never `rm` a client-supplied path verbatim. The session file is
    // derived server-side from the id's canonical path — a WS client only
    // supplies the id. Resolved before the delete below, from which on nothing
    // awaits until every viewer has left and the harness is evicted.
    const resolved =
      ref.file ?? hub.listSessions().find((item) => item.id === id)?.file;
    // The delete itself is ONE store transaction, run before any other
    // destructive step: it rechecks live work (closing the window the
    // projection above was read in), marks the session deleted and tombstones
    // its background history, which broadcasts a delete for exactly those rows.
    // Once it commits no work can be admitted for the owner. If any of it fails
    // none of it happened, so the delete stops here and says so.
    try {
      backgroundWorkStore.deleteOwnerSession(id);
    } catch (err) {
      if (err instanceof BackgroundWorkValidationError)
        return refuseForBackgroundWork("its background work is still running.");
      hub.republishSessionRow(id);
      this.send({
        type: "error",
        message: `Failed to delete session: ${errorText(err)}`,
        target: { type: "session", id },
      });
      return;
    }
    // A deleted session owes no Plan clearing line to anyone.
    forgetPlanHintState(id);
    // Drop every Task reference to this session so nothing links to (or tries to
    // resume) a session that no longer exists.
    try {
      unlinkSessionEverywhere(id);
    } catch (err) {
      console.warn(
        "[delete] failed to unlink session from tasks:",
        err instanceof Error ? err.message : String(err),
      );
    }
    // Every connection viewing or loading the session leaves it NOW, in the
    // same synchronous run as the tombstone above and the eviction below: the driver they
    // share is about to be disposed, and a viewer left on it would keep routing
    // commands into it. This connection first (registered or not), then every
    // registered one — a second pass over this one is a no-op. A load of it
    // still acquiring anywhere is refused after this (`onLoadSession`,
    // `piStore.acquireExisting`).
    this.sessionRemoved(id);
    hub.clearSessionViews(id);
    // The engine disposes its session (aborting any in-flight turn) before its
    // first await, still in this synchronous run. What is awaited, after the
    // cleanup below, is pi's transcript removal; Claude deletes its record at
    // once and its native transcript in the background.
    const removal = harnessRegistry.remove({
      harness,
      id,
      agentType: ref.kind,
      file: resolved,
    });
    // The cleanup below is keyed by session id and runs whichever engine held
    // the session. The metadata row is already tombstoned above, so a delete
    // cannot be retried: each step is best-effort, and one that fails (an
    // artifact folder that cannot be removed) leaves the rest to run.
    for (const cleanup of [
      clearPendingQuestion,
      deleteSessionPromptQueue,
      deleteAutomaticTurnHold,
      (sessionId: string) =>
        backgroundDeliveryOutboxStore.deleteSession(sessionId),
      (sessionId: string) =>
        delegationFailureNoticeStore.dropForSession(sessionId, "deleted"),
      cancelHeldForDeletedSession,
      deleteToolGroupSessionData,
      deleteSessionStatusCard,
      (sessionId: string) => projectStore.forgetSessionProject(sessionId),
      // Deleted targets delete the Schedules that target them.
      (sessionId: string) => scheduleStore.deleteForTarget(sessionId),
      (sessionId: string) => watchStore.removeForSession(sessionId),
      // A session a new-session Schedule started keeps that Schedule and its
      // history; only the link goes.
      (sessionId: string) => scheduleStore.unlinkDeletedSession(sessionId),
    ]) {
      try {
        cleanup(id);
      } catch (err) {
        console.warn("[delete] session cleanup failed:", errorText(err));
      }
    }
    await removal;
    publishSessionRowsNow();
  }

  private async onArchiveSession(id: string, archived: boolean): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (!ref) return;
    const key = id;
    try {
      sessionStore.setArchived(key, archived);
    } catch (err) {
      // Restoring a session whose worktree is being removed right now: the
      // removal already decided it was idle (`db/worktreeAdmission.ts`).
      if (!(err instanceof WorktreeBeingRemovedError)) throw err;
      this.send({
        type: "error",
        message: `Failed to restore session: ${err.message}`,
        target: { type: "session", id },
      });
      publishSessionRowsNow();
      return;
    }
    // A child archived while it waited for a slot never starts, restored or not.
    if (archived) cancelHeldForArchivedSessions([key]);
    // Restoring from the archive brings the session back into the WORKING
    // SET, not onto the Settled shelf: a settled row's age is what automatic
    // retention (`sessionRetention.ts`) archives on, so a restore that left
    // the old settlement in place would be undone by the next hourly sweep.
    if (!archived) sessionStore.setSettled(key, false);
    // Archiving the viewed session removes that view — and supersedes a load
    // of it this connection still has in flight, which would otherwise attach
    // the archived session once it completes — but must not manufacture a
    // prompt-less replacement. `/sessions/create` is client-staged and the
    // first real send creates its durable session. Another connection viewing
    // the session keeps it: an archived session can be viewed on purpose.
    if (archived) this.clearSessionView(id, "archived");
    publishSessionRowsNow();
  }

  /**
   * The predicate the supervisor itself was configured with (`index.ts`), read
   * here only to EXPLAIN a deferred host close — never to decide one. Both
   * sides share the one turn tracker, so they cannot disagree about which turn
   * belongs to the user.
   */
  private humanStopDeps() {
    return backgroundWorkHumanStopDeps((ownerSessionId) =>
      backgroundCompletionTurns.protectsOrdinaryTurn(
        ownerSessionId,
        Boolean(hub.getLiveById(ownerSessionId)?.isRunning),
      ),
    );
  }

  /** The accounts the inspector's picker offers for an idle session. */
  private async onListSessionAccountMoveTargets(
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    try {
      const { accounts, boundEligible } = await accountMoveChoices(sessionId);
      this.send({
        type: "sessionAccountMoveTargets",
        requestId,
        sessionId,
        accounts,
        boundEligible,
      });
    } catch (err) {
      this.send({
        type: "sessionAccountMoveTargets",
        requestId,
        sessionId,
        error: errorText(err),
      });
    }
  }

  /** The inspector's "Hands over ~Nk tokens" for a pending engine switch. */
  private async onEstimateSessionHandoff(
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    try {
      const tokens = await pendingSwitchHandoffTokens(sessionId);
      this.send({
        type: "sessionHandoffEstimate",
        requestId,
        sessionId,
        tokens,
      });
    } catch (err) {
      this.send({
        type: "sessionHandoffEstimate",
        requestId,
        sessionId,
        error: errorText(err),
      });
    }
  }

  /**
   * The user's change to what a started session's next turn runs on, or its
   * reset (`sessionPendingRuntime.ts`). Accepted during a turn too. The answer
   * retires the pending control; a refusal is the session's failure
   * (`web/src/lib/messageArrival.ts`).
   */
  private async onPendingRuntime(
    msg: Extract<
      ClientMessage,
      { type: "setPendingRuntime" } | { type: "clearPendingRuntime" }
    >,
  ): Promise<void> {
    const { sessionId, requestId } = msg;
    try {
      if (!isSafeId(sessionId)) throw new Error("Invalid session id.");
      if (msg.type === "clearPendingRuntime")
        await clearSessionPendingRuntime(sessionId);
      else
        await setSessionPendingRuntime(
          sessionId,
          {
            ...(msg.model ? { model: msg.model } : {}),
            ...(msg.thinkingLevel ? { thinkingLevel: msg.thinkingLevel } : {}),
            ...(msg.account ? { account: msg.account } : {}),
          },
          "user",
        );
      this.send({ type: "pendingRuntimeAnswer", requestId, sessionId });
    } catch (err) {
      this.send({
        type: "pendingRuntimeAnswer",
        requestId,
        sessionId,
        error: errorText(err),
      });
    }
  }

  /**
   * The user's "Continue on <model>" on a failure that offers it
   * (`sessionContinueOffer.ts`). Their authority past a Stop is read NOW, as
   * they click. The answer comes once the continuation reached the provider,
   * or says why nothing ran (the session's failure, `messageArrival.ts`).
   */
  private async onContinueOnModel(
    msg: Extract<ClientMessage, { type: "continueOnModel" }>,
  ): Promise<void> {
    const { sessionId, requestId } = msg;
    try {
      if (!isSafeId(sessionId)) throw new Error("Invalid session id.");
      assertSessionDrive(sessionId);
      const unavailable = unavailableHarnessReason(
        undefined,
        msg.model.provider,
      );
      if (unavailable) throw new Error(unavailable);
      const resumeHold = captureHumanResume(sessionId);
      // A gone worktree refuses at the prompt door, with its reason.
      const view = await hub.acquireById(sessionId);
      const driver = view ? this.asRuntimePromptDriver(view) : undefined;
      if (!driver) throw new Error("That session is not available.");
      await continueOnModel(driver, {
        failureAt: msg.failureAt,
        model: msg.model,
        resumeHold,
      });
      this.send({ type: "continueOnModelAnswer", requestId, sessionId });
    } catch (err) {
      this.send({
        type: "continueOnModelAnswer",
        requestId,
        sessionId,
        error: errorText(err),
      });
    }
  }

  /** Human Stop for one background item; the row itself answers as an event. */
  private async onStopBackgroundWork(
    itemId: string,
    requestId: string,
  ): Promise<void> {
    const answer = await stopBackgroundWorkForHuman(
      itemId,
      typeof requestId === "string" ? requestId : "",
      this.humanStopDeps(),
    );
    this.send({ type: "backgroundWorkStopAnswer", ...answer });
  }

  /** Human Stop-all for one owning session, including its retained host. */
  private async onStopAllBackgroundWork(
    ownerSessionId: string,
    requestId: string,
  ): Promise<void> {
    const answer = await stopAllBackgroundWorkForHuman(
      ownerSessionId,
      typeof requestId === "string" ? requestId : "",
      this.humanStopDeps(),
    );
    this.send({ type: "backgroundWorkStopAnswer", ...answer });
  }

  /**
   * Settle a session out of the Sessions inbox working set (or bring it back).
   * The invariants live HERE as well as in the browser: work that is running,
   * queued, or blocked on a human decision is never "done enough to leave", and
   * an optimistic client must be corrected rather than trusted. Unsettling is
   * always allowed — it only ever adds work back to the visible set.
   *
   * Settling acknowledges the attention revision the CLICKED ROW carried
   * (`throughRevision`, required by the validator), never the current one: a
   * completion or failure that landed between the render and the click is a
   * newer event the user has not seen, and this command must leave it visible
   * instead of hiding it. Only a server-side settlement may omit the revision.
   *
   * One such settlement rides on this command: the peers this session still
   * COORDINATES leave the inbox with it, through their current revisions,
   * exactly as a Workflow Run's roles leave with the run — the coordinator is
   * the attention owner, its peers are evidence. Membership, refusal and the
   * all-or-nothing write are `settleSessionWithPeers`'s; this handler only
   * turns its answer into the wire's error or silence.
   */
  private async onSettleSession(
    id: string,
    settled: boolean,
    throughRevision: number,
  ): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (!ref) {
      this.send({
        type: "error",
        message: "Failed to settle session: session not found.",
        target: { type: "session", id },
      });
      return;
    }
    if (!settled) {
      // A store write that changes nothing (tombstoned row, DB trouble) must
      // not read as success: the client is holding an optimistic row that only
      // this error will roll back.
      if (!sessionStore.setSettled(id, false)) {
        this.send({
          type: "error",
          message: "Failed to settle session: it could not be updated.",
          target: { type: "session", id },
        });
        return;
      }
      publishSessionRowsNow();
      return;
    }
    const answer = await settleSessionWithPeers(id, throughRevision);
    if ("blocked" in answer) {
      // Re-send the authoritative row first, so a stale client cannot stay on
      // a false settled state after its optimistic update is rejected.
      hub.republishSessionRow(id);
      this.send({
        type: "error",
        message: `Failed to settle session: ${answer.blocked}`,
        target: { type: "session", id },
      });
      return;
    }
    if (!answer.written) {
      this.send({
        type: "error",
        message: "Failed to settle session: it could not be updated.",
        target: { type: "session", id },
      });
    }
  }

  /**
   * Dismiss the failure the clicked row showed, without settling the session
   * (`sessionStore.dismissRunFailure` owns the identity match and the write).
   * Deliberately NOT gated on `settleBlockedReason`: a failed peer with queued
   * or background work still cannot be settled, but the user can say they have
   * seen its failure. Nothing optimistic waits on this, so every answer that
   * changed or contradicts the row re-sends the list and lets it converge.
   */
  private async onDismissSessionFailure(
    id: string,
    errorAt: number | undefined,
    outcomeRevision: number,
  ): Promise<void> {
    if (!this.resolveSessionRef(id)) {
      this.send({
        type: "error",
        message: "Failed to dismiss the failure: session not found.",
        target: { type: "session", id },
      });
      return;
    }
    const answer = sessionStore.dismissRunFailure(id, {
      errorAt,
      outcomeRevision,
    });
    if (answer === "dismissed") {
      publishSessionRowsNow();
      return;
    }
    // Re-send the authoritative row either way, so the clicking tab shows
    // what replaced the failure it dismissed.
    hub.republishSessionRow(id);
    // Already gone (another tab, a run start): nothing went wrong.
    if (answer === "unchanged") return;
    this.send({
      type: "error",
      message:
        answer === "stale"
          ? "Failed to dismiss the failure: it changed since it was shown."
          : "Failed to dismiss the failure: it could not be updated.",
      target: { type: "session", id },
    });
  }

  private async onForkSession(
    id: string,
    entryId: string,
    position: "before" | "at",
  ): Promise<void> {
    // `entryId` is OUR log entry id — the only anchor a client ever holds. Each
    // harness branches at its own native id, so it is translated below.
    const ref = this.resolveSessionRef(id);
    if (!ref) {
      this.send({
        type: "error",
        message: "Cannot fork: session is not available.",
        target: { type: "session", id },
      });
      return;
    }
    if (!this.guardSessionDrive(id) || !this.guardSessionRef(ref)) return;
    const { harness, kind, file } = ref;
    // Forking creates a new session with the parent's persona. Existing
    // server-owned sessions may be viewed, but only their dedicated runtime
    // paths may create another one.
    if (!this.guardKind(kind)) return;
    if (!file) {
      this.send({
        type: "error",
        message: "Cannot fork: this session type cannot be forked.",
        target: { type: "session", id },
      });
      return;
    }
    const anchors = sessionRuntime.forkAnchors(id, entryId);
    if (!anchors.entryFound) {
      this.send({
        type: "error",
        message: "Cannot fork: selected message is no longer available.",
        target: { type: "session", id },
      });
      return;
    }
    const prepared = prepareFork(harness, {
      id,
      kind,
      file,
      entryId,
      position,
      anchors,
    });
    if ("refusal" in prepared) {
      this.send({
        type: "error",
        message: prepared.refusal,
        target: { type: "session", id },
      });
      return;
    }
    // Committed to viewing the fork: intent order is this arrival.
    const ticket = this.claimViewRequest();
    try {
      // The editable prompt always comes from OUR clean log. A pi native prompt
      // also contains model-only memory and structured context, so reading its
      // text would expose that enrichment in the composer.
      const selectedText =
        position === "before"
          ? sessionRuntime.entryText(id, entryId)
          : undefined;
      const live = await prepared.fork();
      // The new row is published before attaching, so it is in the client's
      // list before the route message (see `onOpenPermanentAssistant`). A
      // newer navigation meanwhile keeps the fork unviewed: it exists, and the
      // client is where it went.
      publishSessionRowsNow();
      if (!this.viewIfCurrent(ticket, live)) return;
      const state = this.stateFor(live);
      this.send({
        type: "forkedSession",
        state,
        contextInfo: live.contextInfo(),
        ...(selectedText ? { selectedText } : {}),
      });
      sessionStore.markRead(live.key, Date.now());
      publishSessionRowsNow();
    } catch (err) {
      this.send({
        type: "error",
        message: `Failed to fork session: ${errorText(err)}`,
        target: { type: "session", id },
      });
    }
  }

  private async onRenameSession(id: string, title: string): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (!ref) {
      this.send({
        type: "error",
        message: "Failed to rename session: session not found.",
        target: { type: "session", id },
      });
      return;
    }
    if (!this.guardSessionDrive(id) || !this.guardSessionRef(ref)) return;
    // The user's own title beats a `/rename` still generating one.
    cancelSessionRetitle(id);
    try {
      await harnessRegistry.rename(
        { harness: ref.harness, id, agentType: ref.kind, file: ref.file },
        title,
      );
      publishSessionRowsNow();
    } catch (err) {
      // A cancelled `/rename` dropped its pending state: that row goes first.
      publishSessionRowsNow();
      this.send({
        type: "error",
        message: `Failed to rename session: ${errorText(err)}`,
        target: { type: "session", id },
      });
    }
  }

  /** The user sets or clears a session's compaction window (inspector). */
  private async onSetCompactionWindow(
    sessionId: string,
    tokens: number | null,
  ): Promise<void> {
    const result = await setSessionCompactionWindow(sessionId, tokens, "user");
    if (!result.ok)
      this.send({
        type: "error",
        message: result.message,
        target: { type: "session", id: sessionId },
      });
  }

  /** `/rename`: let the naming agent retitle the session from its recent turns. */
  private async onRegenerateSessionTitle(
    id: string,
    guidance: string | undefined,
  ): Promise<void> {
    const ref = this.resolveSessionRef(id);
    if (!ref) {
      this.send({
        type: "error",
        message: "Failed to rename session: session not found.",
        target: { type: "session", id },
      });
      return;
    }
    if (!this.guardSessionDrive(id) || !this.guardSessionRef(ref)) return;
    try {
      await retitleSession({
        sessionId: id,
        ...(guidance !== undefined ? { guidance } : {}),
        rename: (title) =>
          harnessRegistry.rename(
            { harness: ref.harness, id, agentType: ref.kind, file: ref.file },
            title,
          ),
      });
      publishSessionRowsNow();
    } catch (err) {
      // The cleared pending state reaches the list before the error.
      publishSessionRowsNow();
      this.send({
        type: "error",
        message: `Failed to rename session: ${errorText(err)}`,
        target: { type: "session", id },
      });
    }
  }

  /**
   * Resolve OUR session id to the `{harness, kind, file?}` ref used by the
   * per-kind handlers. The metadata store is the id-only routing source; its
   * agentType is the kind. For pi, the log path is derived from the canonical
   * id for delete/fork operations. Falls back to a currently-resident live
   * driver so a not-yet-persisted session (e.g. a pi bootstrap before its first
   * prompt) still resolves.
   */
  private resolveSessionRef(id: string): SessionRef | undefined {
    const record = sessionStore.getIncludingDeleted(id);
    if (record) {
      const { harness } = activeEngine(record);
      const kind = record.agentType;
      if (!isHarness(harness)) {
        if (record.deletedAt !== undefined || record.scope !== "user")
          return undefined;
        return { harness, kind, scope: record.scope };
      }
      if (record.deletedAt === undefined)
        return { harness, kind, file: sessionRefFile(activeNativeRef(record)) };
    }
    const live = hub.getLiveById(id);
    if (live)
      return {
        harness: live.harness,
        kind: live.kind,
        ...(live.sessionFile !== undefined ? { file: live.sessionFile } : {}),
      };
    // A session an engine has on disk without a row: a Claude record that
    // predates the id registry or lost its metadata, or a pi transcript whose
    // row was rejected before the DB accepted developer sessions. Its engine
    // can prove it exists, so load/delete/archive must not silently no-op.
    const rowless = harnessRegistry.rowlessRef(id);
    return rowless
      ? {
          harness: rowless.harness,
          kind: rowless.agentType,
          file: rowless.file,
        }
      : undefined;
  }

  /**
   * The error for a session that resolved to a PRESENT Claude record but has
   * no view — so a deep link or `loadSession` to it never ends with neither a
   * view nor an error. The reason is the record's read error when it has one
   * (its metadata or its log), and otherwise that there is nothing to show it
   * from. Undefined for an id with no record (an optimistic one, or one
   * deleted), which has nothing to report. Never throws: one damaged session
   * must not fail a connection's `init`, only report itself.
   */
  private unopenableSession(
    id: string,
    ref: { harness: SavedHarness } | undefined,
  ): Extract<ServerMessage, { type: "error" }> | undefined {
    if (!ref) return undefined;
    let reason: string | undefined;
    try {
      reason = harnessRegistry.unopenableReason(ref.harness, id);
      if (reason === undefined) return undefined;
    } catch (err) {
      reason = (err as Error).message;
    }
    return {
      type: "error",
      message: `This session cannot be opened: ${reason}`,
      target: { type: "session", id },
      sessionUnavailable: true,
    };
  }

  /** Refuse a kind that isn't available (e.g. Workshop in production). */
  private guardKind(kind: AgentType): boolean {
    if (isAgentAvailable(kind)) return true;
    this.send({
      type: "error",
      message: `The "${kind}" agent is not available.`,
    });
    return false;
  }

  /** Refuse loading a session whose persona is environment-gated. */
  private guardExistingKind(kind: AgentType): boolean {
    if (isAgentSessionAvailable(kind)) return true;
    this.send({
      type: "error",
      message: `The "${kind}" agent is not available.`,
    });
    return false;
  }

  /**
   * Guard a resolved session by its harness. A claude-sdk session is gated on the
   * Claude SDK setting (independent of the persona's dev-only flag — a claude-sdk
   * workshop session must stay loadable in prod); a pi session is gated on its
   * existing-session availability. Internal personas remain loadable even though
   * ordinary client creation rejects them.
   */
  private viewRefusal(ref: SessionRef): string | undefined {
    return sessionViewRefusal(activeEngine(ref).harness, ref.kind, ref.scope);
  }

  private guardSessionRef(
    ref: SessionRef,
  ): ref is SessionRef & { harness: Harness } {
    const harness = activeEngine(ref).harness;
    if (!isHarness(harness)) return false;
    const refusal = existingSessionRefusal(harness, ref.kind);
    if (!refusal) return true;
    this.send({ type: "error", message: refusal });
    return false;
  }

  private guardSessionDrive(
    id: string,
    refuse = (message: string) =>
      this.send({ type: "error", message, target: { type: "session", id } }),
  ): boolean {
    const reason = sessionDriveRefusal(id);
    if (!reason) return true;
    refuse(reason);
    return false;
  }

  /**
   * Mark the viewed session read once it has actually been OPEN for
   * `SESSION_READ_DWELL_MS` — the mail-client rule. Clearing "unread" on the
   * click itself re-sorted the Sessions inbox out from under the card the user
   * had just aimed at, and a session opened by mistake should still be waiting
   * afterwards. Viewing anything else (or closing the socket) disarms it, so
   * only a session you stayed in is read. Sending a prompt or answering is a
   * different matter and still marks read immediately, wherever it already did.
   */
  private armReadDwell(live: HarnessDriver): void {
    this.clearReadDwell();
    const sessionId = live.sessionId;
    const record = sessionStore.get(sessionId);
    // Nothing unread to clear: no timer, and no needless broadcast later.
    if (!record || record.updatedAt <= record.readAt) return;
    const key = live.key;
    const timer = setTimeout(() => {
      this.readDwell = undefined;
      if (this.disposed || this.viewing?.sessionId !== sessionId) return;
      void (async () => {
        if (sessionStore.markRead(key, Date.now()))
          hub.republishSessionRow(sessionId);
      })();
    }, SESSION_READ_DWELL_MS);
    timer.unref?.();
    this.readDwell = { sessionId, timer };
  }

  private clearReadDwell(): void {
    if (this.readDwell) clearTimeout(this.readDwell.timer);
    this.readDwell = undefined;
  }

  /** A session is being deleted, by this connection or another (`hub.clearSessionViews`). */
  sessionRemoved(sessionId: string): void {
    this.clearSessionView(sessionId, "deleted");
  }

  /**
   * Leave a session that is being archived or deleted, without replacing it.
   * The client that asked navigates to the client-staged new-session surface
   * before sending its mutation, so creating another runtime here would strand
   * a zero-message row; any other client learns from `sessionViewCleared`.
   *
   * Leaving is an intent too — one that supersedes only claims for THIS
   * session, whether it is on show or still acquiring: the attach itself, a
   * reload of it (the client's snapshot fallback re-requests the viewed
   * session), or a cold load of it from elsewhere, any of which would
   * otherwise bring the session back once it completes. A newer claim for
   * anything else — a load of another session that arrived while the delete
   * or archive was in flight, a creation — keeps its claim: the detach still
   * happens (the session is gone) and that intent attaches when it completes.
   * Claiming over it would strand the client on its route with nothing
   * attached and nothing left to re-request it. A later, deliberate open of an
   * archived session is a new claim and attaches as ever.
   */
  private clearSessionView(
    sessionId: string,
    reason: "deleted" | "archived",
  ): void {
    if (!this.leaveSessionView(sessionId)) return;
    // Told either way: a client whose route names a session it was only
    // still loading would otherwise wait for it forever.
    this.send({ type: "sessionViewCleared", sessionId, reason });
  }

  /** Leave one addressed view, or unconditionally detach the current view. */
  private leaveSessionView(sessionId?: string): boolean {
    const superseded =
      sessionId !== undefined && this.viewRequestTarget === sessionId;
    if (superseded) this.claimViewRequest();
    if (sessionId !== undefined && this.viewing?.sessionId !== sessionId)
      return superseded;
    this.clearReadDwell();
    this.detachRuntimeView();
    this.viewing?.removeViewer(this);
    this.viewing = undefined;
    return true;
  }

  /**
   * The viewed session's DRIVER, opening its harness if it is only being
   * rendered from storage (`ViewSession`, `viewSession.ts`).
   *
   * This is the door every command that drives the viewed session goes through
   * — prompt, abort, model/thinking/mode change, fork, host slash command.
   * Reading a session deliberately does not open its harness (that open costs
   * seconds on a long transcript), so anything that needs one asks here, and
   * the answer re-attaches this view to the real driver before returning it.
   *
   * Undefined means the session cannot be driven at all: its record is gone, or
   * its backing could not be reopened. Callers must treat that as a refusal
   * rather than prompting something else.
   */
  private async ensureViewingDriver(
    refuse?: (message: string) => void,
  ): Promise<LiveSession | undefined> {
    const viewing = this.viewing;
    if (!viewing || !this.guardSessionDrive(viewing.sessionId, refuse))
      return undefined;
    const ready = this.asRuntimePromptDriver(viewing);
    // A released driver (its engine let the session go, as a switch does)
    // reopens through the registry like a storage-backed view.
    if (ready && !ready.released) return ready;
    return this.openHarnessFor(viewing.sessionId, refuse);
  }

  /**
   * Open `sessionId`'s harness, hand it to that session's RUNTIME, and upgrade
   * this connection's view to it if the reader is still there.
   *
   * The two halves are deliberately independent. The harness belongs to the
   * SESSION, so it is opened and bound whatever the reader does next; the view
   * upgrade belongs to this connection, so `upgradeViewingDriver` applies it
   * only while the storage-backed view of that same session is still on show.
   * What comes back is the driver for the session ASKED FOR — never whichever
   * session happens to be in view when the open finishes, which is how a prompt
   * typed into one session ended up running in another.
   */
  private async openHarnessFor(
    sessionId: string,
    refuse?: (message: string) => void,
  ): Promise<LiveSession | undefined> {
    if (!this.guardSessionDrive(sessionId, refuse)) return undefined;
    let driver: LiveSession | undefined;
    try {
      driver = await hub.acquireById(sessionId);
    } catch (error) {
      if (!this.guardSessionDrive(sessionId, refuse)) return undefined;
      throw error;
    }
    if (!this.guardSessionDrive(sessionId, refuse)) return undefined;
    // The RUNTIME session has to take the harness too, not just this view: the
    // transport drives abort/model/thinking through it, and one still bound to
    // the detached adapter refuses them all. Prompting reaches the same seam
    // through the prompt facade; every other command reaches it here.
    if (driver) ensureRuntimeSession(sessionRuntime, driver);
    if (driver) this.upgradeViewingDriver(driver);
    return driver;
  }

  /**
   * Run `act` against the VIEWED session — its transport controls and its
   * driver — opening its harness first when the view is storage-backed.
   *
   * The identity check and the use are ONE synchronous step, and that is the
   * whole point. Socket frames that arrive together are dispatched in the same
   * tick, so a `loadSession` queued behind this command runs while it is
   * suspended on ANY await, including an already-settled one: a handler that
   * checked, awaited, and then read `this.runtimeView` would apply an abort, a
   * model or thinking choice, a mode switch or a slash command to whatever
   * session the reader moved to. Nothing runs here unless the session this was
   * issued against is still the one on show.
   *
   * An acquisition that FAILS (a metadata row whose provider transcript is
   * gone) is a refusal too: the runtime is still bound to the detached adapter,
   * so half these commands would throw and the other half do nothing.
   */
  private async withViewedSession(
    act: (
      driver: HarnessDriver,
      view: RuntimeBackedView | undefined,
    ) => void | Promise<void>,
  ): Promise<void> {
    const viewing = this.viewing;
    if (!viewing) return;
    const sessionId = viewing.sessionId;
    if (
      (!viewing.live || viewing.released) &&
      !(await this.openHarnessFor(sessionId))
    )
      return;
    const driver = this.viewing;
    if (
      !driver ||
      driver.sessionId !== sessionId ||
      !this.guardSessionDrive(sessionId)
    )
      return;
    await act(driver, this.runtimeView);
  }

  /**
   * Another owner opened the harness for the session this connection is showing
   * from storage, or on a driver its engine has since released (an engine
   * switch). Re-attach so live state reaches this reader too.
   */
  sessionHarnessOpened(driver: HarnessDriver): void {
    this.upgradeViewingDriver(driver);
  }

  sessionStateChanged(sessionId: string): void {
    const viewing = this.viewing;
    if (!viewing || viewing.live || viewing.sessionId !== sessionId) return;
    if (this.disposed) return;
    this.send({ type: "state", state: this.stateFor(viewing) });
  }

  /**
   * Swap a storage-backed view onto the harness that has just been opened for
   * it, WITHOUT re-attaching the transport.
   *
   * The runtime session is the same object either way — opening the harness
   * rebinds its adapter, it does not replace it — so the transcript stream the
   * browser is reading stays live across the swap. Re-attaching would instead
   * re-send the whole window, which a reader who just pressed Enter would see
   * as their transcript being rebuilt under the prompt they are sending. Only
   * the engine-state viewer moves, and the client is told the state the real
   * driver reports (steering, model, context).
   */
  private upgradeViewingDriver(driver: HarnessDriver): void {
    const viewing = this.viewing;
    // A live view moves only off a driver its store released: a session that
    // switched engines is driven by another instance under the same id.
    if (!viewing || viewing === driver) return;
    if (viewing.live && !viewing.released) return;
    if (
      viewing.sessionId !== driver.sessionId ||
      this.disposed ||
      sessionDriveRefusal(driver.sessionId)
    )
      return;
    if (this.engineStateViewer)
      this.engineStateViewer.live.removeViewer(this.engineStateViewer.viewer);
    this.engineStateViewer = undefined;
    this.viewing = driver;
    this.attachEngineStateViewer(driver);
    this.send({ type: "state", state: this.stateFor(driver) });
    this.send({
      type: "contextInfo",
      sessionId: driver.sessionId,
      info: driver.contextInfo(),
    });
  }

  /** Detach from the previous session and attach to a new one (pi or Claude). */
  private view(
    live: HarnessDriver,
    timelineCache?: TimelineCacheDescriptor,
  ): void {
    // An attach IS the newest intent: a session created or forked and viewed
    // synchronously here supersedes any load still acquiring.
    this.claimViewRequest(live.sessionId);
    // Nothing attaches to a closed socket (see `dispose`).
    if (this.disposed) return;
    // A cache-bearing request for the already-viewed session intentionally
    // reattaches: it is also the client's full-snapshot fallback if local cache
    // reconstruction fails. Ordinary duplicate view requests stay no-ops.
    if (this.viewing === live && !timelineCache) return;
    // Run-detail authorization is tied to the currently viewed parent session;
    // navigation releases held child topics before the new view is attached.
    this.leaveSessionView();
    const runtimeView = this.attachRuntimeView(live, timelineCache);
    this.viewing = live;
    this.runtimeView = runtimeView;
    // Re-emit any approval cards for this session AFTER the atomic snapshot
    // (which carries only the durable timeline), so the store-driven cards
    // reappear on reload/navigation, not just on live broadcast.
    for (const approval of approvalsForSession(live.sessionId)) {
      this.send({
        type: "approvalUpdate",
        sessionId: live.sessionId,
        approval,
      });
    }
    // Always, even empty: the client keeps the last list it saw for this
    // session, and a revoke made while it looked elsewhere must replace it.
    this.send({
      type: "approvalGrants",
      sessionId: live.sessionId,
      ...approvalGrantsPayload(live.sessionId),
    });
    // Same reasoning for pull-request cards: store-driven, so they must be
    // re-emitted after the atomic snapshot rather than assumed to be in it.
    for (const card of cardsForSession(live.sessionId)) {
      this.send({
        type: "pullRequestCardUpdate",
        sessionId: live.sessionId,
        card,
      });
    }
  }

  /**
   * Forward the engine's non-chat session envelopes to the client. The
   * RuntimeTransport owns the chat stream and run-state events, so without this
   * bridge engine metadata (`state`/`contextInfo`/`notice`) and store-backed
   * overlay updates (approval, peer-prompt cards, the user's prompt queue, a
   * failure told to this session) would be lost on the runtime path.
   * Viewed-chat run state remains on the runtime snapshot/event stream.
   */
  private attachEngineStateViewer(live: HarnessDriver): void {
    const viewer: Viewer = {
      send: (m: ServerMessage) => {
        if (
          m.type === "state" ||
          m.type === "contextInfo" ||
          m.type === "notice" ||
          m.type === "approvalUpdate" ||
          m.type === "approvalGrants" ||
          m.type === "pullRequestCardUpdate" ||
          m.type === "peerPromptCardUpdate" ||
          m.type === "promptQueue" ||
          (m.type === "error" &&
            m.target?.type === "session" &&
            m.target.id === live.sessionId)
        )
          this.send(m);
      },
    };
    live.addViewer(viewer);
    this.engineStateViewer = { live, viewer };
  }

  /**
   * Build a runtime-backed view.
   *
   * A storage-backed view (`viewSession.ts`) attaches with NO driver: the
   * transport renders the durable log through the runtime's detached adapter,
   * and the first thing that needs the provider upgrades the view
   * ({@link ensureViewingDriver}).
   */
  private attachRuntimeView(
    live: HarnessDriver,
    timelineCache?: TimelineCacheDescriptor,
  ): RuntimeBackedView {
    const driver = this.asRuntimePromptDriver(live);
    const viewer = { send: (m: ServerMessage) => this.send(m) };
    this.attachEngineStateViewer(live);
    // Viewed-chat running state is runtime-owned and travels on the snapshot/event
    // stream, not on SessionState. The state shell remains pure session metadata.
    return attachRuntimeViewToTransport(
      sessionRuntime,
      live.id,
      driver,
      viewer,
      {
        // Resolved per call, not captured: a storage-backed view is upgraded to
        // its real driver in place (`upgradeViewingDriver`), and the transport
        // must then report what THAT driver says.
        buildState: () => this.stateFor(this.viewSource(live)),
        buildContextInfo: () => this.viewSource(live).contextInfo(),
        ...(sessionDriveRefusal(live.id) ? { historyOnly: true } : {}),
        ...(timelineCache !== undefined ? { timelineCache } : {}),
      },
    );
  }

  /** Always project the supplied current view, never a captured engine state. */
  private stateFor(driver: HarnessDriver): SessionState {
    return buildSessionState(driver.sessionId, driver.nativeFacts(), (id) =>
      harnessRegistry.browserRuntimeOwner(id),
    );
  }

  /** The driver currently backing `attached`'s session — itself until upgraded. */
  private viewSource(attached: HarnessDriver): HarnessDriver {
    return this.viewing?.sessionId === attached.sessionId
      ? this.viewing
      : attached;
  }

  private claimViewRequest(target?: string): number {
    this.viewRequestSeq += 1;
    this.viewRequestTarget = target;
    return this.viewRequestSeq;
  }

  /**
   * Attach `live` for the request holding `ticket` — unless a newer intent
   * has claimed since, in which case nothing attaches and the caller must not
   * send the route message that would move the client to it either.
   *
   * THE RULE for every handler that ends in a view: claim the ticket after its
   * synchronous validation and before its FIRST `await` — not before the
   * acquisition, not before this call — and never claim again on the way.
   * Any await ahead of the claim (a model lookup, a worktree resolution, a
   * prompt build) is a window in which a newer `loadSession` completes, after
   * which the older operation would claim a later ticket and take the view
   * back. `sessionViewRace.test.ts` pins that window for each class of path.
   */
  private viewIfCurrent(
    ticket: number,
    live: HarnessDriver,
    timelineCache?: TimelineCacheDescriptor,
  ): boolean {
    if (!this.viewRequestIsCurrent(ticket)) return false;
    this.view(live, timelineCache);
    return true;
  }

  private viewRequestIsCurrent(ticket: number): boolean {
    return ticket === this.viewRequestSeq;
  }

  private detachRuntimeView(): void {
    this.runtimeView?.detach();
    this.runtimeView = undefined;
    if (this.engineStateViewer) {
      this.engineStateViewer.live.removeViewer(this.engineStateViewer.viewer);
      this.engineStateViewer = undefined;
    }
  }

  /**
   * Model + thinking level a session created from this view should start with.
   *
   * Read off the resident session when one is open, and off the viewed
   * session's metadata row otherwise: a session opened for READING has no
   * harness to ask (`viewSession.ts`), and falling back to the app default
   * there would silently change which model the next new session runs on — a
   * regression the reader would only notice after the first turn. Only a pi
   * model is carried, since the new session runs on pi. Synchronous, so a
   * caller can read it before claiming its view; {@link resolveViewedModel}
   * turns it into a model handle afterwards.
   */
  private viewedModelSelection(): ViewedModelSelection {
    if (this.viewing && sessionDriveRefusal(this.viewing.sessionId)) return {};
    if (isLiveSession(this.viewing)) {
      const { model, thinkingLevel } = this.viewing.modelSelection();
      return {
        ...(model && !isClaudeSdkModel(model)
          ? { model: { provider: model.provider, id: model.id } }
          : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
    }
    const meta = this.viewing
      ? sessionStore.get(this.viewing.sessionId)
      : undefined;
    const harness = meta && activeEngine(meta).harness;
    const provider =
      harness && isHarness(harness)
        ? (HARNESSES[harness].modelProvider ?? meta?.provider)
        : undefined;
    return {
      ...(provider &&
      meta?.model &&
      !isClaudeSdkModel({ provider, id: meta.model })
        ? {
            model: { provider, id: meta.model },
          }
        : {}),
      ...(meta?.thinkingLevel
        ? { thinkingLevel: meta.thinkingLevel as ThinkingLevel }
        : {}),
    };
  }

  /**
   * Resolve the carried model on the account chosen for the new session,
   * never on the source account's or global registry. Missing models retain
   * the engine's ordinary default-model behavior.
   */
  private async resolveViewedModel(
    selection: ViewedModelSelection,
    credentialProfileId: string,
  ): ReturnType<typeof piModelForAccount> {
    const model = selection.model;
    return model
      ? piModelForAccount(credentialProfileId, model.provider, model.id)
      : undefined;
  }

  /* --------------------------------- viewer -------------------------------- */

  send(message: ServerMessage): void {
    if (this.disposed) return;
    // Stamp the in-flight mutation's id onto its failure, so the client recovers
    // that exact change rather than whichever one is oldest.
    const scope = mutationScope.getStore();
    if (
      message.type === "error" &&
      scope?.connection === this &&
      message.requestId === undefined
    ) {
      // Recording the FAILURE is independent of stamping it. An uncorrelated
      // command has no id to carry, but it still refused — and triage reads
      // this outcome, so skipping the flag here silently processed a Task on
      // the error path.
      scope.failed = true;
      if (scope.requestId !== undefined)
        message = { ...message, requestId: scope.requestId };
    }
    const wireMessage = publicServerMessage(message);
    if (this.ws.readyState === this.ws.OPEN)
      this.ws.send(encodeServerFrame(JSON.stringify(wireMessage)));
  }

  /** Socket closed: detach only. The hub keeps the run alive and may evict it later. */
  dispose(): void {
    this.disposed = true;
    // A load still acquiring for this socket must not attach once it is gone:
    // a ghost transport would project every later event for nobody, and its
    // viewer would keep a pi session from idling out and mark it read on
    // every update. `view()` refuses after disposal too, for any caller that
    // claimed no ticket.
    this.claimViewRequest();
    this.permanentAssistantOff?.();
    this.permanentAssistantOff = undefined;
    hub.unregister(this);
    unsubscribeHostMetrics(this);
    this.leaveSessionView();
    // Release this connection's worktree watch refcounts.
    for (const worktreeId of this.watchedWorktrees)
      removeWorktreeViewer(worktreeId);
    this.watchedWorktrees.clear();
  }
}

/** The model a new session should carry from the viewed one, before it resolves. */
interface ViewedModelSelection {
  model?: { provider: string; id: string };
  thinkingLevel?: ThinkingLevel;
}

function readySettings(settings: AppSettings): Partial<AppSettings> {
  return {
    models: settings.models,
    // The first-run welcome introduces the assistant by its configured name
    // before Settings has ever been read.
    permanentAssistant: settings.permanentAssistant,
    // The composer's mic button renders from this, so the shell needs it on connect.
    speechToText: settings.speechToText,
    speechConversation: settings.speechConversation,
    speechSynthesis: settings.speechSynthesis,
    // The shell shows the Knowledge section, tab and route only while it is on.
    knowledgeBase: settings.knowledgeBase,
  };
}

/**
 * The ONE wire projection for session rows, with two rules: the server-internal
 * `file` handle never leaves the process, and the singleton Personal Assistant
 * is not an ordinary session — it lives behind its own entry point, so no list
 * a client renders may carry it.
 *
 * Structural on purpose — every message with a `sessions` array — rather than
 * an enumeration of message types: the leak that put the singleton back in the
 * sidebar was exactly a later sessions-carrying message that a per-type list
 * had never been extended for. A new one is covered the day it is added. It
 * assumes what is true of every such message today: a top-level `sessions`
 * array IS a list of session rows. The `sessions` topic's events are built
 * public already (`sessionsTopic.ts`).
 *
 * The binding lookup happens only for a message that actually carries rows —
 * every frame of a streaming run passes through here.
 */
function publicServerMessage(message: ServerMessage): ServerMessage {
  if ("sessions" in message && Array.isArray(message.sessions)) {
    const hidden = sessionListHiddenProbe();
    return {
      ...message,
      sessions: message.sessions
        .filter((session) => !hidden(session))
        .map(publicSessionListItem),
    };
  }
  return message;
}

function publicSessionListItem<T extends object>(item: T): Omit<T, "file"> {
  const { file: _file, ...publicItem } = item as T & { file?: unknown };
  return publicItem;
}

function cleanOptional(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

function normalizeTaskStatus(status: unknown): TaskStatus {
  return status === "doing" || status === "done" ? status : "todo";
}

function taskSchedulingForCreate(request: TaskSaveRequest) {
  const dueDate = cleanOptional(request.dueDate);
  const scheduledFor = cleanOptional(request.scheduledFor);
  return {
    ...(dueDate !== undefined ? { dueDate } : {}),
    ...(scheduledFor !== undefined ? { scheduledFor } : {}),
    ...(request.priority != null ? { priority: request.priority } : {}),
  };
}

function taskSchedulingForUpdate(request: TaskSaveRequest) {
  // `null` CLEARS the field, an absent key leaves it alone — so a value that
  // resolves to undefined must omit its key rather than carry undefined.
  const dueDate =
    request.dueDate === "" || request.dueDate === null
      ? null
      : cleanOptional(request.dueDate);
  const scheduledFor =
    request.scheduledFor === "" || request.scheduledFor === null
      ? null
      : cleanOptional(request.scheduledFor);
  return {
    ...(dueDate !== undefined ? { dueDate } : {}),
    ...(scheduledFor !== undefined ? { scheduledFor } : {}),
    ...(request.priority === null
      ? { priority: null }
      : request.priority !== undefined
        ? { priority: request.priority }
        : {}),
  };
}

function mergeSessionRefs(
  existing: TaskSessionRef[] | undefined,
  refs: TaskSessionRef[],
): TaskSessionRef[] {
  const merged: TaskSessionRef[] = [];
  const seen = new Set<string>();
  for (const ref of [...(existing ?? []), ...refs]) {
    if (!ref.sessionId) continue;
    const key = ref.sessionId;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}
