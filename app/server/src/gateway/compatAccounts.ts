/**
 * Edge-owned OpenAI-compatible accounts (Task-1610, `docs/workers.md`
 * "Credentials"): a client user's accounts, managed over gateway client 1.8's
 * `compat.save` and `accounts.remove`.
 *
 * - Where things live. The key is in the user's one `openai-compatible`
 *   vault record, `{kind: "openai-compatible-keys", v: 1, keys: {[accountId]:
 *   {origin, apiKey}}}`; the endpoint metadata is on the account's profile
 *   (`compatEndpoint.ts`); the forwarding pair is in memory
 *   (`compatUpstream.ts`), filled lazily by {@link CompatAccounts.fill}.
 * - The lane. Every read-modify-write of a user's record runs in that user's
 *   serial lane, in order: each save, and each removal's key cleanup. A save
 *   waits its turn; with `MAX_WAITING` items already waiting it is refused
 *   `integration_busy`. Fills and list reads never enter it. Every write
 *   prunes entries for accounts the user no longer owns.
 * - Publication fence. A save validates against the profile it read, awaits
 *   only its vault write, then rechecks synchronously, with no await before
 *   it publishes: an edit's account must still exist, be the user's and
 *   have the revision it read; a create must still fit the limit.
 * - Removal dominates. A removal runs at once, outside the lane: profile,
 *   leases and ownership go, then the pair is invalidated. A save already in
 *   its slot then fails its fence and cannot republish the account. The
 *   key's cleanup queues behind it and prunes the unowned entry; a lane too
 *   full to take the cleanup leaves the entry to the next write's prune.
 * - Fill fence. A fill captures the pair's generation and the profile's
 *   revision before its vault read, re-reads the profile after it, and
 *   publishes through `setIf`: one that raced an edit or removal publishes
 *   nothing. Fills are single-flight per profile and generation.
 *
 * Refusals are `COMPAT_FAILURES` codes with their fixed texts. A log line
 * names an account id and a fixed outcome, never a URL, key or record.
 */
import { randomBytes } from "node:crypto";
import {
  normalizeOpenAiCompatibleBaseUrl,
  openAiCompatibleApiKeyError,
  openAiCompatibleBaseUrl,
  openAiCompatibleBaseUrlError,
} from "../../../shared/openAiCompatibleValidation.ts";
import {
  compatError,
  compatFailure,
  type ClientCompatAccount,
  type CompatSave,
} from "./clientMethods.ts";
import {
  EMPTY_COMPAT_ENDPOINT,
  MAX_COMPAT_ACCOUNTS_PER_USER,
  type CompatEndpoint,
} from "./compatEndpoint.ts";
import { COMPAT_KEYLESS, type CompatUpstream } from "./compatUpstream.ts";
import type { EndpointProfile, ProfileRegistry } from "./profiles.ts";
import type { IntegrationWrite, VaultPort } from "./vaultPort.ts";

/** Items that may wait behind a user's running one. */
export const MAX_WAITING = 4;
const RECORD_KIND = "openai-compatible-keys";
const INTEGRATION = "openai-compatible";

/** One account's key, bound to the origin it was entered for. */
interface CompatKeyEntry {
  origin: string;
  apiKey: string;
}
export type CompatKeys = Record<string, CompatKeyEntry>;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function encodeCompatKeys(keys: CompatKeys): string {
  return JSON.stringify({ kind: RECORD_KIND, v: 1, keys });
}

/** The record's keys, or undefined when it is not one. */
export function decodeCompatKeys(text: string): CompatKeys | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const r = record(parsed);
  const keys = record(r?.keys);
  if (!r || r.kind !== RECORD_KIND || r.v !== 1 || !keys) return undefined;
  const out: CompatKeys = {};
  for (const [id, value] of Object.entries(keys)) {
    const entry = record(value);
    if (
      !entry ||
      typeof entry.origin !== "string" ||
      typeof entry.apiKey !== "string"
    )
      return undefined;
    out[id] = { origin: entry.origin, apiKey: entry.apiKey };
  }
  return out;
}

/** Only the entries `keep` holds. */
export function pruneCompatKeys(
  keys: CompatKeys,
  keep: (accountId: string) => boolean,
): CompatKeys {
  const out: CompatKeys = {};
  for (const [id, entry] of Object.entries(keys)) if (keep(id)) out[id] = entry;
  return out;
}

/** A URL's origin; undefined for one that does not parse. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** `urlOrigin.ts`'s rule, which the gateway cannot import. */
function sameOrigin(a: string, b: string): boolean {
  const left = originOf(a);
  if (left === undefined) return a === b;
  return left !== "null" && left === originOf(b);
}

/** What a save does to the account's key. */
type KeyChange = { set: string; origin: string } | "drop" | undefined;

/**
 * The edit rules of `patchedOpenAiCompatibleEndpoint`, on the edge: a new
 * base URL clears the models, a new origin drops the key unless the same save
 * sets one, and models are taken only for the revision they were found on.
 */
export function editedCompatEndpoint(
  current: CompatEndpoint,
  input: CompatSave,
): { endpoint: CompatEndpoint; key: KeyChange } {
  const baseUrl =
    input.baseUrl !== undefined
      ? normalizeOpenAiCompatibleBaseUrl(input.baseUrl)
      : undefined;
  const endpointChanged = baseUrl !== undefined && baseUrl !== current.baseUrl;
  if (endpointChanged && openAiCompatibleBaseUrlError(baseUrl))
    compatFailure("compat_invalid_url");
  const apiKey = input.apiKey?.trim();
  if (apiKey && openAiCompatibleApiKeyError(apiKey))
    compatFailure("compat_invalid_key");
  const nextBaseUrl = endpointChanged ? baseUrl : current.baseUrl;
  const originChanged =
    endpointChanged && !sameOrigin(current.baseUrl, nextBaseUrl);
  const dropKey = input.clearApiKey === true || originChanged;
  let models = endpointChanged ? [] : current.models;
  if (input.models) {
    // Models found for another revision, or for the URL this save replaces.
    if (input.models.forRevision !== current.revision || endpointChanged)
      compatFailure("compat_stale");
    models = input.models.list;
  }
  const key: KeyChange = apiKey
    ? { set: apiKey, origin: originOf(nextBaseUrl) ?? "" }
    : dropKey && current.apiKeyConfigured
      ? "drop"
      : undefined;
  return {
    endpoint: {
      baseUrl: nextBaseUrl,
      apiKeyConfigured: apiKey
        ? true
        : dropKey
          ? false
          : current.apiKeyConfigured,
      thinkingFormat: input.thinkingFormat ?? current.thinkingFormat,
      models,
      revision: current.revision + 1,
    },
    key,
  };
}

export type CompatFillOutcome = "filled" | "locked" | "unavailable" | "absent";

export interface CompatAccountsDeps {
  vault: Pick<
    VaultPort,
    "integrationGet" | "integrationPut" | "integrationClear"
  >;
  profiles: Pick<ProfileRegistry, "get">;
  /** The registry's account ownership; either may throw when unavailable. */
  ownerOf(profileId: string): string | undefined;
  accountsOf(userId: string): string[];
  /** Upserts the profile and its owner, and tells the user's clients. */
  putAccount(userId: string, profile: EndpointProfile): void;
  compat: Pick<CompatUpstream, "invalidate" | "generation" | "setIf">;
  log(line: string): void;
  /** Test seam: a new account's id. */
  newAccountId?: () => string;
}

export interface CompatAccounts {
  /** The user's compatible accounts, as gateway client 1.8 lists them. */
  list(userId: string): ClientCompatAccount[];
  /** The user's own edge-owned compatible account, else undefined. */
  owned(userId: string, accountId: string): EndpointProfile | undefined;
  /** Creates or edits an account in the user's lane; answers its id. */
  save(userId: string, input: CompatSave): Promise<string>;
  /**
   * After a removal already took the profile, its leases and ownership: the
   * pair goes now, the key entry in the lane after whatever already waits.
   */
  removed(userId: string, accountId: string): void;
  /** Publishes the profile's pair from its profile and the vault, fenced. */
  fill(profileId: string): Promise<CompatFillOutcome>;
}

interface Lane {
  tail: Promise<void>;
  /** Items queued or running. */
  pending: number;
}

const newId = (): string =>
  `openai-compatible-${randomBytes(6).toString("hex")}`;

export function createCompatAccounts(deps: CompatAccountsDeps): CompatAccounts {
  const { profiles, compat, vault, log } = deps;
  const lanes = new Map<string, Lane>();
  const flights = new Map<
    string,
    { generation: number; flight: Promise<CompatFillOutcome> }
  >();

  /** In the user's lane, or undefined when `MAX_WAITING` already wait. */
  const enqueue = <T>(
    userId: string,
    run: () => Promise<T>,
  ): Promise<T> | undefined => {
    let lane = lanes.get(userId);
    if (!lane) {
      lane = { tail: Promise.resolve(), pending: 0 };
      lanes.set(userId, lane);
    }
    // The first pending item is the running one.
    if (lane.pending > MAX_WAITING) return undefined;
    const own = lane;
    own.pending += 1;
    const result = own.tail.then(run);
    own.tail = result.then(
      () => undefined,
      () => undefined,
    );
    void own.tail.then(() => {
      own.pending -= 1;
      if (own.pending === 0 && lanes.get(userId) === own) lanes.delete(userId);
    });
    return result;
  };

  const endpointProfile = (id: string): EndpointProfile | undefined => {
    const profile = profiles.get(id);
    return profile?.provider === "openai-compatible" && profile.endpoint
      ? profile
      : undefined;
  };

  const owned = (
    userId: string,
    accountId: string,
  ): EndpointProfile | undefined => {
    const profile = endpointProfile(accountId);
    return profile && deps.ownerOf(accountId) === userId ? profile : undefined;
  };

  const compatIdsOf = (userId: string): string[] =>
    deps.accountsOf(userId).filter((id) => endpointProfile(id) !== undefined);

  /** The user's record's keys; a malformed record reads as none. */
  const readKeys = async (userId: string): Promise<CompatKeys> => {
    const read = await vault.integrationGet(userId, INTEGRATION);
    if (read.ok) {
      const keys = decodeCompatKeys(read.credential);
      if (keys) return keys;
      // Its keys are unusable as they are; the next write replaces them.
      log("compatible keys record malformed; replaced on write");
      return {};
    }
    if ("absent" in read) return {};
    return compatFailure(
      "locked" in read ? "vault_locked" : "vault_unavailable",
    );
  };

  const writeKeys = async (userId: string, keys: CompatKeys): Promise<void> => {
    const wrote: IntegrationWrite =
      Object.keys(keys).length === 0
        ? await vault.integrationClear(userId, INTEGRATION)
        : await vault.integrationPut(
            userId,
            INTEGRATION,
            encodeCompatKeys(keys),
          );
    if (!wrote.ok)
      compatFailure("locked" in wrote ? "vault_locked" : "vault_unavailable");
  };

  const saveInLane = async (
    userId: string,
    input: CompatSave,
  ): Promise<string> => {
    // 1. Validate against the profile as it is now.
    const existing =
      input.accountId !== undefined
        ? (owned(userId, input.accountId) ?? compatFailure("unknown_account"))
        : undefined;
    if (!existing && compatIdsOf(userId).length >= MAX_COMPAT_ACCOUNTS_PER_USER)
      compatFailure("limit_reached");
    const current = existing?.endpoint ?? EMPTY_COMPAT_ENDPOINT;
    const accountId = existing?.id ?? (deps.newAccountId ?? newId)();
    const { endpoint, key } = editedCompatEndpoint(current, input);
    // 2. The key, in the vault: the save's only await.
    if (key !== undefined) {
      const keys = pruneCompatKeys(
        await readKeys(userId),
        (id) => id === accountId || deps.ownerOf(id) === userId,
      );
      if (key === "drop") delete keys[accountId];
      else keys[accountId] = { origin: key.origin, apiKey: key.set };
      await writeKeys(userId, keys);
    }
    // 3. The publication fence: nothing awaits between it and step 4, so a
    // removal that ran meanwhile is never undone.
    if (existing) {
      const now = owned(userId, accountId);
      if (!now) compatFailure("unknown_account");
      if (now.endpoint!.revision !== current.revision)
        compatFailure("compat_stale");
    } else if (compatIdsOf(userId).length >= MAX_COMPAT_ACCOUNTS_PER_USER)
      compatFailure("limit_reached");
    // 4. Publish, then drop the pair so the next request fills afresh.
    deps.putAccount(userId, {
      id: accountId,
      provider: "openai-compatible",
      name: existing?.name ?? input.name!.trim(),
      enabled: existing?.enabled ?? true,
      endpoint,
    });
    compat.invalidate(accountId);
    return accountId;
  };

  /** Prunes the removed account's entry, re-reading the record in the lane. */
  const cleanupInLane = async (userId: string): Promise<void> => {
    const keys = await readKeys(userId);
    const kept = pruneCompatKeys(keys, (id) => deps.ownerOf(id) === userId);
    if (Object.keys(kept).length === Object.keys(keys).length) return;
    await writeKeys(userId, kept);
  };

  const fillOnce = async (
    profileId: string,
    generation: number,
  ): Promise<CompatFillOutcome> => {
    const profile = endpointProfile(profileId);
    const owner = profile && deps.ownerOf(profileId);
    if (!profile || owner === undefined) return "absent";
    const { baseUrl, revision, apiKeyConfigured } = profile.endpoint!;
    // Models are not needed: a fresh account's discovery runs through here.
    const url = openAiCompatibleBaseUrl(baseUrl);
    if (!url) return "absent";
    let apiKey = COMPAT_KEYLESS;
    if (apiKeyConfigured) {
      const read = await vault.integrationGet(owner, INTEGRATION);
      if (!read.ok)
        return "locked" in read
          ? "locked"
          : "absent" in read
            ? "absent"
            : "unavailable";
      const entry = decodeCompatKeys(read.credential)?.[profileId];
      // A key is sent only to the origin it was entered for.
      if (!entry || entry.origin !== url.origin) return "absent";
      apiKey = entry.apiKey;
    }
    // The fence: the same owner and revision, then the generation.
    const now = endpointProfile(profileId);
    if (
      now?.endpoint!.revision !== revision ||
      deps.ownerOf(profileId) !== owner
    )
      return "absent";
    return compat.setIf(profileId, generation, baseUrl, apiKey)
      ? "filled"
      : "absent";
  };

  return {
    list(userId) {
      return deps.accountsOf(userId).flatMap((id): ClientCompatAccount[] => {
        const profile = endpointProfile(id);
        return profile
          ? [
              {
                id,
                provider: "openai-compatible",
                name: profile.name,
                enabled: profile.enabled,
                needsLogin: false,
                endpoint: profile.endpoint!,
              },
            ]
          : [];
      });
    },
    owned,
    save(userId, input) {
      return (
        enqueue(userId, () => saveInLane(userId, input)) ??
        Promise.reject(compatError("integration_busy"))
      );
    },
    removed(userId, accountId) {
      compat.invalidate(accountId);
      const cleanup = enqueue(userId, () => cleanupInLane(userId));
      if (!cleanup) {
        log(
          `compatible account ${accountId}: key cleanup left to the next write`,
        );
        return;
      }
      cleanup.catch(() =>
        log(`compatible account ${accountId}: key cleanup failed`),
      );
    },
    fill(profileId) {
      const generation = compat.generation(profileId);
      const known = flights.get(profileId);
      if (known?.generation === generation) return known.flight;
      const flight = fillOnce(profileId, generation).catch(
        (): CompatFillOutcome => "unavailable",
      );
      flights.set(profileId, { generation, flight });
      void flight.then(() => {
        if (flights.get(profileId)?.flight === flight)
          flights.delete(profileId);
      });
      return flight;
    },
  };
}
