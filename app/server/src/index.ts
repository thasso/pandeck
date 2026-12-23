// FIRST: refuse to start on a DATA_DIR another live server holds, before any
// module below opens the database or writes under it.
import { serverBootLock } from "./serverBootLock.ts";
// Next: under Bun, SIGUSR1 would otherwise end the process during boot.
import "./heapSnapshotSignal.ts";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { WebSocketServer } from "ws";
import type {
  GithubLinkedIssuesResponse,
  TicketSearchResponse,
  JiraLinkedIssuesResponse,
  PromptRefineRequest,
  PromptRefineResponse,
  PromptSuggestRequest,
  PromptSuggestResponse,
  SpeechTranscribeResponse,
  TimelineCacheDescriptor,
  AccountPickPreviewRequest,
} from "@assistant/shared";
import {
  COMPRESSED_SERVER_FRAME_MIN_BYTES,
  isAccountKind,
  isThinkingLevel,
  normalizeGithubIssueRefs,
} from "@assistant/shared";
import type {
  PortForwardGrantRequest,
  PortForwardGrantRevokeRequest,
} from "@assistant/shared/portForwarding";
import { formatBuildInfo } from "@assistant/shared/buildInfo";
import {
  CODER_APP_STATUS,
  DATA_DIR,
  GATEWAY_ENABLED,
  GATEWAY_RELAY,
  GATEWAY_PORT,
  GATEWAY_SOCKET,
  HOST,
  IS_PROD,
  PORT,
  PUBLIC_BASE_URL,
} from "./config.ts";
import { authTokenStartupMessage, resolveAuthToken } from "./authToken.ts";
import { scrubInstanceEnvironment } from "./instanceEnv.ts";
import {
  DESKTOP_SHELL,
  DESKTOP_SHELL_PID,
  isLoopbackHostHeader,
  stopWhenShellExits,
} from "./desktopShell.ts";
import { startSpawnBroker } from "./spawnBroker.ts";
import { ignoreCollectedFileHandle } from "./collectedFileHandle.ts";
import { startInProcessWorker } from "./workers/inProcessWorker.ts";
import { startGatewayClientLink } from "./gatewayClientLink.ts";
import { registerCoderApproval } from "./coderApproval.ts";
import {
  createRemoteCompatAccount,
  patchRemoteCompatEndpoint,
  remoteCompatActive,
  testRemoteCompatEndpoint,
} from "./remoteCompatAccounts.ts";
import { followGatewayCredentialStatuses } from "./gatewayHealth.ts";
import {
  createRemoteAccount,
  deleteRemoteAccount,
  remoteLoginsActive,
} from "./remoteLogins.ts";
import { startGatewayLink } from "./gatewayLink.ts";
import { followGatewayStatus } from "./gatewayStatus.ts";
import { followCoderActivity } from "./coder/coderActivityReporter.ts";
import {
  clearUnfinishedProfileLogin,
  followLoginHoldStatuses,
} from "./loginHolds.ts";
import { startChildOomScoreRelease } from "./childOomScore.ts";
import { memoryLogLine, startMemoryLog } from "./memoryLog.ts";
import { assertPromptAssets } from "./promptAssets.ts";
import { verifyRequiredHostTools } from "./hostTools.ts";
import { Connection } from "./connection.ts";
import {
  handleGooglePreviewRequest,
  isGooglePreviewPath,
} from "./googlePreviewHttp.ts";
import {
  redeemOpenAiResetCredit,
  usageProfileForSession,
} from "./harnesses/usage.ts";
import { modelsByAccount } from "./harnesses/models.ts";
import { pickAccount } from "./accountRouter.ts";
import { startClaudeCredentialStatusChecks } from "./claudeCredentialStatus.ts";
import {
  createCredentialProfile,
  credentialProfileById,
  credentialProfileSummaryById,
  defaultClaudeProfileId,
  defaultOpenAiProfileId,
  noAccountError,
  deleteCredentialProfile,
  listCredentialProfiles,
  patchSettingsCredentialProfile,
  openAiCompatibleEndpointPatch,
  patchOpenAiCompatibleEndpoint,
  subscribeCredentialProfileChanges,
  testOpenAiCompatibleProfile,
} from "./credentialProfiles.ts";
import {
  checkOnboarding,
  finishOnboarding,
  initOnboarding,
  persistFirstRunMemoryOptOut,
} from "./onboarding.ts";
import { APP_SETTINGS_PATH } from "./appSettingsFile.ts";
import {
  markUsageProfileDirty,
  readUsageSnapshot,
  revalidateUsage,
} from "./usageCache.ts";
import {
  clearProfilePins,
  listCredentialProfilesWithUsage,
} from "./credentialProfileUsage.ts";
import {
  modelRuntimeForProfile,
  startClaudeAccountModelRefresh,
  startModelCatalogRefresh,
  warmCredentialProfileModelRuntimes,
  linkPiToolBinaries,
  homeTranscriptImportStartupRefusal,
} from "./harnesses/boot.ts";
import {
  codexLoginDriver,
  renewCodexCredential,
} from "./harnesses/gatewayPorts.ts";
import { claudeLoginDriver } from "./claudeLoginDriver.ts";
import { harnessRegistry } from "./harnesses/registry.ts";
import { stampSwitchedBindingRuns } from "./harnesses/engineSwitch.ts";
import {
  createGoogleOAuthStartUrl,
  handleGoogleOAuthCallback,
} from "./googleSettings.ts";
import { handleGoogleOAuthPrepare } from "./googleOAuthApi.ts";
import {
  createSlackOAuthStartUrl,
  handleSlackOAuthCallback,
} from "./slackSettings.ts";
import {
  createTempoOAuthStartUrl,
  handleTempoOAuthCallback,
} from "./tempoSettings.ts";
import { getJiraReadConfig } from "./jiraSettings.ts";
import {
  JiraGatewayNotConnected,
  JiraGatewaySiteMismatch,
} from "./remoteJira.ts";
import { jiraIssueUrl, resolveJiraIssueInfos } from "./jiraClient.ts";
import { resolveGithubLinkedIssues } from "./githubLinkedIssues.ts";
import {
  githubConfigForRepo,
  githubConfigForUnscopedSearch,
} from "./githubSettings.ts";
import { searchTickets } from "./ticketSearch.ts";
import { slackSocketMode } from "./slackSocketMode.ts";
import {
  announceSettingsWritten,
  onSettingsChanged,
} from "./settingsService.ts";
import { watchSignInCards } from "./settingsInput.ts";
import {
  startSlackShortcutIntake,
  stopSlackShortcutIntake,
} from "./slackShortcutIntake.ts";
import {
  resumePermanentAssistantIntake,
  startPermanentAssistant,
  stopPermanentAssistant,
} from "./permanentAssistant.ts";
import {
  startMemoryMaintenance,
  stopMemoryMaintenance,
} from "./memory/memoryScheduler.ts";
import {
  startSlackAssistantChat,
  stopSlackAssistantChat,
} from "./slackAssistantChat.ts";
import { hub } from "./hub.ts";
import { captureSessionListBaseline } from "./sessionsTopic.ts";
import {
  backgroundUpdateQueueChanged,
  installBackgroundUpdateQueue,
} from "./backgroundUpdateQueue.ts";
import { backgroundWorkSupervisor } from "./backgroundWork/supervisor.ts";
import { registerServerTaskBackend } from "./serverTasks.ts";
import { backgroundDeliveryOutboxStore } from "./db/backgroundDeliveryOutboxStore.ts";
import {
  touchAllSessionRows,
  touchSessionRows,
} from "./db/sessionListChanges.ts";
import { setArtifactRetentionGuard } from "./mcp/toolGroups/packRuntime.ts";
import {
  BackgroundCompletionDelivery,
  backgroundCompletionTurns,
} from "./backgroundWork/completionDelivery.ts";
import {
  backgroundDeliveryOutbox,
  backgroundNoticeCommand,
  backgroundWorkHumanLink,
  completionDisposition,
  enqueueCompletionNotice,
  restoreOwedBackgroundDelivery,
  offerBackgroundCompletion,
  recoverBackgroundHandling,
  setBackgroundHandlingHost,
  setBackgroundRecovery,
  settleBackgroundHandling,
  unhandledBackground,
} from "./backgroundCompletionNotices.ts";
import {
  removeBackgroundDeliveryOutput,
  writeBackgroundDeliveryOutput,
} from "./backgroundWork/deliveryOutput.ts";
import {
  setDeferredBackgroundContextProvider,
  type RuntimePromptDriver,
} from "./session/runtimePrompt.ts";
import {
  startTaskAutoArchiveSweep,
  stopTaskAutoArchiveSweep,
} from "./tasks.ts";
import {
  startSessionAutoArchiveSweep,
  stopSessionAutoArchiveSweep,
} from "./sessionRetention.ts";
import {
  startScheduleClock,
  stopScheduleClock,
} from "./schedules/scheduleClock.ts";
import { recoverScheduledPromptsOnBoot } from "./schedules/scheduledPrompts.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { createScheduledRelease } from "./schedules/scheduledRelease.ts";
import { createScheduleWakePublisher } from "./schedules/scheduleWakePublisher.ts";
import { publishScheduleWakeStatus } from "./schedules/scheduleWakeStatus.ts";
import { readInstanceActivity } from "./instanceActivity.ts";
import { sessionRuntime } from "./session/runtimeInstance.ts";
import { onStateTopicCommitted } from "./stateTopics.ts";
import {
  closeReviewJobAdmissions,
  recoverPullRequestReviewJobs,
} from "./pullRequestReviewJobRunner.ts";
import { handleJiraUserSearchApi } from "./watches/jiraUserSearch.ts";
import { recoverWatchDeliveries } from "./watches/watchDelivery.ts";
import { startWatchPolling } from "./watches/watchPolling.ts";
import { startScheduledSession } from "./schedules/scheduledSessions.ts";
import { answerScheduleRetargetRuntime } from "./schedules/scheduleUserCommands.ts";
import {
  startOpenAiResetAutoRedeemSweep,
  stopOpenAiResetAutoRedeemSweep,
} from "./openaiResetAutoRedeem.ts";
import { sweepMainWorktreeCommentRetention } from "./worktrees/worktreeComments.ts";
import { closeDb } from "./db/index.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { refinePromptText } from "./promptRefinement.ts";
import { refinementSource } from "./promptRefinementSource.ts";
import { suggestPrompt } from "./promptSuggestion.ts";
import {
  attachSpeechSocket,
  finalizeTranscript,
  maxUtteranceBytes,
  pcm16ToFloat32,
} from "./speech/speechSocket.ts";
import { stopClaudeLoginTerminals } from "./claudeLoginTerminal.ts";
import { attachAccountLoginSocket } from "./accountLoginSocket.ts";
import { sttEngine } from "./speech/sttEngine.ts";
import { streamingSttEngine } from "./speech/streamingSttEngine.ts";
import { attachConversationSocket } from "./speech/conversationSocket.ts";
import { probeStreamingRecognizer } from "./speech/streamingSttConfig.ts";
import { probeTtsRuntime } from "./speech/ttsConfig.ts";
import { ttsEngine } from "./speech/ttsEngine.ts";
import { handleTtsRequest } from "./speech/ttsHttp.ts";
import { getSettings } from "./settings.ts";
import { attachClientMessageSocket } from "./clientMessageSocket.ts";
import { handleWorktreeApi } from "./worktrees/worktreeHttp.ts";
import { handlePullRequestApi } from "./pullRequestHttp.ts";
import { handleSessionStatusApi } from "./sessionStatus/sessionStatusHttp.ts";
import {
  handleQueuedPromptsApi,
  isQueuedPromptsPath,
} from "./queuedPromptsHttp.ts";
import { handleLibraryApi } from "./library/libraryHttp.ts";
import { skillLibraryStore } from "./skills/skillLibrary.ts";
import { agentLibraryStore } from "./agents/agentLibrary.ts";
import { handleApnsApi } from "./apnsHttp.ts";
import { handleWebPushApi, webPushInstallationOrigin } from "./webPushHttp.ts";
import { errorText } from "./errors.ts";
import { reconcileMissingPiSessionMetadata } from "./sessions.ts";
import { startSocketHeartbeat } from "./socketHeartbeat.ts";
import {
  installSessionActivityTracking,
  markInterruptedRunsOnBoot,
  settleCompletedWorkflowRunSessionsOnBoot,
} from "./sessionActivity.ts";
import { installSessionSelfSettle } from "./sessionSelfSettle.ts";
import { noteServerExit, takePreviousServerExit } from "./serverExitRecord.ts";
import { registerPdfClaudeFallback } from "./pdfClaudeFallback.ts";
import { startPackageProxyIfEnabled } from "./packageProxy/packageProxy.ts";
import { bootStep } from "./bootStep.ts";
import { migrateKnowledgeLinks } from "./knowledgeLinkMigration.ts";
import {
  reconcileBackgroundWorkOnBoot,
  sweepBackgroundTaskOutputTemps,
  tombstoneDeletedOwnersOnBoot,
} from "./backgroundWorkBoot.ts";
import { recoverJournaledFailuresOnBoot } from "./delegationFailureNotice.ts";
import {
  closeChainsForHumanPrompt,
  drainAllQueuedOnBoot,
  drainJournaledFailureBacklog,
  installDelegationFailureNotices,
  installReplyReminders,
  recoverPeerPromptsOnBoot,
  RETRY_SWEEP_INTERVAL_MS,
  runPeerPromptRetention,
  stopPeerPromptDelivery,
  sweepExpiredLeases,
  sweepPeerPromptRetries,
} from "./peerPrompt.ts";
import { installContinueOffers } from "./sessionContinueOffer.ts";
import {
  installHeldDirectPeerStarts,
  nudgeHeldStartsForChild,
  startHeldDirectPeersOnBoot,
} from "./heldDirectPeers.ts";
import {
  recoverAgentHandoffsOnBoot,
  stopAgentHandoffDelivery,
} from "./agentHandoffs.ts";
import {
  automaticTurnsHeld,
  setAutomaticTurnHoldHost,
} from "./automaticTurnHold.ts";
import {
  drainPromptQueuesOnBoot,
  publishPromptQueue,
  setPromptQueueHost,
  stopPromptQueueDelivery,
  type PromptQueueDriver,
} from "./promptQueue.ts";
import {
  recoverAutoApprovalsOnBoot,
  runAutoApprovals,
  hasAutoApprovalPending,
  isAutoApprovalExecuting,
} from "./pendingApprovals.ts";
import { backgroundWorkStore } from "./db/backgroundWorkStore.ts";
import {
  createIdleAlertGate,
  installIdleAlertGate,
  type IdleAlertHost,
} from "./sessionIdleAlerts.ts";
import { createDeliveryScheduler } from "./deliveryScheduler.ts";
import { createDeliveryBoot } from "./deliveryBoot.ts";
import { setDeliveryWake } from "./deliveryWake.ts";
import { sessionDeliveryLanes } from "./sessionDeliveryLanes.ts";
import {
  setHumanPromptHook,
  setSessionIdleHook,
  subscribeSessionRunCompleted,
  subscribeSessionRunEnded,
  subscribeSessionRunFailed,
  subscribeSessionRunStarted,
  subscribeSessionTurnClosed,
  subscribeSessionToolCompleted,
} from "./session/runtime/liveSession.ts";
import {
  deliverAppNotification,
  notifySessionTurnCompleted,
} from "./webPush.ts";
import {
  subscribeAccountHealthChanges,
  trackSessionRunHealth,
} from "./accountHealth.ts";
import { wakePendingRuntimeSessions } from "./sessionPendingRuntime.ts";
import { serverBuildInfo } from "./buildInfo.ts";
import { sessionArtifactDeliveryHeaders } from "./sessionArtifactHttp.ts";
import {
  SESSION_ATTACHMENT_PREFIX,
  handleSessionAttachmentRequest,
} from "./sessionAttachmentHttp.ts";
import {
  DIRECT_FILE_PREFIX,
  handleDirectFileRequest,
} from "./directFileHttp.ts";
import {
  FILE_GRANT_PREFIX,
  handleFileGrantRequest,
} from "./directFileGrants.ts";
import {
  mintDocumentTargetGrant,
  parseMintFileGrantRequest,
} from "./documentGrantTargets.ts";
import { apiPathSkipsAuth } from "./apiAuthPolicy.ts";
import { webBuildId } from "./webBuild.ts";
import {
  attachPortForwardSocket,
  bearerGrant,
  PortForwardGrantError,
  PortForwardGrantStore,
  PORT_FORWARD_MAX_FRAME_BYTES,
  PORT_FORWARD_PATH,
} from "./portForwarding.ts";
import { assertPackagedRuntimeAssets, WEB_DIST_DIR } from "./runtimeAssets.ts";
import { contentTypeFor, serveWebStatic } from "./webStatic.ts";

const WEB_DIST = WEB_DIST_DIR;
const WEB_BUILD_ID = webBuildId(join(WEB_DIST, "index.html"));

/** Conservative id allow-list for path segments (uuids / pi ids / entry ids). */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id);
}

/**
 * Shared secret gating the WS upgrade and `/api/*`. The dev server binds
 * `0.0.0.0` so the UI is reachable from a phone on the LAN; without this anyone
 * on the network could drive the Workshop agent (Bash = RCE). See authToken.ts.
 */
const AUTH_TOKEN = resolveAuthToken();
const portForwardGrants = new PortForwardGrantStore();

const shutdownGraceEnv = Number(process.env.ASSISTANT_SHUTDOWN_GRACE_MS);
/**
 * How long shutdown spends on held alerts: past the background drain's natural
 * completion grace, so a chain parked on that work sees how it ended, plus
 * time for the push services.
 */
const IDLE_ALERT_FLUSH_TIMEOUT_MS = 15_000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS =
  Number.isFinite(shutdownGraceEnv) && shutdownGraceEnv > 0
    ? shutdownGraceEnv
    : 55 * 60_000;
let shutdownRequested = false;
let scheduleWake: ReturnType<typeof createScheduleWakePublisher>;
let scheduledRelease: ReturnType<typeof createScheduledRelease> | undefined;

function stopScheduleWake(): void {
  scheduledRelease?.stop();
  scheduleWake?.stop();
}

/** Both harness drivers qualify; a placeholder without a runtime does not. */
function isPromptQueueDriver(
  candidate: unknown,
): candidate is PromptQueueDriver {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    "createRuntimeAdapter" in candidate &&
    "canSteer" in candidate
  );
}

/**
 * The session's prompt driver, acquiring its harness when it is not live; a
 * placeholder without a runtime answers undefined. Callers check the Stop hold
 * BEFORE calling this, so a held session is never cold-acquired.
 */
async function acquirePromptDriver(
  sessionId: string,
): Promise<RuntimePromptDriver | undefined> {
  const candidate =
    hub.getLiveById(sessionId) ?? (await hub.acquireById(sessionId));
  return candidate &&
    "createRuntimeAdapter" in candidate &&
    "canSteer" in candidate
    ? (candidate as RuntimePromptDriver)
    : undefined;
}

const backgroundCompletionDelivery = new BackgroundCompletionDelivery({
  queueChanged: (sessionId) => backgroundUpdateQueueChanged(sessionId),
  offer: offerBackgroundCompletion(acquirePromptDriver),
  discard: (entry) => {
    const cleanupPath = entry.notice.output?.cleanupPath;
    if (cleanupPath) removeBackgroundDeliveryOutput(cleanupPath);
  },
  disposition: completionDisposition,
  outbox: backgroundDeliveryOutbox,
});

// A delivered fact is handled only by its run's clean end.
subscribeSessionRunEnded((sessionId, outcome) =>
  settleBackgroundHandling(sessionId, outcome),
);
setBackgroundRecovery((sessionId, refs) =>
  recoverBackgroundHandling(
    backgroundCompletionDelivery,
    sessionId,
    acquirePromptDriver,
    refs,
  ),
);
// The cap on a session's artifacts never evicts the output of work still
// running, or of a fact its session is owed or has not finished handling.
setArtifactRetentionGuard((sessionId) =>
  backgroundDeliveryOutboxStore.protectedArtifactIds(sessionId),
);
setBackgroundHandlingHost({
  changed: (sessionId) => {
    backgroundUpdateQueueChanged(sessionId);
    touchSessionRows([sessionId]);
  },
});

// What waits for each session, beside its peer queue: read only, never a turn.
installBackgroundUpdateQueue({
  count: (sessionId) => backgroundCompletionDelivery.queuedCount(sessionId),
  unhandled: (sessionId) => unhandledBackground(sessionId),
  publish: (sessionId, count, unhandled) =>
    hub.broadcastBackgroundUpdateQueue(sessionId, count, unhandled),
});

// Deferred facts ride the next turn the session takes for any other reason,
// claimed by it right before its append.
setDeferredBackgroundContextProvider((sessionId) =>
  backgroundCompletionDelivery.claimDeferredContext(sessionId),
);

// Background work shares the existing reload/SIGTERM authority. It never joins
// the session run counter. Delivery stops with admission so an idle hook cannot
// start a fresh turn while deployment waits for runningCount() to reach zero.
hub.registerLifecycleDrainParticipant({
  closeAdmissions: () => {
    backgroundCompletionDelivery.stop();
    backgroundWorkSupervisor.closeAdmissions();
  },
  drain: () => backgroundWorkSupervisor.drain(),
});
backgroundWorkSupervisor.setOrdinaryTurnActiveHandler((ownerSessionId) => {
  const driver = hub.getLiveById(ownerSessionId);
  return backgroundCompletionTurns.protectsOrdinaryTurn(
    ownerSessionId,
    Boolean(driver?.isRunning),
  );
});
backgroundWorkSupervisor.setActivityRecordedHandler((item, activity) => {
  const output = writeBackgroundDeliveryOutput(
    activity.lines,
    activity.droppedEventCount,
  );
  backgroundCompletionDelivery.enqueueActivity(item.ownerSessionId, {
    itemId: item.id,
    eventId: activity.eventId,
    label: item.label,
    ...backgroundNoticeCommand(item),
    lineCount: activity.lines.length,
    bytes: activity.bytes,
    droppedEventCount: activity.droppedEventCount,
    humanLink: backgroundWorkHumanLink(item.id),
    ...(output ? { output } : {}),
  });
});
backgroundWorkSupervisor.setCompletionRecordedHandler((item) => {
  // `ownerTurnRunning` is sampled HERE, while the terminal fact is being
  // recorded. Asking again at drain time would always answer "idle" — the queue
  // only drains when the session is idle — and the whole question is whether a
  // turn was live to receive the provider's own notification.
  enqueueCompletionNotice(
    backgroundCompletionDelivery,
    item,
    Boolean(hub.getLiveById(item.ownerSessionId)?.isRunning),
  );
});

/**
 * Optional extra browser origins allowed to call the API (comma-separated). The
 * dev/LAN pattern (UI and server sharing a host/IP) is covered automatically;
 * this is an escape hatch for fronting the app behind another origin.
 */
const ALLOWED_ORIGINS = new Set(
  (process.env.ASSISTANT_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),
);

type DenyReason =
  "ok" | "unauthorized" | "forbidden-origin" | "forbidden-loopback";

/** Hostname portion of a `host:port` header, or undefined if unparseable. */
function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return undefined;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.split(",")[0]?.trim() || undefined;
}

/** External origin for callback URLs, preferring proxy-forwarded request data. */
function requestPublicBaseUrl(req: IncomingMessage): string | undefined {
  const host =
    headerValue(req.headers["x-forwarded-host"]) ??
    headerValue(req.headers.host);
  if (!host) return PUBLIC_BASE_URL || undefined;
  const proto =
    headerValue(req.headers["x-forwarded-proto"]) ??
    // Production sits behind a TLS proxy; the desktop shell's child does not.
    (IS_PROD && !DESKTOP_SHELL ? "https" : "http");
  try {
    const url = new URL(`${proto}://${host}`);
    return url.toString().replace(/\/$/, "");
  } catch {
    return PUBLIC_BASE_URL || undefined;
  }
}

/**
 * Defense-in-depth against drive-by CSRF from a malicious site loaded in the
 * user's browser. A missing Origin (non-browser clients, top-level navigations)
 * is allowed; the token is the real control there. Same-host and loopback
 * origins cover the dev/LAN pattern where UI `:5173` and server `:8787` share a
 * host/IP. A non-browser LAN client can forge Origin, so this is not the
 * primary control — the token is.
 */
function isOriginAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1")
    return true;
  const reqHost = hostnameOf(req.headers.host);
  if (reqHost && host === reqHost) return true;
  return ALLOWED_ORIGINS.has(origin);
}

/** Extract the token from the Authorization header, x-assistant-token, or ?token=. */
function tokenFromRequest(req: IncomingMessage, url: URL): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const t = auth.slice("Bearer ".length).trim();
    if (t) return t;
  }
  const header = req.headers["x-assistant-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const query = url.searchParams.get("token");
  return query ? query : undefined;
}

/** Constant-time comparison of the request token against {@link AUTH_TOKEN}. */
function hasValidToken(req: IncomingMessage, url: URL): boolean {
  const provided = tokenFromRequest(req, url);
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(AUTH_TOKEN);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Decide whether a request to the API/MCP surface is allowed. WHICH paths carry
 * their own credential is `apiAuthPolicy.ts`; this applies the checks.
 */
function denyReason(req: IncomingMessage, url: URL): DenyReason {
  // Preflight requests never carry credentials; answer them with CORS headers.
  if (req.method === "OPTIONS") return "ok";
  if (apiPathSkipsAuth(url.pathname)) return "ok";
  if (!isOriginAllowed(req)) return "forbidden-origin";
  if (!hasValidToken(req, url)) return "unauthorized";
  return "ok";
}

function respondAuthFailure(
  res: ServerResponse,
  req: IncomingMessage,
  reason: DenyReason,
): void {
  const status = reason === "unauthorized" ? 401 : 403;
  const error = reason === "unauthorized" ? "Unauthorized" : "Forbidden";
  res.writeHead(status, corsJsonHeaders(req));
  res.end(JSON.stringify({ error }));
}

/**
 * The whole HTTP surface. Deliberately NOT handed to `createServer` directly: a
 * rejection here would be an unhandled one, which Node turns into an uncaught
 * exception and the guard at the bottom of this file turns into
 * `process.exit(1)` — every live session going down with it. The `createServer`
 * wrapper below is the last-resort catch that answers 500 instead.
 *
 * The reachable trigger is the FIRST statement, not the API branches further
 * down: `new URL` throws on a malformed `Host`, and Node hands the listener
 * `a b`, `[::1`, `%%%`, `host:99999999` and the empty string alike. That is
 * above `denyReason`, so it needs no token — one unauthenticated request could
 * stop the server. Keep this wrapper in place before moving anything above it.
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (DESKTOP_SHELL && !isLoopbackHostHeader(req.headers.host)) {
    res.writeHead(421, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Misdirected Request" }));
    return;
  }
  const requestUrl = new URL(
    req.url ?? "/",
    `http://${req.headers.host ?? `localhost:${PORT}`}`,
  );

  if (requestUrl.pathname === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (shutdownRequested) {
    res.writeHead(503, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify({ error: "Server is restarting" }));
    return;
  }

  const isApiSurface =
    requestUrl.pathname.startsWith("/api/") ||
    requestUrl.pathname.startsWith("/mcp/");

  // Gate the entire API + MCP surface before any handler runs.
  if (isApiSurface) {
    const reason = denyReason(req, requestUrl);
    if (reason !== "ok") {
      respondAuthFailure(res, req, reason);
      return;
    }
  }

  // Central CORS preflight. The `x-assistant-token` header makes guarded
  // browser requests non-simple, so browsers send an OPTIONS preflight first.
  // Answer it here for the whole API surface (204 + reflected CORS headers)
  // instead of per-endpoint, and never run the endpoint for an OPTIONS.
  if (isApiSurface && req.method === "OPTIONS") {
    res.writeHead(204, corsJsonHeaders(req));
    res.end();
    return;
  }

  if (requestUrl.pathname === "/api/port-forward-grants") {
    if (req.method === "POST") {
      try {
        const body = await readJsonBody<PortForwardGrantRequest>(req);
        const grant = portForwardGrants.mint(body.port);
        res.writeHead(201, {
          ...corsJsonHeaders(req),
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(grant));
      } catch (err) {
        const status = err instanceof PortForwardGrantError ? err.status : 400;
        res.writeHead(status, {
          ...corsJsonHeaders(req),
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: errorText(err) }));
      }
      return;
    }
    if (req.method === "DELETE") {
      try {
        const body = await readJsonBody<PortForwardGrantRevokeRequest>(req);
        if (typeof body.id !== "string" || !portForwardGrants.revoke(body.id)) {
          res.writeHead(404, corsJsonHeaders(req));
          res.end(JSON.stringify({ error: "Port-forward grant not found" }));
          return;
        }
        res.writeHead(204, corsJsonHeaders(req));
        res.end();
      } catch (err) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(JSON.stringify({ error: errorText(err) }));
      }
      return;
    }
    res.writeHead(405, corsJsonHeaders(req));
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  if (requestUrl.pathname.startsWith("/api/worktrees/")) {
    await handleWorktreeApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  if (
    requestUrl.pathname === "/api/pull-requests" ||
    requestUrl.pathname.startsWith("/api/pull-requests/")
  ) {
    await handlePullRequestApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  if (
    requestUrl.pathname === "/api/session-status" ||
    requestUrl.pathname.startsWith("/api/session-status/")
  ) {
    await handleSessionStatusApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  if (isQueuedPromptsPath(requestUrl.pathname)) {
    await handleQueuedPromptsApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  for (const library of [skillLibraryStore, agentLibraryStore])
    if (requestUrl.pathname.startsWith(`/api/${library.kind.plural}/`)) {
      await handleLibraryApi(req, res, requestUrl, corsJsonHeaders, library);
      return;
    }

  if (requestUrl.pathname.startsWith("/api/web-push/")) {
    await handleWebPushApi(
      req,
      res,
      requestUrl,
      corsJsonHeaders,
      webPushInstallationOrigin(
        req.headers.origin,
        isOriginAllowed(req),
        requestPublicBaseUrl(req),
      ),
    );
    return;
  }

  if (requestUrl.pathname.startsWith("/api/apns/")) {
    await handleApnsApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  if (requestUrl.pathname === "/api/jira/users") {
    await handleJiraUserSearchApi(req, res, requestUrl, corsJsonHeaders);
    return;
  }

  if (requestUrl.pathname === "/api/jira/issues") {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const keys = [
      ...new Set(
        (requestUrl.searchParams.get("keys") ?? "")
          .split(",")
          .map((key) => key.trim().toUpperCase())
          .filter((key) => /^[A-Z][A-Z0-9]+-\d+$/.test(key)),
      ),
    ].slice(0, 20);
    const config = await getJiraReadConfig();
    if (!config || keys.length === 0) {
      res.writeHead(200, corsJsonHeaders(req));
      res.end(
        JSON.stringify({ issues: [] } satisfies JiraLinkedIssuesResponse),
      );
      return;
    }
    try {
      const infos = await resolveJiraIssueInfos(config, keys);
      const response: JiraLinkedIssuesResponse = {
        issues: [...infos.values()].map((issue) => ({
          key: issue.key,
          summary: issue.summary,
          url: jiraIssueUrl(config.jiraHost, issue.key),
        })),
      };
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(response));
    } catch (err) {
      if (
        err instanceof JiraGatewayNotConnected ||
        err instanceof JiraGatewaySiteMismatch
      ) {
        res.writeHead(200, corsJsonHeaders(req));
        res.end(
          JSON.stringify({ issues: [] } satisfies JiraLinkedIssuesResponse),
        );
        return;
      }
      res.writeHead(502, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/github/issues") {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const refs = normalizeGithubIssueRefs(
      (requestUrl.searchParams.get("refs") ?? "").split(","),
    ).slice(0, 20);
    const response: GithubLinkedIssuesResponse = {
      issues: refs.length
        ? await resolveGithubLinkedIssues(githubConfigForRepo, refs)
        : [],
    };
    res.writeHead(200, corsJsonHeaders(req));
    res.end(JSON.stringify(response));
    return;
  }

  if (requestUrl.pathname === "/api/tickets/search") {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const list = (name: string) =>
      (requestUrl.searchParams.get(name) ?? "").split(",").filter(Boolean);
    const response: TicketSearchResponse = await searchTickets(
      {
        q: (requestUrl.searchParams.get("q") ?? "").slice(0, 200),
        jiraProjects: list("jiraProjects"),
        repos: list("repos"),
      },
      await getJiraReadConfig(),
      {
        forRepo: githubConfigForRepo,
        unscoped: githubConfigForUnscopedSearch(),
      },
    );
    res.writeHead(200, corsJsonHeaders(req));
    res.end(JSON.stringify(response));
    return;
  }

  // The setup screen's Finish setup (`docs/onboarding.md`); outside guided
  // setup it changes nothing and answers the current state.
  if (requestUrl.pathname === "/api/onboarding/finish") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const state = await finishOnboarding();
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify({ state }));
    } catch (err) {
      res.writeHead(500, corsJsonHeaders(req));
      res.end(
        JSON.stringify({
          error: `Setup could not finish: ${errorText(err)}`,
        }),
      );
    }
    return;
  }

  if (requestUrl.pathname === "/api/account-router/pick") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const body = await readJsonBody<AccountPickPreviewRequest>(req);
      if (
        !body?.model ||
        typeof body.model.provider !== "string" ||
        !body.model.provider.trim() ||
        typeof body.model.modelId !== "string" ||
        !body.model.modelId.trim() ||
        (body.thinkingLevel !== undefined &&
          !isThinkingLevel(body.thinkingLevel)) ||
        (body.requiresEnterprise !== undefined &&
          typeof body.requiresEnterprise !== "boolean") ||
        (body.scope !== undefined &&
          body.scope !== "interactive" &&
          body.scope !== "background")
      )
        throw new Error("A model and valid account requirements are required.");
      // A background preview may show its disabled-default fallback, but the
      // actual creation endpoint independently enforces its own policy.
      const picked = await pickAccount({
        model: { provider: body.model.provider, modelId: body.model.modelId },
        ...(body.thinkingLevel !== undefined
          ? { thinkingLevel: body.thinkingLevel }
          : {}),
        ...(body.requiresEnterprise !== undefined
          ? { requiresEnterprise: body.requiresEnterprise }
          : {}),
        ...(body.scope === "background" ? { allowDisabledDefault: true } : {}),
      });
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(picked));
    } catch (err) {
      res.writeHead(400, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/credential-profiles") {
    if (req.method === "GET") {
      const includeUsage = requestUrl.searchParams.get("includeUsage") === "1";
      const profiles = includeUsage
        ? listCredentialProfilesWithUsage()
        : listCredentialProfiles();
      // A listing is where a finished login may first be seen (first run only).
      void checkOnboarding();
      const includeModels =
        requestUrl.searchParams.get("includeModels") === "1";
      const modelsByProfile = includeModels
        ? await modelsByAccount(profiles)
        : undefined;
      res.writeHead(200, corsJsonHeaders(req));
      res.end(
        JSON.stringify({
          profiles,
          ...(modelsByProfile ? { modelsByProfile } : {}),
        }),
      );
      return;
    }
    if (req.method === "POST") {
      try {
        const body = await readJsonBody<{ name?: unknown; provider?: unknown }>(
          req,
        );
        if (typeof body.name !== "string" || !isAccountKind(body.provider))
          throw new Error("A name and supported provider are required.");
        // Client mode: the gateway adds the account, a login account with its
        // first login, a compatible one empty (Task-1610).
        if (remoteLoginsActive()) {
          if (
            body.provider !== "claude" &&
            body.provider !== "openai-codex" &&
            body.provider !== "openai-compatible"
          )
            throw new Error(
              "The gateway manages the accounts of this Pandeck.",
            );
          const id =
            body.provider === "openai-compatible"
              ? await createRemoteCompatAccount(body.name)
              : await createRemoteAccount(body.provider, body.name);
          res.writeHead(201, corsJsonHeaders(req));
          res.end(
            JSON.stringify({ profile: credentialProfileSummaryById(id) }),
          );
          return;
        }
        const profile = createCredentialProfile({
          name: body.name,
          provider: body.provider,
        });
        if (profile.provider === "openai-codex")
          void modelRuntimeForProfile(profile.id).catch((err) =>
            console.warn(
              `[models] credential profile ${profile.id} warm-up failed:`,
              errorText(err),
            ),
          );
        res.writeHead(201, corsJsonHeaders(req));
        res.end(JSON.stringify({ profile }));
      } catch (err) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(JSON.stringify({ error: errorText(err) }));
      }
      return;
    }
    res.writeHead(405, corsJsonHeaders(req));
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  if (
    requestUrl.pathname.match(/^\/api\/credential-profiles\/[A-Za-z0-9_-]+$/)
  ) {
    const profileId = requestUrl.pathname.split("/")[3] ?? "";
    try {
      if (req.method === "PATCH") {
        const body = await readJsonBody<{
          name?: unknown;
          enabled?: unknown;
          enterprise?: unknown;
          priority?: unknown;
        }>(req);
        const profile = await patchSettingsCredentialProfile(profileId, body);
        res.writeHead(200, corsJsonHeaders(req));
        res.end(JSON.stringify({ profile: profile ?? null }));
        return;
      }
      if (req.method === "DELETE") {
        // Settings pins never block deletion; they are reported and dropped so
        // no stale account id survives in the persisted settings. Cleared only
        // after the delete succeeds — it still refuses while sessions are bound.
        if (remoteLoginsActive()) await deleteRemoteAccount(profileId);
        else deleteCredentialProfile(profileId);
        const clearedSlots = await clearProfilePins(profileId);
        res.writeHead(200, corsJsonHeaders(req));
        res.end(JSON.stringify({ ok: true, clearedSlots }));
        return;
      }
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
    } catch (err) {
      res.writeHead(400, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  // An OpenAI-compatible account's endpoint: the key is accepted here and
  // never answered; the summary says only whether one is set.
  if (
    requestUrl.pathname.match(
      /^\/api\/credential-profiles\/[A-Za-z0-9_-]+\/endpoint(?:\/test)?$/,
    )
  ) {
    const [, , , profileId = "", , action] = requestUrl.pathname.split("/");
    const test = action === "test";
    if (req.method !== (test ? "POST" : "PATCH")) {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      if (test) {
        // A closed request cancels the discovery it started.
        const discovery = new AbortController();
        res.on("close", () => {
          if (!res.writableFinished) discovery.abort();
        });
        // Client mode: discovery goes through the gateway (Task-1610).
        const result = remoteCompatActive()
          ? {
              status: await testRemoteCompatEndpoint(
                profileId,
                discovery.signal,
              ),
              profile: credentialProfileSummaryById(profileId),
            }
          : await testOpenAiCompatibleProfile(profileId, discovery.signal);
        res.writeHead(200, corsJsonHeaders(req));
        res.end(JSON.stringify(result));
        return;
      }
      const input = await readJsonBody<Record<string, unknown>>(req);
      let profile;
      if (remoteCompatActive()) {
        await patchRemoteCompatEndpoint(
          profileId,
          openAiCompatibleEndpointPatch(input),
        );
        profile = credentialProfileSummaryById(profileId);
      } else profile = patchOpenAiCompatibleEndpoint(profileId, input);
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify({ profile }));
    } catch (err) {
      res.writeHead(400, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  // Clear either a local unfinished hold or the current gateway login in client mode.
  if (
    requestUrl.pathname.match(
      /^\/api\/credential-profiles\/[A-Za-z0-9_-]+\/login\/clear$/,
    )
  ) {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const profileId = requestUrl.pathname.split("/")[3] ?? "";
    try {
      await clearUnfinishedProfileLogin(profileId);
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  // The D11 preview a new-session Schedule's detail page shows before a
  // target-only save (`docs/schedules.md`, Web).
  const retarget = requestUrl.pathname.match(
    /^\/api\/schedules\/([A-Za-z0-9_-]+)\/retarget-runtime$/,
  );
  if (retarget) {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const answer = await answerScheduleRetargetRuntime(
      retarget[1]!,
      requestUrl.searchParams,
    );
    res.writeHead(answer.status, {
      ...corsJsonHeaders(req),
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(answer.body));
    return;
  }

  if (requestUrl.pathname === "/api/usage/claude") {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const profileId = requestUrl.searchParams.get("profileId");
      if (profileId && credentialProfileById(profileId)?.provider !== "claude")
        throw new Error("That is not a Claude credential profile.");
      // Served from the shared cache (`usageCache.ts`); `refresh=1` is the
      // Usage page's manual refresh, which bypasses freshness and writes
      // through so every open card sees the new numbers.
      const account = profileId || defaultClaudeProfileId();
      if (!account) throw noAccountError("claude");
      const snapshot = await readUsageSnapshot(account, "claude", {
        force: requestUrl.searchParams.get("refresh") === "1",
      });
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(snapshot));
    } catch (err) {
      res.writeHead(502, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/usage/openai") {
    if (req.method !== "GET") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const profileId = requestUrl.searchParams.get("profileId");
      if (
        profileId &&
        credentialProfileById(profileId)?.provider !== "openai-codex"
      )
        throw new Error("That is not an OpenAI credential profile.");
      const account = profileId || defaultOpenAiProfileId();
      if (!account) throw noAccountError("openai-codex");
      const snapshot = await readUsageSnapshot(account, "openai-codex", {
        force: requestUrl.searchParams.get("refresh") === "1",
      });
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(snapshot));
    } catch (err) {
      res.writeHead(502, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/usage/openai/redeem-reset") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const body = await readJsonBody<{
        creditId?: unknown;
        profileId?: unknown;
        force?: unknown;
      }>(req);
      const creditId = typeof body.creditId === "string" ? body.creditId : "";
      if (!creditId.trim()) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(JSON.stringify({ error: "A creditId is required." }));
        return;
      }
      const profileId =
        typeof body.profileId === "string" ? body.profileId : "";
      if (
        profileId &&
        credentialProfileById(profileId)?.provider !== "openai-codex"
      )
        throw new Error("That is not an OpenAI credential profile.");
      // `force` is the user's explicit "redeem anyway" from the confirm
      // dialog: it skips the applicability guard rather than 409-ing.
      const account = profileId || defaultOpenAiProfileId();
      if (!account) throw noAccountError("openai-codex");
      const result = await redeemOpenAiResetCredit(account, creditId, {
        requireApplicable: body.force !== true,
      });
      // A redeemed credit resets a window, so the cached percent is wrong the
      // moment this returns.
      revalidateUsage({
        force: true,
        profileIds: [account],
      });
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(result));
    } catch (err) {
      // A guarded refusal (nothing applicable to reset) is a 409, not a server error.
      const notApplicable = !!(
        err &&
        typeof err === "object" &&
        (err as { notApplicable?: boolean }).notApplicable
      );
      res.writeHead(notApplicable ? 409 : 502, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/prompt/refine") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const body = await readJsonBody<PromptRefineRequest>(req);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(JSON.stringify({ error: "Prompt text cannot be empty." }));
        return;
      }

      if (
        body.requiresEnterprise !== undefined &&
        typeof body.requiresEnterprise !== "boolean"
      ) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(
          JSON.stringify({ error: "Requires enterprise must be a boolean." }),
        );
        return;
      }
      const source = refinementSource(body);
      const refinedText = await refinePromptText({
        text,
        ...source,
        settings: getSettings().promptRefinement,
      });
      const payload: PromptRefineResponse = { refinedText };
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/prompt/suggest") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const body = await readJsonBody<PromptSuggestRequest>(req);
      if (typeof body.sessionId !== "string" || !body.sessionId) {
        res.writeHead(400, corsJsonHeaders(req));
        res.end(JSON.stringify({ error: "A session id is required." }));
        return;
      }
      const payload: PromptSuggestResponse = {
        suggestion: await suggestPrompt(
          body.sessionId,
          getSettings().promptSuggestion,
        ),
      };
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  if (requestUrl.pathname === "/api/speech/synthesize") {
    await handleTtsRequest(
      req,
      res,
      getSettings().speechSynthesis,
      corsJsonHeaders(req),
    );
    return;
  }

  /**
   * One-shot dictation fallback. The happy path streams audio over
   * `/ws/speech`, but the browser keeps the authoritative copy of the utterance
   * so it can always deliver it here instead — when the socket died mid-utterance
   * or its backlog never drained. That is why there is no resume protocol: this
   * endpoint makes one complete, retryable request sufficient.
   *
   * Body is raw little-endian signed 16-bit mono PCM; the capture rate rides on
   * `?sampleRate=` (the recognizer resamples internally).
   */
  if (requestUrl.pathname === "/api/speech/transcribe") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    const settings = getSettings().speechToText;
    if (!settings.enabled) {
      res.writeHead(403, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Dictation is disabled in settings." }));
      return;
    }
    const sampleRate = Number(
      requestUrl.searchParams.get("sampleRate") ?? "16000",
    );
    if (
      !Number.isFinite(sampleRate) ||
      sampleRate < 8000 ||
      sampleRate > 48000
    ) {
      res.writeHead(400, corsJsonHeaders(req));
      res.end(
        JSON.stringify({ error: "sampleRate must be between 8000 and 48000." }),
      );
      return;
    }
    try {
      const body = await readBinaryBody(
        req,
        maxUtteranceBytes(sampleRate, settings),
      );
      const samples = pcm16ToFloat32(body);
      const result = await sttEngine.transcribe(samples, sampleRate, settings);
      const payload: SpeechTranscribeResponse = {
        text: finalizeTranscript(result.text, settings),
        audioMs: Math.round((samples.length / sampleRate) * 1000),
        decodeMs: result.decodeMs,
      };
      res.writeHead(200, corsJsonHeaders(req));
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: errorText(err) }));
    }
    return;
  }

  // Drive and Gmail text previews, through the gateway in client mode.
  if (isGooglePreviewPath(requestUrl.pathname)) {
    await handleGooglePreviewRequest(res, requestUrl, corsJsonHeaders(req));
    return;
  }

  // A document served under a directory-scoped grant: sandboxed, token-free,
  // and readable by its own relative subresources (directFileGrants.ts).
  if (requestUrl.pathname.startsWith(FILE_GRANT_PREFIX)) {
    await handleFileGrantRequest(req, res, requestUrl);
    return;
  }

  // Mint the grant above for one typed source. Token-gated: only the trusted
  // web client can exchange an internal identity for a public capability. The
  // server resolves that identity through the source registry/root; no client
  // filesystem path is accepted for artifact, Knowledge or worktree sources.
  if (requestUrl.pathname === "/api/file-grants") {
    if (req.method !== "POST") {
      res.writeHead(405, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    try {
      const request = parseMintFileGrantRequest(
        await readJsonBody<unknown>(req),
      );
      const minted = await mintDocumentTargetGrant(request);
      res.writeHead(200, corsJsonHeaders(req));
      res.end(
        JSON.stringify({
          url: minted.url,
          expiresAt: minted.expiresAt,
          delivery: minted.delivery,
        }),
      );
    } catch (err) {
      const message = errorText(err);
      const invalid = /invalid|required|only|scope|delivery/i.test(message);
      res.writeHead(invalid ? 400 : 404, corsJsonHeaders(req));
      res.end(JSON.stringify({ error: message }));
    }
    return;
  }

  // Any file on the host, addressed by absolute path. See directFileHttp.ts for
  // why there is no path allow-list and what the delivery rules protect.
  if (requestUrl.pathname.startsWith(DIRECT_FILE_PREFIX)) {
    await handleDirectFileRequest(req, res, requestUrl, corsHeaders(req));
    return;
  }

  if (requestUrl.pathname.startsWith("/api/session-artifacts/")) {
    try {
      const rel = decodeURIComponent(
        requestUrl.pathname.slice("/api/session-artifacts/".length),
      );
      const root = join(DATA_DIR, "session-artifacts");
      const path = join(root, rel);
      if (!relative(root, path) || relative(root, path).startsWith(".."))
        throw new Error("Invalid artifact path.");
      const body = await readFile(path);
      res.writeHead(200, {
        "content-type": contentTypeFor(path),
        ...sessionArtifactDeliveryHeaders(path, requestUrl),
        ...corsHeaders(req),
      });
      res.end(body);
    } catch (err) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        ...corsHeaders(req),
      });
      res.end(`Artifact not found: ${errorText(err)}`);
    }
    return;
  }

  // A prompt image the durable log holds by attachment id (sessionAttachmentHttp.ts).
  if (requestUrl.pathname.startsWith(SESSION_ATTACHMENT_PREFIX)) {
    await handleSessionAttachmentRequest(res, requestUrl, corsHeaders(req));
    return;
  }

  if (requestUrl.pathname.startsWith("/api/session-image/")) {
    const segments = requestUrl.pathname
      .slice("/api/session-image/".length)
      .split("/");
    const kind = segments[0];
    const sessionId = segments[1];
    const invalid = (msg: string) => {
      res.writeHead(400, {
        "content-type": "text/plain; charset=utf-8",
        ...corsHeaders(req),
      });
      res.end(msg);
    };
    const notFound = () => {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        ...corsHeaders(req),
      });
      res.end("Image not found.");
    };
    if (kind !== "assistant" && kind !== "workshop" && kind !== "developer") {
      invalid("Unknown session kind.");
      return;
    }
    if (!sessionId || !isSafeId(sessionId)) {
      invalid("Invalid session id.");
      return;
    }
    const entryId = segments[2];
    const imageIndexStr = segments[3];
    if (!entryId || !isSafeId(entryId)) {
      invalid("Invalid entry id.");
      return;
    }
    const imageIndex = Number(imageIndexStr);
    if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex > 99) {
      invalid("Invalid image index.");
      return;
    }
    try {
      const result = await harnessRegistry.transcriptImage(
        kind,
        sessionId,
        entryId,
        imageIndex,
      );
      if (!result) {
        notFound();
        return;
      }
      res.writeHead(200, {
        "content-type": result.mimeType,
        "cache-control": "public, max-age=31536000, immutable",
        ...corsHeaders(req),
      });
      res.end(result.data);
    } catch {
      notFound();
    }
    return;
  }

  if (requestUrl.pathname === "/api/google/oauth/prepare") {
    handleGoogleOAuthPrepare(
      req,
      res,
      corsJsonHeaders(req),
      requestPublicBaseUrl(req),
    );
    return;
  }

  if (requestUrl.pathname === "/api/google/oauth/start") {
    try {
      res.writeHead(302, {
        location: createGoogleOAuthStartUrl(requestPublicBaseUrl(req)),
      });
      res.end();
    } catch (err) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("google", false, errorText(err)));
    }
    return;
  }

  if (requestUrl.pathname === "/api/google/oauth/callback") {
    try {
      const result = await handleGoogleOAuthCallback(
        requestUrl.searchParams,
        requestPublicBaseUrl(req),
      );
      if (result.ok) await announceOAuthConnection("google");
      res.writeHead(result.ok ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
      });
      res.end(oauthHtml("google", result.ok, result.message));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("google", false, errorText(err)));
    }
    return;
  }

  if (requestUrl.pathname === "/api/slack/oauth/start") {
    try {
      res.writeHead(302, {
        location: createSlackOAuthStartUrl(requestPublicBaseUrl(req)),
      });
      res.end();
    } catch (err) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("slack", false, errorText(err)));
    }
    return;
  }

  if (requestUrl.pathname === "/api/slack/oauth/callback") {
    try {
      const result = await handleSlackOAuthCallback(
        requestUrl.searchParams,
        requestPublicBaseUrl(req),
      );
      if (result.ok) await announceOAuthConnection("slack");
      res.writeHead(result.ok ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
      });
      res.end(oauthHtml("slack", result.ok, result.message));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("slack", false, errorText(err)));
    }
    return;
  }

  if (requestUrl.pathname === "/api/tempo/oauth/start") {
    try {
      res.writeHead(302, {
        location: createTempoOAuthStartUrl(requestPublicBaseUrl(req)),
      });
      res.end();
    } catch (err) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("tempo", false, errorText(err)));
    }
    return;
  }

  if (requestUrl.pathname === "/api/tempo/oauth/callback") {
    try {
      const result = await handleTempoOAuthCallback(
        requestUrl.searchParams,
        requestPublicBaseUrl(req),
      );
      if (result.ok) await announceOAuthConnection("tempo");
      res.writeHead(result.ok ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
      });
      res.end(oauthHtml("tempo", result.ok, result.message));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
      res.end(oauthHtml("tempo", false, errorText(err)));
    }
    return;
  }

  // In dev the Vite server serves the UI; the Node server is API/WS only.
  if (!IS_PROD) {
    res.writeHead(404);
    res.end("Run the web app via Vite in dev mode.");
    return;
  }

  await serveWebStatic(requestUrl.pathname, res, {
    webDist: WEB_DIST,
    authToken: AUTH_TOKEN,
    acceptEncoding: req.headers["accept-encoding"],
  });
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err: unknown) => {
    console.error("Unhandled error serving", req.method, req.url, err);
    // A handler that threw AFTER answering has already said its piece; there is
    // nothing to add to a finished response but a write-after-end.
    if (res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(500, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      // GENERIC on the wire. Every other `errorText` responder in this file
      // sits behind `denyReason`; this one can fire above it, on a request that
      // carried no token — and the errors that reach here are the ones nobody
      // shaped, so they carry filesystem paths and internals. The detail is in
      // the log line above, where it belongs.
      res.end(JSON.stringify({ error: "Internal server error" }));
      return;
    }
    res.end();
  });
});

/**
 * Four WebSocket surfaces share this HTTP server: the session protocol on `/ws`,
 * dictation audio on `/ws/speech`, official Claude CLI login on
 * `/ws/account-login`, and binary desktop forwarding on `/ws/port-forward`.
 * They must all be `noServer` and be
 * routed by one `upgrade` listener — constructing them with `{ server, path }`
 * would attach two independent listeners, each calling `handleUpgrade`
 * unconditionally, and the one whose `path` did not match would abort the
 * handshake with 400 before the right one ever saw it.
 *
 * None negotiates `permessage-deflate`: the production Bun runtime never does,
 * so the session socket compresses its own large frames
 * (`COMPRESSED_SERVER_FRAME_MIN_BYTES`), and speech frames are 16-bit PCM, which
 * deflate only reaches ~76% of original on.
 */
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
});
const conversationWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 32_000,
});
const speechWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
});
const accountLoginWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
});
const portForwardWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: PORT_FORWARD_MAX_FRAME_BYTES,
});

/** Refuse an upgrade with a real status line, as `ws` does internally. */
function abortUpgrade(
  socket: import("node:stream").Duplex,
  code: number,
  message: string,
): void {
  socket.write(
    `HTTP/1.1 ${code} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

server.on("upgrade", (req, socket, head) => {
  if (DESKTOP_SHELL && !isLoopbackHostHeader(req.headers.host)) {
    abortUpgrade(socket, 421, "Misdirected Request");
    return;
  }
  let url: URL;
  try {
    url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? `localhost:${PORT}`}`,
    );
  } catch {
    abortUpgrade(socket, 400, "Bad Request");
    return;
  }

  if (url.pathname === PORT_FORWARD_PATH) {
    if (url.search) {
      abortUpgrade(
        socket,
        400,
        "Forwarding credentials belong in Authorization",
      );
      return;
    }
    if (!isOriginAllowed(req)) {
      abortUpgrade(socket, 403, "Forbidden origin");
      return;
    }
    if (shutdownRequested || hub.isReloadQueued()) {
      abortUpgrade(socket, 503, "Server is restarting");
      return;
    }
    let lease;
    try {
      lease = portForwardGrants.claim(bearerGrant(req.headers.authorization));
    } catch (err) {
      const status = err instanceof PortForwardGrantError ? err.status : 401;
      abortUpgrade(
        socket,
        status,
        status === 429 ? "Too Many Requests" : "Unauthorized",
      );
      return;
    }
    let upgraded = false;
    socket.once("close", () => {
      if (!upgraded) lease.release();
    });
    try {
      portForwardWss.handleUpgrade(req, socket, head, (ws) => {
        upgraded = true;
        portForwardWss.emit("connection", ws, req);
        attachPortForwardSocket(ws, lease);
      });
    } catch {
      lease.release();
      abortUpgrade(socket, 400, "Bad Request");
    }
    return;
  }

  const target =
    url.pathname === "/ws"
      ? wss
      : url.pathname === "/ws/speech/conversation"
        ? conversationWss
        : url.pathname === "/ws/speech"
          ? speechWss
          : url.pathname === "/ws/account-login"
            ? accountLoginWss
            : undefined;
  if (!target) {
    abortUpgrade(socket, 404, "Not Found");
    return;
  }
  // Same gate the old per-server verifyClient applied, now in one place.
  // Browsers can't set headers on a WebSocket, so the token arrives via `?token=`.
  if (!isOriginAllowed(req)) {
    abortUpgrade(socket, 403, "Forbidden origin");
    return;
  }
  if (!hasValidToken(req, url)) {
    abortUpgrade(socket, 401, "Unauthorized");
    return;
  }
  if (shutdownRequested || hub.isReloadQueued()) {
    abortUpgrade(socket, 503, "Server is restarting");
    return;
  }
  target.handleUpgrade(req, socket, head, (ws) =>
    target.emit("connection", ws, req),
  );
});

speechWss.on("connection", (ws) => attachSpeechSocket(ws));
conversationWss.on("connection", (ws) => attachConversationSocket(ws));
accountLoginWss.on("connection", (ws, req) =>
  attachAccountLoginSocket(ws, req),
);

wss.on("connection", (ws, req) => {
  const connection = new Connection(
    ws,
    initialSessionRoute(req),
    requestPublicBaseUrl(req),
    WEB_BUILD_ID,
    scheduleWake?.noteDeliberateInteraction,
  );
  startSocketHeartbeat(ws);
  connection.init().catch((err) => {
    ws.send(
      JSON.stringify({
        type: "error",
        message: `Failed to start session: ${String(err)}`,
      }),
    );
  });

  attachClientMessageSocket(ws, connection);

  ws.on("close", () => connection.dispose());
  ws.on("error", () => connection.dispose());
});

// Dev: the supervisor signals a server/shared code change here. We reload by
// exiting cleanly once no agent run is active (see hub.requestReload); the
// supervisor respawns us and clients auto-reconnect with no mid-run kill.
if (!IS_PROD) {
  process.on("SIGUSR2", () => hub.requestReload());
}

function requestGracefulShutdown(signal: NodeJS.Signals): void {
  if (shutdownRequested) return;
  shutdownRequested = true;
  // Written now, not at exit: a drain the force timeout cuts short ends the
  // process without passing here again, and that is the case it explains.
  noteServerExit({ kind: "restart", detail: `Stopped by ${signal}` });
  console.log(
    `[assistant] ${signal} received; draining active sessions before shutdown.`,
  );
  // Stop accepting new HTTP requests and WebSocket upgrades immediately. Existing
  // sockets stay open so active turns can finish and clients can see the restart
  // banner until the process exits.
  server.close((err) => {
    if (err)
      console.warn(
        `[assistant] HTTP close during ${signal} failed:`,
        err.message,
      );
  });
  wss.close((err) => {
    if (err)
      console.warn(
        `[assistant] WebSocket close during ${signal} failed:`,
        err.message,
      );
  });
  for (const ws of conversationWss.clients) ws.close(1012, "Server restarting");
  conversationWss.close();
  streamingSttEngine.dispose();
  ttsEngine.dispose();
  speechWss.close((err) => {
    if (err)
      console.warn(
        `[assistant] speech WebSocket close during ${signal} failed:`,
        err.message,
      );
  });
  accountLoginWss.close((err) => {
    if (err)
      console.warn(
        `[assistant] account login WebSocket close during ${signal} failed:`,
        err.message,
      );
  });
  portForwardWss.close((err) => {
    if (err)
      console.warn(
        `[assistant] port-forward WebSocket close during ${signal} failed:`,
        err.message,
      );
  });
  portForwardGrants.revokeAll();
  stopClaudeLoginTerminals();
  // Dictation and credential login are not agent turns, so the drain must not wait on them: reject new
  // utterances and let the recognizer child go. An in-flight decode is seconds at
  // most, and leaving the child alive would hand it to ExecStop's cgroup sweep.
  void sttEngine.dispose(`Server ${signal}`);
  // The package proxy is deliberately NOT stopped here: a draining agent turn
  // may still be mid-build, and killing its dependency resolution would fail
  // the turn we are waiting for. It dies with the process.
  stopSlackAssistantChat();
  stopPermanentAssistant();
  stopMemoryMaintenance();
  stopTaskAutoArchiveSweep();
  stopScheduleWake();
  stopScheduleClock();
  stopSessionAutoArchiveSweep();
  stopOpenAiResetAutoRedeemSweep();
  stopSlackShortcutIntake();
  slackSocketMode.stop(`Server ${signal}`);
  // Stop delivering queued peer prompts too: the idle hook keeps firing as
  // active turns finish, and re-driving idle sessions from the queue would keep
  // `runningCount()` above zero so the drain never settles (deploy hangs until
  // the force timeout). Queued rows resume on next boot via drainAllQueuedOnBoot.
  stopPeerPromptDelivery();
  // Same reason, same shape, for the card outcomes waiting on an idle edge
  // (`agentHandoffs.ts`): their rows are durable and deliver after the restart.
  stopAgentHandoffDelivery();
  // A failed cold acquisition during shutdown must leave user drafts for boot.
  stopPromptQueueDelivery();
  // A background fetch is not work worth draining for, and it is not an agent
  // turn: stop scheduling new sweeps rather than waiting one out.
  void import("./worktrees/worktreeFetch.ts")
    .then((m) => m.stopBackgroundFetch())
    .catch(() => undefined);
  hub.requestGracefulShutdown({ forceAfterMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS });
}

// On deployment/systemd stop, drain instead of exiting immediately: stop new
// connections/prompts, wait for active turns to settle,
// then process.exit lets the synchronous DB close hook checkpoint SQLite.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => requestGracefulShutdown(sig));
}
if (DESKTOP_SHELL_PID !== undefined)
  stopWhenShellExits(DESKTOP_SHELL_PID, () => {
    console.log("[assistant] desktop shell is gone; shutting down.");
    requestGracefulShutdown("SIGTERM");
  });

// Defense-in-depth: an agent subprocess (e.g. the Claude Agent SDK's spawned
// CLI) can die mid-turn, and the SDK writes the prompt to its now-broken stdin,
// which surfaces as an unhandled EPIPE/ECONNRESET 'error' event on an internal
// socket — enough to take the whole server (every session) down. Swallow only
// that narrow write-failure case so the affected turn fails on its own while the
// server stays up; re-crash on anything else to preserve default behavior.
// Bun 1.4.2's error for a FileHandle closed during garbage collection, where
// Node only warns, is the other exception that only warns here
// (collectedFileHandle.ts).
process.on("uncaughtException", (err) => {
  if (ignoreCollectedFileHandle(err, "server")) return;
  const e = err as NodeJS.ErrnoException;
  if (
    (e?.code === "EPIPE" || e?.code === "ECONNRESET") &&
    e?.syscall === "write"
  ) {
    console.error(
      "Ignoring write error from a dead agent subprocess:",
      e.message,
    );
    return;
  }
  console.error("Uncaught exception:", err);
  // An unheard "error" event wraps the real reason in `context` (Node's
  // ERR_UNHANDLED_ERROR); its own message only says that nobody listened.
  const context = (err as { context?: { message?: unknown } }).context;
  noteServerExit({
    kind: "crash",
    detail: `Uncaught exception: ${
      typeof context?.message === "string"
        ? context.message
        : err instanceof Error
          ? err.message
          : String(err)
    }`,
  });
  process.exit(1);
});

// Flush + close the SQLite handle cleanly on any exit (Ctrl-C, SIGTERM, dev
// reload). Synchronous work only, which is exactly what `process.on("exit")`
// allows and what node:sqlite needs. The DATA_DIR lock goes last, once nothing
// of this process can write there any more.
process.on("exit", () => {
  closeDb();
  serverBootLock.release();
});

// Before binding: every file outside Bun's embedded module tree must exist in
// the explicit runtime root. Prompt validation then checks the tracked persona
// inventory and content, rather than mere file presence.
assertPackagedRuntimeAssets();
assertPromptAssets();

// Every constant these variables feed (DATA_DIR, HOST/PORT, AUTH_TOKEN,
// ALLOWED_ORIGINS, build stamp and core integration credentials) has been
// captured. Drop them before the first startup subprocess so neither host-tool
// probes nor a development build's git query inherits this instance's identity.
const scrubbed = scrubInstanceEnvironment();
if (scrubbed.length > 0)
  console.log(
    `[assistant] instance environment scrubbed for spawned agents: ${scrubbed.join(", ")}`,
  );

// Start the spawn broker while this process is still small: its own start is
// the last fork of the server that anything pays for, and it must come after
// the scrub so the helper does not carry this instance's identity either.
startSpawnBroker();
// Checkout git crosses the worker protocol to this process's own Worker
// (docs/workers.md); dial it now rather than on the first checkout call.
startInProcessWorker();
// Default Claude runs from DATA_DIR, not ~/.claude: copy Pandeck's own
// transcripts from home once, before the gateway or any session can run as it
// (docs/credential-distribution.md). Until the import's destination boundary is
// durable, nothing may write there, so a refusal stops the service here, before
// the gateway, the listener and every session; the next start retries
// (docs/deployment.md, "Default Claude transcript import").
// First run is decided once, from what this install holds before anything this
// boot writes, and remembered (docs/onboarding.md). A gateway client is never
// enrolled: its accounts arrive from the remote gateway after boot.
initOnboarding(() => ({
  settingsFile: existsSync(APP_SETTINGS_PATH),
  sessions: sessionStore.hasAnySession(),
  accounts: listCredentialProfiles().length > 0,
  gatewayClient: Boolean(GATEWAY_RELAY),
}));
// A fresh install starts with memory off; until this lands the memory gate
// holds it off. Retried by every onboarding check; never fails boot.
void persistFirstRunMemoryOptOut();
const homeImportRefusal = await homeTranscriptImportStartupRefusal();
if (homeImportRefusal !== undefined) {
  console.error(homeImportRefusal);
  process.exit(1);
}
const installCoderApproval = registerCoderApproval();
const onSchedulesSettingsChanged = (listener: () => void) =>
  onSettingsChanged(({ sections }) => {
    if (sections.includes("schedules")) listener();
  });
const logScheduleWake = (diagnostic: string) =>
  console.warn(`[schedules] ${diagnostic}`);
const scheduleWakeEnabled =
  !shutdownRequested && !hub.isReloadQueued() && Boolean(CODER_APP_STATUS);
if (scheduleWakeEnabled && GATEWAY_RELAY) {
  scheduledRelease = createScheduledRelease({
    store: scheduleStore,
    onSettingsChange: onSchedulesSettingsChanged,
    onWorkChange: (sample) =>
      onStateTopicCommitted(["background", "watches"], sample),
    onTurnChange: (sample) =>
      sessionRuntime.subscribeEvents((_sessionId, event) => {
        if (event.type === "runStateChanged") sample();
      }),
    readActivity: (now) =>
      readInstanceActivity({
        now,
        runningTurns: () => hub.runningCount({ includeRuntime: true }),
      }),
    log: logScheduleWake,
  });
}
// Load the attendance veto before the server serves users or dials a link.
scheduleWake = createScheduleWakePublisher({
  enabled: scheduleWakeEnabled,
  clientMode: Boolean(GATEWAY_RELAY),
  dataDir: DATA_DIR,
  store: scheduleStore,
  onSettingsChange: onSchedulesSettingsChanged,
  publish(snapshot) {
    scheduledRelease?.update(snapshot);
    publishScheduleWakeStatus(snapshot.status);
  },
  log: logScheduleWake,
});
if (scheduleWake) {
  // Dev reloads share the same admission boundary as production drains.
  hub.registerLifecycleDrainParticipant({
    closeAdmissions: stopScheduleWake,
    drain: async () => {},
  });
}
// Opt-in: dial a standalone gateway when its socket is configured, otherwise
// preserve the one-shot in-process boot. The socket link reconnects and resyncs
// without starting or stopping the gateway. Every profiled open gets a lease.
if (GATEWAY_RELAY) {
  // Client mode: a remote gateway owns the accounts; logins wait for it.
  startGatewayClientLink({
    socketPath: GATEWAY_RELAY.socketPath,
    relayPort: GATEWAY_RELAY.port,
    installCoderApproval,
    ...(scheduleWake && { scheduleWake: scheduleWake.link }),
  });
} else if (GATEWAY_ENABLED) {
  startGatewayLink({
    stateDir: join(DATA_DIR, "gateway"),
    port: GATEWAY_PORT,
    ...(GATEWAY_SOCKET
      ? { socketPath: GATEWAY_SOCKET }
      : {
          renewCodex: renewCodexCredential,
          loginDrivers: {
            claude: claudeLoginDriver,
            "openai-codex": codexLoginDriver,
          },
        }),
  });
  // Settings hears of every login-stuck change from the link's start.
  followLoginHoldStatuses();
  // Health takes a served account's needs-login only from the gateway (C16).
  followGatewayCredentialStatuses();
}
followGatewayStatus();
// The unit keeps this process the OOM killer's last victim; hand every agent
// process, and the broker, back the neutral score they inherited away.
startChildOomScoreRelease();
console.info(memoryLogLine());
startMemoryLog();

// The packaged stamp was captured when buildInfo.ts loaded. After the scrub, a
// development checkout may safely ask git for its build identity.
const SERVER_BUILD = serverBuildInfo();

// The agent toolchain is the HOST's, not vendored, so the declared floors in
// config/host-tools.json are checked once here. Failing the boot is the point: a
// missing `bash` would otherwise show up inside somebody's first agent turn.
verifyRequiredHostTools();

// pi's grep/find resolve rg/fd on every call and fork this server to probe PATH
// unless its bin dir already holds them; link the host's copies there once.
linkPiToolBinaries();
// Direct local macOS logins may use the isolated profile's Keychain entry.
await startClaudeCredentialStatusChecks();

// Discover the optional streaming runtime once, without loading any weights.
await probeStreamingRecognizer();
await probeTtsRuntime();

server.listen(PORT, HOST, () => {
  const displayHost = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
  console.log(
    `[assistant] build ${formatBuildInfo(SERVER_BUILD)} (reported to clients on ready)`,
  );
  console.log(`[assistant] server listening on http://${displayHost}:${PORT}`);
  console.log(
    `[assistant] websocket on ws://${displayHost}:${PORT}/ws (server frames >= ${COMPRESSED_SERVER_FRAME_MIN_BYTES} bytes are deflated)`,
  );
  if (!IS_PROD && displayHost === "localhost") {
    console.log(
      `[assistant] dev network access enabled — use http://<this-machine-ip>:${PORT} for API/WebSocket`,
    );
  }
  if (!IS_PROD)
    console.log(
      "[assistant] dev mode — start the web UI with the Vite dev server",
    );
  console.log(authTokenStartupMessage());
  try {
    const recovered = reconcileMissingPiSessionMetadata();
    if (recovered > 0)
      console.log(
        `[assistant] recovered ${recovered} pi session metadata row(s) from native transcripts`,
      );
  } catch (err) {
    console.warn(
      "[assistant] session metadata recovery failed:",
      errorText(err),
    );
  }
  registerPdfClaudeFallback();
  // One-time: Knowledge links from entry ids to file paths. Best-effort; a
  // failure is retried on the next start.
  void migrateKnowledgeLinks()
    .then((summary) => {
      if (summary)
        console.log(
          `[knowledge] links now name file paths: ${JSON.stringify(summary)}`,
        );
    })
    .catch((err) =>
      console.warn("[knowledge] link migration failed:", errorText(err)),
    );
  // Under either switch: with the gateway on, these runtimes read credential
  // presence only and never refresh (`piSdk/presenceCredentialStore.ts`).
  void warmCredentialProfileModelRuntimes().catch((err) =>
    console.warn("[models] credential profile warm-up failed:", errorText(err)),
  );
  // Creating a runtime fetches no catalog: this checks each one now, joining
  // the warm-up's runtimes, then hourly; pi's four-hour window gates the
  // network.
  startModelCatalogRefresh();
  // Each enabled Claude account's model listing through the gateway: now,
  // hourly, and again when its login changes. Without a gateway nothing is
  // read and every account offers the curated list.
  startClaudeAccountModelRefresh();
  // Turns runtime events into the Sessions inbox's run-start / failure /
  // settlement-reactivation facts for every harness at once.
  installSessionActivityTracking();
  // A session that asked to settle itself (and remove its own worktree) does
  // so once the turn that asked completes (`sessionSelfSettle.ts`).
  installSessionSelfSettle();
  // A delegated child's failed turn becomes a durable notice for the
  // coordinator waiting on it, recorded before the run's closing marker.
  installDelegationFailureNotices();
  // A terminal quota or rate-limit failure offers "Continue on" another
  // engine's model, for the user to take (`sessionContinueOffer.ts`).
  installContinueOffers();
  // A raised peer-turn cap starts the waiting children it now has room for.
  installHeldDirectPeerStarts();
  // An idle session is reminded of the peer requests it has not answered;
  // the limit decides which of them the session list shows as still owed.
  installReplyReminders();
  onSettingsChanged(({ sections }) => {
    if (sections.includes("sessionPeerPromptReminderLimit"))
      touchAllSessionRows("reminder-limit");
    // The Claude SDK switch decides whether a Claude account offers models.
    if (sections.includes("claudeSdk")) void checkOnboarding();
  });
  // First run ends where the server learns an account changed: created,
  // enabled, signed in, an endpoint saved or its models discovered.
  subscribeCredentialProfileChanges(() => void checkOnboarding());
  void checkOnboarding();
  // Publishes proxy/CA env vars to `childProcessEnv()` (never process.env), so
  // every later-spawned agent, host command and build tool gets them while the
  // server's own traffic stays direct. Best-effort: a failure here must
  // never stop the server from serving.
  void startPackageProxyIfEnabled()
    .then((status) => {
      if (status.running)
        console.log(
          `[package-proxy] ready on ${status.url} (${status.hosts?.join(", ")})`,
        );
      else
        console.log(
          `[package-proxy] not running: ${status.reason ?? "disabled"}`,
        );
    })
    .catch((err) =>
      console.warn("[package-proxy] start failed:", errorText(err)),
    );
  startMemoryMaintenance();
  stampSwitchedBindingRuns();
  // The delivery predicates are filled in once the scheduler exists, below.
  const idleAlertHost: IdleAlertHost = {
    exists: (sessionId) => {
      const session = sessionStore.get(sessionId);
      return session !== undefined && session.deletedAt === undefined;
    },
    running: (sessionId) => hub.getLiveById(sessionId)?.isRunning === true,
    deliveryInFlight: () => false,
    deliveryOwed: () => false,
    autoApprovalExecuting: isAutoApprovalExecuting,
    autoApprovalPending: hasAutoApprovalPending,
    awaitedBackgroundWork: (sessionId) =>
      backgroundWorkStore
        .listItems({ ownerSessionId: sessionId, state: "active" })
        // A Stop the requester asked for defers its fact instead of waking
        // (`backgroundWork/deliveryPolicy.ts`), so it will not end the wait.
        .filter(
          (item) =>
            item.intent === "awaited" &&
            (item.stopState === "none" || item.stopOrigin !== "requester"),
        )
        .map((item) => ({ label: item.label })),
    attended: (sessionId) => hub.sessionAttended(sessionId),
    backgroundHoldMs: () =>
      getSettings().notificationBackgroundHoldMinutes * 60_000,
    send: deliverAppNotification,
  };
  const idleAlerts = createIdleAlertGate(idleAlertHost);
  installIdleAlertGate(idleAlerts);
  subscribeSessionRunStarted((sessionId) => idleAlerts.runStarted(sessionId));
  // Synthetic host commands close their turn without a provider completion.
  subscribeSessionTurnClosed((sessionId) => idleAlerts.turnClosed(sessionId));
  // Reload and shutdown resume nothing: a held result goes out before exit.
  hub.registerLifecycleDrainParticipant({
    closeAdmissions: () => {},
    drain: () => idleAlerts.flush(IDLE_ALERT_FLUSH_TIMEOUT_MS),
  });
  trackSessionRunHealth({
    session: (sessionId) => sessionStore.get(sessionId),
    subscribeStarted: subscribeSessionRunStarted,
    subscribeFailed: subscribeSessionRunFailed,
    subscribeClosed: subscribeSessionTurnClosed,
  });
  // Declarative Web Push is driven by a real normalized run completion, not a
  // generic idle transition or synthetic host command.
  subscribeSessionRunCompleted((sessionId, stopReason, origin, engine) => {
    // Every completion ends one link of a possible chain; the gate re-arms
    // before the completion below decides whether it earns an alert itself.
    idleAlerts.runCompleted(sessionId, stopReason);
    void notifySessionTurnCompleted(sessionId, stopReason, {
      ...(origin ? { origin } : {}),
    }).catch((err) => {
      console.warn(
        "[web-push] session completion notification failed:",
        errorText(err),
      );
    });
    // A finished run moved this account's usage. The run completion is the only
    // trigger we take (a session's last turn IS one, and the idle hook is a
    // superset that would double-fetch); it only marks the account the run
    // ran on dirty.
    const profileId = usageProfileForSession(
      sessionStore.get(sessionId),
      engine,
    );
    if (profileId) markUsageProfileDirty(profileId);
  });
  // Each boot recovery is its own step: one that throws (a corrupt row) must
  // not skip every recovery after it.
  bootStep("interrupted-run marking", () => {
    // Which sessions hold a turn the process died inside. Every harness flushes a
    // turn's assistant entry and tool results together at completion, so a killed
    // turn leaves NO transcript and the session reads as idle and healthy; the
    // run bracket in its log is the only evidence, and this is the one moment it
    // can be read honestly (nothing is live yet, so an open bracket cannot be a
    // turn that is merely still going).
    const interrupted = markInterruptedRunsOnBoot({
      cause: takePreviousServerExit(),
      turnEvidence: (id, since) => harnessRegistry.interruptedTurn(id, since),
    });
    if (interrupted > 0)
      console.log(
        `[assistant] ${interrupted} session(s) hold a turn cut off by the previous exit`,
      );
  });
  bootStep("delegation-failure recovery", () => {
    // Before peer recovery reclassifies the rows of runs the restart cut off:
    // a failure journaled but never recorded still owes its coordinator the
    // notice (`delegationFailureJournal.ts`).
    const recovered = recoverJournaledFailuresOnBoot();
    if (recovered > 0)
      console.log(
        `[assistant] recovered ${recovered} delegation failure notice(s) from runs the previous exit cut off`,
      );
  });
  bootStep("peer-prompt recovery", () => {
    const recovered = recoverPeerPromptsOnBoot();
    if (recovered.recovered > 0)
      console.log(
        `[assistant] recovered ${recovered.recovered} in-flight peer prompt(s) (${recovered.interrupted} interrupted after prior admission)`,
      );
  });
  bootStep("server-task backend", registerServerTaskBackend);
  bootStep("background-work reconciliation", () => {
    // No background command or monitor survives an OS process restart, so
    // anything a previous epoch left nonterminal is lost. Never replayed.
    const sweptProviderTemps = sweepBackgroundTaskOutputTemps();
    if (sweptProviderTemps > 0)
      console.log(
        `[background] removed ${sweptProviderTemps} abandoned provider temp tree(s)`,
      );
    const background = reconcileBackgroundWorkOnBoot();
    if (background.items > 0 || background.hosts > 0)
      console.log(
        `[background] marked ${background.items} work item(s) and ${background.hosts} host epoch(s) lost from a previous process`,
      );
    const deleted = tombstoneDeletedOwnersOnBoot();
    if (deleted.items > 0)
      console.log(
        `[background] tombstoned ${deleted.items} work item(s) of ${deleted.owners} deleted session(s)`,
      );
    if (deleted.blockedOwners > 0)
      console.warn(
        `[background] ${deleted.blockedOwners} deleted session(s) still own live background work; left as members`,
      );
  });
  const deliveryScheduler = createDeliveryScheduler({
    ...sessionDeliveryLanes(backgroundCompletionDelivery),
    runAutoApprovals: (sessionId) => runAutoApprovals(sessionId, false),
    live: (sessionId) => {
      const live = hub.getLiveById(sessionId);
      return isPromptQueueDriver(live) ? live : undefined;
    },
    acquire: async (sessionId) => {
      const live = await hub.acquireById(sessionId);
      return isPromptQueueDriver(live) ? live : undefined;
    },
    held: automaticTurnsHeld,
    shutdown: () => shutdownRequested,
    // Lanes retain their diagnostic state. Never log a provider's raw words.
    reportError: (sessionId, lane) =>
      console.warn(`[delivery] ${lane} for ${sessionId} failed`),
  });
  // Turn-result alerts wait for the session to settle (`docs/notifications.md`).
  idleAlertHost.deliveryInFlight = (sessionId) =>
    deliveryScheduler.inFlight(sessionId);
  idleAlertHost.deliveryOwed = (sessionId) => deliveryScheduler.owes(sessionId);
  // Collect cheap pending-agent offers before admission, but never wait for
  // workflow operation recovery. True idle/Resume offers retain reminders.
  const deliveryBoot = createDeliveryBoot(deliveryScheduler);
  const offerDelivery = deliveryBoot.offer;
  setDeliveryWake(offerDelivery, deliveryBoot.offerAndWait);
  // A turn held by its pending runtime selection waits on its accounts: when
  // one is enabled, logged in again or leaves its bench, the held work is
  // offered again (`sessionPendingRuntime.ts`).
  subscribeCredentialProfileChanges(() => wakePendingRuntimeSessions());
  subscribeAccountHealthChanges(() => wakePendingRuntimeSessions());
  setPromptQueueHost({
    live: (sessionId) => {
      const live = hub.getLiveById(sessionId);
      return isPromptQueueDriver(live) ? live : undefined;
    },
    publish: (sessionId, queue) => hub.broadcastPromptQueue(sessionId, queue),
    reportError: (sessionId, message) =>
      hub.reportSessionError(sessionId, message),
    // A queue failure or removal is a wake, never a reminder opportunity.
    yieldToOthers: (sessionId) => {
      offerDelivery(sessionId);
    },
  });
  setHumanPromptHook(
    // Every human prompt closes its session's peer chains. No prompt changes
    // who owns a spawned session: that is the explicit Take over command.
    closeChainsForHumanPrompt,
  );
  setSessionIdleHook((sessionId, endedRunId) => {
    // A direct child that went idle may free its coordinator's slot.
    nudgeHeldStartsForChild(sessionId);
    offerDelivery(sessionId, true, endedRunId);
  });
  setAutomaticTurnHoldHost({
    changed: (sessionId) => publishPromptQueue(sessionId),
    resumed: (sessionId) => {
      offerDelivery(sessionId, true);
      resumePermanentAssistantIntake(sessionId);
    },
  });
  const offerOnBoot = (sessionId: string): void => {
    offerDelivery(sessionId);
  };
  bootStep("owed background delivery", () => {
    // After reconciliation (each notice reads its row as it ended) and after
    // the idle chain is wired: a fact released before the restart is offered
    // through the usual peer-first drain. What a Stop touched comes back until
    // it is delivered; nothing else does. Still inside the synchronous listen
    // callback, before anything this process prompts: every claimed or bound
    // row it finds belongs to a process that is gone.
    const outbox = restoreOwedBackgroundDelivery(
      backgroundCompletionDelivery,
      offerOnBoot,
    );
    if (outbox.restored > 0 || outbox.forgotten > 0 || outbox.interrupted > 0)
      console.log(
        `[background] restored ${outbox.restored} owed completion(s) of stopped sessions; forgot ${outbox.forgotten}; ${outbox.interrupted} session(s) have handling cut off by the restart`,
      );
  });
  // Recovery prepares rows synchronously before any session's pass starts.
  // Each chain is ordered, but no session waits on another session's turn.
  bootStep("auto-approval recovery", () =>
    recoverAutoApprovalsOnBoot(offerOnBoot),
  );
  bootStep("agent-handoff recovery", () =>
    recoverAgentHandoffsOnBoot(undefined, offerOnBoot),
  );
  // Start review's jobs (`docs/pull-requests.md`, "Start review"): none stays
  // in flight across a restart. A queued or preparing job runs again; one cut
  // off while starting its session is failed with Retry, never resumed unasked.
  bootStep("review-job recovery", () => {
    const recovered = recoverPullRequestReviewJobs();
    if (recovered.resumed > 0 || recovered.failed > 0)
      console.log(
        `[review-jobs] resumed ${recovered.resumed} job(s); ${recovered.failed} cut off while starting a session`,
      );
    hub.registerLifecycleDrainParticipant({
      closeAdmissions: closeReviewJobAdmissions,
      drain: async () => {},
    });
  });
  // Background work has been reconciled. Sample before offering more work;
  // the reporter stays active during drain, until the process exits.
  if (CODER_APP_STATUS)
    bootStep("Coder activity", () =>
      followCoderActivity(CODER_APP_STATUS, () =>
        hub.runningCount({ includeRuntime: true }),
      ),
    );
  bootStep("prompt-queue recovery", () => drainPromptQueuesOnBoot(offerOnBoot));
  bootStep("peer-prompt recovery offers", () =>
    drainAllQueuedOnBoot(offerOnBoot),
  );
  // Before the clock: an attempted occurrence a restart interrupted is
  // settled from its target's transcript, and every owed target is offered.
  bootStep("scheduled-prompt recovery", () =>
    recoverScheduledPromptsOnBoot(offerOnBoot),
  );
  // After every delivery recovery, so an occurrence the clock claims finds the
  // owed work restored. Its boot tick runs the first maintenance sweep, which
  // also deletes Schedules whose target session was deleted while down. Each
  // claim wakes its target's scheduled prompts lane.
  bootStep("schedule clock", () => {
    startScheduleClock({
      claimed: (target) => offerDelivery(target),
      // Only a claim made while running starts a session; boot never does.
      claimedNewSession: (occurrence) => void startScheduledSession(occurrence),
    });
    bootStep("Schedule wake", () => {
      scheduledRelease?.start();
      scheduleWake?.start();
    });
  });
  bootStep("Watch polling", () => {
    const stop = startWatchPolling(recoverWatchDeliveries);
    hub.registerLifecycleDrainParticipant({
      closeAdmissions: stop,
      drain: async () => {},
    });
  });
  // After recovery and the idle wiring: children that waited for a slot across
  // the restart start as the surviving work allows.
  bootStep("held direct peer starts", () => startHeldDirectPeersOnBoot());
  // A failure backlog beyond what boot recorded drains in yielding batches.
  bootStep("failure-journal backlog", () => drainJournaledFailureBacklog());
  bootStep("settings sign-in cards", () => watchSignInCards());
  bootStep("peer-prompt retention", () => runPeerPromptRetention());
  void sweepMainWorktreeCommentRetention().catch((err) =>
    console.warn(
      "[worktrees] main-checkout comment retention sweep failed:",
      errorText(err),
    ),
  );
  setInterval(
    () => {
      try {
        runPeerPromptRetention();
      } catch (err) {
        console.warn("[peer-prompt] retention sweep failed:", errorText(err));
      }
      void sweepMainWorktreeCommentRetention().catch((err) =>
        console.warn(
          "[worktrees] main-checkout comment retention sweep failed:",
          errorText(err),
        ),
      );
    },
    24 * 60 * 60 * 1000,
  ).unref();
  // The retry/lease sweeps are the ONLY path back from retryable_failed and
  // an expired dispatch lease respectively — without this interval those
  // rows would never recover in a running server. Run once at boot too.
  bootStep("peer-prompt retry sweep", () => sweepPeerPromptRetries());
  bootStep("dispatch-lease sweep", () => sweepExpiredLeases());
  bootStep("session list boot touch", () => {
    // After reconciliation and recovery: a restart resets every live field,
    // so every live row gets a revision newer than anything a client cached.
    // The production audit baseline is captured in the same synchronous step
    // and so already postdates the touch (`docs/session-list.md`, "Audit").
    touchAllSessionRows("boot");
    captureSessionListBaseline();
    hub.seedArchivedSessionCount();
  });

  setInterval(() => {
    try {
      sweepPeerPromptRetries();
    } catch (err) {
      console.warn("[peer-prompt] retry sweep failed:", errorText(err));
    }
    try {
      sweepExpiredLeases();
    } catch (err) {
      console.warn("[peer-prompt] lease sweep failed:", errorText(err));
    }
  }, RETRY_SWEEP_INTERVAL_MS).unref();
  startPermanentAssistant();
  startTaskAutoArchiveSweep();
  startSessionAutoArchiveSweep();
  startOpenAiResetAutoRedeemSweep();
  // Socket Mode is outbound-only, so Slack shortcuts/events work behind Tailscale.
  startSlackShortcutIntake();
  startSlackAssistantChat();
  slackSocketMode.start();
  // Start the always-on git-state watchers for every registered worktree, and
  // rescan a viewed worktree after each tool call of a session linked to it.
  void import("./worktrees/worktreeWatcher.ts")
    .then((m) => {
      subscribeSessionToolCompleted(m.rescanSessionWorktree);
      return m.rehydrateWorktreeWatchers();
    })
    .catch((err) =>
      console.warn("[worktrees] watcher rehydrate failed:", errorText(err)),
    );
  // Keep remote-tracking refs current for the repos someone is looking at, so
  // the `behind` counts a worktree reports are answers rather than guesses.
  // A no-op unless this instance is the one configured to fetch.
  void import("./worktrees/worktreeFetch.ts")
    .then((m) => m.startBackgroundFetch())
    .catch((err) =>
      console.warn(
        "[worktrees] background fetch start failed:",
        errorText(err),
      ),
    );
  // One-time: name the creating session of worktrees made before
  // `worktree_create` recorded it. Reads session logs, so it stays off the
  // boot path; a failure is retried on the next start.
  void import("./worktrees/worktreeCreatorBackfill.ts")
    .then((m) => m.backfillWorktreeCreators())
    .then((summary) => {
      if (summary)
        console.log(`[worktrees] creator backfill: ${JSON.stringify(summary)}`);
    })
    .catch((err) =>
      console.warn("[worktrees] creator backfill failed:", errorText(err)),
    );
  // Restore any merge that was mid-conflict when the server restarted.
  void import("./worktrees/worktreeMerge.ts")
    .then((m) => m.reconcileWorktreeMergesOnBoot())
    .catch((err) =>
      console.warn("[worktrees] merge reconcile failed:", errorText(err)),
    );
  // Observe live `/pr` cards' CI/review/mergeability without needing a viewer,
  // and release any card action the previous process died in the middle of.
  void import("./pullRequestActions.ts")
    .then((m) => m.reconcilePullRequestCardActionsOnBoot())
    .catch((err) =>
      console.warn("[pull-requests] action reconcile failed:", errorText(err)),
    );
  void import("./pullRequestWatcher.ts")
    .then((m) => {
      m.startPullRequestWatcher();
      return m.reconcilePullRequestCardsOnBoot();
    })
    .catch((err) =>
      console.warn("[pull-requests] watcher start failed:", errorText(err)),
    );
  // Keep the sidebar inventory current even when no browser has that view open.
  // Its HTTP endpoint serves only the persisted snapshot written by this loop.
  void import("./pullRequestInventorySync.ts")
    .then((m) => {
      m.startPullRequestInventorySync();
      // A GitHub write (a replaced PAT, a changed gateway coverage) may change
      // who "you" are: re-read the lists under it now. The served answer binds
      // review evidence and selection flags even when that refresh fails.
      onSettingsChanged(({ sections }) => {
        if (sections.includes("github"))
          m.rereadPullRequestsForGithubIdentity();
      });
    })
    .catch((err) =>
      console.warn(
        "[pull-requests] inventory sync start failed:",
        errorText(err),
      ),
    );
  // Register every executor BEFORE reconciliation can re-dispatch a pending
  // reservation or retry a running retry-safe host operation left by a crash.
  void Promise.all([
    import("./workflow/agentExecutor.ts"),
    import("./workflow/commitSyncOperation.ts"),
    import("./workflow/deliveryOperations.ts"),
    import("./workflow/pullRequestObservation.ts"),
  ])
    .then(async ([agent, commitSync, delivery, observation]) => {
      agent.registerWorkflowAgentExecutorRuntime();
      commitSync.registerCommitSyncOperationRuntime();
      delivery.registerDeliveryOperationsRuntime();
      observation.registerPullRequestObservationRuntime();
      // Agent registration synchronously offers recovered pending assignments.
      // Release admission before any observation or host operation can wait.
      bootStep("session delivery", () => {
        void deliveryBoot.release();
      });
      await observation.reconcilePullRequestObservationsOnBoot();
    })
    // Then decide what each open Workflow Run may resume: re-dispatch pending
    // reservations, adopt surviving agent steps, and pause unsafe work.
    .then(() => import("./workflow/engine.ts"))
    .then((m) => m.reconcileWorkflowRunsOnBoot())
    // Runs that completed before their sessions were shelved — or before this
    // rule existed — leave the inbox now. Last, so a run this boot just drove to
    // completion is included.
    .then(() => settleCompletedWorkflowRunSessionsOnBoot())
    .catch((err) =>
      console.warn("[workflow] run reconcile failed:", errorText(err)),
    )
    .finally(() => {
      // Import/registration failure must not strand unrelated session debt.
      void deliveryBoot.release();
    });
});

function initialSessionRoute(
  req: IncomingMessage,
): { sessionId: string; timelineCache?: TimelineCacheDescriptor } | undefined {
  try {
    const requestUrl = new URL(
      req.url ?? "/ws",
      `http://${req.headers.host ?? `localhost:${PORT}`}`,
    );
    const sessionId = requestUrl.searchParams.get("sessionId")?.trim();
    if (!sessionId) return undefined;
    const timelineCache = timelineCacheFromQuery(requestUrl.searchParams);
    return { sessionId, ...(timelineCache ? { timelineCache } : {}) };
  } catch {
    // Best-effort route hint only; fall back to the default fresh session.
  }
  return undefined;
}

function timelineCacheFromQuery(
  params: URLSearchParams,
): TimelineCacheDescriptor | undefined {
  const projectionVersion = Number(params.get("tlv"));
  const startIndex = Number(params.get("tlst"));
  const entryCount = Number(params.get("tlc"));
  const lastEntryId = params.get("tlid")?.trim();
  const lastEntrySeq = Number(params.get("tls"));
  const fingerprint = params.get("tlf")?.trim();
  if (
    !Number.isInteger(projectionVersion) ||
    projectionVersion < 1 ||
    !Number.isInteger(startIndex) ||
    startIndex < 0 ||
    !Number.isInteger(entryCount) ||
    entryCount < 1 ||
    !lastEntryId ||
    !isSafeId(lastEntryId) ||
    !Number.isInteger(lastEntrySeq) ||
    lastEntrySeq < 0 ||
    !fingerprint ||
    fingerprint.length > 64
  )
    return undefined;
  return {
    projectionVersion,
    startIndex,
    entryCount,
    lastEntryId,
    lastEntrySeq,
    fingerprint,
  };
}

function corsJsonHeaders(
  req: IncomingMessage,
  statusHeaders: Record<string, string> = {},
): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    ...corsHeaders(req),
    ...statusHeaders,
  };
}

/**
 * CORS headers that reflect the request's Origin when it is allowed (instead of
 * the old `*`), so credentials/tokens stay scoped to trusted origins. A missing
 * or rejected Origin gets no `access-control-allow-origin` — browser CORS then
 * blocks it, while the guard has already rejected the rejected case.
 */
function corsHeaders(req: IncomingMessage): Record<string, string> {
  const base: Record<string, string> = {
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers":
      "content-type, x-assistant-token, authorization",
    vary: "Origin",
  };
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(req))
    base["access-control-allow-origin"] = origin;
  return base;
}

/** Collect a raw binary request body, refusing anything over `maxBytes`. */
function readBinaryBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > 70_000) {
        reject(new Error("Request body is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}") as T);
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    });
    req.on("error", reject);
  });
}

/**
 * An OAuth callback stores its tokens inside the integration module, so run
 * that section's effects and tell open Settings pages. The connection itself
 * succeeded either way; a failed effect is only logged.
 */
async function announceOAuthConnection(
  section: "google" | "slack" | "tempo",
): Promise<void> {
  await announceSettingsWritten([section]).catch((err: unknown) =>
    console.warn(`[${section}] after connecting:`, errorText(err)),
  );
}

function oauthHtml(
  provider: "google" | "slack" | "tempo",
  ok: boolean,
  message: string,
): string {
  const label =
    provider === "google"
      ? "Google Workspace"
      : provider === "tempo"
        ? "Tempo"
        : "Slack";
  const title = ok ? `${label} connected` : `${label} connection failed`;
  const color = ok ? "#16a34a" : "#dc2626";
  const messageType =
    provider === "google"
      ? "assistantGoogleOAuthComplete"
      : provider === "tempo"
        ? "assistantTempoOAuthComplete"
        : "assistantSlackOAuthComplete";
  const payload = JSON.stringify({ type: messageType, ok });
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font:14px system-ui;margin:2rem;line-height:1.45"><h1 style="color:${color};font-size:18px">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p>You can close this tab and return to Pandeck settings.</p><script>if(window.opener){window.opener.postMessage(${payload},"*");setTimeout(()=>window.close(),1200);}</script></body>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"]/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch,
  );
}
