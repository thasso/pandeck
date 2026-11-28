/**
 * A runtime a user approved on a card — an account, a model on it and an
 * effort — proven runnable as it stands now, at approval time.
 *
 * A card can sit pending while an account is disabled or a model withdrawn,
 * and its edits arrive from a browser, so neither the proposal nor the pick is
 * evidence the runtime still runs. Refusing here keeps the card pending for a
 * re-pick. The account is never substituted: the approved one runs or nothing
 * does. The texts are the caller's; this module has none of its own.
 */
import {
  accountServesModel,
  supportedThinkingLevelsForModel,
  THINKING_LEVELS,
  type ModelOption,
  type ThinkingLevel,
} from "@assistant/shared";
import { enabledCredentialProfileById } from "./credentialProfiles.ts";
import { modelsForProfile } from "./peerSpawnRuntimes.ts";

/**
 * The greatest supported level at or below the request.
 *
 * Never rounds upward: a hint is a ceiling, and turning `minimal` into a
 * model's `xhigh` because the exact level is missing from its ladder would make
 * the cheapest hint the most expensive setting. Only a model whose whole ladder
 * starts above the request (Fable has no `off`) falls back to its lowest level,
 * which is then the closest honest answer. An unrecognized level lands there
 * too, so an untrusted value can never buy more thinking than it asked for.
 */
export function clampThinking(
  level: ThinkingLevel,
  model: ModelOption,
): ThinkingLevel {
  const supported = supportedThinkingLevelsForModel(model);
  if (supported.includes(level)) return level;
  const wanted = THINKING_LEVELS.indexOf(level);
  const ordered = [...supported].sort(
    (a, b) => THINKING_LEVELS.indexOf(a) - THINKING_LEVELS.indexOf(b),
  );
  const atOrBelow = ordered.filter(
    (candidate) => wanted >= 0 && THINKING_LEVELS.indexOf(candidate) <= wanted,
  );
  return atOrBelow[atOrBelow.length - 1] ?? ordered[0] ?? "off";
}

/** What the user approved. */
interface ApprovedRuntime {
  credentialProfileId: string;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

/** The caller's refusal texts, one per check, in the order they run. */
interface ApprovedRuntimeRefusals {
  /** The account is disabled or gone. */
  accountUnavailable(): string;
  /** An enterprise account is required and this one is not marked as one. */
  notEnterprise(): string;
  providerUnsupported(accountName: string): string;
  modelUnavailable(accountName: string): string;
}

type EffortPolicy =
  /** Fit the effort down to the model's ladder ({@link clampThinking}). */
  | { effort: "clamp" }
  /** Run exactly the approved effort, or refuse with this text. */
  | {
      effort: "exact";
      effortUnsupported(accountName: string, modelName: string): string;
    };

/** The approved runtime, settled: the account's and model's own naming. */
interface SettledRuntime {
  accountName: string;
  model: ModelOption;
  thinkingLevel: ThinkingLevel;
}

/**
 * Settle `runtime` on exactly its account: enabled, enterprise when required,
 * serving the model's provider and still offering the model, then the effort
 * by `policy`. Throws the caller's text for the first check that fails.
 */
export async function settleApprovedRuntime(
  runtime: ApprovedRuntime,
  options: {
    requiresEnterprise: boolean;
    refusals: ApprovedRuntimeRefusals;
  } & EffortPolicy,
): Promise<SettledRuntime> {
  const { refusals } = options;
  const profile = enabledCredentialProfileById(runtime.credentialProfileId);
  if (!profile) throw new Error(refusals.accountUnavailable());
  if (options.requiresEnterprise && !profile.enterprise)
    throw new Error(refusals.notEnterprise());
  if (!accountServesModel(profile, runtime.provider))
    throw new Error(refusals.providerUnsupported(profile.name));
  const model = (await modelsForProfile(runtime.credentialProfileId)).find(
    (option) =>
      option.provider === runtime.provider && option.id === runtime.modelId,
  );
  if (!model) throw new Error(refusals.modelUnavailable(profile.name));
  const thinkingLevel = clampThinking(runtime.thinkingLevel, model);
  if (options.effort === "exact" && thinkingLevel !== runtime.thinkingLevel)
    throw new Error(options.effortUnsupported(profile.name, model.name));
  return { accountName: profile.name, model, thinkingLevel };
}
