/**
 * The gateway's profile registry (`docs/workers.md` "Credentials"): the
 * accounts the server syncs over control, each naming its provider and, for a
 * login, its token file. An OpenAI-compatible account has none. A
 * server-pushed one's endpoint and key arrive by `compat.set`, in memory
 * only; an edge-owned one (a client user's, Task-1610) carries its endpoint
 * metadata here (`compatEndpoint.ts`), never its key, which only the vault
 * holds. A grant binds its lease from here, never from the request (C5).
 *
 * `enabled` and `name` are recorded and never enforced on a lease: disabling an
 * account takes effect at the server's next turn, so the gateway never ends a
 * running one for it. `enabled` does steer a machine pool's next selection
 * (`machinePool.ts`), still revoking nothing. Only removing a profile revokes
 * its leases, which the control endpoint does.
 */
import { isAbsolute } from "node:path";
import { parseCompatEndpoint, type CompatEndpoint } from "./compatEndpoint.ts";
import type { LeaseProvider } from "./leases.ts";

/** A profile with a login: renewal, login holds and the fence apply. */
export interface LoginProfile {
  id: string;
  provider: LeaseProvider;
  name: string;
  enabled: boolean;
  /** Absolute path of the profile's token file. */
  tokenFile: string;
}

/** An OpenAI-compatible account: no token file, no renewal, no login hold. */
export interface EndpointProfile {
  id: string;
  provider: "openai-compatible";
  name: string;
  enabled: boolean;
  /**
   * An edge-owned account's endpoint metadata; absent on one the server
   * pushes, whose endpoint lives only in memory (`compatUpstream.ts`).
   */
  endpoint?: CompatEndpoint;
}

export type GatewayProfile = LoginProfile | EndpointProfile;

export function isLoginProfile(
  profile: GatewayProfile,
): profile is LoginProfile {
  return profile.provider !== "openai-compatible";
}

const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NAME_LENGTH = 200;
const MAX_PATH_LENGTH = 4096;

export function isProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_ID_RE.test(value);
}

export function isLeaseProvider(value: unknown): value is LeaseProvider {
  return value === "claude" || value === "openai-codex";
}

/** Whether `value` is a well-formed absolute path of bounded length. */
export function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes("\0") &&
    isAbsolute(value)
  );
}

/**
 * A profile from the wire or the state file, or undefined when malformed: a
 * login needs its token file, and an OpenAI-compatible account must not name
 * one; only it may carry endpoint metadata, checked whole.
 */
export function parseProfile(value: unknown): GatewayProfile | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { id, provider, name, enabled, tokenFile, endpoint } = value as Record<
    string,
    unknown
  >;
  if (
    !isProfileId(id) ||
    typeof name !== "string" ||
    name.length > MAX_NAME_LENGTH ||
    typeof enabled !== "boolean"
  )
    return undefined;
  if (provider === "openai-compatible") {
    if (tokenFile !== undefined) return undefined;
    if (endpoint === undefined) return { id, provider, name, enabled };
    const parsed = parseCompatEndpoint(endpoint);
    return parsed
      ? { id, provider, name, enabled, endpoint: parsed }
      : undefined;
  }
  if (endpoint !== undefined) return undefined;
  if (!isLeaseProvider(provider) || !isAbsolutePath(tokenFile))
    return undefined;
  return { id, provider, name, enabled, tokenFile };
}

/**
 * The registry, keyed by profile id. With `persist`, every change is saved
 * after it takes effect in memory; a change stays in memory when saving
 * throws. After a failed save, a removal saves even when the profile is
 * already gone, so a retry fails again or makes the earlier one durable.
 */
export class ProfileRegistry {
  private readonly profiles = new Map<string, GatewayProfile>();
  /** Whether the last save threw, so memory may be ahead of the file. */
  private unsaved = false;

  constructor(
    private readonly persist?: (profiles: GatewayProfile[]) => void,
  ) {}

  /** Loads saved profiles into an empty registry, without saving. */
  restore(profiles: readonly GatewayProfile[]): void {
    for (const profile of profiles)
      this.profiles.set(profile.id, { ...profile });
  }

  /** Replaces every profile. */
  sync(profiles: readonly GatewayProfile[]): void {
    this.profiles.clear();
    this.restore(profiles);
    this.save();
  }

  upsert(profile: GatewayProfile): void {
    this.profiles.set(profile.id, { ...profile });
    this.save();
  }

  remove(id: string): void {
    if (this.profiles.delete(id) || this.unsaved) this.save();
  }

  get(id: string): GatewayProfile | undefined {
    const profile = this.profiles.get(id);
    return profile ? { ...profile } : undefined;
  }

  has(id: string): boolean {
    return this.profiles.has(id);
  }

  ids(): string[] {
    return [...this.profiles.keys()];
  }

  /** The profiles with a login: the only ones a hold or renewal names. */
  loginIds(): string[] {
    return [...this.profiles.values()]
      .filter(isLoginProfile)
      .map((profile) => profile.id);
  }

  private save(): void {
    this.unsaved = true;
    this.persist?.([...this.profiles.values()].map((p) => ({ ...p })));
    this.unsaved = false;
  }
}
