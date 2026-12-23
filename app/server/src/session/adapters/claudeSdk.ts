/**
 * Claude SDK adapter. Presents an in-process Claude SDK session as a
 * {@link PromptableAdapter} emitting the normalized {@link AdapterEvent}
 * vocabulary the runtime ingests.
 *
 * The owning ClaudeSdkSession emits adapter-native events directly. This adapter
 * only drives the private prompt closure, forwards events, and exposes config
 * controls to the runtime path.
 */
import type { PromptAttachment, ThinkingLevel } from "@assistant/shared";
import type {
  PromptDelivery,
  SessionConfigModel,
} from "@assistant/shared/session";
import {
  claudeSessionModel,
  curatedClaudeModelIds,
} from "../../harnesses/curatedModels.ts";
import type { ProviderBinding } from "../log/identity.ts";
import type {
  AdapterEvent,
  AgentRunResult,
  ForkCapability,
  PromptableAdapter,
  PromptOptions,
  RunFailureFacts,
  SkillDispatch,
} from "./contract.ts";
import { runEngineStamp, type AdapterEventListener } from "./nativeEvents.ts";
import type { RunEngine } from "../log/rawEntry.ts";

export interface ClaudeSdkAdapterDriver {
  modelId?(): string | undefined;
  /** The account and effort a run opening now uses, for its engine stamp. */
  runFacts?(): { credentialProfileId?: string; thinkingLevel?: string };
  subscribeAdapterEvents(listener: AdapterEventListener): () => void;
  prompt(
    text: string,
    options?: {
      continuation?: boolean;
      clientRequestId?: string;
      hidden?: boolean;
      attachments?: PromptAttachment[];
      /** A skill turn: the frozen name, its model-only context, the typed text. */
      skillCommand?: string;
      turnContext?: string;
      titleText?: string;
    },
  ): Promise<void | "stopped">;
  /** The native plugin command for a frozen library skill: `/<plugin>:<name>`. */
  skillCommand?(name: string): string;
  /**
   * Hand a message to the RUNNING turn. Resolves once the CLI has decided:
   * `steer` when the turn took it at a tool step, `followUp` when it arrived
   * after the reply and runs next within the same run, `refused` when nothing
   * was sent, `withdrawn` when the turn ended (a Stop, a failure) and the CLI
   * confirmed it dropped the message unread, `uncertain` when the turn ended
   * without that confirmation — it may have been read.
   */
  steer(
    text: string,
    options?: {
      clientRequestId?: string;
      hidden?: boolean;
      attachments?: PromptAttachment[];
      /** Called synchronously when the CLI takes the message. */
      onAccepted?: (delivery: PromptDelivery) => void;
    },
  ): Promise<PromptDelivery | "refused" | "withdrawn" | "uncertain">;
  abort(): void;
  setModel(modelId: string): void | Promise<void>;
  setThinkingLevel(level: ThinkingLevel): void | Promise<void>;
}

export interface ClaudeSdkAdapterDeps {
  providerSessionId?: string;
}

const PROVIDER = "claude-sdk";

export function createClaudeSdkAdapter(
  sessionId: string,
  driver: ClaudeSdkAdapterDriver,
  deps: ClaudeSdkAdapterDeps = {},
): PromptableAdapter {
  return new ClaudeSdkAdapter(sessionId, driver, deps);
}

class ClaudeSdkAdapter implements PromptableAdapter {
  readonly provider = PROVIDER;
  readonly capabilities: ForkCapability = {
    // The SDK branches a transcript at any message uuid (`forkSession`'s
    // `upToMessageId`), so long as the turn carries a bound anchor.
    fork: "arbitrary",
    compact: false,
    // The CLI takes a message written mid-turn at its next tool step, or runs
    // it right after the reply — which of the two is known only later.
    steer: true,
    steerAcceptance: "deferred",
    attachments: true,
  };
  private readonly listeners = new Set<(event: AdapterEvent) => void>();
  private readonly unsubscribeDriver: () => void;
  private boundProviderSessionId: string | undefined;
  private lastError: string | undefined;
  private lastFailure: RunFailureFacts | undefined;
  private lastStopReason: AgentRunResult["stopReason"] | undefined;
  /** The newest provider run that completed; an older one's end is a straggler. */
  private lastCompletedRun = 0;

  constructor(
    readonly sessionId: string,
    private readonly driver: ClaudeSdkAdapterDriver,
    deps: ClaudeSdkAdapterDeps,
  ) {
    this.boundProviderSessionId = deps.providerSessionId;
    this.unsubscribeDriver = this.driver.subscribeAdapterEvents((event) =>
      this.onAdapterEvent(event),
    );
  }

  subscribe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  modelProvider(): string {
    return this.provider;
  }

  modelId(): string | undefined {
    return this.driver.modelId?.();
  }

  runEngine(): RunEngine {
    return runEngineStamp("claude-sdk", this.driver.runFacts?.(), {
      provider: this.modelProvider(),
      model: this.modelId(),
    });
  }

  getBinding(): ProviderBinding {
    return {
      provider: PROVIDER,
      ...(this.boundProviderSessionId
        ? { nativeId: this.boundProviderSessionId }
        : {}),
    };
  }

  skillDispatch(name: string): SkillDispatch {
    const command = this.driver.skillCommand?.(name);
    return command
      ? { command }
      : { refused: `/${name} cannot be invoked in this session.` };
  }

  async prompt(
    text: string,
    options: PromptOptions = {},
  ): Promise<AgentRunResult> {
    if (options.steer) {
      // Steer-or-nothing is never promised: a queued message the turn does not
      // fold in still runs after the reply, which is exactly the unasked-for
      // turn `steerOnly` forbids. Its callers fall back to their own queue.
      if (options.steerOnly) return { stopReason: "end", steered: false };
      const delivery = await this.driver.steer(text, {
        ...(options.clientRequestId
          ? { clientRequestId: options.clientRequestId }
          : {}),
        ...(options.hidden ? { hidden: true } : {}),
        ...(options.attachments?.length
          ? { attachments: options.attachments }
          : {}),
        ...(options.onSteerAccepted
          ? { onAccepted: options.onSteerAccepted }
          : {}),
      });
      if (delivery === "refused") return { stopReason: "end" };
      if (delivery === "withdrawn")
        return { stopReason: "end", steerWithdrawn: true };
      if (delivery === "uncertain")
        return {
          stopReason: "end",
          steerWithdrawn: true,
          steerUncertain: true,
        };
      return { stopReason: "end", steerDelivery: delivery };
    }
    this.lastError = undefined;
    this.lastFailure = undefined;
    this.lastStopReason = undefined;
    const outcome = await this.driver.prompt(text, {
      ...(options.continuation ? { continuation: true } : {}),
      ...(options.clientRequestId
        ? { clientRequestId: options.clientRequestId }
        : {}),
      ...(options.hidden ? { hidden: true } : {}),
      ...(options.attachments?.length
        ? { attachments: options.attachments }
        : {}),
      ...(options.skillCommand !== undefined
        ? { skillCommand: options.skillCommand }
        : {}),
      ...(options.turnContext ? { turnContext: options.turnContext } : {}),
      ...(options.titleText !== undefined
        ? { titleText: options.titleText }
        : {}),
    });
    // Stopped while waiting for admission: no run opened, nothing was sent.
    if (outcome === "stopped") return { stopReason: "aborted" };
    const stopReason =
      this.lastStopReason ?? (this.lastError ? "error" : "end");
    return this.lastError
      ? {
          stopReason: "error",
          errorMessage: this.lastError,
          ...(this.lastFailure ? { failure: this.lastFailure } : {}),
        }
      : { stopReason };
  }

  abort(): void {
    this.driver.abort();
  }

  async setModel(model: SessionConfigModel): Promise<void> {
    // A model change stays on this harness; moving engines is not a switch.
    if (model.provider !== PROVIDER)
      throw new Error(
        `${model.id} does not run on Claude; start a new session to use it.`,
      );
    await this.driver.setModel(model.id);
    this.emit({
      type: "sessionConfigChanged",
      model: { provider: PROVIDER, id: claudeSessionModel(model.id) },
    });
  }

  async setReasoning(level: string): Promise<void> {
    await this.driver.setThinkingLevel(level as ThinkingLevel);
    this.emit({ type: "sessionConfigChanged", reasoning: level });
  }

  async listModels(): Promise<SessionConfigModel[]> {
    return curatedClaudeModelIds().map((id) => ({ provider: PROVIDER, id }));
  }

  dispose(): void {
    this.unsubscribeDriver();
    this.listeners.clear();
  }

  private emit(event: AdapterEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // isolate a faulty consumer
      }
    }
  }

  private onAdapterEvent(event: AdapterEvent): void {
    // A completion naming a run that already ended belongs to no prompt now
    // pending: taking its error would fail a healthy newer run.
    if (event.type === "runCompleted" && event.unowned) return;
    if (event.type === "runCompleted" && event.run !== undefined) {
      if (event.run <= this.lastCompletedRun) return;
      this.lastCompletedRun = event.run;
    }
    if (event.type === "runCompleted") {
      this.lastStopReason = event.stopReason;
      this.lastError = event.errorMessage;
      this.lastFailure = event.failure;
    }
    this.emit(event);
  }
}
