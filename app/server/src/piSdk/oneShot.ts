/**
 * Headless one-shot run against a pi agent session.
 *
 * The pi engine half of `runOneShot` (`harnesses/oneShot.ts`), the only caller
 * of `runPiOneShot` and `findPiModelExact`. `selectPiModelWithFallback` also
 * backs the models port's `piModelForSlot` (`harnesses/models.ts`). It builds
 * a locked-down resource loader (no extensions/skills/prompt-templates/context
 * files, custom system prompt), runs a single prompt against an in-memory
 * session, optionally exposing an explicit app-tool allowlist through the
 * direct AgentTool adapter, keeps the final answer's streamed text, races a
 * timeout, and disposes the session.
 */
import {
  DEFAULT_HELPER_MODEL,
  unavailableHarnessReason,
  type ThinkingLevel,
} from "@assistant/shared";
import type { AgentUsage } from "@assistant/shared/session";
import { CWD } from "../config.ts";
import { piAgentDir } from "../credentialProfiles.ts";
import type { AgentTool } from "../mcp/tool.ts";
import type { EngineGatewayAccess } from "../workerProtocol/engineMethods.ts";
import type { GatewayPiModelPort } from "./gatewayPiModelPort.ts";
import type { findModel } from "./models.ts";

// pi's SDK, the model registry and the tool adapter load on the first run:
// importing them costs ~0.75s, and `harnesses/oneShot.ts` is reached through
// the helper agents (commit messages, naming, memory, minutes) from most of the
// server long before any of them runs.
async function loadPi() {
  const { DefaultResourceLoader, SessionManager, createAgentSession } =
    await import("@earendil-works/pi-coding-agent");
  const {
    availableModelsForProfile,
    findModelForProfile,
    modelRuntimeForProfile,
  } = await import("./models.ts");
  const { toPiToolDefinitions } = await import("./agentToolAdapter.ts");
  return {
    DefaultResourceLoader,
    SessionManager,
    createAgentSession,
    availableModelsForProfile,
    findModelForProfile,
    modelRuntimeForProfile,
    toPiToolDefinitions,
  };
}

/**
 * The gateway port as a leased one-shot needs it, loaded on its first run as
 * the SDK is: the port imports pi statically.
 */
async function loadGatewayPort(
  access: EngineGatewayAccess,
  credentialProfileId: string,
): Promise<GatewayPiModelPort> {
  const { gatewayPiModelPort } = await import("./gatewayPiModelPort.ts");
  const { serverPiModelPort } = await import("./piModelPort.ts");
  const { compatProviderFeed } = await import("./compatProviderFeed.ts");
  return gatewayPiModelPort(access, credentialProfileId, {
    server: serverPiModelPort,
    compat: compatProviderFeed,
  });
}

/**
 * The gateway port serves no such model for the one-shot's profile. It has no
 * text of its own: `runOneShot` answers with its no-model message.
 */
export class PiGatewayModelUnavailableError extends Error {
  constructor() {
    super();
    this.name = "PiGatewayModelUnavailableError";
  }
}

/** Model handle as returned by pi's model registry (`findModel`/`getAvailable`). */
export type PiRegistryModel = NonNullable<ReturnType<typeof findModel>>;

/**
 * Resolve the model for a helper agent against the account it will actually run
 * on: the configured provider/model if that account offers it, otherwise the
 * recommended cheap fallback, then any available non-reasoning text model, then
 * any available model at all. Always scoped to one profile, through its
 * account model gate — a model handle from another account's registry would
 * not be usable here, and an OpenAI-compatible account falls back only within
 * its own endpoint's models.
 *
 * The fallback follows {@link DEFAULT_HELPER_MODEL}. It used to be
 * `github-copilot/gpt-4.1`, the catalog's last non-reasoning Copilot model; pi
 * 0.87 dropped it and every remaining Copilot model reports `reasoning: true`,
 * so the non-reasoning tier below now only ever matches other providers.
 */
export async function selectPiModelWithFallback(
  settings: { provider: string; modelId: string },
  credentialProfileId: string,
): Promise<PiRegistryModel | undefined> {
  const unavailable = unavailableHarnessReason(undefined, settings.provider);
  if (unavailable) throw new Error(unavailable);
  const { availableModelsForProfile, findModelForProfile } = await loadPi();
  const configured = await findModelForProfile(
    credentialProfileId,
    settings.provider,
    settings.modelId,
  );
  if (configured) return configured;

  const preferred = await findModelForProfile(
    credentialProfileId,
    DEFAULT_HELPER_MODEL.provider,
    DEFAULT_HELPER_MODEL.modelId,
  );
  if (preferred) return preferred;

  const available = await availableModelsForProfile(credentialProfileId);
  return (
    available.find((m) => !m.reasoning && m.input.includes("text")) ??
    available[0]
  );
}

/** The configured model if the account offers it; never a fallback. */
export async function findPiModelExact(
  settings: { provider: string; modelId: string },
  credentialProfileId: string,
): Promise<PiRegistryModel | undefined> {
  const { findModelForProfile } = await loadPi();
  return findModelForProfile(
    credentialProfileId,
    settings.provider,
    settings.modelId,
  );
}

export interface PiOneShotOptions {
  model: PiRegistryModel;
  /** OpenAI account this run authenticates as; also selects the private agent directory. */
  credentialProfileId: string;
  thinkingLevel: ThinkingLevel;
  /** Full system prompt for the locked-down resource loader. */
  systemPrompt: string;
  /** The single user prompt. */
  prompt: string;
  /** Reject the run after this many ms. */
  timeoutMs: number;
  /** Error message thrown on timeout. */
  timeoutMessage: string;
  /** Explicit app-tool allowlist. Built-in file/shell tools remain disabled. */
  tools?: AgentTool[];
  /**
   * The profile's server lease: the run's only credential when set, through
   * an in-memory runtime whose models all go to the gateway.
   */
  gateway?: EngineGatewayAccess;
}

export interface PiOneShotResult {
  /**
   * The answer: the last assistant message's text after its last tool call.
   * Commentary before a tool call is never part of it.
   */
  text: string;
  /** Normalized session usage, read from the session stats after the prompt completes. */
  usage: AgentUsage;
  /**
   * Set when the assistant turn did not end with a complete answer: an error,
   * an abort, or the output limit (`length`).
   */
  stopReason?: PiIncompleteStop;
  /** The assistant's error message when {@link stopReason} is set (may be empty). */
  errorMessage?: string;
}

type PiIncompleteStop = "error" | "aborted" | "length";

/**
 * A pi turn's stop reason when the turn did NOT end with a complete answer.
 * `length` is the output limit: the text so far is cut off, and a caller that
 * kept it would keep a truncated answer as if it were whole.
 */
export function piIncompleteStop(
  stopReason: string | undefined,
): PiIncompleteStop | undefined {
  return stopReason === "error" ||
    stopReason === "aborted" ||
    stopReason === "length"
    ? stopReason
    : undefined;
}

/**
 * Run a single pi prompt and return the assistant text + usage. By default the
 * run has no tools; callers may provide an explicit app-tool allowlist.
 * Throws on timeout or prompt failure; always disposes the session. With
 * `gateway` the model is the gateway port's, over SSE (the gateway refuses
 * WebSocket upgrades), and a model the port does not serve throws
 * {@link PiGatewayModelUnavailableError} before any session exists.
 */
export async function runPiOneShot(
  opts: PiOneShotOptions,
): Promise<PiOneShotResult> {
  const pi = await loadPi();
  const port =
    opts.gateway &&
    (await loadGatewayPort(opts.gateway, opts.credentialProfileId));
  try {
    return await runPiSession(opts, port, pi);
  } finally {
    port?.dispose();
  }
}

async function runPiSession(
  opts: PiOneShotOptions,
  port: GatewayPiModelPort | undefined,
  {
    DefaultResourceLoader,
    SessionManager,
    createAgentSession,
    modelRuntimeForProfile,
    toPiToolDefinitions,
  }: Awaited<ReturnType<typeof loadPi>>,
): Promise<PiOneShotResult> {
  const model = port
    ? await port.findForProfile(
        opts.credentialProfileId,
        opts.model.provider,
        opts.model.id,
      )
    : opts.model;
  if (!model) throw new PiGatewayModelUnavailableError();
  const loader = new DefaultResourceLoader({
    cwd: CWD,
    // PA-owned, profile-private agent directory — never a global `~/.pi`.
    agentDir: piAgentDir(opts.credentialProfileId),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    systemPrompt: opts.systemPrompt,
  });
  await loader.reload();

  const sessionManager = SessionManager.inMemory(CWD);
  const customTools = opts.tools?.length
    ? toPiToolDefinitions(opts.tools, {
        session: () => ({
          sessionId: sessionManager.getSessionId(),
          harness: "pi",
          agentType: "assistant",
          cwd: CWD,
          sessionManager: {
            getSessionId: () => sessionManager.getSessionId(),
            getBranch: () => sessionManager.getBranch(),
            appendCustomEntry: async (type, data) =>
              sessionManager.appendCustomEntry(type, data),
          },
        }),
      })
    : undefined;

  const { session } = await createAgentSession({
    cwd: CWD,
    modelRuntime: port
      ? await port.runtime(opts.credentialProfileId)
      : await modelRuntimeForProfile(opts.credentialProfileId),
    model,
    thinkingLevel: opts.thinkingLevel,
    sessionManager,
    resourceLoader: loader,
    ...(customTools
      ? { noTools: "builtin" as const, customTools }
      : { noTools: "all" as const }),
  });
  if (port) session.agent.transport = "sse";

  // The answer is the last assistant message's text after its last tool call:
  // commentary written before a tool call is not part of it.
  let text = "";
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start") {
      if (event.message.role === "assistant") text = "";
      return;
    }
    if (event.type !== "message_update") return;
    const ev = event.assistantMessageEvent;
    if (ev.type === "toolcall_start") text = "";
    else if (ev.type === "text_delta") text += ev.delta;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.prompt(opts.prompt, { expandPromptTemplates: false }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(opts.timeoutMessage)),
          opts.timeoutMs,
        );
      }),
    ]);
    // Fall back to the final committed assistant message when no deltas were
    // streamed, and surface an errored/aborted assistant stop to the caller.
    const finalAssistant = [...session.messages]
      .reverse()
      .find((message) => message.role === "assistant") as
      | { stopReason?: string; errorMessage?: string; content?: unknown }
      | undefined;
    if (!text.trim()) text = assistantMessageText(finalAssistant);
    const stats = session.getSessionStats();
    const usage: AgentUsage = {
      inputTokens: stats.tokens.input,
      outputTokens: stats.tokens.output,
      cacheReadTokens: stats.tokens.cacheRead,
      cacheCreationTokens: stats.tokens.cacheWrite,
      costUSD: stats.cost,
      ...(stats.contextUsage?.contextWindow !== undefined
        ? { contextWindowTokens: stats.contextUsage?.contextWindow }
        : {}),
    };
    const stopReason = piIncompleteStop(finalAssistant?.stopReason);
    return {
      text,
      usage,
      ...(stopReason
        ? { stopReason, errorMessage: finalAssistant?.errorMessage ?? "" }
        : {}),
    };
  } finally {
    if (timer) clearTimeout(timer);
    unsubscribe();
    session.dispose();
  }
}

/** The message's text after its last tool call, as the streamed answer is. */
function assistantMessageText(
  message: { content?: unknown } | undefined,
): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const lastToolCall = content.findLastIndex(
    (part) => part?.type === "toolCall",
  );
  return content
    .slice(lastToolCall + 1)
    .map((part) =>
      typeof part?.text === "string"
        ? part.text
        : typeof part?.content === "string"
          ? part.content
          : "",
    )
    .join("");
}
