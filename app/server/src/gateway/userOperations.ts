/**
 * The edge's user-scoped operations (Task-1402 B2, M12): one implementation
 * behind both renderers. Gateway client 1.0's account and login methods
 * (`clientListener.ts`) and the gateway page's routes (`gatewayWeb/`, through
 * `gatewayEdge.ts`) both call it, with the user and the actor taken from the
 * caller's certificate or session, never from a request.
 *
 * This is the only place that turns a user id into registry, profile and
 * vault calls for accounts, logins and integration credentials; further user
 * operations are added here, not as a second path. Account ownership and
 * login refusals use `LoginRefusal`; integration and enrollment refusals
 * use `UserOperationRefusal`. Codes carry no request or upstream text.
 */
import {
  UNKNOWN_ACCOUNT,
  type AccountUpdate,
  type ClientCompatAccount,
  type ClientLoginAccount,
  type CompatSave,
  type IntegrationFailure,
} from "./clientMethods.ts";
import { INVALID_PARAMS } from "./controlMethods.ts";
import {
  ATLASSIAN_CONNECT_WAIT_MS,
  ATLASSIAN_GET_WAIT_MS,
  waitForAtlassianVault,
} from "./atlassianWait.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import {
  createCompatAccounts,
  type CompatAccountsDeps,
  type CompatFillOutcome,
} from "./compatAccounts.ts";
import {
  createCompatDiscovery,
  type CompatDiscoveryLimits,
} from "./compatDiscovery.ts";
import {
  ENROLLMENT_CODE_TTL_MS,
  EnrollmentLimitError,
  type AccountRouting,
  type ClientRegistry,
  type EnrollmentKind,
  type EnrollmentLimits,
  type GatewayClient,
} from "./clientRegistry.ts";
import type { EdgeTools, IntegrationCheck } from "./edgeTools.ts";
import {
  createLoginManager,
  LoginRefusal,
  type LoginActor,
  type LoginEvent,
  type LoginStart,
  type LoginView,
} from "./logins.ts";
import {
  isLoginProfile,
  type EndpointProfile,
  type GatewayProfile,
  type LoginProfile,
  type ProfileRegistry,
} from "./profiles.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  encodeGithubPatRecord,
  githubConnectionOf,
  githubPatIdentity,
  githubPatKind,
  githubPatOf,
  githubPatUser,
  type GithubPatKind,
} from "./githubPat.ts";
import {
  encodeForgejoTokenRecord,
  forgejoTokenOf,
  forgejoTokenUser,
  isForgejoToken,
} from "./forgejoToken.ts";
import {
  coderUser,
  encodeCoderTokenRecord,
  isCoderToken,
  readCoderToken,
} from "./coderToken.ts";
import {
  apiKeyOf,
  encodeApiKeyRecord,
  isApiKey,
  type KeyedService,
  type KeyedServices,
} from "./apiKeyRecord.ts";
import { probeApiKey } from "./apiKeyProbe.ts";
import {
  encodeSlackTokenRecord,
  isSlackUserToken,
  slackTokenIdentity,
} from "./slackToken.ts";
import { isGithubLogin, isGoogleEmail, isGoogleScope } from "./vaultMethods.ts";
import type {
  GithubToken,
  GithubTokenRequest,
  IntegrationConnect,
  IntegrationWrite,
  OAuthIntegration,
  VaultPort,
} from "./vaultPort.ts";

/**
 * An account of a user, as logins, compatible saves (Task-1610) and tests
 * create it.
 */
export type UserAccountRecord = GatewayProfile & { userId: string };

/** A refused user operation: a fixed code, never request or upstream text. */
export class UserOperationRefusal extends Error {
  constructor(
    readonly code:
      | IntegrationFailure
      | AtlassianConnectFailure
      | SlackConnectFailure
      | GithubConnectFailure
      | GithubCheckFailure
      | GithubPatFailure
      | ForgejoTokenFailure
      | "coder_not_configured"
      | "coder_forbidden"
      | SlackTokenFailure
      | GoogleConnectFailure
      | "unknown_client"
      | "limit_reached"
      | "unknown_request",
  ) {
    super(code);
  }
}

/**
 * The bounds on codes the page issues (the admin CLI's are unbounded): four
 * unused codes, and sixteen active clients counting those codes. An approved
 * enrollment request not yet collected counts as an unused code, both where
 * a code is issued and where a request is approved (Task-1410).
 */
export const PAGE_ENROLLMENT_LIMITS: EnrollmentLimits = {
  maxPendingCodes: 4,
  maxClients: 16,
};

/** One of the user's active clients; whether it has an MCP token, not it. */
interface UserClient {
  id: string;
  label: string;
  createdAt: number;
  mcpToken: boolean;
}

/** What the page shows of a machine's pending enrollment request. */
interface PendingEnrollment {
  name: string;
  kind: EnrollmentKind;
  from: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * A connect's refusals that only the page's callback sees (`gateway-client`
 * has no connect method), beside the shared vault and busy codes.
 */
type AtlassianConnectFailure =
  | "integration_site_missing"
  | "integration_site_ambiguous"
  | "integration_not_configured";

/**
 * A Slack connect's refusals that only the page's callback sees (Task-1453):
 * the vault's `team: "mismatch"`, or a vault without Slack's OAuth client.
 */
type SlackConnectFailure =
  "integration_team_mismatch" | "integration_not_configured";

/**
 * A GitHub connect's refusal that only the page's callback sees (Task-1445):
 * a vault without the GitHub App's client.
 */
type GithubConnectFailure = "integration_not_configured";

/**
 * A Google connect's refusals that only the page's callback sees (Task-1573):
 * the vault's `account: "mismatch"` (another Google account than the user
 * signs in with), or a vault without Google's OAuth client.
 */
type GoogleConnectFailure =
  "integration_account_mismatch" | "integration_not_configured";

/**
 * The page's repository check's own refusal (Task-1445): GitHub does not
 * grant this user, or the App, read access to that repository.
 */
type GithubCheckFailure = "integration_denied";

/**
 * A personal access token's refusals that only the page sees (Task-1566):
 * it belongs to another GitHub account than the connection; the connection
 * exists but cannot prove its account (needs reconnecting); the vault keeps
 * no sealed store; the edge's switch is off.
 */
type GithubPatFailure =
  | "github_pat_other_user"
  | "github_identity_unproven"
  | "vault_unsealed"
  | "integration_not_configured";

/**
 * Why a Forgejo token operation is refused beyond the shared integration
 * codes (Task-1607): the page config names no Forgejo instance, or the vault
 * keeps no sealed store.
 */
type ForgejoTokenFailure = "integration_not_configured" | "vault_unsealed";

/**
 * Why a pasted Slack user token is refused beyond the shared integration
 * codes (Task-1620): the page config's switch is off, the token belongs to
 * another workspace than the configured one, or the vault keeps no sealed
 * store.
 */
type SlackTokenFailure =
  "integration_not_configured" | "integration_team_mismatch" | "vault_unsealed";

/** How an Atlassian credential was made, or how a new one is made. */
type AtlassianKind = "token" | "oauth";

/**
 * On every status, set and connect answer: how this gateway makes a new
 * Atlassian connection, `oauth` with the `atlassianSignIn` start option.
 */
interface AtlassianConnectWith {
  connectWith: AtlassianKind;
}

/** What Atlassian said about a credential that works. */
interface AtlassianIdentity {
  displayName?: string;
  accountId?: string;
}

/** A credential stored and checked: site and email, never the token. */
type AtlassianSet = {
  connected: true;
  kind: "token";
  site: string;
  email: string;
} & AtlassianIdentity &
  AtlassianConnectWith;

/** An OAuth record the vault just stored from a connect (Task-1411). */
type AtlassianConnected = {
  connected: true;
  kind: "oauth";
  site: string;
} & AtlassianConnectWith;

/** Why a stored credential is not usable now. */
type AtlassianProblem =
  | "vault_locked"
  | "vault_unavailable"
  | "invalid"
  | Extract<IntegrationCheck, { ok: false }>["problem"];

/**
 * `kind` whenever a record was read, and `oauth` on a refused refresh (only
 * OAuth records refresh); `connectWith` always.
 */
export type AtlassianStatus =
  | AtlassianSet
  | AtlassianConnected
  /** A stored record as read: an OAuth one has its site, no email. */
  | ({
      connected: true;
      kind: AtlassianKind;
      site: string;
      email?: string;
    } & AtlassianIdentity &
      AtlassianConnectWith)
  | ({
      connected: false;
      kind?: AtlassianKind;
      site?: string;
      email?: string;
      problem?: AtlassianProblem;
    } & AtlassianConnectWith);

/** Why a stored Slack record is not usable now. */
type SlackProblem =
  "vault_locked" | "vault_unavailable" | "invalid" | "rejected";

/**
 * The user's Slack record (Task-1453): connected with the workspace's name
 * as the vault holds it, or not, with why a stored one cannot be used.
 */
export type SlackStatus =
  | { connected: true; teamName?: string }
  | { connected: false; problem?: SlackProblem };

/** Why a stored GitHub record is not usable now. */
type GithubProblem =
  "vault_locked" | "vault_unavailable" | "invalid" | "rejected";

/**
 * The user's GitHub record (Task-1445): connected with the GitHub login the
 * vault holds, or not, with why a stored one cannot be used.
 */
export type GithubStatus =
  | {
      connected: true;
      login: string;
      /**
       * The stored personal access token belongs to another GitHub account
       * (Task-1566); only with `githubPersonalTokens`.
       */
      patProblem?: "other_user";
    }
  | { connected: false; problem?: GithubProblem };

/** Why a stored personal access token is not used now (Task-1566). */
type GithubPatProblem = "rejected" | "other_user" | "identity_unproven";

/**
 * The user's GitHub personal access token: whether one is stored, its
 * owner's login, kind and when it was added, and why it is not used now.
 * Never the token.
 */
export type GithubPatStatus =
  | { configured: false }
  | {
      configured: true;
      login: string;
      tokenKind: GithubPatKind;
      addedAt: number;
      problem?: GithubPatProblem;
    };

/** Only the bound username and whether the user needs to reconnect. */
type CoderStatus =
  | { configured: false }
  | { configured: true; username: string; problem?: "rejected" }
  | { configured: true; problem: "reconnect" };

/**
 * The user's Forgejo access token for the gateway's instance (Task-1607):
 * the instance, whether a token is stored, its owner's login and when it
 * was added, and why it is not used now: `reconnect` when the record does
 * not fit the instance (or does not decode), `rejected` when a check found
 * Forgejo refusing it. Never the token.
 */
export type ForgejoStatus = { baseUrl: string } & (
  | { configured: false }
  | {
      configured: true;
      login?: string;
      addedAt?: number;
      problem?: "rejected" | "reconnect";
    }
);

/**
 * The user's Context7, Brave Search (Task-1609) or Tempo (Task-1608) API
 * key: whether one is
 * stored and when it was added, and why it is not used now: `reconnect` when
 * the record does not decode, `rejected` when a check found the service
 * refusing it. Never the key.
 */
export type ApiKeyStatus =
  | { configured: false }
  | { configured: true; addedAt?: number; problem?: "rejected" | "reconnect" };

/** Why a stored Google record is not usable now. */
type GoogleProblem =
  "vault_locked" | "vault_unavailable" | "invalid" | "rejected";

/**
 * The user's Google record (Task-1573): connected with the Google account's
 * email and the granted scope string as the vault holds them, or not, with
 * why a stored one cannot be used.
 */
export type GoogleStatus =
  | { connected: true; email: string; scope: string }
  | { connected: false; problem?: GoogleProblem };

/**
 * The only issuer whose registry subject is a Google account's `sub`: a
 * user signed in there binds the Google record to that account.
 */
export const GOOGLE_ISSUER = "https://accounts.google.com";

interface UserOperationsDeps {
  vault: Pick<
    VaultPort,
    | "login"
    | "newTokenFile"
    | "discardCredential"
    | "integrationPut"
    | "integrationGet"
    | "integrationClear"
    | "integrationConnect"
  >;
  /**
   * The gateway page offers "Sign in with Atlassian" (the edge's UI config
   * names `atlassian.clientId`, Task-1411 D2): a new API token is refused
   * `integration_sign_in_required`; stored ones keep being read and used.
   */
  atlassianSignIn: boolean;
  /** The edge's integration tools, if it runs any. */
  integrations(): EdgeTools["integrations"] | undefined;
  /** A fresh deadline for one Atlassian check, created as the check starts. */
  checkSignal(): AbortSignal;
  /**
   * The edge's `githubPersonalTokens` switch (Task-1566), read once at edge
   * start: off, every personal access token operation is refused and no
   * `github-pat` record is read.
   */
  githubPersonalTokens: boolean;
  /** Test seam: where `GET /user` connects for api.github.com. */
  githubEndpoint?: TokenEndpoint | undefined;
  /**
   * The page config's `slack.userTokens` switch (Task-1620), read once at
   * edge start: on, the user's Slack credential is the pasted token's
   * `slack-token` record (status, set, clear) and no `slack` OAuth record is
   * read or written; off, every pasted-token set is refused
   * `integration_not_configured` and no `slack-token` record is read.
   */
  slackUserTokens: boolean;
  /** Test seam: where `auth.test` connects for slack.com. */
  slackEndpoint?: TokenEndpoint | undefined;
  /**
   * The page config's Forgejo instance (Task-1607), normalized, read once
   * at edge start: absent, every Forgejo token operation is refused
   * `integration_not_configured` and no `forgejo` record is read.
   */
  forgejoBaseUrl?: string | undefined;
  /** Test seam: where `GET /api/v1/user` connects for the instance. */
  forgejoEndpoint?: TokenEndpoint | undefined;
  /** Pinned Coder workspace origin, not the Google enrollment preset. */
  coderDeploymentUrl?: string | undefined;
  coderEndpoint?: TokenEndpoint | undefined;
  /**
   * The edge's `context7`, `braveSearch` (Task-1609) and `tempo`
   * (Task-1608) switches, read once at edge start; absent, each is off. Off, that service's key operations
   * are refused `integration_not_configured` and its record is not read.
   */
  keyedServices?: KeyedServices | undefined;
  /** Test seam: where each key's validating request connects. */
  apiKeyEndpoints?: Partial<Record<KeyedService, TokenEndpoint>> | undefined;
  /** Test seam: the clock that stamps `addedAt`. */
  now?: () => number;
  registry: Pick<
    ClientRegistry,
    | "clients"
    | "createCode"
    | "revoke"
    | "setMcpToken"
    | "clearMcpToken"
    | "enrollmentRequest"
    | "decide"
    | "user"
  >;
  /**
   * A client was revoked: its connections end and its logins and leases go
   * now, not at the next poll.
   */
  clientRevoked(clientId: string): void;
  profiles: Pick<ProfileRegistry, "get">;
  /** The registry's account ownership; either may throw when unavailable. */
  ownerOf(profileId: string): string | undefined;
  accountsOf(userId: string): string[];
  /** The profiles renewal found needing a login. */
  needsLogin(): string[];
  /**
   * Adds or replaces a user's account and tells its clients. Its routing
   * values stay while its owner does; `routing` changes the given ones.
   */
  putAccount(
    account: UserAccountRecord,
    routing?: Partial<AccountRouting>,
  ): void;
  /** Removes an account, revokes its leases and tells its clients. */
  removeAccount(profileId: string): void;
  /** The forwarding pairs, for edge-owned compatible accounts (Task-1610). */
  compat: CompatAccountsDeps["compat"];
  /** Test seam: the CA a page discovery's https endpoint is checked against. */
  compatCa?: string | string[] | undefined;
  /** Test seam: a page discovery's shorter bounds; no entry passes it. */
  compatDiscoveryLimits?: CompatDiscoveryLimits | undefined;
  /** A change to whether an account has a current login. */
  loginChanged?(): void;
  /** A login event for a client actor's connections. */
  send(
    actor: LoginActor,
    loginId: string,
    accountId: string,
    event: LoginEvent,
  ): void;
  log(line: string): void;
  /** Test seam: a shorter successor wait (`logins.ts`). */
  successorWaitMs?: number;
}

export interface UserOperations {
  /** The user's Claude and Codex accounts. */
  accounts(userId: string): ClientLoginAccount[];
  /** The user's edge-owned OpenAI-compatible accounts (Task-1610). */
  compatAccounts(userId: string): ClientCompatAccount[];
  /** The user's own edge-owned compatible account, else undefined. */
  ownedCompat(userId: string, accountId: string): EndpointProfile | undefined;
  /** Creates or edits a compatible account (`compatAccounts.ts`). */
  saveCompat(userId: string, input: CompatSave): Promise<string>;
  /** Fills a compatible account's forwarding pair, fenced. */
  fillCompat(profileId: string): Promise<CompatFillOutcome>;
  /**
   * The gateway page's model discovery for the user's compatible account
   * (`compatDiscovery.ts`): answers the saved model count, or throws its
   * fixed refusal, or its cancellation after `signal` aborted.
   */
  discoverCompat(
    userId: string,
    accountId: string,
    signal: AbortSignal,
  ): Promise<number>;
  /** Sets the supplied metadata on an account the user owns. */
  updateAccount(userId: string, accountId: string, update: AccountUpdate): void;
  /**
   * Removes the user's account: its login, profile, ownership and leases,
   * and a token file the vault made for it; for a compatible account its
   * pair at once and its key in the user's compatible lane.
   */
  removeAccount(userId: string, accountId: string): void;
  startLogin(
    actor: LoginActor,
    start: LoginStart,
  ): { loginId: string; accountId: string };
  inputLogin(actor: LoginActor, loginId: string, text: string): void;
  cancelLogin(actor: LoginActor, loginId: string): void;
  clearLogin(userId: string, accountId: string): void;
  readLogin(actor: LoginActor, loginId: string, cursor: number): LoginView;
  /** The actor ended (revoked, signed out, expired): its logins cancelled. */
  endActor(actor: Pick<LoginActor, "kind" | "id">): void;
  /**
   * The user's Atlassian credential: site and email when stored and
   * readable; with `check`, whether Atlassian accepts it, a failed check
   * being an answer, not a refusal.
   */
  atlassianStatus(
    userId: string,
    options: { check: boolean },
  ): Promise<AtlassianStatus>;
  /**
   * Checks the credential with Atlassian, then stores it for the user. While
   * one set, clear or connect of the user runs, another is refused
   * `integration_busy`. With `atlassianSignIn` every set is refused
   * `integration_sign_in_required` before anything is read or checked.
   */
  setAtlassian(userId: string, input: unknown): Promise<AtlassianSet>;
  clearAtlassian(userId: string): Promise<void>;
  /**
   * Hands an authorization code from the page's Atlassian callback to the
   * vault, which exchanges it, picks the site and stores the user's OAuth
   * record (`VaultPort.integrationConnect`); one at a time with set and
   * clear. Answers the new record's status.
   */
  connectAtlassian(
    userId: string,
    request: { code: string; redirectUri: string; site?: string },
  ): Promise<AtlassianConnected>;
  /**
   * The user's Slack record as the vault reads it (a read may refresh it
   * there); never a token. With `slackUserTokens` the record is the pasted
   * token's `slack-token`, never refreshed.
   */
  slackStatus(userId: string): Promise<SlackStatus>;
  /**
   * Only with `slackUserTokens` (Task-1620): checks the pasted token's shape
   * (no network on a wrong one), asks Slack's `auth.test` whose it is, checks
   * the workspace against `team` (the deployment's) and stores it as the
   * sealed `slack-token` record; one at a time with the user's Slack clear.
   * A replace is a set.
   */
  setSlackToken(
    userId: string,
    request: { token: unknown; team?: string },
  ): Promise<{ connected: true; teamName?: string }>;
  /**
   * Hands an authorization code from the page's Slack callback to the vault,
   * which exchanges it, checks the workspace against `team` and stores the
   * user's record; one at a time with the user's Slack clear.
   */
  connectSlack(
    userId: string,
    request: { code: string; redirectUri: string; team?: string },
  ): Promise<{ connected: true; teamName?: string }>;
  /** Deletes the user's Slack record: `slack-token` with `slackUserTokens`. */
  clearSlack(userId: string): Promise<void>;
  /**
   * The user's GitHub record as the vault reads it (a read may refresh it
   * there): the login only, never a token.
   */
  githubStatus(userId: string): Promise<GithubStatus>;
  /**
   * Hands an authorization code from the page's GitHub callback to the
   * vault, which exchanges it with the App's client and stores the user's
   * record; one at a time with the user's GitHub clear. Answers the login.
   */
  connectGithub(
    userId: string,
    request: { code: string; redirectUri: string },
  ): Promise<{ connected: true; login: string; patProblem?: "other_user" }>;
  /**
   * Deletes the user's GitHub record in the vault. The App stays authorized
   * at GitHub until the user revokes it there.
   */
  clearGithub(userId: string): Promise<void>;
  /**
   * The user's personal access token (Task-1566) with the identity proof
   * rule applied: `other_user` when the connection names another id,
   * `identity_unproven` when it exists but cannot name one. With `check`,
   * one `GET /user` adds `rejected` (401) or `other_user` (the token's owner
   * changed). A locked or unavailable read is a refusal.
   */
  githubPatStatus(
    userId: string,
    options: { check: boolean },
  ): Promise<GithubPatStatus>;
  /**
   * Checks the token's shape (no network on a wrong one), asks GitHub whose
   * it is, then stores it only when its identity is proven: the connection
   * is absent, or answers the same GitHub user id. A replace is a set.
   */
  setGithubPat(
    userId: string,
    token: unknown,
  ): Promise<Extract<GithubPatStatus, { configured: true }>>;
  clearGithubPat(userId: string): Promise<void>;
  /**
   * The user's Forgejo token for the configured instance (Task-1607): the
   * record as stored, `reconnect` when it does not fit the instance. With
   * `check`, one `GET /api/v1/user` with it adds `rejected` (401). A locked
   * or unavailable read is a refusal.
   */
  forgejoStatus(
    userId: string,
    options: { check: boolean },
  ): Promise<ForgejoStatus>;
  /**
   * Checks the token's shape (no network on a wrong one), asks the
   * configured instance whose it is, and stores it as the sealed `forgejo`
   * record. A replace is a set.
   */
  setForgejoToken(
    userId: string,
    token: unknown,
  ): Promise<Extract<ForgejoStatus, { configured: true }>>;
  clearForgejoToken(userId: string): Promise<void>;
  coderStatus(
    userId: string,
    options: { check: boolean; signal?: AbortSignal },
  ): Promise<CoderStatus>;
  setCoderToken(
    userId: string,
    token: unknown,
  ): Promise<{ configured: true; username: string }>;
  clearCoderToken(userId: string): Promise<void>;
  /**
   * The user's Context7, Brave Search (Task-1609) or Tempo (Task-1608) API
   * key, only where the
   * edge's switch for `service` is on: the record as stored, `reconnect` when
   * it does not decode. With `check`, one request to the service's fixed
   * origin adds `rejected` (401/403). A locked or unavailable read is a
   * refusal.
   */
  apiKeyStatus(
    service: KeyedService,
    userId: string,
    options: { check: boolean },
  ): Promise<ApiKeyStatus>;
  /**
   * Checks the key's shape (no network on a wrong one), validates it with
   * one request to the service's fixed origin, and stores it as the sealed
   * record of `service`'s name. A replace is a set.
   */
  setApiKey(
    service: KeyedService,
    userId: string,
    key: unknown,
  ): Promise<Extract<ApiKeyStatus, { configured: true }>>;
  clearApiKey(service: KeyedService, userId: string): Promise<void>;
  /**
   * The user's Google record as the vault reads it (a read may refresh it
   * there): the account's email and granted scope, never a token.
   */
  googleStatus(userId: string): Promise<GoogleStatus>;
  /**
   * Hands an authorization code from the page's Google callback to the
   * vault, which exchanges it, reads the account and stores the user's
   * record; one at a time with the user's Google clear. The account the
   * vault must find is the registry user's own Google subject, read here,
   * and only for a user signed in with Google: no request names it.
   */
  connectGoogle(
    userId: string,
    request: { code: string; redirectUri: string },
  ): Promise<{ connected: true; email: string; scope: string }>;
  /**
   * Deletes the user's Google record in the vault. The grant stays at
   * Google until the user revokes it there (D-R2).
   */
  clearGoogle(userId: string): Promise<void>;
  /** The user's clients that are not revoked. */
  clients(userId: string): UserClient[];
  /**
   * A one-time code for the user's next client, within the page's limits
   * (`limit_reached`); the only time the code exists outside its hash.
   */
  createEnrollmentCode(
    userId: string,
    label: string,
  ): { code: string; validForSeconds: number };
  /**
   * The undecided, unexpired enrollment request with this user code, for the
   * user to decide (`unknown_request` otherwise). Read-only.
   */
  enrollmentRequest(userId: string, userCode: string): PendingEnrollment;
  /**
   * Approves the request for the user, within the page's limits
   * (`limit_reached`), or denies it; the first decision wins
   * (`unknown_request` for a decided, expired or unknown one).
   */
  decideEnrollment(userId: string, userCode: string, approve: boolean): void;
  /** Revokes the user's client (`unknown_client` if not theirs or active). */
  revokeClient(userId: string, clientId: string): void;
  /** Mints the client's MCP token, replacing any earlier one; shown once. */
  mintMcpToken(userId: string, clientId: string): string;
  /** Removes the client's MCP token, if it has one. */
  revokeMcpToken(userId: string, clientId: string): void;
  close(): void;
}

/** The check's own details, only those it gave. */
const identityOf = (checked: AtlassianIdentity): AtlassianIdentity => ({
  ...(checked.displayName !== undefined
    ? { displayName: checked.displayName }
    : {}),
  ...(checked.accountId !== undefined ? { accountId: checked.accountId } : {}),
});

export function createUserOperations(deps: UserOperationsDeps): UserOperations {
  const { profiles } = deps;
  const logins = createLoginManager({
    vault: deps.vault,
    profiles,
    ownerOf: deps.ownerOf,
    putAccount: deps.putAccount,
    removeAccount: deps.removeAccount,
    send: deps.send,
    changed: () => deps.loginChanged?.(),
    log: deps.log,
    ...(deps.successorWaitMs !== undefined
      ? { successorWaitMs: deps.successorWaitMs }
      : {}),
  });

  const compatAccounts = createCompatAccounts({
    vault: deps.vault,
    profiles,
    ownerOf: deps.ownerOf,
    accountsOf: deps.accountsOf,
    putAccount: (userId, profile) => deps.putAccount({ ...profile, userId }),
    compat: deps.compat,
    log: deps.log,
  });
  const compatDiscovery = createCompatDiscovery({
    accounts: compatAccounts,
    compatCa: deps.compatCa,
    limits: deps.compatDiscoveryLimits,
  });

  /** The user's login account by id, or the unknown-account refusal. */
  const ownedAccount = (userId: string, accountId: string): LoginProfile => {
    const profile = profiles.get(accountId);
    if (
      !profile ||
      !isLoginProfile(profile) ||
      deps.ownerOf(accountId) !== userId
    )
      throw new LoginRefusal(
        UNKNOWN_ACCOUNT,
        "The gateway holds no such account for this user.",
      );
    return profile;
  };

  /** The user's active client by id, or the unknown-client refusal. */
  const ownedClient = (userId: string, clientId: string): GatewayClient => {
    const client = deps.registry
      .clients()
      .find((c) => c.id === clientId && c.userId === userId);
    if (!client || client.revokedAt !== undefined)
      throw new UserOperationRefusal("unknown_client");
    return client;
  };

  /** The Atlassian tools, or the fixed refusal. */
  const atlassian = (): EdgeTools["integrations"]["atlassian"] => {
    const tools = deps.integrations();
    if (!tools) throw new UserOperationRefusal("tools_unavailable");
    return tools.atlassian;
  };
  /** The Slack tools, or the fixed refusal. */
  const slack = (): EdgeTools["integrations"]["slack"] => {
    const tools = deps.integrations();
    if (!tools) throw new UserOperationRefusal("tools_unavailable");
    return tools.slack;
  };
  /**
   * Per integration, the users with a set, clear or connect of that record
   * running. One runs per user and integration at a time and another
   * meanwhile is refused `integration_busy` at once, so an earlier set's
   * check can never land its write after a later clear, and no request waits
   * for another. Reads are never refused; another integration's record is
   * another slot.
   */
  type UserIntegration = OAuthIntegration | "forgejo" | "coder" | KeyedService;
  const writing: Record<UserIntegration, Set<string>> = {
    atlassian: new Set(),
    slack: new Set(),
    github: new Set(),
    google: new Set(),
    forgejo: new Set(),
    coder: new Set(),
    context7: new Set(),
    brave: new Set(),
    tempo: new Set(),
  };
  const alone = async <T>(
    integration: UserIntegration,
    userId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const users = writing[integration];
    if (users.has(userId)) throw new UserOperationRefusal("integration_busy");
    users.add(userId);
    try {
      return await run();
    } finally {
      users.delete(userId);
    }
  };
  const connectWith: AtlassianKind = deps.atlassianSignIn ? "oauth" : "token";
  /** A connect's refusal as its fixed code, every outcome named. */
  const connectRefusal = (
    outcome: Exclude<IntegrationConnect<"atlassian">, { ok: true }>,
  ): UserOperationRefusal =>
    new UserOperationRefusal(
      "rejected" in outcome
        ? "integration_rejected"
        : "unreachable" in outcome
          ? "integration_unreachable"
          : "site" in outcome
            ? outcome.site === "missing"
              ? "integration_site_missing"
              : "integration_site_ambiguous"
            : "notConfigured" in outcome
              ? "integration_not_configured"
              : "locked" in outcome
                ? "vault_locked"
                : "vault_unavailable",
    );
  /** A Slack connect's refusal as its fixed code, every outcome named. */
  const slackConnectRefusal = (
    outcome: Exclude<IntegrationConnect<"slack">, { ok: true }>,
  ): UserOperationRefusal =>
    new UserOperationRefusal(
      "rejected" in outcome
        ? "integration_rejected"
        : "unreachable" in outcome
          ? "integration_unreachable"
          : "team" in outcome
            ? "integration_team_mismatch"
            : "notConfigured" in outcome
              ? "integration_not_configured"
              : "locked" in outcome
                ? "vault_locked"
                : "vault_unavailable",
    );
  /** A GitHub connect's refusal as its fixed code, every outcome named. */
  const githubConnectRefusal = (
    outcome: Exclude<IntegrationConnect<"github">, { ok: true }>,
  ): UserOperationRefusal =>
    new UserOperationRefusal(
      "rejected" in outcome
        ? "integration_rejected"
        : "unreachable" in outcome
          ? "integration_unreachable"
          : "notConfigured" in outcome
            ? "integration_not_configured"
            : "locked" in outcome
              ? "vault_locked"
              : "vault_unavailable",
    );
  /** A Google connect's refusal as its fixed code, every outcome named. */
  const googleConnectRefusal = (
    outcome: Exclude<IntegrationConnect<"google">, { ok: true }>,
  ): UserOperationRefusal =>
    new UserOperationRefusal(
      "rejected" in outcome
        ? "integration_rejected"
        : "unreachable" in outcome
          ? "integration_unreachable"
          : "account" in outcome
            ? "integration_account_mismatch"
            : "notConfigured" in outcome
              ? "integration_not_configured"
              : "locked" in outcome
                ? "vault_locked"
                : "vault_unavailable",
    );
  /**
   * The Google subject the vault binds the record to: the registry user's
   * OIDC subject when Google is its issuer, else none (the connect then
   * binds whichever account the user grants). Read only here.
   */
  const googleSubjectOf = (userId: string): string | undefined => {
    const oidc = deps.registry.user(userId)?.oidc;
    return oidc?.issuer === GOOGLE_ISSUER ? oidc.subject : undefined;
  };
  const wrote = (outcome: IntegrationWrite): void => {
    if (outcome.ok) return;
    throw new UserOperationRefusal(
      "locked" in outcome
        ? "vault_locked"
        : "unsealed" in outcome
          ? "vault_unsealed"
          : "vault_unavailable",
    );
  };

  const now = deps.now ?? Date.now;
  /**
   * The user's Slack record (ruling OD2): the pasted token's with the
   * switch on, else the OAuth one; never both, never a fallback.
   */
  const slackRecord = deps.slackUserTokens ? "slack-token" : "slack";
  /** The switch, checked first: off, nothing reads a `github-pat` record. */
  const patsOn = (): void => {
    if (!deps.githubPersonalTokens)
      throw new UserOperationRefusal("integration_not_configured");
  };
  /** The configured Forgejo instance, checked first: absent, nothing is read. */
  const forgejoInstance = (): string => {
    if (deps.forgejoBaseUrl === undefined)
      throw new UserOperationRefusal("integration_not_configured");
    return deps.forgejoBaseUrl;
  };
  const coderDeployment = (): string => {
    if (deps.coderDeploymentUrl === undefined)
      throw new UserOperationRefusal("coder_not_configured");
    return deps.coderDeploymentUrl;
  };
  /** The service's switch, checked first: off, nothing reads its record. */
  const keyedOn = (service: KeyedService): void => {
    if (deps.keyedServices?.[service] !== true)
      throw new UserOperationRefusal("integration_not_configured");
  };
  /** The connection as identity evidence; a vault failure is unavailable. */
  const githubConnection = async (userId: string) =>
    githubConnectionOf(
      await deps.vault
        .integrationGet(userId, "github", {})
        .catch(() => ({ ok: false, unavailable: true }) as const),
    );
  /** The stored token; a locked or unreadable one is a refusal. */
  const storedPat = async (userId: string) => {
    const read = githubPatOf(
      await deps.vault
        .integrationGet(userId, "github-pat", {})
        .catch(() => ({ ok: false, unavailable: true }) as const),
    );
    if (read.kind === "locked") throw new UserOperationRefusal("vault_locked");
    if (read.kind === "unavailable")
      throw new UserOperationRefusal("vault_unavailable");
    return read.kind === "ok" ? read.record : undefined;
  };
  /**
   * Whether the stored token's owner differs from the connection's
   * `githubUserId`; any failure to read either says nothing here (the token's
   * own status reports it).
   */
  const patOtherUser = async (
    userId: string,
    githubUserId: number,
  ): Promise<boolean> => {
    if (!deps.githubPersonalTokens) return false;
    const read = githubPatOf(
      await deps.vault
        .integrationGet(userId, "github-pat", {})
        .catch(() => ({ ok: false, unavailable: true }) as const),
    );
    return read.kind === "ok" && read.record.githubUserId !== githubUserId;
  };

  return {
    accounts(userId) {
      const needing = new Set(deps.needsLogin());
      for (const id of logins.pendingAccounts()) needing.add(id);
      return deps.accountsOf(userId).flatMap((id): ClientLoginAccount[] => {
        const profile = profiles.get(id);
        return profile && isLoginProfile(profile)
          ? [
              {
                id,
                provider: profile.provider,
                name: profile.name,
                enabled: profile.enabled,
                needsLogin: needing.has(id),
                loginRunning: logins.running(id),
              },
            ]
          : [];
      });
    },
    compatAccounts: (userId) => compatAccounts.list(userId),
    ownedCompat: (userId, accountId) => compatAccounts.owned(userId, accountId),
    saveCompat: (userId, input) => compatAccounts.save(userId, input),
    fillCompat: (profileId) => compatAccounts.fill(profileId),
    discoverCompat: (userId, accountId, signal) =>
      compatDiscovery.discover(userId, accountId, signal),
    updateAccount(userId, accountId, { name, enabled, enterprise, priority }) {
      const profile =
        compatAccounts.owned(userId, accountId) ??
        ownedAccount(userId, accountId);
      const normalized = name?.trim().replace(/\s+/g, " ").slice(0, 80);
      if (normalized === "")
        throw new WorkerMethodError(
          INVALID_PARAMS,
          "A profile name is required.",
        );
      deps.putAccount(
        {
          ...profile,
          name: normalized ?? profile.name,
          enabled: enabled ?? profile.enabled,
          userId,
        },
        {
          ...(enterprise === undefined ? {} : { enterprise }),
          ...(priority === undefined ? {} : { priority }),
        },
      );
    },
    removeAccount(userId, accountId) {
      // Removal dominates a save in flight: it runs now, outside the lane.
      if (compatAccounts.owned(userId, accountId)) {
        deps.removeAccount(accountId);
        compatAccounts.removed(userId, accountId);
        return;
      }
      const profile = ownedAccount(userId, accountId);
      logins.forget(profile.id);
      deps.removeAccount(profile.id);
      // Only a token file the vault made for the account goes with it, after
      // any ingest already in the vault's writer lane.
      void Promise.resolve(deps.vault.discardCredential(profile.id)).catch(() =>
        deps.log(`account ${profile.id}: discard failed`),
      );
    },
    startLogin: (actor, start) => logins.start(actor, start),
    inputLogin: (actor, loginId, text) => logins.input(actor, loginId, text),
    cancelLogin: (actor, loginId) => logins.cancel(actor, loginId),
    clearLogin(userId, accountId) {
      ownedAccount(userId, accountId);
      logins.clear(accountId);
    },
    readLogin: (actor, loginId, cursor) => logins.read(actor, loginId, cursor),
    endActor: (actor) => logins.endActor(actor),
    async atlassianStatus(userId, { check }) {
      const tools = atlassian();
      const record = await waitForAtlassianVault(
        deps.vault.integrationGet(userId, "atlassian", {}),
        ATLASSIAN_GET_WAIT_MS,
      );
      if (!record.ok) {
        if ("absent" in record) return { connected: false, connectWith };
        // The vault's refresh of an OAuth record was refused: reconnect.
        if ("rejected" in record)
          return {
            connected: false,
            kind: "oauth",
            problem: "rejected",
            connectWith,
          };
        return {
          connected: false,
          problem: "locked" in record ? "vault_locked" : "vault_unavailable",
          connectWith,
        };
      }
      const described = tools.describe(record.credential);
      if (!described)
        return { connected: false, problem: "invalid", connectWith };
      if (!check) return { connected: true, ...described, connectWith };
      // The deadline starts here, at the check, not before the read.
      const checked = await tools.check(record.credential, deps.checkSignal());
      return checked.ok
        ? { connected: true, ...described, ...identityOf(checked), connectWith }
        : {
            connected: false,
            ...described,
            problem: checked.problem,
            connectWith,
          };
    },
    async setAtlassian(userId, input) {
      // D2: where the page signs in with Atlassian, no new API token at all.
      if (deps.atlassianSignIn)
        throw new UserOperationRefusal("integration_sign_in_required");
      const tools = atlassian();
      const parsed = tools.parse(input);
      if (!parsed.ok) throw new UserOperationRefusal("integration_invalid");
      return alone("atlassian", userId, async (): Promise<AtlassianSet> => {
        const checked = await tools.check(
          parsed.credential,
          deps.checkSignal(),
        );
        if (!checked.ok)
          throw new UserOperationRefusal(
            checked.problem === "rejected"
              ? "integration_rejected"
              : "integration_unreachable",
          );
        wrote(
          await deps.vault.integrationPut(
            userId,
            "atlassian",
            parsed.credential,
          ),
        );
        return {
          connected: true,
          kind: "token",
          site: parsed.site,
          email: parsed.email,
          ...identityOf(checked),
          connectWith,
        };
      });
    },
    async clearAtlassian(userId) {
      atlassian();
      await alone("atlassian", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "atlassian")),
      );
    },
    async connectAtlassian(userId, { code, redirectUri, site }) {
      atlassian();
      // Bound the caller outside the mutation slot. With an in-process vault
      // the slot stays held until the connect itself settles, including a seal.
      const outcome = await waitForAtlassianVault(
        alone("atlassian", userId, () =>
          deps.vault.integrationConnect(userId, "atlassian", {
            code,
            redirectUri,
            ...(site !== undefined ? { site } : {}),
          }),
        ),
        ATLASSIAN_CONNECT_WAIT_MS,
      );
      if (!outcome.ok) throw connectRefusal(outcome);
      return {
        connected: true,
        kind: "oauth",
        site: outcome.site,
        connectWith,
      };
    },
    async slackStatus(userId) {
      const tools = slack();
      const record = await deps.vault.integrationGet(userId, slackRecord, {});
      if (!record.ok) {
        if ("absent" in record) return { connected: false };
        // The vault's refresh was refused: sign in with Slack again. A
        // pasted token is never refreshed, so its record is never rejected.
        if ("rejected" in record && !deps.slackUserTokens)
          return { connected: false, problem: "rejected" };
        return {
          connected: false,
          problem: "locked" in record ? "vault_locked" : "vault_unavailable",
        };
      }
      const described = tools.describe(record.credential);
      if (!described) return { connected: false, problem: "invalid" };
      return {
        connected: true,
        ...(described.teamName !== undefined
          ? { teamName: described.teamName }
          : {}),
      };
    },
    async setSlackToken(userId, { token, team }) {
      if (!deps.slackUserTokens)
        throw new UserOperationRefusal("integration_not_configured");
      // The shape first: a wrong one never reaches Slack (ruling OD3).
      if (!isSlackUserToken(token))
        throw new UserOperationRefusal("integration_invalid");
      return alone("slack", userId, async () => {
        const identity = await slackTokenIdentity(
          token,
          deps.slackEndpoint,
          deps.checkSignal(),
        );
        if (identity.kind === "rejected")
          throw new UserOperationRefusal("integration_rejected");
        if (identity.kind === "invalid")
          throw new UserOperationRefusal("integration_invalid");
        if (identity.kind === "unreachable")
          throw new UserOperationRefusal("integration_unreachable");
        if (team !== undefined && identity.teamId !== team)
          throw new UserOperationRefusal("integration_team_mismatch");
        wrote(
          await deps.vault.integrationPut(
            userId,
            "slack-token",
            encodeSlackTokenRecord({
              teamId: identity.teamId,
              ...(identity.teamName !== undefined
                ? { teamName: identity.teamName }
                : {}),
              workspaceHost: identity.workspaceHost,
              userId: identity.userId,
              scope: identity.scope,
              accessToken: token,
              addedAt: now(),
            }),
          ),
        );
        return {
          connected: true as const,
          ...(identity.teamName !== undefined
            ? { teamName: identity.teamName }
            : {}),
        };
      });
    },
    async connectSlack(userId, { code, redirectUri, team }) {
      slack();
      // One Slack mode per deployment (ruling OD2): no OAuth record beside
      // a pasted token.
      if (deps.slackUserTokens)
        throw new UserOperationRefusal("integration_not_configured");
      return alone("slack", userId, async () => {
        const outcome = await deps.vault.integrationConnect(userId, "slack", {
          code,
          redirectUri,
          ...(team !== undefined ? { team } : {}),
        });
        if (!outcome.ok) throw slackConnectRefusal(outcome);
        return {
          connected: true as const,
          ...(outcome.teamName !== undefined
            ? { teamName: outcome.teamName }
            : {}),
        };
      });
    },
    async clearSlack(userId) {
      slack();
      await alone("slack", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, slackRecord)),
      );
    },
    async githubStatus(userId) {
      const record = await deps.vault.integrationGet(userId, "github", {});
      if (!record.ok) {
        if ("absent" in record) return { connected: false };
        // The vault's refresh was refused: connect GitHub again.
        if ("rejected" in record)
          return { connected: false, problem: "rejected" };
        return {
          connected: false,
          problem: "locked" in record ? "vault_locked" : "vault_unavailable",
        };
      }
      // Only the login leaves this function; the view's token is dropped.
      const login = githubViewLogin(record.credential);
      if (login === undefined) return { connected: false, problem: "invalid" };
      const connection = githubConnectionOf(record);
      return connection.kind === "ok" &&
        (await patOtherUser(userId, connection.githubUserId))
        ? { connected: true, login, patProblem: "other_user" }
        : { connected: true, login };
    },
    async connectGithub(userId, { code, redirectUri }) {
      return alone("github", userId, async () => {
        const outcome = await deps.vault.integrationConnect(userId, "github", {
          code,
          redirectUri,
        });
        if (!outcome.ok) throw githubConnectRefusal(outcome);
        // A stored token of another account shows at once; its use is
        // refused either way (plan §3).
        const connection = deps.githubPersonalTokens
          ? await githubConnection(userId)
          : undefined;
        return connection?.kind === "ok" &&
          (await patOtherUser(userId, connection.githubUserId))
          ? {
              connected: true as const,
              login: outcome.login,
              patProblem: "other_user" as const,
            }
          : { connected: true as const, login: outcome.login };
      });
    },
    async githubPatStatus(userId, { check }) {
      patsOn();
      const run = async (): Promise<GithubPatStatus> => {
        const stored = await storedPat(userId);
        if (!stored) return { configured: false };
        const status = {
          configured: true as const,
          login: stored.login,
          tokenKind: stored.tokenKind,
          addedAt: stored.addedAt,
        };
        // PD7 first: the stored token goes to GitHub only with its identity
        // proven; otherwise the connection's problem answers, nothing sent.
        const identity = githubPatIdentity(
          await githubConnection(userId),
          stored.githubUserId,
        );
        if (identity === "locked")
          throw new UserOperationRefusal("vault_locked");
        if (identity === "unavailable")
          throw new UserOperationRefusal("vault_unavailable");
        if (identity !== "proven")
          return {
            ...status,
            problem:
              identity === "other_user" ? "other_user" : "identity_unproven",
          };
        if (check) {
          const user = await githubPatUser(
            stored.token,
            deps.githubEndpoint,
            deps.checkSignal(),
          );
          if (user.kind === "rejected")
            return { ...status, problem: "rejected" };
          if (user.kind === "unreachable")
            throw new UserOperationRefusal("integration_unreachable");
          if (user.githubUserId !== stored.githubUserId)
            return { ...status, problem: "other_user" };
        }
        return status;
      };
      // A check sends the token to GitHub: one at a time with set and clear.
      return check ? alone("github", userId, run) : run();
    },
    async setGithubPat(userId, token) {
      patsOn();
      // The shape first: a wrong one never reaches the network.
      const tokenKind = githubPatKind(token);
      if (!tokenKind || typeof token !== "string")
        throw new UserOperationRefusal("integration_invalid");
      return alone("github", userId, async () => {
        const user = await githubPatUser(
          token,
          deps.githubEndpoint,
          deps.checkSignal(),
        );
        if (user.kind === "rejected")
          throw new UserOperationRefusal("integration_rejected");
        if (user.kind === "unreachable")
          throw new UserOperationRefusal("integration_unreachable");
        // PD7: stored only with its identity proven.
        const identity = githubPatIdentity(
          await githubConnection(userId),
          user.githubUserId,
        );
        if (identity !== "proven")
          throw new UserOperationRefusal(
            identity === "other_user"
              ? "github_pat_other_user"
              : identity === "unproven"
                ? "github_identity_unproven"
                : identity === "locked"
                  ? "vault_locked"
                  : "vault_unavailable",
          );
        const addedAt = now();
        wrote(
          await deps.vault.integrationPut(
            userId,
            "github-pat",
            encodeGithubPatRecord({
              login: user.login,
              githubUserId: user.githubUserId,
              tokenKind,
              token,
              addedAt,
            }),
          ),
        );
        return {
          configured: true as const,
          login: user.login,
          tokenKind,
          addedAt,
        };
      });
    },
    async clearGithubPat(userId) {
      patsOn();
      await alone("github", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "github-pat")),
      );
    },
    async forgejoStatus(userId, { check }) {
      const baseUrl = forgejoInstance();
      const run = async (): Promise<ForgejoStatus> => {
        const read = forgejoTokenOf(
          await deps.vault
            .integrationGet(userId, "forgejo", {})
            .catch(() => ({ ok: false, unavailable: true }) as const),
        );
        if (read.kind === "locked")
          throw new UserOperationRefusal("vault_locked");
        if (read.kind === "unavailable")
          throw new UserOperationRefusal("vault_unavailable");
        if (read.kind === "absent") return { baseUrl, configured: false };
        if (read.kind === "malformed")
          return { baseUrl, configured: true, problem: "reconnect" };
        const { record } = read;
        const status = {
          baseUrl,
          configured: true as const,
          login: record.login,
          addedAt: record.addedAt,
        };
        // A record for another instance is never sent anywhere.
        if (record.baseUrl !== baseUrl)
          return { ...status, problem: "reconnect" };
        if (check) {
          const user = await forgejoTokenUser(
            baseUrl,
            record.token,
            deps.forgejoEndpoint,
            deps.checkSignal(),
          );
          if (user.kind === "rejected")
            return { ...status, problem: "rejected" };
          if (user.kind !== "ok")
            throw new UserOperationRefusal("integration_unreachable");
        }
        return status;
      };
      // A check sends the token to Forgejo: one at a time with set and clear.
      return check ? alone("forgejo", userId, run) : run();
    },
    async setForgejoToken(userId, token) {
      const baseUrl = forgejoInstance();
      // The shape first: a wrong one never reaches the network.
      if (!isForgejoToken(token))
        throw new UserOperationRefusal("integration_invalid");
      return alone("forgejo", userId, async () => {
        const user = await forgejoTokenUser(
          baseUrl,
          token,
          deps.forgejoEndpoint,
          deps.checkSignal(),
        );
        if (user.kind === "rejected")
          throw new UserOperationRefusal("integration_rejected");
        if (user.kind === "invalid")
          throw new UserOperationRefusal("integration_invalid");
        if (user.kind === "unreachable")
          throw new UserOperationRefusal("integration_unreachable");
        const addedAt = now();
        wrote(
          await deps.vault.integrationPut(
            userId,
            "forgejo",
            encodeForgejoTokenRecord({
              baseUrl,
              login: user.login,
              forgejoUserId: user.forgejoUserId,
              token,
              addedAt,
            }),
          ),
        );
        return {
          baseUrl,
          configured: true as const,
          login: user.login,
          addedAt,
        };
      });
    },
    async clearForgejoToken(userId) {
      forgejoInstance();
      await alone("forgejo", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "forgejo")),
      );
    },
    async coderStatus(userId, { check, signal }) {
      const deploymentUrl = coderDeployment();
      const run = async (): Promise<CoderStatus> => {
        const read = await readCoderToken(
          deps.vault,
          userId,
          deploymentUrl,
          signal,
        );
        switch (read.kind) {
          case "locked":
            throw new UserOperationRefusal("vault_locked");
          case "unavailable":
            throw new UserOperationRefusal("vault_unavailable");
          case "absent":
            return { configured: false };
          case "reconnect":
            return { configured: true, problem: "reconnect" };
          case "ok":
            break;
        }
        const { record } = read;
        const status = { configured: true as const, username: record.username };
        if (!check) return status;
        const user = await coderUser(
          deploymentUrl,
          record.token,
          deps.coderEndpoint,
          signal
            ? AbortSignal.any([signal, deps.checkSignal()])
            : deps.checkSignal(),
        );
        if (user.kind === "rejected") return { ...status, problem: "rejected" };
        if (user.kind === "forbidden")
          throw new UserOperationRefusal("coder_forbidden");
        if (user.kind !== "ok")
          throw new UserOperationRefusal("integration_unreachable");
        if (user.id !== record.coderUserId)
          return { configured: true, problem: "reconnect" };
        return { configured: true, username: user.username };
      };
      return check ? alone("coder", userId, run) : run();
    },
    async setCoderToken(userId, token) {
      const deploymentUrl = coderDeployment();
      if (!isCoderToken(token))
        throw new UserOperationRefusal("integration_invalid");
      return alone("coder", userId, async () => {
        const user = await coderUser(
          deploymentUrl,
          token,
          deps.coderEndpoint,
          deps.checkSignal(),
        );
        switch (user.kind) {
          case "invalid":
            throw new UserOperationRefusal("integration_invalid");
          case "rejected":
            throw new UserOperationRefusal("integration_rejected");
          case "forbidden":
            throw new UserOperationRefusal("coder_forbidden");
          case "unreachable":
            throw new UserOperationRefusal("integration_unreachable");
          case "ok":
            break;
        }
        wrote(
          await deps.vault.integrationPut(
            userId,
            "coder",
            encodeCoderTokenRecord({
              deploymentUrl,
              coderUserId: user.id,
              username: user.username,
              token,
              addedAt: now(),
            }),
          ),
        );
        return { configured: true, username: user.username };
      });
    },
    async clearCoderToken(userId) {
      coderDeployment();
      await alone("coder", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "coder")),
      );
    },
    async apiKeyStatus(service, userId, { check }) {
      keyedOn(service);
      const run = async (): Promise<ApiKeyStatus> => {
        const read = apiKeyOf(
          await deps.vault
            .integrationGet(userId, service, {})
            .catch(() => ({ ok: false, unavailable: true }) as const),
        );
        if (read.kind === "locked")
          throw new UserOperationRefusal("vault_locked");
        if (read.kind === "unavailable")
          throw new UserOperationRefusal("vault_unavailable");
        if (read.kind === "absent") return { configured: false };
        if (read.kind === "malformed")
          return { configured: true, problem: "reconnect" };
        const status = {
          configured: true as const,
          addedAt: read.record.addedAt,
        };
        if (check) {
          const probe = await probeApiKey(
            service,
            read.record.token,
            deps.apiKeyEndpoints?.[service],
            deps.checkSignal(),
          );
          if (probe.kind === "rejected")
            return { ...status, problem: "rejected" };
          if (probe.kind !== "ok")
            throw new UserOperationRefusal("integration_unreachable");
        }
        return status;
      };
      // A check sends the key upstream: one at a time with set and clear.
      return check ? alone(service, userId, run) : run();
    },
    async setApiKey(service, userId, key) {
      keyedOn(service);
      // The shape first: a wrong one never reaches the network.
      if (!isApiKey(key)) throw new UserOperationRefusal("integration_invalid");
      return alone(service, userId, async () => {
        const probe = await probeApiKey(
          service,
          key,
          deps.apiKeyEndpoints?.[service],
          deps.checkSignal(),
        );
        if (probe.kind === "rejected")
          throw new UserOperationRefusal("integration_rejected");
        if (probe.kind === "invalid")
          throw new UserOperationRefusal("integration_invalid");
        if (probe.kind === "unreachable")
          throw new UserOperationRefusal("integration_unreachable");
        const addedAt = now();
        wrote(
          await deps.vault.integrationPut(
            userId,
            service,
            encodeApiKeyRecord({ token: key, addedAt }),
          ),
        );
        return { configured: true as const, addedAt };
      });
    },
    async clearApiKey(service, userId) {
      keyedOn(service);
      await alone(service, userId, async () =>
        wrote(await deps.vault.integrationClear(userId, service)),
      );
    },
    async clearGithub(userId) {
      await alone("github", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "github")),
      );
    },
    async googleStatus(userId) {
      const record = await deps.vault.integrationGet(userId, "google", {});
      if (!record.ok) {
        if ("absent" in record) return { connected: false };
        // The vault's refresh was refused: connect Google again.
        if ("rejected" in record)
          return { connected: false, problem: "rejected" };
        return {
          connected: false,
          problem: "locked" in record ? "vault_locked" : "vault_unavailable",
        };
      }
      // Only the email and scope leave this function; the token is dropped.
      const account = googleViewAccount(record.credential);
      return account === undefined
        ? { connected: false, problem: "invalid" }
        : { connected: true, ...account };
    },
    async connectGoogle(userId, { code, redirectUri }) {
      return alone("google", userId, async () => {
        const subject = googleSubjectOf(userId);
        const outcome = await deps.vault.integrationConnect(userId, "google", {
          code,
          redirectUri,
          ...(subject !== undefined ? { subject } : {}),
        });
        if (!outcome.ok) throw googleConnectRefusal(outcome);
        return {
          connected: true as const,
          email: outcome.email,
          scope: outcome.scope,
        };
      });
    },
    async clearGoogle(userId) {
      await alone("google", userId, async () =>
        wrote(await deps.vault.integrationClear(userId, "google")),
      );
    },
    clients: (userId) =>
      deps.registry
        .clients()
        .filter((c) => c.userId === userId && c.revokedAt === undefined)
        .map((c) => ({
          id: c.id,
          label: c.label,
          createdAt: c.createdAt,
          mcpToken: c.mcpTokenHash !== undefined,
        })),
    createEnrollmentCode(userId, label) {
      try {
        return {
          code: deps.registry.createCode(userId, label, PAGE_ENROLLMENT_LIMITS),
          validForSeconds: ENROLLMENT_CODE_TTL_MS / 1000,
        };
      } catch (err) {
        if (err instanceof EnrollmentLimitError)
          throw new UserOperationRefusal("limit_reached");
        throw err;
      }
    },
    enrollmentRequest(_userId, userCode) {
      const request = deps.registry.enrollmentRequest(userCode);
      if (!request) throw new UserOperationRefusal("unknown_request");
      return request;
    },
    decideEnrollment(userId, userCode, approve) {
      const outcome = deps.registry.decide(
        userCode,
        userId,
        approve,
        PAGE_ENROLLMENT_LIMITS,
      );
      if (outcome === "unknown")
        throw new UserOperationRefusal("unknown_request");
      if (outcome === "limit") throw new UserOperationRefusal("limit_reached");
    },
    revokeClient(userId, clientId) {
      const client = ownedClient(userId, clientId);
      deps.registry.revoke(client.id);
      deps.clientRevoked(client.id);
    },
    mintMcpToken: (userId, clientId) =>
      deps.registry.setMcpToken(ownedClient(userId, clientId).id),
    revokeMcpToken(userId, clientId) {
      deps.registry.clearMcpToken(ownedClient(userId, clientId).id);
    },
    close: () => logins.close(),
  };
}

/**
 * The login of a GitHub access view (`{kind: "github-oauth", login, …}`), or
 * undefined for anything else: not JSON, another kind, or a login that is
 * not a GitHub name. Nothing else of the view is read.
 */
function githubViewLogin(credential: string): string | undefined {
  let view: unknown;
  try {
    view = JSON.parse(credential);
  } catch {
    return undefined;
  }
  if (typeof view !== "object" || view === null || Array.isArray(view))
    return undefined;
  const { kind, login } = view as Record<string, unknown>;
  return kind === "github-oauth" && isGithubLogin(login) ? login : undefined;
}

/**
 * The email and scope of a Google access view (`{kind: "google-oauth",
 * email, scope, …}`), or undefined for anything else: not JSON, another
 * kind, or either field failing the vault's own rule. Nothing else of the
 * view is read.
 */
function googleViewAccount(
  credential: string,
): { email: string; scope: string } | undefined {
  let view: unknown;
  try {
    view = JSON.parse(credential);
  } catch {
    return undefined;
  }
  if (typeof view !== "object" || view === null || Array.isArray(view))
    return undefined;
  const { kind, email, scope } = view as Record<string, unknown>;
  return kind === "google-oauth" && isGoogleEmail(email) && isGoogleScope(scope)
    ? { email, scope }
    : undefined;
}

/** The page's repository check (Task-1445), over the vault's `github.token`. */
export interface GithubCheck {
  /**
   * Whether the vault hands the user a read installation token for
   * `owner/repo`: its expiry (epoch milliseconds) and nothing else, the
   * token dropped here; otherwise a `UserOperationRefusal`. One check per
   * user at a time (`integration_busy`). Deliberately not one at a time with
   * the user's GitHub connect and clear: a disconnect during a check must
   * reach the vault, whose generation fence then drops the token.
   */
  checkGithub(
    userId: string,
    request: GithubTokenRequest,
  ): Promise<{ expiresAt: number }>;
}

/** A `githubToken` refusal as the page's fixed code, every outcome named. */
const githubTokenRefusal = (
  outcome: Exclude<GithubToken, { ok: true }>,
): UserOperationRefusal =>
  new UserOperationRefusal(
    "absent" in outcome
      ? "integration_sign_in_required"
      : "denied" in outcome
        ? "integration_denied"
        : "rejected" in outcome
          ? "integration_rejected"
          : "invalid" in outcome
            ? "integration_invalid"
            : "locked" in outcome
              ? "vault_locked"
              : "vault_unavailable",
  );

/**
 * The page's repository check. Its own factory, beside `createUserOperations`
 * rather than in it, because the vault's `githubToken` reaches the edge's
 * composition (`gatewayEdge.ts`) through the running gateway, not through the
 * client listener that builds the user operations. It logs nothing.
 */
export function createGithubCheck(deps: {
  vault: Pick<VaultPort, "githubToken">;
}): GithubCheck {
  const checking = new Set<string>();
  return {
    async checkGithub(userId, { owner, repo }) {
      if (checking.has(userId))
        throw new UserOperationRefusal("integration_busy");
      checking.add(userId);
      try {
        const outcome = await deps.vault.githubToken(userId, { owner, repo });
        if (!outcome.ok) throw githubTokenRefusal(outcome);
        // Built fresh: the token never leaves this function.
        return { expiresAt: outcome.expiresAt };
      } finally {
        checking.delete(userId);
      }
    },
  };
}
