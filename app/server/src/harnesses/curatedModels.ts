/**
 * Curated model options (`docs/agent-harnesses.md`, models port): the Claude
 * SDK's fixed model list, resolvable without loading any engine SDK. Kept apart
 * from `models.ts`, which reaches pi's registry and loads the pi SDK, so list
 * and row projections can name a Claude model cheaply.
 */
import {
  harnessForModelProvider,
  isClaudeExactVersion,
  type Harness,
  type ModelOption,
} from "@assistant/shared";
import { sessionAgent } from "../agents/sessionAgent.ts";
import {
  CLAUDE_SDK_MODELS,
  claudeSdkModelAlias,
  claudeSdkModelOption,
  claudeSessionModelId,
  knownClaudeSdkModelAlias,
} from "../claudeSdk/modelSettings.ts";

/**
 * The curated option for a model id, for a harness with a curated list (the
 * Claude SDK); undefined otherwise or when the id is unknown. A Claude row's
 * stored `provider` is the account kind (`claude`), so it resolves by alias.
 */
export function curatedModelOption(
  harness: Harness,
  modelId: string,
): ModelOption | undefined {
  if (harness !== "claude-sdk") return undefined;
  return knownClaudeSdkModelAlias(modelId)
    ? claudeSdkModelOption(modelId)
    : undefined;
}

/**
 * The model id a Claude session runs as: an exact version as given, else its
 * alias; an unknown id runs as the default.
 */
export function claudeSessionModel(id: string | undefined): string {
  return claudeSessionModelId(id);
}

/** Every model id the Claude SDK's curated list offers. */
export function curatedClaudeModelIds(): string[] {
  return CLAUDE_SDK_MODELS.map((model) => model.id);
}

/**
 * An existing Claude session's pin, for every check that judges its account:
 * the concrete version its agent definition pinned, while the session is
 * still on that agent's alias (the rule its query open applies). Both fields
 * are the stored `pinnedModel` string: it is the effective pin and the
 * persisted one a legacy allowance may match (`claudeSdk/modelResolution.ts`).
 * Empty for any other session or model.
 */
export function sessionClaudePin(
  sessionId: string,
  provider: string,
  modelId: string,
): { pinnedModelId?: string; persistedPinnedModelId?: string } {
  if (harnessForModelProvider(provider) !== "claude-sdk") return {};
  const agent = sessionAgent(sessionId);
  // An exact version pins itself (`claudeSdk/modelResolution.ts`).
  if (
    !agent?.pinnedModel ||
    isClaudeExactVersion(modelId) ||
    claudeSdkModelAlias(modelId) !== claudeSdkModelAlias(agent.model)
  )
    return {};
  return {
    pinnedModelId: agent.pinnedModel,
    persistedPinnedModelId: agent.pinnedModel,
  };
}
