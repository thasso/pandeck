/**
 * Per-session live runtime state. Owns the SINGLE run-state authority, the
 * in-memory transient streams, the outward subscriber set, and the ingestion of
 * adapter events into the passive {@link SessionLog}. Run state is
 * runtime-derived and NEVER persisted.
 */
import { randomUUID } from "node:crypto";
import type {
  AgentContentBlock,
  AgentStopReason,
  LazyBlockKind,
  SessionConfig,
  SessionConfigModel,
  SessionSnapshot,
  SnapshotRunState,
  PromptDelivery,
  PromptOrigin,
  RunProgress,
  StreamingEntry,
  StreamingMessageEntry,
  StreamingToolEntry,
} from "@assistant/shared/session";
import type { ContextInfo } from "@assistant/shared";
import type {
  AdapterEvent,
  AgentRunResult,
  PromptableAdapter,
  PromptOptions,
  ProviderRunId,
  RunFailureFacts,
} from "../adapters/contract.ts";
import { isDetachedAdapter } from "../adapters/detached.ts";
import { analyzeProviderError, runFailureFacts } from "../../providerErrors.ts";
import { contextInfoFromSnapshot, type StatsOptions } from "./stats.ts";
import {
  projectForClient,
  projectHostCommandForClient,
  projectProviderNoticeForClient,
  type ClientTimelineEntry,
} from "../log/projection.ts";
import type {
  ConversationRawEntry,
  HostCommandResultEntry,
  ProviderNoticeEntry,
  RunEngine,
} from "../log/rawEntry.ts";
import type {
  SessionLog,
  LogEntryDraft,
  TimelineRangeResult,
} from "../log/store.ts";
import {
  InactiveSessionError,
  RunFailedError,
  SessionBusyError,
  SteerEntryFailedError,
  SteerNotTakenError,
  SteerWithdrawnError,
} from "./errors.ts";
import type { RuntimeEvent, RuntimeEventListener } from "./events.ts";
import { RunProgressTracker } from "./progress.ts";
import { PromptDeliveryReceipt } from "./promptDelivery.ts";

export interface RuntimePromptOptions extends PromptOptions {
  /** Provenance of the prompt, recorded on the durable user entry. Defaults to human. */
  origin?: PromptOrigin;
  /**
   * A model-only memory snapshot (Task 91). It is prepended to the text SENT TO
   * THE MODEL but is NEVER written to the durable app-owned log or client
   * projection — the durable user entry keeps only the clean human text. This is
   * the harness-neutral memory-injection seam; the memory runtime computes it.
   */
  memoryBlock?: string;
  /**
   * Additional server-owned context prepended only to the model prompt. Like
   * memoryBlock, it is excluded from the durable user entry so structured
   * handoff context is not misrepresented as user-authored text.
   */
  contextBlock?: string;
  /**
   * The user's `/<name> <args>` composer invocation of a frozen library skill:
   * the adapter is sent its native command plus `args`, the durable entry
   * keeps the typed text, and memory/context travel as `turnContext` instead
   * of being prepended. Not forwarded to the adapter.
   */
  skillInvocation?: { name: string; args: string };
  /** Sanitized peer-prompt card recorded on the durable user entry for rendering. */
  peerPrompt?: import("@assistant/shared").PeerPromptCard;
  /** Durable admission keys for every peer message combined into this entry (server-only). */
  peerMessageIds?: string[];
}

/**
 * How one durable run ended, as the runtime closed its bracket: the terminal
 * fact a caller reads instead of whether a prompt resolved or threw. A Stop
 * resolves a prompt like a finished turn, and a stopped run that kept an
 * earlier attempt's error rejects like a failed one.
 */
export interface RunOutcome {
  /** The run's durable id (`run.started`). */
  runId: string;
  stopReason: "end" | "error" | "aborted";
  /**
   * An abort was ASKED of this run — the user's Stop, a coordinator's
   * stand-down — so how it ended is that abort's doing, an `error` beside it
   * included. A provider-side abort never sets it, and neither does an abort
   * that lands after the run's failure was reported: that failure stands.
   */
  abortRequested: boolean;
}

/**
 * Notified once per durable run as its bracket closes, from whichever end
 * closes it. Cross-prompt services use this feed; prompt callers use receipts.
 */
const runEndedListeners = new Set<
  (sessionId: string, outcome: RunOutcome) => void
>();
export function subscribeSessionRunEnded(
  listener: (sessionId: string, outcome: RunOutcome) => void,
): () => void {
  runEndedListeners.add(listener);
  return () => runEndedListeners.delete(listener);
}

function emitRunEnded(sessionId: string, outcome: RunOutcome): void {
  for (const listener of runEndedListeners) {
    try {
      listener(sessionId, outcome);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Notified when a human-origin prompt — visible or hidden provenance — is
 * appended to a session, so peer-prompt loop chains can reset (Task 105).
 * No prompt changes who owns a spawned session: taking one over is the user's
 * explicit command (`spawnOwnership.ts`). Fires only after the durable user
 * entry exists, and only for the seam BOTH harnesses prompt through — a
 * rejected or deduplicated send appends nothing and never reaches it.
 * Registered at boot; kept as a seam so the runtime layer does not depend on
 * the peer-prompt engine.
 */
let humanPromptHook: ((sessionId: string) => void) | undefined;
export function setHumanPromptHook(
  fn: ((sessionId: string) => void) | undefined,
): void {
  humanPromptHook = fn;
}

/**
 * Notified when a session transitions running→idle, so queued peer prompts can
 * drain regardless of which subsystem drove the turn (browser, permanent
 * assistant, …) and without a browser connection open.
 */
let idleHook: ((sessionId: string, endedRunId?: string) => void) | undefined;
export function setSessionIdleHook(
  fn: ((sessionId: string, endedRunId?: string) => void) | undefined,
): void {
  idleHook = fn;
}

/** One turn that ended in failure, as {@link setRunFailureHook} receives it. */
export interface RunFailureReport {
  sessionId: string;
  /**
   * The failed turn's durable run id (`run.started`) — the identity a consumer
   * deduplicates on, so a repeated report of one turn is recognizable.
   */
  runId: string;
  origin: PromptOrigin | undefined;
  /** The harness's wording. In-memory only: a consumer must not persist it. */
  errorMessage: string | undefined;
  failure: RunFailureFacts | undefined;
  /** When the runtime first saw the failure; a retried report keeps it. */
  at: number;
  /**
   * The run whose error the turn ended with, when recovery ran it on in
   * another run: its last attempt, whose error status the session row shows.
   * Absent: `runId` itself. A consumer binding something to the row's failure
   * matches this identity, never a timestamp.
   */
  attemptRunId?: string;
}

/** Isolated best-effort consumers; durable hook retries never repeat these. */
const runFailureListeners = new Set<(report: RunFailureReport) => void>();

/** Independent best-effort consumers, notified once even if the durable hook retries. */
export function subscribeSessionRunFailed(
  listener: (report: RunFailureReport) => void,
): () => void {
  runFailureListeners.add(listener);
  return () => runFailureListeners.delete(listener);
}

/** Best-effort consumers of each TERMINAL failed turn, once it is recorded. */
const terminalFailureListeners = new Set<(report: RunFailureReport) => void>();

/**
 * Notified once per terminal failed turn, after {@link runFailureHook} stored
 * it: recovery's continuation has given up by then, so this is the failure
 * the turn ends with. Never for an intermediate attempt recovery replaced.
 */
export function subscribeSessionRunTerminallyFailed(
  listener: (report: RunFailureReport) => void,
): () => void {
  terminalFailureListeners.add(listener);
  return () => terminalFailureListeners.delete(listener);
}

let runFailureHook: ((report: RunFailureReport) => void) | undefined;
/**
 * Notified once per terminal failed turn. Recovery defers this hook while it
 * decides whether continuation replaces the failure; health listeners still see
 * each native failure immediately. Without recovery it runs synchronously before
 * the error entry, closing marker, runStatus and completion listeners. A crash
 * during recovery leaves admitted work for boot interruption recovery.
 * A hook that THROWS stored nothing
 * anywhere: the runtime keeps the report in memory and retries it at every
 * turn boundary (a process exit loses it). What the hook decided at the
 * failure is the hook's to keep across those retries. An aborted turn, or one
 * an abort was asked of, never reaches it, nor does an earlier run's straggler.
 * Kept as a seam so runtime does not depend on the peer-prompt engine.
 */
export function setRunFailureHook(
  fn: ((report: RunFailureReport) => void) | undefined,
): void {
  runFailureHook = fn;
}

/**
 * Notified when a new turn opens, before its prompt can touch session metadata.
 * That ordering lets attention tracking preserve unread state that predates an
 * automatic turn. Out-of-band and synthetic observed turns also open here; a
 * later provider completion decides whether the captured boundary matters.
 */
type RunStartedListener = (
  sessionId: string,
  runId: string,
  modelProvider: string | undefined,
  modelId?: string,
) => void;
const runStartedListeners = new Set<RunStartedListener>();
export function subscribeSessionRunStarted(
  listener: RunStartedListener,
): () => void {
  runStartedListeners.add(listener);
  return () => runStartedListeners.delete(listener);
}
function emitRunStarted(
  sessionId: string,
  runId: string,
  modelProvider: string | undefined,
  modelId: string | undefined,
  stillOpen?: () => boolean,
): void {
  for (const listener of runStartedListeners) {
    if (stillOpen && !stillOpen()) break;
    try {
      listener(sessionId, runId, modelProvider, modelId);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Every user entry appended to a session's log, whatever its origin, a steer
 * included. Heard before the prompt's receipt reports its append,
 * so receipt observers can record what the newest entry was. A continuation
 * appends none.
 */
const userEntryListeners = new Set<(sessionId: string) => void>();
export function subscribeSessionUserEntry(
  listener: (sessionId: string) => void,
): () => void {
  userEntryListeners.add(listener);
  return () => userEntryListeners.delete(listener);
}
function emitUserEntry(sessionId: string): void {
  for (const listener of userEntryListeners) {
    try {
      listener(sessionId);
    } catch {
      /* best-effort */
    }
  }
}

/** Cleanup on every closed/disposed turn, including ones with no native completion.
 * Only a normalized provider completion carries a stop reason as evidence.
 */
type TurnClosedListener = (
  sessionId: string,
  runId: string,
  stopReason: AgentStopReason | undefined,
) => void;
const turnClosedListeners = new Set<TurnClosedListener>();
export function subscribeSessionTurnClosed(
  listener: TurnClosedListener,
): () => void {
  turnClosedListeners.add(listener);
  return () => turnClosedListeners.delete(listener);
}
function emitTurnClosed(
  sessionId: string,
  runId: string,
  stopReason?: AgentStopReason,
): void {
  for (const listener of turnClosedListeners) {
    try {
      listener(sessionId, runId, stopReason);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Notified once for each normalized provider run completion. Unlike the idle
 * hook this excludes synthetic host commands and does not fire for a generic
 * running-state transition. It also carries the turn's prompt origin so
 * attention policy can distinguish a direct human turn from a peer-driven
 * coordinator wake without reading transcript text.
 *
 * A SET rather than one slot: more than one subsystem needs exactly this
 * signal and nothing weaker — usage refresh, push notification, and the
 * Sessions inbox's attention revisions — and a single slot would make the last
 * one to boot silently take the signal away from the others. Each subscriber
 * is isolated: one that throws cannot stop the next from being told.
 */
type RunCompletedListener = (
  sessionId: string,
  stopReason: AgentStopReason,
  origin: PromptOrigin | undefined,
  /** The engine the run ran on, as its `run.started` marker recorded it. */
  engine?: RunEngine,
) => void;
const runCompletedListeners = new Set<RunCompletedListener>();
export function subscribeSessionRunCompleted(
  listener: RunCompletedListener,
): () => void {
  runCompletedListeners.add(listener);
  return () => runCompletedListeners.delete(listener);
}

function emitRunCompleted(
  sessionId: string,
  stopReason: AgentStopReason,
  origin: PromptOrigin | undefined,
  engine: RunEngine | undefined,
): void {
  for (const listener of runCompletedListeners) {
    try {
      listener(sessionId, stopReason, origin, engine);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Every tool call that finished, by session. Worktree status rescans on it, so
 * a viewed checkout reflects an agent's edit without relying on its tree watch.
 */
const toolCompletedListeners = new Set<(sessionId: string) => void>();
export function subscribeSessionToolCompleted(
  listener: (sessionId: string) => void,
): () => void {
  toolCompletedListeners.add(listener);
  return () => toolCompletedListeners.delete(listener);
}

function emitToolCompleted(sessionId: string): void {
  for (const listener of toolCompletedListeners) {
    try {
      listener(sessionId);
    } catch {
      /* best-effort */
    }
  }
}

/** How many closed runs' outcomes a session keeps for late answers. */
const RECENT_OUTCOMES_MAX = 8;

export type SessionRunEvent =
  | { type: "started"; runId: string; modelProvider: string | undefined }
  | { type: "failed"; report: RunFailureReport }
  | { type: "ended"; outcome: RunOutcome };

interface DeferredRunSettlement {
  promise: Promise<{ outcome: RunOutcome; failure?: RunFailureReport }>;
  resolve: (result: {
    outcome: RunOutcome;
    failure?: RunFailureReport;
  }) => void;
  nativeOutcome?: RunOutcome;
  failure?: RunFailureReport;
  finished: boolean;
  outcome?: RunOutcome;
  completion?: { origin: PromptOrigin | undefined };
  /**
   * The engine of the attempt that finished the logical run. After an account
   * move that is the replacement's, not the first attempt's: the completion
   * reports the account the turn ended on.
   */
  terminalEngine?: RunEngine;
  publishCompletion?: boolean;
  completionPublished?: boolean;
  finish?: (
    outcome: RunOutcome,
    failure?: RunFailureReport,
    publishCompletion?: boolean,
  ) => void;
}

export class LiveRuntimeSession {
  private readonly deferredSettlements = new Map<
    string,
    DeferredRunSettlement
  >();
  private readonly runSubscribers = new Set<(event: SessionRunEvent) => void>();
  private stopEpoch = 0;

  get stopGeneration(): number {
    return this.stopEpoch;
  }

  /** Session-local lifecycle observers are released with the runtime, not at boot. */
  subscribeRuns(listener: (event: SessionRunEvent) => void): () => void {
    this.runSubscribers.add(listener);
    return () => this.runSubscribers.delete(listener);
  }

  private emitRun(event: SessionRunEvent): void {
    for (const listener of this.runSubscribers) {
      if (event.type === "started" && this.admittingPrompt && this.tornDown)
        break;
      try {
        listener(event);
      } catch {
        /* Isolated observers never change a run. */
      }
    }
  }

  /** Keep caller/global settlement and failure notices pending while recovery decides. */
  deferRunSettlement(
    runId: string,
  ): (
    outcome: RunOutcome,
    failure?: RunFailureReport,
    publishCompletion?: boolean,
  ) => void {
    let resolve!: DeferredRunSettlement["resolve"];
    const deferred: DeferredRunSettlement = {
      promise: new Promise((done) => {
        resolve = done;
      }),
      resolve: (result) => resolve(result),
      finished: false,
    };
    this.deferredSettlements.set(runId, deferred);
    const finish: NonNullable<DeferredRunSettlement["finish"]> = (
      terminal,
      failure,
      publishCompletion = true,
    ) => {
      if (deferred.finished) return;
      deferred.finished = true;
      const outcome =
        terminal.runId === runId ? terminal : { ...terminal, runId };
      // Notify for the logical admission, with the terminal attempt's facts.
      // Its original provenance lets delegation notices coalesce with the
      // opener's settlement; intermediate attempts are health evidence only.
      const terminalFailure = failure ?? deferred.failure;
      if (
        publishCompletion &&
        terminal.stopReason === "error" &&
        terminalFailure
      )
        this.recordFailure({
          ...terminalFailure,
          runId,
          origin: deferred.failure?.origin ?? terminalFailure.origin,
          attemptRunId: terminalFailure.attemptRunId ?? terminalFailure.runId,
        });
      deferred.outcome = outcome;
      const terminalEngine = this.recentEngines.get(terminal.runId);
      if (terminalEngine) deferred.terminalEngine = terminalEngine;
      deferred.publishCompletion = publishCompletion;
      this.recentOutcomes.set(runId, outcome);
      this.deliverRunOutcome(outcome);
      this.publishDeferredCompletion(deferred);
      deferred.resolve({ outcome, ...(failure ? { failure } : {}) });
      for (const [old, held] of this.deferredSettlements) {
        if (this.deferredSettlements.size <= RECENT_OUTCOMES_MAX) break;
        if (held.finished) this.deferredSettlements.delete(old);
      }
    };
    deferred.finish = finish;
    return finish;
  }

  private publishDeferredCompletion(deferred: DeferredRunSettlement): void {
    if (
      this.tornDown ||
      !deferred.finished ||
      !deferred.completion ||
      !deferred.outcome ||
      deferred.publishCompletion === false ||
      deferred.completionPublished
    )
      return;
    deferred.completionPublished = true;
    emitRunCompleted(
      this.sessionId,
      deferred.outcome.stopReason,
      deferred.completion.origin,
      deferred.terminalEngine,
    );
  }

  /**
   * Re-offer the idle edge after an asynchronous admission reservation
   * releases. False when this runtime offered none: it was torn down, or a run
   * that owns its own idle edge is live.
   */
  notifyIdle(): boolean {
    if (this.tornDown || this.isRunning) return false;
    try {
      idleHook?.(this.sessionId);
    } catch {
      /* best-effort */
    }
    return true;
  }

  /** Host-owned display text, kept out of every provider's native context. */
  appendNotice(message: string): void {
    if (this.tornDown) return;
    const raw = this.log.append({
      type: "provider.notice",
      severity: "warning",
      message,
    } as LogEntryDraft) as ProviderNoticeEntry;
    this.emit({
      type: "entryAppended",
      entry: projectProviderNoticeForClient(raw),
    });
  }

  private runState: SnapshotRunState = "idle";
  private readonly streaming = new Map<string, StreamingEntry>();
  private readonly subscribers = new Set<RuntimeEventListener>();
  private appendDelivery:
    | {
        entryId: string;
        projection?: { rawCount: number; entries: ClientTimelineEntry[] };
      }
    | undefined;
  /** Idempotency: request ids accepted by THIS live session (checked before the busy gate). */
  private readonly handledRequestIds = new Set<string>();
  /** An opting-in prompt owns admission, but has not reached the adapter. */
  private admittingPrompt = false;
  private unsubscribeAdapter: () => void;
  private config: SessionConfig = {};
  private availableModels: SessionConfigModel[] | undefined;
  private disposed = false;
  /**
   * The session is being torn down (deleted, or its harness released): no
   * new prompt is taken, the idle edge offers nothing, and a prompt still
   * waiting on the provider stops waiting — its source is going away.
   */
  private tornDown = false;
  /** Provider waits a teardown ends, each removed as its own wait settles. */
  private readonly teardownWaiters = new Set<() => void>();
  /**
   * The log cursor when the CURRENT (or most recent) turn began — the boundary a
   * post-turn provider scan is reconciled against, so only that turn is bound and
   * a session's existing history is never rewritten by a scan that reports the
   * whole native file. It survives the turn's end because the scan arrives after
   * the run completion that closed it.
   */
  private turnStartSeq: number;
  private turnOpen = false;
  /**
   * The user entries THIS turn's provider accepted. A prompt is appended to the
   * durable log before the provider answers, so a refused one (a steering
   * message the harness ignored) exists for us and not for it — and pairing it
   * with a native prompt would reach back into an earlier turn.
   */
  private turnPromptEntryIds = new Set<string>();
  /** A host continuation owns one native-only prompt at this boundary. */
  private turnContinuation = false;
  /** Identity of the open turn's durable run bracket, while one is open. */
  private turnRunId: string | undefined;
  /** The engine the open run runs on, stamped on its `run.started` marker. */
  private turnEngine: RunEngine | undefined;
  /** The run whose failure was last recorded, so one turn records once. */
  private recordedFailureRunId: string | undefined;
  private notifiedFailureRunId: string | undefined;
  /**
   * Failures the hook could not make durable anywhere (it threw), oldest
   * first. Memory is all that holds them, so they are retried at every turn
   * boundary until the hook takes them; a process exit loses them.
   */
  private unrecordedFailures: RunFailureReport[] = [];
  /** The provider run the open turn belongs to, once one announced itself. */
  private turnProviderRun: ProviderRunId | undefined;
  /** An opted-in adapter can hand this same completion back during teardown. */
  private completedAssistantStream: string | undefined;
  /** Sealed answers for prompts still awaiting settlement, keyed by app run. */
  private readonly teardownAnswers = new Map<
    string,
    AgentRunResult | undefined
  >();
  /** The newest provider run known to be over; nothing at or below it is open. */
  private lastClosedProviderRun: ProviderRunId = 0;
  /** An abort was asked of the open turn: how it ends is the abort's doing. */
  private abortRequested = false;
  /**
   * The open turn's failure was already reported: how it ended is decided,
   * and a Stop or teardown abort that lands afterwards does not relabel it.
   */
  private turnFailed = false;
  /**
   * The last few closed runs' outcomes, for an answer that arrives after its
   * run closed (a withdrawn steer). Bounded: only the newest matter.
   */
  private readonly recentOutcomes = new Map<string, RunOutcome>();
  /** The engine stamp of each of those runs, bounded the same way. */
  private readonly recentEngines = new Map<string, RunEngine | undefined>();
  /**
   * Why the open turn is running. A visible human steer takes precedence over
   * its earlier trigger: once the user joins a turn, its result is theirs.
   */
  private turnOrigin: PromptOrigin | undefined;
  /** Provenance waiting for the next provider-initiated assistant entry. */
  private pendingAssistantOrigin: PromptOrigin | undefined;
  /**
   * What the running run has been observed doing. Lives and dies with the
   * running state: started by {@link setRunning}, never by an adapter event on
   * its own, so nothing that arrives while idle can bring it back.
   */
  private readonly progress = new RunProgressTracker((progress) =>
    this.emit({ type: "runProgress", progress }),
  );
  /**
   * The provider run (the adapter event's `run`) the current running state
   * belongs to: the run its first message announced. Progress credits events
   * of this run ONLY, so a late callback of an earlier run — which carries
   * that run's id, or none once its harness closed it — moves nothing.
   */
  private progressRun: ProviderRunId | undefined;
  /** Runs are numbered upward per adapter; one already credited is never rebound. */
  private lastProgressRun: ProviderRunId = 0;

  constructor(
    readonly sessionId: string,
    private readonly log: SessionLog,
    private adapter: PromptableAdapter,
  ) {
    // Everything already in the log predates this runtime: no turn of ours.
    this.turnStartSeq = log.seqCursor;
    // Subscribe BEFORE anything else so no adapter event is missed.
    this.unsubscribeAdapter = adapter.subscribe((event) => this.ingest(event));
  }

  /**
   * Swap in the adapter of a harness that has just been opened for a session
   * rendered DETACHED so far (`adapters/detached.ts`).
   *
   * Only legal while nothing is in flight, which is exactly the case it exists
   * for: a detached session cannot run — its adapter refuses every drive call —
   * so there is no stream to strand and no turn to reattribute. Re-binding a
   * session that already has a real adapter would do both, so it is refused.
   */
  rebindAdapter(adapter: PromptableAdapter): void {
    if (!isDetachedAdapter(this.adapter))
      throw new Error(
        `Session ${this.sessionId} already has an open harness adapter.`,
      );
    this.swapAdapter(adapter);
  }

  /**
   * Hand the session back to rendering only, because its harness is leaving
   * it for another engine (a harness switch,
   * `docs/session-runtime-switching.md`). The runtime session, its log and
   * its viewers stay; the next engine binds through {@link rebindAdapter}.
   * Legal only between runs: a running turn belongs to the harness that
   * started it. Answers the released adapter's disposal.
   */
  detachAdapter(detached: PromptableAdapter): void | Promise<void> {
    if (!isDetachedAdapter(detached))
      throw new Error("Only a detached adapter can replace an open harness.");
    if (this.isDetached) return;
    if (this.isRunning || this.admittingPrompt)
      throw new Error(
        `Session ${this.sessionId} is running; its harness cannot leave it.`,
      );
    const released = this.adapter;
    this.swapAdapter(detached);
    return released.dispose();
  }

  private swapAdapter(adapter: PromptableAdapter): void {
    this.unsubscribeAdapter();
    this.adapter = adapter;
    // A new adapter numbers its runs afresh.
    this.lastProgressRun = 0;
    this.lastClosedProviderRun = 0;
    this.turnProviderRun = undefined;
    // The turn boundary follows the live log, not the old adapter: whatever the
    // detached view rendered predates anything this harness will run.
    this.turnStartSeq = this.log.seqCursor;
    this.unsubscribeAdapter = adapter.subscribe((event) => this.ingest(event));
  }

  /** Whether this session is still rendered without an open harness. */
  get isDetached(): boolean {
    return isDetachedAdapter(this.adapter);
  }

  /**
   * Open a turn at the current end of the log, unless one is already open — a
   * steering prompt joins the running turn rather than starting another.
   *
   * The `run.started` marker is what makes an unfinished turn VISIBLE after the
   * process dies. Both harnesses hand the durable log a turn's assistant entry
   * and tool results in one flush at `messageCompleted`, so a turn killed
   * mid-flight leaves the log with no trace that it ever ran — the session reads
   * as idle and healthy while hours of work are absent. This marker and its
   * closer bracket the run, so the ONLY thing boot has to look for is an
   * unmatched open one.
   */
  private beginTurn(
    origin: PromptOrigin | undefined,
    continuation = false,
  ): void {
    if (this.turnOpen) return;
    // A failure nothing could store yet gets another attempt.
    this.retryUnrecordedFailures();
    this.openTurn(origin, continuation);
    this.turnEngine = this.adapter.runEngine?.();
    this.publishTurnStarted();
    this.appendTurnStarted(this.turnRunId!);
  }

  private openTurn(
    origin: PromptOrigin | undefined,
    continuation: boolean,
  ): string {
    this.turnProviderRun = undefined;
    this.completedAssistantStream = undefined;
    this.abortRequested = false;
    this.turnFailed = false;
    this.turnStartSeq = this.log.seqCursor;
    this.turnPromptEntryIds = new Set();
    this.turnContinuation = continuation;
    this.turnOrigin = origin;
    this.turnOpen = true;
    return (this.turnRunId = randomUUID());
  }

  private publishTurnStarted(): void {
    const runId = this.turnRunId!;
    const stillOpen = this.admittingPrompt
      ? () => !this.tornDown && this.openRunId() === runId
      : undefined;
    emitRunStarted(
      this.sessionId,
      runId,
      this.adapter.modelProvider?.(),
      this.adapter.modelId?.(),
      stillOpen,
    );
    if (stillOpen && !stillOpen()) return;
    this.emitRun({
      type: "started",
      runId: this.turnRunId!,
      modelProvider: this.adapter.modelProvider?.(),
    });
  }

  private appendTurnStarted(runId: string): void {
    this.log.append({
      type: "run.started",
      runId,
      ...(this.turnEngine ? { engine: this.turnEngine } : {}),
    });
  }

  private noteTurnOrigin(origin: PromptOrigin, hidden: boolean): void {
    // Hidden human prompts are server provenance/rebuild inputs, not the user
    // speaking. Production user decisions carry an explicit system origin.
    if (origin.kind === "human" && hidden) return;
    if (!this.turnOrigin || origin.kind === "human") this.turnOrigin = origin;
  }

  /**
   * Close the turn, KEEPING its boundary: a provider scan is delivered after the
   * completion that ended the turn, and is reconciled against it. Called from
   * both ends a run can finish at — the observed completion event and the
   * prompt's own settlement — because not every adapter emits both. The
   * `turnOpen` guard is what keeps the closing marker single when both fire;
   * `only` keeps a settlement from closing a turn other than its own.
   *
   * The ONE place a run's {@link RunOutcome} is decided, so its opener and
   * every {@link subscribeSessionRunEnded} listener hear the same answer, once.
   * `abortRequested` adds an emitter's own word that the abort was asked for
   * to the runtime's.
   */
  private endTurn(
    stopReason: RunOutcome["stopReason"] = "end",
    only?: string,
    abortRequested = false,
    nativeStopReason?: AgentStopReason,
  ): void {
    if (!this.turnOpen) return;
    if (only !== undefined && this.turnRunId !== only) return;
    this.turnOpen = false;
    const runId = this.turnRunId;
    this.turnRunId = undefined;
    if (!runId) return;
    if (this.adapter.prepareForTeardown && this.turnProviderRun !== undefined)
      this.lastClosedProviderRun = this.turnProviderRun;
    this.retryUnrecordedFailures();
    const outcome: RunOutcome = {
      runId,
      stopReason,
      abortRequested:
        !this.turnFailed && (this.abortRequested || abortRequested),
    };
    try {
      this.log.append({
        type: stopReason === "aborted" ? "run.aborted" : "run.ended",
        runId,
      });
    } finally {
      // Only a normalized provider completion proves account health success.
      emitTurnClosed(
        this.sessionId,
        runId,
        outcome.abortRequested ? "aborted" : nativeStopReason,
      );
      this.recentOutcomes.set(runId, outcome);
      for (const old of this.recentOutcomes.keys()) {
        if (this.recentOutcomes.size <= RECENT_OUTCOMES_MAX) break;
        this.recentOutcomes.delete(old);
      }
      this.recentEngines.set(runId, this.turnEngine);
      for (const old of this.recentEngines.keys()) {
        if (this.recentEngines.size <= RECENT_OUTCOMES_MAX) break;
        this.recentEngines.delete(old);
      }
      const deferred = this.deferredSettlements.get(runId);
      if (deferred) deferred.nativeOutcome = outcome;
      this.emitRun({ type: "ended", outcome });
      if (!this.deferredSettlements.has(runId)) this.deliverRunOutcome(outcome);
    }
  }

  private deliverRunOutcome(outcome: RunOutcome): void {
    emitRunEnded(this.sessionId, outcome);
  }

  /** The open turn's run id — the run a steer appended now joins. */
  get currentRunId(): string | undefined {
    return this.openRunId();
  }

  /** The open turn's run id, if a turn is open. */
  private openRunId(): string | undefined {
    return this.turnOpen ? this.turnRunId : undefined;
  }

  /**
   * Whether an event belongs to a run that is already over, or to another run
   * than the open turn's. Such a straggler must not fail or end the turn open
   * now. An event its emitter marked `unowned` — a native completion with no
   * run open — belongs to no turn at all. An event of an adapter that numbers
   * no runs is the open turn's, as it always was.
   */
  private isStaleRun(
    run: ProviderRunId | undefined,
    unowned?: boolean,
  ): boolean {
    if (unowned) return true;
    if (run === undefined) return false;
    if (run <= this.lastClosedProviderRun) return true;
    return this.turnProviderRun !== undefined && run !== this.turnProviderRun;
  }

  /**
   * Report run `runId`'s failure to {@link runFailureHook}, once. `runId` is the
   * run the CALLER saw fail — the open turn's for a completion event, the
   * prompt's own for its result — never whichever turn happens to be open by
   * the time a late answer arrives. A turn an abort was asked of reports
   * nothing: how it ends is the abort's doing.
   */
  private reportRunFailure(
    runId: string | undefined,
    errorMessage: string | undefined,
    failure: RunFailureFacts | undefined,
  ): void {
    if (runId === undefined || this.abortRequested) return;
    if (this.openRunId() === runId) this.turnFailed = true;
    if (
      this.recordedFailureRunId === runId ||
      this.deferredSettlements.get(runId)?.failure
    )
      return;
    this.unrecordedFailures = this.unrecordedFailures.filter(
      (r) => r.runId !== runId,
    );
    const modelProvider = this.adapter.modelProvider?.();
    const modelId = this.adapter.modelId?.();
    const report: RunFailureReport = {
      sessionId: this.sessionId,
      runId,
      origin: this.turnOrigin,
      errorMessage,
      failure:
        failure ??
        (errorMessage
          ? runFailureFacts(
              analyzeProviderError(errorMessage, {
                ...(modelProvider !== undefined
                  ? { provider: modelProvider }
                  : {}),
                ...(modelId !== undefined ? { model: modelId } : {}),
              }),
            )
          : undefined),
      at: Date.now(),
    };
    const firstReport = this.notifiedFailureRunId !== runId;
    if (firstReport) this.emitRun({ type: "failed", report });
    const deferred = this.deferredSettlements.get(runId);
    if (deferred) deferred.failure = report;
    else this.recordFailure(report);
    if (firstReport) {
      this.notifiedFailureRunId = runId;
      for (const listener of runFailureListeners) {
        try {
          listener(report);
        } catch {
          /* Independent best-effort listeners. */
        }
      }
    }
  }

  /**
   * Hand one failure to the hook. Only a hook that returned counts as
   * recorded; one that threw keeps the failure for another attempt and says
   * so, naming the run but never the provider's words.
   */
  private recordFailure(report: RunFailureReport): boolean {
    try {
      runFailureHook?.(report);
    } catch (err) {
      if (!this.unrecordedFailures.some((r) => r.runId === report.runId))
        this.unrecordedFailures.push(report);
      // Never the error itself: its name, message and stack are its thrower's.
      void err;
      console.error(
        `[runtime] could not store the failure of run ${report.runId} in ${this.sessionId}; it is kept in memory and retried`,
      );
      return false;
    }
    const first = this.recordedFailureRunId !== report.runId;
    this.recordedFailureRunId = report.runId;
    this.unrecordedFailures = this.unrecordedFailures.filter(
      (r) => r.runId !== report.runId,
    );
    if (first)
      for (const listener of terminalFailureListeners) {
        try {
          listener(report);
        } catch {
          /* Independent best-effort listeners. */
        }
      }
    return true;
  }

  private retryUnrecordedFailures(): void {
    for (const report of [...this.unrecordedFailures])
      this.recordFailure(report);
  }

  /* ------------------------------ run state ------------------------------ */

  get isRunning(): boolean {
    return this.runState === "running";
  }

  private setRunning(running: boolean, endedRunId?: string): void {
    const next: SnapshotRunState = running ? "running" : "idle";
    if (this.runState === next) return;
    this.runState = next;
    this.progressRun = undefined;
    if (!running) this.progress.stop();
    this.emit({ type: "runStateChanged", runState: next });
    if (running && !(this.tornDown && this.adapter.prepareForTeardown))
      this.progress.start();
    // A running→idle transition is the browser-independent trigger to drain any
    // peer prompts queued behind this turn, whatever drove it.
    if (next === "idle" && !this.tornDown) {
      try {
        idleHook?.(this.sessionId, endedRunId);
      } catch {
        /* best-effort */
      }
    }
  }

  /* ------------------------------- prompts ------------------------------- */

  /**
   * The text sent for a skill invocation: the adapter's native command, then
   * a literal space and the args as typed. Throws the adapter's refusal.
   */
  private skillCommandText(skill: { name: string; args: string }): string {
    const dispatch = this.adapter.skillDispatch?.(skill.name) ?? {
      refused: `/${skill.name} cannot be invoked in this session.`,
    };
    if ("refused" in dispatch) throw new Error(dispatch.refused);
    return skill.args ? `${dispatch.command} ${skill.args}` : dispatch.command;
  }

  /**
   * Run one prompt. Normally idle-only (concurrent → {@link SessionBusyError});
   * providers with `capabilities.steer` may accept an explicit steering prompt
   * while running. A durable user entry is appended at submission, with `hidden`
   * preserving non-rendered prompts for rebuild/fork provenance. **Idempotent on
   * `clientRequestId`** — the check precedes the busy gate, so a duplicate DURING
   * an in-flight run is a no-op (not a busy error). A run that resolves with
   * `stopReason: "error"` throws {@link RunFailedError}.
   */
  prompt(
    text: string,
    options: RuntimePromptOptions = {},
  ): PromptDeliveryReceipt {
    return new PromptDeliveryReceipt((receipt) =>
      this.deliverPrompt(text, options, receipt),
    );
  }

  /** Facade and runtime share one receipt, including refusals before binding. */
  async deliverPrompt(
    text: string,
    options: RuntimePromptOptions,
    receipt: PromptDeliveryReceipt,
  ): Promise<void> {
    let admissionOutcome: RunOutcome | undefined;
    const unsubscribe = subscribeSessionRunEnded((sessionId, outcome) => {
      if (sessionId !== this.sessionId || outcome.runId !== receipt.runId)
        return;
      // A reentrant close already knows the run, but its receipt should
      // publish the append first, even to observers later in the fan-out.
      if (this.admittingPrompt) admissionOutcome = outcome;
      else receipt.runEnded(outcome);
      unsubscribe();
    });
    try {
      await this.performPrompt(text, options, receipt);
    } finally {
      if (admissionOutcome) receipt.runEnded(admissionOutcome);
      if (!receipt.runId || receipt.outcome) unsubscribe();
    }
  }

  private async performPrompt(
    text: string,
    options: RuntimePromptOptions,
    receipt: PromptDeliveryReceipt,
  ): Promise<void> {
    const {
      clientRequestId,
      origin,
      memoryBlock,
      contextBlock,
      peerPrompt: _peerPrompt,
      peerMessageIds: _peerMessageIds,
      skillInvocation,
      ...promptOpts
    } = options;
    if (this.tornDown) throw new InactiveSessionError(this.sessionId);
    if (clientRequestId && this.handledRequestIds.has(clientRequestId)) {
      receipt.duplicate = true;
      return; // precedes busy gate
    }
    const steering =
      this.runState === "running" &&
      options.steer === true &&
      this.adapter.capabilities.steer === true;
    if (this.admittingPrompt || (this.runState === "running" && !steering))
      throw new SessionBusyError(this.sessionId);
    // "Steer or nothing" with no turn to steer is nothing — never a fresh turn.
    // The caller sampled a running session a moment ago; this is the same race
    // the driver-side check exists for, caught one layer earlier.
    if (options.steerOnly === true && !steering)
      throw new SteerNotTakenError(this.sessionId);
    // Asked before anything is claimed: a refusal leaves the request id free
    // and nothing appended.
    const skillCommand = skillInvocation
      ? this.skillCommandText(skillInvocation)
      : undefined;
    if (clientRequestId) this.handledRequestIds.add(clientRequestId);

    const promptOrigin = origin ?? { kind: "human" as const };
    const turnOrigin =
      promptOrigin.kind === "human" && options.hidden
        ? undefined
        : promptOrigin;
    const modelContext = [memoryBlock, contextBlock]
      .filter((block): block is string => Boolean(block))
      .join("\n\n");
    // A skill command must reach the harness first and alone, so its context
    // rides beside it as `turnContext`; naming reads the typed text.
    const modelText =
      skillCommand ?? (modelContext ? `${modelContext}\n\n${text}` : text);
    const adapterOpts: PromptOptions =
      skillCommand !== undefined
        ? {
            ...promptOpts,
            ...(modelContext ? { turnContext: modelContext } : {}),
            titleText: text,
            skillCommand: skillInvocation!.name,
          }
        : promptOpts;

    // A steer-only sender accepts "nothing was sent" as an answer, so the driver
    // — which holds the authoritative streaming state — decides, and NOTHING is
    // appended until it says the message went into the running turn. Ordinary
    // prompts and opportunistic steers keep appending first: their durable entry
    // is the record of what the user asked for even when the provider then fails.
    if (steering && options.steerOnly === true) {
      // EVERY failing exit releases the dedup key. Nothing was appended and
      // nothing reached the model, so a caller retrying with the same identity
      // must not be answered "already handled" — that reports a delivery that
      // never happened and discards the only copy of the fact.
      const releaseKey = (): void => {
        if (clientRequestId) this.handledRequestIds.delete(clientRequestId);
      };
      let result: AgentRunResult;
      try {
        receipt.providerCalled(this.openRunId());
        result = await this.adapter.prompt(modelText, {
          ...(clientRequestId !== undefined ? { clientRequestId } : {}),
          ...adapterOpts,
          steer: true,
          steerOnly: true,
        });
      } catch (error) {
        releaseKey();
        throw error;
      }
      if (result.stopReason === "error") {
        releaseKey();
        throw new RunFailedError(
          result.errorMessage ?? "Unknown provider error",
          result.code,
        );
      }
      if (result.steered !== true) {
        releaseKey();
        // The driver's own answer: nothing was sent.
        receipt.providerDeclined();
        throw new SteerNotTakenError(this.sessionId);
      }
      this.beginTurn(turnOrigin);
      const steeredEntryId = this.appendUserEntry(text, options, "steer");
      receipt.appended({
        entryId: steeredEntryId,
        runId: this.openRunId(),
        accepted: true,
        joined: true,
      });
      this.turnPromptEntryIds.add(steeredEntryId);
      return;
    }

    // A provider that decides a steer's fate later (it may join the turn at the
    // next step or run after the reply) is answered before anything is
    // appended, so the durable entry sits where the model actually read it.
    if (steering && this.adapter.capabilities.steerAcceptance === "deferred") {
      const releaseKey = (): void => {
        if (clientRequestId) this.handledRequestIds.delete(clientRequestId);
      };
      // Recorded at the provider's own acceptance, inside its run: the entry
      // joins that run (a follow-up continues it) and never opens a bracket.
      let recorded = false;
      // The run this steer was aimed at, so a withdrawal can say whether that
      // run was stopped on purpose.
      const aimedRun = this.openRunId();
      // An acceptance the provider had already queued can still arrive after
      // that run closed — a teardown, or the run ending first. The run it was
      // aimed at is over, so nothing is appended after its close; the message
      // may have been read, which the caller is told.
      let acceptedLate = false;
      // The provider took it and its entry write threw: delivered, whatever
      // the producer does with the exception inside its own callback.
      let entryFailed = false;
      const record = (delivery: PromptDelivery): void => {
        if (recorded || acceptedLate) return;
        if (
          this.tornDown ||
          (aimedRun !== undefined && this.openRunId() !== aimedRun)
        ) {
          acceptedLate = true;
          return;
        }
        recorded = true;
        let entryId: string;
        try {
          entryId = this.appendUserEntry(text, options, delivery);
        } catch (error) {
          entryFailed = true;
          throw error;
        }
        receipt.appended({
          entryId,
          runId: this.openRunId(),
          accepted: true,
          joined: true,
        });
        if (this.turnOpen) this.turnPromptEntryIds.add(entryId);
      };
      let result: AgentRunResult;
      try {
        // A teardown ends the wait: whatever became of the message is no
        // longer known, so it reads as possibly read and is never re-sent.
        receipt.providerCalled(aimedRun);
        result = await this.untilTeardown(
          this.adapter.prompt(modelText, {
            ...(clientRequestId !== undefined ? { clientRequestId } : {}),
            ...adapterOpts,
            steer: true,
            onSteerAccepted: record,
          }),
          {
            stopReason: "end",
            steerWithdrawn: true,
            steerUncertain: true,
          },
        );
      } catch (error) {
        if (entryFailed) throw new SteerEntryFailedError(this.sessionId);
        if (!recorded) releaseKey();
        // Taken after its run closed, then the provider failed: it may still
        // have been read, which outranks how the provider ended.
        if (acceptedLate && !recorded)
          throw new SteerWithdrawnError(
            this.sessionId,
            true,
            this.abortWasRequested(aimedRun),
          );
        throw error;
      }
      if (entryFailed) throw new SteerEntryFailedError(this.sessionId);
      if (acceptedLate && !recorded) {
        releaseKey();
        throw new SteerWithdrawnError(
          this.sessionId,
          true,
          this.abortWasRequested(aimedRun),
        );
      }
      if (result.stopReason === "error" && !recorded) {
        releaseKey();
        throw new RunFailedError(
          result.errorMessage ?? "Unknown provider error",
          result.code,
        );
      }
      // An adapter that answered without calling back is recorded now.
      if (result.steerDelivery) record(result.steerDelivery);
      // Withdrawn (a Stop) or never sent: the session was busy, which is what
      // lets a handoff fall back to its queue instead of losing the decision.
      if (!recorded) {
        releaseKey();
        // Never sent, or dropped unread on the provider's own word.
        if (
          !acceptedLate &&
          (!result.steerWithdrawn || result.steerUncertain !== true)
        )
          receipt.providerDeclined();
        throw result.steerWithdrawn || acceptedLate
          ? new SteerWithdrawnError(
              this.sessionId,
              result.steerUncertain === true || acceptedLate,
              this.abortWasRequested(aimedRun),
            )
          : new SessionBusyError(this.sessionId);
      }
      return;
    }

    // The durable app log + client projection get ONLY the clean human text;
    // model-only memory and structured context are prepended only to provider
    // input so the visible transcript never presents them as user-authored.
    const atomicAdmission = !steering && !!this.adapter.prepareForTeardown;
    // A late result must neither fail nor close a turn opened after this one.
    let ownRunId: string | undefined;
    let entryId = "";
    if (atomicAdmission) {
      this.admittingPrompt = true;
      try {
        ownRunId = this.admitTeardownAwarePrompt(
          text,
          options,
          turnOrigin,
          receipt,
        );
        if (!this.tornDown) this.setRunning(true);
      } finally {
        this.admittingPrompt = false;
      }
      if (this.tornDown) return;
    } else {
      this.beginTurn(turnOrigin, options.continuation === true);
      ownRunId = this.turnRunId;
      if (options.continuation) receipt.runId = ownRunId;
      try {
        entryId = options.continuation
          ? ""
          : this.appendUserEntry(text, options, steering ? "steer" : undefined);
      } catch (error) {
        if (!steering) this.failPromptAppend(ownRunId);
        throw error;
      }
      if (entryId)
        receipt.appended({
          entryId,
          runId: steering ? this.openRunId() : ownRunId,
          accepted: !steering,
          joined: steering,
        });
    }

    if (steering) {
      // Only a steering prompt the provider TOOK belongs to the running turn:
      // this call rejects (or reports an error) when it did not, and the durable
      // entry then stays out of the turn's prompt set so no post-turn scan can
      // pair it with a native prompt that belongs to an earlier turn.
      // Already in the log; a teardown closed its run, which says how it went.
      receipt.providerCalled(this.openRunId());
      let result: AgentRunResult;
      // A teardown's stand-in answer, told apart from the provider's own.
      const tornDown: AgentRunResult = { stopReason: "end" };
      try {
        result = await this.untilTeardown(
          this.adapter.prompt(modelText, {
            ...(clientRequestId !== undefined ? { clientRequestId } : {}),
            ...adapterOpts,
            steer: true,
          }),
          tornDown,
        );
      } catch (error) {
        // A steer the provider did not take rejects (see above).
        receipt.providerDeclined();
        throw error;
      }
      if (result.stopReason === "error") {
        receipt.providerDeclined();
        throw new RunFailedError(
          result.errorMessage ?? "Unknown provider error",
          result.code,
        );
      }
      if (result !== tornDown) receipt.providerAccepted(this.openRunId());
      this.turnPromptEntryIds.add(entryId);
      return;
    }

    // The turn's own prompt. A provider that refuses it throws below and no scan
    // ever arrives for this turn, so claiming it here cannot mis-bind anything.
    if (!atomicAdmission) {
      if (entryId) this.turnPromptEntryIds.add(entryId);
      this.setRunning(true);
    }
    // How this prompt saw its run end; a throw is a failed run.
    let settled: RunOutcome["stopReason"] = "error";
    let thrown: unknown;
    let didThrow = false;
    if (atomicAdmission && ownRunId !== undefined)
      this.teardownAnswers.set(ownRunId, undefined);
    try {
      let result: AgentRunResult;
      try {
        // A teardown ends the wait: the run is closed (`endForTeardown`) and
        // whatever the provider answers afterwards — a default clean end
        // included — is no evidence of how it went.
        receipt.providerCalled(ownRunId);
        const tornDown: AgentRunResult = { stopReason: "aborted" };
        result = await this.untilTeardown(
          this.adapter.prompt(modelText, {
            ...(clientRequestId !== undefined ? { clientRequestId } : {}),
            ...adapterOpts,
          }),
          tornDown,
        );
        if (result === tornDown && ownRunId !== undefined)
          result = this.teardownAnswers.get(ownRunId) ?? result;
      } catch (error) {
        // The prompt is already in the log, so a harness that throws instead
        // of answering ended this turn as surely as a failed run does.
        this.reportRunFailure(
          this.openRunId() === ownRunId ? ownRunId : undefined,
          error instanceof Error ? error.message : String(error),
          undefined,
        );
        throw error;
      }
      settled = result.stopReason;
      if (result.stopReason === "error") {
        // An adapter that resolves without emitting its completion event.
        this.reportRunFailure(
          this.openRunId() === ownRunId ? ownRunId : undefined,
          result.errorMessage,
          result.failure,
        );
        throw new RunFailedError(
          result.errorMessage ?? "Unknown provider error",
          result.code,
        );
      }
    } catch (error) {
      didThrow = true;
      thrown = error;
    } finally {
      if (ownRunId !== undefined) this.teardownAnswers.delete(ownRunId);
      // A no-op when the completion event already closed the run; otherwise
      // the adapter's own answer is how it ended.
      this.endTurn(settled, ownRunId);
      // A turn that opened after this one ended is not this prompt's to idle.
      if (!this.turnOpen) this.setRunning(false, ownRunId);
    }
    const deferred = ownRunId
      ? this.deferredSettlements.get(ownRunId)
      : undefined;
    if (deferred && !options.continuation) {
      const result = await this.untilTeardown(deferred.promise, {
        outcome: {
          runId: ownRunId!,
          stopReason: "aborted",
          abortRequested: true,
        },
      });
      this.deferredSettlements.delete(ownRunId!);
      if (result.outcome.stopReason !== "error") return;
      if (result.failure && result.failure.runId !== ownRunId)
        throw new RunFailedError(
          result.failure.errorMessage ?? "The continuation run failed.",
        );
    }
    if (didThrow)
      throw thrown instanceof Error ? thrown : new Error(String(thrown));
  }

  private failPromptAppend(runId: string | undefined): void {
    // The entry may already be durable even if its bookkeeping threw. Bracket
    // it as failed rather than letting the next prompt join its open run.
    try {
      this.endTurn("error", runId);
    } catch {
      /* the log refusing again leaves the bracket for boot to see */
    }
  }

  private admitTeardownAwarePrompt(
    text: string,
    options: RuntimePromptOptions,
    origin: PromptOrigin | undefined,
    receipt: PromptDeliveryReceipt,
  ): string | undefined {
    this.retryUnrecordedFailures();
    const engine = this.adapter.runEngine?.();
    if (this.tornDown) return;
    const runId = this.openTurn(origin, options.continuation === true);
    this.turnEngine = engine;
    receipt.runId = runId;
    try {
      // Commit the bracket and the clean user text before any start or user
      // observer can close the run, dispose the session or evict the log.
      this.appendTurnStarted(runId);
      const user = options.continuation
        ? undefined
        : this.writeUserEntry(text, options);
      if (user) this.turnPromptEntryIds.add(user.id);
      try {
        this.publishTurnStarted();
        if (user) this.publishUserEntry(user, options);
      } finally {
        if (user)
          receipt.appended({
            entryId: user.id,
            runId,
            accepted: true,
            joined: false,
          });
      }
      return runId;
    } catch (error) {
      this.failPromptAppend(runId);
      throw error;
    }
  }

  private appendUserEntry(
    text: string,
    options: RuntimePromptOptions,
    delivery?: PromptDelivery,
  ): string {
    const user = this.writeUserEntry(text, options, delivery);
    this.publishUserEntry(user, options);
    return user.id;
  }

  private writeUserEntry(
    text: string,
    options: RuntimePromptOptions,
    delivery?: PromptDelivery,
  ): ConversationRawEntry {
    const { clientRequestId, origin } = options;
    // Attachments are recorded as content blocks on the durable user entry ONLY
    // when the adapter forwards them to the model, so the durable entry never
    // advertises files the model never saw. Adapters that don't support
    // attachments (`capabilities.attachments` false) drop them.
    const attachments = this.adapter.capabilities.attachments
      ? (options.attachments ?? [])
      : [];
    const content: AgentContentBlock[] = [];
    if (text.length > 0) content.push({ type: "text", text });
    for (const a of attachments) {
      content.push({
        type: "image",
        mimeType: a.mimeType,
        name: a.name,
        ref: a.id,
        size: a.size,
        ...(a.role ? { role: a.role } : {}),
      });
    }
    if (content.length === 0) content.push({ type: "text", text });

    return this.log.append({
      type: "message",
      role: "user",
      origin: origin ?? { kind: "human" },
      ...(options.hidden ? { hidden: true } : {}),
      ...(delivery ? { delivery } : {}),
      ...(options.peerPrompt ? { peerPrompt: options.peerPrompt } : {}),
      ...(options.skillInvocation
        ? { skillCommand: options.skillInvocation.name }
        : {}),
      ...(options.peerMessageIds && options.peerMessageIds.length > 0
        ? { peerMessageIds: options.peerMessageIds }
        : {}),
      content,
      ...(clientRequestId ? { clientRequestId } : {}),
    } as LogEntryDraft) as ConversationRawEntry;
  }

  private publishUserEntry(
    userRaw: ConversationRawEntry,
    options: RuntimePromptOptions,
  ): void {
    const { clientRequestId, origin } = options;
    // Hidden prompts are kept durably for replay/fork/provenance but omitted from
    // the client timeline delta; snapshots also skip them during display mapping.
    if (!options.hidden)
      this.emit({
        type: "entryAppended",
        entry: projectForClient(userRaw),
        ...(clientRequestId ? { clientRequestId } : {}),
      });
    // A real human turn resets peer-prompt loop chains for this session. It
    // never changes who owns a spawned session.
    const promptOrigin = origin ?? { kind: "human" as const };
    this.noteTurnOrigin(promptOrigin, options.hidden === true);
    if (promptOrigin.kind === "human") humanPromptHook?.(this.sessionId);
    emitUserEntry(this.sessionId);
  }

  /** Mark the next assistant entry as provider-initiated without inventing a user row. */
  markNextAssistantOrigin(origin: PromptOrigin): () => void {
    if (this.pendingAssistantOrigin)
      throw new Error("a provider-initiated turn origin is already pending");
    this.pendingAssistantOrigin = origin;
    return () => {
      if (this.pendingAssistantOrigin === origin)
        this.pendingAssistantOrigin = undefined;
    };
  }

  abort(): void | Promise<void> {
    this.stopEpoch++;
    // A turn already reported failed stays failed: this abort only tears it
    // down, and its outcome must not read as the Stop's doing.
    if (this.turnOpen && !this.turnFailed) this.abortRequested = true;
    return this.adapter.abort();
  }

  /** Whether an abort was asked of `runId`, open or recently closed. */
  private abortWasRequested(runId: string | undefined): boolean {
    if (runId === undefined) return false;
    if (this.openRunId() === runId)
      return this.abortRequested && !this.turnFailed;
    return this.recentOutcomes.get(runId)?.abortRequested === true;
  }

  /* ---------------------------- ingestion -------------------------------- */

  /** Translate an adapter event into transient-stream updates and/or log appends. */
  private ingest(event: AdapterEvent): void {
    const teardownAware = this.adapter.prepareForTeardown !== undefined;
    if (teardownAware && this.tornDown) return;
    switch (event.type) {
      case "messageStarted": {
        // Usually prompts enter through LiveRuntimeSession.prompt(), which marks
        // the run as active before driving the adapter. Keep the runtime honest
        // even if the underlying engine is driven out-of-band while this adapter
        // is observing it (slash-command synthetic turns, defensive direct calls)
        // — including the turn boundary a post-turn scan is reconciled against.
        this.beginTurn(this.pendingAssistantOrigin);
        if (
          event.run !== undefined &&
          this.turnProviderRun === undefined &&
          event.run > this.lastClosedProviderRun
        )
          this.turnProviderRun = event.run;
        this.setRunning(true);
        if (teardownAware && this.tornDown) return;
        const stream: StreamingMessageEntry = {
          streamId: event.streamId,
          kind: "message",
          role: "assistant",
          content: [],
        };
        this.streaming.set(event.streamId, stream);
        // The run this message opens (or continues: a retry, a follow-up)
        // is what the running state's progress credits from here on. A run an
        // EARLIER running state credited stays theirs.
        if (
          event.run !== undefined &&
          (event.run > this.lastProgressRun || event.run === this.progressRun)
        ) {
          this.progressRun = event.run;
          this.lastProgressRun = event.run;
        }
        this.emit({ type: "messageStarted", streamId: event.streamId });
        return;
      }
      case "messageDelta": {
        const stream = this.streaming.get(event.streamId);
        if (stream && stream.kind === "message")
          appendDelta(stream.content, event.delta.kind, event.delta.text);
        if (this.creditsProgress(event.run) && event.delta.text.length > 0)
          this.progress.modelOutput();
        if (teardownAware && this.tornDown) return;
        this.emit({
          type: "messageDelta",
          streamId: event.streamId,
          delta: event.delta,
        });
        return;
      }
      case "messageCompleted": {
        // A failed turn's error entry is the first anyone hears of the failure,
        // so the failure is recorded before it is appended or announced.
        if (
          event.stopReason === "error" &&
          !this.isStaleRun(event.run, event.unowned)
        )
          this.reportRunFailure(this.openRunId(), event.error, event.failure);
        // A failure listener may already have handed off this completion.
        if (teardownAware && this.tornDown) return;
        this.streaming.delete(event.streamId);
        const completed = {
          type: "messageCompleted",
          streamId: event.streamId,
        } as const;
        // A live listener can synchronously tear down the runtime. Put the
        // opted-in row inside its run before that listener can close the bracket.
        if (teardownAware) this.completedAssistantStream = event.streamId;
        else this.emit(completed);
        const raw = this.appendCompletedAssistant(event);
        if (teardownAware) this.emit(completed);
        this.emit({ type: "entryAppended", entry: projectForClient(raw) });
        return;
      }
      case "toolStarted": {
        // Tool streams can also be opened by observed host-command turns that did
        // not enter through prompt(); treat them as active runtime work.
        this.setRunning(true);
        const stream: StreamingToolEntry = {
          streamId: event.streamId,
          kind: "tool",
          toolCallId: event.toolCallId,
          name: event.name,
          ...(event.input !== undefined ? { input: event.input } : {}),
        };
        this.streaming.set(event.streamId, stream);
        if (this.creditsProgress(event.run))
          this.progress.toolStarted(event.toolCallId, event.name);
        // Record the tool call in the active message stream's content IN ORDER, so
        // a mid-turn reconnect overlay renders it at its true position (the tool
        // stream above supplies live output, merged by id in the projection).
        const active = [...this.streaming.values()].find(
          (s): s is StreamingMessageEntry => s.kind === "message",
        );
        if (active)
          active.content.push({
            type: "toolCall",
            toolCallId: event.toolCallId,
            name: event.name,
            input: event.input,
          });
        this.emit({
          type: "toolStarted",
          streamId: event.streamId,
          toolCallId: event.toolCallId,
          name: event.name,
          input: event.input,
        });
        return;
      }
      case "toolUpdated": {
        const stream = this.streaming.get(event.streamId);
        if (stream && stream.kind === "tool") stream.output = event.output;
        if (this.creditsProgress(event.run))
          this.progress.toolActivity(event.streamId);
        this.emit({
          type: "toolUpdated",
          streamId: event.streamId,
          output: event.output,
        });
        return;
      }
      case "toolCompleted": {
        // Usually reported live already (the `toolEnd` passthrough below);
        // the tracker ignores a tool that is no longer running.
        if (this.creditsProgress(event.run))
          this.progress.toolEnded(event.toolCallId, event.isError === true);
        this.streaming.delete(event.streamId);
        this.emit({ type: "toolCompleted", streamId: event.streamId });
        const raw = this.log.append({
          type: "message",
          role: "toolResult",
          toolCallId: event.toolCallId,
          ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
          content: event.content,
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(event.resultDiff !== undefined
            ? { resultDiff: event.resultDiff }
            : {}),
          // Written once, with the entry: the log is append-only, so a payload
          // that had not arrived by now is never added later.
          ...(event.cardPayload !== undefined
            ? { cardPayload: event.cardPayload }
            : {}),
          ...(event.providerMessageId !== undefined
            ? { providerMessageId: event.providerMessageId }
            : {}),
        } as LogEntryDraft) as ConversationRawEntry;
        this.emit({ type: "entryAppended", entry: projectForClient(raw) });
        return;
      }
      case "promptAccepted": {
        // Bind the trailing unbound user entry to its native id (bookkeeping only).
        const unbound = this.log.trailingUnboundUserEntry();
        if (unbound)
          this.log.bindUserEntry(unbound.id, event.providerMessageId);
        return;
      }
      case "entriesBound": {
        // Bind the turn that just completed against the provider's post-turn scan.
        // The scan reports the provider's WHOLE transcript, so the boundary this
        // turn opened at — where it started, and which prompts the provider
        // accepted into it — is what keeps the reconciliation to that turn
        // instead of backfilling or mis-pairing the session's history.
        this.log.bindScannedEntries(event.entries, {
          fromSeq: this.turnStartSeq,
          promptEntryIds: this.turnPromptEntryIds,
          ...(this.turnContinuation ? { continuation: true } : {}),
        });
        return;
      }
      case "runFailing":
        // The harness is about to tell its viewers; the failure comes first.
        if (!this.isStaleRun(event.run, event.unowned))
          this.reportRunFailure(
            this.openRunId(),
            event.errorMessage,
            event.failure,
          );
        return;
      case "runCompleted": {
        // A straggler of a run that is already over neither fails nor ends
        // the turn open now.
        if (this.isStaleRun(event.run, event.unowned)) return;
        // A callback in failure or status delivery can still close THIS run.
        // Its handoff is live until the transcript bracket actually closes.
        if (teardownAware) this.turnProviderRun ??= event.run;
        else if (event.run !== undefined)
          this.lastClosedProviderRun = Math.max(
            this.lastClosedProviderRun,
            event.run,
          );
        // Ahead of everything this completion writes or tells anyone. A run
        // ended on an abort someone asked for keeps an error only as context.
        if (event.stopReason === "error" && !event.abortRequested)
          this.reportRunFailure(
            this.openRunId(),
            event.errorMessage,
            event.failure,
          );
        if (teardownAware && this.tornDown) return;
        // Clear any streams the provider left dangling on a failed/aborted run.
        if (event.stopReason !== "end") {
          // The run its failure report names, so the row's failure and the
          // report share one identity.
          const failedRunId = this.openRunId();
          this.streaming.clear();
          this.emit({
            type: "runStatus",
            status: event.stopReason,
            ...(event.errorMessage ? { message: event.errorMessage } : {}),
            ...(failedRunId ? { runId: failedRunId } : {}),
          });
          if (teardownAware && this.tornDown) return;
        }
        // Adapter-observed completion is the authoritative end for out-of-band
        // turns; prompt()'s finally also calls this, so the normal path remains
        // idempotent. This is the only end that knows HOW the run stopped.
        const origin = this.turnOrigin;
        const engine = this.turnEngine;
        const completedRunId = this.turnRunId;
        this.rememberTeardownAnswer(event, event.stopReason);
        this.endTurn(
          event.stopReason,
          undefined,
          event.abortRequested === true,
          event.stopReason,
        );
        this.setRunning(false, completedRunId);
        const deferred = completedRunId
          ? this.deferredSettlements.get(completedRunId)
          : undefined;
        if (deferred) {
          deferred.completion = { origin };
          this.publishDeferredCompletion(deferred);
        } else
          emitRunCompleted(this.sessionId, event.stopReason, origin, engine);
        return;
      }
      case "passthrough": {
        // Transport-only: forward the verbatim host-command card envelope. A
        // live toolEnd is also the only evidence that a tool completed before
        // the adapter flushes the durable toolResult entry at messageCompleted.
        // Mirror that completion into the transient stream so reconnect/session
        // switch snapshots do not resurrect a completed tool as running.
        if (event.envelope.type === "toolEnd") {
          const stream = this.streaming.get(event.envelope.toolId);
          if (stream && stream.kind === "tool") {
            stream.output = event.envelope.output;
            stream.isError = event.envelope.isError;
            stream.done = true;
            // Final at completion: the transport serves it from here until
            // the durable entry, which carries its own copy, replaces the stream.
            if (event.envelope.cardPayload !== undefined)
              stream.cardPayload = event.envelope.cardPayload;
          }
          if (this.creditsProgress(event.run))
            this.progress.toolEnded(
              event.envelope.toolId,
              event.envelope.isError,
            );
          emitToolCompleted(this.sessionId);
        }
        this.emit({ type: "passthrough", envelope: event.envelope });
        return;
      }
      case "providerActivity":
        if (!this.creditsProgress(event.run)) return;
        if (event.kind === "output") this.progress.modelOutput();
        else if (event.kind === "response") this.progress.responseStarted();
        else this.progress.activity();
        return;
      case "providerRetry":
        if (!this.creditsProgress(event.run)) return;
        this.progress.retry({
          attempt: event.attempt,
          ...(event.maxAttempts !== undefined
            ? { maxAttempts: event.maxAttempts }
            : {}),
          ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
          ...(event.status !== undefined ? { status: event.status } : {}),
        });
        return;
      case "providerNotice": {
        const raw = this.log.append({
          type: "provider.notice",
          severity: event.severity,
          message: event.message,
          providerError: event.providerError,
          ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
          ...(event.maxAttempts !== undefined
            ? { maxAttempts: event.maxAttempts }
            : {}),
          ...(event.delayMs !== undefined ? { delayMs: event.delayMs } : {}),
          ...(event.phase !== undefined ? { phase: event.phase } : {}),
          ...(event.requestBytes !== undefined
            ? { requestBytes: event.requestBytes }
            : {}),
        } as LogEntryDraft) as ProviderNoticeEntry;
        this.emit({
          type: "entryAppended",
          entry: projectProviderNoticeForClient(raw),
        });
        return;
      }
      case "hostCommandDiscarded": {
        // A skipped phase (`/pr` clean commit/up-to-date push) leaves no card or
        // wrapper tool turn in the durable conversation, but it still closes
        // the boundary opened by the observed messageStarted event.
        this.streaming.clear();
        const completedRunId = this.turnRunId;
        this.endTurn();
        this.setRunning(false, completedRunId);
        return;
      }
      case "hostCommandResult": {
        // A synthetic host-command turn finished. Drop any transient streams it
        // opened (the wrapper assistant/tool turn) WITHOUT persisting them, then
        // append the single durable card entry + emit it for the reconnect path.
        this.streaming.clear();
        const raw = this.log.append({
          type: "command.result",
          commandId: `cmd-${event.card.id}`,
          name: event.name,
          card: event.card,
        } as LogEntryDraft) as HostCommandResultEntry;
        this.emit({
          type: "hostCommandAppended",
          entry: projectHostCommandForClient(raw),
        });
        // Host-command synthetic turns end with hostCommandResult instead of a
        // provider runCompleted event. Close the boundary so the next provider
        // run opens its own origin, baseline and durable run marker.
        const completedRunId = this.turnRunId;
        this.endTurn();
        this.setRunning(false, completedRunId);
        return;
      }
      case "sessionConfigChanged": {
        this.config = {
          ...this.config,
          ...(event.model !== undefined ? { model: event.model } : {}),
          ...(event.reasoning !== undefined
            ? { reasoning: event.reasoning }
            : {}),
        };
        this.emit({
          type: "sessionConfigChanged",
          config: this.snapshotConfig(),
        });
        return;
      }
    }
  }

  /* --------------------------- outward feed ------------------------------ */

  /** Whether an event of provider run `run` may move the current progress. */
  private creditsProgress(run: ProviderRunId | undefined): boolean {
    return run !== undefined && run === this.progressRun;
  }

  /** Add a subscriber. Returns an unsubscribe fn. Pair with {@link getSnapshot} via the runtime. */
  subscribe(listener: RuntimeEventListener): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  /** Current snapshot: durable client entries + run state + in-flight streams. */
  getSnapshot(): SessionSnapshot {
    const progress = this.progress.snapshot();
    return {
      sessionId: this.sessionId,
      runState: this.runState,
      entries: this.log.clientEntries(),
      streaming: [...this.streaming.values()],
      ...(progress ? { progress } : {}),
    };
  }

  /** What the running run has been observed doing; undefined when idle. */
  runProgress(): RunProgress | undefined {
    return this.progress.snapshot();
  }

  /** The full client timeline (conversation + host-command cards) for the transport projection. */
  clientTimeline(opts: { lazyBodies?: boolean } = {}): ClientTimelineEntry[] {
    return this.log.clientTimeline(opts);
  }

  /** The snapshot projection: full rows only where they are used — see the log. */
  clientTimelineForSnapshot(cachedFrom?: number): {
    timeline: ClientTimelineEntry[];
    contentFromRow: number;
  } {
    return this.log.clientTimelineForSnapshot(cachedFrom);
  }

  /** The lazy rows for a live `timelineDelta`. Treat them as read-only. */
  clientTimelineDelta(entryId: string): ClientTimelineEntry[] {
    const delivery = this.appendDelivery;
    if (delivery?.entryId !== entryId)
      return this.log.clientTimelineDelta(entryId);
    // Every adoption grows the raw log, including copies and provider bindings.
    // Read after the viewer flushes: a synchronous send can reenter the runtime.
    const rawCount = this.log.rawEntries().length;
    if (delivery.projection?.rawCount === rawCount)
      return delivery.projection.entries;
    const entries = this.log.clientTimelineDelta(entryId);
    delivery.projection = { rawCount, entries };
    return entries;
  }

  /** One in-flight stream by id — the authoritative live body a viewer subscribes to. */
  liveStream(streamId: string): StreamingEntry | undefined {
    return this.streaming.get(streamId);
  }

  loadTimelineBlock(
    entryId: string,
    blockIndex: number,
    kind: LazyBlockKind,
  ): unknown {
    return this.log.loadTimelineBlock(entryId, blockIndex, kind);
  }

  /** The entries before `beforeSeq` for a windowed transcript's "load earlier". */
  loadTimelineRange(
    beforeSeq: number,
    limit?: number,
  ): TimelineRangeResult | undefined {
    return this.log.clientTimelineRange(beforeSeq, limit);
  }

  /** The in-flight transient streams (the transport overlays these on the timeline). */
  streamingEntries(): StreamingEntry[] {
    return [...this.streaming.values()];
  }

  /** Normalized stats (message/tool counts + token/cost usage + live estimate). */
  contextInfo(opts: StatsOptions = {}): ContextInfo {
    return contextInfoFromSnapshot(this.getSnapshot(), opts);
  }

  private emit(event: RuntimeEvent): void {
    if (event.type !== "entryAppended") {
      this.deliver(event);
      return;
    }
    // Hold projected rows only during synchronous fan-out, and only compute
    // them on demand. A reentrant append gets its own delivery scope.
    const outer = this.appendDelivery;
    this.appendDelivery = { entryId: event.entry.id };
    try {
      this.deliver(event);
    } finally {
      this.appendDelivery = outer;
    }
  }

  /** Best-effort outward delivery — a throwing subscriber is isolated and never corrupts state. */
  private deliver(event: RuntimeEvent): void {
    const liveEdge =
      event.type === "messageStarted" ||
      event.type === "messageDelta" ||
      (event.type === "runStateChanged" && event.runState === "running");
    for (const listener of this.subscribers) {
      // An earlier subscriber may have closed the stream or run.
      if (liveEdge && this.tornDown && this.adapter.prepareForTeardown) break;
      try {
        listener(event);
      } catch {
        // isolate a faulty transport consumer
      }
    }
  }

  /* ------------------------------ config --------------------------------- */

  private snapshotConfig(): SessionConfig {
    return {
      ...(this.config.model ? { model: this.config.model } : {}),
      ...(this.config.reasoning ? { reasoning: this.config.reasoning } : {}),
      ...(this.availableModels
        ? { availableModels: this.availableModels }
        : {}),
    };
  }

  /** Resolve the session config, listing models via the adapter once (memoized). */
  async getConfig(): Promise<SessionConfig> {
    if (this.availableModels === undefined && this.adapter.listModels) {
      try {
        this.availableModels = await this.adapter.listModels();
      } catch {
        this.availableModels = []; // degrade gracefully — picker just has no catalog
      }
    }
    return this.snapshotConfig();
  }

  async setModel(model: SessionConfigModel): Promise<void> {
    await this.adapter.setModel(model);
    this.config = { ...this.config, model };
    this.emit({ type: "sessionConfigChanged", config: this.snapshotConfig() });
  }

  async setReasoning(level: string): Promise<void> {
    await this.adapter.setReasoning(level);
    this.config = { ...this.config, reasoning: level };
    this.emit({ type: "sessionConfigChanged", config: this.snapshotConfig() });
  }

  private appendCompletedAssistant(
    event: Extract<AdapterEvent, { type: "messageCompleted" }>,
  ): ConversationRawEntry {
    const origin = this.pendingAssistantOrigin;
    this.pendingAssistantOrigin = undefined;
    return this.log.append({
      type: "message",
      role: "assistant",
      ...(origin !== undefined ? { origin } : {}),
      content: event.content,
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
      ...(event.stopReason !== undefined
        ? { stopReason: event.stopReason }
        : {}),
      ...(event.error !== undefined ? { error: event.error } : {}),
      ...(event.providerMessageId !== undefined
        ? { providerMessageId: event.providerMessageId }
        : {}),
      ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
      ...(event.completedAt !== undefined
        ? { completedAt: event.completedAt }
        : {}),
    } as LogEntryDraft) as ConversationRawEntry;
  }

  /* ----------------------------- lifecycle ------------------------------- */

  /**
   * The session is going away — deleted, or its harness released — while its
   * provider may still be mid-turn. Called BEFORE anything stops observing it
   * (the harness store's own dispose, the runtime's unsubscribe), because
   * after that no completion can arrive to say how the run ended.
   *
   * An open run closes here as an end someone ASKED for: its opener and every
   * {@link subscribeSessionRunEnded} listener hear it once, and a failure the
   * run already reported keeps it a failure. A prompt still waiting on the
   * provider stops waiting, no new prompt is taken, and the idle edge offers
   * no queued work to a session that is leaving. Idempotent.
   */
  endForTeardown(): void {
    if (this.tornDown) return;
    this.tornDown = true;
    let handoff;
    try {
      handoff = this.adapter.prepareForTeardown?.();
    } catch {
      // A broken handoff cannot keep the turn or its waiters open.
    }
    if (this.turnOpen) {
      const { assistant, terminal } =
        !this.admittingPrompt &&
        !this.isStaleRun(
          handoff?.assistant?.run,
          handoff?.assistant?.unowned,
        ) &&
        !this.isStaleRun(handoff?.terminal?.run, handoff?.terminal?.unowned) &&
        (handoff?.assistant?.run === undefined ||
          handoff.terminal?.run === undefined ||
          handoff.assistant.run === handoff.terminal.run)
          ? (handoff ?? {})
          : {};
      if (
        terminal?.stopReason === "error" &&
        !terminal.abortRequested &&
        !this.turnFailed
      )
        this.reportRunFailure(
          this.openRunId(),
          terminal.errorMessage,
          terminal.failure,
        );
      let retained;
      if (assistant && assistant.streamId !== this.completedAssistantStream) {
        try {
          retained = this.appendCompletedAssistant(assistant);
        } catch {
          console.error(
            `[runtime] could not store the closing message in ${this.sessionId}`,
          );
        }
      }
      const stopReason = this.turnFailed
        ? "error"
        : (terminal?.stopReason ?? "aborted");
      if (terminal) this.rememberTeardownAnswer(terminal, stopReason);
      this.streaming.clear();
      this.endTurn(
        stopReason,
        undefined,
        terminal ? terminal.abortRequested === true : true,
        terminal?.stopReason,
      );
      // The retained row and terminal marker precede any reentrant viewer
      // callback (which may release the runtime and evict its log).
      if (assistant && retained) {
        this.emit({ type: "messageCompleted", streamId: assistant.streamId });
        this.emit({ type: "entryAppended", entry: projectForClient(retained) });
      }
    }
    this.setRunning(false);
    const pending = [...this.deferredSettlements].filter(
      ([, held]) => !held.finished,
    );
    const last = pending.at(-1);
    if (last) {
      const terminal = last[1].nativeOutcome ?? {
        runId: last[0],
        stopReason: "aborted" as const,
        abortRequested: true,
      };
      for (const [index, [, held]] of pending.entries())
        held.finish?.(terminal, last[1].failure, index === 0);
    }
    for (const wake of [...this.teardownWaiters]) wake();
    this.teardownWaiters.clear();
  }

  private rememberTeardownAnswer(
    terminal: Extract<AdapterEvent, { type: "runCompleted" }>,
    stopReason: AgentRunResult["stopReason"],
  ): void {
    const runId = this.openRunId();
    if (runId === undefined || !this.teardownAnswers.has(runId)) return;
    // Idle listeners can tear down a later turn before this prompt resolves.
    // The stand-in answer must not erase a result the runtime already closed.
    this.teardownAnswers.set(runId, {
      stopReason,
      ...(terminal.errorMessage !== undefined
        ? { errorMessage: terminal.errorMessage }
        : {}),
      ...(terminal.failure !== undefined ? { failure: terminal.failure } : {}),
    });
  }

  /** `work`'s answer, or `onTeardown` if the session is torn down first. */
  private untilTeardown<T>(work: Promise<T>, onTeardown: T): Promise<T> {
    if (this.tornDown && this.adapter.prepareForTeardown) {
      // The adapter can emit synchronously, before this waiter is installed.
      void work.catch(() => undefined);
      return Promise.resolve(onTeardown);
    }
    let wake: () => void = () => {};
    const torn = new Promise<T>((resolve) => {
      wake = () => resolve(onTeardown);
    });
    this.teardownWaiters.add(wake);
    return Promise.race([work, torn]).finally(() =>
      this.teardownWaiters.delete(wake),
    );
  }

  dispose(): void | Promise<void> {
    if (this.disposed) return;
    this.endForTeardown();
    this.disposed = true;
    this.progress.dispose();
    this.unsubscribeAdapter();
    this.subscribers.clear();
    this.runSubscribers.clear();
    this.streaming.clear();
    return this.adapter.dispose();
  }
}

/** Append a delta to the in-flight content, merging into a trailing same-kind block. */
function appendDelta(
  content: AgentContentBlock[],
  kind: "text" | "thinking",
  text: string,
): void {
  const last = content[content.length - 1];
  if (last && last.type === kind) last.text += text;
  else content.push({ type: kind, text });
}
