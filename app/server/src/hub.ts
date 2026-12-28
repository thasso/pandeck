import {
  isCodingAgentType,
  isHarness,
  isOpenAiCompatibleModelProvider,
  type BroadcastTopic,
  type ServerMessage,
} from "@assistant/shared";
import { sessionStore } from "./db/sessionStore.ts";
import { activeEngine } from "./harnesses/activeEngine.ts";
import { archivedSessionCount, type SessionListOptions } from "./sessions.ts";
import type { HarnessDriver, LiveSession, Viewer } from "./harness.ts";
import { sessionRuntime } from "./session/runtimeInstance.ts";
import { subscribeHarnessOpened } from "./session/runtimePrompt.ts";
import { viewSessionById } from "./viewSession.ts";
import { buildSessionState } from "./sessionState.ts";
import { taskLinkedSessionIds } from "./tasks.ts";
import {
  consumePostReloadContinuation,
  subscribeBrowserRuntimeChanges,
  type PostReloadContinuation,
} from "./mcp/toolGroups/registry.ts";
import { harnessRegistry } from "./harnesses/registry.ts";
import { subscribePickerModelsChanged } from "./harnesses/models.ts";
import { mergedSessionList } from "./harnesses/sessionList.ts";
import { setHostMetricsBroadcaster } from "./hostMetrics/index.ts";
import { setWorktreeBroadcaster } from "./worktrees/worktreeEvents.ts";
import {
  onPresenceChange,
  type PresenceChange,
} from "./worktrees/checkoutPresence.ts";
import { worktreeReadsPresenceKey } from "./worktrees/sessionCwd.ts";
import {
  worktreeIdBySession,
  worktreeIdForSession,
} from "./db/worktreeStore.ts";
import { setLibraryBroadcaster } from "./library/libraryPublish.ts";
import { setMemoryBroadcaster } from "./memoryEvents.ts";
import {
  setAppNotificationBroadcaster,
  deliverAppNotification,
} from "./webPush.ts";
import {
  announceAccountHealthChanged,
  initializeAccountHealth,
} from "./accountHealth.ts";
import { setGatewayStatusBroadcaster } from "./gatewayStatus.ts";
import { setCoderActivityBroadcaster } from "./coder/coderActivityReporter.ts";
import { setScheduleWakeBroadcaster } from "./schedules/scheduleWakeStatus.ts";
import { setOnboardingBroadcaster } from "./onboarding.ts";
import { setLoginHoldAnnouncer } from "./loginHolds.ts";
import {
  listCredentialProfiles,
  credentialProfileHasCredential,
  subscribeCredentialProfileChanges,
  subscribeCredentialProfileDeleted,
} from "./credentialProfiles.ts";
import { setUsageBroadcaster } from "./usageCache.ts";
import { onSettingsChanged } from "./settingsService.ts";
import { setWorkflowBroadcaster } from "./workflowRuns.ts";
import {
  notifyCommentChanges,
  notifyCommentMetadataChanges,
  setCommentBroadcaster,
} from "./comments/commentEvents.ts";
import {
  setCommentChangeNotifier,
  setCommentMetadataChangeNotifier,
} from "./comments/commentChanges.ts";
import { errorText } from "./errors.ts";
import {
  sessionListRevisions,
  touchSessionRows,
} from "./db/sessionListChanges.ts";
import { startPeerDeadlineClock } from "./db/peerDeadlineClock.ts";
import { startSessionListSweep } from "./sessionsTopic.ts";
import { permanentAssistantStore } from "./db/permanentAssistantStore.ts";
import { permanentAssistantUnread } from "./permanentAssistantUnread.ts";
import {
  attachStateTopics,
  flushStateTopicsForTests,
  publishSessionRowsNow,
  stateTopicFor,
} from "./stateTopics.ts";

/**
 * Grace period between announcing a dev reload and exiting. The run has already
 * finished (we defer until idle), so this just gives the client a beat to render
 * the completed response and show the "restarting" banner before the socket drops.
 */
const RELOAD_GRACE_MS = 1500;
/**
 * Once all runs are idle, wait one extra beat before exiting so SDK/session
 * persistence and any asynchronous cleanup kicked off by agent_end can settle.
 */
const RELOAD_IDLE_SETTLE_MS = 1200;

export interface LifecycleDrainParticipant {
  /** Synchronous gate, called as soon as reload or shutdown starts. */
  closeAdmissions(): void;
  /** Called once after prompted turns finish and before the clean-exit marker. */
  drain(): Promise<void>;
}

/**
 * Send one message to each viewer. A viewer whose `send` throws neither stops
 * delivery to the rest nor goes unnoticed: once every viewer was tried, the
 * failures throw together.
 */
function sendToEach(viewers: Iterable<Viewer>, message: ServerMessage): void {
  const failures: unknown[] = [];
  for (const viewer of viewers) {
    try {
      viewer.send(message);
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      `${message.type}: ${failures.length} connection(s) failed: ${failures
        .map(errorText)
        .join("; ")}`,
    );
}

/** Object-addressed comment delivery shared by the live hub and isolation tests. */
export function broadcastCommentEventToViewers(
  viewers: Iterable<Viewer>,
  target: import("@assistant/shared").CommentTarget,
  message: import("@assistant/shared").CommentEventsMessage,
): void {
  for (const viewer of viewers) {
    if (viewer.wantsComments?.(target)) viewer.send(message);
  }
}

/**
 * Process-global registry of open connections. Which engine holds a session is
 * the harness registry's to answer (`harnesses/registry.ts`), and session
 * creation, forks, renames and removal go through `harnesses/`; pi images and
 * the merged listing still read {@link piStore} and {@link claudeSdkStore}.
 * Keeps every tab's session list in sync.
 */
class SessionHub {
  private connections = new Set<Viewer>();
  /** A dev reload has been requested and is waiting for every active run to finish. */
  private reloadQueued = false;
  /** Guards against firing the exit timer more than once. */
  private reloadTriggered = false;
  private readonly lifecycleDrainParticipants =
    new Set<LifecycleDrainParticipant>();
  private lifecycleDrainPromise: Promise<void> | undefined;
  private lifecycleDrainFinished = false;
  /** Timer for the small idle-settle delay before the actual process exit. */
  private reloadSettleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Archived count last broadcast; advances only after a send that did not throw. */
  private lastArchivedSessionCount: number | undefined;
  /** `<singleton id>@<revision>` at the last successful unread publication. */
  private permanentAssistantUnreadMarker: string | undefined;
  private lastPermanentAssistantUnread: boolean | undefined;
  /** Sessions task-linked at the previous Task flush; see `refreshTaskLinkedSessions`. */
  private taskLinkedSessions = new Set<string>();

  constructor() {
    // The host object inverts the session→hub calls so no engine imports hub.ts.
    startPeerDeadlineClock();
    startSessionListSweep();
    harnessRegistry.setHost({
      sessionRowsChanged: (ids) => touchSessionRows(ids),
      noteRunStarted: () => this.noteRunStarted(),
      checkPendingReload: () => this.checkPendingReload(),
      isReloadQueued: () => this.isReloadQueued(),
      buildSessionState: (sessionId, facts) =>
        buildSessionState(sessionId, facts, (id) =>
          harnessRegistry.browserRuntimeOwner(id),
        ),
    });
    subscribeBrowserRuntimeChanges(() => {
      for (const session of harnessRegistry.resident())
        if (isCodingAgentType(session.agentType)) session.broadcastState();
    });
    attachStateTopics((topic, msg) => this.broadcastTopic(topic, msg));
    // After the topic's own audit rebaseline, in this order.
    stateTopicFor("sessions")!.onPublished(() =>
      this.publishArchivedSessionCount(),
    );
    stateTopicFor("sessions")!.onPublished(() =>
      this.publishPermanentAssistantUnreadIfMoved(),
    );
    // A published Task change may have moved a session's task back-links.
    stateTopicFor("tasks")!.onPublished(() => this.refreshTaskLinkedSessions());
    // Background work moves only its owners' `backgroundActivity`, which its
    // store touches at the write (`backgroundWorkStore` `markStateChanged`).
    sessionRuntime.subscribeEvents((sessionId, event) => {
      if (event.type === "runStateChanged") touchSessionRows([sessionId]);
    });
    // Same inversion for worktree domain modules: they push through this seam
    // instead of importing hub.ts.
    setWorktreeBroadcaster({
      broadcast: (msg) => this.broadcastTopic("worktrees", msg),
      broadcastWorktree: (worktreeId, msg) => {
        for (const c of this.connections) {
          if (c.wantsWorktree?.(worktreeId)) c.send(msg);
        }
      },
    });
    // A checkout's side answered differently than before (D14): the list's
    // `worktreeMissing` and the banner of every session reading that answer
    // are rebuilt. Rebuilding reads the cache again, which probes once more;
    // an unchanged answer notifies nothing, so this settles.
    onPresenceChange((changes) => this.checkoutPresenceChanged(changes));
    // The libraries' only path to browsers: one topic each, one list shape.
    setLibraryBroadcaster({
      broadcast: (msg, topic) => this.broadcastTopic(topic, msg),
    });
    setCommentBroadcaster({
      broadcast: (target, msg) =>
        broadcastCommentEventToViewers(this.connections, target, msg),
    });
    setCommentChangeNotifier(notifyCommentChanges);
    setCommentMetadataChangeNotifier(notifyCommentMetadataChanges);
    setMemoryBroadcaster({ broadcastAll: (msg) => this.broadcastAll(msg) });
    setWorkflowBroadcaster({
      broadcast: (msg) => this.broadcastTopic("workflow", msg),
    });
    // Web Push cannot reach a client with no push service (the native shell),
    // so every alert also goes out live to whoever is connected; the client
    // decides whether it is the one that must raise it.
    setAppNotificationBroadcaster({
      broadcastAll: (notification) =>
        this.broadcastAll({ type: "appNotification", ...notification }),
    });
    initializeAccountHealth({
      broadcast: (message) => this.broadcastAll(message),
      push: deliverAppNotification,
      profiles: listCredentialProfiles,
      hasCredential: credentialProfileHasCredential,
      subscribeChanges: subscribeCredentialProfileChanges,
      subscribeDeleted: subscribeCredentialProfileDeleted,
    });
    setLoginHoldAnnouncer(announceAccountHealthChanged);
    setGatewayStatusBroadcaster((message) => this.broadcastAll(message));
    setCoderActivityBroadcaster((message) => this.broadcastAll(message));
    setScheduleWakeBroadcaster((message) => this.broadcastAll(message));
    setOnboardingBroadcaster((message) => this.broadcastAll(message));
    // The usage cache never fetches headlessly, so it asks the hub whether any
    // browser is attached at all before doing background work.
    setUsageBroadcaster({
      broadcast: (msg) => this.broadcastTopic("usage", msg),
      hasClients: () => this.connections.size > 0,
    });
    // Its sampler runs only while a connection holds the topic; connections
    // report taking and releasing it (`docs/host-metrics.md`).
    setHostMetricsBroadcaster((msg) => this.broadcastTopic("hostMetrics", msg));
    // Settings carry per-connection URLs (OAuth redirect URIs), so each client
    // builds its own copy instead of receiving one shared message.
    onSettingsChanged((change) => {
      for (const viewer of this.connections) {
        try {
          viewer.settingsChanged?.(change);
        } catch (err) {
          console.warn("[settings] push to a client failed:", errorText(err));
        }
      }
    });
    const pushModels = () => {
      for (const viewer of this.connections) {
        try {
          viewer.modelsChanged?.();
        } catch (err) {
          console.warn("[models] push to a client failed:", errorText(err));
        }
      }
    };
    // An OpenAI-compatible account's models are its endpoint's: an edit, a
    // test or a removal changes what every picker offers.
    const compatibleModelsChanged = (profileId: string) => {
      if (isOpenAiCompatibleModelProvider(profileId)) pushModels();
    };
    subscribeCredentialProfileChanges(compatibleModelsChanged);
    subscribeCredentialProfileDeleted(compatibleModelsChanged);
    // So does a catalog the periodic refresh brought in, a Claude account's
    // listing, or a Claude account enabled, disabled or deleted. Clients treat
    // every `models` push as an invalidation of the per-account projection.
    subscribePickerModelsChanged(pushModels);
    subscribeHarnessOpened((sessionId) => this.sessionHarnessOpened(sessionId));
  }

  register(v: Viewer): void {
    this.connections.add(v);
  }

  unregister(v: Viewer): void {
    this.connections.delete(v);
  }

  /**
   * Deleting a session is a view transition for EVERY connection, not only the
   * one that asked: the driver and runtime about to be disposed are shared, so
   * a viewer left attached would keep routing commands into them and keep a
   * transcript nobody can reach. Each viewer detaches and tells its client,
   * synchronously, before the caller tombstones and evicts.
   */
  clearSessionViews(sessionId: string): void {
    for (const c of this.connections) c.sessionRemoved?.(sessionId);
  }

  /**
   * A session someone was only LOOKING at now has a harness behind it. Every
   * connection showing it through a {@link ViewSession} re-attaches to the real
   * driver, so live state (steering, model, run events) reaches readers who did
   * not open it themselves.
   */
  private sessionHarnessOpened(sessionId: string): void {
    const driver = this.getLiveById(sessionId);
    if (!driver) return;
    for (const c of this.connections) c.sessionHarnessOpened?.(driver);
  }

  /**
   * A session's stored metadata changed: every viewer showing it detached
   * resends its state from the row. Opens no harness.
   */
  sessionStateChanged(sessionId: string): void {
    for (const c of this.connections) c.sessionStateChanged?.(sessionId);
  }

  private checkoutPresenceChanged(changes: readonly PresenceChange[]): void {
    const keys = new Set(changes.map((change) => change.key));
    const reads = (sessionId: string) => {
      const worktreeId = worktreeIdForSession(sessionId);
      return !!worktreeId && worktreeReadsPresenceKey(worktreeId, keys);
    };
    // Every row in such a worktree, resident or not: its `worktreeMissing`
    // reads the answer that just changed. Synchronous with `apply`.
    const readingWorktrees = new Map<string, boolean>();
    touchSessionRows(
      [...worktreeIdBySession()]
        .filter(([, worktreeId]) => {
          let reads = readingWorktrees.get(worktreeId);
          if (reads === undefined) {
            reads = worktreeReadsPresenceKey(worktreeId, keys);
            readingWorktrees.set(worktreeId, reads);
          }
          return reads;
        })
        .map(([sessionId]) => sessionId),
    );
    for (const session of harnessRegistry.resident())
      if (reads(session.sessionId)) session.broadcastState();
    for (const sessionId of this.viewedSessionIds())
      if (reads(sessionId)) this.sessionStateChanged(sessionId);
  }

  /** The sessions some connected viewer is showing right now. */
  viewedSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const c of this.connections) {
      const id = c.viewingSessionId?.();
      if (id) ids.add(id);
    }
    return ids;
  }

  consumePostReloadContinuation(): PostReloadContinuation | undefined {
    return consumePostReloadContinuation();
  }

  /** Connect and live delivery share one cache; a late read cannot regress it. */
  async sendPermanentAssistantUnreadTo(viewer: Viewer): Promise<void> {
    if (this.lastPermanentAssistantUnread === undefined) {
      const unread = await permanentAssistantUnread();
      if (this.lastPermanentAssistantUnread === undefined)
        this.lastPermanentAssistantUnread = unread;
    }
    viewer.send({
      type: "permanentAssistantUnread",
      unread: this.lastPermanentAssistantUnread ?? false,
    });
  }

  /** The marker advances only when every connection took the message. */
  private publishPermanentAssistantUnread(unread: boolean): void {
    if (unread === this.lastPermanentAssistantUnread) return;
    sendToEach(this.connections, { type: "permanentAssistantUnread", unread });
    this.lastPermanentAssistantUnread = unread;
  }

  /**
   * Re-publish one session-list row now, even when it equals what clients
   * hold: an authoritative refresh replacing a client's optimistic guess (a
   * refused delete, a blocked settle). The fresh revision supersedes the
   * guess; the row is on the wire when this returns, so the caller's error
   * follows it.
   */
  republishSessionRow(sessionId: string): void {
    touchSessionRows([sessionId]);
    publishSessionRowsNow();
  }

  /**
   * Publish the session-list rows touched so far, now (`stateTopics.ts`); for
   * modules that reach the hub lazily. Synchronous, outside transactions.
   */
  publishSessionRowsNow(): void {
    publishSessionRowsNow();
  }

  /** The `sessions` listener: the archived count, when it moved. */
  /**
   * Boot: the archived count clients' `sessionList` snapshots carry, so the
   * first publication only signals a count that moved after it.
   */
  seedArchivedSessionCount(): void {
    this.lastArchivedSessionCount = archivedSessionCount();
  }

  private publishArchivedSessionCount(): void {
    const count = archivedSessionCount();
    if (count === this.lastArchivedSessionCount) return;
    this.broadcastTopic("sessions", { type: "archivedSessionCount", count });
    this.lastArchivedSessionCount = count;
  }

  /**
   * The `sessions` listener: the singleton's unread scalar, recomputed when
   * its stamped revision (or the binding) moved since the last successful
   * run. Its row never travels; this scalar is how clients see it.
   */
  private publishPermanentAssistantUnreadIfMoved(): void {
    const id = permanentAssistantStore.sessionId();
    const marker = id ? `${id}@${sessionListRevisions([id]).get(id) ?? 0}` : "";
    if (marker === this.permanentAssistantUnreadMarker) return;
    const [row] = id
      ? mergedSessionList({ includeArchived: true, onlyIds: new Set([id]) })
      : [];
    this.publishPermanentAssistantUnread(Boolean(row?.unread));
    this.permanentAssistantUnreadMarker = marker;
  }

  listSessions(
    opts: SessionListOptions = {},
  ): ReturnType<typeof mergedSessionList> {
    return mergedSessionList(opts);
  }

  archivedSessionCount(): number {
    return archivedSessionCount();
  }

  /**
   * The driver for OUR session id, opening it from disk when it is not resident:
   * the single entry point the id-only `/sessions/<id>` routing uses. The
   * registry decides the engine (`harnesses/registry.ts`), from the metadata
   * row or, without one, from what an engine has on disk. Undefined when
   * nothing holds the session or its row is tombstoned, or when a pi session
   * has no native transcript to reopen from.
   */
  async acquireById(id: string): Promise<LiveSession | undefined> {
    return harnessRegistry.acquireById(id);
  }

  /**
   * What a READER needs to show session `id`: the resident driver when one
   * exists, otherwise a storage-backed {@link ViewSession} that renders the
   * session without opening its harness (see `viewSession.ts`). Synchronous by
   * construction — that is the whole point, since the open it avoids is what
   * made loading a long session take seconds.
   *
   * Undefined means there is nothing to show: no live session and no metadata
   * row (an optimistic id, or one already deleted).
   */
  viewById(id: string): HarnessDriver | undefined {
    const row = sessionStore.getIncludingDeleted(id);
    if (row && !isHarness(activeEngine(row).harness))
      return viewSessionById(id, row);
    return this.getLiveById(id) ?? (row ? viewSessionById(id, row) : undefined);
  }

  /**
   * Synchronous lookup of an already-resident {@link HarnessDriver} for our id,
   * across both engines (`harnesses/registry.ts`), without loading or reopening
   * anything. Undefined if the session isn't currently live in memory.
   */
  getLiveById(id: string): LiveSession | undefined {
    return harnessRegistry.residentById(id);
  }

  /**
   * Test seam: end every pending broadcast window now, as its timer would.
   * Writes made before the call still coalesce into one flush per domain; the
   * test only stops sleeping through the debounce. Resolves once a pending
   * session-list flush has sent.
   */
  async flushPendingBroadcastsForTests(): Promise<void> {
    flushStateTopicsForTests();
    // A post-publish listener (Task back-links) may have touched session rows.
    publishSessionRowsNow();
  }

  /** The `tasks` kernel's post-publish listener: runs after every Task flush. */
  private refreshTaskLinkedSessions(): void {
    // Session state carries a session's TASK BACK-LINKS, so only sessions that
    // are (or just stopped being) linked to a Task can have changed. Rebuilding
    // it for every live session meant one Task edit re-ran `toolExposure()` and
    // `peerPromptThreadsFor()` for every open conversation.
    const linked = taskLinkedSessionIds();
    // A session whose LAST task link was just removed is no longer in the index
    // but still shows the stale link, so it gets one final refresh.
    const targets = new Set([...linked, ...this.taskLinkedSessions]);
    this.taskLinkedSessions = linked;
    for (const session of harnessRegistry.resident())
      if (targets.has(session.sessionId)) session.broadcastState();
  }

  /** A session's prompt queue changed: its viewers get the complete new state. */
  broadcastPromptQueue(
    sessionId: string,
    queue: import("@assistant/shared").PromptQueueState,
  ): void {
    this.sendToSessionViewers(sessionId, {
      type: "promptQueue",
      sessionId,
      queue,
    });
  }

  /**
   * How many background-work updates wait for this session, and how many it
   * was given without finishing them, told to its viewers.
   */
  broadcastBackgroundUpdateQueue(
    sessionId: string,
    count: number,
    unhandled: {
      count: number;
      batch: import("@assistant/shared").BackgroundHandlingRef[];
    },
  ): void {
    this.sendToSessionViewers(sessionId, {
      type: "backgroundUpdateQueue",
      sessionId,
      count,
      ...(unhandled.count > 0
        ? { unhandled: unhandled.count, unhandledBatch: unhandled.batch }
        : {}),
    });
  }

  broadcastPeerPromptQueue(
    sessionId: string,
    items: import("@assistant/shared").QueuedPeerPrompt[],
  ): void {
    this.sendToSessionViewers(sessionId, {
      type: "peerPromptQueue",
      sessionId,
      items,
    });
  }

  /** A failure that belongs to one session, told to that session's viewers. */
  reportSessionError(sessionId: string, message: string): void {
    this.sendToSessionViewers(sessionId, {
      type: "error",
      message,
      target: { type: "session", id: sessionId },
    });
  }

  /** Broadcast an approvalUpdate to viewers of the specific origin session only. */
  broadcastApprovalUpdate(
    sessionId: string,
    approval: import("@assistant/shared").ApprovalCard,
  ): void {
    this.sendToSessionViewers(sessionId, {
      type: "approvalUpdate",
      sessionId,
      approval,
    });
  }

  /** Broadcast a session's approval grants to that session's viewers only. */
  broadcastApprovalGrants(
    sessionId: string,
    payload: import("./pendingApprovals.ts").ApprovalGrantsPayload,
  ): void {
    this.sendToSessionViewers(sessionId, {
      type: "approvalGrants",
      sessionId,
      ...payload,
    });
  }

  /** Viewers of a resident session get it; with none resident, every tab does. */
  private sendToSessionViewers(
    sessionId: string,
    msg: import("@assistant/shared").ServerMessage,
  ): void {
    const session = harnessRegistry.residentById(sessionId);
    if (session) session.broadcast(msg);
    else this.broadcastAll(msg);
  }

  /** Broadcast a pullRequestCardUpdate to viewers of the card's origin session only. */
  broadcastPullRequestCardUpdate(
    card: import("@assistant/shared").PullRequestCard,
  ): void {
    const msg: import("@assistant/shared").ServerMessage = {
      type: "pullRequestCardUpdate",
      sessionId: card.sessionId,
      card,
    };
    this.sendToSessionViewers(card.sessionId, msg);
  }

  /** Broadcast a targeted peer-prompt card lifecycle patch to viewers of one session. */
  broadcastPeerPromptCardUpdate(
    sessionId: string,
    update: {
      messageKey: string;
      state: import("@assistant/shared").PeerPromptState;
      failureReason?: string;
      interruption?: import("@assistant/shared").PeerPromptInterruption;
      settledReason?: string;
      withdrawnReason?: string;
      withdrawable?: boolean;
    },
  ): void {
    const msg: import("@assistant/shared").ServerMessage = {
      type: "peerPromptCardUpdate",
      sessionId,
      ...update,
    };
    this.sendToSessionViewers(sessionId, msg);
  }

  /* ----------------------------- dev reload ----------------------------- */

  private broadcastAll(message: ServerMessage): void {
    for (const c of this.connections) c.send(message);
  }

  /**
   * Send to the connections currently SHOWING this domain's list. A Task
   * mutation used to push ~147 KB to every connected browser, including phones
   * sitting in a conversation; a connection now declares what it displays
   * (`BroadcastTopic`), and a viewer that never subscribed receives nothing —
   * which is correct, since subscribing is what delivers the snapshot.
   */
  private broadcastTopic(topic: BroadcastTopic, message: ServerMessage): void {
    sendToEach(
      [...this.connections].filter((c) => c.wantsTopic?.(topic)),
      message,
    );
  }

  /**
   * Number of sessions with an active turn — pi agents AND in-process Claude SDK
   * sessions. A dev reload must wait for any streaming turn to finish.
   */
  /** Someone is looking at this session in a visible, focused window. */
  sessionAttended(sessionId: string): boolean {
    for (const viewer of this.connections)
      if (viewer.attendedSessionId?.() === sessionId) return true;
    return false;
  }

  // Activity observers can sample on the runtime's running event, which a
  // prompt emits before the harness sets its own flag. Drain still uses the
  // harness count alone.
  runningCount({
    includeRuntime = false,
  }: { includeRuntime?: boolean } = {}): number {
    return harnessRegistry
      .resident()
      .filter(
        (session) =>
          session.isRunning ||
          (includeRuntime && sessionRuntime.isRunning(session.sessionId)),
      ).length;
  }

  /**
   * Register work that shares the process lifecycle authority. Participants do
   * not affect `runningCount`; they close admission immediately, then drain only
   * after ordinary prompted turns have reached their safe boundary.
   */
  registerLifecycleDrainParticipant(
    participant: LifecycleDrainParticipant,
  ): () => void {
    this.lifecycleDrainParticipants.add(participant);
    return () => this.lifecycleDrainParticipants.delete(participant);
  }

  /** True while a requested reload is pending or already exiting. */
  isReloadQueued(): boolean {
    return this.reloadQueued || this.reloadTriggered;
  }

  /** A run just started; cancel any idle-settle countdown for a queued reload. */
  noteRunStarted(): void {
    if (!this.reloadQueued || this.reloadTriggered) return;
    if (this.reloadSettleTimer) {
      clearTimeout(this.reloadSettleTimer);
      this.reloadSettleTimer = undefined;
    }
    this.broadcastReloadPending();
  }

  /**
   * Production/systemd shutdown path: reuse the reload drain so no new pi prompts
   * start, active turns finish, and the process exits
   * through the normal DB close hook. The optional force timer is a last resort;
   * systemd's TimeoutStopSec should be comfortably higher than normal turns.
   */
  requestGracefulShutdown(opts: { forceAfterMs?: number } = {}): void {
    this.requestReload();
    if (opts.forceAfterMs === undefined || opts.forceAfterMs <= 0) return;
    setTimeout(() => {
      if (this.reloadTriggered) return;
      console.warn(
        `[shutdown] forcing shutdown after ${opts.forceAfterMs}ms with ${this.runningCount()} active session(s).`,
      );
      this.triggerReload();
    }, opts.forceAfterMs).unref();
  }

  sendReloadStateTo(v: Viewer): void {
    if (this.reloadTriggered)
      v.send({
        type: "devReload",
        phase: "reloading",
        runningCount: this.runningCount(),
      });
    else if (this.reloadQueued)
      v.send({
        type: "devReload",
        phase: "pending",
        runningCount: this.runningCount(),
      });
  }

  private broadcastReloadPending(): void {
    this.broadcastAll({
      type: "devReload",
      phase: "pending",
      runningCount: this.runningCount(),
    });
  }

  /**
   * Dev-only: a server/shared file changed. Queue a global reload, announce it
   * to every client, wait for every live session to become idle, then wait one
   * extra settle delay before exiting. The dev supervisor respawns the server
   * and clients auto-reconnect.
   */
  requestReload(): void {
    if (this.reloadTriggered) return;
    if (!this.reloadQueued) {
      for (const participant of this.lifecycleDrainParticipants) {
        try {
          participant.closeAdmissions();
        } catch (error) {
          console.warn("[shutdown] lifecycle admission close failed:", error);
        }
      }
    }
    this.reloadQueued = true;
    this.broadcastReloadPending();
    this.checkPendingReload();
  }

  /** Re-check after a run ends whether a deferred reload can now proceed. */
  checkPendingReload(): void {
    if (!this.reloadQueued || this.reloadTriggered) return;
    const running = this.runningCount();
    if (running > 0) {
      if (this.reloadSettleTimer) {
        clearTimeout(this.reloadSettleTimer);
        this.reloadSettleTimer = undefined;
      }
      this.broadcastReloadPending();
      return;
    }
    if (!this.lifecycleDrainFinished) {
      if (!this.lifecycleDrainPromise) {
        this.lifecycleDrainPromise = Promise.all(
          [...this.lifecycleDrainParticipants].map((participant) =>
            Promise.resolve().then(() => participant.drain()),
          ),
        )
          .then(() => {
            this.lifecycleDrainFinished = true;
            this.checkPendingReload();
          })
          .catch((error) => {
            // A failed participant may not authorize a CLEAN exit. The outer
            // graceful-shutdown force timer remains the bounded unclean path.
            console.warn(
              "[shutdown] lifecycle participant drain failed:",
              error,
            );
          });
      }
      return;
    }
    if (this.reloadSettleTimer) return;
    this.broadcastReloadPending();
    this.reloadSettleTimer = setTimeout(() => {
      this.reloadSettleTimer = undefined;
      if (!this.reloadQueued || this.reloadTriggered) return;
      if (this.runningCount() > 0) {
        this.checkPendingReload();
        return;
      }
      this.triggerReload();
    }, RELOAD_IDLE_SETTLE_MS);
  }

  private triggerReload(): void {
    if (this.reloadTriggered) return;
    if (this.reloadSettleTimer) {
      clearTimeout(this.reloadSettleTimer);
      this.reloadSettleTimer = undefined;
    }
    this.reloadQueued = false;
    this.reloadTriggered = true;
    this.broadcastAll({
      type: "devReload",
      phase: "reloading",
      runningCount: this.runningCount(),
    });
    // The response is already shown; let the client render it and the banner
    // before the socket drops and it reconnects to the respawned server.
    setTimeout(() => process.exit(0), RELOAD_GRACE_MS);
  }
}

export const hub = new SessionHub();
