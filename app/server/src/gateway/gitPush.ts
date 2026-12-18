/**
 * The edge's git route (Task-1447, fetches Task-1567): `git push`, `fetch`
 * and `clone` to github.com with a credential that never leaves the gateway
 * (`gitRouteCredential.ts`; R-ME). git on an enrolled machine talks to the
 * relay's loopback listener, which carries the request to the edge's model
 * port.
 *
 * This module holds what the route's transport is built on:
 *
 * - the targets: only
 *   `GET /github-git/<owner>/<repo>[.git]/info/refs?service=<service>` and
 *   `POST /github-git/<owner>/<repo>[.git]/<service>`, `<service>` being
 *   `git-receive-pack` (push) or `git-upload-pack` (fetch)
 *   ({@link parseGitPushTarget}), and the fixed path logs and records show for
 *   any target under the prefix ({@link gitPushShownPath});
 * - push tickets: `git.pushTicket` on the client socket mints one for the
 *   calling client and one repository; the route will take it in place of the
 *   user's token. Tickets live in edge memory only, as sha256 hashes;
 * - the refusals: status and fixed text, after `GATEWAY_REFUSAL_MARKER`.
 *
 * Nothing here logs, writes a file or reads the vault.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Payload } from "../workerProtocol/codec.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import {
  encodeGitPushTicket,
  type GitPushTicketRequest,
} from "./clientMethods.ts";
import { INVALID_PARAMS } from "./controlMethods.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";
import { isGithubTokenRequest } from "./vaultMethods.ts";

/** Relay and resolver copies are pinned to it by their cross tests. */
export const GIT_PUSH_PREFIX = "/github-git/";
/** What logs and records show for a push-route target; nothing else. */
export const GIT_PUSH_SHOWN_PATHS = {
  infoRefs: "/github-git/info-refs",
  receivePack: "/github-git/receive-pack",
  uploadPack: "/github-git/upload-pack",
  other: "/github-git/other",
} as const;
const TICKET_TTL_MS = 600_000;
const TICKETS_PER_CLIENT = 32;
/** `pdpt_` and 32 random bytes, base64url; the relay's copy is pinned to it. */
export const PUSH_TICKET_RE = /^pdpt_[A-Za-z0-9_-]{43}$/;

const GITHUB_HOST = "github.com";
/** The info/refs query for each service, exactly. */
const INFO_REFS_QUERIES = {
  "service=git-receive-pack": "receive-pack",
  "service=git-upload-pack": "upload-pack",
} as const satisfies Record<string, GitService>;
const PATH_RE = /^([^/]+)\/([^/]+)$/;

// --- targets ------------------------------------------------------------

/** The git service a request is for: push or fetch. */
export type GitService = "receive-pack" | "upload-pack";
type GitPushOp = "info-refs" | GitService;

export interface GitPushTarget {
  owner: string;
  repo: string;
  /** `info-refs` (a GET), or the POST of its service. */
  op: GitPushOp;
  service: GitService;
}

/**
 * The repository `owner` and `repoGit` name, or undefined: at most one
 * trailing `.git` is stripped where something remains (never a repository
 * named `.git`), and both names follow the vault's rules, as
 * `git.credential`'s do (`gitCredential.ts`).
 */
function githubRepository(
  owner: string,
  repoGit: string,
): { owner: string; repo: string } | undefined {
  const repo =
    repoGit.endsWith(".git") && repoGit.length > ".git".length
      ? repoGit.slice(0, -".git".length)
      : repoGit;
  if (repo === ".git") return undefined;
  const name = { owner, repo };
  return isGithubTokenRequest(name) ? name : undefined;
}

/**
 * The git request a target asks for, or `not-push` with its status: 404 for
 * a path that names no git operation, 403 for anything else this route
 * refuses (another method or query, an escape, an extra or empty segment, a
 * name outside the vault's rules).
 */
export function parseGitPushTarget(
  method: string | undefined,
  url: string,
): GitPushTarget | { refusal: "not-push"; status: 403 | 404 } {
  const notPush = (status: 403 | 404) =>
    ({ refusal: "not-push", status }) as const;
  if (!url.startsWith(GIT_PUSH_PREFIX)) return notPush(403);
  const mark = url.indexOf("?");
  const path = mark < 0 ? url : url.slice(0, mark);
  const query = mark < 0 ? undefined : url.slice(mark + 1);
  const op: GitPushOp | undefined = path.endsWith("/info/refs")
    ? "info-refs"
    : path.endsWith("/git-receive-pack")
      ? "receive-pack"
      : path.endsWith("/git-upload-pack")
        ? "upload-pack"
        : undefined;
  if (op === undefined) return notPush(404);
  if (path.includes("%")) return notPush(403);
  const parts = path.slice(GIT_PUSH_PREFIX.length).split("/");
  const service: GitService | undefined =
    op !== "info-refs"
      ? op
      : query !== undefined && Object.hasOwn(INFO_REFS_QUERIES, query)
        ? INFO_REFS_QUERIES[query as keyof typeof INFO_REFS_QUERIES]
        : undefined;
  const shaped =
    service !== undefined &&
    (op === "info-refs"
      ? parts.length === 4 && method === "GET"
      : parts.length === 3 && method === "POST" && query === undefined);
  const name = shaped ? githubRepository(parts[0]!, parts[1]!) : undefined;
  return name && service ? { ...name, op, service } : notPush(403);
}

/**
 * The fixed path logs and records show for a target under the prefix, valid
 * or not, else undefined. Never the owner, repository or query; never throws.
 */
export function gitPushShownPath(url: string): string | undefined {
  if (!url.startsWith(GIT_PUSH_PREFIX)) return undefined;
  const path = url.split("?")[0]!;
  if (path.endsWith("/info/refs")) return GIT_PUSH_SHOWN_PATHS.infoRefs;
  if (path.endsWith("/git-receive-pack"))
    return GIT_PUSH_SHOWN_PATHS.receivePack;
  if (path.endsWith("/git-upload-pack")) return GIT_PUSH_SHOWN_PATHS.uploadPack;
  return GIT_PUSH_SHOWN_PATHS.other;
}

// --- tickets ------------------------------------------------------------

export interface PushTickets {
  /** A new ticket for the client and repository, and its expiry. */
  mint(
    clientId: string,
    owner: string,
    repo: string,
  ): { ticket: string; expiresAt: number };
  /** Whether `ticket` is the client's, for this repository, unexpired. */
  check(clientId: string, owner: string, repo: string, ticket: string): boolean;
}

interface TicketEntry {
  hash: Buffer;
  clientId: string;
  owner: string;
  repo: string;
  expiresAt: number;
}

function ticketHash(ticket: string): Buffer {
  return createHash("sha256").update(ticket).digest();
}

/**
 * Push tickets in edge memory, kept only as sha256 hashes: an edge restart
 * forgets them all. A ticket is reusable until it expires; each client keeps
 * at most `perClient`, the oldest dropped first, and every call sweeps the
 * expired. Owner and repository compare lower-cased, as GitHub's do.
 */
export function createPushTickets(
  options: { now?: () => number; ttlMs?: number; perClient?: number } = {},
): PushTickets {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? TICKET_TTL_MS;
  const perClient = options.perClient ?? TICKETS_PER_CLIENT;
  const byHash = new Map<string, TicketEntry>();
  /** Each client's ticket keys, oldest first. */
  const byClient = new Map<string, string[]>();
  const drop = (key: string): void => {
    const entry = byHash.get(key);
    if (!entry) return;
    byHash.delete(key);
    const keys = byClient.get(entry.clientId) ?? [];
    const left = keys.filter((one) => one !== key);
    if (left.length) byClient.set(entry.clientId, left);
    else byClient.delete(entry.clientId);
  };
  const sweep = (at: number): void => {
    for (const [key, entry] of byHash) if (at >= entry.expiresAt) drop(key);
  };
  return {
    mint(clientId, owner, repo) {
      const at = now();
      sweep(at);
      const ticket = `pdpt_${randomBytes(32).toString("base64url")}`;
      const hash = ticketHash(ticket);
      const key = hash.toString("hex");
      const expiresAt = at + ttlMs;
      byHash.set(key, {
        hash,
        clientId,
        owner: owner.toLowerCase(),
        repo: repo.toLowerCase(),
        expiresAt,
      });
      const keys = [...(byClient.get(clientId) ?? []), key];
      byClient.set(clientId, keys);
      while ((byClient.get(clientId)?.length ?? 0) > perClient)
        drop(byClient.get(clientId)![0]!);
      return { ticket, expiresAt };
    },
    check(clientId, owner, repo, ticket) {
      const at = now();
      sweep(at);
      if (!PUSH_TICKET_RE.test(ticket)) return false;
      const hash = ticketHash(ticket);
      const entry = byHash.get(hash.toString("hex"));
      return (
        entry !== undefined &&
        timingSafeEqual(entry.hash, hash) &&
        entry.clientId === clientId &&
        entry.owner === owner.toLowerCase() &&
        entry.repo === repo.toLowerCase() &&
        at < entry.expiresAt
      );
    },
  };
}

/**
 * `git.pushTicket` for `clientId`: `host` is `github.com` (ASCII
 * case-insensitive) and `path` `owner/repo[.git]` by `git.credential`'s
 * rules, else `invalid_params`. No vault call and no gate: minting is memory
 * work, bounded per client by the store. Nothing here logs.
 */
export function pushTicketFor(
  tickets: PushTickets,
  clientId: string,
  request: GitPushTicketRequest,
): Payload {
  const parts =
    request.host.toLowerCase() === GITHUB_HOST
      ? PATH_RE.exec(request.path)
      : null;
  const name = parts ? githubRepository(parts[1]!, parts[2]!) : undefined;
  if (!name)
    throw new WorkerMethodError(
      INVALID_PARAMS,
      "Invalid git push ticket request.",
    );
  return encodeGitPushTicket(tickets.mint(clientId, name.owner, name.repo));
}

// --- refusals -----------------------------------------------------------

/**
 * Status and fixed text, after the marker. The ticket's 401 keeps its Basic
 * challenge, which git answers from its credential helper (D10: a fixed
 * marker body, not v02's empty one). No text names a request or upstream
 * string.
 */
const REFUSALS = {
  origin: [403, "Requests from a browser are refused."],
  "not-push": [
    403,
    "This route serves git fetch and push for github.com only.",
  ],
  "content-type": [
    415,
    "This route serves git fetch and push for github.com only.",
  ],
  "bad-request": [
    400,
    "This route serves git fetch and push for github.com only.",
  ],
  ticket: [
    401,
    "This push needs a ticket from the relay's git credential helper.",
  ],
  busy: [503, "Too many pushes from this machine at once; try again."],
  "too-large": [413, "The push is larger than the gateway's 512 MiB limit."],
  "not-connected": [
    403,
    "GitHub is not connected at the gateway; connect it on the gateway page.",
  ],
  "pat-missing": [
    403,
    "No GitHub personal access token is stored on the gateway; add one on the gateway page.",
  ],
  reconnect: [
    403,
    "The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page.",
  ],
  "vault-locked": [503, "The vault is locked."],
  "vault-unavailable": [
    503,
    "The gateway could not use your GitHub sign-in; try again.",
  ],
  "github-refused": [
    403,
    "GitHub did not accept this push with your gateway sign-in; if you have push access, connect GitHub again on the gateway page.",
  ],
  "no-push": [
    403,
    "No push access to this repository with your GitHub account through the gateway, or the gateway's GitHub App is not installed on it.",
  ],
  "not-found": [
    404,
    "Repository not found through the gateway: no access, or the gateway's GitHub App is not installed on it.",
  ],
  moved: [
    403,
    "GitHub redirected this repository; update the remote URL to its new name.",
  ],
  // Task-1567: the credential rule's refusals (`gitRouteCredential.ts`).
  uncovered: [
    404,
    "Repository not found through the gateway: the gateway's GitHub App does not cover it (or you have no access), and no personal access token is in use.",
  ],
  "coverage-unknown": [
    503,
    "The gateway could not check whether its GitHub App covers this repository; try again.",
  ],
  "pat-other-user": [
    403,
    "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway page.",
  ],
  "identity-unproven": [
    403,
    "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway page.",
  ],
  "pat-rejected": [
    403,
    "GitHub rejected the personal access token; replace it on the gateway page.",
  ],
  "no-read": [403, "No read access to this repository through the gateway."],
  upstream: [502, "GitHub did not answer the push; try again."],
  timeout: [504, "GitHub did not answer the push in time."],
} as const satisfies Record<string, readonly [number, string]>;

export type GitPushRefusal = keyof typeof REFUSALS;

/**
 * A refusal's status and its `text/plain` body: the marker, the fixed text
 * and a newline, which git prints as `remote: <line>` on info/refs.
 */
export function gitPushRefusal(code: GitPushRefusal): {
  status: number;
  body: string;
} {
  const [status, text] = REFUSALS[code];
  return { status, body: `${GATEWAY_REFUSAL_MARKER} ${text}\n` };
}
