/**
 * Tool POLICY that does not depend on which tools exist: the Settings-driven
 * integration gates, and the Plan-mode rule read off a tool's own
 * `sideEffects` classification.
 *
 * It lives beside the catalog rather than inside it because the modules that
 * apply the policy — `promptConditions.ts`, the harness option builders — sit
 * BELOW the catalog in the import graph: the catalog composes every tool
 * module, so anything a tool can reach must not read the catalog back.
 */
import type { AgentTool } from "../mcp/tool.ts";
import { GATEWAY_RELAY } from "../config.ts";
import { getGoogleSettings } from "../googleSettings.ts";
import { getConfluenceSettings } from "../confluenceSettings.ts";
import { getJiraSettings } from "../jiraSettings.ts";
import { getGithubSettings } from "../githubSettings.ts";
import { isForgejoConfigured } from "../forgejoSettings.ts";
import { getSlackRuntimeSettings } from "../slackSettings.ts";
import { getTempoSettings } from "../tempoSettings.ts";
import { getBrowserToolSettings } from "../browserSettings.ts";
import { knowledgeBaseEnabled } from "../knowledgeBaseSettings.ts";
import { remoteHiddenToolNames, remoteToolGate } from "../remoteTools.ts";

/** Integration gates (Settings-driven) that switch optional tool groups. */
export interface IntegrationToolGates {
  jira: boolean;
  /** Client mode: the gateway is connected and Jira is turned on. */
  gatewayJira: boolean;
  /** Confluence pages; authenticates with the Jira integration's Atlassian credentials. */
  confluence: boolean;
  /** Client mode: the gateway is connected and Confluence is turned on. */
  gatewayConfluence: boolean;
  tempo: boolean;
  google: boolean;
  /** Client mode: the gateway is connected and Google Workspace is turned on. */
  gatewayGoogle: boolean;
  slack: boolean;
  /** Client mode: the gateway is connected and Slack is turned on. */
  gatewaySlack: boolean;
  github: boolean;
  /** Client mode: the gateway is connected and GitHub is turned on. */
  gatewayGithub: boolean;
  /** Boot-time client mode; Coder availability is answered on each call. */
  gatewayCoder: boolean;
  /** Self-hosted Forgejo instance (enabled + a base URL configured). */
  forgejo: boolean;
  /** Raw Playwright MCP passthrough escape hatch (workshop/developer only). */
  browserRawMcp: boolean;
  /** The Knowledge Base is turned on (`AppSettings.knowledgeBase`). */
  knowledgeBase: boolean;
  /**
   * Client mode (Task-1551): gateway tool names hidden whatever their group's
   * gate, sorted (`remoteHiddenToolNames`): one the gateway's latest listing
   * no longer offers, and a Pandeck-hosted one turned off for Pandeck. Data
   * in the snapshot, so pi applies it without reading remote state.
   */
  gatewayToolsHidden: readonly string[];
}

/** The gates a catalog group can name: every boolean one. */
export type IntegrationGateName = Exclude<
  keyof IntegrationToolGates,
  "gatewayToolsHidden"
>;

/** Whether two snapshots gate the same: equal flags, equal hidden names. */
export function sameIntegrationGates(
  a: IntegrationToolGates,
  b: IntegrationToolGates,
): boolean {
  return (Object.keys(b) as Array<keyof IntegrationToolGates>).every((gate) => {
    const left = a[gate];
    const right = b[gate];
    if (Array.isArray(left) && Array.isArray(right))
      return (
        left.length === right.length &&
        left.every((name, index) => name === right[index])
      );
    return left === right;
  });
}

/** Current values of every integration gate (reads Settings). */
export function currentIntegrationToolGates(): IntegrationToolGates {
  const slack = getSlackRuntimeSettings();
  return {
    jira: getJiraSettings().enabled,
    gatewayJira: remoteToolGate("jira"),
    confluence: getConfluenceSettings().enabled,
    gatewayConfluence: remoteToolGate("confluence"),
    tempo: getTempoSettings().enabled,
    google: getGoogleSettings().enabled,
    gatewayGoogle: remoteToolGate("google"),
    slack: slack.enabled,
    gatewaySlack: remoteToolGate("slack"),
    github: getGithubSettings().enabled,
    gatewayGithub: remoteToolGate("github"),
    gatewayCoder: Boolean(GATEWAY_RELAY),
    forgejo: isForgejoConfigured(),
    browserRawMcp: getBrowserToolSettings().rawMcpEnabled,
    knowledgeBase: knowledgeBaseEnabled(),
    gatewayToolsHidden: remoteHiddenToolNames(),
  };
}

/**
 * Plan mode permits the user's Task list to be organized without permitting
 * repository or product changes. All other durable mutations remain blocked.
 */
const PLAN_MODE_ALLOWED_MUTATING_TOOLS = new Set([
  "task_manage",
  // Background Stop is an explicit safety control, not a new-work mutation;
  // list/status and Stop must remain available while planning.
  "background_tasks",
  // The discriminated `profiles` and `agents` operations are read-only; the
  // tool itself rejects `spawn` and `propose` against the caller's persisted
  // Plan mode before either operation can create anything.
  "session_spawn",
]);

/** Whether a catalog tool stays usable while the session is in Plan mode. */
export function isPlanModeToolAllowed(tool: AgentTool): boolean {
  return (
    tool.sideEffects === "none" ||
    PLAN_MODE_ALLOWED_MUTATING_TOOLS.has(tool.name)
  );
}
