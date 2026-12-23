/**
 * The edge's composition, shared by its two entries (Task-1401): the
 * packaged `gatewayEdgeMain.ts` (`gateway-edge.js`, remote vault only) and the
 * dev entry `gatewayDevMain.ts` (either mode, with the login drivers).
 *
 * `parseEdgeArgs` reads the flags both take; `startEdge` runs `startGateway`
 * with the edge's client listener and tools (`gatewayTools/`: `/mcp` and the
 * integration methods), with either the remote vault over the pinned link
 * (`--vault-host`) or the vault in this process with the caller's login
 * drivers, and, with `--ui-config`, the gateway's sign-in and page
 * (`gatewayWeb/`) over the running gateway's own client registry and its
 * user-scoped operations (`gateway/userOperations.ts`: accounts, logins, the
 * Atlassian credential, the Slack, GitHub and Google records, clients and
 * MCP tokens), so the page and enrolled clients run the same implementation. The
 * page's GitHub repository check (Task-1445) runs over the gateway's
 * `githubToken` (`createGithubCheck`) and drops the token it answers.
 *
 * The UI config's OAuth clients (Atlassian, Task-1411; Slack, Task-1452;
 * Google, Task-1573) follow the vault's topology, each on its own (`integrationClientFor`): the
 * in-process vault takes a provider's `clientId` and `clientSecret` together
 * or neither; a remote vault holds its own clients, so the edge keeps only
 * the id (for the page's sign-in link) and never passes or uses a secret it
 * finds.
 *
 * It imports `gateway/`, `gatewayTools/`, `gatewayWeb/` and `node:` only: no
 * login driver, harness or SDK, so the packaged entry's closure holds none
 * (`workerBoundary.test.ts`). It reads no `DATA_DIR`.
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { TokenEndpoint } from "./gateway/claudeRenewal.ts";
import { devboxApproval, type DevboxEndpoints } from "./gateway/devboxProof.ts";
import type {
  GitPushEvent,
  GitPushLimits,
  GitPushTimers,
} from "./gateway/gitPushRoute.ts";
import { startGateway, type RunningGateway } from "./gateway/gateway.ts";
import type { GatewayUser } from "./gateway/clientRegistry.ts";
import type { RunningClientListener } from "./gateway/clientListener.ts";
import {
  compatSaveRefusal,
  decodeCompatSave,
  PAGE_OFFERS,
  type PageOffer,
} from "./gateway/clientMethods.ts";
import {
  CompatDiscoveryCancelled,
  CompatDiscoveryRefusal,
} from "./gateway/compatDiscovery.ts";
import { INVALID_PARAMS } from "./gateway/controlMethods.ts";
import { LoginRefusal, type LoginActor } from "./gateway/logins.ts";
import type { MachinePathMode } from "./gateway/machinePaths.ts";
import type { CodexRenewPort } from "./gateway/renewal.ts";
import { readEdgeVaultLink } from "./gateway/vaultMethods.ts";
import type { AtlassianEndpoint } from "./gateway/vaultAtlassian.ts";
import {
  createGithubCheck,
  GOOGLE_ISSUER,
  UserOperationRefusal,
  type ApiKeyStatus,
  type AtlassianStatus,
  type ForgejoStatus,
  type GithubCheck,
  type GithubPatStatus,
  type GithubStatus,
  type GoogleStatus,
  type SlackStatus,
  type UserOperations,
} from "./gateway/userOperations.ts";
import type { EdgeTools } from "./gateway/edgeTools.ts";
import type { McpGrant, McpTokens } from "./gateway/mcpGrants.ts";
import type { GatewayWebMcp } from "./gatewayWeb/mcpOAuth.ts";
import { PAGE_LIMIT, type RequestLog } from "./gateway/requestLog.ts";
import type { IntegrationClients } from "./gateway/integrationClients.ts";
import type { LoginDrivers } from "./gateway/vaultPort.ts";
import { createEdgeTools } from "./gatewayTools/index.ts";
import {
  AccountsCancelled,
  AccountsRefusal,
  type AccountsRefusalCode,
  type GatewayWebAccounts,
  type GatewayWebActor,
} from "./gatewayWeb/accounts.ts";
import {
  ClientsRefusal,
  type GatewayWebClients,
} from "./gatewayWeb/clients.ts";
import type { GatewayWebRequests } from "./gatewayWeb/requests.ts";
import {
  GatewayWebConfigError,
  admittedEmail,
  loadGatewayWebConfig,
  requestedAtlassianScopes,
  type GatewayWebConfig,
} from "./gatewayWeb/config.ts";
import {
  IntegrationsRefusal,
  type GatewayWebIntegrations,
} from "./gatewayWeb/integrations.ts";
import type { OidcTestOptions } from "./gatewayWeb/oidc.ts";
import { startGatewayWeb } from "./gatewayWeb/server.ts";
import { ToolsRefusal, type GatewayWebTools } from "./gatewayWeb/tools.ts";
import type { GatewayWebUsers } from "./gatewayWeb/users.ts";

/** The vault's port when `--vault-port` is not given. */
const VAULT_PORT = 8794;

export interface EdgeOptions {
  stateDir: string;
  /** The loopback listener's port; 0 picks a free one, as do the others. */
  port: number;
  modelPort: number;
  clientPort: number;
  enrollPort: number;
  bindHost?: string;
  hosts?: string[];
  /** The remote vault's address, when `--vault-host`. */
  vault?: { host: string; port: number };
  /** The UI's config file, when `--ui-config`. */
  uiConfig?: string;
  /** `--machine-paths`: the token routes' machine mode; permissive when absent. */
  machinePaths?: MachinePathMode;
}

/**
 * The edge's flags, or `undefined` for a usage error: a missing
 * `--state-dir`, a port out of range, an unknown flag, a `--machine-paths`
 * other than `permissive` or `strict`, or no `--vault-host` when
 * `requireVault`.
 */
export function parseEdgeArgs(
  argv: string[],
  { requireVault }: { requireVault: boolean },
): EdgeOptions | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        "state-dir": { type: "string" },
        port: { type: "string" },
        "model-port": { type: "string" },
        "client-port": { type: "string" },
        "enroll-port": { type: "string" },
        "bind-host": { type: "string" },
        host: { type: "string", multiple: true },
        "vault-host": { type: "string" },
        "vault-port": { type: "string" },
        "ui-config": { type: "string" },
        "machine-paths": { type: "string" },
      },
    }));
  } catch {
    return undefined;
  }
  const stateDir = values["state-dir"];
  if (!stateDir) return undefined;
  if (requireVault && !values["vault-host"]) return undefined;
  const machinePaths = values["machine-paths"];
  if (
    machinePaths !== undefined &&
    machinePaths !== "permissive" &&
    machinePaths !== "strict"
  )
    return undefined;
  const ports = [
    values.port,
    values["model-port"],
    values["client-port"],
    values["enroll-port"],
    values["vault-port"] ?? String(VAULT_PORT),
  ].map((value) => Number(value ?? 0));
  if (ports.some((n) => !Number.isInteger(n) || n < 0 || n > 65_535))
    return undefined;
  const [port, modelPort, clientPort, enrollPort, vaultPort] = ports as [
    number,
    number,
    number,
    number,
    number,
  ];
  return {
    stateDir: resolve(stateDir),
    port,
    modelPort,
    clientPort,
    enrollPort,
    ...(values["bind-host"] ? { bindHost: values["bind-host"] } : {}),
    ...(values.host ? { hosts: values.host } : {}),
    ...(values["vault-host"]
      ? { vault: { host: values["vault-host"], port: vaultPort } }
      : {}),
    ...(values["ui-config"] ? { uiConfig: resolve(values["ui-config"]) } : {}),
    ...(machinePaths ? { machinePaths } : {}),
  };
}

/** A refusal of the seam as the page's fixed code; anything else rethrown. */
function refused<T>(call: () => T): T {
  try {
    return call();
  } catch (err) {
    if (err instanceof LoginRefusal) throw new AccountsRefusal(err.code);
    throw err;
  }
}

/**
 * A compatible save's refusal as the page's fixed code: a request
 * `decodeCompatSave` refused is `bad_request` (the page sends no models, so
 * a models refusal is one too); anything else rethrown.
 */
function compatRefused(err: unknown): never {
  const code = compatSaveRefusal(err);
  if (code === undefined) throw err;
  throw new AccountsRefusal(
    code === INVALID_PARAMS || code === "compat_invalid_models"
      ? "bad_request"
      : code,
  );
}

/** The save's codes a discovery answers as the page's same code. */
const DISCOVERY_SAVE_CODES: ReadonlySet<string> = new Set([
  "compat_stale",
  "unknown_account",
  "integration_busy",
  "vault_locked",
  "vault_unavailable",
  "compat_invalid_url",
]);

/**
 * A discovery's refusal as the page's same fixed code, its cancellation as
 * the page's; anything else rethrown.
 */
function discoveryRefused(err: unknown): never {
  if (err instanceof CompatDiscoveryRefusal)
    throw new AccountsRefusal(err.code);
  if (err instanceof CompatDiscoveryCancelled) throw new AccountsCancelled();
  const code = compatSaveRefusal(err);
  if (code !== undefined && DISCOVERY_SAVE_CODES.has(code))
    throw new AccountsRefusal(code as AccountsRefusalCode);
  throw err;
}

/**
 * The page's accounts over the edge's user-scoped operations. A compatible
 * account is listed with its endpoint's page fields only, and a save runs
 * the request through `decodeCompatSave` first, exactly as a client's
 * `compat.save` does, before the same operation.
 */
export function webAccounts(operations: UserOperations): GatewayWebAccounts {
  const actor = ({ actorId, userId, active }: GatewayWebActor): LoginActor => ({
    kind: "session",
    id: actorId,
    userId,
    active,
  });
  return {
    list: (userId) => [
      ...operations
        .accounts(userId)
        .map(({ id, provider, name, needsLogin }) => ({
          id,
          provider,
          name,
          needsLogin,
        })),
      ...operations.compatAccounts(userId).map(({ id, name, endpoint }) => ({
        id,
        provider: "openai-compatible" as const,
        name,
        endpoint: {
          baseUrl: endpoint.baseUrl,
          apiKeyConfigured: endpoint.apiKeyConfigured,
          thinkingFormat: endpoint.thinkingFormat,
          models: endpoint.models.map(({ id, name, contextWindow }) => ({
            id,
            name,
            contextWindow,
          })),
          revision: endpoint.revision,
        },
      })),
    ],
    remove: (userId, accountId) =>
      refused(() => operations.removeAccount(userId, accountId)),
    saveCompat: async (userId, request) => {
      try {
        const input = decodeCompatSave({ json: request });
        return { accountId: await operations.saveCompat(userId, input) };
      } catch (err) {
        return compatRefused(err);
      }
    },
    testCompat: async (userId, accountId, signal) => {
      try {
        return {
          models: await operations.discoverCompat(userId, accountId, signal),
        };
      } catch (err) {
        return discoveryRefused(err);
      }
    },
    start: (session, start) =>
      refused(() => operations.startLogin(actor(session), start)),
    input: (session, loginId, text) =>
      refused(() => operations.inputLogin(actor(session), loginId, text)),
    cancel: (session, loginId) =>
      refused(() => operations.cancelLogin(actor(session), loginId)),
    read: (session, loginId, cursor) =>
      refused(() => operations.readLogin(actor(session), loginId, cursor)),
    endActor: (actorId) =>
      operations.endActor({ kind: "session", id: actorId }),
  };
}

/** A seam refusal as the page's fixed code; anything else rethrown. */
function settingsRefusal(err: unknown): never {
  if (err instanceof UserOperationRefusal) {
    throw err.code === "unknown_client" ||
      err.code === "limit_reached" ||
      err.code === "unknown_request"
      ? new ClientsRefusal(err.code)
      : new IntegrationsRefusal(err.code);
  }
  throw err;
}

/**
 * What the page shows of a credential: its kind, site, email, Atlassian's
 * display name and a stored record's problem, and how a new connection is
 * made; never the account id or the token.
 */
function browserAtlassian(
  status: AtlassianStatus,
): Awaited<ReturnType<GatewayWebIntegrations["status"]>> {
  const problem =
    "problem" in status &&
    (status.problem === "vault_locked" ||
      status.problem === "vault_unavailable" ||
      status.problem === "invalid" ||
      status.problem === "rejected")
      ? status.problem
      : undefined;
  return {
    connected: status.connected,
    ...(status.kind !== undefined ? { kind: status.kind } : {}),
    connectWith: status.connectWith,
    ...(status.site !== undefined ? { site: status.site } : {}),
    ...("email" in status && status.email !== undefined
      ? { email: status.email }
      : {}),
    ...("displayName" in status && status.displayName !== undefined
      ? { displayName: status.displayName }
      : {}),
    ...(problem ? { problem } : {}),
  };
}

/**
 * What the page's status gets of the user's Slack record: connected, the
 * workspace's name (the route applies the display rule) and a stored
 * record's problem; never a token.
 */
function browserSlack(
  status: SlackStatus,
): Awaited<ReturnType<GatewayWebIntegrations["slackStatus"]>> {
  return status.connected
    ? {
        connected: true,
        ...(status.teamName !== undefined ? { teamName: status.teamName } : {}),
      }
    : {
        connected: false,
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      };
}

/**
 * What the page's status gets of the user's GitHub record: connected and the
 * login (the route applies the display rule), or a stored record's problem;
 * never a token.
 */
function browserGithub(
  status: GithubStatus,
): Awaited<ReturnType<GatewayWebIntegrations["githubStatus"]>> {
  return status.connected
    ? {
        connected: true,
        login: status.login,
        ...(status.patProblem !== undefined
          ? { patProblem: status.patProblem }
          : {}),
      }
    : {
        connected: false,
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      };
}

/**
 * What the page gets of the user's personal access token: login, kind, date
 * and problem, built fresh; never the token.
 */
function browserGithubPat(
  status: GithubPatStatus,
): Awaited<ReturnType<GatewayWebIntegrations["githubPatStatus"]>> {
  return status.configured
    ? {
        configured: true,
        login: status.login,
        tokenKind: status.tokenKind,
        addedAt: status.addedAt,
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      }
    : { configured: false };
}

/**
 * What the page gets of the user's Forgejo token (Task-1607): the instance,
 * whether one is stored, its owner's login, date and problem; never the
 * token.
 */
function browserForgejo(
  status: ForgejoStatus,
): Awaited<ReturnType<GatewayWebIntegrations["forgejoStatus"]>> {
  return status.configured
    ? {
        baseUrl: status.baseUrl,
        configured: true,
        ...(status.login !== undefined ? { login: status.login } : {}),
        ...(status.addedAt !== undefined ? { addedAt: status.addedAt } : {}),
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      }
    : { baseUrl: status.baseUrl, configured: false };
}

/**
 * What the page gets of the user's Context7 or Brave Search key
 * (Task-1609): whether one is stored, its date and problem; never the key.
 */
function browserApiKey(
  status: ApiKeyStatus,
): Awaited<ReturnType<GatewayWebIntegrations["apiKeyStatus"]>> {
  return status.configured
    ? {
        configured: true,
        ...(status.addedAt !== undefined ? { addedAt: status.addedAt } : {}),
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      }
    : { configured: false };
}

/**
 * What the page's status gets of the user's Google record: connected with
 * the account's email and granted scope string (the route applies the
 * display rule and derives the areas), or a stored record's problem; never
 * a token.
 */
function browserGoogle(
  status: GoogleStatus,
): Awaited<ReturnType<GatewayWebIntegrations["googleStatus"]>> {
  return status.connected
    ? { connected: true, email: status.email, scope: status.scope }
    : {
        connected: false,
        ...(status.problem !== undefined ? { problem: status.problem } : {}),
      };
}

/**
 * The page's Atlassian credential, Slack, GitHub, Google, Forgejo, Context7
 * and Brave Search records over the edge's user-scoped operations, and the GitHub repository check over
 * `github`.
 */
function webIntegrations(
  operations: UserOperations,
  github: GithubCheck,
): GatewayWebIntegrations {
  return {
    status: (userId) =>
      operations
        .atlassianStatus(userId, { check: false })
        .then(browserAtlassian, settingsRefusal),
    set: (userId, input) =>
      operations
        .setAtlassian(userId, input)
        .then(browserAtlassian, settingsRefusal),
    clear: (userId) => operations.clearAtlassian(userId).catch(settingsRefusal),
    connect: (userId, request) =>
      operations
        .connectAtlassian(userId, request)
        .then(browserAtlassian, settingsRefusal),
    slackStatus: (userId) =>
      operations.slackStatus(userId).then(browserSlack, settingsRefusal),
    connectSlack: (userId, request) =>
      operations.connectSlack(userId, request).then(() => {}, settingsRefusal),
    setSlackToken: (userId, request) =>
      operations
        .setSlackToken(userId, request)
        .then(browserSlack, settingsRefusal),
    clearSlack: (userId) =>
      operations.clearSlack(userId).catch(settingsRefusal),
    githubStatus: (userId) =>
      operations.githubStatus(userId).then(browserGithub, settingsRefusal),
    connectGithub: (userId, request) =>
      operations.connectGithub(userId, request).then(() => {}, settingsRefusal),
    clearGithub: (userId) =>
      operations.clearGithub(userId).catch(settingsRefusal),
    googleStatus: (userId) =>
      operations.googleStatus(userId).then(browserGoogle, settingsRefusal),
    connectGoogle: (userId, request) =>
      operations.connectGoogle(userId, request).then(() => {}, settingsRefusal),
    clearGoogle: (userId) =>
      operations.clearGoogle(userId).catch(settingsRefusal),
    // Only the expiry, built fresh: the check's answer never holds the token.
    checkGithub: (userId, request) =>
      github
        .checkGithub(userId, request)
        .then(({ expiresAt }) => ({ expiresAt }), settingsRefusal),
    githubPatStatus: (userId, options) =>
      operations
        .githubPatStatus(userId, options)
        .then(browserGithubPat, settingsRefusal),
    setGithubPat: (userId, token) =>
      operations
        .setGithubPat(userId, token)
        .then(browserGithubPat, settingsRefusal),
    clearGithubPat: (userId) =>
      operations.clearGithubPat(userId).catch(settingsRefusal),
    forgejoStatus: (userId, options) =>
      operations
        .forgejoStatus(userId, options)
        .then(browserForgejo, settingsRefusal),
    setForgejo: (userId, token) =>
      operations
        .setForgejoToken(userId, token)
        .then(browserForgejo, settingsRefusal),
    clearForgejo: (userId) =>
      operations.clearForgejoToken(userId).catch(settingsRefusal),
    coder: {
      status: (userId, options) =>
        operations.coderStatus(userId, options).catch(settingsRefusal),
      set: (userId, token) =>
        operations.setCoderToken(userId, token).catch(settingsRefusal),
      clear: (userId) =>
        operations.clearCoderToken(userId).catch(settingsRefusal),
    },
    apiKeyStatus: (service, userId, options) =>
      operations
        .apiKeyStatus(service, userId, options)
        .then(browserApiKey, settingsRefusal),
    setApiKey: (service, userId, key) =>
      operations
        .setApiKey(service, userId, key)
        .then(browserApiKey, settingsRefusal),
    clearApiKey: (service, userId) =>
      operations.clearApiKey(service, userId).catch(settingsRefusal),
  };
}

/** The page's clients over the edge's user-scoped operations. */
/**
 * The session user's records from the request log: the log's projection,
 * which never holds a user id, at most `PAGE_LIMIT` per answer.
 */
function webRequests(log: RequestLog | undefined): GatewayWebRequests {
  return {
    since: (userId, epoch, after) => {
      if (!log) throw new Error("The edge has no request log.");
      const { epoch: current, records } = log.since(
        userId,
        epoch,
        after,
        PAGE_LIMIT,
      );
      return { epoch: current, requests: records };
    },
  };
}

/**
 * The page's tool switches over the edge's store (Task-1551). A successful
 * set tells that user's connected 1.13 clients (`tools.changed`); a refused
 * or failed one tells nobody.
 */
function webTools(
  listener: Pick<RunningClientListener, "toolExposure" | "toolsChanged">,
): GatewayWebTools {
  return {
    list: (userId) => ({ tools: listener.toolExposure.rows(userId) }),
    set: (userId, request) => {
      const result = listener.toolExposure.set(
        userId,
        request.name,
        request.channel,
        request.enabled,
      );
      if (!result.ok) throw new ToolsRefusal(result.code);
      listener.toolsChanged(userId);
    },
  };
}

/** The page's view of direct `/mcp` connections (`mcpOAuth.ts`). */
function webMcp(
  listener: Pick<
    RunningClientListener,
    "mcpGrants" | "mcpScopes" | "handleGrantMcp"
  >,
): GatewayWebMcp {
  const grants = listener.mcpGrants;
  const tokens = (answer: McpTokens) => ({
    accessToken: answer.accessToken,
    refreshToken: answer.refreshToken,
    expiresIn: answer.expiresIn,
    scopes: answer.grant.scopes,
  });
  const view = (grant: McpGrant) => ({
    id: grant.id,
    clientName: grant.clientName,
    scopes: [...grant.scopes],
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
    expiresAt: grant.expiresAt,
  });
  return {
    scopes: () => listener.mcpScopes(),
    create: (input) => {
      const answer = grants.create(input);
      return answer === "limit_reached" ? answer : tokens(answer);
    },
    refresh: (refreshToken, clientId) => {
      const answer = grants.refresh(refreshToken, clientId);
      return answer && tokens(answer);
    },
    authenticate: (accessToken) => {
      const grant = grants.authenticate(accessToken);
      return grant && { userId: grant.userId, grantId: grant.id };
    },
    serve: (req, res, grant) => listener.handleGrantMcp(req, res, grant),
    list: (userId) => grants.list(userId).map(view),
    setScopes: (userId, grantId, scopes) =>
      grants.setScopes(userId, grantId, scopes),
    revoke: (userId, grantId) => grants.revoke(userId, grantId),
  };
}

function webClients(operations: UserOperations): GatewayWebClients {
  const call = <T>(run: () => T): T => {
    try {
      return run();
    } catch (err) {
      return settingsRefusal(err);
    }
  };
  return {
    list: (userId) => operations.clients(userId),
    createCode: (userId, label) =>
      call(() => operations.createEnrollmentCode(userId, label)),
    revoke: (userId, clientId) =>
      call(() => operations.revokeClient(userId, clientId)),
    mintMcpToken: (userId, clientId) => ({
      token: call(() => operations.mintMcpToken(userId, clientId)),
    }),
    revokeMcpToken: (userId, clientId) =>
      call(() => operations.revokeMcpToken(userId, clientId)),
    enrollment: (userId, userCode) =>
      call(() => operations.enrollmentRequest(userId, userCode)),
    decideEnrollment: (userId, userCode, approve) =>
      call(() => operations.decideEnrollment(userId, userCode, approve)),
  };
}

/**
 * What the page sees of a registry user: id, label and email, and the
 * Google subject only for a user signed in with Google (Task-1573), which
 * "Connect Google" names as its `login_hint`. Nothing else of the user.
 */
export function webUser(
  user: GatewayUser | undefined,
): ReturnType<GatewayWebUsers["user"]> {
  if (!user) return undefined;
  return {
    id: user.id,
    label: user.label,
    ...(user.email !== undefined ? { email: user.email } : {}),
    ...(user.oidc?.issuer === GOOGLE_ISSUER
      ? { googleSubject: user.oidc.subject }
      : {}),
  };
}

/** A start the operator must fix (exit 2): not paired, a bad UI config. */
export class EdgeStartRefusal extends Error {}

/** The OAuth providers whose client the UI config may name. */
type OAuthProvider = "atlassian" | "slack" | "google";

/** As a provider's text names it. */
const PROVIDER_NAME: Record<OAuthProvider, string> = {
  atlassian: "Atlassian",
  slack: "Slack",
  google: "Google",
};

/**
 * The UI config's OAuth client of `provider` for this vault topology: with
 * the vault in this process, both halves or neither (else
 * `EdgeStartRefusal`) and the pair goes to it; with a remote vault nothing
 * goes anywhere, and a configured secret only earns the fixed `warning`. No
 * text holds a value.
 */
export function integrationClientFor(
  provider: OAuthProvider,
  preset: { clientId?: string; clientSecret?: string } | undefined,
  remoteVault: boolean,
): { integrationClients?: IntegrationClients; warning?: string } {
  const clientId = preset?.clientId;
  const clientSecret = preset?.clientSecret;
  const name = PROVIDER_NAME[provider];
  if (remoteVault)
    return clientSecret !== undefined
      ? {
          warning: `${provider}.clientSecret in the UI config is ignored: the remote vault holds the ${name} client secret; remove it from this file`,
        }
      : {};
  if (clientId === undefined && clientSecret === undefined) return {};
  if (clientId === undefined || clientSecret === undefined)
    throw new EdgeStartRefusal(
      `${provider}.clientId and ${provider}.clientSecret must both be set, or neither, with the vault in this process`,
    );
  return { integrationClients: { [provider]: { clientId, clientSecret } } };
}

/**
 * Every provider's client for this vault topology (`integrationClientFor`),
 * merged: what goes to an in-process vault, and the fixed warnings to log.
 */
export function integrationClientsFor(
  presets: Partial<
    Record<OAuthProvider, { clientId?: string; clientSecret?: string }>
  >,
  remoteVault: boolean,
): { integrationClients?: IntegrationClients; warnings: string[] } {
  const each = (["atlassian", "slack", "google"] as const).map((provider) =>
    integrationClientFor(provider, presets[provider], remoteVault),
  );
  const clients: IntegrationClients = Object.assign(
    {},
    ...each.map((one) => one.integrationClients ?? {}),
  );
  return {
    ...(Object.keys(clients).length > 0 ? { integrationClients: clients } : {}),
    warnings: each.flatMap((one) => (one.warning ? [one.warning] : [])),
  };
}

/**
 * The integrations a page configured by `ui` offers its users, as
 * `client.hello` names them: GitHub with the App or personal access tokens,
 * Jira always (sign-in or token), Slack and Google with their sign-in or
 * Slack's pasted token, Forgejo with its instance, and the keyed services
 * with their switches.
 */
export function pageOffersFor(ui: GatewayWebConfig): PageOffer[] {
  const offered: Record<PageOffer, boolean> = {
    github: ui.github !== undefined || ui.githubPersonalTokens === true,
    jira: true,
    tempo: ui.tempo === true,
    google: ui.google?.clientId !== undefined,
    slack: ui.slack?.clientId !== undefined || ui.slack?.userTokens === true,
    forgejo: ui.forgejo !== undefined,
    brave: ui.braveSearch === true,
    context7: ui.context7 === true,
  };
  return PAGE_OFFERS.filter((offer) => offered[offer]);
}

export interface EdgeExtras {
  /** The entry's own lines: the ports line, the topology warning. */
  log: (line: string) => void;
  /** The in-process vault's login drivers, without `--vault-host`. */
  loginDrivers?: LoginDrivers;
  /** pi's Codex refresh for the in-process vault. */
  renewCodex?: CodexRenewPort;
  /** Tests only; no entry passes it, and nothing reads it from a flag or file. */
  oidcTestOptions?: OidcTestOptions;
  /** Tests only, as `oidcTestOptions`: the UI's clock, for session expiry. */
  uiNow?: () => number;
  /** Tests only: where the in-process vault connects to Atlassian. */
  atlassianEndpoint?: AtlassianEndpoint;
  /** Tests only, as `oidcTestOptions`: tools in place of the real ones. */
  tools?: EdgeTools;
  /**
   * Tests only, as `oidcTestOptions`: where a devbox proof reaches Google's
   * two hosts (their names, URLs and TLS names stay the real ones).
   */
  devboxEndpoints?: DevboxEndpoints;
  /**
   * Tests only, as `oidcTestOptions`: where the git push route reaches
   * github.com (its TLS name stays `github.com`), its bounds and stamps.
   */
  githubGitEndpoint?: TokenEndpoint;
  gitPushLimits?: Partial<GitPushLimits>;
  gitPushDebug?: (event: GitPushEvent) => void;
  /** Tests only: drive the push route's timers. */
  gitPushTimers?: GitPushTimers;
  /**
   * Tests only, as `oidcTestOptions`: where the client listener reaches
   * api.github.com (its TLS name stays `api.github.com`): the git route's
   * coverage reads (Task-1567), `github.api` and the PAT check.
   */
  githubApiEndpoint?: TokenEndpoint;
}

export interface RunningEdge {
  readonly gateway: RunningGateway;
  /** The UI's port, when `--ui-config`. */
  readonly uiPort: number | undefined;
  /** Closes the UI and the gateway, once; later calls share the first. */
  close(): Promise<void>;
}

export async function startEdge(
  options: EdgeOptions,
  extras: EdgeExtras,
): Promise<RunningEdge> {
  const { stateDir } = options;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let vault;
  if (options.vault) {
    const tls = readEdgeVaultLink(stateDir);
    if (typeof tls === "string")
      throw new EdgeStartRefusal(`not paired: ${tls}`);
    vault = { ...options.vault, tls };
  }
  // The UI's config is checked before anything listens.
  let ui;
  if (options.uiConfig) {
    try {
      ui = loadGatewayWebConfig(options.uiConfig);
    } catch (err) {
      if (err instanceof GatewayWebConfigError)
        throw new EdgeStartRefusal(err.message);
      throw err;
    }
  }
  const oauthClients = integrationClientsFor(ui ?? {}, vault !== undefined);
  for (const warning of oauthClients.warnings) extras.log(warning);

  const gateway = await startGateway({
    stateDir,
    port: options.port,
    ...(options.machinePaths ? { machinePaths: options.machinePaths } : {}),
    ...(extras.renewCodex ? { renewCodex: extras.renewCodex } : {}),
    tools:
      extras.tools ??
      createEdgeTools({ atlassianScopes: requestedAtlassianScopes(ui) }),
    clients: {
      modelPort: options.modelPort,
      clientPort: options.clientPort,
      enrollPort: options.enrollPort,
      ...(options.bindHost ? { bindHost: options.bindHost } : {}),
      ...(options.hosts ? { hosts: options.hosts } : {}),
      // The page approves enrollment requests, so only with it may machines
      // start them; the link they show points at it.
      ...(ui ? { approvalOrigin: ui.publicOrigin } : {}),
      // What the page offers, so first-run setup on a client offers only
      // those (`docs/onboarding.md`); deployment switches, never a state.
      ...(ui ? { pageOffers: pageOffersFor(ui) } : {}),
      // D2: with an Atlassian OAuth client the page is the only way to
      // connect Jira; new API tokens are refused on page and client.
      ...(ui?.atlassian?.clientId !== undefined
        ? { atlassianSignIn: true }
        : {}),
      // Task-1566: personal access tokens only with the page's switch, read
      // here once; a change needs an edge restart.
      ...(ui?.githubPersonalTokens === true
        ? { githubPersonalTokens: true, githubPatOnly: ui.github === undefined }
        : {}),
      // Task-1620: the pasted Slack user token in place of Slack OAuth, read
      // here once; a change needs an edge restart.
      ...(ui?.slack?.userTokens === true ? { slackUserTokens: true } : {}),
      // Task-1607: the one Forgejo instance `forgejo.api` sends a token to,
      // read here once; a change needs an edge restart.
      ...(ui?.forgejo ? { forgejoBaseUrl: ui.forgejo.baseUrl } : {}),
      ...(ui?.coderWorkspaces
        ? { coderDeploymentUrl: ui.coderWorkspaces.url }
        : {}),
      // Task-1609: Context7 and Brave Search by key only with the page's
      // switches, read here once; a change needs an edge restart. Task-1608:
      // Tempo likewise, whose key `tempo.api` forwards.
      keyedServices: {
        context7: ui?.context7 === true,
        brave: ui?.braveSearch === true,
        tempo: ui?.tempo === true,
      },
      // Zero-click enrollment (Task-1410 PR2): a devbox's Google token for
      // Coder's client, admitted by the page's own allow rule, approves its
      // request; the users it finds or creates are the page issuer's. One
      // verifier, so one bound on proofs in flight, per edge process.
      ...(ui?.coder?.automaticApproval
        ? {
            devboxApproval: devboxApproval({
              issuer: ui.oidc.issuer,
              googleClientId: ui.coder.googleClientId,
              admit: (claims) => admittedEmail(ui.allow, claims),
              endpoints: extras.devboxEndpoints,
            }),
          }
        : {}),
    },
    ...(vault
      ? { vault }
      : extras.loginDrivers
        ? { loginDrivers: extras.loginDrivers }
        : {}),
    ...(oauthClients.integrationClients
      ? { integrationClients: oauthClients.integrationClients }
      : {}),
    ...(extras.atlassianEndpoint
      ? { atlassianEndpoint: extras.atlassianEndpoint }
      : {}),
    ...(extras.githubGitEndpoint
      ? { githubGitEndpoint: extras.githubGitEndpoint }
      : {}),
    ...(extras.githubApiEndpoint
      ? { githubApiEndpoint: extras.githubApiEndpoint }
      : {}),
    ...(extras.gitPushLimits ? { gitPushLimits: extras.gitPushLimits } : {}),
    ...(extras.gitPushDebug ? { gitPushDebug: extras.gitPushDebug } : {}),
    ...(extras.gitPushTimers ? { gitPushTimers: extras.gitPushTimers } : {}),
  });
  const edge = gateway.clients!;
  const registry = edge.registry;
  let web;
  try {
    web = ui
      ? await startGatewayWeb({
          config: ui,
          users: {
            signIn: (identity) => registry.signIn(identity),
            user: (id) => webUser(registry.user(id)),
          },
          accounts: webAccounts(edge.userOperations),
          integrations: webIntegrations(
            edge.userOperations,
            createGithubCheck({
              vault: { githubToken: gateway.githubToken },
            }),
          ),
          coder: {
            async call(userId, input, signal) {
              const answer = await edge.coderApi.call(userId, input, signal);
              if (answer.ok && answer.op === "status")
                throw new Error("Coder connection uses the integration port");
              return answer;
            },
          },
          clients: webClients(edge.userOperations),
          requests: webRequests(gateway.requests),
          tools: webTools(edge),
          ...(ui.mcpOAuth ? { mcp: webMcp(edge) } : {}),
          log: (line) => console.log(`[gateway] ${line}`),
          ...(options.bindHost ? { bindHost: options.bindHost } : {}),
          ...(extras.oidcTestOptions
            ? { oidcTestOptions: extras.oidcTestOptions }
            : {}),
          ...(extras.uiNow ? { now: extras.uiNow } : {}),
        })
      : undefined;
  } catch (err) {
    await gateway.close();
    throw err;
  }
  extras.log(
    `state ${stateDir}; loopback ${gateway.port}, model ${edge.modelPort}, client ${edge.clientPort}, enroll ${edge.enrollPort}${web ? `, ui ${web.port}` : ""}${vault ? `; vault ${vault.host}:${vault.port}` : ""}`,
  );
  let closing: Promise<void> | undefined;
  return {
    gateway,
    uiPort: web?.port,
    close() {
      closing ??= Promise.all([gateway.close(), web?.close()]).then(
        () => undefined,
      );
      return closing;
    },
  };
}
