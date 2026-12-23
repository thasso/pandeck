/**
 * `gateway-vault/1.12` (plan Task-1394, ADR-0005): what the edge and a vault
 * running as its own process send each other over the worker protocol's
 * framing, on mutual TLS where each side trusts exactly the other's
 * self-signed certificate. The edge dials (`remoteVault.ts`); the vault
 * serves one edge connection at a time, a newer one replacing the older
 * (`vaultServer.ts`). Every JSON body is in `payload.json`.
 *
 * Edge to vault:
 *
 * - `vault.hello {}` answers `{needsLogin, locked, accountsDir, loginKinds}`;
 *   `locked` is a sealing vault not unlocked yet (Task-1395).
 * - `inputs.profiles {profiles}`: the edge's whole registry, on connect and
 *   on every change; `inputs.liveLeases {profileIds}` likewise. Both `{}`.
 * - `credential.for {binding}` answers `{credential}`, a `VaultCredential`:
 *   an access token and headers, a refusal, or locked. Never a refresh token.
 * - `credential.upstream401 {binding, sentToken}` answers `{}`.
 * - `accounts.discard {accountId}` answers `{}`.
 * - `integrations.put {userId, integration, credential}` and
 *   `integrations.clear {userId, integration}` answer `{}`, or fail with
 *   `VAULT_LOCKED`; `integrations.get {userId, integration}` answers
 *   `{record}`, an `IntegrationRecord`. `integration` is `atlassian`, (1.2)
 *   `slack`, (1.3) `github`, (1.4, Task-1566) `github-pat`, (1.5,
 *   Task-1573) `google`, (1.6, Task-1607) `forgejo`, (1.7, Task-1610)
 *   `openai-compatible`, (1.9, Task-1609) `context7` or `brave`, (1.10,
 *   Task-1620) `slack-token`, (1.11, Task-1608) `tempo`, or (1.12,
 *   Task-1695) `coder`; 1.8 was reserved
 *   and is unused. A put
 *   credential is opaque JSON, at most
 *   `MAX_INTEGRATION_CREDENTIAL` characters (Task-1397), `MAX_COMPAT_CREDENTIAL`
 *   for `openai-compatible`; a put for `slack`,
 *   `github` or `google` is refused as invalid, since only a connect writes those
 *   records. For an OAuth record the vault answers the access view instead,
 *   or `rejected` once the provider refused its refresh (Task-1411,
 *   Task-1452, Task-1444, Task-1573); from 1.4 GitHub's view also carries
 *   `githubUserId`, and `rejected` still carries no identity.
 * - (1.4) A `github-pat` record is the user's GitHub personal access token,
 *   put by the edge and answered verbatim like an Atlassian API token. Only a
 *   sealing vault takes one: a put to a vault without recipients fails with
 *   `VAULT_UNSEALED` and writes nothing (no unsealed fallback). It has no
 *   connect, refresh or `github.token`. An edge never sends `github-pat` to
 *   a vault that answered an older version (`vaultSpeaks`).
 * - (1.6) A `forgejo` record is the user's Forgejo access token for the
 *   edge's configured instance, kept exactly like `github-pat`: put by the
 *   edge, answered verbatim, only by a sealing vault, never connected. An
 *   edge never sends `forgejo` to a vault before 1.6.
 * - (1.7) An `openai-compatible` record holds one user's OpenAI-compatible
 *   keys (`compatAccounts.ts`), put by the edge and answered verbatim. A
 *   vault with recipients seals it like any record; one without keeps it as
 *   a 0600 file, like a token file. It has no connect or refresh, and a put
 *   of a text claiming an OAuth kind is refused. An edge never sends it to a
 *   vault that answered an older version.
 * - (1.9, Task-1609; 1.8 was reserved for Task-1620 and is unused) A
 *   `context7` or `brave` record is the user's Context7 or Brave Search API
 *   key, kept exactly like `forgejo`: put by the edge, answered verbatim, only
 *   by a sealing vault, never connected. An edge never sends either to a vault
 *   before 1.9.
 * - (1.10, Task-1620) A `slack-token` record is the user's pasted Slack user
 *   token (`slackToken.ts`), checked by the edge with `auth.test` and kept
 *   exactly like `github-pat`: put by the edge, answered verbatim, only by a
 *   sealing vault, never refreshed or connected. The vault makes no Slack call
 *   for it; the `slack` OAuth record is another record. An edge never sends
 *   `slack-token` to a vault before 1.10.
 * - (1.11, Task-1608) A `tempo` record is the user's Tempo API token, kept
 *   exactly like `context7`: put by the edge, answered verbatim, only by a
 *   sealing vault, never connected. An edge never sends `tempo` to a vault
 *   before 1.11.
 * - (1.12, Task-1695) `coder` is a user's Coder token bound to the workspace
 *   deployment origin and Coder user id. The edge verifies and puts the record;
 *   only a sealing vault keeps it, verbatim, without connecting or refreshing.
 *   An edge never sends `coder` before the vault names 1.12.
 * - `integrations.connect {userId, integration, code, redirectUri, site?,
 *   team?, subject?}` (1.1; `slack` and `team` 1.2, `github` 1.3, `google`
 *   and `subject` 1.5) answers `{connect}`, an `IntegrationConnect` of that
 *   integration: the vault exchanges the code with its own OAuth client,
 *   picks the Atlassian site (`site`, only with `atlassian`), checks the
 *   Slack workspace (`team`, only with `slack`) or the Google account
 *   (`subject`, userinfo's `sub`, only with `google`) and stores the sealed
 *   record. A Google connect answers `{ok: true, email, scope}`, or
 *   `{ok: false, account: "mismatch"}` for another account. Never a refresh token or the client
 *   secret. Fails with `VAULT_LOCKED` when locked.
 * - `github.token {userId, owner, repo}` (1.3) answers `{token}`, a
 *   `GithubToken`: a READ installation token for that one repository,
 *   `{contents: read, metadata: read}` and its id proven on GitHub's answer,
 *   after the user's own token proved access on this call. Any other member
 *   (an `access`, say) is invalid, before any GitHub call. An older vault
 *   answers `unknown_method`, which the edge reads as unavailable.
 * - `logins.start {loginId, kind, accountId, tokenFile}` answers `{}`;
 *   `logins.input {loginId, text}` and `logins.cancel {loginId}` answer
 *   `{}`. A cancel also withdraws the run: its credential is never moved in.
 *   The vault runs one login per account, at most `MAX_VAULT_LOGINS`, each
 *   for at most 10 minutes.
 *
 * Vault to edge: `credential.report {profileId, needsLogin}`, `logins.event
 * {loginId, type, text}` (`output`, `url` or `code`) and `logins.done
 * {loginId, ok, error?}` (`error` a `LoginFailure` code) answer `{}`;
 * `logins.commit {loginId}` answers `{commit}`, asked in the account's writer
 * lane right before the credential is moved in, and only `true` moves it.
 *
 * The vault takes a binding or a token file only under `<stateDir>/accounts/`
 * (`accountTokenFile`), so an edge cannot point it at any other file. Both
 * ends hold the other to `VAULT_LIMITS`, log only a connection's end cause,
 * and reflect no peer text.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { PeerCertificate } from "node:tls";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import type {
  ConnectionLimits,
  ConnectionProtocol,
} from "../workerProtocol/connection.ts";
import type { LeaseProvider } from "./leases.ts";

export const GATEWAY_VAULT_VERSION = "gateway-vault/1.12";
export const CODER_RECORD_MINOR = 12;

const VAULT_VERSION_RE = /^gateway-vault\/(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/**
 * Whether a peer that named `version` speaks at least `1.<minor>`: an edge
 * asks an older vault nothing it cannot answer. Undefined is no.
 */
export function vaultSpeaks(
  version: string | undefined,
  minor: number,
): boolean {
  const match = VAULT_VERSION_RE.exec(version ?? "");
  return match?.[1] === "1" && Number(match[2]) >= minor;
}

export const GATEWAY_VAULT_PROTOCOL: ConnectionProtocol = {
  version: GATEWAY_VAULT_VERSION,
  compatible: (version) => VAULT_VERSION_RE.exec(version)?.[1] === "1",
};

export const VAULT_METHODS = {
  hello: "vault.hello",
  profiles: "inputs.profiles",
  liveLeases: "inputs.liveLeases",
  credentialFor: "credential.for",
  upstream401: "credential.upstream401",
  discard: "accounts.discard",
  integrationPut: "integrations.put",
  integrationGet: "integrations.get",
  integrationClear: "integrations.clear",
  integrationConnect: "integrations.connect",
  /** 1.3: a read installation token for one repository (Task-1444). */
  githubToken: "github.token",
  loginStart: "logins.start",
  loginInput: "logins.input",
  loginCancel: "logins.cancel",
  /** Vault → edge. */
  report: "credential.report",
  loginEvent: "logins.event",
  loginDone: "logins.done",
  loginCommit: "logins.commit",
} as const;

/**
 * What either end may make the other buffer or run: the protocol's messages
 * are small (bindings, credentials, login lines, a registry snapshot).
 */
export const VAULT_LIMITS: ConnectionLimits = {
  maxMessageBytes: 1024 * 1024,
  maxBufferedBytes: 2 * 1024 * 1024,
  maxPartialMessages: 8,
  maxServing: 256,
};

/** Logins the vault runs at once, across accounts. */
export const MAX_VAULT_LOGINS = 4;

/**
 * A vault login's time bounds (Task-1402 B2). Past `VAULT_LOGIN_TIMEOUT_MS`
 * the vault withdraws a run that was not granted its commit, abandons any
 * queued ingest, and stops its child: SIGTERM, the group's SIGKILL after
 * `LOGIN_KILL_GRACE_MS`, at most `LOGIN_CLOSE_WAIT_MS` for the pipes after the
 * leader exited and `LOGIN_GROUP_WAIT_MS` for the group to empty. A granted
 * commit is bounded by `LOGIN_COMMIT_TIMEOUT_MS` and a synchronous install and
 * seal. So every run reports done within `VAULT_LOGIN_SETTLE_BOUND_MS` of its
 * start, which the vault enforces itself; the edge's hold after a lost link
 * (`logins.ts`) is derived from it.
 */
export const VAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
export const LOGIN_KILL_GRACE_MS = 10_000;
export const LOGIN_CLOSE_WAIT_MS = 5_000;
export const LOGIN_GROUP_WAIT_MS = 5_000;
export const LOGIN_COMMIT_TIMEOUT_MS = 10_000;
/** After the deadline: the child's stop, a commit in flight, and 5 s spare. */
export const VAULT_LOGIN_SETTLE_GRACE_MS =
  LOGIN_KILL_GRACE_MS +
  LOGIN_CLOSE_WAIT_MS +
  LOGIN_GROUP_WAIT_MS +
  LOGIN_COMMIT_TIMEOUT_MS +
  5_000;
export const VAULT_LOGIN_SETTLE_BOUND_MS =
  VAULT_LOGIN_TIMEOUT_MS + VAULT_LOGIN_SETTLE_GRACE_MS;

/** Why a login failed, as `logins.done` says it; never driver text. */
export type LoginFailure = "cancelled" | "failed";

/** The vault takes no binding or token file outside its accounts. */
export const OUTSIDE_ACCOUNTS = "outside_accounts";
/** The vault runs no such login, or no more now. */
export const LOGIN_UNAVAILABLE = "login_unavailable";
/** A request did not decode. */
export const VAULT_INVALID_PARAMS = "invalid_params";
/** A sealing vault no human has unlocked since it started. */
export const VAULT_LOCKED = "vault_locked";
/**
 * A token-only put (`github-pat` 1.4, `forgejo` 1.6, `context7` and `brave`
 * 1.9, `slack-token` 1.10, `tempo` 1.11, `coder` 1.12) to a vault that keeps no sealed
 * store.
 */
export const VAULT_UNSEALED = "vault_unsealed";

/** The file a user's integration credential lives in, in its directory. */
export const INTEGRATION_FILE = "integration.json";
export const MAX_INTEGRATION_CREDENTIAL = 16_384;
/**
 * An `openai-compatible` record's bound (1.7): sixteen keys of 8192
 * characters with their origins, well under `VAULT_LIMITS`' message bound.
 */
export const MAX_COMPAT_CREDENTIAL = 192 * 1024;
/** The minor that adds the `openai-compatible` record (Task-1610). */
export const COMPAT_RECORD_MINOR = 7;
const INTEGRATIONS: ReadonlySet<unknown> = new Set([
  "atlassian",
  "slack",
  "github",
  "github-pat",
  "google",
  "forgejo",
  "openai-compatible",
  "context7",
  "brave",
  "slack-token",
  "tempo",
  "coder",
]);

/** Whether the vault keeps credentials of this integration. */
export function isIntegration(
  value: unknown,
): value is
  | "atlassian"
  | "slack"
  | "github"
  | "github-pat"
  | "google"
  | "forgejo"
  | "openai-compatible"
  | "context7"
  | "brave"
  | "slack-token"
  | "tempo"
  | "coder" {
  return INTEGRATIONS.has(value);
}

/** An Atlassian Cloud site's host, lowercase (`<name>.atlassian.net`). */
const ATLASSIAN_SITE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const CLOUD_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isAtlassianSite(value: unknown): value is string {
  return typeof value === "string" && ATLASSIAN_SITE_RE.test(value);
}

/** An Atlassian cloud id: a lowercase UUID. */
export function isCloudId(value: unknown): value is string {
  return typeof value === "string" && CLOUD_ID_RE.test(value);
}

const SLACK_TEAM_ID_RE = /^T[A-Z0-9]{2,30}$/;

/** A Slack workspace (team) id. */
export function isSlackTeamId(value: unknown): value is string {
  return typeof value === "string" && SLACK_TEAM_ID_RE.test(value);
}

const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{2,30}$/;
/** `<workspace>.slack.com`, or an Enterprise Grid org's `.enterprise.` host. */
const SLACK_WORKSPACE_HOST_RE =
  /^[a-z0-9][a-z0-9-]{0,62}(\.enterprise)?\.slack\.com$/;

/**
 * A Slack user id. The vault's OAuth connect and the edge's pasted-token
 * check (Task-1620) share it.
 */
export function isSlackUserId(value: unknown): value is string {
  return typeof value === "string" && SLACK_USER_ID_RE.test(value);
}

/** A workspace's host as `auth.test` names it, lowercase. */
export function isSlackWorkspaceHost(value: unknown): value is string {
  return typeof value === "string" && SLACK_WORKSPACE_HOST_RE.test(value);
}

const MAX_SLACK_TEAM_NAME_CHARS = 256;
/** A Slack workspace's display name as a record and connect answer carry it. */
export function isSlackTeamName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SLACK_TEAM_NAME_CHARS
  );
}

const GOOGLE_SUBJECT_RE = /^[\x21-\x7e]{1,255}$/;
const MAX_GOOGLE_EMAIL_CHARS = 320;
const GOOGLE_EMAIL_RE = /^[^\s@]+@[^\s@]+$/u;
const CONTROL_RE = /\p{Cc}/u;
const MAX_GOOGLE_SCOPE_CHARS = 2_048;

/** A Google account's OIDC subject (`sub`): printable, at most 255. */
export function isGoogleSubject(value: unknown): value is string {
  return typeof value === "string" && GOOGLE_SUBJECT_RE.test(value);
}

/** A Google account's address as userinfo, a record and a connect carry it. */
export function isGoogleEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_GOOGLE_EMAIL_CHARS &&
    GOOGLE_EMAIL_RE.test(value) &&
    !CONTROL_RE.test(value)
  );
}

/** A Google grant's space-separated scopes, bounded; may be empty. */
export function isGoogleScope(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_GOOGLE_SCOPE_CHARS;
}

const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** A GitHub user or organization name: a login, or a repository's owner. */
export function isGithubLogin(value: unknown): value is string {
  return typeof value === "string" && GITHUB_LOGIN_RE.test(value);
}

/** A GitHub repository's name, never `.` or `..`. */
function isGithubRepoName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    GITHUB_REPO_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

const GITHUB_TOKEN_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "owner",
  "repo",
]);

/**
 * Whether `value` is a `github.token` request: `owner` and `repo` GitHub
 * names and no other member, so an `access` or any extra is refused.
 */
export function isGithubTokenRequest(
  value: unknown,
): value is { owner: string; repo: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const fields = value as Record<string, unknown>;
  return (
    Object.keys(fields).every((key) => GITHUB_TOKEN_REQUEST_KEYS.has(key)) &&
    isGithubLogin(fields.owner) &&
    isGithubRepoName(fields.repo)
  );
}

/**
 * The directory of a user's integration credential under `accounts/`: a hash,
 * so user ids stay off the disk, with a prefix no login account id has.
 */
export function integrationDirId(userId: string, integration: string): string {
  return `int-${createHash("sha256").update(`${userId}\0${integration}`).digest("hex").slice(0, 40)}`;
}

/** The file a login leaves its credential in, in its account's directory. */
export const LOGIN_CREDENTIAL_FILE: Record<LeaseProvider, string> = {
  claude: ".credentials.json",
  "openai-codex": "auth.json",
};

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `value` is an id the gateway gives users and accounts. */
export function isVaultId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_ID_RE.test(value);
}

/**
 * The token file of `accountId` for `kind` under `accountsDir`, or undefined
 * when the id is not one the vault keeps files for.
 */
export function accountTokenFile(
  accountsDir: string,
  kind: LeaseProvider,
  accountId: string,
): string | undefined {
  return ACCOUNT_ID_RE.test(accountId)
    ? join(accountsDir, accountId, LOGIN_CREDENTIAL_FILE[kind])
    : undefined;
}

export function vaultMessage(json: unknown): Payload {
  return { json };
}

/** The payload's JSON object, or an empty one. */
export function vaultBody(payload: Payload): Record<string, unknown> {
  const { json } = payload;
  return typeof json === "object" && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {};
}

// --- pairing files --------------------------------------------------------

/** One side's key and certificate, and the peer certificate it pins. */
export interface VaultLinkTls {
  keyPem: string;
  certPem: string;
  peerCertPem: string;
}

/** The vault's side: `<stateDir>/vault-tls.json`, made by `vault-init`. */
export interface VaultTlsFile {
  v: 1;
  keyPem: string;
  certPem: string;
  hosts: string[];
  /** The edge's certificate, once paired. */
  edgeCertPem?: string;
}

/** The edge's side: `<stateDir>/vault-link.json`, made by `vault-pair`. */
export interface EdgeVaultLinkFile {
  v: 1;
  keyPem: string;
  certPem: string;
  vaultCertPem: string;
}

export function vaultTlsFile(stateDir: string) {
  return createPrivateJsonFile(join(stateDir, "vault-tls.json"), "vault TLS", {
    privateDirectory: "enforce",
  });
}

export function edgeVaultLinkFile(stateDir: string) {
  return createPrivateJsonFile(
    join(stateDir, "vault-link.json"),
    "edge vault link",
    { privateDirectory: "enforce" },
  );
}

/** The vault's link TLS, or a reason it is not paired yet. */
export function readVaultTls(stateDir: string): VaultLinkTls | string {
  const file = vaultTlsFile(stateDir).read<VaultTlsFile, VaultTlsFile | null>(
    (value) => value ?? null,
  );
  if (!file) return "no vault-tls.json: run gateway-admin vault-init";
  if (!file.edgeCertPem)
    return "no edge certificate: run gateway-admin vault-init --edge-cert <file>";
  return {
    keyPem: file.keyPem,
    certPem: file.certPem,
    peerCertPem: file.edgeCertPem,
  };
}

/** The edge's link TLS, or a reason it is not paired yet. */
export function readEdgeVaultLink(stateDir: string): VaultLinkTls | string {
  const file = edgeVaultLinkFile(stateDir).read<
    EdgeVaultLinkFile,
    EdgeVaultLinkFile | null
  >((value) => value ?? null);
  if (!file) return "no vault-link.json: run gateway-admin vault-pair";
  return {
    keyPem: file.keyPem,
    certPem: file.certPem,
    peerCertPem: file.vaultCertPem,
  };
}

/**
 * Whether the link's peer presented exactly the pinned certificate, inside its
 * validity: the link's only trust check, run once the handshake has proved the
 * peer's key and before any frame. Both ends set `rejectUnauthorized: false`
 * because Bun's TLS takes no self-signed leaf as its own anchor, so a chain
 * check would refuse every peer there. No certificate, another one, or one
 * outside its dates is refused.
 */
export function isPinnedPeer(
  socket: { getPeerCertificate(): PeerCertificate },
  pinned: string,
  now = Date.now(),
): boolean {
  const cert = socket.getPeerCertificate();
  if (!cert || cert.fingerprint256 !== pinned) return false;
  const from = Date.parse(cert.valid_from);
  const to = Date.parse(cert.valid_to);
  return from <= now && now <= to;
}
