/**
 * The OpenAI-compatible endpoints `/compat` forwards to, one pair (origin and
 * key) per compatible profile, held in this process's memory only: never in
 * `stateDir`, a log or a refusal (`docs/workers.md` "Credentials"). A
 * server-pushed pair arrives by `compat.set`; a new server boot's hello
 * clears them all, and the removal of a profile clears its own; until that
 * profile's next push `/compat` answers 503 for its leases. An edge-owned
 * account's pair (Task-1610) is filled lazily from its profile and the vault
 * (`compatAccounts.ts`) and published only through `setIf`.
 *
 * Each profile has a generation, bumped by `invalidate`, `clear` and
 * `clearAll`. A fill captures it before its vault read and `setIf` publishes
 * only while it is unchanged, so a fill that started before an edit or a
 * removal never publishes the old key or origin afterwards.
 *
 * Each push replaces one immutable target, its origin and key together, so a
 * request that took a target keeps that pairing whatever is pushed meanwhile.
 * A target is reached only through its own profile id, which `/compat` takes
 * from the lease alone: a lease for one account never reaches another's key.
 */
import net from "node:net";
import { openAiCompatibleBaseUrl } from "../../../shared/openAiCompatibleValidation.ts";

/** The key a keyless endpoint is sent, as the server pushes it. */
export const COMPAT_KEYLESS = "none";

/** Where `/compat` forwards, and with which key: one push, frozen. */
export interface CompatTarget {
  readonly protocol: "http" | "https";
  /** The address to connect to: an IPv6 literal without its brackets. */
  readonly hostname: string;
  readonly port: number;
  /** `URL.host`, the `Host` header. */
  readonly host: string;
  /** The TLS name; absent for an IP literal. */
  readonly servername: string | undefined;
  /** The base URL's path without trailing slashes, possibly empty. */
  readonly basePath: string;
  readonly apiKey: string;
  readonly apiKeyConfigured: boolean;
}

/**
 * The target `/compat` connects to for a base URL and key; page discovery
 * (`compatDiscovery.ts`) connects exactly the same way.
 */
export function compatTargetOf(
  url: URL,
  apiKey: string | undefined,
): CompatTarget {
  const protocol = url.protocol === "https:" ? "https" : "http";
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return Object.freeze({
    protocol,
    hostname,
    port: url.port ? Number(url.port) : protocol === "https" ? 443 : 80,
    host: url.host,
    servername: net.isIP(hostname) ? undefined : hostname,
    basePath: url.pathname.replace(/\/+$/, ""),
    apiKey: apiKey ?? COMPAT_KEYLESS,
    apiKeyConfigured: apiKey !== undefined,
  });
}

export interface CompatUpstream {
  /**
   * Holds the profile's pair; false, and holds nothing for that profile, for
   * a base URL it refuses.
   */
  set(profileId: string, baseUrl: string, apiKey: string | undefined): boolean;
  clear(profileId: string): void;
  clearAll(): void;
  /** Drops every pair whose profile `kept` does not hold. */
  retain(kept: (profileId: string) => boolean): void;
  /** The profile's target now; a request keeps the one it took. */
  current(profileId: string): CompatTarget | undefined;
  /** Drops the profile's pair and bumps its generation. */
  invalidate(profileId: string): void;
  /** The profile's generation now, for a fill to capture first. */
  generation(profileId: string): number;
  /**
   * Holds the pair only if the profile's generation is still `generation`;
   * otherwise holds nothing new and answers false, as for a refused URL.
   */
  setIf(
    profileId: string,
    generation: number,
    baseUrl: string,
    apiKey: string | undefined,
  ): boolean;
}

/** Nothing here throws or saves: a pair lives and dies in memory. */
export function createCompatUpstream(): CompatUpstream {
  const targets = new Map<string, CompatTarget>();
  /** Per profile; one counter for all after `clearAll`, so none repeats. */
  const generations = new Map<string, number>();
  let epoch = 0;
  const generationOf = (profileId: string): number =>
    generations.get(profileId) ?? epoch;
  const bump = (profileId: string): void => {
    generations.set(profileId, generationOf(profileId) + 1);
  };
  const set = (
    profileId: string,
    baseUrl: string,
    apiKey: string | undefined,
  ): boolean => {
    const url = openAiCompatibleBaseUrl(baseUrl);
    if (!url) {
      targets.delete(profileId);
      return false;
    }
    targets.set(profileId, compatTargetOf(url, apiKey));
    return true;
  };
  return {
    set,
    clear(profileId) {
      targets.delete(profileId);
      bump(profileId);
    },
    clearAll() {
      targets.clear();
      // Every generation moves past any a fill may hold.
      let highest = epoch;
      for (const value of generations.values())
        highest = Math.max(highest, value);
      generations.clear();
      epoch = highest + 1;
    },
    retain(kept) {
      for (const profileId of [...targets.keys()])
        if (!kept(profileId)) targets.delete(profileId);
    },
    current: (profileId) => targets.get(profileId),
    invalidate(profileId) {
      targets.delete(profileId);
      bump(profileId);
    },
    generation: generationOf,
    setIf(profileId, generation, baseUrl, apiKey) {
      if (generationOf(profileId) !== generation) return false;
      return set(profileId, baseUrl, apiKey);
    },
  };
}
