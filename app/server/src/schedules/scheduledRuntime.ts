/**
 * The runtime a new-session Schedule runs on (`docs/schedules.md` "A new
 * session", rule R): one resolver for occurrence creation, the
 * `scheduleChange` card's prepare and the user's own edit, so a Schedule is
 * checked the same way wherever it is checked.
 *
 * - A definition target's model (M), effort (E) and pin (P) are independent
 *   optional overrides; the definition, read again on every call, supplies
 *   the rest. Only the two rows without M or P may fall back to another listed
 *   model, and no unpinned row runs on a degraded account pick.
 * - A persona target runs its frozen model and effort exactly, on its pin or
 *   on a non-degraded Automatic account that offers both.
 * - The enterprise requirement is the caller's, sealed before any await, and
 *   never relaxed here.
 *
 * {@link resolveScheduleHints} turns an agent's runtime hints into stored
 * overrides, exactly: a named model that is not connected is refused, never
 * replaced (D13). It deliberately does not use `sessionSpawn`'s runtime
 * resolution, which substitutes by design.
 */
import {
  accountPinForModel,
  clampThinkingLevelForModel,
  executableHarnessForModelProvider,
  unavailableHarnessReason,
  peerRuntimeUnavailableReason,
  supportedThinkingLevelsForModel,
  type AccountModelOption,
  type Harness,
  type ThinkingLevel,
} from "@assistant/shared";
import {
  scheduleTargetShapeError,
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  type ScheduleNewSessionPersona,
  type ScheduleNewSessionTarget,
  type ScheduleRuntimeOverrides,
} from "@assistant/shared/schedules";
import {
  pickAccount,
  type AccountPickRequest,
  type AccountPickResult,
} from "../accountRouter.ts";
import { isAgentAvailable } from "../agents.ts";
import { resolveAgentModel } from "../agents/agentRuntime.ts";
import {
  agentListedPin,
  AgentSpawnRefusedError,
  resolveAgentOnRuntime,
  resolveAgentRole,
  resolveAgentSpawn,
} from "../agents/agentSpawn.ts";
import type { SessionAgent } from "../agents/sessionAgent.ts";
import { credentialProfileById } from "../credentialProfiles.ts";
import { EntryValidationError } from "../library/entryManifest.ts";
import { accountModelOptions } from "../peerSpawnRuntimes.ts";

/**
 * A Schedule that cannot run as it reads now; the message is the concrete
 * reason. An occurrence settles `failed` with it; a card stays pending.
 */
export class ScheduledRuntimeRefusedError extends Error {}

/**
 * A definition whose persona is not the frozen one. User-approved wording
 * (Task 1501); first-send keeps its own text.
 */
export function personaMismatchRefusal(
  name: string,
  persona: string,
  agentType: string,
): string {
  return `Agent "${name}" now runs as the ${persona} persona instead of ${agentType}. Pick the agent again on the Schedule to start it.`;
}

/** The outside state this module reads besides the spawn resolver; for tests. */
export interface ScheduledRuntimeSources {
  /** Every account's models, disabled accounts' included and marked. */
  accountOptions(): Promise<AccountModelOption[]>;
  pickAccount(
    request: AccountPickRequest,
  ): Promise<AccountPickResult> | AccountPickResult;
}

const liveSources: ScheduledRuntimeSources = {
  accountOptions: accountModelOptions,
  pickAccount: (request) => pickAccount(request),
};

let sources = liveSources;

/** Test-only seam: resolve against fixed accounts and a fixed router. */
export function setScheduledRuntimeSourcesForTests(
  override: Partial<ScheduledRuntimeSources> | null,
): void {
  sources = override ? { ...liveSources, ...override } : liveSources;
}

/** Whether a value was chosen for the Schedule or comes from its definition. */
type ScheduledRuntimeValueSource = "explicit" | "definition";

/** What one occurrence would run on, resolved now. */
export interface ScheduledRuntime {
  agentType: ScheduleNewSessionPersona;
  /** The engine that runs `provider`. */
  harness: Harness;
  provider: string;
  modelId: string;
  modelName?: string;
  thinkingLevel: ThinkingLevel;
  credentialProfileId: string;
  accountName?: string;
  /** The frozen definition the session runs as; absent for a persona target. */
  agent?: SessionAgent;
  /** The definition's defaults, spread only when it sets them. */
  peerTurnCap?: number;
  compactionWindow?: number;
  /** For a card or detail: which values are the definition's. */
  source: {
    model: ScheduledRuntimeValueSource;
    thinkingLevel: ScheduledRuntimeValueSource;
    account: "pinned" | "automatic";
  };
  /** A definition target running a model its definition does not list. */
  outsideDefinition?: true;
}

/**
 * Resolve `target` as it reads now. Every refusal is a
 * {@link ScheduledRuntimeRefusedError} with its concrete reason; anything
 * else is a fault and is thrown as it is.
 */
export async function resolveScheduledRuntime(
  target: ScheduleNewSessionTarget,
  options: { requiresEnterprise: boolean },
): Promise<ScheduledRuntime> {
  const requiresEnterprise = options.requiresEnterprise;
  try {
    const shape = scheduleTargetShapeError(target);
    if (shape !== null) throw new ScheduledRuntimeRefusedError(shape);
    const unavailable = unavailableHarnessReason(
      undefined,
      target.runtime.provider,
    );
    if (unavailable) throw new ScheduledRuntimeRefusedError(unavailable);
    if (target.agent === undefined) {
      assertPersonaAvailable(target.agentType);
      return await personaRuntime(target, requiresEnterprise);
    }
    const role = await resolveAgentRole(target.agent);
    if (role.role.persona === "developer")
      throw new ScheduledRuntimeRefusedError(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
    assertPersonaAvailable(target.agentType);
    if (role.role.persona !== target.agentType)
      throw new ScheduledRuntimeRefusedError(
        // firstSend's refusal of a definition whose persona moved (plan §2c).
        personaMismatchRefusal(
          role.role.name,
          role.role.persona,
          target.agentType,
        ),
      );
    return await definitionRuntime(
      { ...target, agent: target.agent },
      role.effort,
      requiresEnterprise,
    );
  } catch (error) {
    throw refusalOf(error);
  }
}

/** The ordinary creation guard, unchanged, with its own text. */
function assertPersonaAvailable(agentType: ScheduleNewSessionPersona): void {
  if (!isAgentAvailable(agentType))
    throw new ScheduledRuntimeRefusedError(
      `The "${agentType}" agent is not available.`,
    );
}

/** The eight rows over model, effort and pin (plan §2c). */
async function definitionRuntime(
  target: ScheduleNewSessionTarget & { agent: string },
  definitionEffort: ThinkingLevel,
  requiresEnterprise: boolean,
): Promise<ScheduledRuntime> {
  const name = target.agent;
  const {
    provider,
    modelId,
    thinkingLevel: effort,
    credentialProfileId: pin,
  } = target.runtime;
  const source: ScheduledRuntime["source"] = {
    model: provider !== undefined ? "explicit" : "definition",
    thinkingLevel: effort !== undefined ? "explicit" : "definition",
    account: pin !== undefined ? "pinned" : "automatic",
  };
  if (provider === undefined || modelId === undefined) {
    // The spawn resolver's own rows: fallback only without a pin, and every
    // unpinned pick strict.
    if (pin !== undefined) assertEnterpriseAccount(pin, requiresEnterprise);
    const spawn = await resolveAgentSpawn(name, undefined, {
      requiresEnterprise,
      ...(effort !== undefined ? { effort } : {}),
      ...(pin !== undefined
        ? { profileId: pin }
        : { allowModelFallback: true, strictAccount: true }),
    });
    if (pin !== undefined)
      await assertAccountRuns(pin, {
        provider: spawn.provider,
        modelId: spawn.modelId,
        thinkingLevel: spawn.thinkingLevel,
      });
    return {
      agentType: target.agentType,
      harness: scheduledHarness(spawn.provider),
      provider: spawn.provider,
      modelId: spawn.modelId,
      ...(spawn.modelName ? { modelName: spawn.modelName } : {}),
      thinkingLevel: spawn.thinkingLevel,
      credentialProfileId: spawn.credentialProfileId,
      ...(spawn.accountName ? { accountName: spawn.accountName } : {}),
      agent: spawn.agent,
      ...(spawn.peerTurnCap !== undefined
        ? { peerTurnCap: spawn.peerTurnCap }
        : {}),
      ...(spawn.compactionWindow !== undefined
        ? { compactionWindow: spawn.compactionWindow }
        : {}),
      source,
    };
  }
  // M: exactly that connected model, at E or the definition's effort fitted
  // to it, never another one.
  const model = await connectedModel(provider, modelId);
  const runtime = {
    provider: model.provider,
    modelId: model.id,
    thinkingLevel: clampThinkingLevelForModel(
      model,
      effort ?? definitionEffort,
    ),
  };
  let profileId: string;
  if (pin !== undefined) {
    profileId = accountPinForModel(runtime.provider, pin)!;
    assertEnterpriseAccount(profileId, requiresEnterprise);
    await assertAccountRuns(pin, runtime);
  } else {
    // A listed model the definition pins runs only where that version runs.
    const pinnedModelId = await agentListedPin(name, runtime);
    const picked = await sources.pickAccount({
      model: { provider: runtime.provider, modelId: runtime.modelId },
      thinkingLevel: runtime.thinkingLevel,
      requiresEnterprise,
      ...(pinnedModelId ? { pinnedModelId } : {}),
    });
    if (!picked.profileId || picked.degraded !== undefined)
      throw new ScheduledRuntimeRefusedError(
        requiresEnterprise
          ? "No enabled enterprise account is available for this agent definition."
          : "No enabled account is available for this agent definition.",
      );
    profileId = picked.profileId;
    assertEnterpriseAccount(profileId, requiresEnterprise);
  }
  const resolved = await resolveAgentOnRuntime(name, runtime, profileId);
  const offered = (await sources.accountOptions()).find(
    (option) =>
      option.credentialProfileId === profileId &&
      option.provider === runtime.provider &&
      option.id === runtime.modelId,
  );
  const listed = resolved.agent.listedModels?.some(
    (entry) =>
      entry.provider === runtime.provider && entry.id === runtime.modelId,
  );
  return {
    agentType: target.agentType,
    harness: scheduledHarness(runtime.provider),
    ...runtime,
    ...(model.name ? { modelName: model.name } : {}),
    credentialProfileId: profileId,
    ...(offered ? { accountName: offered.accountName } : {}),
    agent: resolved.agent,
    ...(resolved.peerTurnCap !== undefined
      ? { peerTurnCap: resolved.peerTurnCap }
      : {}),
    ...(resolved.compactionWindow !== undefined
      ? { compactionWindow: resolved.compactionWindow }
      : {}),
    source,
    ...(listed ? {} : { outsideDefinition: true as const }),
  };
}

/** The frozen triple, exactly, on its pin or a non-degraded Automatic pick. */
async function personaRuntime(
  target: ScheduleNewSessionTarget,
  requiresEnterprise: boolean,
): Promise<ScheduledRuntime> {
  // The shape check proved all three are set without an agent.
  const provider = target.runtime.provider!;
  const thinkingLevel = target.runtime.thinkingLevel!;
  const pin = target.runtime.credentialProfileId;
  const model = await connectedModel(provider, target.runtime.modelId!);
  assertSupports(model, thinkingLevel);
  const runtime = { provider, modelId: model.id, thinkingLevel };
  let profileId: string;
  if (pin !== undefined) {
    profileId = accountPinForModel(provider, pin)!;
    assertEnterpriseAccount(profileId, requiresEnterprise);
    await assertAccountRuns(pin, runtime);
  } else {
    const picked = await sources.pickAccount({
      model: { provider, modelId: runtime.modelId },
      thinkingLevel,
      requiresEnterprise,
    });
    if (!picked.profileId || picked.degraded !== undefined)
      throw new ScheduledRuntimeRefusedError(
        // The Automatic check of an approved peer runtime, which is the
        // same exact triple (`peerSpawnRuntimes.ts`); the no-account
        // fallbacks are the Schedule's own user-approved wording (Task 1501).
        peerRuntimeUnavailableReason(runtime, await sources.accountOptions()) ??
          (requiresEnterprise
            ? "This Schedule requires an enterprise account, but no enabled enterprise account is available for its runtime."
            : "No enabled account is available for this Schedule's runtime."),
      );
    profileId = picked.profileId;
    assertEnterpriseAccount(profileId, requiresEnterprise);
    await assertAccountRuns(profileId, runtime);
  }
  const offered = (await sources.accountOptions()).find(
    (option) =>
      option.credentialProfileId === profileId &&
      option.provider === provider &&
      option.id === runtime.modelId,
  );
  return {
    agentType: target.agentType,
    harness: scheduledHarness(provider),
    ...runtime,
    ...(model.name ? { modelName: model.name } : {}),
    credentialProfileId: profileId,
    ...(offered ? { accountName: offered.accountName } : {}),
    source: {
      model: "explicit",
      thinkingLevel: "explicit",
      account: pin !== undefined ? "pinned" : "automatic",
    },
  };
}

function scheduledHarness(provider: string): Harness {
  const harness = executableHarnessForModelProvider(provider);
  if (!harness)
    throw new ScheduledRuntimeRefusedError(
      unavailableHarnessReason(undefined, provider),
    );
  return harness;
}

/** The refusal of a personal account where an enterprise one is required. */
export const SCHEDULED_ENTERPRISE_ACCOUNT_REFUSAL =
  "This session requires an enterprise account. Select an account marked as enterprise.";

/** A personal account where an enterprise one is required is refused. */
function assertEnterpriseAccount(
  profileId: string,
  requiresEnterprise: boolean,
): void {
  if (requiresEnterprise && !credentialProfileById(profileId)?.enterprise)
    throw new ScheduledRuntimeRefusedError(
      SCHEDULED_ENTERPRISE_ACCOUNT_REFUSAL,
    );
}

/**
 * The account, enabled, offers exactly this model at this effort — as an
 * approved peer runtime's pin is checked; a compatible model's own endpoint
 * stands in for any pin.
 */
async function assertAccountRuns(
  profileId: string,
  runtime: { provider: string; modelId: string; thinkingLevel: ThinkingLevel },
): Promise<void> {
  const reason = peerRuntimeUnavailableReason(
    { ...runtime, credentialProfileId: profileId },
    await sources.accountOptions(),
  );
  if (reason) throw new ScheduledRuntimeRefusedError(reason);
}

/** A thinking level the model cannot run is refused, never fitted. */
function assertSupports(
  model: AccountModelOption,
  thinkingLevel: ThinkingLevel,
): void {
  if (!supportedThinkingLevelsForModel(model).includes(thinkingLevel))
    throw new ScheduledRuntimeRefusedError(
      `${model.name} does not support ${thinkingLevel} thinking.`,
    );
}

/**
 * Exactly the connected model `provider/modelId` names, through the same
 * resolution a definition's model takes; a match that is any other model (a
 * token, an alias's pinned version) is not it.
 */
async function connectedModel(
  provider: string,
  modelId: string,
): Promise<AccountModelOption> {
  const unavailable = unavailableHarnessReason(undefined, provider);
  if (unavailable) throw new ScheduledRuntimeRefusedError(unavailable);
  const byKey = new Map<string, AccountModelOption>();
  for (const option of await sources.accountOptions())
    if (!option.accountDisabled)
      byKey.set(`${option.provider}:${option.id}`, option);
  let found: AccountModelOption | undefined;
  try {
    found = resolveAgentModel(`${provider}/${modelId}`, [
      ...byKey.values(),
    ]) as AccountModelOption;
  } catch (error) {
    if (!(error instanceof EntryValidationError)) throw error;
  }
  if (!found || found.provider !== provider || found.id !== modelId)
    throw new ScheduledRuntimeRefusedError(
      `Model ${provider}/${modelId} isn't available.`,
    );
  return found;
}

function refusalOf(error: unknown): unknown {
  return error instanceof AgentSpawnRefusedError
    ? new ScheduledRuntimeRefusedError(error.message)
    : error;
}

/** An agent's runtime hints; the model is named as a pair or not at all. */
export interface ScheduleRuntimeHints {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
}

/** Where a hint's unnamed fields come from. */
export type ScheduleHintBase =
  /** A definition target: unnamed fields stay the definition's, derived. */
  | { kind: "definition" }
  /** A new persona target: the proposer's current runtime. */
  | {
      kind: "runtime";
      provider: string;
      modelId: string;
      thinkingLevel: ThinkingLevel;
    }
  /** D11, definition → persona: the definition's current runnable default. */
  | { kind: "definitionDefaults"; agent: string; requiresEnterprise: boolean };

/**
 * An agent's hints as the overrides a Schedule stores (D13): a named model
 * must be exactly a connected one and a named effort one it supports. A
 * persona target gets a complete model and effort; a definition target only
 * what was named. No account: only the user pins one.
 */
export async function resolveScheduleHints(
  hints: ScheduleRuntimeHints,
  base: ScheduleHintBase,
): Promise<ScheduleRuntimeOverrides> {
  try {
    const named = hints.model
      ? await connectedModel(hints.model.provider, hints.model.modelId)
      : undefined;
    const level = hints.thinkingLevel;
    if (named && level !== undefined) assertSupports(named, level);
    if (base.kind === "definition")
      return {
        ...(named ? { provider: named.provider, modelId: named.id } : {}),
        // Without a named model it is fitted to each candidate at occurrence.
        ...(level !== undefined ? { thinkingLevel: level } : {}),
      };
    if (named && level !== undefined)
      return {
        provider: named.provider,
        modelId: named.id,
        thinkingLevel: level,
      };
    const from = base.kind === "runtime" ? base : await definitionDefault(base);
    // A base that cannot run here needs an explicit model.
    const model = named ?? (await connectedModel(from.provider, from.modelId));
    if (level !== undefined) assertSupports(model, level);
    return {
      provider: model.provider,
      modelId: model.id,
      thinkingLevel:
        level ?? clampThinkingLevelForModel(model, from.thinkingLevel),
    };
  } catch (error) {
    throw refusalOf(error);
  }
}

/** What the definition would run on now with no override (the first row). */
async function definitionDefault(base: {
  agent: string;
  requiresEnterprise: boolean;
}): Promise<{
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}> {
  const spawn = await resolveAgentSpawn(base.agent, undefined, {
    requiresEnterprise: base.requiresEnterprise,
    allowModelFallback: true,
    strictAccount: true,
  });
  return {
    provider: spawn.provider,
    modelId: spawn.modelId,
    thinkingLevel: spawn.thinkingLevel,
  };
}
