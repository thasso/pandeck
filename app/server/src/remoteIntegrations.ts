/**
 * Client mode's integration credentials (Task-1397): Settings → Jira sends
 * the Atlassian email and API token to the gateway (`integrations.*` on
 * gateway client 1.0, through `gatewayClientLink.ts`), which checks it and
 * has its vault keep it. A gateway that signs in with Atlassian (Task-1411,
 * `connectWith: "oauth"`) takes no token: the user connects on its page, and
 * Settings only enables, tests and removes. This server keeps no token: only
 * the last status the gateway told, the site, email, which kind is stored and
 * how the gateway makes a new connection.
 *
 * From gateway client 1.14 (Task-1631, Task-1464) Settings → GitHub, Slack
 * and Google read the gateway's personal access token, Slack and Google
 * connection through the same port, on every check and never cached.
 * Since 1.15 (Task-1632) it also checks Forgejo, Context7 and Brave.
 */

import type {
  ForgejoGatewayStatus,
  GatewayCheckReason,
  GithubGatewayPatStatus,
  GoogleGatewayStatus,
  KeyedGatewayStatus,
  SlackGatewayStatus,
} from "@assistant/shared";

/** `integrations.set` and `integrations.status` answers, as the link decodes them. */
export interface IntegrationStatus {
  connected: boolean;
  /** How the stored credential was made. */
  kind?: "token" | "oauth";
  /** How the gateway makes a new connection; absent means an API token. */
  connectWith?: "token" | "oauth";
  site?: string;
  email?: string;
  displayName?: string;
  accountId?: string;
  problem?:
    | "vault_locked"
    | "vault_unavailable"
    | "invalid"
    | "rejected"
    | "unreachable"
    | "failed";
}

/** Why the gateway refused, as this server says it; never the gateway's text. */
const REFUSALS = {
  integration_invalid: "the site, email or API token is not valid.",
  integration_rejected: "Atlassian rejected the email and API token.",
  integration_unreachable:
    "Atlassian could not check the credential; try again.",
  vault_locked: "the gateway's vault is locked.",
  vault_unavailable:
    "the gateway's vault did not answer; check the Jira status.",
  tools_unavailable: "the credential gateway runs no integrations.",
  integration_busy:
    "another change to this credential is still running; try again.",
  integration_sign_in_required:
    "the gateway connects Jira only with Sign in with Atlassian on its page.",
  gateway_unavailable:
    "the credential gateway is unreachable; try again shortly.",
} as const;
export type IntegrationRefusalCode = keyof typeof REFUSALS;

export function isIntegrationRefusalCode(
  code: string,
): code is IntegrationRefusalCode {
  return Object.hasOwn(REFUSALS, code);
}

/** A refused integration call, by code; its text is fixed here. */
export class IntegrationRefusal extends Error {
  constructor(readonly code: IntegrationRefusalCode) {
    super(REFUSALS[code]);
  }
}

/**
 * A refusal code from the gateway, or none (no connection, a timeout, a
 * malformed answer), as the closed reason Settings words itself (Task-1631).
 * Every other code is `gateway_unavailable`; the gateway's text is never
 * kept.
 */
export function gatewayCheckReason(
  code: string | undefined,
): GatewayCheckReason {
  switch (code) {
    case "vault_locked":
      return "vault_locked";
    case "vault_unavailable":
      return "vault_unavailable";
    case "integration_unreachable":
      return "unreachable";
    case "integration_busy":
      return "busy";
    case "tools_unavailable":
      return "not_served";
    default:
      return "gateway_unavailable";
  }
}

/** The gateway's integration API, as the client link offers it. */
export interface RemoteIntegrationPort {
  set(input: {
    site: string;
    email: string;
    token: string;
  }): Promise<IntegrationStatus>;
  clear(): Promise<void>;
  status(check: boolean): Promise<IntegrationStatus>;
}

/**
 * The gateway's credential status as the client link offers it. Every read
 * is fresh and never throws: an older edge is `outdated`, every failure
 * `unavailable` with its closed reason.
 */
export interface RemoteGatewayStatusPort {
  /** The gateway's personal access token, with `check` tried at GitHub. */
  githubPat(check: boolean): Promise<GithubGatewayPatStatus>;
  slack(): Promise<SlackGatewayStatus>;
  google(): Promise<GoogleGatewayStatus>;
  forgejo(check: boolean): Promise<ForgejoGatewayStatus>;
  apiKey(
    service: "context7" | "brave",
    check: boolean,
  ): Promise<KeyedGatewayStatus>;
}

let statusPort: RemoteGatewayStatusPort | undefined;

/** Installs the client link's status port; answers its uninstall. */
export function installRemoteGatewayStatusPort(
  next: RemoteGatewayStatusPort,
): () => void {
  statusPort = next;
  return () => {
    if (statusPort === next) statusPort = undefined;
  };
}

/** The installed status port, in client mode only. */
export function remoteGatewayStatusPort(): RemoteGatewayStatusPort | undefined {
  return statusPort;
}

/** The answer when client mode has no status port to ask. */
export const GATEWAY_STATUS_UNAVAILABLE = {
  state: "unavailable",
  reason: "gateway_unavailable",
} as const;

/** The Settings test result for a keyed service once the edge answers status. */
export function keyedGatewayTestResult(
  service: "context7" | "brave",
  status: Exclude<KeyedGatewayStatus, { state: "outdated" }>,
): { ok: boolean; message: string } {
  const name = service === "context7" ? "Context7" : "Brave Search";
  switch (status.state) {
    case "connected":
      return { ok: true, message: `The gateway's ${name} API key is valid.` };
    case "absent":
      return { ok: false, message: `No ${name} API key on your gateway.` };
    case "problem":
      return {
        ok: false,
        message:
          status.problem === "rejected"
            ? `${name} no longer accepts the API key on your gateway.`
            : `The ${name} API key on your gateway must be entered again.`,
      };
    case "off":
      return { ok: false, message: `Your gateway does not serve ${name}.` };
    case "unavailable":
      return { ok: false, message: "Could not check your gateway." };
  }
}

/** What Settings shows of the gateway's Atlassian credential. */
export interface AtlassianStatus {
  /** A credential is stored on the gateway. */
  stored: boolean;
  /** How the stored credential was made. */
  kind?: "token" | "oauth";
  /** How the gateway makes a new connection, as it last said. */
  connectWith?: "token" | "oauth";
  site?: string;
  email?: string;
}

let port: RemoteIntegrationPort | undefined;
let installation: object | undefined;
let last: AtlassianStatus = { stored: false };

/** Installs the client link's port; answers its uninstall. */
export function installRemoteIntegrationPort(
  next: RemoteIntegrationPort,
): () => void {
  const owner = {};
  installation = owner;
  port = next;
  revision++;
  refresh = undefined;
  refreshedAt = -Infinity;
  last = { stored: false };
  return () => {
    if (installation !== owner) return;
    installation = undefined;
    port = undefined;
    revision++;
    refresh = undefined;
    last = { stored: false };
  };
}

/** The installed port, in client mode only. */
export function remoteIntegrationPort(): RemoteIntegrationPort | undefined {
  return port;
}

interface StatusFlight {
  forced: boolean;
  done: Promise<void>;
  wait: Promise<void>;
}
let refresh: StatusFlight | undefined;
let refreshedAt = -Infinity;
// Cache writes/invalidations fence responses that began before them.
let revision = 0;

function boundedStatusWait(done: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5_000);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

/** One physical status read at a time; forcing queues a fresh read and fences the old answer. */
export function requestAtlassianStatusRefresh(
  options: { force?: boolean } = {},
): Promise<void> {
  if (options.force) revision++;
  if (refresh) {
    if (!options.force) return refresh.wait;
    refresh.forced = true;
    // The original wait may already have timed out. Bound this caller afresh.
    refresh.wait = boundedStatusWait(refresh.done);
    return refresh.wait;
  }
  const current = port;
  if (!current || (!options.force && Date.now() - refreshedAt < 60_000))
    return Promise.resolve();
  const flight: StatusFlight = {
    forced: false,
    done: Promise.resolve(),
    wait: Promise.resolve(),
  };
  refresh = flight;
  flight.done = (async () => {
    do {
      flight.forced = false;
      const startedAtRevision = revision;
      refreshedAt = Date.now();
      try {
        const status = await current.status(false);
        if (refresh === flight && revision === startedAtRevision)
          rememberAtlassianStatus(status);
      } catch {
        /* A status failure keeps the invalidated/not-ready cache. */
      }
    } while (refresh === flight && flight.forced);
    if (refresh === flight) refresh = undefined;
  })();
  flight.wait = boundedStatusWait(flight.done);
  return flight.wait;
}

/** Fence an asynchronous Settings/connect response against newer cache changes or port lifetimes. */
export function atlassianStatusReceiver(): (status: IntegrationStatus) => void {
  const expectedRevision = revision;
  const current = port;
  return (status) => {
    if (port === current && revision === expectedRevision)
      rememberAtlassianStatus(status);
  };
}

export function lastAtlassianStatus(): AtlassianStatus {
  return { ...last };
}

/**
 * Records what the gateway answered. A credential is stored when the answer
 * names a site or a kind: a refused OAuth record names no site.
 */
export function rememberAtlassianStatus(status: IntegrationStatus): void {
  revision++;
  last = {
    stored: status.site !== undefined || status.kind !== undefined,
    ...(status.kind !== undefined ? { kind: status.kind } : {}),
    ...(status.connectWith !== undefined
      ? { connectWith: status.connectWith }
      : {}),
    ...(status.site !== undefined ? { site: status.site } : {}),
    ...(status.email !== undefined ? { email: status.email } : {}),
  };
}

/**
 * After a clear: nothing is stored, and the gateway still makes a new
 * connection as it last said until a later answer says otherwise.
 */
export function forgetAtlassianStatus(): void {
  revision++;
  last = {
    stored: false,
    ...(last.connectWith !== undefined
      ? { connectWith: last.connectWith }
      : {}),
  };
}
