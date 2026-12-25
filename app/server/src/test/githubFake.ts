/**
 * A loopback stand-in for `github.com` and `api.github.com` (Task-1444): one
 * HTTPS server presenting a CA-issued leaf with both hosts in its SAN,
 * reached through the vault's connect override (`GithubEndpoint`), so the TLS
 * name and `Host` stay the real ones and are recorded per request. It imports
 * nothing from `gateway/` (`workerBoundary.test.ts`).
 *
 * By default it answers as GitHub did in spike S1a (Task-1443): the OAuth
 * code exchange and refresh with rotating user tokens (`expires_in` 28800,
 * `refresh_token_expires_in` 15638400, errors as HTTP 200 `{error}`), `GET
 * /user`, a repository's permission view for the user its token belongs to,
 * the App's installation of a repository, a narrowed installation-token mint
 * (201, `permissions` and `repositories` as asked), the token's repository
 * list, and the revoke (204). A test scripts a route otherwise; `hold` parks
 * the next request on a route and `delayMs` slows every answer.
 *
 * git push over smart HTTP (Task-1447): `GET /<o>/<r>[.git]/info/refs?service=
 * git-receive-pack` and `POST /<o>/<r>[.git]/git-receive-pack` on
 * `github.com` take `Authorization: Basic <login>:<user token>` and run the
 * real `git receive-pack --stateless-rpc` on a per-fake bare repository,
 * created on first use and deleted by `reset()` and `close()`. Their records
 * carry the de-chunked body's bytes and sha256, the sha256 and length of the
 * raw bytes after the head as they arrived (framing included), and
 * `complete` false when the upload was cut. The read side
 * (`?service=git-upload-pack`, `git-upload-pack`) runs `git upload-pack` the
 * same way, protocol v2 included. It takes no credential, as for a public
 * repository, unless `privateReads` (F008) asks for a scoped read
 * installation token. A `Host` naming a port routes as its host, for a test
 * that reaches github.com on the fake's port.
 *
 * Two opt-ins serve the end-to-end push tests: `early` answers a git
 * request at its head while the fake keeps reading its body (GitHub's early
 * answers), and `streamReceivePack` feeds receive-pack's body to the real
 * `git receive-pack` as it arrives, so a cut upload reaches it as a cut pack
 * and the bare repository's refs show what was applied.
 *
 * Task-1567 (V4) adds the user's side of the App and a personal access
 * token: `/repos/{o}/{r}` carries `private` and the user's `pull`; with
 * `appUserRepoView` it answers as GitHub does to the App user token, a
 * private repository off the App 404 (the default keeps S1a's answer, as
 * the vault's tests expect); `forbiddenRepoChecks` makes it 403;
 * `/user/installations` and `/user/installations/{id}/repositories` list
 * the user's installation and its repositories (paged), and `addPat` issues
 * a personal access token that `GET /user` names and the git routes accept
 * as Basic on every repository its owner may read or push, `noApp`
 * included. An installation token never reads a `noApp` repository. Every
 * request records the `credential` kind it carried.
 *
 * Every token, code, secret and id here is fake. A personal access token
 * has the classic shape `githubPatKind` accepts, built at run time from
 * parts so no file holds a literal with the real prefix; no other value is
 * shaped like a real GitHub token.
 */
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { TLSSocket } from "node:tls";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";
import { listenHandedHttps, onIncompleteRequestClose } from "./handedHttps.ts";

export const FAKE_GITHUB_CLIENT = {
  clientId: "fake-github-client-id",
  clientSecret: "fake-github-client-secret-sentinel",
};
export const FAKE_GITHUB_APP_ID = 4242;
export const FAKE_GITHUB_CODE = "fake-github-auth-code";
export const FAKE_GITHUB_REDIRECT =
  "https://gateway.example.test/auth/github/callback";
export const FAKE_INSTALLATION_ID = 7001;

let testAppKey: KeyObject | undefined;
/**
 * The GitHub App client a test vault holds: the fake client, and a signer
 * over an RSA key generated at test time (never a fixture), with its public
 * half to verify the JWT.
 */
export function fakeGithubApp(): {
  client: {
    appId: number;
    clientId: string;
    clientSecret: string;
    sign(data: string): Buffer;
  };
  publicKey: KeyObject;
} {
  testAppKey ??= generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const key = testAppKey;
  return {
    client: {
      appId: FAKE_GITHUB_APP_ID,
      ...FAKE_GITHUB_CLIENT,
      sign: (data) => sign("sha256", Buffer.from(data, "utf8"), key),
    },
    publicKey: createPublicKey(key),
  };
}

/** A GitHub identity the fake hands tokens out for. */
export interface FakeGithubUser {
  login: string;
  id: number;
}
export const FAKE_GITHUB_USER: FakeGithubUser = { login: "fake-user", id: 501 };
export const FAKE_GITHUB_OTHER: FakeGithubUser = {
  login: "fake-other",
  id: 502,
};

/** A repository the fake knows, and who may pull it. */
export interface FakeRepository {
  id: number;
  fullName: string;
  pullers: Set<string>;
  /** Who may push it over git (Task-1447). */
  pushers: Set<string>;
  /** Off the App's installation: its installation lookup is 404. */
  noApp?: boolean;
  /** Public: its repository answer says `private: false`. Private by default. */
  public?: boolean;
}

export type GithubRoute =
  | "token"
  | "user"
  | "repo"
  | "installation"
  | "mint"
  | "installationRepos"
  | "revoke"
  | "userInstallations"
  | "userInstallationRepos"
  | "gitInfoRefs"
  | "gitReceivePack"
  | "gitUploadInfoRefs"
  | "gitUploadPack"
  | "other";

export interface SeenGithubRequest {
  route: GithubRoute;
  method: string;
  path: string;
  host: string | undefined;
  /** The TLS server name the client asked for. */
  servername: string | false | null;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** The form body's fields (the OAuth token route). */
  form: Record<string, string>;
  /** The bearer credential, if any. */
  bearer: string | undefined;
  /**
   * git routes: the body as Node's parser hands it on, de-chunked but before
   * any gzip decoding, and its sha256.
   */
  bodyBytes?: Buffer;
  bodySha256?: string;
  /**
   * git routes: the raw bytes after the head as they arrived on the wire,
   * transfer framing (chunk-size lines, extensions, CRLFs, trailers)
   * included: their sha256, their length, and the framing the head declared.
   */
  rawBodySha256?: string;
  rawBodyLength?: number;
  /** Whether the complete message framing reached the socket tap. */
  rawBodyComplete?: boolean;
  framing?: "chunked" | "length" | "none";
  /** git routes: whether the body ended; a cut upload is recorded false. */
  complete?: boolean;
  /** A `Basic` credential's login and password, if any. */
  basic?: { login: string; password: string } | undefined;
  /**
   * The kind of credential the request carried (Bearer or Basic password):
   * a live or revoked user token, a personal access token, an installation
   * token, none, or anything else (Task-1567 V4).
   */
  credential?: FakeCredentialKind;
}

export type FakeCredentialKind =
  "user" | "pat" | "installation" | "none" | "other";

export type GithubResponder = (
  seen: SeenGithubRequest,
  res: { status(code: number, body?: unknown): void; raw: ServerResponse },
) => void;

export interface GithubFake {
  /** The vault's `githubEndpoint`: where to connect and the CA. */
  readonly endpoint: {
    connect: { host: string; port: number };
    ca: string;
    timeoutMs?: number;
  };
  readonly seen: SeenGithubRequest[];
  /** Scripted answers by route; unset routes answer as GitHub. */
  readonly script: Partial<Record<GithubRoute, GithubResponder>>;
  /** Whose tokens the next code exchange hands out. */
  identity: FakeGithubUser;
  /** The repositories the fake knows, by lowercase `owner/repo`. */
  readonly repositories: Map<string, FakeRepository>;
  /** The user tokens' `expires_in`; 28800. */
  expiresInS: number;
  /** Every answer waits this long first; 0. */
  delayMs: number;
  /** User and refresh tokens issued, in order. */
  readonly issuedAccess: string[];
  readonly issuedRefresh: string[];
  /** Installation tokens minted, in order. */
  readonly minted: string[];
  /** Personal access tokens issued by `addPat`, in order. */
  readonly issuedPats: string[];
  /**
   * Issues a classic-shaped personal access token for `user` (Task-1567):
   * `GET /user` names its owner, and the git routes accept it as Basic
   * `<login>:<token>` on every repository its owner may read or push.
   */
  addPat(user: FakeGithubUser): string;
  /**
   * Repositories (lower-case `owner/repo`) whose user-token
   * `GET /repos/{o}/{r}` answers 403, as for an SSO or policy block; their
   * git routes are unchanged. Empty.
   */
  readonly forbiddenRepoChecks: Set<string>;
  /**
   * Opt-in (Task-1567): the user-token repository answer is the App user
   * token's view, so a private `noApp` repository is 404. false.
   */
  appUserRepoView: boolean;
  /** The requests that carried each credential kind. */
  byCredential(kind: FakeCredentialKind): SeenGithubRequest[];
  /**
   * Opt-in (F008): the read side answers as for a private repository. Basic
   * is required, and only an installation token minted for that repository
   * with exactly contents and metadata read, and not revoked, is accepted;
   * no credential, a user token or a push ticket is 401. false.
   */
  privateReads: boolean;
  /**
   * Opt-in early answers by git route: called when the request's head
   * arrives, before its body is read. A responder that returns true owns
   * the answer: the fake still reads and records the body, and answers
   * nothing more. `reset()` clears them.
   */
  readonly early: Partial<
    Record<
      GithubRoute,
      (req: IncomingMessage, res: ServerResponse) => boolean | undefined
    >
  >;
  /**
   * Opt-in: a receive-pack POST from a user who may push streams its body
   * into `git receive-pack --stateless-rpc` as it arrives, instead of after
   * it ends. A cut upload ends receive-pack's input at the cut, so the bare
   * repository's refs are the oracle of what was applied. false.
   */
  streamReceivePack: boolean;
  /** Each streamed receive-pack's exit code, in order (null: a signal). */
  readonly receivePackExits: (number | null)[];
  hold(route: GithubRoute): { arrived: Promise<void>; release(): void };
  /**
   * A mint responder that issues a token as the default does, then answers
   * `status` with its body's members replaced, or (as `undefined`) dropped,
   * by `overrides`.
   */
  mintWith(
    overrides: Record<string, unknown>,
    status?: number,
  ): GithubResponder;
  on(route: GithubRoute): SeenGithubRequest[];
  /**
   * Adds a repository `owner/name` with id `id` that `pullers` may pull and
   * `pushers` push.
   */
  addRepository(
    fullName: string,
    id: number,
    pullers: string[],
    pushers?: string[],
  ): void;
  /** The repository's bare git directory, created on first use. */
  bareDir(fullName: string): string;
  /** The default answer of `route`, for a script that wraps it. */
  asGithub(route: GithubRoute): GithubResponder;
  /**
   * Revokes the user token `token`: the default `user` and `repo` routes
   * answer 401 to it from now on, as GitHub does to a revoked grant's token.
   */
  revokeAccess(token: string): void;
  /** Back to the default answers, forgetting what was seen. */
  reset(): void;
  close(): Promise<void>;
}

/**
 * A user-token answer in S1a's shape (`a3`, `a9`), its fake token values
 * tagged `tag`; `overrides` replace or (as `undefined`) drop members.
 */
export function githubTokenAnswer(
  tag: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    access_token: `fake-gh-user-access-${tag}`,
    expires_in: 28_800,
    refresh_token: `fake-gh-refresh-${tag}`,
    refresh_token_expires_in: 15_638_400,
    scope: "",
    token_type: "bearer",
    ...overrides,
  };
}

export function githubJson(status: number, body?: unknown): GithubResponder {
  return (_seen, res) => res.status(status, body);
}

/** `expires_at` as GitHub writes it: whole seconds, `Z`. */
export function githubTime(epochMs: number): string {
  return new Date(Math.floor(epochMs / 1000) * 1000)
    .toISOString()
    .replace(".000Z", "Z");
}

const API_HOST = "api.github.com";
const WEB_HOST = "github.com";
const GIT_INFO_REFS_RE = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/info\/refs$/;
const GIT_RECEIVE_PACK_RE = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/git-receive-pack$/;
const GIT_UPLOAD_PACK_RE = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/git-upload-pack$/;

/** The `owner/repo` of a git route's path, lower-cased. */
function gitRepositoryKey(path: string): string {
  const bare = path.split("?")[0] ?? "";
  const match =
    GIT_INFO_REFS_RE.exec(bare) ??
    GIT_RECEIVE_PACK_RE.exec(bare) ??
    GIT_UPLOAD_PACK_RE.exec(bare);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : "";
}

/**
 * Where the chunked body starting at `at` ends (after the last-chunk and its
 * trailer section), or undefined while it is incomplete.
 */
function chunkedEnd(buf: Buffer, at: number): number | undefined {
  for (;;) {
    const eol = buf.indexOf("\r\n", at);
    if (eol < 0) return undefined;
    const sizeText = buf.subarray(at, eol).toString("latin1").split(";")[0];
    const size = Number.parseInt(sizeText?.trim() ?? "", 16);
    if (!Number.isSafeInteger(size)) return undefined;
    at = eol + 2;
    if (size === 0)
      for (;;) {
        const end = buf.indexOf("\r\n", at);
        if (end < 0) return undefined;
        if (end === at) return end + 2;
        at = end + 2;
      }
    at += size + 2;
    if (at > buf.length) return undefined;
  }
}

/**
 * The first request message in `buf`: where its body starts and ends (end
 * undefined while incomplete) and the framing its head declares; undefined
 * before the head is whole.
 */
function rawMessage(buf: Buffer):
  | {
      bodyStart: number;
      end: number | undefined;
      framing: "chunked" | "length" | "none";
    }
  | undefined {
  const headEnd = buf.indexOf("\r\n\r\n");
  if (headEnd < 0) return undefined;
  const bodyStart = headEnd + 4;
  let length: number | undefined;
  let chunked = false;
  for (const line of buf
    .subarray(0, headEnd)
    .toString("latin1")
    .split("\r\n")
    .slice(1)) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    if (name === "content-length") length = Number(value);
    if (name === "transfer-encoding" && value.includes("chunked"))
      chunked = true;
  }
  if (chunked)
    return { bodyStart, end: chunkedEnd(buf, bodyStart), framing: "chunked" };
  if (length !== undefined)
    return {
      bodyStart,
      end: bodyStart + length <= buf.length ? bodyStart + length : undefined,
      framing: "length",
    };
  return { bodyStart, end: bodyStart, framing: "none" };
}

/**
 * The bytes one connection received, as they arrived, handed out one request
 * message at a time: the fake's oracle for raw body bytes (AC6), which
 * Node's parser de-chunks before any `data` event on the request.
 */
class RawTap {
  private chunks: Buffer[] = [];

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
  }

  /**
   * The next message's raw body (framing included), its length and framing;
   * a message cut short takes everything that arrived.
   */
  take():
    | Pick<
        SeenGithubRequest,
        "rawBodySha256" | "rawBodyLength" | "rawBodyComplete" | "framing"
      >
    | undefined {
    const buf = Buffer.concat(this.chunks);
    const message = rawMessage(buf);
    if (!message) {
      this.chunks = [];
      return undefined;
    }
    const end = message.end ?? buf.length;
    this.chunks = end < buf.length ? [buf.subarray(end)] : [];
    const body = buf.subarray(message.bodyStart, end);
    return {
      rawBodySha256: createHash("sha256").update(body).digest("hex"),
      rawBodyLength: body.length,
      rawBodyComplete: message.end !== undefined,
      framing: message.framing,
    };
  }
}

/** One pkt-line. */
function pktLine(text: string): string {
  return `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
}

function routeOf(hostField: string | undefined, method: string, path: string) {
  const bare = path.split("?")[0] ?? "";
  // git names the port when a test reaches github.com on the fake's own.
  const host = hostField?.replace(/:\d+$/, "");
  if (host === WEB_HOST) {
    if (method === "POST" && bare === "/login/oauth/access_token")
      return "token";
    if (
      method === "GET" &&
      GIT_INFO_REFS_RE.test(bare) &&
      path.slice(bare.length) === "?service=git-receive-pack"
    )
      return "gitInfoRefs";
    if (method === "POST" && GIT_RECEIVE_PACK_RE.test(bare))
      return "gitReceivePack";
    if (
      method === "GET" &&
      GIT_INFO_REFS_RE.test(bare) &&
      path.slice(bare.length) === "?service=git-upload-pack"
    )
      return "gitUploadInfoRefs";
    if (method === "POST" && GIT_UPLOAD_PACK_RE.test(bare))
      return "gitUploadPack";
    return "other";
  }
  if (host !== API_HOST) return "other";
  if (method === "GET" && bare === "/user") return "user";
  if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(bare)) return "repo";
  if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(bare))
    return "installation";
  if (
    method === "POST" &&
    /^\/app\/installations\/\d+\/access_tokens$/.test(bare)
  )
    return "mint";
  if (method === "GET" && bare === "/installation/repositories")
    return "installationRepos";
  if (method === "DELETE" && bare === "/installation/token") return "revoke";
  if (method === "GET" && bare === "/user/installations")
    return "userInstallations";
  if (
    method === "GET" &&
    /^\/user\/installations\/\d+\/repositories$/.test(bare)
  )
    return "userInstallationRepos";
  return "other";
}

export async function startGithubFake(
  options: {
    /** The raw pipelining test supplies its gate for Bun's handed parser. */
    handedPipeline?: (parser: http.Server) => {
      watch(socket: TLSSocket): void;
    };
  } = {},
): Promise<GithubFake> {
  const ca = await loadOrCreateCa();
  // Bun's https.Server ignores SNICallback; one leaf must cover both names.
  const leaf = issueLeafCertificate(ca, WEB_HOST, [API_HOST]);
  const seen: SeenGithubRequest[] = [];
  const issuedAccess: string[] = [];
  const issuedRefresh: string[] = [];
  const minted: string[] = [];
  const repositories = new Map<string, FakeRepository>();
  /** Live user tokens and live refresh tokens, by value, to their user. */
  const accessUsers = new Map<string, FakeGithubUser>();
  const refreshUsers = new Map<string, FakeGithubUser>();
  /** Each minted token's repository ids. */
  const mintedRepos = new Map<string, number[]>();
  /** Each minted token's permissions, as asked. */
  const mintedPermissions = new Map<string, Record<string, string>>();
  /** Installation tokens revoked through `DELETE /installation/token`. */
  const revokedInstall = new Set<string>();
  /** User tokens `revokeAccess` revoked. */
  const revoked = new Set<string>();
  /** Personal access tokens, by value, to their owner. */
  const patUsers = new Map<string, FakeGithubUser>();
  const issuedPats: string[] = [];
  const forbiddenRepoChecks = new Set<string>();
  /** The kind of credential `token` is, as the fake issued it. */
  const credentialKind = (token: string | undefined): FakeCredentialKind =>
    token === undefined
      ? "none"
      : patUsers.has(token)
        ? "pat"
        : accessUsers.has(token)
          ? "user"
          : mintedRepos.has(token)
            ? "installation"
            : "other";
  const holds = new Map<
    GithubRoute,
    { arrived: () => void; released: Promise<void> }
  >();
  let issued = 0;
  /** The bare repositories, under one temp dir `close()` deletes. */
  let gitRoot: string | undefined;
  const bareDirs = new Map<string, string>();
  const bareDir = (fullName: string): string => {
    const key = fullName.toLowerCase();
    const known = bareDirs.get(key);
    if (known) return known;
    gitRoot ??= mkdtempSync(join(tmpdir(), "github-fake-git-"));
    const dir = join(gitRoot, `${bareDirs.size + 1}.git`);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir], {
      env: gitEnv(),
    });
    bareDirs.set(key, dir);
    return dir;
  };
  /** git's environment here: no user or system config, no prompt. */
  const gitEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: gitRoot ?? tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  });
  /**
   * The repository a git request may push, or the status refusing it, as
   * GitHub answers: a bad or revoked token 401, an unknown or uninstalled
   * repository 404, a user without push 403.
   */
  const gitAccess = (
    request: SeenGithubRequest,
  ): { dir: string } | { status: number; text: string } => {
    const login = request.basic?.login;
    const token = request.basic?.password ?? "";
    const pat = patUsers.get(token);
    const user =
      pat ?? (revoked.has(token) ? undefined : accessUsers.get(token));
    if (!user || user.login !== login)
      return { status: 401, text: "Invalid username or token." };
    const repo = repositories.get(gitRepositoryKey(request.path));
    // A personal access token reaches what its owner may, App or not.
    if (
      pat &&
      repo &&
      (repo.pullers.has(user.login) || repo.pushers.has(user.login))
    )
      return repo.pushers.has(user.login)
        ? { dir: bareDir(repo.fullName) }
        : { status: 403, text: "Permission denied." };
    if (!repo || repo.noApp || pat)
      return { status: 404, text: "Repository not found." };
    if (!repo.pushers.has(user.login))
      return { status: 403, text: "Permission denied." };
    return { dir: bareDir(repo.fullName) };
  };
  /**
   * Whether `token` is a live installation token minted for repository `id`
   * with exactly the read mint's permissions (contents and metadata read).
   */
  const isScopedReadToken = (token: string, id: number): boolean => {
    const permissions = mintedPermissions.get(token);
    return (
      !revokedInstall.has(token) &&
      (mintedRepos.get(token) ?? []).includes(id) &&
      permissions !== undefined &&
      Object.keys(permissions).sort().join(",") === "contents,metadata" &&
      permissions.contents === "read" &&
      permissions.metadata === "read"
    );
  };
  /**
   * The read side. By default as for a public repository: no credential
   * needed, a live user or installation token accepted, any other refused.
   * With `privateReads` (F008), only a scoped read installation token for
   * that repository. Unknown or uninstalled repositories 404.
   */
  const gitReadAccess = (
    request: SeenGithubRequest,
  ): { dir: string } | { status: number; text: string } => {
    const token = request.basic?.password;
    const refused = { status: 401, text: "Invalid username or token." };
    // A personal access token reads what its owner may, App or not
    // (Task-1567); with or without `privateReads`.
    const pat = token === undefined ? undefined : patUsers.get(token);
    if (pat) {
      if (request.basic?.login !== pat.login) return refused;
      const repo = repositories.get(gitRepositoryKey(request.path));
      return repo &&
        (repo.pullers.has(pat.login) || repo.pushers.has(pat.login))
        ? { dir: bareDir(repo.fullName) }
        : { status: 404, text: "Repository not found." };
    }
    const live =
      token !== undefined &&
      ((!revoked.has(token) && accessUsers.has(token)) ||
        (!revokedInstall.has(token) && mintedRepos.has(token)));
    if (!fake.privateReads && token !== undefined && !live) return refused;
    const repo = repositories.get(gitRepositoryKey(request.path));
    if (
      fake.privateReads &&
      !(token && repo && isScopedReadToken(token, repo.id))
    )
      return refused;
    if (!repo || repo.noApp)
      return { status: 404, text: "Repository not found." };
    return { dir: bareDir(repo.fullName) };
  };
  /** `git <service> --stateless-rpc` on `dir`, its output answered. */
  const statelessRpc = (
    service: "receive-pack" | "upload-pack",
    request: SeenGithubRequest,
    res: ServerResponse,
    dir: string,
    input: Buffer | undefined,
  ): void => {
    const protocol = request.headers["git-protocol"];
    const v2 = typeof protocol === "string" && protocol.includes("version=2");
    // http-backend's advertisement: the service line, except under v2.
    const prefix =
      input || v2 ? "" : `${pktLine(`# service=git-${service}\n`)}0000`;
    const contentType = `application/x-git-${service}-${input ? "result" : "advertisement"}`;
    const child = spawn(
      "git",
      [service, "--stateless-rpc", ...(input ? [] : ["--advertise-refs"]), dir],
      {
        env: {
          ...gitEnv(),
          ...(typeof protocol === "string" ? { GIT_PROTOCOL: protocol } : {}),
        },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const out: Buffer[] = [Buffer.from(prefix)];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) => {
      if (res.destroyed) return;
      if (code !== 0) {
        res.writeHead(500).end();
        return;
      }
      const body = Buffer.concat(out);
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": body.length,
        "cache-control": "no-cache",
      });
      res.end(body);
    });
  };
  /**
   * `streamReceivePack`: receive-pack fed as the body arrives, its output
   * answered once both end. A request cut before its message end kills
   * receive-pack: it never sees an EOF the client did not send, so a whole
   * pack in a cut request applies no ref (F021). Refused pushes return
   * undefined and take the default path.
   */
  const streamedReceivePack = (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    basic: { login: string; password: string } | undefined,
  ) => {
    const access = gitAccess({ path, basic } as SeenGithubRequest);
    if (!("dir" in access)) return undefined;
    const child = spawn(
      "git",
      ["receive-pack", "--stateless-rpc", access.dir],
      { env: gitEnv(), stdio: ["pipe", "pipe", "ignore"] },
    );
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stdin.on("error", () => {});
    // A parser end alone is not proof of a whole upload. Only the complete
    // wire message may give receive-pack EOF; a cut kills it instead.
    req.pipe(child.stdin, { end: false });
    let inputComplete = false;
    child.on("close", (code) => {
      fake.receivePackExits.push(code);
      if (res.destroyed || !inputComplete) return;
      const body = Buffer.concat(out);
      if (code !== 0) {
        res.writeHead(500).end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/x-git-receive-pack-result",
        "content-length": body.length,
        "cache-control": "no-cache",
      });
      res.end(body);
    });
    return {
      end() {
        inputComplete = true;
        child.stdin.end();
      },
      cut() {
        req.unpipe(child.stdin);
        child.kill("SIGKILL");
      },
    };
  };
  /** A git request's body, gzip decoded as git may send it. */
  const gitBody = (request: SeenGithubRequest): Buffer => {
    const raw = request.bodyBytes ?? Buffer.alloc(0);
    return request.headers["content-encoding"] === "gzip"
      ? gunzipSync(raw)
      : raw;
  };
  const gitRefused = (
    res: ServerResponse,
    refusal: { status: number; text: string },
  ) => {
    const headers: Record<string, string | number> = {
      "content-type": "text/plain",
      "content-length": Buffer.byteLength(refusal.text),
    };
    if (refusal.status === 401)
      headers["www-authenticate"] = 'Basic realm="GitHub"';
    res.writeHead(refusal.status, headers).end(refusal.text);
  };

  const issueUserTokens = (user: FakeGithubUser) => {
    issued += 1;
    const answer = githubTokenAnswer(String(issued), {
      expires_in: fake.expiresInS,
    });
    const access = answer.access_token as string;
    const refresh = answer.refresh_token as string;
    accessUsers.set(access, user);
    refreshUsers.set(refresh, user);
    issuedAccess.push(access);
    issuedRefresh.push(refresh);
    return answer;
  };

  /** A default mint's answer: the asked permissions and repositories. */
  const mintAnswer = (request: SeenGithubRequest): Record<string, unknown> => {
    const asked = JSON.parse(request.body) as {
      repository_ids: number[];
      permissions: Record<string, string>;
    };
    const token = `fake-gh-install-${minted.length + 1}`;
    minted.push(token);
    mintedRepos.set(token, asked.repository_ids);
    mintedPermissions.set(token, asked.permissions);
    return {
      token,
      expires_at: githubTime(Date.now() + 3_600_000),
      permissions: asked.permissions,
      repository_selection: "selected",
      repositories: asked.repository_ids.map((id) => ({
        id,
        full_name: `fake-owner/repo-${id}`,
      })),
    };
  };

  /** A live App user token's owner (never a personal access token). */
  const liveUser = (token: string | undefined): FakeGithubUser | undefined =>
    token === undefined || revoked.has(token)
      ? undefined
      : accessUsers.get(token);
  const userMay = (repo: FakeRepository, user: FakeGithubUser): boolean =>
    repo.pullers.has(user.login) || repo.pushers.has(user.login);
  /** One page of `all` by the path's `per_page` (≤ 100) and `page`. */
  const paged = <T>(path: string, all: T[]): { page: number; items: T[] } => {
    const query = new URLSearchParams(path.split("?")[1] ?? "");
    const perPage = Math.min(Number(query.get("per_page") ?? 30) || 30, 100);
    const page = Math.max(Number(query.get("page") ?? 1) || 1, 1);
    return { page, items: all.slice((page - 1) * perPage, page * perPage) };
  };

  const defaults: Record<GithubRoute, GithubResponder> = {
    token(request, res) {
      if (request.form.grant_type === "refresh_token") {
        const user = refreshUsers.get(request.form.refresh_token ?? "");
        if (!user) {
          res.status(200, {
            error: "bad_refresh_token",
            error_description: "The refresh token passed is incorrect.",
            error_uri: "https://docs.github.com/fake",
          });
          return;
        }
        refreshUsers.delete(request.form.refresh_token!);
        res.status(200, issueUserTokens(user));
        return;
      }
      if (request.form.code !== FAKE_GITHUB_CODE) {
        res.status(200, {
          error: "bad_verification_code",
          error_description: "The code passed is incorrect or expired.",
          error_uri: "https://docs.github.com/fake",
        });
        return;
      }
      res.status(200, issueUserTokens(fake.identity));
    },
    user(request, res) {
      const user =
        patUsers.get(request.bearer ?? "") ??
        (revoked.has(request.bearer ?? "")
          ? undefined
          : accessUsers.get(request.bearer ?? ""));
      if (!user) res.status(401, { message: "Bad credentials" });
      else
        res.status(200, {
          login: user.login,
          id: user.id,
          node_id: "FAKE_NODE",
          type: "User",
          site_admin: false,
        });
    },
    repo(request, res) {
      const user = revoked.has(request.bearer ?? "")
        ? undefined
        : accessUsers.get(request.bearer ?? "");
      const key = request.path.slice("/repos/".length).toLowerCase();
      const repo = repositories.get(key);
      if (!user) {
        res.status(401, { message: "Bad credentials" });
        return;
      }
      // The App user token sees a private repository only through the
      // App's installation (Task-1567).
      if (!repo || (fake.appUserRepoView && repo.noApp && !repo.public)) {
        res.status(404, { message: "Not Found" });
        return;
      }
      if (forbiddenRepoChecks.has(key)) {
        res.status(403, { message: "Resource not accessible by integration" });
        return;
      }
      res.status(200, {
        id: repo.id,
        full_name: repo.fullName,
        private: !repo.public,
        default_branch: "main",
        permissions: {
          admin: false,
          maintain: false,
          push: false,
          triage: false,
          pull: repo.pullers.has(user.login),
        },
      });
    },
    installation(request, res) {
      const key = request.path
        .slice("/repos/".length, -"/installation".length)
        .toLowerCase();
      const repo = repositories.get(key);
      if (!repo || repo.noApp) res.status(404, { message: "Not Found" });
      else
        res.status(200, {
          id: FAKE_INSTALLATION_ID,
          app_id: FAKE_GITHUB_APP_ID,
          repository_selection: "selected",
        });
    },
    mint: (request, res) => res.status(201, mintAnswer(request)),
    installationRepos(request, res) {
      const ids = mintedRepos.get(request.bearer ?? "");
      if (!ids) {
        res.status(401, { message: "Bad credentials" });
        return;
      }
      res.status(200, {
        total_count: ids.length,
        repository_selection: "selected",
        repositories: ids.map((id) => ({ id })),
      });
    },
    revoke(request, res) {
      if (request.bearer !== undefined) revokedInstall.add(request.bearer);
      res.status(204);
    },
    userInstallations(request, res) {
      const user = liveUser(request.bearer);
      if (!user) return res.status(401, { message: "Bad credentials" });
      const installed = [...repositories.values()].some(
        (repo) => !repo.noApp && userMay(repo, user),
      );
      const all = installed
        ? [{ id: FAKE_INSTALLATION_ID, app_id: FAKE_GITHUB_APP_ID }]
        : [];
      const { items } = paged(request.path, all);
      res.status(200, {
        total_count: all.length,
        installations: items,
      });
    },
    userInstallationRepos(request, res) {
      const user = liveUser(request.bearer);
      if (!user) return res.status(401, { message: "Bad credentials" });
      const id = Number(
        /\/user\/installations\/(\d+)\//.exec(request.path)?.[1],
      );
      if (id !== FAKE_INSTALLATION_ID)
        return res.status(404, { message: "Not Found" });
      const all = [...repositories.values()]
        .filter((repo) => !repo.noApp && userMay(repo, user))
        .map((repo) => ({ id: repo.id, full_name: repo.fullName }));
      const { items } = paged(request.path, all);
      res.status(200, {
        total_count: all.length,
        repository_selection: "selected",
        repositories: items,
      });
    },
    gitInfoRefs(request, res) {
      const access = gitAccess(request);
      if (!("dir" in access)) return gitRefused(res.raw, access);
      statelessRpc("receive-pack", request, res.raw, access.dir, undefined);
    },
    gitReceivePack(request, res) {
      const access = gitAccess(request);
      if (!("dir" in access)) return gitRefused(res.raw, access);
      statelessRpc(
        "receive-pack",
        request,
        res.raw,
        access.dir,
        gitBody(request),
      );
    },
    gitUploadInfoRefs(request, res) {
      const access = gitReadAccess(request);
      if (!("dir" in access)) return gitRefused(res.raw, access);
      statelessRpc("upload-pack", request, res.raw, access.dir, undefined);
    },
    gitUploadPack(request, res) {
      const access = gitReadAccess(request);
      if (!("dir" in access)) return gitRefused(res.raw, access);
      statelessRpc(
        "upload-pack",
        request,
        res.raw,
        access.dir,
        gitBody(request),
      );
    },
    other(_request, res) {
      res.status(404, { message: "Not Found" });
    },
  };

  const script: Partial<Record<GithubRoute, GithubResponder>> = {};
  const fake: GithubFake = {
    endpoint: { connect: { host: "127.0.0.1", port: 0 }, ca: ca.certPem },
    seen,
    script,
    identity: FAKE_GITHUB_USER,
    repositories,
    expiresInS: 28_800,
    delayMs: 0,
    issuedAccess,
    issuedRefresh,
    minted,
    issuedPats,
    forbiddenRepoChecks,
    appUserRepoView: false,
    addPat(user) {
      const token =
        ["gh", "p_"].join("") +
        `FAKEPAT${issuedPats.length + 1}T1567SENTINEL`.padEnd(40, "0");
      patUsers.set(token, user);
      issuedPats.push(token);
      return token;
    },
    byCredential: (kind) =>
      seen.filter((request) => request.credential === kind),
    privateReads: false,
    early: {},
    streamReceivePack: false,
    receivePackExits: [],
    hold(route) {
      let arrived!: () => void;
      let release!: () => void;
      const arrivedP = new Promise<void>((resolve) => (arrived = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      holds.set(route, { arrived, released });
      return { arrived: arrivedP, release };
    },
    mintWith:
      (overrides, status = 201) =>
      (request, res) =>
        res.status(status, { ...mintAnswer(request), ...overrides }),
    on: (route) => seen.filter((request) => request.route === route),
    addRepository(fullName, id, pullers, pushers = []) {
      repositories.set(fullName.toLowerCase(), {
        id,
        fullName,
        pullers: new Set(pullers),
        pushers: new Set(pushers),
      });
    },
    bareDir,
    asGithub: (route) => defaults[route],
    revokeAccess(token) {
      revoked.add(token);
    },
    reset() {
      seen.length = 0;
      for (const route of Object.keys(script) as GithubRoute[])
        delete script[route];
      fake.identity = FAKE_GITHUB_USER;
      fake.expiresInS = 28_800;
      fake.delayMs = 0;
      delete fake.endpoint.timeoutMs;
      repositories.clear();
      revoked.clear();
      revokedInstall.clear();
      patUsers.clear();
      issuedPats.length = 0;
      forbiddenRepoChecks.clear();
      fake.appUserRepoView = false;
      holds.clear();
      fake.privateReads = false;
      for (const route of Object.keys(fake.early) as GithubRoute[])
        delete fake.early[route];
      fake.streamReceivePack = false;
      fake.receivePackExits.length = 0;
      // A repository added again starts from an empty bare repository.
      bareDirs.clear();
      if (gitRoot) rmSync(gitRoot, { recursive: true, force: true });
      gitRoot = undefined;
    },
    close: async () => {
      await server.close();
      if (gitRoot) rmSync(gitRoot, { recursive: true, force: true });
    },
  };

  /** Each connection's raw bytes (`RawTap`). */
  const taps = new WeakMap<TLSSocket, RawTap>();
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    const path = req.url ?? "";
    const method = req.method ?? "";
    const host = req.headers.host;
    const route: GithubRoute = routeOf(host, method, path);
    const git = route.startsWith("git");
    const authorization = req.headers.authorization;
    const basicText =
      typeof authorization === "string" && authorization.startsWith("Basic ")
        ? Buffer.from(authorization.slice("Basic ".length), "base64").toString(
            "utf8",
          )
        : undefined;
    const colon = basicText?.indexOf(":") ?? -1;
    const basic =
      basicText !== undefined && colon >= 0
        ? {
            login: basicText.slice(0, colon),
            password: basicText.slice(colon + 1),
          }
        : undefined;
    const tap = taps.get(req.socket as TLSSocket);
    const gitRecord = (ended: boolean) => {
      const bodyBytes = Buffer.concat(chunks);
      const rawBody = tap?.take();
      return {
        bodyBytes,
        bodySha256: createHash("sha256").update(bodyBytes).digest("hex"),
        ...rawBody,
        complete: ended && rawBody?.rawBodyComplete === true,
        basic,
      };
    };
    // An early responder or a streamed receive-pack owns the answer.
    const early = git ? fake.early[route] : undefined;
    let owned = early?.(req, res) === true;
    const stream =
      !owned && route === "gitReceivePack" && fake.streamReceivePack
        ? streamedReceivePack(req, res, path, basic)
        : undefined;
    owned ||= stream !== undefined;
    // A cut git upload is recorded, never answered. A handed request may
    // miss its abort notification even when the real TLS connection ended.
    let cut = false;
    const recordCut = (body = gitRecord(false)) => {
      cut = true;
      stream?.cut();
      seen.push({
        route,
        method,
        path,
        host,
        servername: (req.socket as TLSSocket).servername,
        headers: req.headers,
        body: "",
        form: {},
        bearer: undefined,
        ...body,
        credential: credentialKind(basic?.password),
      });
    };
    if (git) onIncompleteRequestClose(req, recordCut);
    req.on("end", () => {
      if (cut) return;
      // Every message advances the connection's tap, a git one's records it.
      const bodyCapture = git ? gitRecord(true) : undefined;
      if (bodyCapture && !bodyCapture.complete) {
        recordCut(bodyCapture);
        return;
      }
      stream?.end();
      if (!git) tap?.take();
      const body = git ? "" : Buffer.concat(chunks).toString("utf8");
      const request: SeenGithubRequest = {
        route,
        method,
        path,
        host,
        servername: (req.socket as TLSSocket).servername,
        headers: req.headers,
        body,
        form:
          route === "token"
            ? Object.fromEntries(new URLSearchParams(body))
            : {},
        bearer:
          typeof authorization === "string" &&
          authorization.startsWith("Bearer ")
            ? authorization.slice("Bearer ".length)
            : undefined,
        ...(bodyCapture ?? { basic }),
      };
      request.credential = credentialKind(
        request.bearer ?? request.basic?.password,
      );
      seen.push(request);
      const answer = {
        raw: res,
        status(code: number, payload?: unknown) {
          if (res.destroyed) return;
          if (payload === undefined) {
            res.writeHead(code);
            res.end();
            return;
          }
          res.writeHead(code, { "content-type": "application/json" });
          res.end(
            typeof payload === "string" ? payload : JSON.stringify(payload),
          );
        },
      };
      const respond = (): void => {
        const responder = script[route] ?? defaults[route];
        if (fake.delayMs > 0)
          setTimeout(() => responder(request, answer), fake.delayMs);
        else responder(request, answer);
      };
      if (owned) return;
      const held = holds.get(route);
      if (held) {
        holds.delete(route);
        held.arrived();
        void held.released.then(respond);
      } else respond();
    });
  };
  const tlsOptions = { key: leaf.keyPem, cert: leaf.certPem };
  const listen = async () => {
    if (!process.versions.bun) {
      // Preserve the native Node HTTPS socket and its original tap ordering.
      const server = https.createServer(tlsOptions, handle);
      server.on("secureConnection", (socket: TLSSocket) => {
        const tap = new RawTap();
        taps.set(socket, tap);
        socket.on("data", (chunk: Buffer) => tap.push(chunk));
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return {
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      };
    }
    // Observe the real TLS bytes without adding a reader, before the
    // test's optional pipeline gate queues any of them.
    const parser = http.createServer(handle);
    const pipeline = options.handedPipeline?.(parser);
    return listenHandedHttps(
      parser,
      { ...tlsOptions, allowHalfOpen: true },
      {
        secureConnection(socket) {
          const tap = new RawTap();
          taps.set(socket, tap);
          pipeline?.watch(socket);
          const emit = socket.emit as (
            event: string | symbol,
            ...args: unknown[]
          ) => boolean;
          socket.emit = function (event: string | symbol, ...args: unknown[]) {
            if (event === "data" && Buffer.isBuffer(args[0])) tap.push(args[0]);
            return emit.call(this, event, ...args);
          };
        },
      },
    );
  };
  const server = await listen();
  fake.endpoint.connect.port = server.port;
  return fake;
}
