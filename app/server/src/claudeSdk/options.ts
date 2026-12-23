/**
 * Builds the SDK query options and resolves model/thinking for a Claude-SDK
 * session using this repo's `ModelOption` / `ThinkingLevel` types, curated model
 * list, and installed `@anthropic-ai/claude-agent-sdk` Options type (see
 * THINKING below).
 */
import { isAbsolute, join, resolve as pathResolve } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  type AgentType,
  isCodingAgentType,
  hasNativeTools,
  type SessionMode,
  type ThinkingLevel,
  isClaudeExactVersion,
} from "@assistant/shared";
import { MCP_SERVER_NAME } from "../mcp/names.ts";
import {
  CLAUDE_SDK_HARNESS_SETTINGS,
  claudeSdkModelAlias,
  claudeSdkModelId,
  reasoningToThinking,
} from "./modelSettings.ts";
import { planModeToolUnavailableMessage } from "../mcp/tool.ts";
import { isPlanModeToolAllowed } from "../tools/toolPolicy.ts";
import { AGENT_TYPES } from "../agentTypes.ts";
import {
  AGENT_NATIVE_TOOLS,
  type AgentNativeTool,
} from "../agents/agentLibrary.ts";
import {
  agentPromptLayer,
  deniesNative,
} from "../agents/agentDefinitionPolicy.ts";
import type { SessionAgent } from "../agents/sessionAgent.ts";
import type { PromptAssetOptions } from "../promptAssets.ts";
import type { PromptConditions } from "../promptConditions.ts";
import type { ClaudeSdkOptions } from "./sdkSeam.ts";
import type { EngineGatewayAccess } from "../workerProtocol/engineMethods.ts";
import { SKILLS_RUNTIME_DIR } from "../config.ts";
import { claudeSdkExecutableOptions } from "../runtimeAssets.ts";
import { skillSetHash } from "../skills/skillRuntimeMaterializer.ts";
import {
  claudeChildEnvironment,
  claudeGatewayEnvironment,
  type ClaudeProfileRuntime,
} from "../claudeChildEnvironment.ts";
import {
  claudeOutputPolicyHooks,
  type ClaudeQuerySessionHooks,
  withClaudeOutputBudgetEnvironment,
} from "./outputPolicyHooks.ts";
import type { SessionToolPermission } from "../workerProtocol/sessionHookMethods.ts";
import type { SessionHookBinding } from "../workers/sessionHookHost.ts";

/**
 * Default native tools exposed to a Claude-SDK session.
 *
 * `Grep`/`Glob` are the vendor's own bounded search tools (Task-316): without
 * them every search becomes a `Bash` round trip with unbounded output, and on
 * this box a plain `grep` is a shell function that fails outright (Task-315).
 */
export const CLAUDE_SDK_NATIVE_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Bash",
  "Monitor",
  "Grep",
  "Glob",
] as const;

/**
 * The native tools that MUTATE the working tree. Plan mode
 * ({@link SessionMode}) refuses exactly these; everything else — `Read`,
 * `Bash`, the search pair, `ToolSearch` and the whole `mcp__pa__*` namespace —
 * stays untouched, so a planning session still investigates at full strength.
 * That also bounds what Plan promises: `Bash` and the write-capable
 * `mcp__pa__*` tools can still change files, so this is "no native file edits",
 * not a read-only session.
 *
 * They stay on `tools:` in Plan and are refused per call by the `PreToolUse`
 * gate ({@link planModeNativeRefusal}), never moved onto `disallowedTools`:
 * the tool list is fixed when the Claude process starts, and a process kept
 * alive for retained background work must be able to return to Build without
 * a restart that would kill that work ([Task-756](pa://task/756)).
 */
const CLAUDE_NATIVE_MUTATING_TOOLS: readonly string[] = [
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
];

/**
 * Plan's refusal of a mutating native, or undefined when the call may run.
 * Evaluated per call against the LIVE mode, so a switch reaches a running
 * process on its next tool call.
 */
function planModeNativeRefusal(
  mode: SessionMode,
  toolName: string,
): string | undefined {
  if (mode !== "plan" || !CLAUDE_NATIVE_MUTATING_TOOLS.includes(toolName))
    return undefined;
  return `${toolName} is unavailable while this session is in Plan mode. Deliver the plan as your reply; the user switches back to Build to implement it.`;
}

/**
 * The Claude natives behind each harness-neutral name an agent definition may
 * deny (`docs/agent-definitions.md` "Tools"). `Monitor` runs shell commands,
 * so it goes with `bash`.
 */
const CLAUDE_NATIVES_FOR_AGENT_DENY: Readonly<
  Record<AgentNativeTool, readonly string[]>
> = {
  bash: ["Bash", "Monitor"],
  edit: ["Edit", "MultiEdit", "NotebookEdit"],
  write: ["Write"],
};

/** All native tools we know about, so the rest can be explicitly disallowed. */
const KNOWN_CLAUDE_NATIVE_TOOLS = [
  "Bash",
  "Monitor",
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
] as const;

export interface BuildClaudeSdkQueryOptionsInput {
  cwd: string;
  abortController: AbortController;
  modelId: string;
  /**
   * The concrete id resolved on the run's account
   * (`harnesses/claudeModelResolution.ts`). Absent, the account-free choice
   * ({@link claudeQueryModel}) runs.
   */
  sdkModelId?: string;
  thinkingLevel: ThinkingLevel;
  /** Provider session id from a prior run, to resume. */
  providerSessionId?: string;
  /** Override the native tools exposed; defaults to {@link CLAUDE_SDK_NATIVE_TOOLS}. */
  nativeTools?: readonly string[];
  /**
   * In-process MCP server exposing this session's bridged custom tools (the
   * workshop toolset). When provided, it is mounted as `mcpServers.pa` and its
   * `mcp__pa__*` tools are added to the policy. Built once per session by the
   * {@link import("./ClaudeSdkSession.ts").ClaudeSdkSession}.
   */
  mcpServer?: Server;
  /**
   * Which agentType's `pa` MCP toolset to expose to this session. Defaults to
   * `"workshop"` (today's only claude-sdk behavior). Routed through the
   * harness-independent `AGENT_TYPES` registry so the SDK harness can apply any
   * agentType's allowlist; with the default this is byte-identical to before.
   */
  agentType?: AgentType;
  /** Optional session-specific instructions appended after the persona prompt. */
  additionalSystemPrompt?: string;
  /**
   * The FROZEN agent definition the session was spawned as: its body is the
   * last system-prompt layer and its denied natives leave `tools:`.
   */
  agent?: SessionAgent | undefined;
  /**
   * The session's FROZEN session-start prompt conditions (`promptConditions.ts`).
   * A resumed query resends the whole system prompt, so passing anything
   * recomputed here would move the cached prefix mid-conversation.
   */
  promptConditions?: PromptConditions;
  /** Scrubbed, profile-specific SDK subprocess environment. */
  env?: Record<string, string>;
  /**
   * An interactive query's session hooks: its `canUseTool` verdict and its
   * `PreToolUse`, `Stop` and `PostCompact` decisions come from the session's
   * binding on the server, which reads the LIVE Build/Plan mode per call, and
   * its elided native output is persisted there as session artifacts. The
   * mode never shapes `tools:`/`disallowedTools`: a retained process outlives
   * a switch. Omitted: no hooks, and `canUseTool` decides locally in Build.
   */
  sessionHooks?: ClaudeQuerySessionHooks;
  /**
   * Library skill names frozen at session start. The caller recreates this
   * set's generated runtime before an ordinary query; this builder only points
   * the SDK at that deterministic plugin root. Never pass live settings here.
   */
  frozenSkillNames?: readonly string[];
  /**
   * Explicit no-tool path for CLI-local operations such as `/compact`.
   * Suppresses native/system tools and library plugins without changing normal
   * coding-session discovery defaults.
   */
  disableTools?: boolean;
  /**
   * The session's stored compaction window, already clamped into the model's
   * range. Set: the query starts with it as `autoCompactWindow` and without the
   * server's `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, which the CLI would read first.
   * Unset: settings and env are exactly today's (`docs/compaction-window.md`).
   */
  compactionWindow?: number;
}

/** What a session's Claude tool policy derives from. */
export interface ClaudeToolPolicyInput {
  agentType?: AgentType;
  agent?: SessionAgent | undefined;
  nativeTools?: readonly string[];
  disableTools?: boolean;
}

/** The natives a query exposes, and its whole `tools:` allowlist. */
function claudeToolsAllowlist(input: ClaudeToolPolicyInput): {
  native: string[];
  tools: string[];
} {
  const agentType = input.agentType ?? "workshop";
  const defaultNative = hasNativeTools(agentType)
    ? CLAUDE_SDK_NATIVE_TOOLS
    : [];
  // Plan mode never shapes the native set: it is a per-call refusal against
  // the live mode (see CLAUDE_NATIVE_MUTATING_TOOLS) — and never
  // `permissionMode: "plan"`, which would stop tool execution generally and
  // impose the CLI's own ExitPlanMode protocol. `disableTools` is reserved for
  // CLI-local no-model operations such as compaction, where even
  // Skill/ToolSearch must be absent deliberately.
  const deniedNative = new Set(
    AGENT_NATIVE_TOOLS.filter((name) =>
      deniesNative(input.agent, name),
    ).flatMap((name) => CLAUDE_NATIVES_FOR_AGENT_DENY[name]),
  );
  const native = [
    ...(input.disableTools ? [] : (input.nativeTools ?? defaultNative)),
  ].filter((name) => !deniedNative.has(name));
  // ToolSearch is the CLI's own built-in deferred-tool search (loads
  // mcp__pa__* tool definitions on demand); it is NOT covered by allowing
  // "mcp__pa__*" through canUseTool. The CLI's own isToolSearchToolAvailable
  // gate requires "ToolSearch" to be a member of the `tools` allowlist array
  // itself (verified live: without this, the CLI silently loads every mcp__pa__
  // tool definition upfront regardless of alwaysLoad, for every persona/model).
  // This must ride the `tools:` array, not just canUseTool.
  //
  // Skill has the same literal-membership gate: project skills are discovered
  // without it, but the model cannot invoke the context-injecting Skill tool.
  // Only coding personas load project settings/skills, so only they receive it.
  // Skill remains available in Plan because loading context is non-mutating,
  // matching Read and ToolSearch even when a skill body describes later edits.
  const tools = input.disableTools
    ? []
    : [
        ...native,
        ...(isCodingAgentType(agentType) ? ["Skill"] : []),
        ...(agentType === "workflow-coordinator" ? [] : ["ToolSearch"]),
      ];
  return { native, tools };
}

/**
 * The permission verdict of a session's queries: allow the configured native
 * tools and, with `allowPaMcp`, the mounted `pa` MCP server's tools; deny
 * everything else (other MCP servers, other natives). Plan, read from the
 * LIVE `mode` per call, denies its restricted app tools and the mutating
 * natives first. The session's binding on the server and a query without
 * session hooks both decide with it.
 */
export function claudeToolPermission(
  input: ClaudeToolPolicyInput & {
    allowPaMcp: boolean;
    mode: () => SessionMode;
  },
): (toolName: string) => SessionToolPermission {
  const allowed = new Set(claudeToolsAllowlist(input).tools);
  const planRestrictedAppTools = new Set(
    AGENT_TYPES[input.agentType ?? "workshop"]
      .tools()
      .filter((tool) => !isPlanModeToolAllowed(tool))
      .map((tool) => tool.name),
  );
  // External-name prefix the SDK gives tools served by our in-process `pa` server.
  const mcpPrefix = `mcp__${MCP_SERVER_NAME}__`;
  return (toolName) => {
    const appToolName = toolName.startsWith(mcpPrefix)
      ? toolName.slice(mcpPrefix.length)
      : undefined;
    const planned = input.mode() === "plan";
    if (planned && appToolName && planRestrictedAppTools.has(appToolName))
      return {
        behavior: "deny",
        message: planModeToolUnavailableMessage(appToolName),
      };
    const nativeRefusal = planModeNativeRefusal(input.mode(), toolName);
    if (nativeRefusal) return { behavior: "deny", message: nativeRefusal };
    if (
      allowed.has(toolName) ||
      (input.allowPaMcp && appToolName !== undefined)
    )
      return { behavior: "allow" };
    return {
      behavior: "deny",
      message: `Tool ${toolName} is not enabled for this session.`,
    };
  };
}

/**
 * A Claude session's hook authority, served to its engine through the
 * session's Worker (`workers/sessionHookHost.ts`). `canUseTool` is
 * {@link claudeToolPermission} with the session's `pa` server mounted;
 * `PreToolUse` refuses Plan's mutating natives against the live mode before
 * `admit` runs background admission. `stop` and `postCompact` are the
 * session's per-query bookkeeping.
 */
export function claudeSessionHookBinding(input: {
  agentType: AgentType;
  agent: SessionAgent | undefined;
  mode: () => SessionMode;
  admit: SessionHookBinding["preToolUse"];
  stop: SessionHookBinding["stop"];
  postCompact: SessionHookBinding["postCompact"];
}): SessionHookBinding {
  const verdict = claudeToolPermission({
    agentType: input.agentType,
    agent: input.agent,
    allowPaMcp: true,
    mode: input.mode,
  });
  return {
    canUseTool: verdict,
    preToolUse: async (epoch, call) => {
      const refusal = planModeNativeRefusal(input.mode(), call.toolName);
      return refusal
        ? { allowed: false, reason: refusal }
        : input.admit(epoch, call);
    },
    stop: input.stop,
    postCompact: input.postCompact,
  };
}

/**
 * Permission callback over a verdict, keeping the engine's own input on an
 * allow.
 *
 * Bypass mode below normally approves before this runs, but bypass is not
 * guaranteed: an account whose org-managed settings carry
 * `permissions.disableBypassPermissionsMode: "disable"` silently starts the CLI
 * in `default` mode. This callback is then the only approver; without it every
 * prompting call (each `mcp__pa__*` tool, any out-of-cwd read) is denied with
 * "you haven't granted it yet" and no prompt ever reaches the user.
 */
function buildCanUseTool(
  verdict: (
    toolName: string,
    signal?: AbortSignal,
  ) => SessionToolPermission | Promise<SessionToolPermission>,
): NonNullable<ClaudeSdkOptions["canUseTool"]> {
  return async (toolName, input, options) => {
    const answer = await verdict(toolName, options?.signal);
    return answer.behavior === "allow"
      ? { behavior: "allow", updatedInput: input }
      : answer;
  };
}

/**
 * The CLI's own compaction-window variable. It outranks every settings layer,
 * so a query that carries a stored window must not inherit it.
 */
export const CLAUDE_AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/** The options a query opens with that are fixed JSON: all but its bindings. */
type ClaudeQuerySpecOptions = Omit<
  ClaudeSdkOptions,
  "abortController" | "env" | "hooks" | "canUseTool" | "mcpServers"
>;

/** Where a query's child environment comes from, as JSON. */
export interface ClaudeQueryEnvSpec {
  /**
   * The credential profile, resolved on the server (`claudeProfileRuntime`).
   * Absent: the host's base environment as is.
   */
  profile?: ClaudeProfileRuntime;
  /** Set over the base, such as the epoch's `TMPDIR` pair. */
  set?: Record<string, string>;
  /** The query carries a stored compaction window: drop the base's variable. */
  dropAutoCompactWindow?: true;
}

/**
 * A query as the server computes it, all JSON: everything
 * {@link claudeQueryOptions} needs besides what only the query's host can
 * bind. `policy` decides tool calls when the query has no session hooks.
 */
export interface ClaudeQueryOpenSpec {
  sessionId: string;
  options: ClaudeQuerySpecOptions;
  policy: ClaudeToolPolicyInput;
  /** Mount the session's `pa` tool server. */
  mountToolServer: boolean;
  /** The query's epoch key when its hooks are the session's. */
  sessionHooksEpoch?: string;
  /** Capture the `PostCompact` summary locally (the standalone `/compact`). */
  captureCompactSummary?: boolean;
  env: ClaudeQueryEnvSpec;
}

/** What only a query's host can bind: objects and callbacks, not JSON. */
export interface ClaudeQueryBindings {
  abortController: AbortController;
  /** The complete child environment ({@link claudeQueryEnvironment}). */
  env: Record<string, string>;
  sessionHooks?: ClaudeQuerySessionHooks;
  mcpServer?: Server;
}

type ClaudeQuerySpecInput = Omit<
  BuildClaudeSdkQueryOptionsInput,
  "abortController" | "env" | "sessionHooks" | "mcpServer"
>;

/**
 * A query's open spec, computed on the server from the same input as
 * {@link buildClaudeSdkQueryOptions}; its profile arrives already resolved.
 */
export function claudeQueryOpenSpec(
  input: ClaudeQuerySpecInput & {
    sessionId: string;
    mountToolServer: boolean;
    sessionHooksEpoch?: string;
    captureCompactSummary?: boolean;
    env?: Omit<ClaudeQueryEnvSpec, "dropAutoCompactWindow">;
  },
): ClaudeQueryOpenSpec {
  return {
    sessionId: input.sessionId,
    ...claudeQuerySpec(input),
    mountToolServer: input.mountToolServer,
    ...(input.sessionHooksEpoch !== undefined
      ? { sessionHooksEpoch: input.sessionHooksEpoch }
      : {}),
    ...(input.captureCompactSummary ? { captureCompactSummary: true } : {}),
    env: {
      ...input.env,
      ...(input.compactionWindow !== undefined
        ? { dropAutoCompactWindow: true as const }
        : {}),
    },
  };
}

/**
 * A query's child environment over its host's `base`: the profile's
 * environment, then `set`, then the output budget and the window rule. With
 * `gateway` the engine's only credential is its lease, set last: the
 * gateway's Anthropic prefix and the lease as the OAuth token, which nothing
 * before overrides. A gateway engine needs the profile's scrub.
 */
export function claudeQueryEnvironment(
  spec: ClaudeQueryEnvSpec,
  base: NodeJS.ProcessEnv,
  gateway?: EngineGatewayAccess,
): Record<string, string> {
  if (gateway && !spec.profile)
    throw new Error("A gateway Claude engine needs a credential profile.");
  const env = boundedQueryEnvironment(
    { ...claudeChildEnvironment(base, spec.profile), ...spec.set },
    spec.dropAutoCompactWindow === true,
  );
  return gateway ? claudeGatewayEnvironment(env, gateway) : env;
}

function boundedQueryEnvironment(
  env: Record<string, string> | undefined,
  dropAutoCompactWindow: boolean,
): Record<string, string> {
  const bounded = withClaudeOutputBudgetEnvironment(env);
  if (dropAutoCompactWindow) delete bounded[CLAUDE_AUTO_COMPACT_WINDOW_ENV];
  return bounded;
}

/** A query's options: its spec's JSON with the host's bindings added. */
export function claudeQueryOptions(
  spec: Pick<ClaudeQueryOpenSpec, "options" | "policy">,
  bindings: ClaudeQueryBindings,
): ClaudeSdkOptions {
  return {
    ...spec.options,
    abortController: bindings.abortController,
    env: bindings.env,
    ...(bindings.sessionHooks
      ? { hooks: claudeOutputPolicyHooks(bindings.sessionHooks) }
      : {}),
    canUseTool: buildCanUseTool(
      bindings.sessionHooks?.canUseTool ??
        claudeToolPermission({
          ...spec.policy,
          allowPaMcp: Boolean(bindings.mcpServer),
          mode: () => "build",
        }),
    ),
    ...(bindings.mcpServer
      ? {
          mcpServers: {
            [MCP_SERVER_NAME]: {
              type: "sdk" as const,
              name: MCP_SERVER_NAME,
              instance: bindings.mcpServer as never,
            },
          },
        }
      : {}),
  };
}

export function buildClaudeSdkQueryOptions(
  input: BuildClaudeSdkQueryOptionsInput,
): ClaudeSdkOptions {
  return claudeQueryOptions(claudeQuerySpec(input), {
    abortController: input.abortController,
    env: boundedQueryEnvironment(
      input.env,
      input.compactionWindow !== undefined,
    ),
    ...(input.sessionHooks ? { sessionHooks: input.sessionHooks } : {}),
    ...(input.mcpServer ? { mcpServer: input.mcpServer } : {}),
  });
}

function claudeQuerySpec(
  input: ClaudeQuerySpecInput,
): Pick<ClaudeQueryOpenSpec, "options" | "policy"> {
  const agentType = input.agentType ?? "workshop";
  const { native, tools: toolsAllowlist } = claudeToolsAllowlist(input);
  const allowed = new Set(native);
  const disallowedTools = KNOWN_CLAUDE_NATIVE_TOOLS.filter(
    (name) => !allowed.has(name),
  );
  const cwd = isAbsolute(input.cwd) ? input.cwd : pathResolve(input.cwd);
  const frozenSkillNames = input.frozenSkillNames ?? [];
  const librarySkillPlugin =
    isCodingAgentType(agentType) &&
    !input.disableTools &&
    frozenSkillNames.length > 0
      ? join(SKILLS_RUNTIME_DIR, skillSetHash(frozenSkillNames))
      : undefined;
  // Do not set `allowedTools`: bare entries auto-approve before `canUseTool` is
  // consulted, which both logs SDK shadowing warnings and bypasses this policy.
  // The mounted session MCP server owns which `mcp__pa__*` tools are listed; the
  // callback in `claudeQueryOptions` permits that namespace and denies
  // everything else.
  const options: ClaudeQuerySpecOptions = {
    cwd,
    ...claudeSdkExecutableOptions(),
    includePartialMessages: true,
    strictMcpConfig: true,
    // The host-owned persona/tool policy is authoritative: bypass mode
    // auto-approves ordinary coding Bash commands (no per-command prompt), so
    // most shell use behaves like pi. The native tool allowlist above still
    // prevents personas without native access from receiving file/shell tools.
    // Org-managed settings can silently downgrade this to `default`; the
    // `canUseTool` callback (`claudeQueryOptions`) then approves the same policy.
    //
    // CAVEAT: bypass is NOT total. The bundled Claude Code CLI has a git-safety
    // gate that denies `git push` (and file deletes outside the cwd) BEFORE the
    // SDK permission layer runs — `canUseTool` is never even consulted for those
    // (empirically verified). No SDK option (bypass, canUseTool, PreToolUse
    // hooks, allowedTools rules) can override it, so a Claude coding session
    // cannot push through native Bash. Pushing is handled app-side by checked
    // `worktree_push` or the human `/push` command (`pushWorkflow.ts`), which run
    // git outside the CLI — mirroring checked commit surfaces.
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    tools: toolsAllowlist,
    disallowedTools,
    // Disable Claude's native auto-memory globally; our in-app Memory is the
    // single authoritative memory surface (see CLAUDE_SDK_HARNESS_SETTINGS).
    settings:
      input.compactionWindow !== undefined
        ? {
            ...CLAUDE_SDK_HARNESS_SETTINGS,
            autoCompactWindow: input.compactionWindow,
          }
        : CLAUDE_SDK_HARNESS_SETTINGS,
    // Assistant personas must not inherit project/user settings: in particular,
    // a run worktree's CLAUDE.md must not enter the coordinator's authority
    // context. Their complete instruction surface is the locked-down prompt.
    ...(!isCodingAgentType(agentType) ? { settingSources: [] } : {}),
    ...(librarySkillPlugin
      ? {
          plugins: [
            {
              type: "local" as const,
              path: librarySkillPlugin,
              skipMcpDiscovery: true,
            },
          ],
        }
      : {}),
    // Deliberately omit the SDK `skills` filter: coding sessions retain the
    // CLI-default discovery of repository `.claude/skills` alongside the plugin.
    model: input.sdkModelId ?? claudeQueryModel(input.modelId, input.agent),
    systemPrompt: claudeSdkSystemPrompt(
      agentType,
      input.additionalSystemPrompt,
      input.promptConditions
        ? { conditions: input.promptConditions }
        : undefined,
      input.agent,
    ),
    ...reasoningToThinking(input.thinkingLevel, input.modelId),
    ...(input.providerSessionId ? { resume: input.providerSessionId } : {}),
  };
  return {
    options,
    policy: {
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.nativeTools !== undefined
        ? { nativeTools: input.nativeTools }
        : {}),
      ...(input.disableTools !== undefined
        ? { disableTools: input.disableTools }
        : {}),
    },
  };
}

/**
 * The account-free SDK model a query runs. A spawned agent that pinned a
 * concrete version runs exactly that version while the session is still on the
 * agent's alias, however the alias is mapped by then; a model the user
 * switched to runs its alias's first candidate. A live session resolves on its
 * account instead (`sdkModelId`, `claudeSessionPin`).
 */
function claudeQueryModel(
  modelId: string,
  agent: SessionAgent | undefined,
): string {
  return claudeSessionPin(modelId, agent) ?? claudeSdkModelId(modelId);
}

/**
 * The pin a session's agent puts on `modelId`: its stored `pinnedModel` while
 * the session is still on the agent's alias, else none. A session on an exact
 * version is pinned by that version itself. The same rule as the app's
 * `sessionClaudePin`.
 */
export function claudeSessionPin(
  modelId: string,
  agent: SessionAgent | undefined,
): string | undefined {
  return agent?.pinnedModel &&
    !isClaudeExactVersion(modelId) &&
    claudeSdkModelAlias(modelId) === claudeSdkModelAlias(agent.model)
    ? agent.pinnedModel
    : undefined;
}

/**
 * The Claude harness's system prompt for a persona: our extension alone for the
 * assistant personas, or the vendor `claude_code` preset with our extension
 * appended for the coding ones. Exported so the prompt inventory
 * (`promptInventory.ts`) measures the real composition rather than a replica.
 */
export function claudeSdkSystemPrompt(
  agentType: AgentType,
  additional?: string,
  promptAssets?: PromptAssetOptions,
  agent?: SessionAgent,
): NonNullable<ClaudeSdkOptions["systemPrompt"]> {
  const extra = additional?.trim();
  const prompt = `${AGENT_TYPES[agentType].systemPrompt(promptAssets)}${extra ? `\n\n## Personal profile instructions\n\n${extra}` : ""}${agent ? `\n\n${agentPromptLayer(agent)}` : ""}`;
  // Coding personas (workshop/developer) build on Claude Code's base prompt and
  // append our persona extension; the assistant personas use their own
  // locked-down prompt.
  if (
    agentType !== "assistant" &&
    agentType !== "personal-assistant" &&
    agentType !== "workflow-coordinator"
  ) {
    return { type: "preset", preset: "claude_code", append: prompt };
  }
  return prompt;
}
