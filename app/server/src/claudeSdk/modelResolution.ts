/**
 * Which concrete Claude id an alias runs on one account
 * (`docs/agent-harnesses.md`, models port). Pure and persona-free: the bound
 * form that reads an account's listing lives in
 * `../harnesses/claudeModelResolution.ts`.
 */
import { isClaudeExactVersion, parseClaudeVersion } from "@assistant/shared";
import {
  claudeSdkModel,
  knownClaudeSdkModelAlias,
  newestClaudeVersionsFirst,
  type CuratedClaudeModel,
} from "./modelSettings.ts";

/**
 * Positive evidence without a complete listing: the ids an account's own CLI
 * names for its subscription login (`claudeCliModels.ts`). Its picker proves
 * what it names, not what it omits, so the account otherwise stays UNKNOWN;
 * the grants only let a gated alias run the candidates they name.
 */
export class ClaudeModelGrants {
  constructor(readonly ids: ReadonlySet<string>) {}
}

/** What is known of an account's models: a listing, grants, or nothing. */
export type ClaudeAccountModelEvidence =
  ReadonlySet<string> | ClaudeModelGrants | undefined;

/**
 * The concrete ids an alias can run under `evidence`, newest first: the ids of
 * its family a listing (or grants) names, from the alias's oldest curated
 * candidate up (a newer release joins by itself, an older one never does), or
 * the curated candidates while the account is unknown.
 */
export function claudeAliasCandidates(
  model: CuratedClaudeModel,
  evidence: ReadonlySet<string> | undefined,
): string[] {
  if (!evidence) return [...model.sdkModelIds];
  const floor = oldestCandidate(model);
  return newestClaudeVersionsFirst(
    [...evidence].filter((id) => {
      const version = parseClaudeVersion(id);
      if (!version || knownClaudeSdkModelAlias(id) !== model.id) return false;
      return (
        !floor ||
        version.major > floor.major ||
        (version.major === floor.major && version.minor >= floor.minor)
      );
    }),
  );
}

function oldestCandidate(model: CuratedClaudeModel) {
  const ids = newestClaudeVersionsFirst(model.sdkModelIds);
  return parseClaudeVersion(ids[ids.length - 1]);
}

/** `preferred` first when it is a candidate, then the rest in order. */
function preferredFirst(
  ids: string[],
  preferred: string | undefined,
): string[] {
  return preferred !== undefined && ids.includes(preferred)
    ? [preferred, ...ids.filter((id) => id !== preferred)]
    : ids;
}

/**
 * The concrete id `aliasOrId` runs on an account whose listing is `listed`
 * (undefined: unknown), or undefined when that account does not offer it.
 * Grants resolve as unknown, except that a gated alias runs exactly the
 * granted candidates (a pin only when granted and of that alias).
 *
 * - An exact version (`claude-opus-5-5`) is its own pin: the session stays on
 *   it and never moves to a newer version.
 * - `pin` is the effective pinned id (a spawned agent's exact version), kept
 *   across accounts and never repointed.
 * - `persistedPin` is the session's stored `session_agent.pinnedModel`
 *   string, exactly as stored, passed only for an existing session. It lets an
 *   unknown account keep running a legacy pin of the session's own alias.
 * - `refused` holds the ids the provider refused to run on this account
 *   (`harnesses/modelUnavailability.ts`). A refused id never runs: an alias
 *   falls back to its next candidate, a refused pin is not offered.
 * - `preferred` is the version the user chose for the alias in Settings
 *   (`claudeSdk.aliasVersions`): tried first, the newest candidate otherwise.
 *
 * A known account runs only what it lists. An unknown account runs a gated
 * alias (mythos) never; for the others it runs the newest candidate, a pin to
 * any candidate, or the session's own stored pin of that alias.
 */
export function resolveClaudeSdkModel(
  aliasOrId: string,
  evidence: ClaudeAccountModelEvidence,
  pin?: string,
  persistedPin?: string,
  refused?: ReadonlySet<string>,
  preferred?: string,
): string | undefined {
  // An exact version pins itself. It is no stored legacy pin: an unknown
  // account runs it only as one of the alias's curated candidates.
  if (pin === undefined && isClaudeExactVersion(aliasOrId)) pin = aliasOrId;
  const model = claudeSdkModel(aliasOrId);
  // A refused id never runs, whatever the evidence: a pin is not offered and
  // an alias falls back to its next candidate.
  if (pin !== undefined && refused?.has(pin)) return undefined;
  const runs = (id: string): boolean => !refused?.has(id);
  if (evidence instanceof ClaudeModelGrants && !model.offeredWhenUnknown)
    return resolveGranted(model, evidence.ids, pin, runs, preferred);
  const listed = evidence instanceof ClaudeModelGrants ? undefined : evidence;
  if (pin !== undefined) return resolvePin(model, listed, pin, persistedPin);
  if (!listed && !model.offeredWhenUnknown) return undefined;
  return preferredFirst(claudeAliasCandidates(model, listed), preferred).find(
    runs,
  );
}

/** A gated alias on grants: its newest granted candidate, or a granted pin of it. */
function resolveGranted(
  model: CuratedClaudeModel,
  granted: ReadonlySet<string>,
  pin: string | undefined,
  runs: (id: string) => boolean,
  preferred: string | undefined,
): string | undefined {
  if (pin === undefined)
    return preferredFirst(
      claudeAliasCandidates(model, granted),
      preferred,
    ).find(runs);
  // Any granted id of this alias, an older one (`claude-mythos-5`) included,
  // as a known listing runs it.
  return granted.has(pin) && knownClaudeSdkModelAlias(pin) === model.id
    ? pin
    : undefined;
}

function resolvePin(
  model: CuratedClaudeModel,
  listed: ReadonlySet<string> | undefined,
  pin: string,
  persistedPin: string | undefined,
): string | undefined {
  if (listed) return listed.has(pin) ? pin : undefined;
  if (!model.offeredWhenUnknown) return undefined;
  // A gated id never runs without a listing, under any alias or allowance.
  if (isMythosId(pin)) return undefined;
  if (model.sdkModelIds.includes(pin)) return pin;
  // A legacy pin: exactly the session's stored one, of its own alias.
  if (
    persistedPin !== undefined &&
    pin === persistedPin &&
    knownClaudeSdkModelAlias(pin) === model.id
  )
    return pin;
  return undefined;
}

function isMythosId(id: string): boolean {
  return knownClaudeSdkModelAlias(id) === "mythos";
}
