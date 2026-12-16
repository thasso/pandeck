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
 * every refresh: a refresh token works once, for 30 days after its issue,
 * and never past the grant's 90 days.
 *
 * Reuse detection: every replaced refresh token's hash stays with its grant
 * until that token would have expired anyway, so presenting any spent token
 * that could still have been valid revokes the grant, whoever holds its live
 * token. A grant that would need more than `MAX_SPENT` such entries (far
 * beyond an hourly refresh for 30 days) is revoked instead of forgetting one.
 *
 * The admin CLI (`gateway-admin mcp-grants`) writes the same file. Every
 * writer holds `mcpGrants.json.lock` across reading the current file,
 * changing it and renaming the new one in (a unique temp name each), so no
 * writer's old snapshot replaces another's change. A crashed writer leaves
 * its lock behind and every change fails closed until an operator removes
 * it. Readers reload the file when another writer replaced it.
 * * A failed write throws `StateWriteError` and changes nothing. A missing
 * file is empty; one of another version is logged and read as empty, so its
 * connections sign in again; one that cannot be read or parsed serves no
 * grants and fails every change closed, so nothing writes over it.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import { StateWriteError, isOwnerId } from "./state.ts";

export const MCP_ACCESS_TTL_MS = 60 * 60 * 1000;
export const MCP_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MCP_GRANT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_GRANTS_PER_USER = 20;
const MAX_GRANTS = 500;
const ACCESS_TOKENS_PER_GRANT = 2;
/** Spent refresh tokens remembered per grant while they could be valid. */
const MAX_SPENT = 1024;
/** How long the admin CLI waits for the lock; the edge never waits. */
export const MCP_GRANTS_ADMIN_LOCK_WAIT_MS = 1_000;
const ACCESS_PREFIX = "pgmat_";
const REFRESH_PREFIX = "pgmrt_";
const TOKEN_RE = /^pgm(at|rt)_[A-Za-z0-9_-]{43}$/;
const SCOPE_RE = /^[a-z][a-z0-9]*:(read|write)$/;
const MAX_SCOPES = 64;
const MAX_NAME_LENGTH = 100;
const FILE_NAME = "mcpGrants.json";
/** 2: spent refresh tokens with their expiry; any other version is unread. */
const VERSION = 2;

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
   * New tokens for a refresh token issued to `clientId`, replacing it.
   * Undefined for an unknown or expired token; a spent one also revokes its
   * grant.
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

/** A spent refresh token: its hash and when it would have expired. */
interface Spent {
  hash: string;
  expiresAt: number;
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
  spent: Spent[];
}

type Grants = Map<string, Stored>;

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const newToken = (prefix: string): string =>
  prefix + randomBytes(32).toString("base64url");

const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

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

function parseSpent(value: unknown): Spent[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SPENT) return undefined;
  const out: Spent[] = [];
  for (const entry of value) {
    const item = entry as Record<string, unknown> | null;
    if (
      typeof item !== "object" ||
      item === null ||
      !isHash(item.hash) ||
      !isTime(item.expiresAt)
    )
      return undefined;
    out.push({ hash: item.hash, expiresAt: item.expiresAt });
  }
  return out;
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
  } = record;
  const spent = parseSpent(record.spent);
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
    !spent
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
    spent,
  };
}

/** Blocks the thread for `ms`; the lock wait between attempts. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function openMcpGrants(
  stateDir: string,
  now: () => number,
  log: (line: string) => void,
  /**
   * How long a change waits for another writer's lock. The edge passes
   * nothing: it never blocks its event loop and answers a retryable failure.
   */
  lockWaitMs = 0,
): McpGrants {
  const path = join(stateDir, FILE_NAME);
  const lockPath = `${path}.lock`;
  const file = createPrivateJsonFile(path, "gateway MCP grants", {
    privateDirectory: "enforce",
    uniqueTemp: true,
  });

  /**
   * The file's identity: every write renames a new inode in, so another
   * identity means another writer replaced it.
   */
  const identity = (): string => {
    try {
      const stat = statSync(path);
      return `${stat.ino}:${stat.mtimeMs}`;
    } catch {
      return "";
    }
  };

  /**
   * The file's grants. A document of another version is logged and read as
   * empty (its connections sign in again). A file that cannot be read or
   * parsed, a malformed version 2 document, or (with `strict`, the writers'
   * read) any malformed grant in it throws `StateWriteError`, so no change
   * ever writes over what it could not read.
   */
  const read = (strict: boolean): Grants => {
    const grants: Grants = new Map();
    let skipped = 0;
    let loaded: Stored[] | "other version" | undefined;
    try {
      loaded = file.read<unknown, Stored[] | "other version" | undefined>(
        (stored) => {
          if (stored === undefined) return [];
          const document = stored as Record<string, unknown> | null;
          if (typeof document !== "object" || document === null)
            return undefined;
          if (typeof document.v === "number" && document.v !== VERSION)
            return "other version";
          if (document.v !== VERSION || !Array.isArray(document.grants))
            return undefined;
          const out: Stored[] = [];
          for (const entry of document.grants as unknown[]) {
            const grant = parseGrant(entry);
            if (grant) out.push(grant);
            else skipped++;
          }
          return out;
        },
      );
    } catch {
      throw new StateWriteError(`The gateway could not read ${FILE_NAME}.`);
    }
    if (loaded === undefined || (strict && skipped > 0))
      throw new StateWriteError(`The gateway could not read ${FILE_NAME}.`);
    if (loaded === "other version") {
      log(`${FILE_NAME}: another version; starting without MCP grants`);
      return grants;
    }
    for (const grant of loaded)
      if (!grants.has(grant.id)) grants.set(grant.id, grant);
    if (skipped > 0)
      log(`${FILE_NAME}: skipped ${skipped} unreadable grant(s)`);
    return grants;
  };

  /** At start and for readers: an unreadable file serves no grants. */
  const readOrEmpty = (): Grants => {
    try {
      return read(false);
    } catch {
      log(`${FILE_NAME} unreadable; serving no MCP grants`);
      return new Map();
    }
  };

  let seen = identity();
  let grants = readOrEmpty();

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

  /** Memory follows the file: access tokens of grants it lost end. */
  /** Every refresh hash in memory: the grant holding it, current or spent. */
  let refreshIndex = new Map<
    string,
    { grantId: string; spentUntil?: number }
  >();
  const indexOf = (state: Grants) => {
    const index = new Map<string, { grantId: string; spentUntil?: number }>();
    for (const grant of state.values()) {
      index.set(grant.refreshHash, { grantId: grant.id });
      for (const entry of grant.spent)
        index.set(entry.hash, {
          grantId: grant.id,
          spentUntil: entry.expiresAt,
        });
    }
    return index;
  };

  const adopt = (next: Grants): void => {
    grants = next;
    refreshIndex = indexOf(next);
    for (const id of [...accessOf.keys()])
      if (!live(grants.get(id))) dropAccess(id);
  };
  refreshIndex = indexOf(grants);

  /** Picks up another writer's change before answering from memory. */
  const fresh = (): void => {
    const current = identity();
    if (current === seen) return;
    seen = current;
    adopt(readOrEmpty());
  };

  /**
   * One change: under the lock, the current file is read, `change` edits it
   * and answers, and the result is renamed in when it differs. Expired
   * grants are dropped on every write.
   */
  /** Lines a change logs only once its write succeeded. */
  let pendingLogs: string[] = [];
  const locked = <T>(change: (state: Grants) => T): T => {
    pendingLogs = [];
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    } catch {
      throw new StateWriteError(`The gateway could not write ${FILE_NAME}.`);
    }
    const deadline = Date.now() + lockWaitMs;
    let fd: number;
    for (;;) {
      try {
        fd = openSync(lockPath, "wx", 0o600);
        break;
      } catch (err) {
        if (
          (err as NodeJS.ErrnoException).code !== "EEXIST" ||
          Date.now() >= deadline
        )
          throw new StateWriteError(
            `The gateway could not lock ${FILE_NAME}; if no writer runs, remove ${lockPath}.`,
          );
        pause(10);
      }
    }
    try {
      writeFileSync(fd, `${process.pid}\n`);
      const state = read(true);
      const before = JSON.stringify([...state.values()]);
      const answer = change(state);
      for (const [id, grant] of state) if (!live(grant)) state.delete(id);
      if (JSON.stringify([...state.values()]) !== before) {
        try {
          file.write({ v: VERSION, grants: [...state.values()] });
        } catch {
          throw new StateWriteError(
            `The gateway could not write ${FILE_NAME}.`,
          );
        }
      }
      seen = identity();
      adopt(state);
      for (const line of pendingLogs) log(line);
      return answer;
    } finally {
      closeSync(fd);
      try {
        unlinkSync(lockPath);
      } catch {
        // Already gone: nothing to release.
      }
    }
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

  /**
   * Gives `grant` (as `state` holds it) a fresh refresh token; the replaced
   * one joins its spent tokens. Undefined when the spent list is full: the
   * grant is removed instead, so no evidence is ever dropped.
   */
  const rotate = (
    state: Grants,
    grant: Stored,
  ): { refreshToken: string; stored: Stored } | undefined => {
    const at = now();
    const kept = grant.spent.filter((entry) => entry.expiresAt > at);
    const spent = grant.refreshHash
      ? [
          ...kept,
          { hash: grant.refreshHash, expiresAt: grant.refreshExpiresAt },
        ]
      : kept;
    if (spent.length > MAX_SPENT) {
      state.delete(grant.id);
      pendingLogs.push(
        `mcp grant ${grant.id}: too many refreshes; grant revoked`,
      );
      return undefined;
    }
    const refreshToken = newToken(REFRESH_PREFIX);
    const stored: Stored = {
      ...grant,
      lastUsedAt: Math.max(grant.lastUsedAt, usedAt.get(grant.id) ?? 0, at),
      refreshHash: sha256(refreshToken),
      refreshExpiresAt: Math.min(
        at + MCP_REFRESH_TTL_MS,
        grant.createdAt + MCP_GRANT_MAX_AGE_MS,
      ),
      spent,
    };
    state.set(stored.id, stored);
    return { refreshToken, stored };
  };

  const tokensFor = (rotated: { refreshToken: string; stored: Stored }) => ({
    accessToken: issueAccess(rotated.stored.id),
    refreshToken: rotated.refreshToken,
    expiresIn: MCP_ACCESS_TTL_MS / 1000,
    grant: view(rotated.stored),
  });

  return {
    create({ userId, clientId, clientName, scopes }) {
      const rotated = locked((state) => {
        const current = [...state.values()].filter(live);
        if (
          current.length >= MAX_GRANTS ||
          current.filter((grant) => grant.userId === userId).length >=
            MAX_GRANTS_PER_USER
        )
          return undefined;
        const at = now();
        return rotate(state, {
          id: `mg_${randomBytes(12).toString("hex")}`,
          userId,
          clientIdHash: sha256(clientId),
          clientName: clientName.slice(0, MAX_NAME_LENGTH),
          scopes: [...new Set(scopes)].filter(isMcpScope).slice(0, MAX_SCOPES),
          createdAt: at,
          lastUsedAt: at,
          refreshHash: "",
          refreshExpiresAt: at + MCP_REFRESH_TTL_MS,
          spent: [],
        });
      });
      return rotated ? tokensFor(rotated) : "limit_reached";
    },
    refresh(refreshToken, clientId) {
      if (
        !TOKEN_RE.test(refreshToken) ||
        !refreshToken.startsWith(REFRESH_PREFIX)
      )
        return undefined;
      const hash = sha256(refreshToken);
      // Only a token that can change something takes the lock: a live
      // current one of this client, or a spent one before its own expiry
      // (reuse). Everything else is refused from memory, with no lock and no
      // file read; the lock rechecks against the file.
      fresh();
      const indexed = refreshIndex.get(hash);
      const holder = indexed && grants.get(indexed.grantId);
      const eligible =
        holder !== undefined &&
        (indexed!.spentUntil === undefined
          ? live(holder) && holder.clientIdHash === sha256(clientId)
          : indexed!.spentUntil > now());
      if (!eligible) return undefined;
      const rotated = locked((state) => {
        const grant = [...state.values()].find(
          (candidate) => candidate.refreshHash === hash,
        );
        if (!grant) {
          // A spent token that could still be valid: its family is copied.
          const reused = [...state.values()].find((candidate) =>
            candidate.spent.some(
              (entry) => entry.hash === hash && entry.expiresAt > now(),
            ),
          );
          if (reused) {
            state.delete(reused.id);
            pendingLogs.push(
              `mcp grant ${reused.id}: refresh token reused; grant revoked`,
            );
          }
          return undefined;
        }
        if (!live(grant) || grant.clientIdHash !== sha256(clientId))
          return undefined;
        return rotate(state, grant);
      });
      return rotated && tokensFor(rotated);
    },
    authenticate(accessToken) {
      if (!TOKEN_RE.test(accessToken) || !accessToken.startsWith(ACCESS_PREFIX))
        return undefined;
      fresh();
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
      if (!isScopes(scopes)) return false;
      return locked((state) => {
        const grant = state.get(grantId);
        if (!live(grant) || grant.userId !== userId) return false;
        state.set(grantId, { ...grant, scopes: [...scopes] });
        return true;
      });
    },
    revoke(userId, grantId) {
      return locked((state) => {
        const grant = state.get(grantId);
        if (!live(grant) || grant.userId !== userId) return false;
        state.delete(grantId);
        return true;
      });
    },
    all() {
      fresh();
      return [...grants.values()].filter(live).map(view);
    },
    revokeUser(userId) {
      return locked((state) => {
        let count = 0;
        for (const [id, grant] of state)
          if (grant.userId === userId) {
            state.delete(id);
            count++;
          }
        return count;
      });
    },
  };
}
