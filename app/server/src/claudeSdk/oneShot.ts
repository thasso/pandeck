/**
 * Headless one-shot run against the in-process Claude Agent SDK.
 *
 * The Claude engine half of `runOneShot` (`harnesses/oneShot.ts`), which routes
 * a helper run here when its configured provider is the Claude SDK
 * (`claude-sdk`) and is the only caller.
 *
 * It runs a single `query()` with no native file/shell tools, no project/user
 * setting sources (so CLAUDE.md / user settings can't leak in), and optionally
 * an explicit app-tool allowlist through the in-process MCP bridge. It
 * returns the answer (the last API message's text after its last tool call)
 * and normalized token usage. A timeout aborts the underlying query.
 */
import { randomUUID } from "node:crypto";
import { CWD } from "../config.ts";
import { claudeSdkExecutableOptions } from "../runtimeAssets.ts";
import { claudeProfileEnvironment } from "../credentialProfiles.ts";
import { claudeGatewayEnvironment } from "../claudeChildEnvironment.ts";
import { MCP_SERVER_NAME } from "../mcp/names.ts";
import {
  createSessionToolServer,
  type SessionToolServer,
} from "../mcp/sessionToolServer.ts";
import type { AgentTool } from "../mcp/tool.ts";
import {
  assistantProviderError,
  type AssistantBlock,
  type ClaudeAssistantMessage,
  claudeModelNotFound,
  isToolResultUserMessage,
  mapAssistantBlocks,
  mapResultEpochUsage,
  resultProviderError,
  type ClaudeUsage,
} from "./messageMapper.ts";
import {
  CLAUDE_SDK_HARNESS_SETTINGS,
  reasoningToThinking,
} from "./modelSettings.ts";
import {
  buildRealClaudeSdkSeam,
  type ClaudeSdkOptions,
  type ClaudeSdkSeam,
  type ClaudeSdkUserMessage,
} from "./sdkSeam.ts";
import type { EngineGatewayAccess } from "../workerProtocol/engineMethods.ts";
import type { ThinkingLevel } from "@assistant/shared";

/** All native Claude tools explicitly disallowed for every helper run. */
const ALL_NATIVE_TOOLS = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "TodoRead",
  "TodoWrite",
  "NotebookRead",
  "NotebookEdit",
];

/** The failure of a run that reached the model's output limit mid-answer. */
export const OUTPUT_LIMIT_FAILURE =
  "The model reached its output limit before finishing.";
export interface RunClaudeSdkOneShotInput {
  /** Model alias/id (opus/sonnet/haiku, or anything resolvable to one). */
  modelId: string;
  /**
   * The concrete id the alias runs on this run's account, resolved by the
   * caller (`harnesses/claudeModelResolution.ts`); passed to the SDK verbatim.
   */
  sdkModelId: string;
  thinkingLevel: ThinkingLevel;
  /** Full system prompt (replaces the default — a custom prompt). */
  systemPrompt: string;
  /** The single user prompt. */
  prompt: string;
  /** The isolated Claude account the run signs in as. */
  credentialProfileId: string;
  /** The profile's server lease: the child's only credential when set. */
  gateway?: EngineGatewayAccess;
  /** Abort the query after this many ms. Defaults to 60s. */
  timeoutMs?: number;
  /** Error thrown on timeout. */
  timeoutMessage?: string;
  /** Explicit app-tool allowlist. Native Claude tools remain disabled. */
  tools?: AgentTool[];
  /** Maximum model/tool turns when tools are enabled. */
  maxTurns?: number;
  /** Binary documents (e.g. a PDF) attached to the single user turn as content blocks. */
  documents?: Array<{ mimeType: string; dataBase64: string }>;
}

export interface ClaudeSdkOneShotResult {
  /**
   * The answer: the last API message's text after its last tool call. Earlier
   * turns' text is commentary and never part of it, so a final turn with only
   * reasoning answers "" however much the earlier turns said.
   */
  text: string;
  usage: ClaudeUsage;
  /**
   * Set when the run's result was not a success (an `error*` subtype) or the
   * model reached its output limit. The text is whatever the model wrote
   * before that, possibly nothing.
   */
  failure?: string;
  failureStatus?: number;
  /**
   * The failure is the API's model-not-found answer (`claudeModelNotFound`):
   * this account cannot run the id the run executed.
   */
  failureModelUnavailable?: true;
}

/**
 * The API message a block delivery belongs to (`message.id`), or undefined
 * when the delivery carries none. Unlike `assistantMessageId`, never the
 * per-delivery uuid: that would split one API message into many.
 */
function apiMessageId(message: ClaudeAssistantMessage): string | undefined {
  const id = (message.message as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** Test seam override; defaults to the real installed SDK. */
let seamFactory: () => Promise<ClaudeSdkSeam> = buildRealClaudeSdkSeam;

/** Inject a fake seam (tests only). */
export function setClaudeSdkOneShotSeam(
  factory: () => Promise<ClaudeSdkSeam>,
): void {
  seamFactory = factory;
}

function oneShotEnvironment(
  input: RunClaudeSdkOneShotInput,
): Record<string, string> {
  const env = claudeProfileEnvironment(input.credentialProfileId);
  return input.gateway ? claudeGatewayEnvironment(env, input.gateway) : env;
}

function buildOneShotOptions(
  input: RunClaudeSdkOneShotInput,
  abortController: AbortController,
  toolServer?: SessionToolServer,
): ClaudeSdkOptions {
  return {
    cwd: CWD,
    abortController,
    ...claudeSdkExecutableOptions(),
    env: oneShotEnvironment(input),
    model: input.sdkModelId,
    systemPrompt: input.systemPrompt,
    // Native tools and inherited settings stay disabled. A caller-supplied
    // app-tool allowlist is mounted only through the private pa MCP namespace.
    tools: [],
    disallowedTools: ALL_NATIVE_TOOLS,
    settingSources: [],
    // Disable Claude's native auto-memory globally; our in-app Memory is the
    // single authoritative memory surface (see CLAUDE_SDK_HARNESS_SETTINGS).
    settings: CLAUDE_SDK_HARNESS_SETTINGS,
    // Pinned: an omitted mode is left to Claude Code, which can start in auto
    // mode and let its classifier decide tool calls instead of `canUseTool`.
    permissionMode: "default",
    maxTurns: toolServer ? (input.maxTurns ?? 8) : 1,
    ...(toolServer
      ? {
          strictMcpConfig: true,
          mcpServers: {
            [MCP_SERVER_NAME]: {
              type: "sdk" as const,
              name: MCP_SERVER_NAME,
              instance: toolServer.server as never,
            },
          },
          canUseTool: async (
            toolName: string,
            toolInput: Record<string, unknown>,
          ) =>
            toolName.startsWith(`mcp__${MCP_SERVER_NAME}__`)
              ? { behavior: "allow" as const, updatedInput: toolInput }
              : {
                  behavior: "deny" as const,
                  message: `Tool ${toolName} is not enabled for this helper agent.`,
                },
        }
      : { allowedTools: [] }),
    ...reasoningToThinking(input.thinkingLevel, input.modelId),
  } as ClaudeSdkOptions;
}

/**
 * Streaming-input prompt carrying binary documents (e.g. a PDF) as content
 * blocks alongside the text prompt in one user turn. Completing the generator
 * signals end-of-input so the single turn runs to a result.
 */
async function* documentPrompt(
  input: RunClaudeSdkOneShotInput,
  sessionId: string,
): AsyncGenerator<ClaudeSdkUserMessage> {
  const content = [
    ...(input.documents ?? []).map((doc) => ({
      type: "document" as const,
      source: {
        type: "base64" as const,
        media_type: doc.mimeType,
        data: doc.dataBase64,
      },
    })),
    { type: "text" as const, text: input.prompt },
  ];
  yield {
    type: "user",
    parent_tool_use_id: null,
    session_id: sessionId,
    message: { role: "user", content },
  } as ClaudeSdkUserMessage;
}

/**
 * Run a single Claude SDK helper query and return the assistant text + usage.
 * App tools are absent by default and explicit when supplied. Throws on timeout
 * or abort; an error result is reported as {@link ClaudeSdkOneShotResult.failure}.
 */
export async function runClaudeSdkOneShot(
  input: RunClaudeSdkOneShotInput,
): Promise<ClaudeSdkOneShotResult> {
  const seam = await seamFactory();
  const abortController = new AbortController();
  const sessionId = `one-shot-${randomUUID()}`;
  const sessionManager = {
    getSessionId: () => sessionId,
    getBranch: () => [] as unknown[],
    appendCustomEntry: async () => undefined,
  };
  const toolServer = input.tools?.length
    ? createSessionToolServer({
        sessionId,
        harness: "claude-sdk",
        tools: () => input.tools ?? [],
        session: () => ({
          sessionId,
          harness: "claude-sdk",
          agentType: "assistant",
          cwd: CWD,
          sessionManager,
        }),
      })
    : undefined;
  const timeoutMs = input.timeoutMs ?? 60_000;
  const timeoutMessage =
    input.timeoutMessage ?? "Claude SDK one-shot agent timed out.";

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, timeoutMs);

  // The answer is the last API message's text after its last tool call. The
  // SDK delivers one assistant message per content block, consecutive blocks
  // sharing their API message's id: a new id starts a new turn, so earlier
  // turns' text (before or after their tool call) is never part of it. A
  // delivery without an id starts one only after a tool result.
  let text = "";
  let answerMessageId: string | undefined;
  let toolResultSinceAnswer = false;
  let usage: ClaudeUsage = {};
  let resultError: string | undefined;
  let failureStatus: number | undefined;
  // The structured signal of a model-not-found failure, from whichever of the
  // synthetic assistant message and the result carries it.
  let modelUnavailable = false;

  try {
    const query = seam.query({
      prompt: input.documents?.length
        ? documentPrompt(input, sessionId)
        : input.prompt,
      options: buildOneShotOptions(input, abortController, toolServer),
    });
    for await (const message of query) {
      if (message.type === "assistant") {
        // An API failure arrives as a synthetic assistant message whose text
        // is the provider's wording, never model output.
        const providerError = assistantProviderError(message);
        if (providerError) {
          resultError ??=
            providerError.text || `Claude API error: ${providerError.kind}`;
          if (claudeModelNotFound({ reason: providerError.kind }))
            modelUnavailable = true;
          continue;
        }
        const messageId = apiMessageId(message);
        if (
          messageId !== undefined
            ? messageId !== answerMessageId
            : toolResultSinceAnswer
        )
          text = "";
        if (messageId !== undefined) answerMessageId = messageId;
        toolResultSinceAnswer = false;
        for (const block of mapAssistantBlocks(message) as AssistantBlock[]) {
          // Text before a tool call is commentary on the way to the answer.
          if (block.type === "toolUse") text = "";
          else if (block.type === "text") text += block.text;
        }
        // Cut off at the output limit: the text so far is not the answer.
        if (message.message.stop_reason === "max_tokens")
          resultError ??= OUTPUT_LIMIT_FAILURE;
      } else if (message.type === "user") {
        if (isToolResultUserMessage(message)) toolResultSinceAnswer = true;
      } else if (message.type === "result") {
        // A one-shot query runs once, so the epoch running total IS this run.
        usage = mapResultEpochUsage(message);
        const failed = resultProviderError(message);
        if (failed) {
          resultError ??=
            failed.text || `Claude SDK run ended with: ${failed.reason}`;
          failureStatus ??= failed.statusCode;
          if (claudeModelNotFound(failed)) modelUnavailable = true;
        }
      }
    }
  } catch (err) {
    if (timedOut) throw new Error(timeoutMessage);
    // SDK process wrappers must not discard an already reported API failure.
    if (resultError)
      throw Object.assign(new Error(resultError, { cause: err }), {
        status: failureStatus,
        ...(modelUnavailable ? { modelUnavailable: true as const } : {}),
      });
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
    await toolServer?.close().catch(() => {});
  }

  if (timedOut) throw new Error(timeoutMessage);
  return {
    text,
    usage,
    ...(resultError ? { failure: resultError } : {}),
    ...(failureStatus !== undefined ? { failureStatus } : {}),
    ...(resultError && modelUnavailable
      ? { failureModelUnavailable: true as const }
      : {}),
  };
}
