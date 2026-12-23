/**
 * An in-process Claude session driven by the Claude Agent SDK.
 *
 * This session owns the conversation: it opens each query on its Worker
 * (`openHostedClaudeQuery`), consumes the SDK message stream, and emits this
 * repo's websocket envelopes directly. Raw prompting is private; app code
 * drives it through the normalized runtime adapter/facade.
 *
 * STREAMING STRATEGY (avoids double-counting):
 *   - TEXT and THINKING blocks of the live turn are built ONLY from `stream_event`
 *     deltas (text_delta → appendText("text") + textDelta; thinking_delta →
 *     appendText("thinking") + thinkingDelta). The committed `assistant` message is
 *     NOT used to append text/thinking.
 *   - The committed `assistant` message is used ONLY to open tool blocks with their
 *     FULL `input` as `args` (toolStart) for any tool_use not already started, and
 *     to capture message id / model / usage.
 *   - `tool_result` `user` messages finalize tools (updateTool done + toolEnd).
 *   - The `result` message ends the turn: commit the live turn, assistantEnd →
 *     history → state, persist, maybeAutoName.
 *
 * SUB-MESSAGE IDENTITY:
 *   One provider turn emits thinking/text/tool blocks as SEPARATE `assistant`
 *   messages sharing the turn's `message.id`, interleaved with stream deltas. We
 *   track `#streamMessageId` (from message_start) and a per-block tool-id map so
 *   that thinking-then-text produce separate blocks in order, and `input_json_delta`
 *   events (which lack a tool id) are attributed to the right tool block.
 */
import { randomUUID } from "node:crypto";
import {
  assertAccountRecoveryAdmission,
  AccountSwitchBlockedError,
} from "../session/runtime/accountRecoveryAdmission.ts";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentType,
  ContextInfo,
  DisplayMessage,
  Harness,
  ModelOption,
  PromptAttachment,
  ProviderErrorInfo,
  SessionForkOrigin,
  SessionMode,
  SessionNamingSettings,
  SessionToolLoadEvent,
  ThinkingLevel,
} from "@assistant/shared";
import {
  CLAUDE_SDK_PROVIDER,
  clampThinkingLevelForModel,
  isCodingAgentType,
  sessionModeOrDefault,
  UNLABELED_SESSION_TITLE,
} from "@assistant/shared";
import {
  displayMessageCount,
  entriesToDisplayMessages,
} from "@assistant/shared/display";
import type {
  AgentContentBlock,
  AgentUsage,
  PromptDelivery,
  PromptOrigin,
} from "@assistant/shared/session";
import type {
  ClientTimelineEntry,
  HostCommandCard,
} from "@assistant/shared/runtime";
import {
  createClaudeSessionToolServer,
  type ClaudeSessionToolServer,
} from "./toolServer.ts";
import {
  createClaudeHostedEngineFactory,
  registerClaudeHostedSession,
} from "./claudeEngineHosted.ts";
import {
  openHostedClaudeQuery,
  type RemoteClaudeQuery,
} from "./remoteClaudeQuery.ts";
import {
  closeToolGroupSession,
  hasToolGroupSession,
} from "../mcp/toolGroups/registry.ts";
import { removeSessionArtifact } from "../mcp/toolGroups/packRuntime.ts";
import { buildCommitSessionManager } from "../claudeCommitContext.ts";
import {
  buildModelPromptWithAttachments,
  type ImageContentLike,
} from "../promptAttachments.ts";
import { removeAgentTempTree } from "../agentTempTree.ts";
import { eagerToolNamesFor } from "../tools/catalog.ts";
import { externalToolName, MCP_SERVER_NAME } from "../mcp/names.ts";
import { PendingCardPayloads } from "../mcp/tool.ts";
import {
  sessionPromptConditions,
  type PromptConditions,
} from "../promptConditions.ts";
import { activeSkillsForSession } from "../sessionSkills.ts";
import { sessionAgent } from "../agents/sessionAgent.ts";
import type {
  SkillInvocationCommand,
  SkillInvocationToolCall,
  SkillInvocationTranscript,
} from "../skills/skillInvocations.ts";
import {
  skillRuntimePluginName,
  skillSetHash,
} from "../skills/skillRuntimeMaterializer.ts";
import {
  fallbackSessionTitle,
  generateSessionTitle,
} from "../sessionNaming.ts";
import { getSettings } from "../settings.ts";
import { CWD } from "../config.ts";
import { claudeProfileRuntime } from "../credentialProfiles.ts";
import {
  hasPendingAgentQuestion,
  questionRequestIdFromToolResult,
  relinkAgentQuestionToolCallId,
  subscribeAgentQuestionChanges,
} from "../tools/core/questionTool.ts";
import type {
  CompactionWindowApplyResult,
  CompactionWindowHarnessStatus,
  CompactionWindowLowerResult,
  HarnessHost,
  SessionNativeFacts,
  LiveSession,
  Viewer,
} from "../harness.ts";
import { SessionResidency } from "../sessionKit/residency.ts";
import {
  discardHostCommandTurn,
  finishHostCommandCard,
  finishHostCommandTool,
  HostCommandProviderError,
  HostCommandRefusalError,
  hostCommandTurn,
  openHostCommandTurn,
  updateHostCommandTool,
  type HostCommandResult,
  type HostCommandTurnTarget,
} from "../sessionKit/hostCommandTurn.ts";
import type {
  HostClearOutcome,
  HostCompactionOutcome,
} from "../hostSlashCommands.ts";
import { resetMemorySessionContext } from "../memory/memoryRuntime.ts";
import { memoryScheduler } from "../memory/memoryScheduler.ts";
import {
  createClaudeSdkAdapter,
  type ClaudeSdkAdapterDriver,
} from "../session/adapters/claudeSdk.ts";
import type {
  PromptableAdapter,
  ProviderActivityKind,
  RunFailureFacts,
} from "../session/adapters/contract.ts";
import {
  appendText,
  estimateTokens,
  updateTool,
} from "../session/runtime/liveBlocks.ts";
import {
  NativeAdapterEventSource,
  perTurnUsage,
  type AdapterEventListener,
  type CumulativeUsageTotals,
} from "../session/adapters/nativeEvents.ts";
import type {
  ClaudeSdkRecord,
  ClaudeSdkRecordMeta,
  ClaudeSdkUsageRecord,
} from "./claudeSdkRecords.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  assertSessionAccountSwitch,
  type AccountSwitchOptions,
} from "../sessionAccount.ts";
import {
  approvalsForSession,
  hasPendingApproval,
  subscribePendingApprovalChanges,
  withApprovalBlocks,
} from "../pendingApprovals.ts";
import {
  cardsForSession,
  hasChoosingTaskCard,
  subscribeChoosingTaskCardChanges,
  withPullRequestCardBlocks,
} from "../pullRequestCards.ts";
import { sessionRunStartedAt } from "../sessionActivity.ts";
import { drainRecipient } from "../peerPrompt.ts";
import { backgroundWorkStore } from "../db/backgroundWorkStore.ts";
import { captureTaskOutputArtifact } from "../outputPolicy.ts";
import { peerPromptStore } from "../db/peerPromptStore.ts";
import {
  beginRuntimeProviderTurn,
  type RuntimePromptDriver,
} from "../session/runtimePrompt.ts";
import { SessionBusyError } from "../session/runtime/errors.ts";
import { backgroundWorkSupervisor } from "../backgroundWork/supervisor.ts";
import { backgroundWorkIntentHint } from "../backgroundWork/intent.ts";
import {
  backgroundWorkDescription,
  backgroundWorkTitle,
} from "../backgroundWork/title.ts";
import {
  analyzeProviderError,
  localPolicyRunFailure,
  runFailureFacts,
} from "../providerErrors.ts";
import { resolveClaudeAccountModel } from "../harnesses/claudeModelResolution.ts";
import { ModelUnavailableOnAccountError } from "../settingsModelSlots.ts";
import {
  claudeBackgroundWorkBackend,
  registerClaudeBackgroundWorkBackend,
} from "./backgroundWorkBackend.ts";
import {
  assistantMessageId,
  assistantModel,
  assistantProviderError,
  assistantRefused,
  assistantText,
  assistantUsage,
  captureSessionId,
  claudeModelNotFound,
  type ClaudeResultMessage,
  type ClaudeUsage,
  type CompactBoundary,
  compactBoundaryMetadata,
  contextSizeFromUsage,
  isToolResultUserMessage,
  mapAssistantBlocks,
  mapResultMeta,
  mapResultEpochUsage,
  mapToolResults,
  resultProviderError,
} from "./messageMapper.ts";
import {
  claudeQueryOpenSpec,
  claudeSessionHookBinding,
  claudeSessionPin,
} from "./options.ts";
import { registerInProcessEngineFactory } from "../workers/inProcessWorker.ts";
import { registerSessionHooks } from "../workers/sessionHookHost.ts";
import {
  ClaudeCompactionWindow,
  readContextUsage,
} from "./compactionWindow.ts";
import { AdmissionQueue, type AdmissionPlace } from "./admissionQueue.ts";
import {
  copyClaudeSessionForAccount,
  lastSavedCostState,
} from "./profileSessionStore.ts";
import { prepareClaudeSkillRuntime } from "./skillInjection.ts";
import {
  claudeSdkModelOption,
  claudeSessionModelId,
  reasoningToThinking,
  knownClaudeSdkModelAlias,
} from "./modelSettings.ts";
import type {
  ClaudeQuery,
  ClaudeSdkMessage,
  ClaudeSdkSeam,
  ClaudeSdkUserMessage,
} from "./sdkSeam.ts";
import {
  mapStreamEvent,
  streamBlockIndex,
  streamMessageStartId,
  streamMessageStartUsage,
  streamToolBlockId,
} from "./streamMapper.ts";

const DEFAULT_TITLE = "New Claude SDK";
/** How long a Stop waits for the CLI to confirm it dropped queued steers. */
const STEER_CANCEL_TIMEOUT_MS = 2_000;
/** Drop answers plus the retained Stop's interrupt acknowledgement. */
const STOP_INTERRUPT_TIMEOUT_MS = 2 * STEER_CANCEL_TIMEOUT_MS;

/**
 * A model change that lost a race with an account move: nothing changed, and
 * the user picks the model again on the account the session now has.
 */
class AccountChangedDuringModelChangeError extends Error {
  override name = "AccountChangedDuringModelChangeError";
  constructor() {
    super(
      "The session moved to another account while its model was changing. Pick the model again.",
    );
  }
}
const COMPACTION_STATE_UNREAD =
  "Could not read this session's compaction state; nothing changed.";

interface ClaudeTaskOutputTemp {
  tmpDir: string;
  outputRoot: string;
}

/** Give Claude one private temp tree per process epoch. */
function createClaudeTaskOutputTemp(): ClaudeTaskOutputTemp {
  const tmpDir = mkdtempSync(join(tmpdir(), `pa-claude-${process.pid}-`));
  try {
    chmodSync(tmpDir, 0o700);
    const uid = process.getuid?.();
    const outputRoot =
      uid === undefined ? tmpDir : join(tmpDir, `claude-${uid}`);
    mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
    chmodSync(outputRoot, 0o700);
    const rootStat = lstatSync(outputRoot);
    if (
      !rootStat.isDirectory() ||
      (uid !== undefined && rootStat.uid !== uid) ||
      (rootStat.mode & 0o777) !== 0o700
    )
      throw new Error("Claude task output root failed its ownership check");
    return { tmpDir, outputRoot };
  } catch (error) {
    // Never let cleanup mask the ownership failure that brought us here.
    removeAgentTempTree(tmpDir);
    throw error;
  }
}

/* -------------------------------- helpers -------------------------------- */

function textFromContent(content: readonly AgentContentBlock[]): string {
  return content
    .filter(
      (block): block is Extract<AgentContentBlock, { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("")
    .trim();
}

function normalizedToolName(name: string | undefined): string {
  const value = (name ?? "").trim();
  const parts = value.split("__");
  return parts[0] === "mcp" && parts.length >= 3
    ? parts.slice(2).join("__")
    : value;
}

function cloneTimelineEntry(entry: ClientTimelineEntry): ClientTimelineEntry {
  if (entry.type === "command.result")
    return { ...entry, card: cloneHostCommandCard(entry.card) };
  if (entry.role === "user")
    return {
      ...entry,
      origin: { ...entry.origin },
      content: entry.content.map(cloneContentBlock),
    };
  if (entry.role === "assistant")
    return {
      ...entry,
      content: entry.content.map(cloneContentBlock),
      ...(entry.usage ? { usage: { ...entry.usage } } : {}),
    };
  return { ...entry, content: entry.content.map(cloneContentBlock) };
}

function cloneHostCommandCard(card: HostCommandCard): HostCommandCard {
  switch (card.kind) {
    case "commit":
      return { ...card, commit: { ...card.commit } };
    case "push":
      return { ...card, push: { ...card.push } };
    case "compaction":
      return { ...card, compaction: { ...card.compaction } };
    case "contextClear":
      return { ...card, contextClear: { ...card.contextClear } };
    case "worktreeProvision":
      return { ...card, provision: { ...card.provision } };
    default:
      // A legacy persisted card kind this build no longer recognizes (e.g. the
      // superseded stage-1 `pullRequest` terminal card). `card.kind` is trusted
      // by its TYPE to be exhaustive here, but a real disk record predates this
      // union shrinking, so fall back to returning it AS-IS rather than
      // silently producing `undefined` and crashing the projector downstream.
      return card;
  }
}

function cloneContentBlock(block: AgentContentBlock): AgentContentBlock {
  return { ...block };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: boolean;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const result: Deferred<T> = {
    promise: new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    }),
    resolve(value) {
      if (result.settled) return;
      result.settled = true;
      resolvePromise(value);
    },
    reject(error) {
      if (result.settled) return;
      result.settled = true;
      rejectPromise(error);
    },
    settled: false,
  };
  return result;
}

/** One closeable input iterable for one Claude process epoch. */
class CloseableInputQueue implements AsyncIterable<ClaudeSdkUserMessage> {
  private readonly values: ClaudeSdkUserMessage[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<ClaudeSdkUserMessage>) => void
  > = [];
  private closed = false;
  private iteratorClaimed = false;

  push(value: ClaudeSdkUserMessage): void {
    if (this.closed) throw new Error("the Claude input queue is closed");
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkUserMessage> {
    if (this.iteratorClaimed)
      throw new Error(
        "a Claude process epoch may consume its input queue only once",
      );
    this.iteratorClaimed = true;
    return {
      next: () => {
        const value = this.values.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/**
 * What became of a steer: taken (`steer`/`followUp`), never sent (`refused`),
 * dropped before the CLI read it (`withdrawn`), or dropped with no answer that
 * says whether it had been read (`uncertain`).
 */
type SteerOutcome = PromptDelivery | "refused" | "withdrawn" | "uncertain";

/** A skill turn's command on its way to the CLI, with its model-only context. */
interface SkillSubmission {
  /** The frozen skill name, never the native token. */
  name: string;
  turnContext?: string;
}

/** A message handed to the running CLI turn that the CLI has not yet taken. */
interface PendingSteer {
  text: string;
  hidden: boolean;
  attachments: PromptAttachment[];
  onAccepted: ((delivery: PromptDelivery) => void) | undefined;
  outcome: Deferred<SteerOutcome>;
}

interface PendingStopInterrupt {
  epochKey: string | undefined;
  completion: Promise<void>;
}

interface CompactOperation {
  summary?: string;
  boundary?: CompactBoundary;
  resultText?: string;
  completion: Deferred<void>;
}

/** A provider failure observed inside one turn, before it becomes the turn error. */
interface ProviderFailure {
  /** Short machine-ish reason (`rate_limit`, `error_during_execution`, `HTTP 429`). */
  reason: string;
  /** The wording the provider gave the user; may be empty. */
  text: string;
  statusCode?: number;
  /** The result's `api_error_type` (`not_found_error`), when it names one. */
  apiErrorType?: string;
  /**
   * The model refused (`stop_reason: "refusal"` or the CLI's
   * `model_refusal_no_fallback`), with the category the API named, if any.
   */
  refusal?: { category?: string };
}

/**
 * The message a failed turn shows. The provider's own wording stands alone when
 * it has one: it is the only text that says WHICH limit or fault was hit, and
 * `analyzeProviderError` classifies that prose — mixing the machine reason into
 * it would classify the label instead of the failure.
 */
function providerFailureMessage(failure: ProviderFailure): string {
  return failure.text.trim() || `Claude returned an error (${failure.reason}).`;
}

/**
 * The provider failure one SDK frame states: an error `result`, a synthetic
 * assistant `error`, a top-level assistant refusal, or the CLI's
 * `model_refusal_no_fallback`. Ordinary turns and both compaction paths note
 * failures only through this, so a frame classifies the same in either.
 */
function frameProviderFailure(
  message: import("./sdkSeam.ts").ClaudeSdkMessage,
): ProviderFailure | undefined {
  switch (message.type) {
    case "result":
      return resultProviderError(message);
    case "assistant": {
      const failure = assistantProviderError(message);
      const refused = assistantRefused(message);
      if (failure)
        return {
          reason: failure.kind,
          text: failure.text,
          ...(refused ? { refusal: {} } : {}),
        };
      return refused
        ? { reason: "refusal", text: assistantText(message), refusal: {} }
        : undefined;
    }
    case "system": {
      if (message.subtype !== "model_refusal_no_fallback") return undefined;
      const category = message.api_refusal_category?.trim();
      return {
        reason: "refusal",
        text: message.content ?? "",
        refusal: category ? { category } : {},
      };
    }
    default:
      return undefined;
  }
}

export interface ClaudeSdkSessionDeps {
  /** Required app-owned projection; the engine never assembles state itself. */
  buildSessionState: HarnessHost["buildSessionState"];
  /** Lazily resolves the SDK seam (real or fake). */
  seam: () => Promise<ClaudeSdkSeam>;
  createdAt?: number;
  /**
   * Last-activity timestamp of a RESTORED session. Without it a restart would
   * regress `updatedAt` to `createdAt` until the session's next mutation, which
   * back-dates the session list's ordering/unread check and every metadata row
   * written from this record (`session_index`, `session_usage_totals`).
   */
  updatedAt?: number;
  title?: string;
  providerSessionId?: string;
  entries?: ClientTimelineEntry[];
  /** Provenance when this session was branched off another one. */
  forkOrigin?: SessionForkOrigin;
  /**
   * A fork that carries its parent's title only until its own first prompt
   * names it. Without this a title would mark the session as already named, so
   * the child would keep the parent's title forever — or be stranded on the
   * default one if the parent never got a real title either.
   */
  forkAutoRenamePending?: boolean;
  modelId?: string;
  thinkingLevel?: string;
  /** Build/Plan for this session; unknown or absent restores `build`. */
  mode?: string;
  /** Persisted cumulative usage/cost to restore across a restart. */
  usage?: ClaudeSdkUsageRecord;
  /**
   * The agentType this session applies (system prompt + MCP toolset). Defaults
   * to `"workshop"` — today's only claude-sdk behavior. Routed through
   * `AGENT_TYPES` so the SDK harness can apply any agentType.
   */
  agentType?: AgentType;
  /** Session-specific instructions appended to the persona system prompt. */
  additionalSystemPrompt?: string;
  /** Where the session executes (its worktree path); defaults to the app CWD. */
  cwd?: string;
  /** Keep an explicit cwd in the record even when it equals the app default. */
  persistCwd?: boolean;
  /** Test seam for the provider task-output root; production derives one from TMPDIR. */
  backgroundOutputRoot?: string;
  credentialProfileId?: string;
  /** Test seam for generated frozen-skill runtime preparation. */
  prepareSkillRuntime?: (frozenSkillNames: readonly string[]) => Promise<void>;
  /** Test seam for bounding a closing SDK process before forced abort. */
  processCloseTimeoutMs?: number;
}

export class ClaudeSdkSession implements LiveSession {
  readonly live = true;
  /**
   * The persona this session runs as: the same value as {@link agentType}. The
   * {@link harness} is what marks it as claude-sdk.
   */
  readonly kind: AgentType;
  /** The in-process SDK harness. */
  readonly harness: Harness = "claude-sdk";
  readonly key: string;
  /** Viewers and the idle clock, which runs only once a store holds the session. */
  private readonly residency = new SessionResidency(() => this.isQuiescent);
  private readonly adapterEvents = new NativeAdapterEventSource();
  /**
   * Card payloads the server captured for this session's app-tool calls,
   * keyed by the CLI's tool-use id until its tool result joins each; cleared
   * when the turn ends (a Stop included) and on dispose.
   */
  private readonly cardPayloads = new PendingCardPayloads();

  /**
   * APPEND-ONLY: an entry is never edited or removed once pushed. The store
   * persists this as an append-only log and writes only the entries past what
   * it already holds (`claudeSdkRecords.ts`), so breaking this loses history.
   */
  private committed: ClientTimelineEntry[] = [];
  private nextSeq = 0;
  private liveTurn: DisplayMessage | undefined;
  private liveTurnId: string | undefined;
  private running = false;
  title: string;
  /** True only while the dedicated naming agent is running. */
  private titleGenerationPending = false;
  private readonly createdAt: number;
  private updatedAt: number;

  private providerSessionId: string | undefined;
  /** Set once, when this session was created as a fork of another. */
  private readonly forkOrigin: SessionForkOrigin | undefined;
  /** True until a forked session's own first prompt renames it. */
  private forkAutoRenamePending = false;
  /**
   * The uuid of the newest native transcript message of the turn now streaming.
   * It rides the turn's `messageCompleted` into the app log as that assistant
   * entry's `providerMessageId` — the anchor the SDK's `forkSession` accepts.
   *
   * Taking the turn's LAST native message matters: one of our assistant entries
   * aggregates several native messages (thinking, text, each tool_use), and only
   * the last one slices a fork AFTER the whole turn.
   */
  private pendingNativeMessageId: string | undefined;
  private modelId: string;
  private thinkingLevel: ThinkingLevel;
  /**
   * Build vs Plan. Unlike model and effort, which refuse a change while a turn
   * runs, the mode is only a tool policy read against the live value, so it
   * may change at any time.
   */
  private mode: SessionMode;
  /** The agentType applied to this session (default workshop). */
  readonly agentType: AgentType;
  private readonly additionalSystemPrompt: string | undefined;
  /** Memoized frozen prompt conditions — see {@link promptConditions}. */
  private frozenPromptConditions: PromptConditions | undefined;
  /** Where this session executes: its worktree path, else the app CWD. */
  readonly cwd: string;
  private readonly persistCwd: boolean;
  /**
   * Cumulative token/cost usage across the whole session, surviving a reload via
   * the persisted record. A `result` reports the RUNNING TOTAL for its `query()`
   * epoch, so `applyResultTotals` rebases each report onto `epochUsageBase`
   * rather than adding it.
   */
  private cumulative: CumulativeUsageTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  };
  /**
   * What `cumulative` held when the current `query()` epoch started, which
   * `beginUsageEpoch` snapshots before every query open. The
   * epoch's running totals are billed on top of it.
   */
  private epochUsageBase: CumulativeUsageTotals | undefined;
  /**
   * The running totals a resumed or forked CLI said it would continue from
   * (its transcript's saved `cost-state`), until the epoch's first real report
   * confirms or refutes it.
   */
  private epochCarriedTotals: CumulativeUsageTotals | undefined;
  /**
   * `cumulative` sampled when the current turn opened, so the completed turn's
   * durable entry usage is THIS run's delta (`result` accumulates into
   * `cumulative` before `finishTurn` runs).
   */
  private turnStartTotals: CumulativeUsageTotals | undefined;
  /**
   * Current context-window occupancy (tokens) = the input side of the most
   * recent request (input + cache_read + cache_creation). A SNAPSHOT, not a sum:
   * updated from `message_start` / each `assistant` message, NOT from `result`
   * (whose usage is the turn aggregate and would over-count the live context).
   */
  private contextTokens: number | undefined;
  /** The selected model's real context window, learned from `result.modelUsage` (e.g. 1M for Sonnet[1m]). */
  private contextWindowTokens: number | undefined;
  /**
   * First-in, first-out admission (`admissionQueue.ts`): model and effort
   * changes, prompts admitted behind them, provider-initiated turns and
   * account switches, in call order.
   */
  private readonly admission = new AdmissionQueue();
  /** Cancels prompts waiting in `admission`; Stop and disposal call them. */
  private readonly waitingPromptCancels = new Set<() => void>();
  /** Every Stop counts; a prompt that awaited admission rechecks it. */
  private stopRequests = 0;
  /** Account switches in progress: a model or effort change refuses meanwhile. */
  private accountSwitches = 0;
  /**
   * The retained epoch whose effort controls failed part-way: it may not run
   * the stored effort, so it restarts once quiet (`startTimeSettingsNeedRestart`).
   */
  private retainedEffortStale: string | undefined;
  /** Throttle for streaming `contextInfo` broadcasts (see broadcastContextInfo). */
  private lastContextBroadcastAt = 0;
  private autoNameTried = false;

  private profileId: string | undefined;

  get credentialProfileId(): string | undefined {
    return this.profileId;
  }
  private readonly seamFactory: () => Promise<ClaudeSdkSeam>;
  private readonly prepareSkillRuntime: (
    frozenSkillNames: readonly string[],
  ) => Promise<void>;
  private readonly processCloseTimeoutMs: number;
  private readonly backgroundOutputRoot: string | undefined;
  private epochTaskOutputTemp: ClaudeTaskOutputTemp | undefined;
  private abortController: AbortController | undefined;
  private activeQuery: ClaudeQuery | undefined;
  private queryLoop: Promise<void> | undefined;
  private inputQueue: CloseableInputQueue | undefined;
  /**
   * Steers written into the live input queue, by the uuid stamped on them, until
   * the CLI takes one (folded in at a tool step, or run after the reply) or it
   * is withdrawn. Only a prompted turn owns them; every exit settles them.
   */
  private readonly pendingSteers = new Map<string, PendingSteer>();
  /**
   * Follow-ups already recorded whose CLI turn has not reported them consumed.
   * The CLI may run several late messages as one turn or as one turn each, so
   * the run continues until every one of them is accounted for.
   */
  private readonly followUpsOwed = new Set<string>();
  /**
   * The uuid stamped on the open turn's prompt, until the CLI reports it
   * dequeued (`command_lifecycle` start or a result consuming it). A resumed
   * CLI may answer queued startup notices first — orphaned background tasks
   * of the previous process — with a model-less `result`; while the prompt is
   * still waiting, that result is not this turn's.
   */
  private turnPromptWaiting: string | undefined;
  /**
   * The epoch whose CLI advertised `msg_lifecycle_v1` on its `init`: it reports
   * every command it dequeues, so a result before the waiting prompt's start is
   * provably not that prompt's.
   */
  private lifecycleFramesEpochKey: string | undefined;
  /** Bounded Stop acknowledgements, including any earlier Stop on this epoch. */
  private stopInterrupt: PendingStopInterrupt | undefined;
  /** An unanswered Stop fences this epoch until it can retire without work. */
  private failedStopEpochKey: string | undefined;
  /**
   * The skill submission now between its first statement and the push of its
   * context + command pair: an identity owned by ONE `sendPromptToProcess`
   * call, released only by that owner. While set, nothing else may reach the
   * input queue — a steer or compaction written now would run before the
   * command — so both refuse.
   */
  private skillSubmission: object | undefined;
  /**
   * Uuids of `shouldQuery: false` skill-context messages. Transcript-only: their
   * lifecycle frames and 0-turn results never start, settle or join a turn.
   */
  private readonly skillContextUuids = new Set<string>();
  /** The frozen skill the open turn's command invokes; undefined on ordinary turns. */
  private skillTurn: string | undefined;
  /**
   * A non-synthetic native assistant message answered the open skill turn's
   * command — the `command` load's confirmation, persisted as the assistant
   * entry's `nativeResponse`.
   */
  private skillTurnNativeResponse = false;
  /**
   * Such a message arrived before the command's start was reported: a CLI
   * without lifecycle frames binds the command only at its result.
   */
  private skillTurnUnboundResponse = false;
  /** The CLI's stderr for a skill command that failed to expand. */
  private skillExpansionError: string | undefined;
  /** The ordinary epoch a Stop is killing once those answers are in. */
  private stoppingEpochKey: string | undefined;
  private queryEpochKey: string | undefined;
  /**
   * Query epoch that owns the currently open prompted/provider turn.
   *
   * A new prompt can open while the previous ordinary query is still closing:
   * `finishTurn()` publishes idle before that query's iterator reaches `finally`.
   * The old finalizer must not mistake the new turn's global `running` flag for
   * work it owns and finish the new turn empty.
   */
  private activeTurnEpochKey: string | undefined;
  private retainedEpochKey: string | undefined;
  private retainedEmptyGraceMs = 0;
  private readonly missingProviderTasks = new Set<string>();
  /** Item ids for which terminal output capture has already been attempted. */
  private readonly capturedTaskOutput = new Set<string>();
  private unregisterBackgroundHost: (() => void) | undefined;
  private processClosing = false;
  private processCloseReason: string | undefined;
  private readonly compactionWindow = new ClaudeCompactionWindow({
    currentEpochKey: () => this.runningEpochKey(),
    modelId: () => this.modelId,
    modelWindow: () => this.modelOption().contextWindow,
  });
  /**
   * The provider failure seen during the live turn (synthetic assistant message
   * and/or `result`), which `finishTurn` turns into the turn's error. Cleared
   * when a turn opens.
   */
  private pendingProviderError: ProviderFailure | undefined;
  /**
   * The concrete model id the session's current query runs: set when an
   * opened query becomes the session's (turn and compaction opens) and after
   * a retained process commits a model change. Only the next open overwrites
   * it, so a turn's `finishTurn` (the fatal-error path included) still names
   * the id that ran it; a `model_unavailable` failure records that id.
   */
  private queryModelId: string | undefined;
  private foreignProviderResultsToDiscard = 0;
  private providerResultBlocksCompact = false;
  private providerResultResetTimer: ReturnType<typeof setTimeout> | undefined;
  private quietCloseTimer: ReturnType<typeof setTimeout> | undefined;
  private turnCompletion: Deferred<void> | undefined;
  private providerTurnRelease: (() => void) | undefined;
  private providerTurnEpochKey: string | undefined;
  private providerTurnInterrupted = false;
  private compactOperation: CompactOperation | undefined;
  private compactOperationEpochKey: string | undefined;
  private compactOperationReservation: object | undefined;
  private abortingTurn = false;
  /**
   * In-process session tool server exposing this session's custom tools,
   * mounted on every query as `mcpServers.pa`. Built lazily on first prompt and
   * kept for the session's life (its handlers resolve tools/context fresh per
   * call), closed on dispose.
   */
  private toolServer: ClaudeSessionToolServer | undefined;
  /**
   * Disposes this session's hook binding on the server
   * (`workers/sessionHookHost.ts`): its interactive queries' permission and
   * hook decisions. Registered beside the tool server and kept as long, so a
   * late hook from an ended query is still answered in its own epoch.
   */
  private unregisterSessionHooks: (() => void) | undefined;
  /**
   * Releases what this session lends the Worker hosting its queries
   * (`claudeEngineHosted.ts`): its SDK seam and tool server.
   */
  private readonly unregisterHostedSession: () => void;
  /** Per-tool loaded/token state from the CLI's tool search (getContextUsage). */
  private toolLoadState = new Map<
    string,
    { loaded: boolean; tokens: number }
  >();
  private toolLoadEvents: SessionToolLoadEvent[] = [];

  // Sub-message identity (see class doc).
  private streamMessageId: string | undefined;
  private streamSubIndex = 0;
  /** block index → toolId, so input_json_delta (no id) maps to the right tool. */
  private readonly toolIdsByBlock = new Map<string, string>();
  /** tool_use ids already opened (toolStart broadcast) this turn. */
  private readonly startedTools = new Set<string>();
  private turnCounter = 0;
  /**
   * Set while a host-driven ("synthetic") turn is open. Such a turn's teardown is
   * owned by the `finishSynthetic*` path that started it, so {@link abort} must
   * cancel the in-flight work WITHOUT calling `finishTurn` (which would commit the
   * synthetic turn as an ordinary assistant turn and leave the finish path a no-op).
   */
  private syntheticTurn = false;
  /** clientRequestIds already handled, for prompt idempotency (in-memory). */
  private readonly handledRequestIds = new Set<string>();
  private readonly unsubscribeQuestions: () => void;
  private unsubscribeApprovals: () => void = () => {};
  private unsubscribeTaskChoices: () => void = () => {};

  /** Notify the store (→ hub) that the list entry changed (title, running). */
  onChange: () => void = () => {};
  /** Ask the store to persist this session's record. */
  onPersist: () => void = () => {};
  /**
   * The store now holds this session: `release` lets it go from memory when
   * idle, answering whether it did. Until then (a session no store holds) the
   * idle clock never runs.
   */
  holdBy(release: () => boolean): void {
    this.residency.hold(release);
  }
  /** Set once disposed: nothing may drive this instance again. */
  private disposed = false;
  /** App projection supplied by the store before the session becomes resident. */
  buildSessionState: HarnessHost["buildSessionState"];

  constructor(
    readonly id: string,
    deps: ClaudeSdkSessionDeps,
  ) {
    this.buildSessionState = deps.buildSessionState;
    registerClaudeBackgroundWorkBackend();
    this.agentType = deps.agentType ?? "workshop";
    this.additionalSystemPrompt =
      deps.additionalSystemPrompt?.trim() || undefined;
    this.cwd = deps.cwd ?? CWD;
    this.persistCwd = deps.persistCwd ?? false;
    this.profileId = deps.credentialProfileId;
    this.kind = this.agentType;
    this.key = id;
    this.seamFactory = deps.seam;
    this.unregisterHostedSession = registerClaudeHostedSession(id, {
      seam: deps.seam,
      toolServer: () => this.toolServer,
    });
    this.prepareSkillRuntime =
      deps.prepareSkillRuntime ?? prepareClaudeSkillRuntime;
    this.processCloseTimeoutMs = deps.processCloseTimeoutMs ?? 5_000;
    this.backgroundOutputRoot = deps.backgroundOutputRoot;
    this.createdAt = deps.createdAt ?? Date.now();
    this.updatedAt = deps.updatedAt ?? this.createdAt;
    this.title = deps.title ?? DEFAULT_TITLE;
    if (deps.title && !deps.forkAutoRenamePending) this.autoNameTried = true;
    this.forkAutoRenamePending = deps.forkAutoRenamePending === true;
    this.providerSessionId = deps.providerSessionId;
    this.forkOrigin = deps.forkOrigin;
    this.committed = deps.entries ? deps.entries.map(cloneTimelineEntry) : [];
    this.nextSeq = this.committed.reduce(
      (next, entry) => Math.max(next, entry.seq + 1),
      0,
    );
    this.modelId = claudeSessionModelId(deps.modelId);
    this.thinkingLevel = normalizeThinkingLevel(deps.thinkingLevel);
    this.mode = sessionModeOrDefault(deps.mode);
    if (deps.usage) {
      this.cumulative = {
        input: deps.usage.input,
        output: deps.usage.output,
        cacheRead: deps.usage.cacheRead,
        cacheWrite: deps.usage.cacheWrite,
        cost: deps.usage.cost,
      };
      this.contextTokens = deps.usage.contextTokens;
      this.contextWindowTokens = deps.usage.contextWindow;
    }
    this.unsubscribeQuestions = subscribeAgentQuestionChanges((sessionId) => {
      if (sessionId !== this.sessionId) return;
      this.broadcastState();
      this.onChange();
    });
    this.unsubscribeApprovals = subscribePendingApprovalChanges((sessionId) => {
      if (sessionId !== this.sessionId) return;
      this.broadcastState();
      this.onChange();
    });
    this.unsubscribeTaskChoices = subscribeChoosingTaskCardChanges(
      (sessionId) => {
        if (sessionId !== this.sessionId) return;
        this.broadcastState();
        this.onChange();
      },
    );
    this.repairQuestionToolCallIdsFromTimeline();
  }

  get sessionId(): string {
    return this.id;
  }

  /** No pi session file; the id is the handle. */
  get sessionFile(): string | undefined {
    return this.id;
  }

  get sessionTitle(): string | undefined {
    return this.title;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * A host-command turn and a provider-initiated background turn take no
   * input; every other turn does. The finer conditions (a live input queue, no
   * compaction or discarded result in flight) are the driver's to check at
   * send time, where `steer` refuses instead.
   */
  get canSteer(): boolean {
    return !this.syntheticTurn && this.providerTurnRelease === undefined;
  }

  /* --------------------------------- views --------------------------------- */

  get viewers(): ReadonlySet<Viewer> {
    return this.residency.viewers;
  }

  addViewer(v: Viewer): void {
    this.residency.addViewer(v);
  }

  removeViewer(v: Viewer): void {
    this.residency.removeViewer(v);
  }

  /* ------------------------------ residency ------------------------------- */

  /**
   * Start the idle clock if nobody views this session: the store calls it on
   * every acquisition, so a session opened by a peer message, a rename or a
   * superseded load idles out, and a caller that just acquired it gets a full
   * grace before it can be released under them.
   */
  armIdleIfUnviewed(): void {
    this.residency.arm();
  }

  /**
   * Nothing in flight that lives only in this object: no turn, no Claude
   * process (a retained one hosts background work), no compaction, Stop,
   * provider-initiated turn, queued steer or owed follow-up, no naming agent
   * whose title would land on a released instance, and no browser runtime the
   * agent keeps between turns, which disposing would close.
   */
  get isQuiescent(): boolean {
    return (
      !this.running &&
      !this.activeQuery &&
      !this.compactOperation &&
      !this.stopInterrupt &&
      !this.providerTurnRelease &&
      !this.titleGenerationPending &&
      this.pendingSteers.size === 0 &&
      this.followUpsOwed.size === 0 &&
      !hasToolGroupSession(this.id)
    );
  }

  /** Disposed — released for being idle, or removed — so never driven again. */
  get released(): boolean {
    return this.disposed;
  }

  /** Refuse to drive an instance its store has released; a new send acquires a live one. */
  private assertNotDisposed(): void {
    if (this.disposed)
      throw new Error(
        "This Claude session was released from memory; send it again.",
      );
  }

  broadcast(message: Parameters<Viewer["send"]>[0]): void {
    this.residency.broadcast(message);
  }

  subscribeAdapterEvents(listener: AdapterEventListener): () => void {
    return this.adapterEvents.subscribe(listener);
  }

  broadcastState(): void {
    if (this.viewers.size === 0) return;
    this.broadcast({
      type: "state",
      state: this.buildSessionState(this.id, this.nativeFacts()),
    });
  }

  /**
   * Push fresh context/usage to viewers so the UI's context meter updates as the
   * turn progresses and lands its final figures. Mirrors `PiLiveSession`'s
   * `broadcastContextInfo`; throttled to ~250ms during streaming, `force` on
   * turn end. Without this the meter would only refresh on session (re)load.
   */
  private broadcastContextInfo(force = false): void {
    if (this.viewers.size === 0) return;
    const now = Date.now();
    if (!force && now - this.lastContextBroadcastAt < 250) return;
    this.lastContextBroadcastAt = now;
    this.broadcast({
      type: "contextInfo",
      sessionId: this.id,
      info: this.contextInfo(),
    });
  }

  private liveMessages(): DisplayMessage[] {
    return this.liveTurn
      ? [
          {
            ...this.liveTurn,
            blocks: this.liveTurn.blocks.map((block) => ({ ...block })),
          },
        ]
      : [];
  }

  timelineEntries(): ClientTimelineEntry[] {
    return this.committed.map(cloneTimelineEntry);
  }

  /**
   * The committed timeline itself, not a copy, for a caller that only reads it
   * synchronously (the store serializing what it has not persisted yet).
   */
  committedTimeline(): readonly ClientTimelineEntry[] {
    return this.committed;
  }

  /**
   * Committed display messages, counted up to `length`. The timeline only grows
   * and the count is additive, so a new tail is counted on its own.
   */
  private committedDisplayCount = { length: 0, count: 0 };

  /**
   * `snapshot().length` without building the snapshot: the approval and card
   * merges insert, so the count is a sum — short only by the continuation row a
   * card adds when it splits a turn, which a list-row size hint can ignore. The
   * session list asks this for every Claude row on every rebuild, and
   * projecting a long transcript each time just to count it was most of that
   * rebuild.
   */
  private messageCount(): number {
    const counted = this.committedDisplayCount;
    if (counted.length !== this.committed.length)
      this.committedDisplayCount = {
        length: this.committed.length,
        count:
          counted.count +
          displayMessageCount(this.committed.slice(counted.length)),
      };
    return (
      this.committedDisplayCount.count +
      (this.liveTurn ? 1 : 0) +
      approvalsForSession(this.id).length +
      cardsForSession(this.id).length
    );
  }

  snapshot(): DisplayMessage[] {
    return withPullRequestCardBlocks(
      withApprovalBlocks(
        [...entriesToDisplayMessages(this.committed), ...this.liveMessages()],
        this.id,
      ),
      this.id,
    );
  }

  private modelOption(): ModelOption {
    return claudeSdkModelOption(this.modelId, this.contextWindowTokens);
  }

  /** Native configuration and CLI observations, without app-state projection. */
  nativeFacts(): SessionNativeFacts {
    const stored = sessionStore.getIncludingDeleted(this.id);
    return {
      harness: this.harness,
      agentType: this.agentType,
      kind: this.kind,
      sessionFile: this.sessionFile,
      forkOrigin: this.forkOrigin,
      model: this.modelOption(),
      thinkingLevel: this.thinkingLevel,
      mode: this.mode,
      live: {
        canSteer: this.canSteer,
        compactionWindow: {
          contextWindow: this.modelOption().contextWindow,
          live: this.compactionWindow.status(stored?.compactionWindow),
        },
        skillInvocationTranscript: () => this.committedToolCalls(),
        toolLoading: this.toolLoadingFacts(),
      },
    };
  }

  contextInfo(): ContextInfo {
    let user = 0;
    let assistant = 0;
    let toolCalls = 0;
    let toolResults = 0;
    for (const entry of this.committed) {
      if (entry.type === "command.result") continue;
      if (entry.role === "user") user++;
      else if (entry.role === "assistant") {
        assistant++;
        for (const block of entry.content)
          if (block.type === "toolCall") toolCalls++;
      } else {
        toolResults++;
      }
    }
    if (this.liveTurn) {
      assistant++;
      for (const block of this.liveTurn.blocks)
        if (block.kind === "tool") toolCalls++;
    }
    const { input, output, cacheRead, cacheWrite, cost } = this.cumulative;
    const window = this.modelOption().contextWindow;
    const ctx = this.contextTokens ?? null;
    const currentTurnValue = this.currentTurnEstimate();
    return {
      sessionId: this.id,
      updatedAt: this.updatedAt,
      messageCounts: {
        user,
        assistant,
        toolCalls,
        toolResults,
        total: user + assistant,
      },
      tokenUsage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        total: input + output + cacheRead + cacheWrite,
      },
      cost,
      context: {
        tokens: ctx,
        contextWindow: window,
        percent: ctx != null ? Math.min(100, (ctx / window) * 100) : null,
      },
      ...(currentTurnValue !== undefined
        ? { currentTurn: currentTurnValue }
        : {}),
    };
  }

  /**
   * Live token estimate for the in-flight turn (pi-style length/4 heuristic) so
   * the context meter shows a "Live ~N" reading while streaming. Actual usage
   * lands from the `result` message when the turn finishes.
   */
  private currentTurnEstimate(): ContextInfo["currentTurn"] {
    if (!this.liveTurn) return undefined;
    let text = "";
    let thinking = "";
    let toolCalls = 0;
    for (const b of this.liveTurn.blocks) {
      if (b.kind === "text") text += b.text;
      else if (b.kind === "thinking") thinking += b.text;
      else if (b.kind === "tool") toolCalls++;
    }
    return {
      output: estimateTokens(text),
      thinking: estimateTokens(thinking),
      toolCalls,
    };
  }

  private appendUserEntry(
    text: string,
    options: {
      hidden?: boolean;
      attachments?: PromptAttachment[];
      skillCommand?: string;
    } = {},
    id = `csu-${this.turnCounter}`,
  ): ClientTimelineEntry {
    const content: AgentContentBlock[] =
      text.length > 0 ? [{ type: "text", text }] : [{ type: "text", text: "" }];
    for (const a of options.attachments ?? []) {
      content.push({
        type: "image",
        mimeType: a.mimeType,
        name: a.name,
        ref: a.id,
        size: a.size,
        ...(a.role ? { role: a.role } : {}),
      });
    }
    return this.appendTimelineEntry({
      id,
      type: "message",
      role: "user",
      origin: { kind: "human" },
      ...(options.hidden ? { hidden: true } : {}),
      ...(options.skillCommand !== undefined
        ? { skillCommand: options.skillCommand }
        : {}),
      content,
    });
  }

  private appendAssistantTurn(
    turn: DisplayMessage,
    usage?: AgentUsage,
    nativeResponse = false,
  ): void {
    const content: AgentContentBlock[] = [];
    const toolResults: Array<{
      toolCallId: string;
      toolName: string;
      text: string;
      isError?: boolean;
    }> = [];
    for (const block of turn.blocks) {
      if (block.kind === "text")
        content.push({ type: "text", text: block.text });
      else if (block.kind === "thinking")
        content.push({ type: "thinking", text: block.text });
      else if (block.kind === "tool") {
        content.push({
          type: "toolCall",
          toolCallId: block.toolId,
          name: block.name,
          input: block.args,
        });
        if (block.done)
          toolResults.push({
            toolCallId: block.toolId,
            toolName: block.name,
            text: block.output,
            ...(block.isError ? { isError: true } : {}),
          });
      }
    }
    // A skill command's empty native answer still loaded the skill, and this
    // entry is the only durable record of that.
    if (content.length > 0 || nativeResponse) {
      this.appendTimelineEntry({
        id: turn.id,
        type: "message",
        role: "assistant",
        content,
        model: this.modelId,
        ...(usage ? { usage } : {}),
        ...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
        ...(nativeResponse ? { nativeResponse: true as const } : {}),
      });
    }
    for (const result of toolResults) {
      this.appendTimelineEntry({
        id: `${turn.id}-tool-${result.toolCallId}`,
        type: "message",
        role: "toolResult",
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        content: [{ type: "text", text: result.text }],
        ...(result.isError ? { isError: true } : {}),
      });
    }
  }

  private appendHostCommandEntry(name: string, card: HostCommandCard): void {
    this.appendTimelineEntry({
      id: `cmd-${card.id}`,
      type: "command.result",
      name,
      card,
    });
  }

  private appendTimelineEntry<
    T extends Omit<ClientTimelineEntry, "seq" | "createdAt">,
  >(draft: T): T & { seq: number; createdAt: string } {
    const entry = {
      ...draft,
      seq: this.nextSeq++,
      createdAt: new Date().toISOString(),
    } as T & { seq: number; createdAt: string };
    this.committed.push(entry as unknown as ClientTimelineEntry);
    // Accepted steers can append outside a turn-end persist; messageCount is
    // already public at this canonical append boundary.
    this.onChange();
    return entry;
  }

  /* ------------------------------- configure ------------------------------- */

  /*
   * Model and effort change between turns, before or after the first prompt
   * (`docs/session-runtime-switching.md`). Nothing changes under a running
   * turn: it refuses, so the turn's assistant entry, context window and native
   * controls stay those it started with.
   */

  /**
   * Select the model, applied at once like pi's switch: a retained process
   * switches through its native control (pin-aware, as a new query chooses),
   * and any later query epoch, resume included, opens on it. Only a curated
   * Claude model the bound account can run is accepted; the effort is clamped
   * to what the model supports.
   */
  async setModel(modelId: string): Promise<void> {
    if (!knownClaudeSdkModelAlias(modelId))
      throw new Error(`${modelId} is not a Claude model.`);
    // An alias, or an exact version the session then stays on.
    const target = claudeSessionModelId(modelId);
    // Back on a pinned agent's alias, the account must run the pinned
    // version; a model change is no stored pin, so no legacy allowance applies.
    const pin = claudeSessionPin(target, sessionAgent(this.id));
    await this.changeSelection("model", async () => {
      // The session's CURRENT account must run the new model before anything
      // changes (`resolveClaudeAccountModel`: its listing, the pin, and the
      // Claude SDK setting). An account switch waits behind this place, but
      // an answer is still used only for the account it was asked about.
      const account = this.credentialProfileId;
      const sdkModelId = await resolveClaudeAccountModel(
        account,
        target,
        pin !== undefined ? { pinnedModelId: pin } : {},
      );
      if (this.credentialProfileId !== account)
        throw new AccountChangedDuringModelChangeError();
      const thinkingLevel = clampThinkingLevelForModel(
        claudeSdkModelOption(target),
        this.thinkingLevel,
      );
      const retained = this.retainedQuery();
      if (retained) {
        if (!retained.setModel)
          throw new Error(
            "This session's Claude process cannot change its model while background work keeps it open.",
          );
        // The retained process runs the version its account resolved.
        await retained.setModel(sdkModelId);
        // A move during that call closed this process before committing; the
        // new account never judged the model, so nothing changes.
        if (this.credentialProfileId !== account)
          throw new AccountChangedDuringModelChangeError();
        this.queryModelId = sdkModelId;
      }
      // Model and clamped effort are stored TOGETHER, whatever the effort
      // control does next: a stored effort the model cannot run never exists.
      const effortChanged = thinkingLevel !== this.thinkingLevel;
      this.selectModel(target);
      this.thinkingLevel = thinkingLevel;
      try {
        if (retained && effortChanged)
          await this.applyRetainedEffort(retained, thinkingLevel, target);
      } catch (error) {
        this.retainedEffortStale = this.retainedEpochKey;
        throw new Error(
          `The model changed, but its Claude process did not take the ${thinkingLevel} effort (${error instanceof Error ? error.message : String(error)}); a new Claude process will start with it.`,
        );
      } finally {
        this.selectionChanged();
        // The compaction window a process starts with is clamped to its
        // model's window, so a retained process may now need a restart.
        this.startTimeSettingsChanged();
      }
    });
  }

  /** Select the effort for later turns, clamped to the model; a retained process takes it through controls. */
  async setThinkingLevel(thinkingLevel: ThinkingLevel): Promise<void> {
    await this.changeSelection("effort", async () => {
      const level = this.clampedEffort(thinkingLevel);
      const retained = this.retainedQuery();
      if (retained) {
        try {
          await this.applyRetainedEffort(retained, level, this.modelId);
        } catch (error) {
          // One of the two controls may have landed: the process no longer
          // runs the stored effort for sure, so it restarts once quiet.
          this.retainedEffortStale = this.retainedEpochKey;
          this.startTimeSettingsChanged();
          throw error;
        }
        this.retainedEffortStale = undefined;
      }
      this.thinkingLevel = level;
      this.selectionChanged();
    });
  }

  /**
   * Run a model or effort change in its ADMISSION PLACE (`admissionQueue.ts`):
   * after every earlier change, prompt admission, provider turn and account
   * switch, and between turns. It holds the place until it settles, native
   * controls included, so a later prompt opens on the result and a later
   * change applies after it: the latest request is what is stored.
   */
  private async changeSelection(
    what: "model" | "effort",
    change: () => Promise<void>,
  ): Promise<void> {
    const place = this.admission.enter();
    try {
      await place.ready;
      this.assertNotDisposed();
      if (this.accountSwitches > 0)
        throw new Error(
          `This session's account is changing; change its ${what} once it has.`,
        );
      this.assertBetweenTurns(what);
      await change();
    } finally {
      place.release();
    }
  }

  /**
   * Wait in the admission queue for a prompt's turn to open; false when Stop
   * or disposal cancelled the wait. The caller releases the place once the
   * turn is open (`running`) or refused.
   */
  private async promptAdmissionTurn(place: AdmissionPlace): Promise<boolean> {
    let cancel: () => void = () => undefined;
    const cancelled = new Promise<false>((resolve) => {
      cancel = () => resolve(false);
    });
    this.waitingPromptCancels.add(cancel);
    try {
      return await Promise.race([place.ready.then(() => true), cancelled]);
    } finally {
      this.waitingPromptCancels.delete(cancel);
    }
  }

  /** Stop or disposal: no prompt still waiting for admission may open its turn. */
  private cancelWaitingPrompts(): void {
    for (const cancel of [...this.waitingPromptCancels]) cancel();
  }

  private assertBetweenTurns(what: "model" | "effort"): void {
    if (this.liveTurn || this.running)
      throw new Error(
        `This session is running; change its ${what} once the turn ends.`,
      );
  }

  private clampedEffort(level: ThinkingLevel): ThinkingLevel {
    return clampThinkingLevelForModel(
      claudeSdkModelOption(this.modelId),
      level,
    );
  }

  /** A model change drops what the previous model reported: its window and its process's threshold. */
  private selectModel(modelId: string): void {
    if (modelId === this.modelId) return;
    this.modelId = modelId;
    this.contextWindowTokens = undefined;
    this.compactionWindow.modelChanged();
  }

  /** Publish a selection change; a started session persists record and row. */
  private selectionChanged(): void {
    this.broadcastState();
    if (this.committed.length > 0) {
      this.broadcastContextInfo(true);
      this.onPersist();
    }
  }

  /** The idle process background work keeps open, when one is. */
  private retainedQuery(): ClaudeQuery | undefined {
    return this.activeQuery &&
      this.retainedEpochKey !== undefined &&
      this.retainedEpochKey === this.queryEpochKey
      ? this.activeQuery
      : undefined;
  }

  private async applyRetainedEffort(
    query: ClaudeQuery,
    level: ThinkingLevel,
    modelId: string,
  ): Promise<void> {
    const controls = reasoningToThinking(level, modelId);
    const thinking = controls.thinking;
    if (query.setMaxThinkingTokens) {
      const tokens =
        thinking?.type === "disabled"
          ? 0
          : thinking?.type === "enabled"
            ? (thinking.budgetTokens ?? null)
            : null;
      await query.setMaxThinkingTokens(tokens);
    }
    if (query.applyFlagSettings)
      await query.applyFlagSettings({ effortLevel: controls.effort ?? null });
  }

  /* ---------------------------- compaction window --------------------------- */

  compactionWindowStatus(): CompactionWindowHarnessStatus {
    return {
      live: this.compactionWindow.status(
        sessionStore.get(this.id)?.compactionWindow,
      ),
      contextWindow: this.modelOption().contextWindow,
    };
  }

  /** A running process keeps the window it started with (see the module). */
  async applyCompactionWindow(
    tokens: number | null,
  ): Promise<CompactionWindowApplyResult> {
    this.startTimeSettingsChanged();
    return this.compactionWindow.apply(tokens);
  }

  /** Reconsider an idle retained process after any stored start-time change. */
  private startTimeSettingsChanged(): void {
    if (this.retainedEpochKey)
      this.scheduleQuietCloseIfEmpty(this.retainedEpochKey);
  }

  /** Add other process-start settings here, using their current epoch state. */
  private startTimeSettingsNeedRestart(): boolean {
    return (
      (this.retainedEffortStale !== undefined &&
        this.retainedEffortStale === this.retainedEpochKey) ||
      this.compactionWindow.apply(
        sessionStore.get(this.id)?.compactionWindow ?? null,
      ).pendingReason === "process-restart"
    );
  }

  /**
   * The agent path checks against the RUNNING process only: its switch and
   * window must be known in this epoch, from a report it already sent or one
   * bounded read. A failed or silent read, or a process that changed while
   * reading, refuses; nothing falls back to an earlier process's report.
   */
  async lowerCompactionWindow(
    tokens: number,
    persist: (tokens: number) => void,
  ): Promise<CompactionWindowLowerResult> {
    const epochKey = this.runningEpochKey();
    const query = this.activeQuery;
    const check =
      epochKey !== undefined
        ? this.compactionWindow.agentCheck(epochKey)
        : undefined;
    if (epochKey === undefined || !query || !check?.current)
      return {
        ok: false,
        message:
          "Lowering needs this session's running Claude process; call it during a turn. Nothing changed.",
      };
    const usage = check.needsRead ? await readContextUsage(query) : undefined;
    if (check.needsRead && !usage)
      return { ok: false, message: COMPACTION_STATE_UNREAD };
    if (this.runningEpochKey() !== epochKey || this.activeQuery !== query)
      return {
        ok: false,
        message:
          "This session's Claude process changed while checking; nothing changed.",
      };
    if (usage) {
      if (!this.compactionWindow.readAnswers(epochKey, usage))
        return { ok: false, message: COMPACTION_STATE_UNREAD };
      this.compactionWindow.usageReported(epochKey, usage);
    }
    const result = this.compactionWindow.lower(
      tokens,
      sessionStore.get(this.id)?.compactionWindow,
      persist,
    );
    if (result.ok) this.startTimeSettingsChanged();
    return result;
  }

  /** The current query epoch, running a turn or retained; never `/compact`. */
  private runningEpochKey(): string | undefined {
    return this.activeQuery && this.inputQueue && !this.processClosing
      ? this.queryEpochKey
      : undefined;
  }

  /** The stored window a query starts with, as builder input. */
  private compactionWindowStart(): { compactionWindow?: number } {
    const start = this.compactionWindow.startWindow(
      sessionStore.get(this.id)?.compactionWindow,
    );
    return start !== undefined ? { compactionWindow: start } : {};
  }

  modelSelection(): {
    model?: { provider: string; id: string };
    thinkingLevel?: ThinkingLevel;
  } {
    return {
      model: { provider: CLAUDE_SDK_PROVIDER, id: this.modelId },
      thinkingLevel: this.thinkingLevel,
    };
  }

  get sessionMode(): SessionMode {
    return this.mode;
  }

  /**
   * Switch Build/Plan. Accepted at ANY point and in both directions — even on
   * a process retained for background work — because the query reads the mode
   * live per tool call instead of fixing it into its tool list. Persisted
   * immediately so the switch survives a restart even if no turn follows it.
   */
  setMode(mode: SessionMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    // The mounted server resolves policy lazily; notify a connected SDK client
    // so its cached tools/list projection drops/restores side-effecting tools.
    this.toolServer?.notifyToolsChanged();
    this.broadcastState();
    this.onPersist();
    this.onChange();
  }

  /**
   * End the old epoch before migrating any native history or changing
   * credentials. A session with no native id yet (new, or after /clear) has no
   * history to carry; only a caller that has not started its turn may move it
   * (`allowWithoutHistory`). `requireEnterprise` commits the session's
   * enterprise requirement with the new binding.
   */
  async switchAccount(
    profileId: string,
    admit: () => void,
    options: AccountSwitchOptions = {},
  ): Promise<void> {
    const { allowWithoutHistory = false, requireEnterprise } = options;
    this.assertNotDisposed();
    // Behind every earlier model or effort change, which its own account
    // gated. From then until the switch ends, model and effort changes,
    // prompts, host-command and provider turns refuse at the session (its
    // callers also hold the runtime's admission). The place is not held
    // across the switch: a provider turn waiting for it would stall the query
    // loop the switch waits to close.
    const place = this.admission.enter();
    try {
      await place.ready;
      this.assertNotDisposed();
      this.accountSwitches += 1;
    } finally {
      place.release();
    }
    try {
      const previous = this.profileId;
      if (!previous || this.running)
        throw new Error("Cannot switch an unbound or running Claude session.");
      const providerSessionId = this.providerSessionId;
      if (!providerSessionId && !allowWithoutHistory)
        throw new Error(
          "Cannot preserve Claude history without a native session id.",
        );
      const check = () => {
        this.assertNotDisposed();
        admit();
        if (this.running || this.profileId !== previous)
          throw new Error(
            "The Claude session changed during its account switch.",
          );
        assertSessionAccountSwitch(
          this.id,
          previous,
          profileId,
          "claude",
          requireEnterprise ? { requireEnterprise } : {},
        );
      };
      check();
      await this.endProcessFor(check, {
        reason: "switching the session's account",
        blocked:
          "Background work still holds this session's Claude host. Stop it before switching accounts.",
        stuck: "The old Claude process did not exit before the account switch.",
      });
      const transfer = providerSessionId
        ? await copyClaudeSessionForAccount(
            previous,
            profileId,
            providerSessionId,
          )
        : undefined;
      let committed = false;
      try {
        check();
        sessionStore.switchCredentialProfile(
          this.id,
          previous,
          profileId,
          requireEnterprise ? { requireEnterprise } : {},
        );
        committed = true;
        this.profileId = profileId;
        this.onPersist();
        this.broadcastState();
        this.onChange();
      } finally {
        // The row is the commit point. Cleanup cannot roll back an admitted move,
        // but neither success nor an abandoned copy should leave an extra history.
        await (
          transfer && (committed ? transfer.commit() : transfer.rollback())
        )?.catch(() => {
          console.warn(
            `[claude] Account-switch ${committed ? "source cleanup" : "destination rollback"} failed; session deletion will retry.`,
          );
        });
      }
    } finally {
      this.accountSwitches -= 1;
    }
  }

  /**
   * End this session's Claude process so the session can move to another
   * engine (a harness switch, `docs/session-runtime-switching.md`). Background
   * work on a retained process refuses with {@link AccountSwitchBlockedError}:
   * the switching turn is held until the user stops it. `admit` is that turn's
   * admission, rechecked at every step. The caller releases the session.
   * Like an account switch, it waits behind earlier admissions and then
   * refuses model and effort changes, prompts and provider turns until it
   * ends: the account moves with the engine.
   */
  async closeForEngineSwitch(admit: () => void): Promise<void> {
    this.assertNotDisposed();
    const place = this.admission.enter();
    try {
      await place.ready;
      this.assertNotDisposed();
      this.accountSwitches += 1;
    } finally {
      place.release();
    }
    try {
      const check = () => {
        this.assertNotDisposed();
        admit();
        if (this.running)
          throw new Error(
            "The Claude session started a turn while it switched.",
          );
      };
      check();
      await this.endProcessFor(check, {
        reason: "switching the session to another engine",
        blocked:
          "Background work still holds this session's Claude host. Stop it before switching engines.",
        stuck: "The Claude process did not exit before the engine switch.",
      });
    } finally {
      this.accountSwitches -= 1;
    }
  }

  /**
   * End the current query epoch for a move off it: close a retained host only
   * when its background work lets go, then the process, waiting (bounded) for
   * its loop to settle. `check` runs after every await.
   */
  private async endProcessFor(
    check: () => void,
    text: { reason: string; blocked: string; stuck: string },
  ): Promise<void> {
    const closing = this.queryLoop;
    const retained = this.retainedEpochKey;
    if (retained) {
      const closed = await backgroundWorkSupervisor.closeIdleHost(
        this.id,
        retained,
        text.reason,
      );
      if (!closed) throw new AccountSwitchBlockedError(text.blocked);
      check();
    }
    await this.closeProcess(text.reason);
    if (
      closing &&
      !(await settlesWithin(closing, this.processCloseTimeoutMs))
    ) {
      this.abortController?.abort();
      if (!(await settlesWithin(closing, this.processCloseTimeoutMs)))
        throw new Error(text.stuck);
    }
    check();
  }

  /* --------------------------------- prompt -------------------------------- */

  createRuntimeAdapter(): PromptableAdapter {
    const driver: ClaudeSdkAdapterDriver = {
      modelId: () => this.modelId,
      runFacts: () => ({
        ...(this.profileId ? { credentialProfileId: this.profileId } : {}),
        thinkingLevel: this.thinkingLevel,
      }),
      subscribeAdapterEvents: (listener) =>
        this.subscribeAdapterEvents(listener),
      prompt: (text, options) => this.#promptRaw(text, options),
      steer: (text, options) => this.steer(text, options),
      // Plugin namespacing keeps a repository skill of the same name out of
      // reach; whether the CLI registered the command is checked at submission.
      skillCommand: (name) =>
        `/${skillRuntimePluginName(skillSetHash(this.frozenSkillNames()))}:${name}`,
      abort: () => this.abort(),
      setModel: (modelId) => this.setModel(modelId),
      setThinkingLevel: (level) => this.setThinkingLevel(level),
    };
    return createClaudeSdkAdapter(this.id, driver, {
      ...(this.providerSessionId
        ? { providerSessionId: this.providerSessionId }
        : {}),
    });
  }

  async #promptRaw(
    text: string,
    options: {
      continuation?: boolean;
      clientRequestId?: string;
      hidden?: boolean;
      attachments?: PromptAttachment[];
      skillCommand?: string;
      turnContext?: string;
      titleText?: string;
    } = {},
  ): Promise<void | "stopped"> {
    this.assertNotDisposed();
    // Idempotent on clientRequestId: a duplicate submit is a no-op (so it can't
    // open a second turn or echo a second user bubble).
    if (options.clientRequestId) {
      if (this.handledRequestIds.has(options.clientRequestId)) return;
      this.handledRequestIds.add(options.clientRequestId);
    }
    const trimmed = text;
    // Attachments (persisted + threaded to the model): images ride along as image
    // content blocks; every other file is saved to the session attachment store
    // and referenced/inlined through the prompt suffix. The runtime records the
    // display chips on the durable user entry from the structured attachment list.
    const attachments = options.attachments ?? [];
    const modelPromptText =
      trimmed.trim().length > 0
        ? trimmed
        : attachments.length
          ? "Please analyze the attached file(s)."
          : trimmed;
    // Behind a queued model or effort change (or anything else queued), the
    // prompt takes its admission place and holds it until its turn is open,
    // so every earlier change settles first and no later one runs under it.
    // Stop or disposal cancels the wait: the prompt never reaches the process.
    const place = this.admission.busy ? this.admission.enter() : undefined;
    const stopsBefore = this.stopRequests;
    let built: ReturnType<typeof buildModelPromptWithAttachments>;
    try {
      if (
        place &&
        (!(await this.promptAdmissionTurn(place)) ||
          this.stopRequests !== stopsBefore)
      ) {
        this.assertNotDisposed();
        if (options.clientRequestId)
          this.handledRequestIds.delete(options.clientRequestId);
        return "stopped";
      }
      this.assertNotDisposed();
      if (this.running)
        throw new Error("A Claude SDK turn is already running.");
      // Callers hold the runtime's admission across a switch; this keeps the
      // session itself from opening a turn on the account being replaced.
      if (this.accountSwitches > 0)
        throw new SessionBusyError(
          this.id,
          "This session's account is changing; send it again once it has.",
        );
      built = buildModelPromptWithAttachments(
        this.id,
        modelPromptText,
        attachments,
      );
      this.running = true;
    } finally {
      place?.release();
    }
    const { promptWithFiles, images } = built;
    this.providerTurnInterrupted = false;
    this.turnCounter += 1;

    // Claim the stable unnamed state before the acceptance broadcast. The list
    // must never expose a provider default or prompt-derived guess while the
    // dedicated naming agent is still working.
    // A skill command names the session from what the user typed, never from
    // the native command token the model is sent.
    const titleText = options.titleText ?? modelPromptText;
    const namingSettings =
      options.hidden || options.continuation
        ? undefined
        : this.beginAutoName(titleText, attachments);

    // User message. Hidden resume prompts (for example answers submitted from
    // the question panel) are sent to Claude but represented by their UI card,
    // so they must not add a visible user bubble to the transcript.
    // A skill turn records the typed `/<skill> <args>`, marked with the skill;
    // the native token and its context stay model-only.
    const userEntry = options.continuation
      ? undefined
      : this.appendUserEntry(
          options.skillCommand !== undefined ? titleText : trimmed,
          {
            ...(options.hidden !== undefined ? { hidden: options.hidden } : {}),
            attachments,
            ...(options.skillCommand !== undefined
              ? { skillCommand: options.skillCommand }
              : {}),
          },
        );
    // Persist + announce at ACCEPTANCE, not only after naming or turn end. A
    // first turn can run for minutes, and zero-message sessions are deliberately
    // absent from the list; without this edge a newly prompted Claude session
    // stays invisible until the model finishes (or a best-effort title lands).
    this.updatedAt = Date.now();
    this.onPersist();
    this.onChange();
    if (!options.hidden && userEntry) {
      const userMessage = entriesToDisplayMessages([userEntry])[0];
      if (userMessage)
        this.broadcast({
          type: "userMessage",
          sessionId: this.id,
          message: userMessage,
          ...(options.clientRequestId !== undefined
            ? { clientRequestId: options.clientRequestId }
            : {}),
        });
      if (namingSettings)
        void this.autoName(titleText, attachments, namingSettings);
    }

    // Live assistant turn (opened before broadcasting running state, so the
    // envelope order is userMessage → assistantStart → state for visible prompts).
    this.liveTurnId = `csa-${this.turnCounter}`;
    this.turnStartTotals = { ...this.cumulative };
    this.liveTurn = {
      id: this.liveTurnId,
      role: "assistant",
      blocks: [],
      streaming: true,
    };
    this.broadcast({
      type: "assistantStart",
      sessionId: this.id,
      id: this.liveTurnId,
    });
    this.adapterEvents.messageStarted(this.liveTurnId);
    this.broadcastState();

    // Reset per-turn sub-message identity.
    this.streamMessageId = undefined;
    this.streamSubIndex = 0;
    this.toolIdsByBlock.clear();
    this.startedTools.clear();
    this.resetTurnFailureState();
    this.resetSkillTurnState(options.skillCommand);

    this.abortingTurn = false;
    const completion = deferred<void>();
    this.turnCompletion = completion;
    // A Stop ends this turn at once and a new prompt may open the next while
    // setup below still awaits: from then on this one touches no turn state.
    const ownsTurn = () => this.turnCompletion === completion;
    try {
      const frozenSkillNames = this.frozenSkillNames();
      if (frozenSkillNames.length > 0)
        await this.prepareSkillRuntime(frozenSkillNames);
      if (!ownsTurn()) return;
      const uuid = randomUUID();
      this.turnPromptWaiting = uuid;
      await this.sendPromptToProcess(
        { ...sdkUserMessage(promptWithFiles, images), uuid },
        frozenSkillNames,
        ownsTurn,
        options.skillCommand !== undefined
          ? {
              name: options.skillCommand,
              ...(options.turnContext
                ? { turnContext: options.turnContext }
                : {}),
            }
          : undefined,
      );
      await completion.promise;
    } catch (error) {
      if (this.running && ownsTurn())
        this.finishTurn({
          stopReason: this.abortingTurn ? "aborted" : "error",
          ...(this.abortingTurn
            ? {}
            : {
                errorMessage:
                  error instanceof Error ? error.message : String(error),
                // The account is not entitled to the model: PA refused before
                // any provider call, so the turn's failure is no evidence.
                ...(error instanceof ModelUnavailableOnAccountError
                  ? { localPolicy: true as const }
                  : {}),
              }),
        });
    }
  }

  /**
   * The concrete id the session's model runs on its current account, with the
   * agent's pin and the stored pin (`harnesses/claudeModelResolution.ts`).
   * Throws {@link ModelUnavailableOnAccountError} when the account does not
   * offer it: a backstop, as turn admission and `/compact` check first.
   */
  private resolveSessionModel(): Promise<string> {
    const pin = claudeSessionPin(this.modelId, sessionAgent(this.id));
    return resolveClaudeAccountModel(
      this.credentialProfileId,
      this.modelId,
      pin !== undefined
        ? { pinnedModelId: pin, persistedPinnedModelId: pin }
        : {},
    );
  }

  /**
   * Write a message into the RUNNING turn's input queue, stamped with a uuid the
   * CLI reports back. The CLI folds a queued message in at the next tool step;
   * one that arrives after the final reply runs as the next turn instead, which
   * this session carries as a continuation of the same run
   * ({@link continueWithFollowUps}). Nothing is recorded until the CLI decides.
   */
  private steer(
    text: string,
    options: {
      clientRequestId?: string;
      hidden?: boolean;
      attachments?: PromptAttachment[];
      onAccepted?: (delivery: PromptDelivery) => void;
    } = {},
  ): Promise<SteerOutcome> {
    const epochKey = this.queryEpochKey;
    if (
      !this.running ||
      this.syntheticTurn ||
      this.abortingTurn ||
      !this.turnCompletion ||
      !this.liveTurn ||
      !this.activeQuery ||
      !this.inputQueue ||
      this.processClosing ||
      this.stopInterrupt ||
      this.failedStopEpochKey === epochKey ||
      this.compactOperation ||
      // A skill submission's command must be the next input the CLI reads.
      this.skillSubmission ||
      this.foreignProviderResultsToDiscard > 0 ||
      !epochKey ||
      this.activeTurnEpochKey !== epochKey
    )
      return Promise.resolve("refused");
    if (options.clientRequestId) {
      if (this.handledRequestIds.has(options.clientRequestId))
        return Promise.resolve("refused");
      this.handledRequestIds.add(options.clientRequestId);
    }
    const attachments = options.attachments ?? [];
    const modelPromptText =
      text.trim().length > 0
        ? text
        : attachments.length
          ? "Please analyze the attached file(s)."
          : text;
    const { promptWithFiles, images } = buildModelPromptWithAttachments(
      this.id,
      modelPromptText,
      attachments,
    );
    const uuid = randomUUID();
    const outcome = deferred<SteerOutcome>();
    this.pendingSteers.set(uuid, {
      text,
      hidden: options.hidden === true,
      attachments,
      onAccepted: options.onAccepted,
      outcome,
    });
    try {
      this.inputQueue.push({
        ...sdkUserMessage(promptWithFiles, images),
        uuid,
      } as ClaudeSdkUserMessage);
    } catch {
      this.pendingSteers.delete(uuid);
      return Promise.resolve("refused");
    }
    this.cancelQuietClose();
    return outcome.promise;
  }

  /**
   * Keep every Stop on an epoch protected until acknowledged or its bounded
   * failure. A later Stop's answer cannot clear an earlier unanswered one.
   */
  private trackStopInterrupt(
    interrupted: Promise<void>,
    epochKey: string | undefined,
  ): void {
    const previous =
      this.stopInterrupt?.epochKey === epochKey
        ? this.stopInterrupt
        : undefined;
    const stop: PendingStopInterrupt = {
      epochKey,
      completion: Promise.all([
        previous?.completion,
        settlesWithin(interrupted, STOP_INTERRUPT_TIMEOUT_MS).then(
          (settled) => {
            if (
              !settled &&
              epochKey !== undefined &&
              this.queryEpochKey === epochKey &&
              !this.processClosing
            )
              this.failedStopEpochKey = epochKey;
          },
        ),
      ]).then(() => {
        if (this.stopInterrupt !== stop) return;
        this.stopInterrupt = undefined;
        this.startTimeSettingsChanged();
      }),
    };
    this.stopInterrupt = stop;
  }

  /**
   * No new input may race an active Stop or reuse a quarantined epoch. After
   * an unanswered Stop, background lifecycle evidence still drains, but only
   * a fresh query after the empty host retires may accept another turn.
   */
  private async stopInterruptSent(): Promise<void> {
    const epochKey = this.queryEpochKey;
    while (this.stopInterrupt && this.stopInterrupt.epochKey === epochKey)
      await this.stopInterrupt.completion;
    if (
      epochKey !== undefined &&
      this.failedStopEpochKey === epochKey &&
      !this.processClosing
    )
      throw new Error(
        "Claude did not acknowledge Stop. This process cannot accept more input; retry after background work finishes and the idle host retires.",
      );
  }

  /**
   * Record a steer the CLI took and answer its sender — synchronously first, so
   * the runtime's entry lands here, before whatever this session commits next.
   */
  private acceptSteer(uuid: string, delivery: PromptDelivery): void {
    const steer = this.pendingSteers.get(uuid);
    if (!steer) return;
    this.pendingSteers.delete(uuid);
    try {
      steer.onAccepted?.(delivery);
    } catch (err) {
      console.warn("[claude] recording an accepted steer failed:", err);
    }
    this.appendUserEntry(
      steer.text,
      {
        ...(steer.hidden ? { hidden: true } : {}),
        attachments: steer.attachments,
      },
      `csu-${this.turnCounter}-${uuid}`,
    );
    steer.outcome.resolve(delivery);
  }

  /**
   * Answer every steer still waiting with "nothing was sent", asking the CLI
   * to drop each one first. A drop that loses the race only means the CLI
   * starts that message as a turn nobody admitted, and the provider-turn gate
   * interrupts that.
   */
  private withdrawPendingSteers(): Promise<void> {
    const query = this.activeQuery;
    const steers = [...this.pendingSteers.values()];
    const uuids = [...this.pendingSteers.keys()];
    this.pendingSteers.clear();
    this.followUpsOwed.clear();
    if (steers.length === 0) return Promise.resolve();
    // Each sender hears only what the CLI ANSWERED: a confirmed drop is safe to
    // hand back as unread, while a refused, failed or unanswered one may have
    // been folded into the turn already, and handing it back as unread would
    // let it be sent twice. Settled within a bound, so a CLI that never answers
    // cannot keep a Stop from finishing.
    return Promise.all(
      steers.map((steer, index) =>
        dropQueuedMessage(query, uuids[index]!).then((dropped) =>
          steer.outcome.resolve(dropped ? "withdrawn" : "uncertain"),
        ),
      ),
    ).then(() => undefined);
  }

  /**
   * The turn's `result` names every queued message it consumed: a pending steer
   * among them joined it, an owed follow-up among them has had its turn. A
   * result that names none (an older CLI) cannot say, so no follow-up is kept
   * waiting on it.
   */
  private settleConsumedSteers(message: ClaudeSdkMessage): void {
    if (message.type !== "result") return;
    const consumed = (message as { user_message_uuids?: unknown })
      .user_message_uuids;
    if (!Array.isArray(consumed)) {
      this.followUpsOwed.clear();
      return;
    }
    for (const uuid of consumed) {
      if (typeof uuid !== "string") continue;
      this.followUpsOwed.delete(uuid);
      this.acceptSteer(uuid, "steer");
    }
  }

  /**
   * The turn replied before reading the steers still queued, so the CLI is
   * already starting them as its next turn (or a follow-up recorded earlier has
   * not had its own turn yet). Commit this reply, record the new ones after it —
   * where the model first reads them — and open the next assistant message
   * inside the SAME run: the prompt that started it is still awaiting, and a run
   * boundary here would publish an idle that is not true.
   */
  private continueWithFollowUps(): void {
    const id = this.liveTurnId;
    const turn = this.liveTurn;
    if (!id || !turn) return;
    turn.streaming = false;
    const usage = perTurnUsage(this.turnStartTotals, this.cumulative, {
      ...(this.contextTokens !== undefined
        ? { tokens: this.contextTokens }
        : {}),
      window: this.modelOption().contextWindow,
    });
    this.broadcast({ type: "assistantEnd", sessionId: this.id, id });
    this.adapterEvents.messageAttemptCompleted(id, {
      model: this.modelId,
      ...(usage ? { usage } : {}),
      ...(this.pendingNativeMessageId
        ? { providerMessageId: this.pendingNativeMessageId }
        : {}),
    });
    this.pendingNativeMessageId = undefined;
    // The skill command's answer is the entry committed here; what follows is
    // the follow-ups' turn, which invokes nothing.
    const nativeResponse = this.skillTurnNativeResponse;
    this.resetSkillTurnState();
    this.appendAssistantTurn(turn, usage, nativeResponse);
    for (const uuid of [...this.pendingSteers.keys()]) {
      this.acceptSteer(uuid, "followUp");
      this.followUpsOwed.add(uuid);
    }

    this.turnCounter += 1;
    this.liveTurnId = `csa-${this.turnCounter}`;
    this.turnStartTotals = { ...this.cumulative };
    this.liveTurn = {
      id: this.liveTurnId,
      role: "assistant",
      blocks: [],
      streaming: true,
    };
    this.streamMessageId = undefined;
    this.streamSubIndex = 0;
    this.toolIdsByBlock.clear();
    this.startedTools.clear();
    this.resetTurnFailureState();
    this.broadcast({
      type: "assistantStart",
      sessionId: this.id,
      id: this.liveTurnId,
    });
    this.adapterEvents.messageStarted(this.liveTurnId);
    this.updatedAt = Date.now();
    this.broadcastState();
    this.onPersist();
    this.onChange();
  }

  /**
   * Hand the turn's prompt to the CLI. `ownsTurn` answers whether the turn
   * that sent it is still the open one: a Stop ends the turn at once, and a
   * new prompt may open the next, while this is still awaiting setup. Checked
   * after every await, it keeps a stopped prompt from starting a query and a
   * stale send from taking over the next turn's query and epoch.
   */
  private async sendPromptToProcess(
    message: ClaudeSdkUserMessage,
    frozenSkillNames: readonly string[],
    ownsTurn: () => boolean,
    skill?: SkillSubmission,
  ): Promise<void> {
    // Taken before the first await and released only by this call: a stopped
    // submission's late exit must not unguard the one that replaced it, nor
    // an outer call the inner one it hands the prompt to.
    const token = skill ? {} : undefined;
    if (token) this.skillSubmission = token;
    const release = (): void => {
      if (token && this.skillSubmission === token)
        this.skillSubmission = undefined;
    };
    try {
      return await this.sendPromptOnce(
        message,
        frozenSkillNames,
        ownsTurn,
        skill,
        release,
      );
    } finally {
      release();
    }
  }

  private async sendPromptOnce(
    message: ClaudeSdkUserMessage,
    frozenSkillNames: readonly string[],
    ownsTurn: () => boolean,
    skill: SkillSubmission | undefined,
    release: () => void,
  ): Promise<void> {
    if (!ownsTurn()) return;
    this.cancelQuietClose();
    await this.stopInterruptSent();
    if (!ownsTurn()) return;
    if (this.activeQuery && this.processClosing && this.queryLoop) {
      const closingLoop = this.queryLoop;
      if (!(await settlesWithin(closingLoop, this.processCloseTimeoutMs))) {
        if (!ownsTurn()) return;
        this.abortController?.abort();
        if (!(await settlesWithin(closingLoop, this.processCloseTimeoutMs)))
          throw new Error(
            `Claude process did not exit after ${this.processCloseReason ?? "it was closed"}.`,
          );
      }
      if (!ownsTurn()) return;
    }
    if (this.activeQuery && this.inputQueue) {
      const epochKey = this.queryEpochKey;
      if (!epochKey)
        throw new Error("The active Claude query has no owning epoch.");
      if (skill) {
        const query = this.activeQuery;
        const queue = this.inputQueue;
        await this.assertSkillRegistered(
          query,
          frozenSkillNames,
          skill.name,
          this.abortController?.signal,
        );
        if (!ownsTurn()) return;
        // The retained process ended while it answered: start the next one.
        if (
          this.activeQuery !== query ||
          this.inputQueue !== queue ||
          this.queryEpochKey !== epochKey ||
          this.processClosing
        )
          return this.sendPromptToProcess(
            message,
            frozenSkillNames,
            ownsTurn,
            skill,
          );
        this.activeTurnEpochKey = epochKey;
        this.pushSkillSubmission(queue, message, skill);
        release();
        return;
      }
      this.activeTurnEpochKey = epochKey;
      this.inputQueue.push(message);
      return;
    }

    // The Worker opens the query on this seam; one that cannot load fails the
    // prompt here, before any epoch work.
    await this.seamFactory();
    if (!ownsTurn()) return;
    const carried = await this.savedProviderTotals();
    if (!ownsTurn()) return;
    // Resolved on the session's current account at every open: the alias is
    // what persists, the concrete id is this account's.
    const sdkModelId = await this.resolveSessionModel();
    if (!ownsTurn()) return;
    // A query opened meanwhile takes the prompt the way it would have above.
    if (this.activeQuery)
      return this.sendPromptToProcess(
        message,
        frozenSkillNames,
        ownsTurn,
        skill,
      );
    // Each query mounts its own MCP endpoint. An old CLI connection must never
    // reach a successor engine's executor slot after its epoch has ended.
    const previousToolServer = this.toolServer;
    this.toolServer = createClaudeSessionToolServer(this);
    if (previousToolServer)
      void previousToolServer
        .close()
        .catch((error) =>
          console.warn("[claude] closing the old tool server failed:", error),
        );
    this.unregisterSessionHooks ??= registerSessionHooks(
      this.id,
      claudeSessionHookBinding({
        agentType: this.agentType,
        agent: sessionAgent(this.id),
        mode: () => this.mode,
        admit: (epoch, input) => this.admitQueryTool(epoch, input),
        stop: (epoch, tasks) => this.reconcileStopTasks(epoch, tasks),
        postCompact: (epoch, summary) => {
          if (this.compactOperation && this.compactOperationEpochKey === epoch)
            this.compactOperation.summary = summary;
        },
      }),
    );
    const epochKey = `claude-${randomUUID()}`;
    const queue = new CloseableInputQueue();
    // A skill turn's queue starts EMPTY: the CLI must register the command
    // before it is sent, and the pair is pushed once it has.
    if (!skill) queue.push(message);
    const abortController = new AbortController();
    const taskOutputTemp = createClaudeTaskOutputTemp();
    const start = this.compactionWindowStart();
    // The query opens on the session's Worker before this attempt writes any
    // epoch state, so the guards below abandon only what it opened itself.
    let query: RemoteClaudeQuery;
    try {
      query = await openHostedClaudeQuery({
        prompt: queue,
        spec: claudeQueryOpenSpec({
          sessionId: this.id,
          cwd: this.cwd,
          modelId: this.modelId,
          sdkModelId,
          thinkingLevel: this.thinkingLevel,
          ...(this.providerSessionId !== undefined
            ? { providerSessionId: this.providerSessionId }
            : {}),
          mountToolServer: true,
          agentType: this.agentType,
          ...(this.additionalSystemPrompt !== undefined
            ? { additionalSystemPrompt: this.additionalSystemPrompt }
            : {}),
          promptConditions: this.promptConditions(),
          frozenSkillNames,
          agent: sessionAgent(this.id),
          sessionHooksEpoch: epochKey,
          env: {
            ...(this.credentialProfileId
              ? { profile: claudeProfileRuntime(this.credentialProfileId) }
              : {}),
            set: {
              TMPDIR: taskOutputTemp.tmpDir,
              CLAUDE_CODE_TMPDIR: taskOutputTemp.tmpDir,
            },
          },
          ...start,
        }),
        signal: abortController.signal,
        ...(this.credentialProfileId
          ? { credentialProfileId: this.credentialProfileId }
          : {}),
      });
    } catch (error) {
      removeAgentTempTree(taskOutputTemp.tmpDir);
      throw error;
    }
    if (!ownsTurn()) {
      void query.discard();
      removeAgentTempTree(taskOutputTemp.tmpDir);
      return;
    }
    // A query opened meanwhile takes the prompt the way it would have above.
    if (this.activeQuery) {
      void query.discard();
      removeAgentTempTree(taskOutputTemp.tmpDir);
      return this.sendPromptToProcess(
        message,
        frozenSkillNames,
        ownsTurn,
        skill,
      );
    }
    this.abortController = abortController;
    if (this.epochTaskOutputTemp) {
      removeAgentTempTree(this.epochTaskOutputTemp.tmpDir);
      this.epochTaskOutputTemp = undefined;
    }
    this.inputQueue = queue;
    this.queryEpochKey = epochKey;
    this.activeTurnEpochKey = epochKey;
    this.beginUsageEpoch(carried);
    this.processClosing = false;
    this.epochTaskOutputTemp = taskOutputTemp;
    this.unregisterBackgroundHost = claudeBackgroundWorkBackend.registerHost({
      ownerSessionId: this.id,
      hostEpochKey: epochKey,
      outputRoot: this.backgroundOutputRoot ?? taskOutputTemp.outputRoot,
      stopProviderTask: async (providerTaskId) => {
        if (!this.activeQuery?.stopTask)
          throw new Error(
            "the retained Claude query cannot stop provider tasks",
          );
        await this.activeQuery.stopTask(providerTaskId);
      },
      interruptBackgroundTurn: async () => {
        if (this.providerTurnRelease && this.activeQuery?.interrupt) {
          this.providerTurnInterrupted = true;
          await this.activeQuery.interrupt();
        }
      },
      close: async (reason) => this.closeProcess(reason),
      stopAllReserved: () => {
        // A turn still running closes the host at its end (`finishTurn`);
        // one already over — a Stop while this Stop-all waited on a silent
        // Stop — left no boundary, so the close happens now.
        if (!this.running && this.retainedEpochKey === epochKey)
          void backgroundWorkSupervisor.closeStopAllHost(
            this.id,
            epochKey,
            "background Stop-all reached the provider turn boundary",
          );
      },
    });
    this.activeQuery = query;
    this.queryModelId = sdkModelId;
    this.compactionWindow.queryStarted(epochKey, start.compactionWindow);
    this.queryLoop = this.consumeQuery(query, epochKey);
    this.broadcastState();
    if (!skill) return;
    try {
      await this.assertSkillRegistered(
        query,
        frozenSkillNames,
        skill.name,
        abortController.signal,
      );
    } catch (error) {
      // Fail the turn before the close: the query loop's exit would otherwise
      // settle it as a clean end first.
      if (this.running && ownsTurn())
        this.finishTurn({
          stopReason: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      // Nothing was sent, so no result will ever end this process.
      if (this.queryEpochKey === epochKey && this.retainedEpochKey !== epochKey)
        void this.closeProcess("the skill command was not sent");
      throw error;
    }
    // Stop and teardown close the query they took the turn from.
    if (!ownsTurn()) return;
    if (this.queryEpochKey !== epochKey || this.processClosing)
      throw new Error(
        "The Claude process closed before the skill command was sent.",
      );
    this.pushSkillSubmission(queue, message, skill);
    release();
  }

  /**
   * The CLI registered this session's plugin command for `name`. Asked of the
   * query itself: the frozen set was materialized for it, but only the CLI
   * knows whether it loaded the plugin. A Stop that kills the process ends
   * the wait without an answer; the caller's ownership check then returns.
   */
  private async assertSkillRegistered(
    query: ClaudeQuery,
    frozenSkillNames: readonly string[],
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const command = `${skillRuntimePluginName(skillSetHash(frozenSkillNames))}:${name}`;
    if (!query.supportedCommands)
      throw new Error(`/${name} is not available in this session's runtime.`);
    const killed = new Promise<"killed">((resolve) => {
      if (signal?.aborted) resolve("killed");
      signal?.addEventListener("abort", () => resolve("killed"), {
        once: true,
      });
    });
    const commands = await Promise.race([query.supportedCommands(), killed]);
    if (commands === "killed") return;
    if (!commands.some((entry) => entry.name === command))
      throw new Error(`/${name} is not available in this session's runtime.`);
  }

  /**
   * One synchronous step: the skill turn's model-only context as a stamped
   * `shouldQuery: false` message — the CLI appends it without a turn, so it is
   * never bound as the command's arguments — then the command itself.
   */
  private pushSkillSubmission(
    queue: CloseableInputQueue,
    message: ClaudeSdkUserMessage,
    skill: SkillSubmission,
  ): void {
    if (skill.turnContext) {
      const uuid = randomUUID();
      this.skillContextUuids.add(uuid);
      queue.push({
        type: "user",
        message: { role: "user", content: skill.turnContext },
        parent_tool_use_id: null,
        shouldQuery: false,
        uuid,
      } as unknown as ClaudeSdkUserMessage);
    }
    queue.push(message);
  }

  private async consumeQuery(
    query: RemoteClaudeQuery,
    epochKey: string,
  ): Promise<void> {
    let fatalError: string | undefined;
    try {
      for await (const message of query) {
        if (this.stoppingEpochKey === epochKey) continue;
        if (reportsCommandLifecycle(message))
          this.lifecycleFramesEpochKey = epochKey;
        const lifecycle = commandLifecycle(message);
        // A skill turn's context message is transcript-only: its frames are
        // no command start, steer or turn of anyone's.
        if (lifecycle?.started && this.skillContextUuids.has(lifecycle.started))
          continue;
        if (lifecycle) {
          if (
            lifecycle.started !== undefined &&
            lifecycle.started === this.turnPromptWaiting
          ) {
            this.turnPromptWaiting = undefined;
            this.bindSkillCommandStart();
            // The CLI runs one command at a time: a stopped or denied run's
            // result precedes the next command's start, so none still owed
            // can arrive now. A Stop that withdrew its prompt from an idle
            // CLI leaves one armed that would otherwise eat this turn.
            this.resetProviderResultTracking();
            continue;
          }
          // The CLI dequeued a command. While a prompted turn of this epoch is
          // still open, a steer dequeued now is folded into it at this step.
          if (
            lifecycle.started &&
            this.running &&
            this.liveTurn &&
            this.activeTurnEpochKey === epochKey
          )
            this.acceptSteer(lifecycle.started, "steer");
          continue;
        }
        if (message.type === "result" && this.answersOnlyContext(message)) {
          // Its running total is still the epoch's; nothing else of it is.
          if (this.activeTurnEpochKey === epochKey)
            this.handleSdkMessage(message);
          else
            this.adapterEvents.unattributed(() =>
              this.handleSdkMessage(message),
            );
          continue;
        }
        if (
          message.type === "result" &&
          this.foreignProviderResultsToDiscard > 0
        ) {
          // One that consumed the open turn's own prompt is that turn's, not
          // the owed one (a CLI without lifecycle frames reports no start).
          const waiting = this.turnPromptWaiting;
          if (waiting && consumedMessageUuids(message).includes(waiting))
            this.resetProviderResultTracking();
          else {
            this.consumeForeignProviderResult();
            continue;
          }
        }
        if (this.foreignProviderResultsToDiscard > 0) {
          if (this.running && isClaudeTurnStart(message)) {
            // Opportunistic early retirement only: the SDK guarantees `idle` as
            // turn-over, not `running` as turn-start. The bounded timer below is
            // the contract when this hint is absent; content never substitutes.
            this.consumeForeignProviderResult();
          } else {
            if (message.type === "system") {
              const boundary = compactBoundaryMetadata(message);
              if (boundary) this.handleAutoCompaction(boundary);
              else this.handleBackgroundSystemMessage(message);
            }
            continue;
          }
        }
        if (
          this.compactOperation &&
          this.compactOperationEpochKey === epochKey &&
          this.handleInBandCompactMessage(message)
        )
          continue;
        if (this.isProviderTurnContent(message) && !this.running) {
          const admitted = await this.beginProviderInitiatedTurn(epochKey);
          if (!admitted) continue;
        }
        // Only the epoch that owns the open turn may write to it. A turn's
        // content arriving from any other epoch while a turn is open — a
        // closing process still delivering after the next turn started —
        // belongs to a turn that already settled and was committed then, so it
        // is DROPPED before it can touch the open turn's live message, tools,
        // native anchor, model or error. Never re-homed into the open turn.
        // Everything else from that epoch (background task lifecycle,
        // compaction, its process closing below) is still handled, unattributed
        // to any run.
        if (this.activeTurnEpochKey === epochKey)
          this.handleSdkMessage(message);
        else if (!(this.running && isTurnTranscriptMessage(message)))
          this.adapterEvents.unattributed(() => this.handleSdkMessage(message));
        if (message.type !== "result") continue;
        // Its running total is billed above; only the turn stays open.
        if (
          this.activeTurnEpochKey === epochKey &&
          this.answersBeforePrompt(message, epochKey)
        )
          continue;
        await this.refreshToolLoadState(query, epochKey);
        const ownsTurn =
          this.running &&
          !this.syntheticTurn &&
          this.activeTurnEpochKey === epochKey;
        if (ownsTurn) {
          this.settleConsumedSteers(message);
          if (
            this.pendingSteers.size + this.followUpsOwed.size > 0 &&
            !this.providerTurnInterrupted &&
            this.turnOutcome().stopReason === "end"
          ) {
            // The process must outlive this result: its next turn is theirs.
            this.continueWithFollowUps();
            continue;
          }
        }
        if (ownsTurn)
          this.finishTurn(
            this.providerTurnInterrupted
              ? { stopReason: "aborted" }
              : this.turnOutcome(),
          );
        if (this.retainedEpochKey !== epochKey)
          await this.closeProcess("ordinary Claude turn completed");
        else this.scheduleQuietCloseIfEmpty(epochKey);
      }
    } catch (error) {
      if (!this.processClosing && !this.abortingTurn)
        fatalError = error instanceof Error ? error.message : String(error);
    } finally {
      const failedStop = this.failedStopEpochKey === epochKey;
      const retained = this.retainedEpochKey === epochKey;
      if (retained && !this.processClosing && !fatalError)
        fatalError = "the retained Claude process exited unexpectedly";
      if (fatalError)
        console.warn(`[background] Claude process failed: ${fatalError}`);
      const ownsOpenTurn = this.activeTurnEpochKey === epochKey;
      if (fatalError && this.running && !this.syntheticTurn && ownsOpenTurn)
        // A provider rejection seen this turn already said WHICH limit or fault
        // was hit; what the iterator then throws is the SDK's generic wrapper
        // around that same failure, and it would only blur the classification.
        this.finishTurn({
          stopReason: "error",
          errorMessage: this.pendingProviderError
            ? providerFailureMessage(this.pendingProviderError)
            : fatalError,
          ...(this.pendingProviderError?.statusCode !== undefined
            ? { statusCode: this.pendingProviderError.statusCode }
            : {}),
        });
      else if (
        this.abortingTurn &&
        this.running &&
        !this.syntheticTurn &&
        ownsOpenTurn
      )
        this.finishTurn({ stopReason: "aborted" });
      else if (!retained && this.running && !this.syntheticTurn && ownsOpenTurn)
        this.finishTurn({ stopReason: "end" });
      if (this.compactOperationEpochKey === epochKey) {
        this.compactOperation?.completion.reject(
          new Error(
            fatalError ?? "the Claude process closed during compaction",
          ),
        );
        this.compactOperation = undefined;
        this.compactOperationEpochKey = undefined;
        this.compactOperationReservation = undefined;
      }
      if (this.stopInterrupt?.epochKey === epochKey)
        this.stopInterrupt = undefined;
      if (this.failedStopEpochKey === epochKey)
        this.failedStopEpochKey = undefined;
      if (this.providerTurnEpochKey === epochKey) {
        this.providerTurnRelease?.();
        this.providerTurnRelease = undefined;
        this.providerTurnEpochKey = undefined;
      }
      if (retained && !this.processClosing)
        backgroundWorkSupervisor.hostLost(
          this.id,
          epochKey,
          (
            fatalError ?? "the retained Claude process exited unexpectedly"
          ).slice(0, 500),
        );
      if (this.stoppingEpochKey === epochKey) this.stoppingEpochKey = undefined;
      if (this.queryEpochKey === epochKey) {
        void this.withdrawPendingSteers();
        this.skillContextUuids.clear();
        this.activeQuery = undefined;
        this.abortController = undefined;
        this.inputQueue = undefined;
        this.queryEpochKey = undefined;
        this.retainedEpochKey = undefined;
        this.missingProviderTasks.clear();
        this.unregisterBackgroundHost?.();
        this.unregisterBackgroundHost = undefined;
        const taskOutputTemp = this.epochTaskOutputTemp;
        if (taskOutputTemp) removeAgentTempTree(taskOutputTemp.tmpDir);
        this.epochTaskOutputTemp = undefined;
        this.processClosing = false;
        this.processCloseReason = undefined;
        this.resetProviderResultTracking();
        this.compactionWindow.queryEnded(epochKey);
        this.broadcastState();
      }
      // Its stream has ended. Do not retain this Worker engine forever for
      // an interrupt control whose acknowledgement was already abandoned.
      if (failedStop) await query.discard();
    }
  }

  /**
   * A clean `result` that arrived while the open turn's prompt was still
   * queued: the CLI answering startup notices (orphaned background tasks of
   * the previous process) before it reached the prompt. Settling the turn on
   * it ends the turn and closes the process before the prompt ever runs. A
   * CLI that reports its dequeues proves the prompt has not started; without
   * those frames only a result that called no model and consumed nothing is
   * set aside. A failure still fails the turn.
   */
  private answersBeforePrompt(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "result" }
    >,
    epochKey: string,
  ): boolean {
    const waiting = this.turnPromptWaiting;
    if (!waiting || !this.running || this.syntheticTurn) return false;
    const consumed = consumedMessageUuids(message);
    if (consumed.includes(waiting)) {
      this.turnPromptWaiting = undefined;
      this.bindSkillCommandStart();
      return false;
    }
    if (resultProviderError(message)) return false;
    if (this.lifecycleFramesEpochKey === epochKey) return true;
    return consumed.length === 0 && message.num_turns === 0;
  }

  /**
   * The CLI's own 0-turn result for skill-context messages and nothing else:
   * the turn starts and settles only on its command's uuid. Retires the uuids
   * it names.
   */
  private answersOnlyContext(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "result" }
    >,
  ): boolean {
    const consumed = consumedMessageUuids(message);
    if (
      consumed.length === 0 ||
      !consumed.every((uuid) => this.skillContextUuids.has(uuid))
    )
      return false;
    for (const uuid of consumed) this.skillContextUuids.delete(uuid);
    return true;
  }

  /**
   * The open skill turn's command has been dequeued. An answer that arrived
   * before the start was reported (a CLI without lifecycle frames, bound only
   * by the result consuming the command) is the command's now.
   */
  private bindSkillCommandStart(): void {
    if (this.skillTurn && this.skillTurnUnboundResponse)
      this.skillTurnNativeResponse = true;
    this.skillTurnUnboundResponse = false;
  }

  private isProviderTurnContent(
    message: import("./sdkSeam.ts").ClaudeSdkMessage,
  ): boolean {
    return (
      message.type === "assistant" ||
      message.type === "stream_event" ||
      (message.type === "system" &&
        message.subtype === "session_state_changed" &&
        message.state === "running")
    );
  }

  private async beginProviderInitiatedTurn(epochKey: string): Promise<boolean> {
    // In its admission place, held until the turn is open or denied: every
    // earlier model or effort change settles first (control answers do not
    // wait on this stream), and a later one finds the turn running.
    const place = this.admission.enter();
    try {
      await place.ready;
      // A prompt admitted meanwhile owns the open turn, as if it came first.
      if (this.running) return true;
      return await this.admitProviderInitiatedTurn(epochKey);
    } finally {
      place.release();
    }
  }

  private async admitProviderInitiatedTurn(epochKey: string): Promise<boolean> {
    if (
      this.failedStopEpochKey === epochKey ||
      this.stopInterrupt?.epochKey === epochKey
    ) {
      // The outstanding interrupt already owns this query. Sending another
      // control request could block its stream and hide background completion.
      this.markProviderResultForDiscard();
      return false;
    }
    const itemId = claudeBackgroundWorkBackend.firstActiveItemId(
      this.id,
      epochKey,
    );
    const denied = backgroundWorkSupervisor.isDraining
      ? "the server is draining"
      : claudeBackgroundWorkBackend.stopAllWasRequested(this.id, epochKey)
        ? "Stop-all was requested for this retained host"
        : !itemId
          ? "the retained host has no governed background task"
          : peerPromptStore.listPendingForRecipient(this.id).length > 0
            ? "a queued peer prompt has priority"
            : this.accountSwitches > 0
              ? "the session's account is changing"
              : undefined;
    if (denied) {
      this.markProviderResultForDiscard();
      console.warn(`[background] denied Claude provider turn: ${denied}`);
      await this.activeQuery?.interrupt?.().catch(() => undefined);
      if (denied.includes("peer prompt")) void drainRecipient(this.id);
      return false;
    }
    // Admission awaits checkout/skills before `running` becomes true. Keep
    // that interval protected from a setting change's immediate quiet close.
    this.providerTurnEpochKey = epochKey;
    try {
      this.cancelQuietClose();
      this.providerTurnRelease = await beginRuntimeProviderTurn(
        this as RuntimePromptDriver,
        this.providerTurnOrigin(epochKey),
      );
    } catch (error) {
      this.markProviderResultForDiscard();
      console.warn(
        "[background] denied Claude provider turn:",
        error instanceof Error ? error.message.slice(0, 500) : String(error),
      );
      await this.activeQuery?.interrupt?.().catch(() => undefined);
      this.providerTurnEpochKey = undefined;
      this.scheduleQuietCloseIfEmpty(epochKey);
      return false;
    }
    this.openProviderTurn(epochKey);
    return true;
  }

  /**
   * The origin a provider-initiated turn carries: the job that woke it, named
   * by its registry title, when that is known; otherwise how many running jobs
   * might have, rather than a guess at one of them.
   */
  private providerTurnOrigin(epochKey: string): PromptOrigin {
    const { itemId, activeCount } =
      claudeBackgroundWorkBackend.takeProviderTurnOrigin(this.id, epochKey);
    if (!itemId)
      return {
        kind: "system",
        source: "claude-background",
        ...(activeCount > 1 ? { label: `${activeCount} running` } : {}),
      };
    const label = backgroundWorkStore.getItem(itemId)?.label;
    return {
      kind: "system",
      source: `claude-background:${itemId}`,
      ...(label ? { label } : {}),
    };
  }

  private openProviderTurn(epochKey: string): void {
    this.running = true;
    this.activeTurnEpochKey = epochKey;
    // No prompt of ours opened this turn, so none can be waiting to start.
    this.turnPromptWaiting = undefined;
    this.providerTurnInterrupted = false;
    this.turnCounter += 1;
    this.liveTurnId = `csbg-${this.turnCounter}`;
    this.turnStartTotals = { ...this.cumulative };
    this.liveTurn = {
      id: this.liveTurnId,
      role: "assistant",
      blocks: [],
      streaming: true,
    };
    this.streamMessageId = undefined;
    this.streamSubIndex = 0;
    this.toolIdsByBlock.clear();
    this.startedTools.clear();
    this.resetTurnFailureState();
    this.broadcast({
      type: "assistantStart",
      sessionId: this.id,
      id: this.liveTurnId,
    });
    this.adapterEvents.messageStarted(this.liveTurnId);
    this.broadcastState();
  }

  /** Fence every new tool action without interrupting existing background work. */
  private toolAdmissionRefusal(
    epochKey: string | undefined,
  ): string | undefined {
    if (
      !epochKey ||
      this.queryEpochKey !== epochKey ||
      this.disposed ||
      this.processClosing
    )
      return "This Claude process no longer accepts tool calls.";
    if (this.failedStopEpochKey === epochKey)
      return "Claude did not acknowledge Stop. This process cannot execute new tools; existing background work may still finish.";
    if (this.stopInterrupt?.epochKey === epochKey)
      return "Claude is acknowledging Stop. New tool calls are refused until it settles.";
    return undefined;
  }

  /** App tools recheck on the server immediately before execution, not at MCP dispatch. */
  assertToolAdmission(epochKey: string | undefined): void {
    const refusal = this.toolAdmissionRefusal(epochKey);
    if (refusal) throw new Error(refusal);
  }

  /** Hold an app-tool call's card payload until the CLI reports its result. */
  captureCardPayload(
    toolCallId: string,
  ): ((payload: string) => void) | undefined {
    if (!this.running || this.syntheticTurn || this.disposed) return undefined;
    return this.cardPayloads.capture(toolCallId);
  }

  private async admitQueryTool(
    epochKey: string,
    input: {
      toolName: string;
      toolInput: Record<string, unknown>;
      toolUseId: string;
    },
  ): Promise<
    { allowed: true; context?: string } | { allowed: false; reason: string }
  > {
    const refusal = this.toolAdmissionRefusal(epochKey);
    if (refusal) return { allowed: false, reason: refusal };
    const isBackgroundBash =
      input.toolName === "Bash" && input.toolInput.run_in_background === true;
    const isMonitor = input.toolName === "Monitor";
    if (!isBackgroundBash && !isMonitor) return { allowed: true };
    const kind = isBackgroundBash
      ? "shell"
      : input.toolInput.ws
        ? "monitor-websocket"
        : "monitor-command";
    // What the card can say about the job comes from the tool input itself:
    // the provider's task events only ever repeat the description.
    const command = toolInputCommand(input.toolInput);
    const description = backgroundWorkDescription(
      typeof input.toolInput.description === "string"
        ? input.toolInput.description
        : undefined,
    );
    const admission = backgroundWorkSupervisor.admit({
      ownerSessionId: this.id,
      backend: "claude-query",
      kind,
      label: backgroundWorkTitle({
        description,
        command,
        fallback: isBackgroundBash
          ? "Claude background shell"
          : "Claude background monitor",
      }),
      ...(description ? { description } : {}),
      ...(command ? { command } : {}),
      sourceRequestId: input.toolUseId,
      hostEpochKey: epochKey,
    });
    if (!admission.admitted)
      return { allowed: false, reason: admission.message.slice(0, 500) };
    try {
      claudeBackgroundWorkBackend.reserveItem(
        this.id,
        epochKey,
        admission.item.id,
        input.toolUseId,
      );
      const launched = await backgroundWorkSupervisor.launch(admission);
      if (!launched || launched.state !== "running") {
        claudeBackgroundWorkBackend.completeItem(
          this.id,
          epochKey,
          admission.item.id,
        );
        return {
          allowed: false,
          reason: "the retained Claude host could not reserve this launch",
        };
      }
      // Launch only reserves the native action; the CLI cannot run it until
      // this hook allows. A Stop or epoch change during that await revokes it.
      const refusal = this.toolAdmissionRefusal(epochKey);
      if (refusal) {
        // Do not terminalize an already-running job on a repeated hook call.
        if (admission.item.state === "pending-launch") {
          claudeBackgroundWorkBackend.completeItem(
            this.id,
            epochKey,
            admission.item.id,
          );
          backgroundWorkSupervisor.completed({
            itemId: admission.item.id,
            eventId: `admission-refused:${admission.item.id}`,
            state: "failed",
            outcomeSummary: refusal,
          });
          this.scheduleQuietCloseIfEmpty(epochKey);
        }
        return { allowed: false, reason: refusal };
      }
      this.retainedEpochKey = epochKey;
      this.retainedEmptyGraceMs = admission.frozen.claudeEmptyHostGraceMs ?? 0;
      return admission.item.intent === "service"
        ? { allowed: true }
        : {
            allowed: true,
            context: backgroundWorkIntentHint(admission.item.id),
          };
    } catch (error) {
      return {
        allowed: false,
        reason: (error instanceof Error
          ? error.message
          : "background admission failed"
        ).slice(0, 500),
      };
    }
  }

  private reconcileStopTasks(
    epochKey: string,
    tasks: Array<{
      id: string;
      type: string;
      status: string;
      description: string;
      command?: string;
    }>,
  ): void {
    this.replaceProviderMembership(
      epochKey,
      tasks.map((task) => ({
        taskId: task.id,
        taskType: task.type,
        description: task.description,
      })),
    );
    for (const task of tasks) {
      if (
        claudeBackgroundWorkBackend.providerTaskWasCompleted(
          this.id,
          epochKey,
          task.id,
        )
      )
        continue;
      const itemId = claudeBackgroundWorkBackend.itemForProviderTask(
        this.id,
        epochKey,
        task.id,
      );
      const terminalState = terminalStateFromProviderStatus(task.status);
      // Stop is the recovery snapshot when task_notification is missing. If its
      // terminal evidence arrives first, first-terminal-wins keeps this status
      // sentence; a later authoritative notification dedupes rather than
      // rewriting durable outcome history. The snapshot's description is what
      // the job IS, not how it ended, so it never stands in as the outcome.
      if (itemId && terminalState) {
        backgroundWorkSupervisor.completed({
          itemId,
          state: terminalState,
          outcomeSummary: `Claude reported the task as ${task.status}`.slice(
            0,
            2_000,
          ),
          eventId: `stop-snapshot:${epochKey}:${task.id}:${task.status}`,
        });
        this.missingProviderTasks.delete(task.id);
        claudeBackgroundWorkBackend.completeItem(this.id, epochKey, itemId);
        continue;
      }
      if (itemId) continue;
      this.observeProviderTask(epochKey, {
        taskId: task.id,
        taskType: task.type,
        description: task.description,
        ...(task.command ? { command: task.command } : {}),
      });
    }
    this.scheduleQuietCloseIfEmpty(epochKey);
  }

  private observeProviderTask(
    epochKey: string,
    task: {
      taskId: string;
      taskType: string;
      description: string;
      command?: string;
    },
  ): string | undefined {
    const existing = claudeBackgroundWorkBackend.itemForProviderTask(
      this.id,
      epochKey,
      task.taskId,
    );
    if (existing) return existing;
    const monitor = task.taskType.toLowerCase().includes("monitor");
    const description = backgroundWorkDescription(task.description);
    const admission = backgroundWorkSupervisor.admit({
      ownerSessionId: this.id,
      backend: "claude-query",
      kind: monitor ? "monitor-command" : "shell",
      label: backgroundWorkTitle({
        description,
        command: task.command,
        fallback: monitor
          ? "Observed Claude monitor"
          : "Observed Claude background shell",
      }),
      ...(description ? { description } : {}),
      ...(task.command ? { command: task.command } : {}),
      sourceRequestId: `observed:${epochKey}:${task.taskId}`,
      hostEpochKey: epochKey,
      observed: true,
    });
    if (!admission.admitted || isTerminalBackgroundState(admission.item.state))
      return undefined;
    claudeBackgroundWorkBackend.observeItem(
      this.id,
      epochKey,
      admission.item.id,
      task.taskId,
    );
    this.retainedEpochKey = epochKey;
    this.retainedEmptyGraceMs = admission.frozen.claudeEmptyHostGraceMs ?? 0;
    backgroundWorkSupervisor.providerBound({
      itemId: admission.item.id,
      providerTaskId: task.taskId,
      providerTaskType: task.taskType,
    });
    return admission.item.id;
  }

  private replaceProviderMembership(
    epochKey: string,
    tasks: Array<{ taskId: string; taskType: string; description: string }>,
  ): void {
    claudeBackgroundWorkBackend.replaceAnnouncedTasks(this.id, epochKey, tasks);
    const present = new Set(tasks.map((task) => task.taskId));
    for (const binding of claudeBackgroundWorkBackend.activeBindings(
      this.id,
      epochKey,
    )) {
      if (!binding.providerTaskId) continue;
      if (present.has(binding.providerTaskId))
        this.missingProviderTasks.delete(binding.providerTaskId);
      else this.missingProviderTasks.add(binding.providerTaskId);
    }
  }

  private allActiveProviderTasksMissing(epochKey: string): boolean {
    const bindings = claudeBackgroundWorkBackend.activeBindings(
      this.id,
      epochKey,
    );
    return (
      bindings.length > 0 &&
      bindings.every(
        (binding) =>
          binding.providerTaskId !== undefined &&
          this.missingProviderTasks.has(binding.providerTaskId),
      )
    );
  }

  private reconcileMissingProviderTasks(epochKey: string): void {
    for (const binding of claudeBackgroundWorkBackend.activeBindings(
      this.id,
      epochKey,
    )) {
      const providerTaskId = binding.providerTaskId;
      if (!providerTaskId || !this.missingProviderTasks.delete(providerTaskId))
        continue;
      backgroundWorkSupervisor.completed({
        itemId: binding.itemId,
        state: "completed",
        outcomeSummary:
          "Claude no longer reports this task; its final status notification was not received.",
        eventId: `membership-absent:${providerTaskId}`,
      });
      claudeBackgroundWorkBackend.completeItem(
        this.id,
        epochKey,
        binding.itemId,
      );
    }
  }

  private canQuietClose(epochKey: string): boolean {
    return (
      this.retainedEpochKey === epochKey &&
      this.queryEpochKey === epochKey &&
      !this.processClosing &&
      !this.running &&
      !this.compactOperationEpochKey &&
      !this.providerTurnEpochKey &&
      !this.stopInterrupt &&
      !this.stoppingEpochKey
    );
  }

  private scheduleQuietCloseIfEmpty(epochKey: string): void {
    if (!this.canQuietClose(epochKey)) return;
    const active = claudeBackgroundWorkBackend.activeItemCount(
      this.id,
      epochKey,
    );
    if (active > 0 && !this.allActiveProviderTasksMissing(epochKey)) return;
    this.cancelQuietClose();
    // Missing provider tasks still need their normal reconciliation grace.
    // Only an actually empty host may skip it for a start-time setting.
    if (active === 0 && this.startTimeSettingsNeedRestart()) {
      void backgroundWorkSupervisor.closeIdleHost(
        this.id,
        epochKey,
        "a stored start-time setting needs the idle Claude process to restart",
      );
      return;
    }
    this.quietCloseTimer = setTimeout(() => {
      this.quietCloseTimer = undefined;
      if (!this.canQuietClose(epochKey)) return;
      this.reconcileMissingProviderTasks(epochKey);
      if (claudeBackgroundWorkBackend.activeItemCount(this.id, epochKey) > 0)
        return;
      void backgroundWorkSupervisor.closeIdleHost(
        this.id,
        epochKey,
        "the retained Claude host reached its frozen empty quiet grace",
      );
    }, this.retainedEmptyGraceMs);
    this.quietCloseTimer.unref?.();
  }

  private cancelQuietClose(): void {
    if (this.quietCloseTimer) clearTimeout(this.quietCloseTimer);
    this.quietCloseTimer = undefined;
  }

  private markProviderResultForDiscard(timeoutOwnerTurnCounter?: number): void {
    // Today's unconditional foreign-result gate prevents a second denial before
    // this one reaches a result or opportunistic turn-start hint. Keep a count,
    // not a boolean, because
    // result ownership is multiplicity-safe if the CLI later permits overlap.
    //
    // Proper identity-based follow-up: uuid-stamp PA's submitted user messages
    // and correlate results using the CLI's interrupt_receipt_v1/still_queued
    // capability advertised on system/init. Until then, only explicit provider
    // turn boundaries may retire an absent result; content arrival never may.
    this.foreignProviderResultsToDiscard += 1;
    this.providerResultBlocksCompact = true;
    if (this.providerResultResetTimer)
      clearTimeout(this.providerResultResetTimer);
    this.providerResultResetTimer = setTimeout(() => {
      this.providerResultResetTimer = undefined;
      // Timeout never assigns result ownership or unblocks compaction: both stay
      // tied to the counter. It only releases a PA runtime/drain lease loudly if
      // neither a result nor the optional running hint arrived; the counter
      // remains armed for any foreign result that arrives even later.
      if (
        this.running &&
        this.turnCompletion &&
        (timeoutOwnerTurnCounter === undefined ||
          this.turnCounter === timeoutOwnerTurnCounter)
      )
        this.finishTurn({
          stopReason: "error",
          errorMessage:
            "Claude did not establish a new turn after an interrupted background response.",
        });
    }, this.processCloseTimeoutMs);
    this.providerResultResetTimer.unref?.();
  }

  private consumeForeignProviderResult(): void {
    if (this.foreignProviderResultsToDiscard > 0)
      this.foreignProviderResultsToDiscard -= 1;
    if (this.foreignProviderResultsToDiscard > 0) return;
    if (this.providerResultResetTimer)
      clearTimeout(this.providerResultResetTimer);
    this.providerResultResetTimer = undefined;
    this.providerResultBlocksCompact = false;
  }

  private resetProviderResultTracking(): void {
    if (this.providerResultResetTimer)
      clearTimeout(this.providerResultResetTimer);
    this.providerResultResetTimer = undefined;
    this.foreignProviderResultsToDiscard = 0;
    this.providerResultBlocksCompact = false;
  }

  private async closeProcess(reason: string): Promise<void> {
    if (this.processClosing) return;
    this.processClosing = true;
    this.processCloseReason = reason.slice(0, 500);
    this.cancelQuietClose();
    // Publish after synchronous turn/abort bookkeeping, not after the CLI's
    // terminal event. Closing already makes pending settings apply next turn.
    queueMicrotask(() => this.broadcastState());
    this.inputQueue?.close();
    this.activeQuery?.close?.();
  }

  private handleInBandCompactMessage(
    message: import("./sdkSeam.ts").ClaudeSdkMessage,
  ): boolean {
    const operation = this.compactOperation;
    if (!operation) return false;
    if (
      message.type === "system" &&
      [
        "task_started",
        "task_updated",
        "task_notification",
        "background_tasks_changed",
      ].includes(message.subtype)
    )
      return false;
    const sessionId = captureSessionId(message);
    if (sessionId) this.providerSessionId = sessionId;
    const boundary = compactBoundaryMetadata(message);
    if (boundary) operation.boundary = boundary;
    this.noteCompactionFrameFailure(message, operation.boundary);
    if (message.type === "result") {
      this.handleSdkMessage(message);
      if ("result" in message && typeof message.result === "string")
        operation.resultText = message.result.trim();
      // A result is not proof of success: an error one fails the compaction
      // with the provider's facts before anything can read it as a skip.
      const failed = this.compactionProviderError();
      if (failed) operation.completion.reject(failed);
      else operation.completion.resolve(undefined);
    }
    return true;
  }

  private async refreshToolLoadState(
    query: ClaudeQuery,
    epochKey: string,
  ): Promise<void> {
    if (!query.getContextUsage) return;
    try {
      const usage = await query.getContextUsage();
      this.compactionWindow.usageReported(epochKey, usage);
      const prefix = externalToolName("");
      const eager = eagerToolNamesFor(this.agentType, this.promptConditions());
      const newlyLoaded: string[] = [];
      for (const tool of usage.mcpTools) {
        if (tool.serverName !== MCP_SERVER_NAME) continue;
        const name = tool.name.startsWith(prefix)
          ? tool.name.slice(prefix.length)
          : tool.name;
        const previous = this.toolLoadState.get(name);
        const loaded = tool.isLoaded ?? false;
        if (loaded && !previous?.loaded && !eager.has(name))
          newlyLoaded.push(name);
        this.toolLoadState.set(name, { loaded, tokens: tool.tokens });
      }
      if (newlyLoaded.length > 0) {
        this.toolLoadEvents.push({
          at: Date.now(),
          via: "tool_search",
          names: newlyLoaded,
        });
        if (this.toolLoadEvents.length > 50)
          this.toolLoadEvents.splice(0, this.toolLoadEvents.length - 50);
      }
    } catch {
      // Query already closed (single-turn exit race) — keep the previous state.
    }
  }

  /**
   * This session's frozen session-start prompt conditions (Task 287): which
   * conditional prompt sections and eager tool groups it was assembled with.
   * Read (never recomputed) on every resumed query so the system prompt stays
   * byte-identical and the provider's cache prefix holds.
   *
   * Cached in memory after the first read: the record is frozen for the life of
   * the session by construction, and this is called on paths that would
   * otherwise hit SQLite repeatedly (the per-tool load-state refresh).
   */
  private promptConditions(): PromptConditions {
    return (this.frozenPromptConditions ??= sessionPromptConditions(
      this.id,
      this.agentType,
    ));
  }

  /** Read the insert-only skill row; no live settings participate here. */
  private frozenSkillNames(): string[] {
    if (!isCodingAgentType(this.agentType)) return [];
    return activeSkillsForSession(this.id, this.agentType) ?? [];
  }

  /**
   * Raw native tool names: the Skill/Read contract is the CLI's, not an MCP
   * namespace. A skill turn's `command` load is its user entry's
   * `skillCommand`, confirmed by the turn's `nativeResponse` assistant entry —
   * both written at append time, so a rebuild from disk reads the same trail.
   */
  private committedToolCalls(): SkillInvocationTranscript {
    const calls: SkillInvocationToolCall[] = [];
    const commands: SkillInvocationCommand[] = [];
    const succeeded = new Set<string>();
    // A native turn commits exactly one assistant entry — a follow-up's turn
    // opens its own after the reply it missed — so that entry IS the turn: a
    // command and its own answer's calls share its key, and a later turn's
    // load is counted again. Positional, since entry ids restart with the
    // process. A command opens at its prompt entry (`csu-<n>`), never at a
    // steer's (`csu-<n>-<uuid>`).
    let turn = 0;
    let open: { name: string; at: number; confirmed: boolean } | undefined;
    for (const entry of this.committed) {
      if (entry.type !== "message") continue;
      if (entry.role === "toolResult") {
        if (!entry.isError) succeeded.add(entry.toolCallId);
        continue;
      }
      const parsed = Date.parse(entry.createdAt);
      const at = Number.isNaN(parsed) ? 0 : parsed;
      if (entry.role === "user") {
        if (!TURN_PROMPT_ENTRY_ID.test(entry.id)) continue;
        open = entry.skillCommand
          ? { name: entry.skillCommand, at, confirmed: false }
          : undefined;
        continue;
      }
      if (entry.role !== "assistant") continue;
      turn += 1;
      if (entry.nativeResponse && open && !open.confirmed) {
        open.confirmed = true;
        commands.push({ name: open.name, at: open.at, turn: String(turn) });
      }
      for (const block of entry.content)
        if (block.type === "toolCall")
          calls.push({
            toolCallId: block.toolCallId,
            toolName: block.name,
            input: block.input,
            at,
            turn: String(turn),
          });
    }
    return { calls, succeeded, commands };
  }

  /** Native CLI load state; the owner supplies catalog and policy gates. */
  private toolLoadingFacts(): NonNullable<
    NonNullable<SessionNativeFacts["live"]>["toolLoading"]
  > {
    const eager = eagerToolNamesFor(this.agentType, this.promptConditions());
    // Before the first getContextUsage refresh, assume the eager tier is loaded
    // (alwaysLoad) and everything deferred is not.
    const loaded = new Set<string>();
    const tokensByName = new Map<string, number>();
    const used = new Set<string>();
    for (const entry of this.committed) {
      if (entry.type !== "message" || entry.role !== "assistant") continue;
      for (const block of entry.content)
        if (block.type === "toolCall") used.add(normalizedToolName(block.name));
    }
    for (const name of eager)
      if (!this.toolLoadState.has(name)) loaded.add(name);
    for (const [name, state] of this.toolLoadState) {
      if (state.loaded) loaded.add(name);
      tokensByName.set(name, state.tokens);
    }
    return {
      loadedToolNames: loaded,
      usedToolNames: used,
      definitionNamePrefix: externalToolName(""),
      tokensByName,
      loadEvents: this.toolLoadEvents,
    };
  }

  abort(): void {
    // A prompt still waiting for admission never reaches the process: its
    // caller gets the stopped outcome instead.
    this.stopRequests += 1;
    this.cancelWaitingPrompts();
    if (!this.running) return;
    this.abortingTurn = true;
    // A plain interrupt keeps queued commands and runs them next, so the
    // steers go first and the interrupt waits for the CLI to answer the drops.
    // An ordinary process waits for the same answers before it is killed:
    // killing first would leave a steer it had just taken unknown.
    const hadSteers = this.pendingSteers.size > 0;
    // A prompt the CLI has not started yet waits in the same queue: a plain
    // interrupt keeps it, and it would then run as a turn nobody asked for.
    const waitingPrompt = this.turnPromptWaiting;
    const withdrawn = this.withdrawPendingSteers();
    if (
      this.retainedEpochKey &&
      this.retainedEpochKey === this.queryEpochKey &&
      this.activeQuery?.interrupt
    ) {
      // interrupt() returns before the retained query emits its terminal result.
      // That result belongs to this aborted turn even if another prompt opens on
      // the same query epoch in the meantime.
      this.markProviderResultForDiscard(this.turnCounter);
      const query = this.activeQuery;
      const epochKey = this.retainedEpochKey;
      const reportsStarts =
        this.lifecycleFramesEpochKey !== undefined &&
        this.lifecycleFramesEpochKey === this.queryEpochKey;
      const interrupted = Promise.all([
        withdrawn,
        waitingPrompt ? dropQueuedMessage(query, waitingPrompt) : false,
      ])
        .then(([, dropped]) => {
          if (
            this.queryEpochKey !== epochKey ||
            this.processClosing ||
            this.failedStopEpochKey === epochKey
          )
            return;
          // A CLI that reports command starts retires the discard at the next
          // prompt's start, so an interrupted run it was busy with is still
          // discarded. One that does not would leave the next turn's whole
          // stream discarded instead; there the confirmed drop disarms it.
          if (dropped && !reportsStarts) this.consumeForeignProviderResult();
          return query.interrupt?.();
        })
        .then(
          () => undefined,
          () => undefined,
        );
      // The run ends below, before this interrupt is sent. Until it is, nothing
      // new may enter this query: the interrupt would land on that turn instead.
      this.trackStopInterrupt(interrupted, epochKey);
      this.compactOperation?.completion.reject(
        new HostCommandRefusalError("Compaction was stopped."),
      );
      this.compactOperation = undefined;
      this.compactOperationEpochKey = undefined;
      this.compactOperationReservation = undefined;
    } else if (!hadSteers) {
      this.abortController?.abort();
      void this.closeProcess("the active Claude turn was stopped");
    } else {
      const controller = this.abortController;
      const kill = (): void => {
        controller?.abort();
        void this.closeProcess("the active Claude turn was stopped");
      };
      // Until it dies, what the stopped turn still streams is nobody's turn,
      // and nothing new may be written to the process being killed.
      this.stoppingEpochKey = this.queryEpochKey;
      const killed = withdrawn.then(kill, kill);
      this.trackStopInterrupt(killed, this.queryEpochKey);
    }
    // A host-driven turn owns its own rendered teardown.
    if (this.syntheticTurn) return;
    if (this.running) this.finishTurn({ stopReason: "aborted" });
  }

  /** Clear the per-turn failure bookkeeping as a turn opens. */
  private resetTurnFailureState(): void {
    this.pendingProviderError = undefined;
  }

  /** Open (or, with no name, close) the per-turn skill-command bookkeeping. */
  private resetSkillTurnState(skill?: string): void {
    this.skillTurn = skill;
    this.skillTurnNativeResponse = false;
    this.skillTurnUnboundResponse = false;
    this.skillExpansionError = undefined;
  }

  /** How the live turn ends now that a `result` arrived. */
  private turnOutcome(): {
    stopReason: "end" | "error";
    errorMessage?: string;
    statusCode?: number;
  } {
    // The CLI answers a command that failed to expand with a clean 0-turn
    // result; its stderr is why the turn did nothing.
    if (this.skillExpansionError !== undefined)
      return { stopReason: "error", errorMessage: this.skillExpansionError };
    const failure = this.pendingProviderError;
    return failure
      ? {
          stopReason: "error",
          errorMessage: providerFailureMessage(failure),
          ...(failure.statusCode !== undefined
            ? { statusCode: failure.statusCode }
            : {}),
        }
      : { stopReason: "end" };
  }

  /**
   * Classify a provider failure this run saw, with the structured evidence
   * {@link noteProviderFailure} kept: a refusal or the API's model-not-found
   * answer decides the classification, not its prose, and so does the status.
   */
  private providerFailureFacts(
    errorMessage: string,
    statusCode: number | undefined,
  ): { errorInfo: ProviderErrorInfo; failure: RunFailureFacts } {
    const refusal = this.pendingProviderError?.refusal;
    // This account cannot run the id the query executed.
    const modelNotFound =
      this.pendingProviderError !== undefined &&
      claudeModelNotFound(this.pendingProviderError);
    const errorInfo = analyzeProviderError(errorMessage, {
      provider: "anthropic",
      model: this.modelId,
      ...(refusal
        ? {
            structuredRefusal: true,
            ...(refusal.category !== undefined
              ? { refusalCategory: refusal.category }
              : {}),
          }
        : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(modelNotFound ? { modelUnavailable: true } : {}),
      // A credential profile is a CLI OAuth login with inherited
      // credential variables scrubbed; otherwise an API key may answer.
      authMode: this.credentialProfileId ? "subscription" : "unknown",
    });
    return {
      errorInfo,
      failure: runFailureFacts(
        errorInfo,
        this.queryModelId !== undefined
          ? { executingModelId: this.queryModelId }
          : {},
      ),
    };
  }

  /**
   * Note the failure a compaction's non-result frame states (a synthetic
   * assistant error, a refusal) as a turn notes it, without replaying the
   * frame. History the boundary preserved is not this compaction's: the CLI
   * replays `preserved_messages` after the boundary under their own uuids, and
   * an old refusal or model error among them is no evidence now. A new frame
   * after the boundary still counts.
   */
  private noteCompactionFrameFailure(
    message: import("./sdkSeam.ts").ClaudeSdkMessage,
    boundary: CompactBoundary | undefined,
  ): void {
    if (message.type === "result") return;
    const uuid = (message as { uuid?: unknown }).uuid;
    if (typeof uuid === "string" && boundary?.preserved?.includes(uuid)) return;
    const failure = frameProviderFailure(message);
    if (failure) this.noteProviderFailure(failure);
  }

  /**
   * The provider failure a compaction's `result` reported, as the typed error
   * `/compact` keeps the facts of; undefined when it reported none.
   */
  private compactionProviderError(): HostCommandProviderError | undefined {
    const pending = this.pendingProviderError;
    if (!pending) return undefined;
    const message = providerFailureMessage(pending);
    return new HostCommandProviderError(
      message,
      this.providerFailureFacts(message, pending.statusCode).failure,
    );
  }

  /** Commit the live turn and broadcast the turn-end envelopes (idempotent). */
  private finishTurn(result: {
    stopReason: "end" | "error" | "aborted";
    errorMessage?: string;
    statusCode?: number;
    /** PA refused the turn before any provider call (`localPolicyRunFailure`). */
    localPolicy?: true;
  }): void {
    if (!this.running && !this.liveTurn) return;
    const errorMessage =
      result.stopReason === "error" ? result.errorMessage : undefined;
    // A local refusal is never classified from its text: it carries its own
    // facts and no provider error info.
    const localFailure =
      errorMessage && result.localPolicy ? localPolicyRunFailure() : undefined;
    const provider =
      errorMessage && !localFailure
        ? this.providerFailureFacts(errorMessage, result.statusCode)
        : undefined;
    const errorInfo = provider?.errorInfo;
    const failure = localFailure ?? provider?.failure;
    // The runtime receives the structured failure before viewers see the end.
    if (errorMessage && failure)
      this.adapterEvents.runFailing(errorMessage, failure);
    // A run that ends — failed, stopped or with a steer the turn never read —
    // took nothing more: whatever is still queued goes back to its sender.
    void this.withdrawPendingSteers();
    this.running = false;
    // Every result of this turn has reported by now; what is left never joins.
    this.cardPayloads.clear();
    const id = this.liveTurnId;
    const turn = this.liveTurn;
    const aborted = result.stopReason === "aborted";
    if (turn) {
      turn.streaming = false;
      if (errorMessage) {
        turn.error = errorMessage;
        // The interrupted provider turn may have emitted no content. Keep a
        // bounded, truthful marker in the durable timeline so a reload does
        // not show the user's prompt with no explanation.
        if (turn.blocks.length === 0)
          turn.blocks.push({ kind: "text", text: errorMessage.slice(0, 500) });
      }
      if (aborted) turn.stopReason = "aborted";
    }
    this.liveTurn = undefined;
    this.liveTurnId = undefined;
    this.activeTurnEpochKey = undefined;
    this.turnPromptWaiting = undefined;
    this.abortingTurn = false;
    const usage = perTurnUsage(this.turnStartTotals, this.cumulative, {
      ...(this.contextTokens !== undefined
        ? { tokens: this.contextTokens }
        : {}),
      window: this.modelOption().contextWindow,
    });
    this.turnStartTotals = undefined;
    if (id) {
      this.broadcast({
        type: "assistantEnd",
        sessionId: this.id,
        id,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        ...(errorInfo !== undefined ? { errorInfo } : {}),
        ...(aborted ? { aborted: true } : {}),
      });
      this.adapterEvents.messageCompleted(id, {
        model: this.modelId,
        ...(usage ? { usage } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(failure ? { failure } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(this.pendingNativeMessageId
          ? { providerMessageId: this.pendingNativeMessageId }
          : {}),
      });
    }
    this.pendingNativeMessageId = undefined;
    // Read before the reset: the entry is the flag's only durable record.
    const nativeResponse = this.skillTurnNativeResponse;
    this.resetSkillTurnState();
    if (turn) this.appendAssistantTurn(turn, usage, nativeResponse);
    this.updatedAt = Date.now();
    // No post-turn `history` broadcast: turn completion + reconnect are covered
    // by the runtime's durable entryAppended deltas + snapshot timeline.
    this.broadcastState();
    this.broadcastContextInfo(true);
    this.onPersist();
    this.onChange();
    this.turnCompletion?.resolve(undefined);
    this.turnCompletion = undefined;
    this.providerTurnRelease?.();
    this.providerTurnRelease = undefined;
    this.providerTurnEpochKey = undefined;
    this.residency.arm();
    this.reachTurnBoundary();
  }

  /**
   * A turn of any kind ended on a retained host: a Stop-all reserved for it
   * closes the host now, otherwise it closes once it holds no work. Every turn
   * end passes here — a reservation written while a synthetic turn ran has
   * no other boundary to wait for.
   */
  private reachTurnBoundary(): void {
    if (!this.retainedEpochKey) return;
    if (
      claudeBackgroundWorkBackend.stopAllWasRequested(
        this.id,
        this.retainedEpochKey,
      )
    )
      void backgroundWorkSupervisor.closeStopAllHost(
        this.id,
        this.retainedEpochKey,
        "background Stop-all reached the provider turn boundary",
      );
    else this.scheduleQuietCloseIfEmpty(this.retainedEpochKey);
  }

  /* ----------------------------- slash commands ---------------------------- */
  // Synthetic tool turns let connection-level slash commands (e.g. /commit) run
  // against this session and render through the normal tool / commit-card UI —
  // the same host surface every harness exposes, so the dispatch in connection.ts
  // is harness-independent.

  /** Where this session's host-command turns are shown (`sessionKit/hostCommandTurn.ts`). */
  private get hostCommandTarget(): HostCommandTurnTarget {
    return {
      sessionId: this.id,
      broadcast: (message) => this.broadcast(message),
      adapterEvents: this.adapterEvents,
    };
  }

  /** Open a synthetic assistant turn carrying a single in-progress tool block. */
  beginSyntheticTool(
    name: string,
    args: unknown,
  ): { assistantId: string; toolId: string } {
    assertAccountRecoveryAdmission(this.sessionId);
    this.assertNotDisposed();
    if (this.running)
      throw new SessionBusyError(
        this.id,
        "Cannot run a slash command while Claude is streaming.",
      );
    // Synchronous admission cannot wait in the admission queue.
    if (this.admission.busy || this.accountSwitches > 0)
      throw new SessionBusyError(
        this.id,
        "Cannot run a slash command while the session's model, effort or account changes or a turn is being admitted.",
      );
    this.turnCounter += 1;
    this.running = true;
    this.syntheticTurn = true;
    const assistantId = `cssyn-${this.turnCounter}`;
    const toolId = `slash-${Date.now()}-${this.turnCounter}`;
    this.liveTurnId = assistantId;
    this.liveTurn = hostCommandTurn(assistantId, toolId, name, args);
    this.updatedAt = Date.now();
    openHostCommandTurn(this.hostCommandTarget, this.liveTurn);
    this.broadcastState();
    return { assistantId, toolId };
  }

  /** Stream progress text into the in-flight synthetic tool block. */
  updateSyntheticTool(output: string): void {
    if (!this.liveTurn || !this.liveTurnId) return;
    const block = this.liveTurn.blocks.find((b) => b.kind === "tool");
    if (!block || block.kind !== "tool") return;
    updateHostCommandTool(
      this.hostCommandTarget,
      this.liveTurn,
      block.toolId,
      output,
    );
  }

  /** Minimal session context the commit workflow needs (normalized-timeline duck). */
  commitWorkflowContext(): { sessionManager: unknown; cwd?: string } {
    return {
      sessionManager: buildCommitSessionManager(() => this.timelineEntries()),
      cwd: this.cwd,
    };
  }

  discardSyntheticTool(): void {
    if (!this.liveTurn || !this.liveTurnId) return;
    discardHostCommandTurn(this.hostCommandTarget, this.liveTurn);
    this.discardSyntheticTurn();
  }

  /** Finish a synthetic tool turn with plain tool output. */
  finishSyntheticTool(
    toolId: string,
    output: string,
    isError = false,
    failure?: RunFailureFacts,
  ): void {
    const turn = this.liveTurn;
    if (!turn || !this.liveTurnId) return;
    finishHostCommandTool(
      this.hostCommandTarget,
      turn,
      toolId,
      output,
      isError,
      failure,
    );
    this.commitSyntheticTurn(turn);
  }

  /**
   * Finish a synthetic turn with a rich host-command card (the same blocks pi
   * emits), so the result is visible regardless of the chat's "show tools"
   * setting; the card is the turn's durable entry.
   */
  finishSyntheticCard(result: HostCommandResult): void {
    const turn = this.liveTurn;
    if (!turn || !this.liveTurnId) return;
    const hostCommand = finishHostCommandCard(
      this.hostCommandTarget,
      turn,
      result,
    );
    this.commitSyntheticTurn(turn, hostCommand);
  }

  /**
   * The {@link SyntheticToolHost} compaction step for this harness: the CLI owns
   * this session's context, so we drive ITS manual compaction by sending the
   * literal `/compact` command as the turn's user message. The CLI handles it
   * locally (no model turn runs; verified live), summarizes the transcript in the
   * resumed session file and reports a `compact_boundary` system message; the
   * summary text itself only reaches us through the `PostCompact` hook.
   *
   * Deliberately NOT routed through `handleSdkMessage`: after the boundary the CLI
   * REPLAYS the preserved messages as ordinary user/assistant messages, which
   * would otherwise be appended to the transcript a second time. Only the boundary,
   * the captured session id and the run's usage are taken from this stream.
   */
  async compactContext(
    customInstructions?: string,
  ): Promise<HostCompactionOutcome> {
    if (!this.providerSessionId)
      return {
        kind: "skipped",
        reason: "Nothing to compact yet — this session has no Claude history.",
      };
    if (
      this.activeQuery &&
      this.inputQueue &&
      this.retainedEpochKey === this.queryEpochKey
    )
      return this.compactRetainedQuery(customInstructions);

    let summary: string | undefined;
    let boundary: CompactBoundary | undefined;
    // The CLI's own answer when it declines (e.g. "Not enough messages to
    // compact."), reported as the run result rather than an error.
    let resultText: string | undefined;

    const abortController = new AbortController();
    this.abortController = abortController;
    this.abortingTurn = false;
    // Only this compaction's own result may fail it.
    this.resetTurnFailureState();
    try {
      await this.seamFactory();
      // The same per-account resolution as a turn; a refusal here (the listing
      // changed after `/compact`'s own check) reaches its catch typed.
      const sdkModelId = await this.resolveSessionModel();
      // A standalone compaction is its own query epoch, so its usage rebases onto
      // the session rather than onto whatever the previous epoch had reported.
      this.beginUsageEpoch(await this.savedProviderTotals());
      const query = await openHostedClaudeQuery({
        prompt: promptIterable(
          `/compact${customInstructions ? ` ${customInstructions}` : ""}`,
        ),
        spec: claudeQueryOpenSpec({
          sessionId: this.id,
          cwd: this.cwd,
          modelId: this.modelId,
          sdkModelId,
          thinkingLevel: this.thinkingLevel,
          providerSessionId: this.providerSessionId,
          mountToolServer: false,
          // Compaction is a CLI-local summarization pass, not an agent turn.
          // Carry the frozen list through option construction for continuity,
          // but explicitly suppress every native/system tool and library
          // plugin; there is nothing to invoke and no runtime to recreate.
          nativeTools: [],
          disableTools: true,
          agentType: this.agentType,
          promptConditions: this.promptConditions(),
          frozenSkillNames: this.frozenSkillNames(),
          // The same prompt the session's turns carry, or the cached prefix
          // would move.
          agent: sessionAgent(this.id),
          ...(this.additionalSystemPrompt
            ? { additionalSystemPrompt: this.additionalSystemPrompt }
            : {}),
          // Its summary only reaches us through the `PostCompact` hook.
          captureCompactSummary: true,
          env: this.credentialProfileId
            ? { profile: claudeProfileRuntime(this.credentialProfileId) }
            : {},
          ...this.compactionWindowStart(),
        }),
        signal: abortController.signal,
        onCompactSummary: (captured) => {
          summary = captured;
        },
        ...(this.credentialProfileId
          ? { credentialProfileId: this.credentialProfileId }
          : {}),
      });
      this.activeQuery = query;
      this.queryModelId = sdkModelId;
      try {
        for await (const message of query) {
          const sessionId = captureSessionId(message);
          if (sessionId) this.providerSessionId = sessionId;
          const meta = compactBoundaryMetadata(message);
          if (meta) boundary = meta;
          this.noteCompactionFrameFailure(message, boundary);
          if (message.type === "result") {
            // Keep session-cumulative usage honest: summarizing costs tokens.
            this.handleSdkMessage(message);
            resultText =
              "result" in message && typeof message.result === "string"
                ? message.result.trim()
                : undefined;
          }
        }
      } catch (error) {
        // What the iterator throws after an error result is the SDK's generic
        // wrapper around that same failure; the result's facts decide.
        if (abortController.signal.aborted || this.abortingTurn) throw error;
        throw this.compactionProviderError() ?? error;
      }
    } finally {
      this.activeQuery = undefined;
      this.abortController = undefined;
    }

    if (abortController.signal.aborted || this.abortingTurn)
      throw new HostCommandRefusalError("Compaction was stopped.");
    // An error result the iterator did not also throw for.
    const failed = this.compactionProviderError();
    if (failed) throw failed;
    if (!boundary) {
      return {
        kind: "skipped",
        reason: resultText || "Claude did not compact this session.",
      };
    }
    // The post-compaction context size is authoritative and immediately visible;
    // the next request's `message_start` would otherwise be the first correction.
    if (boundary.post !== undefined) {
      this.contextTokens = boundary.post;
      this.broadcastContextInfo(true);
    }
    return {
      kind: "compacted",
      summary:
        summary?.trim() ||
        "Claude compacted this conversation. It did not report the summary text.",
      tokensBefore: boundary.pre,
      ...(boundary.post !== undefined ? { tokensAfter: boundary.post } : {}),
      ...(boundary.firstKept ? { firstKeptEntryId: boundary.firstKept } : {}),
    };
  }

  /**
   * The {@link SyntheticToolHost} clear step for this harness. The CLI owns this
   * session's context and reaches it through the resume id, so forgetting that
   * id IS the clear: the next turn opens a fresh provider session with the same
   * options (system prompt, frozen skills, tools), while the transcript we own
   * keeps every message. The old CLI session file is left alone.
   *
   * A retained query holds the conversation open in a live process, so it has to
   * go first — and only the supervisor may decide that, since background work
   * running under that host would lose its home.
   */
  async clearContext(): Promise<HostClearOutcome> {
    if (this.compactOperationEpochKey)
      throw new Error("Claude compaction is running; clear after it finishes.");
    if (!this.providerSessionId)
      return {
        kind: "skipped",
        reason: "Nothing to clear — this session has no Claude context yet.",
      };
    const retained = this.retainedEpochKey;
    if (retained) {
      const closed = await backgroundWorkSupervisor.closeIdleHost(
        this.id,
        retained,
        "the session's context was cleared",
      );
      if (!closed)
        throw new Error(
          "Background work still holds this session's Claude host. Stop it, then clear.",
        );
    }
    const tokensBefore = this.contextTokens;
    this.providerSessionId = undefined;
    this.contextTokens = undefined;
    // Persisted immediately: a record that still carried the resume id would
    // hand the cleared context straight back after a restart.
    this.onPersist();
    this.broadcastContextInfo(true);
    return {
      kind: "cleared",
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    };
  }

  private async compactRetainedQuery(
    customInstructions?: string,
  ): Promise<HostCompactionOutcome> {
    if (!this.inputQueue)
      return {
        kind: "skipped",
        reason: "The retained Claude host is unavailable.",
      };
    if (this.compactOperationEpochKey)
      throw new HostCommandRefusalError(
        "Claude compaction is already running.",
      );
    if (this.skillSubmission)
      throw new HostCommandRefusalError(
        "A skill command is being sent to Claude; compact after it starts.",
      );
    if (this.providerResultBlocksCompact)
      throw new HostCommandRefusalError(
        "Claude is still settling an interrupted background turn; compact after it finishes.",
      );
    const epochKey = this.queryEpochKey;
    if (!epochKey)
      return {
        kind: "skipped",
        reason: "The retained Claude host has no owning query epoch.",
      };
    this.cancelQuietClose();
    // Reserve compaction before waiting for Stop: its acknowledgement may
    // otherwise close this now-empty epoch for a pending start-time setting.
    const reservation = {};
    this.compactOperationReservation = reservation;
    this.compactOperationEpochKey = epochKey;
    let operation: CompactOperation | undefined;
    try {
      await this.stopInterruptSent();
      if (
        this.compactOperationReservation !== reservation ||
        this.compactOperationEpochKey !== epochKey ||
        this.queryEpochKey !== epochKey ||
        this.processClosing ||
        !this.inputQueue
      )
        throw new HostCommandRefusalError("Compaction was stopped.");
      if (this.skillSubmission)
        throw new HostCommandRefusalError(
          "A skill command is being sent to Claude; compact after it starts.",
        );
      operation = { completion: deferred<void>() };
      // Only this compaction's own result may fail it.
      this.resetTurnFailureState();
      this.compactOperation = operation;
      this.inputQueue.push(
        sdkUserMessage(
          `/compact${customInstructions ? ` ${customInstructions}` : ""}`,
          [],
        ),
      );
      await operation.completion.promise;
    } finally {
      if (this.compactOperationReservation === reservation) {
        this.compactOperation = undefined;
        this.compactOperationEpochKey = undefined;
        this.compactOperationReservation = undefined;
        this.scheduleQuietCloseIfEmpty(epochKey);
      }
    }
    const boundary = operation.boundary;
    if (!boundary)
      return {
        kind: "skipped",
        reason: operation.resultText || "Claude did not compact this session.",
      };
    if (boundary.post !== undefined) {
      this.contextTokens = boundary.post;
      this.broadcastContextInfo(true);
    }
    return {
      kind: "compacted",
      summary:
        operation.summary?.trim() ||
        "Claude compacted this conversation. It did not report the summary text.",
      tokensBefore: boundary.pre,
      ...(boundary.post !== undefined ? { tokensAfter: boundary.post } : {}),
      ...(boundary.firstKept ? { firstKeptEntryId: boundary.firstKept } : {}),
    };
  }

  private discardSyntheticTurn(): void {
    this.liveTurn = undefined;
    this.liveTurnId = undefined;
    this.syntheticTurn = false;
    this.running = false;
    this.updatedAt = Date.now();
    this.broadcastState();
    this.onPersist();
    this.onChange();
    this.residency.arm();
    this.reachTurnBoundary();
  }

  /**
   * Commit a finished synthetic turn: clear the live turn FIRST (so `snapshot()`
   * doesn't list it twice — once from normalized history, once from `liveMessages()`),
   * then persist + refresh git/workspace state.
   */
  private commitSyntheticTurn(
    turn: DisplayMessage,
    hostCommand?: { name: string; card: HostCommandCard },
  ): void {
    this.liveTurn = undefined;
    this.liveTurnId = undefined;
    this.syntheticTurn = false;
    if (hostCommand)
      this.appendHostCommandEntry(hostCommand.name, hostCommand.card);
    else this.appendAssistantTurn(turn);
    this.running = false;
    this.updatedAt = Date.now();
    // Durable card converges on the runtime path via the adapter's
    // hostCommandResult → the runtime's durable entry; no `history` broadcast.
    this.broadcastState();
    this.onPersist();
    this.onChange();
    this.residency.arm();
    this.reachTurnBoundary();
  }

  /* ------------------------------ SDK messages ----------------------------- */

  /**
   * Record a provider failure seen inside the live turn. The FIRST one wins: the
   * synthetic assistant message names the fault ("monthly spend limit") while the
   * `result` that follows only restates it generically.
   */
  private noteProviderFailure(failure: ProviderFailure): void {
    const pending = this.pendingProviderError;
    if (pending) {
      // A result can supply the HTTP status omitted by its synthetic assistant.
      if (failure.statusCode !== undefined)
        pending.statusCode ??= failure.statusCode;
      if (failure.apiErrorType !== undefined)
        pending.apiErrorType ??= failure.apiErrorType;
      // The refusal's structured notice and its error frame arrive in either
      // order; the turn keeps the first wording and whichever names a category.
      if (failure.refusal) {
        const category = pending.refusal?.category ?? failure.refusal.category;
        pending.refusal = category !== undefined ? { category } : {};
      }
      if (!pending.text.trim() && failure.text.trim())
        pending.text = failure.text;
      return;
    }
    this.pendingProviderError = { ...failure };
  }

  /**
   * Open a usage epoch for a `query()` that is about to start. Every query open
   * must do this, ordinary turn and standalone compaction alike: the
   * epoch base is what the session had billed BEFORE this process reported
   * anything, and a missing one silently attributes the epoch's work to nobody.
   */
  private beginUsageEpoch(carried?: CumulativeUsageTotals): void {
    this.epochUsageBase = { ...this.cumulative };
    this.epochCarriedTotals = carried;
  }

  /**
   * What a query resuming this session will report before it does any work:
   * the totals the CLI saved in the transcript and restores on resume (the
   * SDK: "a resumed or forked session continues from the totals its transcript
   * saved"). Read BEFORE the query starts, when the last entry is the one the
   * CLI is about to load. Unreadable means "nothing carried", the old reading.
   */
  private async savedProviderTotals(): Promise<
    CumulativeUsageTotals | undefined
  > {
    if (!this.providerSessionId) return undefined;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = await lastSavedCostState(
        this.credentialProfileId,
        this.providerSessionId,
      );
    } catch {
      return undefined;
    }
    if (!entry) return undefined;
    const totals = mapResultEpochUsage({
      modelUsage: entry.modelUsage,
    } as unknown as ClaudeResultMessage);
    const cost =
      typeof entry.totalCostUSD === "number" &&
      Number.isFinite(entry.totalCostUSD)
        ? entry.totalCostUSD
        : 0;
    return {
      input: totals.inputTokens ?? 0,
      output: totals.outputTokens ?? 0,
      cacheRead: totals.cacheReadTokens ?? 0,
      cacheWrite: totals.cacheWriteTokens ?? 0,
      cost,
    };
  }

  /**
   * Fold one `result` message's totals into the session's.
   *
   * Per the SDK: `modelUsage`/`total_cost_usd` are "cumulative across turns in
   * streaming-input sessions — each result carries the running total so far, so
   * read the latest result rather than summing across results", and a resumed
   * session "continues from the totals its transcript saved". So a result is
   * the running total for its `query()` epoch, and the session's is that
   * epoch's base plus it, less what the epoch carried over. PA used to ADD each
   * result, which on a retained process (background work keeps one query serving
   * many turns) re-billed every earlier turn of the epoch on every turn: one real
   * session reported 2.45B cache-read tokens where the CLI's own per-request
   * transcript had 143.9M.
   *
   * Magnitude says nothing about which reading applies — a fresh epoch whose one
   * turn costs more than all previous history looks exactly like a running total —
   * so the epoch boundary, not the number, is what decides.
   */
  private applyResultTotals(totals: ClaudeUsage, cost: number): void {
    const reported: CumulativeUsageTotals = {
      input: totals.inputTokens ?? 0,
      output: totals.outputTokens ?? 0,
      cacheRead: totals.cacheReadTokens ?? 0,
      cacheWrite: totals.cacheWriteTokens ?? 0,
      cost,
    };
    // "Crash/startup-error results may carry zeroed usage": a rejected request
    // reports nothing. Rebasing onto its zeroes would erase what this epoch has
    // already billed, so it is not a running total and is ignored.
    if (
      reported.cost === 0 &&
      reported.input +
        reported.output +
        reported.cacheRead +
        reported.cacheWrite ===
        0
    )
      return;
    // A query that reported before its epoch was opened would otherwise be billed
    // from zero and wipe the session's history.
    let base = (this.epochUsageBase ??= { ...this.cumulative });
    // A resumed CLI restored its saved totals, so its running total starts
    // there, not at zero: billed as is, every resume re-bills the session's
    // history. Only a first report that covers the saved totals proves they
    // were restored; one that does not means the CLI started from zero.
    const carried = this.epochCarriedTotals;
    if (carried) {
      this.epochCarriedTotals = undefined;
      if (coversTotals(reported, carried))
        base = this.epochUsageBase = {
          input: base.input - carried.input,
          output: base.output - carried.output,
          cacheRead: base.cacheRead - carried.cacheRead,
          cacheWrite: base.cacheWrite - carried.cacheWrite,
          cost: base.cost - carried.cost,
        };
    }
    this.cumulative = {
      input: base.input + reported.input,
      output: base.output + reported.output,
      cacheRead: base.cacheRead + reported.cacheRead,
      cacheWrite: base.cacheWrite + reported.cacheWrite,
      cost: base.cost + reported.cost,
    };
  }

  private handleSdkMessage(
    message: import("./sdkSeam.ts").ClaudeSdkMessage,
  ): void {
    const sessionId = captureSessionId(message);
    if (sessionId) this.providerSessionId = sessionId;

    switch (message.type) {
      case "stream_event":
        this.handleStreamEvent(message);
        return;
      case "assistant":
        this.handleAssistantMessage(message);
        return;
      case "user":
        this.handleUserMessage(message);
        return;
      case "result": {
        const failure = frameProviderFailure(message);
        if (failure) this.noteProviderFailure(failure);
        // Read the epoch's TRUE per-model running total (summed from
        // `modelUsage`) — NOT the top-level `result.usage`, which is only the
        // final request's snapshot and misses every intermediate tool-loop
        // request and helper/subagent model (see mapResultEpochUsage).
        // The window is the SELECTED model's own; a cumulative report may lead
        // with the model this epoch ran before a switch.
        const meta = mapResultMeta(message, this.modelId);
        this.applyResultTotals(mapResultEpochUsage(message), meta.cost);
        if (meta.contextWindow) this.contextWindowTokens = meta.contextWindow;
        return;
      }
      default: {
        if (
          message.type === "system" &&
          this.handleBackgroundSystemMessage(message)
        )
          return;
        if (
          message.type === "system" &&
          message.subtype === "model_refusal_no_fallback"
        ) {
          // The structured refusal of the open turn; `isTurnTranscriptMessage`
          // keeps a closing epoch's from reaching here while another runs.
          if (this.running && this.liveTurn) {
            const failure = frameProviderFailure(message);
            if (failure) this.noteProviderFailure(failure);
          }
          return;
        }
        if (message.type === "system" && message.subtype === "api_retry") {
          // Only the run's observed progress hears it: the transcript gains
          // nothing, and a retry that recovers stays invisible afterwards.
          this.adapterEvents.providerRetry({
            attempt: message.attempt,
            maxAttempts: message.max_retries,
            delayMs: message.retry_delay_ms,
            ...(message.error_status !== null
              ? { status: message.error_status }
              : {}),
          });
          return;
        }
        // The CLI compacted this session's context on its own (threshold/overflow)
        // in the middle of a turn. Nothing in the transcript changes on our side,
        // but the memory system and the context reading must follow it.
        const boundary = compactBoundaryMetadata(message);
        if (boundary) this.handleAutoCompaction(boundary);
        return;
      }
    }
  }

  private handleBackgroundSystemMessage(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "system" }
    >,
  ): boolean {
    const epochKey = this.queryEpochKey;
    if (!epochKey) return false;
    switch (message.subtype) {
      case "background_tasks_changed":
        this.replaceProviderMembership(
          epochKey,
          message.tasks.map((task) => ({
            taskId: task.task_id,
            taskType: task.task_type,
            description: task.description,
          })),
        );
        // This level signal precedes task_started and carries no tool_use_id.
        // Do not manufacture an observed row from it. Missing bound ids settle
        // only after quiet grace, giving the terminal notification precedence.
        this.scheduleQuietCloseIfEmpty(epochKey);
        return true;
      case "task_started": {
        if (
          claudeBackgroundWorkBackend.providerTaskWasCompleted(
            this.id,
            epochKey,
            message.task_id,
          )
        )
          return true;
        let itemId = claudeBackgroundWorkBackend.bindProviderTask(
          this.id,
          epochKey,
          message.task_id,
          message.tool_use_id,
        );
        if (!itemId) {
          const announced = claudeBackgroundWorkBackend.announcedTask(
            this.id,
            epochKey,
            message.task_id,
          );
          const taskType = message.task_type ?? announced?.taskType;
          if (!taskType || (!announced && !isGovernedClaudeTaskType(taskType)))
            return true;
          itemId = this.observeProviderTask(epochKey, {
            taskId: message.task_id,
            taskType,
            description: message.description,
          });
        }
        if (itemId)
          backgroundWorkSupervisor.providerBound({
            itemId,
            providerTaskId: message.task_id,
            ...(message.task_type
              ? { providerTaskType: message.task_type }
              : {}),
          });
        return true;
      }
      case "task_updated":
        // A delta may precede the terminal notification. Keep it as ordering
        // evidence only; task_notification supplies the terminal outcome.
        return true;
      case "task_notification": {
        if (
          claudeBackgroundWorkBackend.providerTaskWasCompleted(
            this.id,
            epochKey,
            message.task_id,
          )
        ) {
          this.missingProviderTasks.delete(message.task_id);
          this.scheduleQuietCloseIfEmpty(epochKey);
          return true;
        }
        let itemId = claudeBackgroundWorkBackend.itemForProviderTask(
          this.id,
          epochKey,
          message.task_id,
        );
        if (!itemId && message.tool_use_id) {
          itemId = claudeBackgroundWorkBackend.bindProviderTask(
            this.id,
            epochKey,
            message.task_id,
            message.tool_use_id,
          );
          if (itemId)
            backgroundWorkSupervisor.providerBound({
              itemId,
              providerTaskId: message.task_id,
            });
        }
        if (!itemId) {
          const announced = claudeBackgroundWorkBackend.announcedTask(
            this.id,
            epochKey,
            message.task_id,
          );
          if (!announced) return true;
          itemId = this.observeProviderTask(epochKey, {
            taskId: message.task_id,
            taskType: announced.taskType,
            description: announced.description,
          });
        }
        if (!itemId) return true;
        this.missingProviderTasks.delete(message.task_id);
        claudeBackgroundWorkBackend.noteItemReported(
          this.id,
          epochKey,
          itemId,
          this.running,
        );
        const summary = [
          message.summary.trim(),
          message.output_file ? "Claude reported separate task output." : "",
        ]
          .filter(Boolean)
          .join(" ")
          .slice(0, 2_000);
        if (message.output_file && !this.capturedTaskOutput.has(itemId)) {
          this.capturedTaskOutput.add(itemId);
          const outputRoot = claudeBackgroundWorkBackend.outputRoot(
            this.id,
            epochKey,
          );
          const evidence = outputRoot
            ? captureTaskOutputArtifact({
                sessionId: this.id,
                outputFile: message.output_file,
                trustedRoot: outputRoot,
                sourceTool: "Claude background task",
              })
            : {
                capturedBytes: 0,
                text: false,
                truncated: false,
                refusalReason: "trusted-output-root-unavailable",
              };
          try {
            const recorded = backgroundWorkStore.recordEvidence({
              itemId,
              eventId: `evidence:${String(message.uuid)}`,
              evidence,
            });
            // recordEvidence deliberately no-ops for a terminal or stale row.
            // Do not leave the generated artifact orphaned in that case.
            if (
              evidence.artifactId &&
              recorded.evidence?.artifactId !== evidence.artifactId
            )
              removeSessionArtifact(this.id, evidence.artifactId);
          } catch {
            // A concurrent terminal transition must not leave an unpinned
            // generated artifact behind.
            if (evidence.artifactId)
              removeSessionArtifact(this.id, evidence.artifactId);
          }
        }
        backgroundWorkSupervisor.completed({
          itemId,
          state: message.status,
          outcomeSummary: summary,
          eventId: String(message.uuid),
        });
        claudeBackgroundWorkBackend.completeItem(this.id, epochKey, itemId);
        this.scheduleQuietCloseIfEmpty(epochKey);
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * React to a compaction the CLI performed by itself: correct the context
   * reading, tell the viewer, and reset the memory session context so the next
   * turn re-injects the `<memory>` snapshot the compaction just dropped (the same
   * consequence the pi harness draws from `compaction_end`). The manual `/compact`
   * path handles its own boundary; it never routes through here.
   */
  private handleAutoCompaction(boundary: CompactBoundary): void {
    if (boundary.post !== undefined) {
      this.contextTokens = boundary.post;
      this.broadcastContextInfo(true);
    }
    // No `notice`: automatic compaction is session state, and the corrected
    // context reading pushed above IS the session's own surface saying it — the
    // meter drops. An `info` notice would be an announcement to whoever happens
    // to be viewing, which is what `docs/messaging.md` keeps it out of.
    resetMemorySessionContext(this.id);
    // Learn from the real conversation before the summary is all that is left.
    // Single-flight and independent of the reset above, so it can run detached.
    void memoryScheduler.flushBeforeReset(this.id).catch(() => {});
  }

  private handleStreamEvent(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "stream_event" }
    >,
  ): void {
    if (!this.liveTurn || !this.liveTurnId) return;
    const startId = streamMessageStartId(message);
    if (startId) {
      this.streamMessageId = startId;
      this.streamSubIndex = 0;
    }
    // message_start reports the request's input-side tokens up front → live
    // context-size reading before the committed assistant message lands.
    const startUsage = streamMessageStartUsage(message);
    if (startUsage) {
      const ctx = contextSizeFromUsage(startUsage);
      if (ctx > 0) {
        this.contextTokens = ctx;
        this.broadcastContextInfo();
      }
    }
    // Remember a tool block's id keyed by its block index, so later
    // input_json_delta events (which carry no id) attribute to the right tool.
    const toolId = streamToolBlockId(message);
    if (toolId) this.toolIdsByBlock.set(this.blockKey(message), toolId);

    // Text and thinking report themselves as deltas below. Every other stream
    // event is classified for the run's progress, so a tool call's arguments
    // count as output while an empty response's usage and stop metadata only
    // prove the provider is alive.
    const activity = streamActivityKind(message);
    if (activity) this.adapterEvents.providerActivity(activity);
    for (const delta of mapStreamEvent(message)) {
      switch (delta.type) {
        case "text":
          appendText(this.liveTurn.blocks, "text", delta.text);
          this.broadcast({
            type: "textDelta",
            sessionId: this.id,
            id: this.liveTurnId,
            delta: delta.text,
          });
          this.adapterEvents.messageDelta(this.liveTurnId, "text", delta.text);
          this.broadcastContextInfo();
          break;
        case "thinking":
          appendText(this.liveTurn.blocks, "thinking", delta.text);
          this.broadcast({
            type: "thinkingDelta",
            sessionId: this.id,
            id: this.liveTurnId,
            delta: delta.text,
          });
          this.adapterEvents.messageDelta(
            this.liveTurnId,
            "thinking",
            delta.text,
          );
          break;
        case "toolInputDelta": {
          const resolvedId =
            delta.toolCallId || this.toolIdsByBlock.get(this.blockKey(message));
          if (!resolvedId) break;
          // Args stream as they accumulate; the authoritative full args come from
          // the committed assistant message's tool_use input. We broadcast a
          // toolUpdate only when the block is already open.
          const block = this.liveTurn.blocks.find(
            (b) => b.kind === "tool" && b.toolId === resolvedId,
          );
          if (block && block.kind === "tool") {
            this.broadcast({
              type: "toolUpdate",
              sessionId: this.id,
              id: this.liveTurnId,
              toolId: resolvedId,
              output: block.output,
            });
            this.adapterEvents.toolUpdated(resolvedId, block.output);
          }
          break;
        }
        case "toolEnd":
          // Tool completion is driven by the tool_result user message, not here.
          break;
      }
    }
  }

  private blockKey(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "stream_event" }
    >,
  ): string {
    return `${this.streamMessageId ?? String(message.uuid)}#${this.streamSubIndex}:${streamBlockIndex(message)}`;
  }

  private handleAssistantMessage(
    message: Extract<
      import("./sdkSeam.ts").ClaudeSdkMessage,
      { type: "assistant" }
    >,
  ): void {
    if (!this.liveTurn || !this.liveTurnId) return;
    // Provider errors can arrive as assistant messages with a sentinel model
    // such as "<synthetic>". Only reconcile a concrete curated Claude model;
    // feeding an unknown value through the configuration fallback would silently
    // turn it into Sonnet and persist an unintended model switch.
    // An exact version reports its own family: only another family moves it.
    const model = knownClaudeSdkModelAlias(assistantModel(message));
    if (model && model !== knownClaudeSdkModelAlias(this.modelId)) {
      this.modelId = model;
      this.onChange();
    }
    // Each assistant step's usage reports that request's input-side tokens; the
    // last one before `result` is the current context size. Snapshot, don't sum.
    const ctx = contextSizeFromUsage(assistantUsage(message));
    if (ctx > 0) this.contextTokens = ctx;
    // Keep the newest native uuid of this turn as its fork anchor. Each
    // assistant sub-message overwrites the previous one, so what survives to
    // commit is the LAST native message of the turn. A synthetic error message is
    // a real transcript entry, so it anchors like any other and this has to
    // happen before the failure branch returns.
    if (message.uuid) this.pendingNativeMessageId = String(message.uuid);
    // A provider failure arrives as a synthetic assistant message whose text the
    // CLI never streams. Capture it as the turn's error rather than as turn text:
    // visible text belongs to the live-delta path, and this wording is the only
    // statement of WHICH limit or fault was hit.
    // A refusal the model streamed as ordinary text fails the turn too: its
    // words are already live, so only the failure is noted.
    const failure = frameProviderFailure(message);
    if (failure) this.noteProviderFailure(failure);
    if (assistantProviderError(message)) {
      this.streamSubIndex += 1;
      return;
    }
    // The `command` load's confirmation: a native model answer — neither a
    // recognised provider failure nor the CLI's synthetic sentinel, which can
    // arrive without `error` — to a command that expanded.
    if (
      this.skillTurn &&
      !this.skillExpansionError &&
      assistantModel(message) !== SYNTHETIC_MODEL
    ) {
      if (!this.turnPromptWaiting) this.skillTurnNativeResponse = true;
      else if (this.lifecycleFramesEpochKey !== this.activeTurnEpochKey)
        this.skillTurnUnboundResponse = true;
    }
    // Use the committed assistant message ONLY to open tool blocks with full args.
    for (const block of mapAssistantBlocks(message)) {
      if (block.type !== "toolUse") continue;
      if (this.startedTools.has(block.id)) {
        // Already started (e.g. via a prior stream): refresh args authoritatively.
        updateTool(this.liveTurn.blocks, block.id, { args: block.input });
        continue;
      }
      this.startedTools.add(block.id);
      this.liveTurn.blocks.push({
        kind: "tool",
        toolId: block.id,
        name: block.name,
        args: block.input,
        output: "",
        isError: false,
        done: false,
      });
      this.broadcast({
        type: "toolStart",
        sessionId: this.id,
        id: this.liveTurnId,
        toolId: block.id,
        name: block.name,
        args: block.input,
      });
      this.adapterEvents.toolStarted(block.id, block.name, block.input);
    }
    // Advance the sub-message index: the next assistant sub-message (e.g. text
    // following a thinking block) keys on a fresh sub-stream.
    void assistantMessageId(message);
    this.streamSubIndex += 1;
  }

  private handleUserMessage(
    message: Extract<import("./sdkSeam.ts").ClaudeSdkMessage, { type: "user" }>,
  ): void {
    if (!this.liveTurn || !this.liveTurnId) return;
    if (this.skillTurn && !this.skillExpansionError) {
      const stderr = skillExpansionStderr(message);
      if (stderr !== undefined) this.skillExpansionError = stderr;
    }
    if (!isToolResultUserMessage(message)) return;
    for (const result of mapToolResults(message)) {
      const toolBlock = this.liveTurn.blocks.find(
        (block) => block.kind === "tool" && block.toolId === result.toolCallId,
      );
      updateTool(this.liveTurn.blocks, result.toolCallId, {
        output: result.content,
        isError: result.isError,
        done: true,
      });
      this.maybeRelinkQuestionToolCallId(
        result.toolCallId,
        toolBlock?.kind === "tool" ? toolBlock.name : undefined,
        result.content,
      );
      const envelope = {
        type: "toolEnd" as const,
        sessionId: this.id,
        id: this.liveTurnId,
        toolId: result.toolCallId,
        output: result.content,
        isError: result.isError,
      };
      this.broadcast(envelope);
      // Only the runtime gets the payload: it projects it to viewers. The
      // committed timeline (`appendAssistantTurn`) never stores it.
      const cardPayload = this.cardPayloads.take(result.toolCallId);
      this.adapterEvents.toolCompleted(
        cardPayload !== undefined ? { ...envelope, cardPayload } : envelope,
      );
    }
  }

  private repairQuestionToolCallIdsFromTimeline(): void {
    const toolNames = new Map<string, string>();
    for (const entry of this.committed) {
      if (entry.type === "command.result") continue;
      if (entry.role === "assistant") {
        for (const block of entry.content) {
          if (block.type === "toolCall")
            toolNames.set(block.toolCallId, block.name);
        }
      } else if (entry.role === "toolResult") {
        this.maybeRelinkQuestionToolCallId(
          entry.toolCallId,
          toolNames.get(entry.toolCallId),
          textFromContent(entry.content),
        );
      }
    }
  }

  private maybeRelinkQuestionToolCallId(
    toolCallId: string,
    toolName: string | undefined,
    output: string,
  ): void {
    if (normalizedToolName(toolName) !== "ask_questions") return;
    const requestId = questionRequestIdFromToolResult(output);
    if (!requestId) return;
    relinkAgentQuestionToolCallId(this.id, requestId, toolCallId);
  }

  /* -------------------------------- naming --------------------------------- */

  setTitle(title: string): void {
    const trimmed = title.trim();
    if (!trimmed) return;
    this.autoNameTried = true;
    this.forkAutoRenamePending = false;
    this.titleGenerationPending = false;
    this.title = trimmed;
    this.updatedAt = Date.now();
    this.onPersist();
    this.onChange();
  }

  private beginAutoName(
    prompt: string,
    attachments: PromptAttachment[],
  ): SessionNamingSettings | undefined {
    if (this.autoNameTried || !prompt.trim()) return undefined;
    this.autoNameTried = true;
    this.forkAutoRenamePending = false;
    const settings = getSettings().sessionNaming;
    // Forks keep their recognizable inherited title while it is refreshed. A
    // genuinely new session has no identity to preserve, so it gets the one
    // honest placeholder rather than the provider default. With naming disabled
    // there is no async phase, so settle directly on the deterministic fallback.
    if (!this.forkOrigin)
      this.title = settings.enabled
        ? UNLABELED_SESSION_TITLE
        : fallbackSessionTitle(prompt, attachments);
    this.titleGenerationPending = settings.enabled;
    return settings.enabled ? settings : undefined;
  }

  private async autoName(
    prompt: string,
    attachments: PromptAttachment[],
    settings: SessionNamingSettings,
  ): Promise<void> {
    const expectedTitle = this.title;
    let titleChanged = false;
    try {
      const title = await generateSessionTitle(prompt, settings, {
        parentSessionId: this.id,
        attachments,
      });
      // A manual rename spends the pending state and must win a race with the
      // naming agent, including when the user chose the placeholder text itself.
      if (!this.titleGenerationPending || this.title !== expectedTitle) return;
      this.title = title ?? fallbackSessionTitle(prompt, attachments);
      this.updatedAt = Date.now();
      titleChanged = true;
    } catch (err) {
      console.warn(
        "Failed to auto-name Claude SDK session:",
        err instanceof Error ? err.message : String(err),
      );
      if (this.titleGenerationPending && this.title === expectedTitle) {
        this.title = fallbackSessionTitle(prompt, attachments);
        this.updatedAt = Date.now();
        titleChanged = true;
      }
    } finally {
      const pendingChanged = this.titleGenerationPending;
      this.titleGenerationPending = false;
      if (titleChanged) this.onPersist();
      if (titleChanged || pendingChanged) this.onChange();
    }
  }

  /* --------------------------------- list ---------------------------------- */

  /**
   * `approvals` and `taskChoices` are the per-list-build sets of
   * approval-blocked and Task-pick-blocked sessions. They are parameters rather
   * than lookups because both stores are FILE reads: asking them per row would
   * re-read and re-parse a store for every SDK session of every broadcast (see
   * `sessions.ts`'s one-pass contract).
   */
  listItem(
    readAt: number,
    approvals?: Set<string>,
    taskChoices?: Set<string>,
  ): import("../sessions.ts").InternalSessionListItem {
    const approvalBlocked = approvals
      ? approvals.has(this.id)
      : hasPendingApproval(this.id);
    const taskChoiceBlocked = taskChoices
      ? taskChoices.has(this.id)
      : hasChoosingTaskCard(this.id);
    const attention = hasPendingAgentQuestion(this.id)
      ? "question"
      : approvalBlocked
        ? "approval"
        : taskChoiceBlocked
          ? "task-choice"
          : undefined;
    const runStartedAt = this.running
      ? sessionRunStartedAt(this.id)
      : undefined;
    return {
      id: this.id,
      file: this.id,
      harness: this.harness,
      agentType: this.agentType,
      title: this.title,
      ...(this.titleGenerationPending ? { titleGenerationPending: true } : {}),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messageCount: this.messageCount(),
      model: this.modelOption(),
      thinkingLevel: this.thinkingLevel,
      isStreaming: this.running,
      ...(runStartedAt !== undefined ? { runStartedAt } : {}),
      awaitingInput: Boolean(attention),
      ...(attention ? { attention } : {}),
      unread: this.updatedAt > readAt,
      ...(this.forkOrigin ? { forkOrigin: this.forkOrigin } : {}),
      ...(this.forkAutoRenamePending ? { forkAutoRenamePending: true } : {}),
    };
  }

  toRecord(): ClaudeSdkRecord {
    return { ...this.toRecordMeta(), entries: this.timelineEntries() };
  }

  /** {@link toRecord} without the timeline: what a persist writes whole. */
  toRecordMeta(): ClaudeSdkRecordMeta {
    return {
      id: this.id,
      title: this.title,
      ...(this.providerSessionId !== undefined
        ? { providerSessionId: this.providerSessionId }
        : {}),
      ...(this.forkOrigin ? { forkOrigin: this.forkOrigin } : {}),
      ...(this.forkAutoRenamePending ? { forkAutoRenamePending: true } : {}),
      modelId: this.modelId,
      thinkingLevel: this.thinkingLevel,
      mode: this.mode,
      agentType: this.agentType,
      ...(this.additionalSystemPrompt
        ? { additionalSystemPrompt: this.additionalSystemPrompt }
        : {}),
      ...(this.persistCwd || this.cwd !== CWD ? { cwd: this.cwd } : {}),
      ...(this.credentialProfileId
        ? { credentialProfileId: this.credentialProfileId }
        : {}),
      usage: {
        ...this.cumulative,
        ...(this.contextTokens !== undefined
          ? { contextTokens: this.contextTokens }
          : {}),
        ...(this.contextWindowTokens !== undefined
          ? { contextWindow: this.contextWindowTokens }
          : {}),
      },
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cardPayloads.clear();
    this.residency.close();
    // Nothing waits on admission past disposal; each waiter finds it disposed.
    this.cancelWaitingPrompts();
    this.admission.close();
    this.abortController?.abort();
    if (this.retainedEpochKey && !backgroundWorkSupervisor.isDraining)
      backgroundWorkSupervisor.hostLost(
        this.id,
        this.retainedEpochKey,
        "the retained Claude session was disposed",
      );
    void this.closeProcess("the Claude session was disposed");
    this.providerTurnRelease?.();
    this.providerTurnRelease = undefined;
    this.providerTurnEpochKey = undefined;
    this.cancelQuietClose();
    void this.toolServer?.close();
    this.toolServer = undefined;
    this.unregisterSessionHooks?.();
    this.unregisterSessionHooks = undefined;
    this.unregisterHostedSession();
    closeToolGroupSession(this.id);
    this.unsubscribeQuestions();
    this.unsubscribeApprovals();
    this.unsubscribeTaskChoices();
    this.adapterEvents.clear();
    this.residency.clearViewers();
  }
}

function normalizeThinkingLevel(level: string | undefined): ThinkingLevel {
  switch (level) {
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return level;
    default:
      return "medium";
  }
}

function sdkUserMessage(
  text: string,
  images: ImageContentLike[],
): ClaudeSdkUserMessage {
  const content =
    images.length === 0
      ? text
      : [
          ...images.map((image) => ({
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: image.mimeType,
              data: image.data,
            },
          })),
          { type: "text" as const, text },
        ];
  return {
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content },
  } as unknown as ClaudeSdkUserMessage;
}

/** A turn's own prompt entry, as `#promptRaw` names it; steers add a uuid. */
const TURN_PROMPT_ENTRY_ID = /^csu-\d+$/;

/** The CLI's sentinel model id on messages it wrote itself, not the model. */
const SYNTHETIC_MODEL = "<synthetic>";

/**
 * The stderr of a failed skill expansion: the CLI replays it as a user message
 * (`isReplay`) wrapped in `<local-command-stderr>`, then ends with a clean
 * 0-turn result. Bounded, like any other turn error.
 */
function skillExpansionStderr(
  message: Extract<import("./sdkSeam.ts").ClaudeSdkMessage, { type: "user" }>,
): string | undefined {
  if ((message as { isReplay?: unknown }).isReplay !== true) return undefined;
  const content = (message.message as { content?: unknown }).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((block) =>
              (block as { type?: unknown }).type === "text"
                ? String((block as { text?: unknown }).text ?? "")
                : "",
            )
            .join("")
        : "";
  const match =
    /<local-command-stderr>([\s\S]*?)(?:<\/local-command-stderr>|$)/.exec(text);
  if (!match) return undefined;
  return (match[1]!.trim() || "The skill command failed to expand.").slice(
    0,
    500,
  );
}

/** A single-prompt iterable used only when no retained process is alive. */
async function* promptIterable(
  text: string,
): AsyncIterable<ClaudeSdkUserMessage> {
  yield sdkUserMessage(text, []);
}

/** Whether a CLI `init` advertises `command_lifecycle` frames. */
function reportsCommandLifecycle(message: ClaudeSdkMessage): boolean {
  const init = message as {
    type?: unknown;
    subtype?: unknown;
    capabilities?: unknown;
  };
  return (
    init.type === "system" &&
    init.subtype === "init" &&
    Array.isArray(init.capabilities) &&
    init.capabilities.includes("msg_lifecycle_v1")
  );
}

/**
 * The input messages a `result` reports consumed: the list, or the single
 * uuid older producers and error results carry instead.
 */
function consumedMessageUuids(message: ClaudeSdkMessage): string[] {
  const m = message as {
    user_message_uuids?: unknown;
    user_message_uuid?: unknown;
  };
  if (Array.isArray(m.user_message_uuids))
    return m.user_message_uuids.filter(
      (uuid): uuid is string => typeof uuid === "string",
    );
  return typeof m.user_message_uuid === "string" ? [m.user_message_uuid] : [];
}

/**
 * A `command_lifecycle` frame, with the uuid of the command it reports the CLI
 * just dequeued. These frames come with the CLI's `msg_lifecycle_v1` capability
 * but are not in the SDK's typed message union, so they are read structurally;
 * the turn's `result` listing the consumed uuids stays the authoritative record
 * when one is missing.
 */
function commandLifecycle(
  message: ClaudeSdkMessage,
): { started: string | undefined } | undefined {
  const frame = message as {
    type?: unknown;
    state?: unknown;
    command_uuid?: unknown;
  };
  if (frame.type !== "command_lifecycle") return undefined;
  return {
    started:
      frame.state === "started" && typeof frame.command_uuid === "string"
        ? frame.command_uuid
        : undefined,
  };
}

/**
 * Ask the CLI to drop one queued message: `true` only when it confirms the
 * drop, within {@link STEER_CANCEL_TIMEOUT_MS}. No method, a failure, a
 * refusal or silence are all "cannot say".
 */
async function dropQueuedMessage(
  query: ClaudeQuery | undefined,
  uuid: string,
): Promise<boolean> {
  const cancel = query?.cancelAsyncMessage?.(uuid);
  if (!cancel) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), STEER_CANCEL_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      cancel.then(
        (dropped) => dropped === true,
        () => false,
      ),
      silence,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Whether a running total has reached every field of an earlier one. */
function coversTotals(
  total: CumulativeUsageTotals,
  earlier: CumulativeUsageTotals,
): boolean {
  return (
    total.input >= earlier.input &&
    total.output >= earlier.output &&
    total.cacheRead >= earlier.cacheRead &&
    total.cacheWrite >= earlier.cacheWrite &&
    total.cost >= earlier.cost - 1e-9
  );
}

function isClaudeTurnStart(message: ClaudeSdkMessage): boolean {
  return (
    message.type === "system" &&
    message.subtype === "session_state_changed" &&
    message.state === "running"
  );
}

/**
 * The command a governed tool call carries: Bash's `command`, a Monitor's
 * `command`, or the Monitor's WebSocket URL when it watches a socket instead.
 */
function toolInputCommand(
  toolInput: Record<string, unknown>,
): string | undefined {
  if (typeof toolInput.command === "string" && toolInput.command.trim())
    return toolInput.command;
  const ws = toolInput.ws;
  if (
    ws &&
    typeof ws === "object" &&
    typeof (ws as { url?: unknown }).url === "string"
  )
    return (ws as { url: string }).url;
  return undefined;
}

function isGovernedClaudeTaskType(taskType: string): boolean {
  const normalized = taskType.toLowerCase();
  return (
    normalized.includes("shell") ||
    normalized.includes("bash") ||
    normalized.includes("monitor")
  );
}

function isTerminalBackgroundState(state: string): boolean {
  return ["completed", "failed", "not-started", "stopped", "lost"].includes(
    state,
  );
}

async function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
    timer.unref?.();
  });
  const settled = promise.then(
    () => true as const,
    () => true as const,
  );
  try {
    return await Promise.race([settled, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function terminalStateFromProviderStatus(
  status: string,
): "completed" | "failed" | "stopped" | undefined {
  switch (status.toLowerCase()) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
    case "killed":
      return "stopped";
    default:
      return undefined;
  }
}

/**
 * A message that writes a turn's transcript or outcome: its stream, its
 * assistant and tool-result messages, its result, and a retry of its request.
 */
function isTurnTranscriptMessage(
  message: import("./sdkSeam.ts").ClaudeSdkMessage,
): boolean {
  return (
    message.type === "stream_event" ||
    message.type === "assistant" ||
    message.type === "user" ||
    message.type === "result" ||
    (message.type === "system" &&
      (message.subtype === "api_retry" ||
        message.subtype === "model_refusal_no_fallback"))
  );
}

/**
 * What a Claude stream event says about the run, for live progress only; text
 * and thinking deltas are reported as deltas and answer undefined here.
 */
function streamActivityKind(
  message: Extract<
    import("./sdkSeam.ts").ClaudeSdkMessage,
    { type: "stream_event" }
  >,
): ProviderActivityKind | undefined {
  const event = (
    message as {
      event?: {
        type?: string;
        delta?: { type?: string; partial_json?: string };
        content_block?: { type?: string };
      };
    }
  ).event;
  switch (event?.type) {
    case "message_start":
      return "response";
    case "content_block_start":
      return event.content_block?.type === "tool_use" ||
        event.content_block?.type === "server_tool_use"
        ? "output"
        : "lifecycle";
    case "content_block_delta":
      switch (event.delta?.type) {
        case "text_delta":
        case "thinking_delta":
          return undefined;
        case "input_json_delta":
          return event.delta.partial_json ? "output" : "lifecycle";
        default:
          return "lifecycle";
      }
    default:
      // message_delta (stop reason, usage), message_stop, content_block_stop,
      // ping: the provider is alive, and nothing was produced.
      return "lifecycle";
  }
}

// The composition root's injection, beside the only opener of live queries:
// the in-process Worker hosts every one, on the SDK seam its session lends.
registerInProcessEngineFactory("claude-sdk", createClaudeHostedEngineFactory());
