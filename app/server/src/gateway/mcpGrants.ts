/**
 * Direct `/mcp` connections: the grants a user approved on the gateway page
 * for a harness that signs in with OAuth instead of going through an
 * enrolled machine's relay (`docs/gateway-mcp.md`, `gatewayWeb/mcpOAuth.ts`).
 *
 * A grant is one connection: its user, the harness's self-reported name, the
 * hash of the OAuth client id it was issued to, and the tool scopes the user
 * picked (`<integration>:read|write`). The scopes live here, never in a
 * token: every `/mcp` call reads them again, so a change on the page applies
 * to the next call.
 *
 * Tokens are 256-bit random strings; only their SHA-256 is kept. Access
 * tokens (`pgmat_`, one hour) live only in memory, at most two per grant, so
 * an edge restart makes clients refresh. Refresh tokens (`pgmrt_`) are
 * stored as hashes in `mcpGrants.json` under `stateDir` and replaced on
 * every refresh: a refresh token works once, for 30 days after it was
 * issued, and never past the grant's 90 days. A grant whose refresh window
 * or age ran out is dropped on the next write.
 *
 * The file is written whole through the private atomic writer before memory
 * changes; a failed write throws `StateWriteError` and changes nothing. A
 * missing file is empty; an unreadable one is logged and starts empty, so
 * its connections sign in again.
 */
import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import { StateWriteError, isOwnerId } from "./state.ts";

export const MCP_ACCESS_TTL_MS = 60 * 60 * 1000;
export const MCP_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MCP_GRANT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_GRANTS_PER_USER = 50;
const MAX_GRANTS = 2000;
const ACCESS_TOKENS_PER_GRANT = 2;
/** Earlier refresh tokens kept per grant to detect reuse. */
const MAX_SPENT = 16;
const ACCESS_PREFIX = "pgmat_";
const REFRESH_PREFIX = "pgmrt_";
const TOKEN_RE = /^pgm(at|rt)_[A-Za-z0-9_-]{43}$/;
const SCOPE_RE = /^[a-z][a-z0-9]*:(read|write)$/;
const MAX_SCOPES = 64;
const MAX_NAME_LENGTH = 100;
const FILE_NAME = "mcpGrants.json";
const VERSION = 1;

/** One connection as the page and the `/mcp` gate see it. */
export interface McpGrant {
  id: string;
  userId: string;
  clientName: string;
  scopes: readonly string[];
  createdAt: number;
  /** Last `/mcp` call or refresh this edge saw. */
  lastUsedAt: number;
  /** When it ends unless refreshed: the refresh window or the 90 days. */
  expiresAt: number;
}

export interface McpTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
  grant: McpGrant;
}

export interface McpGrants {
  /** A new grant and its first tokens, or `limit_reached`. */
  create(input: {
    userId: string;
    clientId: string;
    clientName: string;
    scopes: readonly string[];
  }): McpTokens | "limit_reached";
  /**
   * New tokens for a refresh token issued to `clientId`, replacing it; the
   * old one stops working. Undefined for an unknown, used or expired token.
   */
  refresh(refreshToken: string, clientId: string): McpTokens | undefined;
  /** The live grant an unexpired access token belongs to. */
  authenticate(accessToken: string): McpGrant | undefined;
  /** The scopes of a live grant, read per `/mcp` call. */
  scopesOf(grantId: string): readonly string[] | undefined;
  list(userId: string): McpGrant[];
  /** False for another user's or an unknown grant. */
  setScopes(
    userId: string,
    grantId: string,
    scopes: readonly string[],
  ): boolean;
  /** Ends the grant and its tokens now; false when unknown. */
  revoke(userId: string, grantId: string): boolean;
  /** Every live grant, for the operator (`gateway-admin mcp-grants list`). */
  all(): McpGrant[];
  /** Ends every grant of `userId` (offboarding); answers how many. */
  revokeUser(userId: string): number;
}

interface Stored {
  id: string;
  userId: string;
  clientIdHash: string;
  clientName: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number;
  refreshHash: string;
  refreshExpiresAt: number;
  /** The grant's earlier refresh tokens: presenting one revokes the grant. */
  spentHashes: string[];
}

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const newToken = (prefix: string): string =>
  prefix + randomBytes(32).toString("base64url");

const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Whether `value` is a scope as grants store them. */
function isMcpScope(value: unknown): value is string {
  return typeof value === "string" && SCOPE_RE.test(value);
}

function isScopes(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCOPES &&
    value.every(isMcpScope) &&
    new Set(value).size === value.length
  );
}

function parseGrant(value: unknown): Stored | undefined {
  const record = value as Record<string, unknown> | null;
  if (typeof record !== "object" || record === null) return undefined;
  const {
    id,
    userId,
    clientIdHash,
    clientName,
    scopes,
    createdAt,
    lastUsedAt,
    refreshHash,
    refreshExpiresAt,
    spentHashes = [],
  } = record;
  if (
    !isOwnerId(id) ||
    !isOwnerId(userId) ||
    !isHash(clientIdHash) ||
    typeof clientName !== "string" ||
    clientName.length > MAX_NAME_LENGTH ||
    !isScopes(scopes) ||
    !isTime(createdAt) ||
    !isTime(lastUsedAt) ||
    !isHash(refreshHash) ||
    !isTime(refreshExpiresAt) ||
    !Array.isArray(spentHashes) ||
    spentHashes.length > MAX_SPENT ||
    !spentHashes.every(isHash)
  )
    return undefined;
  return {
    id,
    userId,
    clientIdHash,
    clientName,
    scopes,
    createdAt,
    lastUsedAt,
    refreshHash,
    refreshExpiresAt,
    spentHashes: [...(spentHashes as string[])],
  };
}

export function openMcpGrants(
  stateDir: string,
  now: () => number,
  log: (line: string) => void,
): McpGrants {
  const file = createPrivateJsonFile(
    join(stateDir, FILE_NAME),
    "gateway MCP grants",
    { privateDirectory: "enforce" },
  );
  const path = join(stateDir, FILE_NAME);
  /**
   * The file's identity as last read or written: every write renames a new
   * inode in, so another identity means another writer.
   */
  const mtimeOf = (): string => {
    try {
      const stat = statSync(path);
      return `${stat.ino}:${stat.mtimeMs}`;
    } catch {
      return "";
    }
  };
  let seen = mtimeOf();
  const load = (): Map<string, Stored> => {
    let grants = new Map<string, Stored>();
    try {
      let skipped = 0;
      const loaded = file.read<unknown, Stored[] | undefined>((stored) => {
        if (stored === undefined) return [];
        const document = stored as Record<string, unknown> | null;
        if (
          typeof document !== "object" ||
          document === null ||
          document.v !== VERSION ||
          !Array.isArray(document.grants)
        )
          return undefined;
        const out: Stored[] = [];
        for (const entry of document.grants as unknown[]) {
          const grant = parseGrant(entry);
          if (grant) out.push(grant);
          else skipped++;
        }
        return out;
      });
      if (!loaded) throw new Error("not a version 1 document");
      for (const grant of loaded)
        if (!grants.has(grant.id)) grants.set(grant.id, grant);
      if (skipped > 0)
        log(`${FILE_NAME}: skipped ${skipped} unreadable grant(s)`);
    } catch {
      log(`${FILE_NAME} unreadable; starting without MCP grants`);
      grants = new Map();
    }
    return grants;
  };
  let grants = load();

  /** Access token hash → grant and expiry; per grant at most two. */
  const access = new Map<string, { grantId: string; expiresAt: number }>();
  const accessOf = new Map<string, string[]>();
  /** `/mcp` use since the last write, kept in memory only. */
  const usedAt = new Map<string, number>();

  const endOf = (grant: Stored): number =>
    Math.min(grant.refreshExpiresAt, grant.createdAt + MCP_GRANT_MAX_AGE_MS);
  const live = (grant: Stored | undefined): grant is Stored =>
    grant !== undefined && now() < endOf(grant);

  const view = (grant: Stored): McpGrant => ({
    id: grant.id,
    userId: grant.userId,
    clientName: grant.clientName,
    scopes: [...grant.scopes],
    createdAt: grant.createdAt,
    lastUsedAt: Math.max(grant.lastUsedAt, usedAt.get(grant.id) ?? 0),
    expiresAt: endOf(grant),
  });

  const dropAccess = (grantId: string): void => {
    for (const hash of accessOf.get(grantId) ?? []) access.delete(hash);
    accessOf.delete(grantId);
    usedAt.delete(grantId);
  };

  /** Writes `next` without expired grants, then makes it current. */
  const commit = (next: Map<string, Stored>): void => {
    for (const [id, grant] of next)
      if (!live(grant)) {
        next.delete(id);
        dropAccess(id);
      }
    try {
      file.write({ v: VERSION, grants: [...next.values()] });
    } catch {
      throw new StateWriteError(`The gateway could not write ${FILE_NAME}.`);
    }
    grants = next;
    seen = mtimeOf();
  };

  /**
   * Picks up a change another process made (`gateway-admin mcp-grants`): the
   * file is read again, and access tokens of grants it no longer holds end.
   */
  const fresh = (): void => {
    const mtime = mtimeOf();
    if (mtime === seen) return;
    seen = mtime;
    grants = load();
    for (const id of [...accessOf.keys()]) if (!grants.has(id)) dropAccess(id);
  };

  const issueAccess = (grantId: string): string => {
    const token = newToken(ACCESS_PREFIX);
    const hash = sha256(token);
    access.set(hash, { grantId, expiresAt: now() + MCP_ACCESS_TTL_MS });
    const list = [...(accessOf.get(grantId) ?? []), hash];
    while (list.length > ACCESS_TOKENS_PER_GRANT) access.delete(list.shift()!);
    accessOf.set(grantId, list);
    return token;
  };

  /** Stores the grant with a fresh refresh token, then issues access. */
  const issue = (grant: Stored): McpTokens => {
    const refreshToken = newToken(REFRESH_PREFIX);
    const stored: Stored = {
      ...grant,
      lastUsedAt: Math.max(grant.lastUsedAt, usedAt.get(grant.id) ?? 0),
      refreshHash: sha256(refreshToken),
      spentHashes: grant.refreshHash
        ? [...grant.spentHashes, grant.refreshHash].slice(-MAX_SPENT)
        : grant.spentHashes,
      refreshExpiresAt: Math.min(
        now() + MCP_REFRESH_TTL_MS,
        grant.createdAt + MCP_GRANT_MAX_AGE_MS,
      ),
    };
    const next = new Map(grants);
    next.set(stored.id, stored);
    commit(next);
    return {
      accessToken: issueAccess(stored.id),
      refreshToken,
      expiresIn: MCP_ACCESS_TTL_MS / 1000,
      grant: view(stored),
    };
  };

  const owned = (userId: string, grantId: string): Stored | undefined => {
    const grant = grants.get(grantId);
    return live(grant) && grant.userId === userId ? grant : undefined;
  };

  return {
    create({ userId, clientId, clientName, scopes }) {
      fresh();
      const current = [...grants.values()].filter(live);
      if (
        current.length >= MAX_GRANTS ||
        current.filter((grant) => grant.userId === userId).length >=
          MAX_GRANTS_PER_USER
      )
        return "limit_reached";
      const at = now();
      return issue({
        id: `mg_${randomBytes(12).toString("hex")}`,
        userId,
        clientIdHash: sha256(clientId),
        clientName: clientName.slice(0, MAX_NAME_LENGTH),
        scopes: [...new Set(scopes)].filter(isMcpScope).slice(0, MAX_SCOPES),
        createdAt: at,
        lastUsedAt: at,
        refreshHash: "",
        spentHashes: [],
        refreshExpiresAt: at,
      });
    },
    refresh(refreshToken, clientId) {
      if (
        !TOKEN_RE.test(refreshToken) ||
        !refreshToken.startsWith(REFRESH_PREFIX)
      )
        return undefined;
      fresh();
      const hash = sha256(refreshToken);
      const grant = [...grants.values()].find(
        (candidate) => candidate.refreshHash === hash,
      );
      if (!grant) {
        // A spent token: someone else holds this grant's family; end it.
        const reused = [...grants.values()].find((candidate) =>
          candidate.spentHashes.includes(hash),
        );
        if (reused) {
          const next = new Map(grants);
          next.delete(reused.id);
          commit(next);
          dropAccess(reused.id);
          log(`mcp grant ${reused.id}: refresh token reused; grant revoked`);
        }
        return undefined;
      }
      if (!live(grant) || grant.clientIdHash !== sha256(clientId))
        return undefined;
      usedAt.set(grant.id, now());
      return issue(grant);
    },
    authenticate(accessToken) {
      fresh();
      if (!TOKEN_RE.test(accessToken) || !accessToken.startsWith(ACCESS_PREFIX))
        return undefined;
      const hash = sha256(accessToken);
      const entry = access.get(hash);
      if (!entry) return undefined;
      const grant = grants.get(entry.grantId);
      if (now() >= entry.expiresAt || !live(grant)) {
        access.delete(hash);
        return undefined;
      }
      usedAt.set(grant.id, now());
      return view(grant);
    },
    scopesOf(grantId) {
      fresh();
      const grant = grants.get(grantId);
      return live(grant) ? grant.scopes : undefined;
    },
    list(userId) {
      fresh();
      return [...grants.values()]
        .filter((grant) => live(grant) && grant.userId === userId)
        .map(view)
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    setScopes(userId, grantId, scopes) {
      fresh();
      const grant = owned(userId, grantId);
      if (!grant || !isScopes(scopes)) return false;
      const next = new Map(grants);
      next.set(grantId, { ...grant, scopes: [...scopes] });
      commit(next);
      return true;
    },
    all() {
      fresh();
      return [...grants.values()].filter(live).map(view);
    },
    revokeUser(userId) {
      fresh();
      const ids = [...grants.values()]
        .filter((grant) => grant.userId === userId)
        .map((grant) => grant.id);
      if (ids.length === 0) return 0;
      const next = new Map(grants);
      for (const id of ids) next.delete(id);
      commit(next);
      for (const id of ids) dropAccess(id);
      return ids.length;
    },
    revoke(userId, grantId) {
      fresh();
      if (!owned(userId, grantId)) return false;
      const next = new Map(grants);
      next.delete(grantId);
      commit(next);
      dropAccess(grantId);
      return true;
    },
  };
}
