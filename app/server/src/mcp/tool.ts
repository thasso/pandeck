/**
 * The app's own, harness-neutral tool interface. Every domain tool (see
 * `src/tools/`) is an {@link AgentTool}; the per-session MCP server exposes them
 * over MCP. Nothing in this folder may import the pi or Claude SDKs — the pi
 * harness adapts these tools into its own definitions
 * (`piSdk/agentToolAdapter.ts`), the Claude harness mounts the server
 * in-process (`claudeSdk/`). In an interactive session of either, a call runs
 * on the server through the session's Worker ({@link AppToolExecutor}).
 */
import type { AgentType, Harness } from "@assistant/shared";

/** Content returned to the model. Structurally identical in MCP and pi. */
type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * Final or partial (progress) result of a tool call.
 *
 * The TEXT content is what the model and the UI see: the web UI's rich tool
 * cards parse a JSON payload (`renderKind`, …) out of it — keep that
 * byte-stable when editing tools — and a tool whose answer is not in its text
 * has no answer. `details` is a structured copy for logs/programmatic clients
 * and rides MCP `_meta["pa/details"]`, never `structuredContent`; `terminate`
 * hints the agent to stop after the current tool batch (also `_meta`).
 *
 * `cardPayload` is serialized JSON for the web's rich card ONLY, never model
 * context: the server takes it off the result before any harness sees it
 * (`workers/appToolHost.ts`), joins it to the call's durable tool-result entry,
 * and drops it above {@link TOOL_CARD_PAYLOAD_MAX_BYTES}. A route that cannot
 * deliver it to a card (MCP, pi's direct adapter) drops it. Progress partials
 * never carry one.
 */
export interface ToolResult {
  content: ToolContentBlock[];
  details?: unknown;
  terminate?: boolean;
  cardPayload?: string;
}

/** The largest card payload the server keeps, in UTF-8 bytes; a larger one is dropped. */
export const TOOL_CARD_PAYLOAD_MAX_BYTES = 262_144;

/**
 * Payloads a harness holds at most while waiting for the result they belong to.
 * A result reports its payload right after the call answers, so only calls
 * running in parallel ever wait together; the cap bounds a call whose result
 * never comes (a subagent's, an interrupted one's) until the turn ends.
 */
const PENDING_CARD_PAYLOAD_LIMIT = 32;

/**
 * One harness session's captured card payloads, keyed by tool-call id until the
 * harness reports that call's result and takes its payload, once. Oldest go
 * first past {@link PENDING_CARD_PAYLOAD_LIMIT}; the harness clears the rest at
 * turn end and dispose.
 */
export class PendingCardPayloads {
  private readonly byCall = new Map<string, string>();
  private generation = 0;

  /** Bind before executing: a result returning after cleanup must not refill the map. */
  capture(toolCallId: string): (payload: string) => void {
    const generation = this.generation;
    return (payload) => {
      if (this.generation === generation) this.put(toolCallId, payload);
    };
  }

  private put(toolCallId: string, payload: string): void {
    this.byCall.delete(toolCallId);
    this.byCall.set(toolCallId, payload);
    for (const oldest of this.byCall.keys()) {
      if (this.byCall.size <= PENDING_CARD_PAYLOAD_LIMIT) break;
      this.byCall.delete(oldest);
    }
  }

  take(toolCallId: string): string | undefined {
    const payload = this.byCall.get(toolCallId);
    this.byCall.delete(toolCallId);
    return payload;
  }

  clear(): void {
    this.generation += 1;
    this.byCall.clear();
  }
}

/** A result or partial without its card payload: what a harness or MCP client may see. */
export function withoutCardPayload(result: ToolResult): ToolResult {
  if (!("cardPayload" in result)) return result;
  const { cardPayload: _cardPayload, ...rest } = result;
  return rest;
}

/** The narrow session-manager surface tools may use (pi- and claude-backed). */
export interface ToolSessionManager {
  getSessionId(): string;
  getBranch(): unknown[];
  /** Resolves to the appended entry's id when the backing store provides one. */
  appendCustomEntry(type: string, data: unknown): Promise<string | undefined>;
}

/**
 * The identity of the calling session. Always fully populated by the harness
 * integration — tools must NOT fall back to duck-typing or defaults; created
 * tasks stamp this identity so they link back to the session.
 */
export interface ToolSession {
  sessionId: string;
  harness: Harness;
  agentType: AgentType;
  sessionFile?: string;
  title?: string;
  cwd?: string;
  sessionManager?: ToolSessionManager;
}

/** Per-call context handed to {@link AgentTool.execute}. */
export interface ToolCallContext {
  toolCallId: string;
  session: ToolSession;
  signal?: AbortSignal;
  /**
   * Stream a partial result while executing (rendered live in the UI). Emitted
   * as an MCP progress notification; undefined when the caller sent no
   * progress token.
   */
  progress?: (partial: ToolResult) => void;
}

/**
 * Runs one of a session's app tools away from its engine: an interactive
 * engine's calls cross to the server through the session's Worker
 * (`workers/appToolHost.ts`), which resolves the tool and applies the
 * session's authority.
 */
export type AppToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  ctx: Omit<ToolCallContext, "session">,
) => Promise<ToolResult>;

/** Whether a tool can change durable local state or a system outside the app. */
export type ToolSideEffects = "none" | "local" | "external";

/**
 * A tool definition. `parameters` is plain JSON Schema (an object schema, as
 * all current tools already use). `label`/`executionMode` ride MCP `_meta` —
 * see `mcp/meta.ts`. Throw on failure instead of encoding errors in `content`;
 * a tool of independent rows reports a failed row in its result and throws
 * only for bad top-level input or when every row failed (`tools/CLAUDE.md`).
 *
 * `sideEffects` is assigned deliberately by the catalog. It remains optional
 * on the base interface because tool definitions are authored independently of
 * persona composition; every catalog projection requires it (and tests reject
 * a newly registered tool until it is classified).
 *
 * There is deliberately NO prompt-extras channel here (Task-282 deleted
 * `promptSnippet`/`promptGuidelines`): a rule an agent must follow belongs in
 * `description` or in the `parameters` prose, the two surfaces BOTH harnesses
 * render for eager and deferred tools alike. Cross-tool behaviour belongs in a
 * persona prompt layer, not on a tool.
 */
export interface AgentTool<
  P extends Record<string, unknown> = Record<string, unknown>,
> {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Extra keywords for deferred-tool discovery (pi `find_tools` scoring and
   * Claude's native tool search via `_meta["anthropic/searchHint"]`). Optional;
   * name + description are always searched.
   */
  searchHint?: string;
  executionMode?: "sequential" | "parallel";
  sideEffects?: ToolSideEffects;
  execute(params: P, ctx: ToolCallContext): Promise<ToolResult>;
}

/** Preserve parameter inference when assigning a tool to a variable. */
export function defineAgentTool<P extends Record<string, unknown>>(
  tool: AgentTool<P>,
): AgentTool<P> & AgentTool {
  return tool as AgentTool<P> & AgentTool;
}

/** A consistent denial surfaced by both harnesses for stale/forged tool calls. */
export function planModeToolUnavailableMessage(name: string): string {
  return `Tool ${name} is not available in Plan mode because it can make changes.`;
}

/** The common "JSON payload as text + structured details" result shape. */
export function jsonResult(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

/** Drop duplicate tool names, keeping the first occurrence. */
export function uniqueAgentTools(tools: AgentTool[]): AgentTool[] {
  const seen = new Set<string>();
  return tools.filter((tool) => {
    if (seen.has(tool.name)) return false;
    seen.add(tool.name);
    return true;
  });
}
