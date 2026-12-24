/**
 * The provider-neutral adapter contract the runtime drives + ingests from. An
 * adapter wraps a backing engine ("harness") and turns it into a stream of
 * normalized {@link AdapterEvent}s plus normalized drive calls. It knows nothing
 * about the log or the transport.
 *
 * Both remaining harnesses (pi, claude-sdk) are in-process and promptable, so
 * both implement {@link PromptableAdapter}. The base {@link SessionAdapter}
 * (observe-only) is kept as a seam for a possible future external-process harness.
 *
 * Concrete pi / claude-sdk adapters implement this contract; runtime tests also
 * use scripted fake adapters for deterministic event ordering.
 */
import type {
  AgentContentBlock,
  AgentStopReason,
  AgentUsage,
  PromptDelivery,
  SessionConfigModel,
} from "@assistant/shared/session";
import type {
  PromptAttachment,
  ProviderErrorKind,
  ServerMessage,
} from "@assistant/shared";
import type { ProviderBinding } from "../log/identity.ts";
import type { HostCommandCard, RunEngine } from "../log/rawEntry.ts";
import type { MessageDelta } from "@assistant/shared/runtime";

export type { MessageDelta };

/**
 * Normalized events an adapter emits as a run proceeds. The runtime translates
 * these into log appends + outward `RuntimeEvent`s (see `../runtime/events.ts`).
 * `streamId` is the adapter's transient id for an in-flight message/tool; durable
 * entries are keyed separately by the log's `id`/`seq`.
 *
 * `run` is the PROVIDER RUN that produced an event, numbered by the harness and
 * increasing for the adapter's lifetime ({@link ProviderRunId}). The runtime
 * reads it for live progress only, which it credits to the run its current
 * turn opened and to no other; transcript handling never looks at it.
 */
export type AdapterEvent =
  | { type: "messageStarted"; streamId: string; run?: ProviderRunId }
  | {
      type: "messageDelta";
      streamId: string;
      delta: MessageDelta;
      run?: ProviderRunId;
    }
  | {
      type: "messageCompleted";
      streamId: string;
      content: AgentContentBlock[];
      model?: string;
      usage?: AgentUsage;
      stopReason?: AgentStopReason;
      /** Human-readable provider error, present when the turn ended in `error`. */
      error?: string;
      /** Structured facts about `error`, when the harness classified it. */
      failure?: RunFailureFacts;
      providerMessageId?: string;
      startedAt?: string;
      completedAt?: string;
      run?: ProviderRunId;
      /** Emitted with no run open: it belongs to no turn (see `runCompleted`). */
      unowned?: true;
    }
  | {
      type: "toolStarted";
      streamId: string;
      toolCallId: string;
      name: string;
      input?: unknown;
      run?: ProviderRunId;
    }
  | {
      type: "toolUpdated";
      streamId: string;
      output: string;
      run?: ProviderRunId;
    }
  | {
      type: "toolCompleted";
      streamId: string;
      toolCallId: string;
      toolName?: string;
      content: AgentContentBlock[];
      isError?: boolean;
      providerMessageId?: string;
      /** Rendering-only provider display diff with real file line numbers (pi edit tools). */
      resultDiff?: string;
      /** Rendering-only card payload the server captured for the call; never model context. */
      cardPayload?: string;
      run?: ProviderRunId;
    }
  /** The provider accepted the pending prompt and assigned it a native id. */
  | { type: "promptAccepted"; providerMessageId: string }
  /**
   * The provider's persisted conversation entries IN NATIVE ORDER, recovered AFTER
   * a turn so EVERY entry — user, assistant AND tool result — can be bound to its
   * native id (the fork/resume anchor). pi emits this from its post-turn file scan;
   * the runtime hands it to `SessionLog.bindScannedEntries`.
   *
   * This is NOT positionally aligned with our log: a harness may write several
   * assistant messages (and their tool results) for the one turn our log aggregates
   * into a single assistant entry. The reconciliation therefore matches on turn
   * structure and tool call ids, so each row carries the calls it answers
   * (`toolCallId`) or declares (`toolCallIds`).
   */
  | {
      type: "entriesBound";
      entries: {
        role: "user" | "assistant" | "toolResult";
        providerMessageId: string;
        /** Native-only host continuation prompt, not an app user entry. */
        continuation?: true;
        /** Tool result: the call it answers. */
        toolCallId?: string;
        /** Assistant message: the calls it declares. */
        toolCallIds?: string[];
        /** Assistant message: it declares a call whose id could not be read. */
        unidentifiedToolCalls?: true;
      }[];
    }
  /**
   * A harness wire envelope the runtime forwards to the client VERBATIM for live
   * rendering (for example completed `toolEnd` envelopes and host-command result
   * cards). Transport-only; this event itself is not persisted. Host-command
   * cards that must survive reconnect/history are also emitted as
   * `hostCommandResult` so the runtime can append a durable `command.result`.
   */
  | { type: "passthrough"; envelope: ServerMessage; run?: ProviderRunId }
  /**
   * A host command (`/commit`, `/compact`) produced its DURABLE result card. The
   * runtime persists it as a `command.result` log entry and re-shows it on
   * reconnect. The live card was already forwarded via `passthrough`, so the
   * transport does NOT re-render this; it only closes the synthetic turn. Emitted
   * INSTEAD of `messageCompleted` for the synthetic host-command turn, so the
   * wrapper assistant/tool turn never becomes a dangling conversation entry.
   */
  | { type: "hostCommandResult"; name: string; card: HostCommandCard }
  /** A normal skipped host-command phase: close its transient wrapper without persisting it. */
  | { type: "hostCommandDiscarded" }
  /** A durable provider retry/failure diagnostic, retained outside model context. */
  | {
      type: "providerNotice";
      severity: "warning" | "error";
      message: string;
      providerError: import("@assistant/shared").ProviderErrorInfo;
      attempt?: number;
      maxAttempts?: number;
      delayMs?: number;
      phase?: string;
      requestBytes?: number;
    }
  /**
   * The provider did something with no delta event of its own. Carries no
   * content: it only moves the run's observed progress, so emit it per
   * observed provider event and never on a timer.
   * - `output`: the model produced content — a tool call chosen, its
   *   arguments being written. The kind that ends a wait.
   * - `response`: a response started (headers, `message_start`), with no
   *   content yet. Ends a reported retry, not the wait for output.
   * - `lifecycle`: anything else — block and message ends, usage and stop
   *   metadata, signatures. Proof the provider is alive, never output.
   */
  | {
      type: "providerActivity";
      kind: ProviderActivityKind;
      run: ProviderRunId;
    }
  /**
   * The provider is retrying a failed request, as the harness reported it.
   * Transient: it feeds the run's observed progress only; a durable
   * diagnostic is a separate `providerNotice`.
   */
  | {
      type: "providerRetry";
      attempt: number;
      maxAttempts?: number;
      delayMs?: number;
      /** HTTP status of the failed request, when there was a response. */
      status?: number;
      run: ProviderRunId;
    }
  /** The run finished; `error`/`aborted` are surfaced as transport-only status. */
  | {
      type: "runCompleted";
      stopReason: "end" | "error" | "aborted";
      errorMessage?: string;
      /** What the harness knew about an `error` as structured fields. */
      failure?: RunFailureFacts;
      /**
       * The run ended on an abort someone ASKED for (a Stop, a stand-down). An
       * `error` beside it is context the run retained — an earlier failed
       * attempt — not why it stopped. A provider-side abort never sets it.
       */
      abortRequested?: true;
      /**
       * The provider run this completion closes. A consumer compares it with
       * the run its open turn belongs to, so a straggler of an earlier run can
       * neither fail nor end a newer one.
       */
      run?: ProviderRunId;
      /**
       * The emitter had no run open: a repeat or straggler of a run it already
       * closed. It belongs to no turn — not even one whose first message has
       * not arrived yet — and no consumer may act on it.
       */
      unowned?: true;
    }
  /**
   * The harness has decided the open run failed and is about to tell its own
   * viewers. Emitted BEFORE any harness-facing broadcast of that failure, so
   * the runtime records it first. Never emitted for an abort someone asked
   * for. The run's completion still follows.
   */
  | {
      type: "runFailing";
      errorMessage?: string;
      failure?: RunFailureFacts;
      run?: ProviderRunId;
      unowned?: true;
    }
  /** Model/reasoning selection changed (e.g. provider applied a setModel). */
  | {
      type: "sessionConfigChanged";
      model?: SessionConfigModel;
      reasoning?: string;
    };

/**
 * A failed run's classification as the harness determined it, carried beside
 * the human-readable message so a consumer never has to re-read that prose.
 * `resetAtMs` is present only when the provider reported the limit's reset as
 * a structured field; it is never derived from wording.
 */
export interface RunFailureFacts {
  kind: ProviderErrorKind;
  resetAtMs?: number;
  /** Named limit scope, only when provider evidence identifies a model cap. */
  limitModel?: string;
  /** Narrow dead-login evidence derived from the raw error before display sanitization. */
  loginDeath?: true;
  /**
   * The credential gateway refused because the account needs a new login: the
   * only dead-login evidence for a gateway-served account (`loginEnded`).
   */
  gatewayNeedsLogin?: true;
  /** OpenAI explicitly rejected opaque reasoning after a cross-account replay. */
  encryptedReasoningRejected?: true;
  /**
   * The provider refused the content for possible cybersecurity risk
   * (`refusalCategory: "cyber"`): an enterprise account may run it.
   */
  cyberRefusal?: true;
  /**
   * The concrete model id the provider refused to run on this account
   * (`kind: "model_unavailable"`), only when the harness named the id it
   * executed and the provider's wording names that same id or none
   * (`providerErrors.ts` `runFailureFacts`). It marks that model unavailable
   * for the account (`harnesses/modelUnavailability.ts`).
   */
  unavailableModelId?: string;
  /**
   * PA decided the run's failure itself, without the session's provider: a
   * refusal before any provider call (an account not entitled to the model),
   * or a host command's own failure (`hostSlashCommands.ts`). This is not
   * provider evidence. Health, benches, switches and retries ignore such a
   * run's failure. Never set it on a failure of the session's own provider
   * call.
   */
  localPolicy?: true;
}

/**
 * A provider run as its harness numbers it: opened when the harness starts
 * driving the provider for a turn, closed when that turn is over, and never
 * reused by the same adapter. An event outside any open run carries none.
 */
export type ProviderRunId = number;

export type ProviderActivityKind = "output" | "response" | "lifecycle";

/** The result of one `prompt()` run. A failed run RESOLVES with `error` (the runtime throws it). */
export interface AgentRunResult {
  stopReason: "end" | "error" | "aborted";
  errorMessage?: string;
  failure?: RunFailureFacts;
  code?: string;
  /**
   * Answers a {@link PromptOptions.steerOnly} request: `false` means the turn was
   * already over and NOTHING was sent. Only that mode sets it — an ordinary
   * prompt or an opportunistic steer leaves it undefined.
   */
  steered?: boolean;
  /**
   * Answers an opportunistic steer to an adapter whose
   * {@link ForkCapability.steerAcceptance} is `"deferred"`: how the provider
   * took the message. Absent means it took nothing — the message was withdrawn
   * or never sent — so the caller treats the session as busy.
   */
  steerDelivery?: PromptDelivery;
  /**
   * With no `steerDelivery`: the message WAS handed to the provider, and the
   * turn ended (a Stop, a failure) before it read it. Still nothing was
   * recorded, but the caller holds the only copy of what the user wrote.
   */
  steerWithdrawn?: boolean;
  /**
   * With `steerWithdrawn`: the provider never confirmed it dropped the message
   * unread, so it may have been read before the turn ended.
   */
  steerUncertain?: boolean;
}

export interface PromptOptions {
  /** Retry an existing user turn without a new app-owned user entry. Server-only. */
  continuation?: boolean;
  clientRequestId?: string;
  /** Hidden prompts (e.g. resume-with-answers) are not echoed as a user bubble by the client. */
  hidden?: boolean;
  /**
   * Files the user attached to this prompt. The adapter saves them + threads them
   * to the model (pi and claude-sdk); the runtime records attachment content
   * blocks on the durable user entry. Adapters whose `capabilities.attachments` is
   * false ignore them.
   */
  attachments?: PromptAttachment[];
  /** Accept as a steering/follow-up prompt if the provider supports mid-turn input. */
  steer?: boolean;
  /**
   * Steer or do NOTHING — never fall back to starting a turn.
   *
   * `steer` alone is decided twice: once by the runtime's `runState` and again by
   * the driver's own live streaming state. A turn ending between those two reads
   * makes the driver start a fresh turn, which the caller then hears about as a
   * successful steer. A human clicking mid-turn rarely loses that race; an
   * automatic sender does, because the events that produce its message are the
   * same events that end turns. This mode moves the decision into the driver,
   * which holds the authoritative state, and reports back through
   * {@link AgentRunResult.steered} so the caller can fall back deliberately.
   */
  steerOnly?: boolean;
  /**
   * Deferred steers only: called SYNCHRONOUSLY the moment the provider takes the
   * message, before the adapter commits anything after it (a reply, the run's
   * end). The runtime appends the user entry here, which is the only way it
   * lands inside the run and ahead of the reply the model then writes; awaiting
   * the answer would resume only after both. Must not throw.
   */
  onSteerAccepted?: (delivery: PromptDelivery) => void;
  /**
   * Skill turns only: model-only context (memory, deferred facts, the Plan
   * hint) the adapter delivers WITHOUT binding it as command input. Ordinary
   * turns carry their context prepended to the text instead.
   */
  turnContext?: string;
  /** The human text automatic naming reads when the text sent differs from it. */
  titleText?: string;
  /** The frozen library skill this turn's native command invokes. */
  skillCommand?: string;
}

/**
 * How an adapter dispatches `/<name>` for one frozen library skill: the native
 * command prefix the text sent starts with, or why it cannot. Synchronous and
 * side-effect free, so the runtime can ask before it claims anything.
 */
export type SkillDispatch = { command: string } | { refused: string };

export interface ForkCapability {
  fork: "arbitrary" | "lastTurn" | "none";
  compact: boolean;
  /** Whether the adapter can accept a steering prompt while a turn is running. */
  steer?: boolean;
  /**
   * `"deferred"`: the provider decides only LATER whether a steer joined the
   * running turn or came after its reply (the Claude CLI queues the message and
   * folds it in at the next tool step, or runs it next). The runtime then
   * appends the user entry when the adapter answers with
   * {@link AgentRunResult.steerDelivery}, so a late message lands after the
   * reply it missed, and nothing at all when the adapter withdrew it.
   */
  steerAcceptance?: "deferred";
  /** Whether the adapter forwards prompt attachments to the model. */
  attachments: boolean;
}

/** Observe/drive-externally surface. Nothing implements ONLY this today. */
interface SessionAdapter {
  readonly provider: string;
  /** Subscribe to the adapter's normalized event stream. Returns an unsubscribe fn. */
  subscribe(listener: (event: AdapterEvent) => void): () => void;
  /** The current native binding (provider + native id + restore detail). */
  getBinding(): ProviderBinding;
  /** Per-provider capabilities (fork/compact). */
  readonly capabilities: ForkCapability;
  dispose(): void | Promise<void>;
}

export interface AdapterTeardown {
  /** One assistant completion for the active run, if there is content to keep. */
  assistant?: Extract<AdapterEvent, { type: "messageCompleted" }>;
  /** Only a provider outcome already sealed before the notification. */
  terminal?: Extract<AdapterEvent, { type: "runCompleted" }>;
}

/** A {@link SessionAdapter} that also owns its conversation and accepts prompts. */
export interface PromptableAdapter extends SessionAdapter {
  /** The live model provider at run start, not a persisted session projection. */
  modelProvider?(): string | undefined;
  /** The live model id, for model-scoped account evidence. */
  modelId?(): string | undefined;
  /**
   * The engine a run opening now runs on (harness, account, model, effort),
   * stamped on its `run.started` marker for history readers.
   */
  runEngine?(): RunEngine;
  /** Run one prompt to completion. Resolves with the run result (errors resolve, not reject). */
  prompt(text: string, options?: PromptOptions): Promise<AgentRunResult>;
  abort(): void | Promise<void>;
  /**
   * Opt in to synchronous transcript handoff after runtime admission closes,
   * before it closes the run or unsubscribes. Retire the adapter's event stream
   * and return already accepted content, marked aborted if still in flight.
   * Do not emit events, do native I/O or wait here. The runtime persists the
   * message at most once and owns run closure; `dispose` still owns cleanup.
   */
  prepareForTeardown?(): AdapterTeardown | undefined;
  setModel(model: SessionConfigModel): void | Promise<void>;
  setReasoning(level: string): void | Promise<void>;
  /** Optional model catalog for the picker; a missing/failed list degrades to empty. */
  listModels?(): Promise<SessionConfigModel[]>;
  /**
   * The native dispatch for a frozen library skill (`/<name> <args>` from the
   * composer). An adapter without it refuses every skill invocation.
   */
  skillDispatch?(name: string): SkillDispatch;
}
