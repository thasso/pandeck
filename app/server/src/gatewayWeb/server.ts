/**
 * The gateway's own browser listener (Task-1402, `docs/workers.md` "The
 * gateway's sign-in and UI"): HTTPS with the deployment's certificate, OIDC
 * sign-in, in-memory sessions, `/api/me`, the user's accounts and logins
 * (`/api/accounts*`, `/api/logins*`, over the injected `GatewayWebAccounts`),
 * the Atlassian credential (`/api/integrations/*`, `GatewayWebIntegrations`;
 * with an Atlassian OAuth client, "Sign in with Atlassian": a POST start
 * answering the authorize URL and `/auth/atlassian/callback`, Task-1411), the
 * Slack record (with `slack.clientId`, "Sign in with Slack" the same way,
 * `/auth/slack/callback`, its status and clear; Task-1453; or, with
 * `slack.userTokens` instead, the user's pasted Slack user token: its
 * status, `POST /api/integrations/slack/token` and clear, Task-1620), the
 * GitHub record
 * (with `github.clientId`, "Connect GitHub" the same way,
 * `/auth/github/callback`, its status, clear and a repository check that
 * answers a read token's expiry, never the token; Task-1445), the user's
 * GitHub personal access token (with `githubPersonalTokens`, its status,
 * set, check and clear under `/api/integrations/github-pat`, else 404;
 * Task-1566), the Google record (with `google.clientId`, "Connect Google"
 * the same way, `/auth/google/callback`, its status with the granted areas,
 * and clear; Task-1573), the user's Forgejo access token for the page
 * config's instance (with `forgejo.baseUrl`, its status, set, check and
 * clear under `/api/integrations/forgejo`, else 404; Task-1607), the
 * user's Context7 and Brave Search API keys (with the `context7` and
 * `braveSearch` switches, their status, set, check and clear under
 * `/api/integrations/context7` and `/api/integrations/brave`, else 404;
 * Task-1609), the user's Tempo API token (likewise with the `tempo` switch
 * under `/api/integrations/tempo`, Task-1608), clients and MCP tokens (`/api/clients*`, `GatewayWebClients`), the user's
 * clients' requests (`GET /api/requests`, `GatewayWebRequests`), the user's
 * tool exposure policy (with `tools`, `GET /api/tools` and `POST
 * /api/tools/set`, else 404; Task-1551), machines'
 * enrollment requests (`/api/enrollments/*`, Task-1410: looked up and decided
 * by user code under a per-user and global budget, `enrollmentBudget.ts`) and
 * the gateway page's built files. An enrollment code or MCP token is only in
 * the answer that creates it; no integration token is in any answer.
 *
 * A session is the actor of the logins it starts: it alone reads, feeds and
 * cancels them, and when it ends (sign-out, expiry, eviction) they are
 * cancelled. Expired sessions are swept on every request and every 60 s.
 *
 * The user comes only from the session, the session only from a validated
 * callback, the integration callbacks included. Mutations need `Origin` equal
 * to the public origin and the `x-gateway-ui: 1` header. Refusals and log
 * lines are fixed: no email, code, state, nonce, verifier, token, cookie,
 * secret, provider text, workspace name or query reaches either, nor a
 * redirect the gateway sends back to itself. An integration connect's state
 * appears only in the `authorizeUrl` of its start's answer; a checked
 * repository's names only in the check's own successful answer.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import { join } from "node:path";
import {
  GATEWAY_UI_CSRF_HEADER,
  type GatewayUiAccounts,
  type GatewayUiAtlassian,
  type GatewayUiAtlassianConnectCode,
  type GatewayUiAtlassianConnectStart,
  type GatewayUiAtlassianPreset,
  type GatewayUiClients,
  type GatewayUiCompatSave,
  type GatewayUiCompatTest,
  type GatewayUiCoderConnection,
  type GatewayUiEnrollmentCode,
  type GatewayUiEnrollmentRequest,
  type GatewayUiError,
  type GatewayUiForgejo,
  type GatewayUiApiKey,
  type GatewayUiGithub,
  type GatewayUiGithubCheck,
  type GatewayUiGithubConnectCode,
  type GatewayUiGithubPat,
  type GatewayUiGoogle,
  type GatewayUiGoogleConnectCode,
  type GatewayUiLogin,
  type GatewayUiLoginStart,
  type GatewayUiMcpToken,
  type GatewayUiMe,
  type GatewayUiPandeck,
  type GatewayUiPandeckStep,
  type GatewayUiRequests,
  type GatewayUiSigninCode,
  type GatewayUiSlack,
  type GatewayUiTools,
  type GatewayUiSlackConnectCode,
  decodeGatewayUiAccounts,
  decodeGatewayUiCompatSaveRequest,
  decodeGatewayUiCompatTestRequest,
  decodeGatewayUiCoderConnection,
  decodeGatewayUiForgejo,
  decodeGatewayUiApiKey,
  decodeGatewayUiApiKeySetRequest,
  decodeGatewayUiForgejoSetRequest,
  decodeGatewayUiGithubCheckRequest,
  decodeGatewayUiGithubPatSetRequest,
  decodeGatewayUiPandeckOpenRequest,
  decodeGatewayUiSlack,
  decodeGatewayUiSlackTokenSetRequest,
  decodeGatewayUiToolSet,
  gatewayUiGoogleAreas,
  isGatewayUiDisplayText,
  isGatewayUiGithubLogin,
} from "@assistant/shared/gatewayUi";
import { contentTypeFor } from "../webStatic.ts";
import {
  AccountsRefusal,
  browserLogin,
  decodeAccountRequest,
  decodeCursor,
  decodeInputRequest,
  decodeLoginRequest,
  decodeStartRequest,
  isRecord,
  parseJson,
  type AccountsRefusalCode,
  type GatewayWebAccounts,
  type GatewayWebActor,
} from "./accounts.ts";
import {
  ClientsRefusal,
  decodeClientRequest,
  decodeCodeRequest,
  decodeEnrollmentDecision,
  decodeEnrollmentLookup,
  type GatewayWebClients,
} from "./clients.ts";
import {
  CODER_PATH,
  CODER_CONNECTION_PATH,
  coderBodyLimit,
  coderWorkspaceReply,
  isCoderPath,
  type CoderPageReply,
  type GatewayWebCoder,
} from "./coder.ts";
import { EnrollmentBudget } from "./enrollmentBudget.ts";
import { decodeRequestsQuery, type GatewayWebRequests } from "./requests.ts";
import { ToolsRefusal, type GatewayWebTools } from "./tools.ts";
import {
  createMcpOAuth,
  MCP_API_BODY_BYTES,
  type GatewayWebMcp,
  isTransferTarget,
  type TransferTiming,
} from "./mcpOAuth.ts";
import { admittedEmail, type GatewayWebConfig } from "./config.ts";
import {
  atlassianAuthorizeUrl,
  decodeAtlassianSet,
  githubAuthorizeUrl,
  googleAuthorizeUrl,
  IntegrationsRefusal,
  slackAuthorizeUrl,
  type GatewayWebIntegrations,
  type IntegrationsRefusalCode,
} from "./integrations.ts";
import {
  createOidcClient,
  OidcFailure,
  type AuthorizationRequest,
  type OidcTestOptions,
} from "./oidc.ts";
import {
  ABSOLUTE_MS,
  PENDING_TTL_MS,
  PendingRedirects,
  Sessions,
  type SessionRef,
} from "./sessions.ts";
import type { GatewayWebUsers } from "./users.ts";
import { createPandeckLauncher, PandeckRefusal } from "./pandeck.ts";

const SESSION_COOKIE = "__Host-pgw_session";
const SIGNIN_COOKIE = "__Host-pgw_signin";
/** Binds a "Sign in with Atlassian" start to its browser (Task-1411). */
const ATLASSIAN_COOKIE = "__Host-pgw_atlassian";
const ATLASSIAN_CONNECT_PATH = "/api/integrations/atlassian/connect";
const ATLASSIAN_CALLBACK_PATH = "/auth/atlassian/callback";
/** Binds a "Sign in with Slack" start to its browser (Task-1453). */
const SLACK_COOKIE = "__Host-pgw_slack";
const SLACK_CONNECT_PATH = "/api/integrations/slack/connect";
const SLACK_CALLBACK_PATH = "/auth/slack/callback";
/** Binds a "Connect GitHub" start to its browser (Task-1445). */
const GITHUB_COOKIE = "__Host-pgw_github";
const GITHUB_CONNECT_PATH = "/api/integrations/github/connect";
const GITHUB_CALLBACK_PATH = "/auth/github/callback";
const GITHUB_CHECK_PATH = "/api/integrations/github/check";
const GITHUB_PAT_PATH = "/api/integrations/github-pat";
const FORGEJO_PATH = "/api/integrations/forgejo";
/** Each keyed service's routes (Task-1609), by its integration name. */
const API_KEY_PATHS = {
  context7: "/api/integrations/context7",
  brave: "/api/integrations/brave",
  tempo: "/api/integrations/tempo",
} as const;
const SLACK_TOKEN_PATH = "/api/integrations/slack/token";
/** Binds a "Connect Google" start to its browser (Task-1573). */
const GOOGLE_COOKIE = "__Host-pgw_google";
const GOOGLE_CONNECT_PATH = "/api/integrations/google/connect";
const GOOGLE_CALLBACK_PATH = "/auth/google/callback";
/**
 * A provider's authorization code, printable ASCII only. Atlassian's grows with
 * the scopes granted (2,581 characters for the 29-scope list), so the bound is
 * the vault's token bound.
 */
const AUTHORIZATION_CODE = /^[\x21-\x7e]{1,8192}$/;
const MAX_CONNECTIONS = 64;
const MAX_BODY_BYTES = 1_024;
/** Claude's pasted code: up to 8,192 characters, JSON-quoted. */
const MAX_INPUT_BODY_BYTES = 16 * 1_024;
const INPUT_PATH = "/api/logins/input";
/** A parser-valid Atlassian credential exceeds 1 KiB once JSON-escaped. */
const MAX_ATLASSIAN_BODY_BYTES = 4 * 1_024;
const ATLASSIAN_SET_PATH = "/api/integrations/atlassian/set";
/**
 * A compatible save's body as the page's `JSON.stringify` sends it: a key of
 * 8,192 characters all escaped (16,384 bytes), a 2,048-byte URL all escaped
 * (4,096), a 200-character name of `\u00XX` escapes (1,200), the rest under
 * 300. A body padded or escaped otherwise may not fit; the page never sends
 * one.
 */
const MAX_COMPAT_BODY_BYTES = 24 * 1_024;
const COMPAT_SAVE_PATH = "/api/accounts/compat/save";
const COMPAT_TEST_PATH = "/api/accounts/compat/test";
/**
 * A discovery's page wait: its 15 s collector, a 20 s remote vault read and
 * 5 s to answer (Task-1617 PR2).
 */
const COMPAT_TEST_WAIT_MS = 40_000;
const COMPAT_TEST_IDLE_MS = 45_000;
/** An account id a log line may name: the edge's profile id shape. */
const LOGGED_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SWEEP_MS = 60_000;
/** An idle socket is destroyed after this. */
const IDLE_MS = 10_000;
/** A request's headers must arrive within this (U8). */
const HEADERS_MS = 5_000;
/** Then its body, from the `request` event, per message (U8, D11). */
const BODY_MS = 5_000;
/** The finite backstop only an admitted `/mcp` upload reaches (D11). */
const REQUEST_MS = 300_000;
/** Allow a set's 15 s check and 10 s remote write, with room to answer. */
const INTEGRATION_WAIT_MS = 27_000;
const INTEGRATION_IDLE_MS = 30_000;
/** Above the 30 s remote connect wait, below the callback socket watchdog. */
const CONNECT_WAIT_MS = 35_000;
const CONNECT_IDLE_MS = 40_000;
/** Past the edge's Atlassian status (35 s) and connect (45 s) waits. */
const ATLASSIAN_STATUS_IDLE_MS = 40_000;
const ATLASSIAN_CONNECT_IDLE_MS = 50_000;

const ACCOUNTS_STATUS: Record<AccountsRefusalCode, number> = {
  unknown_account: 404,
  unknown_login: 404,
  login_unavailable: 503,
  bad_request: 400,
  compat_invalid_url: 400,
  compat_invalid_key: 400,
  compat_stale: 409,
  limit_reached: 409,
  integration_busy: 409,
  vault_locked: 503,
  vault_unavailable: 503,
  // An endpoint's verdict is never 401 or 403, which mean the page's own.
  compat_rejected: 422,
  compat_invalid_models: 422,
  compat_credential_echo: 422,
  compat_key_missing: 422,
  compat_unreachable: 502,
  compat_tls: 502,
  compat_not_found: 502,
  compat_failed: 502,
  compat_timeout: 502,
};

const INTEGRATION_STATUS: Record<IntegrationsRefusalCode, number> = {
  integration_invalid: 400,
  integration_rejected: 422,
  integration_unreachable: 502,
  vault_locked: 503,
  vault_unavailable: 503,
  tools_unavailable: 503,
  integration_busy: 409,
  integration_sign_in_required: 409,
  integration_site_missing: 422,
  integration_site_ambiguous: 422,
  integration_not_configured: 503,
  integration_team_mismatch: 422,
  integration_account_mismatch: 422,
  integration_denied: 403,
  github_pat_other_user: 409,
  github_identity_unproven: 409,
  vault_unsealed: 503,
  coder_not_configured: 404,
  coder_forbidden: 403,
};

/** A connect refusal as the callback's `?atlassian=` code. */
const ATLASSIAN_CONNECT_CODE: Partial<
  Record<IntegrationsRefusalCode, GatewayUiAtlassianConnectCode>
> = {
  integration_rejected: "rejected",
  integration_unreachable: "unreachable",
  integration_site_missing: "site_missing",
  integration_site_ambiguous: "site_ambiguous",
  integration_not_configured: "not_configured",
  vault_locked: "vault_locked",
  vault_unavailable: "vault_unavailable",
  integration_busy: "busy",
  tools_unavailable: "tools_unavailable",
};

/** A connect refusal as the callback's `?slack=` code. */
const SLACK_CONNECT_CODE: Partial<
  Record<IntegrationsRefusalCode, GatewayUiSlackConnectCode>
> = {
  integration_rejected: "rejected",
  integration_unreachable: "unreachable",
  integration_team_mismatch: "team_mismatch",
  integration_not_configured: "not_configured",
  vault_locked: "vault_locked",
  vault_unavailable: "vault_unavailable",
  integration_busy: "busy",
  tools_unavailable: "tools_unavailable",
};

/** A connect refusal as the callback's `?github=` code. */
const GITHUB_CONNECT_CODE: Partial<
  Record<IntegrationsRefusalCode, GatewayUiGithubConnectCode>
> = {
  integration_rejected: "rejected",
  integration_unreachable: "unreachable",
  integration_not_configured: "not_configured",
  vault_locked: "vault_locked",
  vault_unavailable: "vault_unavailable",
  integration_busy: "busy",
};

/**
 * A connect refusal as the callback's `?google=` code: Google or the vault
 * not reached, and the vault locked, read as `unavailable`; anything else
 * (Google refusing the code or the account check, a busy slot) is `failed`.
 */
const GOOGLE_CONNECT_CODE: Partial<
  Record<IntegrationsRefusalCode, GatewayUiGoogleConnectCode>
> = {
  integration_account_mismatch: "account_mismatch",
  integration_not_configured: "not_configured",
  integration_unreachable: "unavailable",
  vault_locked: "unavailable",
  vault_unavailable: "unavailable",
};

/** The callback codes every provider's sign-in answers itself. */
type SignInCode = "signed_out" | "expired" | "failed" | "denied";

/**
 * One provider's "Sign in with …" (Task-1411, Task-1453, Task-1445): its pending cookie,
 * callback path and `?<queryKey>=` codes, the authorize URL for a state, and
 * the connect the callback's code goes to. Each gets its own pending table.
 */
interface OAuthSignIn<Code extends string> {
  /** As log lines name it: `ui <name> connect: …`. */
  name: "atlassian" | "slack" | "github" | "google";
  cookie: string;
  callbackPath: string;
  queryKey: "atlassian" | "slack" | "github" | "google";
  /** A connect refusal as a callback code; anything else is `failed`. */
  codes: Partial<Record<IntegrationsRefusalCode, Code>>;
  /** `userId` is the session's, for a hint the edge holds about the user. */
  authorizeUrl(state: string, redirectUri: string, userId: string): string;
  connect(userId: string, code: string, redirectUri: string): Promise<unknown>;
}

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export interface GatewayWebOptions {
  config: GatewayWebConfig;
  users: GatewayWebUsers;
  accounts: GatewayWebAccounts;
  integrations: GatewayWebIntegrations;
  coder?: GatewayWebCoder;
  clients: GatewayWebClients;
  requests: GatewayWebRequests;
  /** The tool exposure policy (Task-1551); without it `/api/tools*` is 404. */
  tools?: GatewayWebTools;
  /**
   * Direct `/mcp` connections (`mcpOAuth.ts`), given only with the config's
   * `mcpOAuth`; without it `/mcp`, `/oauth/*`, the discovery documents and
   * `/api/mcp/*` are 404.
   */
  mcp?: GatewayWebMcp;
  log: (line: string) => void;
  /** Where the port binds; `127.0.0.1` unless given. */
  bindHost?: string;
  now?: () => number;
  /** Tests only; never read from the config file. */
  oidcTestOptions?: OidcTestOptions;
  /** Tests only, as `oidcTestOptions`: the fetch that reaches Coder. */
  pandeckFetch?: typeof fetch;
  /**
   * Tests only, as `oidcTestOptions`: shorter socket idle bounds, and `wait`
   * for the page's wait on a vault-bound operation, `discover` for its
   * wait on a model discovery.
   */
  testIdleMs?: {
    idle: number;
    integration: number;
    connect?: number;
    wait?: number;
    discover?: number;
  };
  /**
   * Tests only, as `oidcTestOptions`: shorter request bounds (U8, D11) and
   * how often the runtime checks the header and request ones.
   */
  testRequestMs?: {
    headers: number;
    body: number;
    request: number;
    check: number;
  };
}

export interface RunningGatewayWeb {
  readonly port: number;
  close(): Promise<void>;
}

interface StaticFile {
  body: Buffer;
  type: string;
  cache: string;
}

/**
 * `gateway.html` and the files directly in `assets/`, read once at start.
 * Nothing from a request is ever joined into a path.
 */
function staticFiles(distDir: string): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  files.set("/", {
    body: readFileSync(join(distDir, "gateway.html")),
    type: contentTypeFor("gateway.html"),
    cache: "no-cache",
  });
  let assets: string[] = [];
  try {
    assets = readdirSync(join(distDir, "assets"), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    // A build without assets serves the page alone.
  }
  for (const name of assets)
    files.set(`/assets/${name}`, {
      body: readFileSync(join(distDir, "assets", name)),
      type: contentTypeFor(name),
      cache: "public, max-age=31536000, immutable",
    });
  return files;
}

function cookieOf(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

function cookie(name: string, value: string, maxAgeS: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}`;
}

/**
 * Reads a body of at most `limit` bytes; undefined when larger. The limit is
 * the route's, decided from method and path before any byte is read.
 */
function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    if (Number(req.headers["content-length"] ?? 0) > limit)
      return resolve(undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        resolve(undefined);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(undefined));
  });
}

/** What `handle` gets of a request's body bound (D11). */
interface BodyBound extends TransferTiming {
  /** The route closes the socket itself after an early reply, with grace. */
  keepGrace(): void;
}

/**
 * The page's per-message body bound (U8, D11), armed at the `request`
 * event: the socket is destroyed unless the request completes within
 * `bodyMs`. Only completion, the socket's close or an admitted upload
 * (`admitLongBody`) clears it. A reply written while the body is still
 * arriving says `connection: close` before its headers are committed, and
 * the socket goes at `finish` unless the request completed meanwhile or
 * the route keeps its own grace (direct `/mcp`'s 413, upload refusals).
 */
function boundBody(
  req: IncomingMessage,
  res: ServerResponse,
  bodyMs: number,
): BodyBound {
  const socket = req.socket;
  let grace = false;
  // A message without Transfer-Encoding whose Content-Length is absent or
  // exactly "0" is complete at arrival; any other framing takes the
  // stricter bodied path. `req.complete` alone is not enough: Bun leaves it
  // false on an unread body-less request until the response finishes, so
  // a slow answer would be cut and keep-alive closed.
  const length = req.headers["content-length"];
  const bodyless =
    req.headers["transfer-encoding"] === undefined &&
    (length === undefined || length === "0");
  const complete = (): boolean => bodyless || req.complete;
  const timer = setTimeout(() => socket.destroy(), bodyMs);
  const clear = (): void => {
    clearTimeout(timer);
    socket.off("close", clear);
  };
  const settle = (): void => {
    if (complete()) clear();
  };
  socket.once("close", clear);
  req.once("end", settle);
  req.once("close", settle);
  // A body already received completes in the parse that emitted `request`,
  // and an unread one never emits `end`: look once that parse is done.
  if (bodyless) clear();
  else setImmediate(settle);
  const writeHead = res.writeHead;
  res.writeHead = ((...args: unknown[]) => {
    if (!complete() && !res.headersSent) res.setHeader("connection", "close");
    return Reflect.apply(writeHead, res, args) as ServerResponse;
  }) as ServerResponse["writeHead"];
  res.once("finish", () => {
    if (complete()) clear();
    else if (!grace) socket.destroy();
  });
  return {
    admitLongBody: clear,
    keepGrace: () => {
      grace = true;
    },
  };
}

export async function startGatewayWeb(
  options: GatewayWebOptions,
): Promise<RunningGatewayWeb> {
  const {
    config,
    users,
    accounts,
    integrations,
    clients,
    requests,
    tools,
    mcp,
    log,
  } = options;
  const idleMs = options.testIdleMs?.idle ?? IDLE_MS;
  const integrationIdleMs =
    options.testIdleMs?.integration ?? INTEGRATION_IDLE_MS;
  const connectIdleMs = options.testIdleMs?.connect ?? CONNECT_IDLE_MS;
  const integrationWaitMs = options.testIdleMs?.wait ?? INTEGRATION_WAIT_MS;
  const discoverWaitMs = options.testIdleMs?.discover ?? COMPAT_TEST_WAIT_MS;
  // Bound the page's wait outside the adapter. A timeout does not cancel a
  // vault request or exit the user operation that owns its mutation slot.
  const waitOnVault = async <T>(
    req: IncomingMessage,
    run: () => Promise<T>,
    socketIdleMs: number,
    waitMs?: number,
  ): Promise<T> => {
    req.socket.setTimeout(socketIdleMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = run();
      // Atlassian status and callback already have their own caller bounds.
      if (waitMs === undefined) return await answer;
      return await Promise.race([
        answer,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new IntegrationsRefusal("vault_unavailable")),
            waitMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      req.socket.setTimeout(idleMs);
    }
  };
  const now = options.now ?? Date.now;
  const files = staticFiles(config.distDir);
  const enrollmentBudget = new EnrollmentBudget(now);
  const pending = new PendingRedirects<AuthorizationRequest>(now);
  // A session that leaves the table, however, ends its logins.
  const sessions = new Sessions(now, (actorId) => {
    try {
      accounts.endActor(actorId);
    } catch {
      log("ui session end: login cancel failed");
    }
  });
  const oidc = createOidcClient({
    ...config.oidc,
    redirectUri: `${config.publicOrigin}/auth/callback`,
    now,
    ...(options.oidcTestOptions ? { test: options.oidcTestOptions } : {}),
  });

  const send = (
    res: ServerResponse,
    status: number,
    headers: Record<string, string | string[]> = {},
    body?: string | Buffer,
  ): void => {
    res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
    res.end(body);
  };
  const json = (
    res: ServerResponse,
    status: number,
    value:
      | GatewayUiMe
      | GatewayUiAtlassianConnectStart
      | GatewayUiError
      | GatewayUiAccounts
      | GatewayUiCompatSave
      | GatewayUiCompatTest
      | GatewayUiLoginStart
      | GatewayUiLogin
      | GatewayUiAtlassian
      | GatewayUiClients
      | GatewayUiEnrollmentCode
      | GatewayUiEnrollmentRequest
      | GatewayUiMcpToken
      | GatewayUiRequests
      | GatewayUiSlack
      | GatewayUiGithub
      | GatewayUiGithubPat
      | GatewayUiForgejo
      | GatewayUiApiKey
      | GatewayUiGithubCheck
      | GatewayUiTools
      | GatewayUiCoderConnection
      | CoderPageReply
      | GatewayUiPandeck,
    headers: Record<string, string> = {},
  ): void =>
    send(
      res,
      status,
      {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...headers,
      },
      JSON.stringify(value),
    );
  const text = (res: ServerResponse, status: number, body: string): void =>
    send(res, status, { "content-type": "text/plain; charset=utf-8" }, body);
  const mcpOAuth = mcp
    ? createMcpOAuth({
        publicOrigin: config.publicOrigin,
        port: mcp,
        send,
        log,
        now,
        idleMs,
      })
    : undefined;
  /** Back to the page; the sign-in cookie cleared, a session cookie set. */
  const toPage = (
    res: ServerResponse,
    outcome: { signin: GatewayUiSigninCode } | { session: string },
  ): void =>
    send(res, 303, {
      location: "signin" in outcome ? `/?signin=${outcome.signin}` : "/",
      "cache-control": "no-store",
      "set-cookie": [
        cookie(SIGNIN_COOKIE, "", 0),
        ...("session" in outcome
          ? [cookie(SESSION_COOKIE, outcome.session, ABSOLUTE_MS / 1000)]
          : []),
      ],
    });

  const login = async (res: ServerResponse): Promise<void> => {
    let begun;
    try {
      begun = await oidc.begin();
    } catch (err) {
      log(
        `ui sign-in: failed (${err instanceof OidcFailure ? err.stage : "discovery"})`,
      );
      return toPage(res, { signin: "failed" });
    }
    const signinId = pending.add(begun.request.state, begun.request);
    if (signinId === undefined) return toPage(res, { signin: "busy" });
    send(res, 302, {
      location: begun.url.href,
      "cache-control": "no-store",
      "set-cookie": cookie(SIGNIN_COOKIE, signinId, PENDING_TTL_MS / 1000),
    });
  };

  const callback = async (
    req: IncomingMessage,
    url: URL,
    res: ServerResponse,
  ): Promise<void> => {
    const taken = pending.take(
      url.searchParams.get("state"),
      cookieOf(req, SIGNIN_COOKIE),
    );
    if (taken.kind === "expired") return toPage(res, { signin: "expired" });
    if (taken.kind === "failed") {
      log("ui sign-in: failed (state)");
      return toPage(res, { signin: "failed" });
    }
    let claims: Record<string, unknown>;
    try {
      claims = await oidc.finish(url, taken.value);
    } catch (err) {
      log(
        `ui sign-in: failed (${err instanceof OidcFailure ? err.stage : "exchange"})`,
      );
      return toPage(res, { signin: "failed" });
    }
    // The allow rule runs before the registry sees the identity.
    const email = admittedEmail(config.allow, claims);
    if (email === undefined) {
      log("ui sign-in: denied");
      return toPage(res, { signin: "denied" });
    }
    if (sessions.full()) return toPage(res, { signin: "busy" });
    let signedIn: ReturnType<GatewayWebUsers["signIn"]>;
    try {
      signedIn = users.signIn({
        issuer: claims.iss as string,
        subject: claims.sub as string,
        email,
      });
    } catch {
      log("ui sign-in: failed (registry)");
      return toPage(res, { signin: "failed" });
    }
    const session = sessions.create(signedIn.userId);
    if (session === undefined) return toPage(res, { signin: "busy" });
    log(`ui sign-in: ok user=${signedIn.userId} (${signedIn.outcome})`);
    toPage(res, { session });
  };

  /**
   * One provider's sign-in, with its own pending table, so a state is only
   * ever taken by the callback of the provider that issued it.
   */
  const oauthSignIn = <Code extends string>(provider: OAuthSignIn<Code>) => {
    /** Starts, each bound to the user who started it. */
    const pendingConnects = new PendingRedirects<{ userId: string }>(now);
    const redirectUri = `${config.publicOrigin}${provider.callbackPath}`;
    /**
     * Back to the page after the provider's redirect: `/` on success, else a
     * fixed `?<queryKey>=` code; the pending cookie cleared either way.
     */
    const toPageFor = (res: ServerResponse, code?: Code | SignInCode): void =>
      send(res, 303, {
        location: code === undefined ? "/" : `/?${provider.queryKey}=${code}`,
        "cache-control": "no-store",
        "set-cookie": cookie(provider.cookie, "", 0),
      });
    return {
      /**
       * `POST <connect path>`, behind the session and the mutation gate: a
       * fresh state bound to this browser's new pending cookie and to the
       * session's user, answered only inside the authorize URL.
       */
      start: (userId: string, res: ServerResponse): void => {
        const state = randomBytes(32).toString("base64url");
        const cookieId = pendingConnects.add(state, { userId });
        if (cookieId === undefined) {
          log(`ui ${provider.name} connect: refused, busy user=${userId}`);
          return json(res, 503, { error: "unavailable" });
        }
        log(`ui ${provider.name} connect: started user=${userId}`);
        json(
          res,
          200,
          { authorizeUrl: provider.authorizeUrl(state, redirectUri, userId) },
          {
            "set-cookie": cookie(
              provider.cookie,
              cookieId,
              PENDING_TTL_MS / 1000,
            ),
          },
        );
      },
      /**
       * `GET <callback path>`: the state is taken (one use) before anything
       * else, then the session, the pending cookie and the user are checked;
       * only then does the code go to the vault, under the longer connect
       * bound. The provider's `error` text is never read past its code.
       */
      callback: async (
        req: IncomingMessage,
        url: URL,
        res: ServerResponse,
      ): Promise<void> => {
        const taken = pendingConnects.take(
          url.searchParams.get("state"),
          cookieOf(req, provider.cookie),
        );
        const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
        const failed = (code: Code | SignInCode, reason: string = code) => {
          log(
            `ui ${provider.name} connect: failed (${reason})${session ? ` user=${session.userId}` : ""}`,
          );
          toPageFor(res, code);
        };
        if (!session) return failed("signed_out");
        if (taken.kind === "expired") return failed("expired");
        if (taken.kind === "failed" || taken.value.userId !== session.userId)
          return failed("failed", "state");
        const error = url.searchParams.get("error");
        if (error !== null)
          return failed(error === "access_denied" ? "denied" : "failed");
        const code = url.searchParams.get("code");
        if (code === null || !AUTHORIZATION_CODE.test(code))
          return failed("failed");
        const atlassian = provider.name === "atlassian";
        try {
          await waitOnVault(
            req,
            () => provider.connect(session.userId, code, redirectUri),
            atlassian
              ? (options.testIdleMs?.connect ?? ATLASSIAN_CONNECT_IDLE_MS)
              : connectIdleMs,
            atlassian ? undefined : CONNECT_WAIT_MS,
          );
        } catch (err) {
          return failed(
            (err instanceof IntegrationsRefusal
              ? provider.codes[err.code]
              : undefined) ?? "failed",
          );
        }
        log(`ui ${provider.name} connect: ok user=${session.userId}`);
        toPageFor(res);
      },
    };
  };

  const atlassianClientId = config.atlassian?.clientId;
  /** "Sign in with Atlassian" (Task-1411): with an Atlassian OAuth client. */
  const atlassianSignIn =
    atlassianClientId === undefined
      ? undefined
      : oauthSignIn({
          name: "atlassian",
          cookie: ATLASSIAN_COOKIE,
          callbackPath: ATLASSIAN_CALLBACK_PATH,
          queryKey: "atlassian",
          codes: ATLASSIAN_CONNECT_CODE,
          authorizeUrl: (state, redirectUri) =>
            atlassianAuthorizeUrl({
              clientId: atlassianClientId,
              scopes: config.atlassian?.scopes ?? [],
              redirectUri,
              state,
            }),
          connect: (userId, code, redirectUri) => {
            const site = config.atlassian?.site;
            return integrations.connect(userId, {
              code,
              redirectUri,
              ...(site !== undefined ? { site } : {}),
            });
          },
        });
  const slack = config.slack;
  const slackClientId = slack?.clientId;
  /**
   * The "Slack user token" form (Task-1620): with `slack.userTokens`, which
   * the config refuses beside `slack.clientId`, so never with the sign-in.
   */
  const slackPaste = slack?.userTokens === true;
  /**
   * "Sign in with Slack" (Task-1453): with `slack.clientId`. The `team` hint
   * and the connect's `team` come only from the deployment's config.
   */
  const slackSignIn =
    slack === undefined || slackClientId === undefined
      ? undefined
      : oauthSignIn({
          name: "slack",
          cookie: SLACK_COOKIE,
          callbackPath: SLACK_CALLBACK_PATH,
          queryKey: "slack",
          codes: SLACK_CONNECT_CODE,
          authorizeUrl: (state, redirectUri) =>
            slackAuthorizeUrl({
              clientId: slackClientId,
              userScopes: slack.userScopes,
              redirectUri,
              state,
              team: slack.teamId,
            }),
          connect: (userId, code, redirectUri) =>
            integrations.connectSlack(userId, {
              code,
              redirectUri,
              ...(slack.teamId !== undefined ? { team: slack.teamId } : {}),
            }),
        });

  /** Task-1566: off, every personal access token route answers 404. */
  const githubPats = config.githubPersonalTokens === true;
  /** Task-1607: without an instance, every Forgejo route answers 404. */
  const forgejoOffered = config.forgejo !== undefined;
  /** Task-1609: a keyed service's routes answer 404 with its switch off. */
  const apiKeyOffered = {
    context7: config.context7 === true,
    brave: config.braveSearch === true,
    tempo: config.tempo === true,
  } as const;
  const githubClientId = config.github?.clientId;
  /**
   * "Connect GitHub" (Task-1445): with `github.clientId`. The App's secret
   * and key are the vault's; the authorize URL carries the id, the callback
   * and the state only.
   */
  const githubSignIn =
    githubClientId === undefined
      ? undefined
      : oauthSignIn({
          name: "github",
          cookie: GITHUB_COOKIE,
          callbackPath: GITHUB_CALLBACK_PATH,
          queryKey: "github",
          codes: GITHUB_CONNECT_CODE,
          authorizeUrl: (state, redirectUri) =>
            githubAuthorizeUrl({
              clientId: githubClientId,
              redirectUri,
              state,
            }),
          connect: (userId, code, redirectUri) =>
            integrations.connectGithub(userId, { code, redirectUri }),
        });

  const google = config.google;
  const googleClientId = google?.clientId;
  /**
   * "Connect Google" (Task-1573): with `google.clientId`. The `login_hint`
   * is the session user's Google subject as the edge's users port answers
   * it, never an email; the account the vault checks is read by the edge,
   * never sent from here.
   */
  const googleSignIn =
    google === undefined || googleClientId === undefined
      ? undefined
      : oauthSignIn({
          name: "google",
          cookie: GOOGLE_COOKIE,
          callbackPath: GOOGLE_CALLBACK_PATH,
          queryKey: "google",
          codes: GOOGLE_CONNECT_CODE,
          authorizeUrl: (state, redirectUri, userId) =>
            googleAuthorizeUrl({
              clientId: googleClientId,
              scopes: google.scopes,
              redirectUri,
              state,
              loginHint: googleSubjectOf(userId),
            }),
          connect: (userId, code, redirectUri) =>
            integrations.connectGoogle(userId, { code, redirectUri }),
        });

  /** The user's Google subject, or none when unknown or unreadable. */
  function googleSubjectOf(userId: string): string | undefined {
    try {
      return users.user(userId)?.googleSubject;
    } catch {
      // The hint is optional; the connect itself needs the registry.
      return undefined;
    }
  }

  /** Open Pandeck (AISYS-18): only with the page config's `pandeck` section. */
  const pandeck =
    config.pandeck === undefined
      ? undefined
      : createPandeckLauncher(config.pandeck, options.pandeckFetch);

  const me = (req: IncomingMessage, res: ServerResponse): void => {
    const userId = sessions.lookup(cookieOf(req, SESSION_COOKIE))?.userId;
    if (userId === undefined) return json(res, 401, { error: "signed_out" });
    let user;
    try {
      user = users.user(userId);
    } catch {
      return json(res, 503, { error: "unavailable" });
    }
    if (!user) return json(res, 401, { error: "signed_out" });
    json(res, 200, {
      userId: user.id,
      email: user.email ?? "",
      label: user.label,
      ...(pandeck ? { pandeck: true as const } : {}),
    });
  };

  /**
   * `POST /api/pandeck/open`, behind the session and the mutation gate: one
   * step for the session's user, found in Coder by the registry's email (set
   * from the validated sign-in), never by anything in the request. Log lines
   * name the user and a fixed outcome only.
   */
  const openPandeck = async (
    req: IncomingMessage,
    userId: string,
    step: GatewayUiPandeckStep,
    res: ServerResponse,
  ): Promise<void> => {
    let email: string | undefined;
    try {
      email = users.uniqueEmail?.(userId);
    } catch {
      return json(res, 503, { error: "unavailable" });
    }
    // No email, or one another gateway user holds: it names no one in Coder.
    if (!email) {
      log(`ui pandeck: refused (no_unique_email) user=${userId}`);
      return json(res, 409, { error: "pandeck_no_account" });
    }
    req.socket.setTimeout(integrationIdleMs);
    try {
      const answer = await pandeck!.open(email, step);
      log(`ui pandeck: ${answer.state} user=${userId}`);
      return json(res, 200, answer);
    } catch (err) {
      const code = err instanceof PandeckRefusal ? err.code : undefined;
      log(`ui pandeck: refused (${code ?? "error"}) user=${userId}`);
      if (code === "pandeck_unreachable" || code === undefined)
        return json(res, 503, { error: "pandeck_unreachable" });
      return json(res, code === "pandeck_denied" ? 403 : 409, { error: code });
    } finally {
      req.socket.setTimeout(idleMs);
    }
  };

  const logout = (req: IncomingMessage, res: ServerResponse): void => {
    const userId = sessions.end(cookieOf(req, SESSION_COOKIE));
    if (userId !== undefined) log(`ui sign-out: user=${userId}`);
    send(res, 204, {
      "cache-control": "no-store",
      "set-cookie": cookie(SESSION_COOKIE, "", 0),
    });
  };

  const noContent = (res: ServerResponse): void =>
    send(res, 204, { "cache-control": "no-store" });

  /**
   * `/api/accounts*` and `/api/logins*`, behind the session; the user and
   * the actor come only from it, never from the body or query.
   */
  const accountsApi = (
    method: string,
    path: string,
    url: URL,
    body: Buffer,
    session: SessionRef,
    res: ServerResponse,
  ): void => {
    const { userId, actorId } = session;
    const actor: GatewayWebActor = {
      actorId,
      userId,
      active: () => sessions.live(actorId),
    };
    const badRequest = () => json(res, 400, { error: "bad_request" });
    try {
      if (method === "GET" && path === "/api/accounts") {
        // Rebuilt by the shared decoder: only the wire's own members leave.
        const listed = decodeGatewayUiAccounts({
          accounts: accounts.list(userId),
        });
        if (!listed) throw new Error("the accounts did not decode");
        return json(res, 200, listed);
      }
      if (method === "GET" && path === "/api/logins/read") {
        const loginId = url.searchParams.get("login");
        const cursor = decodeCursor(url.searchParams.get("cursor"));
        if (!loginId || loginId.length > 128 || cursor === undefined)
          return badRequest();
        return json(
          res,
          200,
          browserLogin(accounts.read(actor, loginId, cursor)),
        );
      }
      if (method !== "POST") return text(res, 404, "not found");
      const value = parseJson(body);
      if (path === "/api/accounts/remove") {
        const accountId = decodeAccountRequest(value);
        if (accountId === undefined) return badRequest();
        accounts.remove(userId, accountId);
        return noContent(res);
      }
      if (path === "/api/logins/start") {
        const start = decodeStartRequest(value);
        if (!start) return badRequest();
        return json(res, 200, accounts.start(actor, start));
      }
      if (path === INPUT_PATH) {
        const input = decodeInputRequest(value);
        if (!input) return badRequest();
        accounts.input(actor, input.loginId, input.text);
        return noContent(res);
      }
      if (path === "/api/logins/cancel") {
        const loginId = decodeLoginRequest(value);
        if (loginId === undefined) return badRequest();
        accounts.cancel(actor, loginId);
        return noContent(res);
      }
      return text(res, 404, "not found");
    } catch (err) {
      if (err instanceof AccountsRefusal)
        return json(res, ACCOUNTS_STATUS[err.code], { error: err.code });
      return json(res, 503, { error: "unavailable" });
    }
  };

  /**
   * `POST /api/accounts/compat/save` (Task-1617), for the session's user
   * only: exactly the request's own members, else `bad_request` with no
   * call. The page waits at most the integration wait; a save still running
   * then answers `vault_unavailable`, unconfirmed, and lands later at most
   * once. Only the account id is answered. A log line names the operation,
   * an account id, the user and a fixed outcome, never a URL, name or key.
   */
  const compatSave = async (
    req: IncomingMessage,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): Promise<void> => {
    const request = decodeGatewayUiCompatSaveRequest(parseJson(body));
    if (!request) return json(res, 400, { error: "bad_request" });
    const operation = request.accountId === undefined ? "create" : "edit";
    const named =
      request.accountId !== undefined &&
      LOGGED_ACCOUNT_ID.test(request.accountId)
        ? ` account=${request.accountId}`
        : "";
    try {
      const { accountId } = await waitOnVault(
        req,
        () => accounts.saveCompat(userId, request),
        integrationIdleMs,
        integrationWaitMs,
      );
      log(
        `ui accounts: compat ${operation} ok${LOGGED_ACCOUNT_ID.test(accountId) ? ` account=${accountId}` : ""} user=${userId}`,
      );
      return json(res, 200, { accountId });
    } catch (err) {
      // The page's wait ended; the save may still land.
      if (err instanceof IntegrationsRefusal) {
        log(
          `ui accounts: compat ${operation} unanswered${named} user=${userId}`,
        );
        return json(res, 503, { error: "vault_unavailable" });
      }
      if (err instanceof AccountsRefusal) {
        log(
          `ui accounts: compat ${operation} refused (${err.code})${named} user=${userId}`,
        );
        return json(res, ACCOUNTS_STATUS[err.code], { error: err.code });
      }
      log(`ui accounts: compat ${operation} failed${named} user=${userId}`);
      return json(res, 503, { error: "unavailable" });
    }
  };

  /**
   * `POST /api/accounts/compat/test` (Task-1617 PR2), "Discover models", for
   * the session's user only: exactly `{accountId}`, else `bad_request` with
   * no call. Exactly one outcome per request, the first of: the port's
   * answer; the page wait ending (`vault_unavailable`, unconfirmed: a
   * queued save may still land), which then aborts the discovery; the
   * response closing first, which aborts it and writes nothing. Whatever
   * settles later writes and logs nothing. A log line names an account id,
   * the user and a fixed outcome, never a URL, status, count or key.
   */
  const compatTest = async (
    req: IncomingMessage,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): Promise<void> => {
    const request = decodeGatewayUiCompatTestRequest(parseJson(body));
    if (!request) return json(res, 400, { error: "bad_request" });
    const named = LOGGED_ACCOUNT_ID.test(request.accountId)
      ? ` account=${request.accountId}`
      : "";
    const line = (outcome: string): void =>
      log(`ui accounts: compat discover ${outcome}${named} user=${userId}`);
    const abort = new AbortController();
    let decided = false;
    const closed = (): void => {
      if (decided) return;
      decided = true;
      abort.abort();
      line("cancelled");
    };
    res.once("close", closed);
    /** True for the first outcome only. */
    const decide = (): boolean => {
      if (decided) return false;
      decided = true;
      res.off("close", closed);
      return true;
    };
    try {
      const { models } = await waitOnVault(
        req,
        () => accounts.testCompat(userId, request.accountId, abort.signal),
        COMPAT_TEST_IDLE_MS,
        discoverWaitMs,
      );
      if (!decide()) return;
      line("ok");
      return json(res, 200, { models });
    } catch (err) {
      if (!decide()) return;
      // The page's wait ended; a queued save may still land.
      if (err instanceof IntegrationsRefusal) {
        line("unanswered");
        json(res, 503, { error: "vault_unavailable" });
        abort.abort();
        return;
      }
      if (err instanceof AccountsRefusal) {
        line(`refused (${err.code})`);
        return json(res, ACCOUNTS_STATUS[err.code], { error: err.code });
      }
      line("failed");
      return json(res, 503, { error: "unavailable" });
    }
  };

  /**
   * The deployment's fixed Atlassian site and, when it binds the credential
   * to the sign-in, the user's email; undefined when it fixes neither. A
   * user record without an email throws, so a bound deployment never falls
   * back to what the request says.
   */
  const atlassianPreset = (
    userId: string,
  ): GatewayUiAtlassianPreset | undefined => {
    const fixed = config.atlassian;
    if (!fixed) return undefined;
    const preset: GatewayUiAtlassianPreset = {};
    if (fixed.site !== undefined) preset.site = fixed.site;
    if (fixed.emailFromSignIn) {
      const email = users.user(userId)?.email;
      if (!email) throw new Error("no sign-in email");
      preset.email = email;
    }
    return preset.site !== undefined || preset.email !== undefined
      ? preset
      : undefined;
  };

  /**
   * `POST /api/integrations/github/check`: exactly `{owner, repo}`, else
   * `bad_request` with no vault call. The vault's `github.token` runs under
   * the connect bound; the answer is the checked repository, built from the
   * request, and the token's expiry. A refusal is logged by its fixed code
   * and rethrown to `settingsApi`'s catch; no log line holds the names, the
   * expiry or any error text.
   */
  const githubCheck = async (
    req: IncomingMessage,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): Promise<void> => {
    const request = decodeGatewayUiGithubCheckRequest(parseJson(body));
    if (!request) return json(res, 400, { error: "bad_request" });
    req.socket.setTimeout(connectIdleMs);
    let expiresAt: number;
    try {
      ({ expiresAt } = await integrations.checkGithub(userId, request));
    } catch (err) {
      log(
        err instanceof IntegrationsRefusal
          ? `ui integration github: check refused (${err.code}) user=${userId}`
          : `ui integration github: check failed user=${userId}`,
      );
      throw err;
    } finally {
      req.socket.setTimeout(idleMs);
    }
    log(`ui integration github: check ok user=${userId}`);
    const answer: GatewayUiGithubCheck = {
      repository: `${request.owner}/${request.repo}`,
      expiresAt,
    };
    return json(res, 200, answer);
  };

  /**
   * The user's GitHub personal access token (Task-1566), only with the
   * switch: `GET` its status, `POST /set` exactly `{token}` (else
   * `bad_request` with no call), `POST /check` (one `GET /user`), `POST
   * /clear`. Every answer is built here from fixed fields, never the token;
   * a log line names the operation, the user and a fixed outcome only.
   */
  const githubPat = async (
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
    held: <T>(run: () => Promise<T>) => Promise<T>,
  ): Promise<void> => {
    const answer = (status: GatewayUiGithubPat): GatewayUiGithubPat =>
      status.configured
        ? {
            configured: true,
            ...(isGatewayUiGithubLogin(status.login)
              ? { login: status.login }
              : {}),
            ...(status.tokenKind !== undefined
              ? { tokenKind: status.tokenKind }
              : {}),
            ...(status.addedAt !== undefined
              ? { addedAt: status.addedAt }
              : {}),
            ...(status.problem !== undefined
              ? { problem: status.problem }
              : {}),
          }
        : { configured: false };
    /** Runs `run` under the longer bound, logging its fixed outcome. */
    const logged = async <T>(
      operation: "set" | "check" | "clear",
      run: () => Promise<T>,
    ): Promise<T> => {
      try {
        const result = await held(run);
        log(`ui integration github-pat: ${operation} ok user=${userId}`);
        return result;
      } catch (err) {
        log(
          err instanceof IntegrationsRefusal
            ? `ui integration github-pat: ${operation} refused (${err.code}) user=${userId}`
            : `ui integration github-pat: ${operation} failed user=${userId}`,
        );
        throw err;
      }
    };
    if (path === GITHUB_PAT_PATH && method === "GET")
      return json(
        res,
        200,
        answer(
          await held(() =>
            integrations.githubPatStatus(userId, { check: false }),
          ),
        ),
      );
    if (method !== "POST") return text(res, 404, "not found");
    if (path === `${GITHUB_PAT_PATH}/set`) {
      const request = decodeGatewayUiGithubPatSetRequest(parseJson(body));
      if (!request) return json(res, 400, { error: "bad_request" });
      return json(
        res,
        200,
        answer(
          await logged("set", () =>
            integrations.setGithubPat(userId, request.token),
          ),
        ),
      );
    }
    if (path === `${GITHUB_PAT_PATH}/check`)
      return json(
        res,
        200,
        answer(
          await logged("check", () =>
            integrations.githubPatStatus(userId, { check: true }),
          ),
        ),
      );
    if (path === `${GITHUB_PAT_PATH}/clear`) {
      await logged("clear", () => integrations.clearGithubPat(userId));
      return noContent(res);
    }
    return text(res, 404, "not found");
  };

  /**
   * The user's Forgejo token (Task-1607), only with the page config's
   * instance: `GET` its status, `POST /set` exactly `{token}` (else
   * `bad_request` with no call), `POST /check` (one `GET /api/v1/user`),
   * `POST /clear`. Every answer is rebuilt by the shared decoder, so only
   * its fixed fields leave, never the token; a log line names the
   * operation, the user and a fixed outcome only.
   */
  const forgejo = async (
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
    held: <T>(run: () => Promise<T>) => Promise<T>,
  ): Promise<void> => {
    const answer = (status: GatewayUiForgejo): void => {
      const safe = decodeGatewayUiForgejo(status);
      if (!safe) throw new Error("the Forgejo status did not decode");
      json(res, 200, safe);
    };
    const logged = async <T>(
      operation: "set" | "check" | "clear",
      run: () => Promise<T>,
    ): Promise<T> => {
      try {
        const result = await held(run);
        log(`ui integration forgejo: ${operation} ok user=${userId}`);
        return result;
      } catch (err) {
        log(
          err instanceof IntegrationsRefusal
            ? `ui integration forgejo: ${operation} refused (${err.code}) user=${userId}`
            : `ui integration forgejo: ${operation} failed user=${userId}`,
        );
        throw err;
      }
    };
    if (path === FORGEJO_PATH && method === "GET")
      return answer(
        await held(() => integrations.forgejoStatus(userId, { check: false })),
      );
    if (method !== "POST") return text(res, 404, "not found");
    if (path === `${FORGEJO_PATH}/set`) {
      const request = decodeGatewayUiForgejoSetRequest(parseJson(body));
      if (!request) return json(res, 400, { error: "bad_request" });
      return answer(
        await logged("set", () =>
          integrations.setForgejo(userId, request.token),
        ),
      );
    }
    if (path === `${FORGEJO_PATH}/check`)
      return answer(
        await logged("check", () =>
          integrations.forgejoStatus(userId, { check: true }),
        ),
      );
    if (path === `${FORGEJO_PATH}/clear`) {
      await logged("clear", () => integrations.clearForgejo(userId));
      return noContent(res);
    }
    return text(res, 404, "not found");
  };

  /**
   * The user's Context7 or Brave Search API key (Task-1609) or Tempo API
   * token (Task-1608), only with that service's switch: `GET` its status, `POST /set` exactly `{key}` (else
   * `bad_request` with no call), `POST /check` (one request to the fixed
   * origin), `POST /clear`. Every answer is rebuilt by the shared decoder,
   * so only its fixed fields leave, never the key; a log line names the
   * service, the operation, the user and a fixed outcome only.
   */
  const apiKey = async (
    service: keyof typeof API_KEY_PATHS,
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
    held: <T>(run: () => Promise<T>) => Promise<T>,
  ): Promise<void> => {
    const base = API_KEY_PATHS[service];
    const answer = (status: GatewayUiApiKey): void => {
      const safe = decodeGatewayUiApiKey(status);
      if (!safe) throw new Error("the API key status did not decode");
      json(res, 200, safe);
    };
    const logged = async <T>(
      operation: "set" | "check" | "clear",
      run: () => Promise<T>,
    ): Promise<T> => {
      try {
        const result = await held(run);
        log(`ui integration ${service}: ${operation} ok user=${userId}`);
        return result;
      } catch (err) {
        log(
          err instanceof IntegrationsRefusal
            ? `ui integration ${service}: ${operation} refused (${err.code}) user=${userId}`
            : `ui integration ${service}: ${operation} failed user=${userId}`,
        );
        throw err;
      }
    };
    if (path === base && method === "GET")
      return answer(
        await held(() =>
          integrations.apiKeyStatus(service, userId, { check: false }),
        ),
      );
    if (method !== "POST") return text(res, 404, "not found");
    if (path === `${base}/set`) {
      const request = decodeGatewayUiApiKeySetRequest(parseJson(body));
      if (!request) return json(res, 400, { error: "bad_request" });
      return answer(
        await logged("set", () =>
          integrations.setApiKey(service, userId, request.key),
        ),
      );
    }
    if (path === `${base}/check`)
      return answer(
        await logged("check", () =>
          integrations.apiKeyStatus(service, userId, { check: true }),
        ),
      );
    if (path === `${base}/clear`) {
      await logged("clear", () => integrations.clearApiKey(service, userId));
      return noContent(res);
    }
    return text(res, 404, "not found");
  };

  /**
   * The user's pasted Slack user token (Task-1620), only with
   * `slack.userTokens`: exactly `{token}` (else `bad_request` with no
   * call), its shape and owner the edge's to judge, the workspace preset
   * only from the deployment's config. The answer is rebuilt by the shared
   * decoder, so only its fixed fields leave, never the token; a log line
   * names the user and a fixed outcome only.
   */
  const slackToken = async (
    body: Buffer,
    userId: string,
    res: ServerResponse,
    held: <T>(run: () => Promise<T>) => Promise<T>,
  ): Promise<void> => {
    const request = decodeGatewayUiSlackTokenSetRequest(parseJson(body));
    if (!request) return json(res, 400, { error: "bad_request" });
    const team = slack?.teamId;
    let status;
    try {
      status = await held(() =>
        integrations.setSlackToken(userId, {
          token: request.token,
          ...(team !== undefined ? { team } : {}),
        }),
      );
    } catch (err) {
      log(
        err instanceof IntegrationsRefusal
          ? `ui integration slack: token set refused (${err.code}) user=${userId}`
          : `ui integration slack: token set failed user=${userId}`,
      );
      throw err;
    }
    log(`ui integration slack: token set ok user=${userId}`);
    // A workspace name the page could not show safely is dropped (F004).
    const safe = decodeGatewayUiSlack({
      ...status,
      offered: true,
      paste: true,
    });
    if (!safe) throw new Error("the Slack status did not decode");
    json(res, 200, safe);
  };

  /**
   * `/api/integrations/*` and `/api/clients*`, behind the session; the user
   * comes only from it. Log lines name the user and client ids only.
   */
  const settingsApi = async (
    req: IncomingMessage,
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): Promise<void> => {
    const badRequest = () => json(res, 400, { error: "bad_request" });
    try {
      if (path.startsWith("/api/integrations/")) {
        if (path === ATLASSIAN_CONNECT_PATH) {
          if (method !== "POST" || atlassianSignIn === undefined)
            return text(res, 404, "not found");
          return atlassianSignIn.start(userId, res);
        }
        if (path === SLACK_CONNECT_PATH) {
          if (method !== "POST" || slackSignIn === undefined)
            return text(res, 404, "not found");
          return slackSignIn.start(userId, res);
        }
        if (path === GITHUB_CONNECT_PATH) {
          if (method !== "POST" || githubSignIn === undefined)
            return text(res, 404, "not found");
          return githubSignIn.start(userId, res);
        }
        if (path === GOOGLE_CONNECT_PATH) {
          if (method !== "POST" || googleSignIn === undefined)
            return text(res, 404, "not found");
          return googleSignIn.start(userId, res);
        }
        const held = <T>(run: () => Promise<T>): Promise<T> =>
          waitOnVault(req, run, integrationIdleMs, integrationWaitMs);
        if (path === "/api/integrations/slack" && method === "GET") {
          // Answered without a vault or tools call where Slack is not offered.
          if (slackSignIn === undefined && !slackPaste)
            return json(res, 200, { offered: false, connected: false });
          const status = await held(() => integrations.slackStatus(userId));
          // F004: a workspace name the page could not show safely is dropped.
          return json(res, 200, {
            offered: true,
            ...(slackPaste ? { paste: true } : {}),
            connected: status.connected,
            ...(isGatewayUiDisplayText(status.teamName)
              ? { teamName: status.teamName }
              : {}),
            ...(status.problem !== undefined
              ? { problem: status.problem }
              : {}),
          });
        }
        if (path === SLACK_TOKEN_PATH && method === "POST") {
          // Off: 404 after the session check, before the body is parsed or
          // the edge is asked (`handle` has already read it, bounded).
          if (!slackPaste) return text(res, 404, "not found");
          return await slackToken(body, userId, res, held);
        }
        if (path === "/api/integrations/slack/clear" && method === "POST") {
          if (slackSignIn === undefined && !slackPaste)
            return text(res, 404, "not found");
          await held(() => integrations.clearSlack(userId));
          log(`ui integration slack: cleared user=${userId}`);
          return noContent(res);
        }
        if (
          path === "/api/integrations/slack" ||
          path.startsWith("/api/integrations/slack/")
        )
          return text(res, 404, "not found");
        if (
          path === GITHUB_PAT_PATH ||
          path.startsWith(`${GITHUB_PAT_PATH}/`)
        ) {
          // Off: 404 after the session check, before the body is parsed or
          // the vault is asked (`handle` has already read it, bounded).
          if (!githubPats) return text(res, 404, "not found");
          return await githubPat(method, path, body, userId, res, held);
        }
        if (isCoderPath(path, CODER_CONNECTION_PATH)) {
          const port = integrations.coder;
          if (!port) return json(res, 503, { error: "unavailable" });
          const answer = (value: unknown) => {
            const status = decodeGatewayUiCoderConnection(value);
            if (!status) throw new Error("Invalid Coder connection status");
            return json(res, 200, status);
          };
          if (method === "GET" && path === CODER_CONNECTION_PATH)
            return answer(
              await held(() => port.status(userId, { check: false })),
            );
          if (method !== "POST") return text(res, 404, "not found");
          if (path === `${CODER_CONNECTION_PATH}/set`) {
            const value = parseJson(body);
            if (
              !isRecord(value) ||
              Object.keys(value).length !== 1 ||
              !Object.hasOwn(value, "token") ||
              typeof value.token !== "string" ||
              !/^[\x21-\x7e]{1,255}(?![\s\S])/.test(value.token)
            )
              return badRequest();
            const { token } = value;
            return answer(await held(() => port.set(userId, token)));
          }
          if (path === `${CODER_CONNECTION_PATH}/check`)
            return answer(
              await held(() => port.status(userId, { check: true })),
            );
          if (path === `${CODER_CONNECTION_PATH}/clear`) {
            await held(() => port.clear(userId));
            return noContent(res);
          }
          return text(res, 404, "not found");
        }
        if (path === FORGEJO_PATH || path.startsWith(`${FORGEJO_PATH}/`)) {
          // No instance: 404 after the session check, before the body is
          // parsed or the vault is asked.
          if (!forgejoOffered) return text(res, 404, "not found");
          return await forgejo(method, path, body, userId, res, held);
        }
        for (const service of ["context7", "brave", "tempo"] as const) {
          const base = API_KEY_PATHS[service];
          if (path !== base && !path.startsWith(`${base}/`)) continue;
          // Switched off: 404 after the session check, before the body is
          // parsed or the vault is asked.
          if (!apiKeyOffered[service]) return text(res, 404, "not found");
          return await apiKey(service, method, path, body, userId, res, held);
        }
        if (path === "/api/integrations/github" && method === "GET") {
          // Answered without a vault call where GitHub is not offered.
          if (githubSignIn === undefined)
            return json(res, 200, { offered: false, connected: false });
          const status = await held(() => integrations.githubStatus(userId));
          // A login the page could not show safely is dropped.
          const answer: GatewayUiGithub = {
            offered: true,
            connected: status.connected,
            ...(isGatewayUiGithubLogin(status.login)
              ? { login: status.login }
              : {}),
            ...(status.problem !== undefined
              ? { problem: status.problem }
              : {}),
            ...(status.patProblem !== undefined
              ? { patProblem: status.patProblem }
              : {}),
          };
          return json(res, 200, answer);
        }
        if (path === "/api/integrations/github/clear" && method === "POST") {
          if (githubSignIn === undefined) return text(res, 404, "not found");
          await held(() => integrations.clearGithub(userId));
          log(`ui integration github: cleared user=${userId}`);
          return noContent(res);
        }
        if (path === GITHUB_CHECK_PATH && method === "POST") {
          if (githubSignIn === undefined) return text(res, 404, "not found");
          return await githubCheck(req, body, userId, res);
        }
        if (
          path === "/api/integrations/github" ||
          path.startsWith("/api/integrations/github/")
        )
          return text(res, 404, "not found");
        if (path === "/api/integrations/google" && method === "GET") {
          // Answered without a vault call where Google is not offered.
          if (googleSignIn === undefined)
            return json(res, 200, { offered: false, connected: false });
          const status = await held(() => integrations.googleStatus(userId));
          // The granted areas come from the record's scope, never from what
          // the connect asked for; an email the page could not show safely
          // is dropped.
          const answer: GatewayUiGoogle = {
            offered: true,
            connected: status.connected,
            ...(isGatewayUiDisplayText(status.email)
              ? { email: status.email }
              : {}),
            ...(status.connected
              ? { granted: gatewayUiGoogleAreas(status.scope ?? "") }
              : {}),
            ...(status.problem !== undefined
              ? { problem: status.problem }
              : {}),
          };
          return json(res, 200, answer);
        }
        if (path === "/api/integrations/google/clear" && method === "POST") {
          if (googleSignIn === undefined) return text(res, 404, "not found");
          await held(() => integrations.clearGoogle(userId));
          log(`ui integration google: cleared user=${userId}`);
          return noContent(res);
        }
        if (
          path === "/api/integrations/google" ||
          path.startsWith("/api/integrations/google/")
        )
          return text(res, 404, "not found");
        // The deployment's fixed site and sign-in email win over the request.
        const preset = atlassianPreset(userId);
        const withPreset = (answer: GatewayUiAtlassian): GatewayUiAtlassian =>
          preset ? { ...answer, preset } : answer;
        if (method === "GET" && path === "/api/integrations/atlassian")
          return json(
            res,
            200,
            withPreset(
              await waitOnVault(
                req,
                () => integrations.status(userId),
                options.testIdleMs?.integration ?? ATLASSIAN_STATUS_IDLE_MS,
              ),
            ),
          );
        if (method !== "POST") return text(res, 404, "not found");
        if (path === ATLASSIAN_SET_PATH) {
          const input = decodeAtlassianSet(parseJson(body));
          if (!input) return badRequest();
          const fixed = { ...input, ...preset };
          const answer = await held(() => integrations.set(userId, fixed));
          log(`ui integration atlassian: set user=${userId}`);
          return json(res, 200, withPreset(answer));
        }
        if (path === "/api/integrations/atlassian/clear") {
          await held(() => integrations.clear(userId));
          log(`ui integration atlassian: cleared user=${userId}`);
          return noContent(res);
        }
        return text(res, 404, "not found");
      }
      if (method === "GET" && path === "/api/clients")
        return json(res, 200, { clients: clients.list(userId) });
      if (method !== "POST") return text(res, 404, "not found");
      const value = parseJson(body);
      if (path === "/api/clients/code") {
        const label = decodeCodeRequest(value);
        if (label === undefined) return badRequest();
        const answer = clients.createCode(userId, label);
        log(`ui clients: code created user=${userId}`);
        return json(res, 200, answer);
      }
      const clientRoutes: Record<string, (clientId: string) => void> = {
        "/api/clients/revoke": (clientId) => {
          clients.revoke(userId, clientId);
          log(`ui clients: client ${clientId} revoked user=${userId}`);
          noContent(res);
        },
        "/api/clients/mcp-token": (clientId) => {
          const answer = clients.mintMcpToken(userId, clientId);
          log(`ui clients: client ${clientId} mcp token minted user=${userId}`);
          json(res, 200, answer);
        },
        "/api/clients/mcp-token/revoke": (clientId) => {
          clients.revokeMcpToken(userId, clientId);
          log(
            `ui clients: client ${clientId} mcp token revoked user=${userId}`,
          );
          noContent(res);
        },
      };
      const route = Object.hasOwn(clientRoutes, path)
        ? clientRoutes[path]
        : undefined;
      if (!route) return text(res, 404, "not found");
      const clientId = decodeClientRequest(value);
      if (clientId === undefined) return badRequest();
      return route(clientId);
    } catch (err) {
      if (err instanceof IntegrationsRefusal)
        return json(res, INTEGRATION_STATUS[err.code], { error: err.code });
      if (err instanceof ClientsRefusal)
        return json(res, err.code === "unknown_client" ? 404 : 409, {
          error: err.code,
        });
      return json(res, 503, { error: "unavailable" });
    }
  };

  /**
   * `/api/enrollments/lookup` and `/decide`, behind the session: the user
   * code only in the body, the user only from the session. Each well-formed
   * call spends the user's budget first; an unknown code also spends the
   * global miss budget. Log lines name the user only, never the code.
   */
  const enrollmentsApi = (
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): void => {
    const lookup = path === "/api/enrollments/lookup";
    if (method !== "POST" || (!lookup && path !== "/api/enrollments/decide"))
      return text(res, 404, "not found");
    const value = parseJson(body);
    const decision = lookup ? undefined : decodeEnrollmentDecision(value);
    const userCode = lookup
      ? decodeEnrollmentLookup(value)
      : decision?.userCode;
    if (userCode === undefined) return json(res, 400, { error: "bad_request" });
    const refused = enrollmentBudget.admit(userId);
    if (refused) {
      log(
        refused.scope === "global"
          ? `ui enrollments: refused, miss cap reached user=${userId}`
          : `ui enrollments: refused, budget spent user=${userId}`,
      );
      res.setHeader("retry-after", String(refused.retryAfterSeconds));
      return json(res, 429, { error: "rate_limited" });
    }
    try {
      if (lookup) return json(res, 200, clients.enrollment(userId, userCode));
      clients.decideEnrollment(userId, userCode, decision!.approve);
      log(
        `ui enrollments: request ${decision!.approve ? "approved" : "denied"} user=${userId}`,
      );
      return noContent(res);
    } catch (err) {
      if (err instanceof ClientsRefusal) {
        if (err.code === "unknown_request" && enrollmentBudget.miss())
          log("ui enrollments: miss cap reached");
        return json(res, err.code === "limit_reached" ? 409 : 404, {
          error: err.code,
        });
      }
      return json(res, 503, { error: "unavailable" });
    }
  };

  /**
   * The session user's tool exposure policy (Task-1551): `GET /api/tools`
   * lists every tool's two cells, `POST /api/tools/set` takes exactly
   * `{name, channel, enabled}` (else `bad_request` with no call) and answers
   * the new list. Log lines name the user and, on success, the catalog's
   * tool name, the channel and the new value only.
   */
  const toolsApi = (
    port: GatewayWebTools,
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): void => {
    try {
      if (path === "/api/tools" && method === "GET")
        return json(res, 200, port.list(userId));
    } catch {
      return json(res, 503, { error: "unavailable" });
    }
    if (path !== "/api/tools/set" || method !== "POST")
      return text(res, 404, "not found");
    const request = decodeGatewayUiToolSet(parseJson(body));
    if (!request) return json(res, 400, { error: "bad_request" });
    try {
      port.set(userId, request);
    } catch (err) {
      if (err instanceof ToolsRefusal) {
        log(`ui tools: set refused (${err.code}) user=${userId}`);
        return json(res, err.code === "unknown_tool" ? 404 : 409, {
          error: err.code,
        });
      }
      log(`ui tools: set failed user=${userId}`);
      return json(res, 503, { error: "unavailable" });
    }
    const value =
      request.enabled === null ? "default" : request.enabled ? "on" : "off";
    log(
      `ui tools: set ok user=${userId} tool=${request.name} channel=${request.channel} ${value}`,
    );
    try {
      return json(res, 200, port.list(userId));
    } catch {
      return json(res, 503, { error: "unavailable" });
    }
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    bound: BodyBound,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", config.publicOrigin);
    const path = url.pathname;
    const read = method === "GET" || method === "HEAD";
    // Called by harnesses, not the page: outside its session and mutation
    // gate, each with its own checks (`mcpOAuth.ts`). Their early refusals
    // close the socket themselves, after a grace the client reads in.
    if (mcpOAuth && (path === "/mcp" || isTransferTarget(req.url ?? "")))
      bound.keepGrace();
    if (mcpOAuth && (await mcpOAuth.publicRoute(req, res, url, bound))) return;
    // Switched off, the harness routes are unknown paths, not CSRF refusals.
    if (
      !mcpOAuth &&
      (path === "/mcp" || path === "/oauth/register" || path === "/oauth/token")
    ) {
      req.resume();
      return text(res, 404, "not found");
    }
    if (!read) {
      if (
        req.headers.origin !== config.publicOrigin ||
        req.headers[GATEWAY_UI_CSRF_HEADER] !== "1"
      ) {
        req.resume();
        return json(res, 403, { error: "forbidden" });
      }
    }
    sessions.sweep();
    const coderWorkspace = isCoderPath(path, CODER_PATH);
    if (coderWorkspace || isCoderPath(path, CODER_CONNECTION_PATH)) {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session || !config.coderWorkspaces) {
        req.resume();
        if (!session) return json(res, 401, { error: "signed_out" });
        return text(res, 404, "not found");
      }
      const body = await readBody(req, coderBodyLimit(path));
      if (!body) {
        res.setHeader("connection", "close");
        return text(res, 413, "request body too large");
      }
      if (!coderWorkspace)
        return settingsApi(req, method, path, body, session.userId, res);
      if (!options.coder) return json(res, 503, { error: "unavailable" });
      const answer = await coderWorkspaceReply(
        options.coder,
        session.userId,
        req,
        res,
        path,
        body,
      );
      if (res.destroyed) return;
      if (!answer) return text(res, 404, "not found");
      return json(res, answer.status, answer.body);
    }
    const body = await readBody(
      req,
      method === "POST" && path === INPUT_PATH
        ? MAX_INPUT_BODY_BYTES
        : method === "POST" && path === ATLASSIAN_SET_PATH
          ? MAX_ATLASSIAN_BODY_BYTES
          : method === "POST" && path === COMPAT_SAVE_PATH
            ? MAX_COMPAT_BODY_BYTES
            : method === "POST" && path.startsWith("/api/mcp/authorize/")
              ? MCP_API_BODY_BYTES
              : MAX_BODY_BYTES,
    );
    if (!body) {
      res.setHeader("connection", "close");
      return text(res, 413, "request body too large");
    }
    if (method === "POST" && path === "/auth/logout") return logout(req, res);
    if (method === "GET" && path === "/auth/login") return login(res);
    if (method === "GET" && path === "/auth/callback")
      return callback(req, url, res);
    if (method === "GET" && path === ATLASSIAN_CALLBACK_PATH) {
      if (atlassianSignIn === undefined) return text(res, 404, "not found");
      return atlassianSignIn.callback(req, url, res);
    }
    if (method === "GET" && path === SLACK_CALLBACK_PATH) {
      if (slackSignIn === undefined) return text(res, 404, "not found");
      return slackSignIn.callback(req, url, res);
    }
    if (method === "GET" && path === GITHUB_CALLBACK_PATH) {
      if (githubSignIn === undefined) return text(res, 404, "not found");
      return githubSignIn.callback(req, url, res);
    }
    if (method === "GET" && path === GOOGLE_CALLBACK_PATH) {
      if (googleSignIn === undefined) return text(res, 404, "not found");
      return googleSignIn.callback(req, url, res);
    }
    if (method === "GET" && path === "/api/me") return me(req, res);
    if (
      path === "/api/accounts" ||
      path.startsWith("/api/accounts/") ||
      path.startsWith("/api/logins/")
    ) {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      if (method === "POST" && path === COMPAT_SAVE_PATH)
        return compatSave(req, body, session.userId, res);
      if (method === "POST" && path === COMPAT_TEST_PATH)
        return compatTest(req, body, session.userId, res);
      return accountsApi(method, path, url, body, session, res);
    }
    if (
      path.startsWith("/api/integrations/") ||
      path === "/api/clients" ||
      path.startsWith("/api/clients/")
    ) {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      return settingsApi(req, method, path, body, session.userId, res);
    }
    if (path === "/api/requests") {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      if (method !== "GET") return text(res, 404, "not found");
      const cursor = decodeRequestsQuery(url.searchParams);
      if (!cursor) return json(res, 400, { error: "bad_request" });
      try {
        return json(
          res,
          200,
          requests.since(session.userId, cursor.epoch, cursor.after),
        );
      } catch {
        return json(res, 503, { error: "unavailable" });
      }
    }
    if (path === "/api/tools" || path.startsWith("/api/tools/")) {
      if (!tools) return text(res, 404, "not found");
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      return toolsApi(tools, method, path, body, session.userId, res);
    }
    if (path.startsWith("/api/mcp/")) {
      if (!mcpOAuth) return text(res, 404, "not found");
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      return mcpOAuth.api(method, path, body, session.userId, res);
    }
    if (path === "/api/pandeck/open") {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      if (method !== "POST" || pandeck === undefined)
        return text(res, 404, "not found");
      const request = decodeGatewayUiPandeckOpenRequest(parseJson(body));
      if (!request) return json(res, 400, { error: "bad_request" });
      // Another tab can change the session between the click and a poll.
      if (request.userId !== session.userId)
        return json(res, 409, { error: "session_changed" });
      return openPandeck(req, session.userId, request, res);
    }
    if (path.startsWith("/api/enrollments/")) {
      const session = sessions.lookup(cookieOf(req, SESSION_COOKIE));
      if (!session) return json(res, 401, { error: "signed_out" });
      return enrollmentsApi(method, path, body, session.userId, res);
    }
    const file = read ? files.get(path) : undefined;
    if (!file) return text(res, 404, "not found");
    send(
      res,
      200,
      { "content-type": file.type, "cache-control": file.cache },
      method === "HEAD" ? undefined : file.body,
    );
  };

  const bodyMs = options.testRequestMs?.body ?? BODY_MS;
  /**
   * All three HTTP request events start here (AC4): a request on a socket
   * an upload used arms no bound and is not dispatched. An unsupported
   * expectation ends here, unread, within the page's body bound. For
   * `100-continue`, the edge sends 100 only after upload admission; every
   * other request gets it at once.
   */
  const dispatch = (
    req: IncomingMessage,
    res: ServerResponse,
    expectation?: "continue" | "unsupported",
  ): void => {
    if (mcp?.heldByTransfer(req)) return;
    req.on("error", () => {});
    const bound = boundBody(req, res, bodyMs);
    const transfer = isTransferTarget(req.url ?? "");
    if (expectation === "unsupported") {
      if (mcp && transfer) {
        bound.keepGrace();
        mcp.closeRefusedTransfer(req, res);
      } else {
        res.once("finish", () => req.socket.destroySoon());
      }
      res.writeHead(417, { connection: "close", "content-length": "0" });
      res.end();
      return;
    }
    if (expectation === "continue" && !(mcp && transfer)) res.writeContinue();
    handle(req, res, bound).catch(() => {
      if (!res.headersSent) text(res, 500, "internal error");
      else res.destroy();
    });
  };
  const server = https.createServer(
    {
      key: config.keyPem,
      cert: config.certPem,
      handshakeTimeout: 10_000,
      headersTimeout: options.testRequestMs?.headers ?? HEADERS_MS,
      requestTimeout: options.testRequestMs?.request ?? REQUEST_MS,
      connectionsCheckingInterval: options.testRequestMs?.check ?? 1_000,
    },
    dispatch,
  );
  server.on("checkContinue", (req, res) => dispatch(req, res, "continue"));
  server.on("checkExpectation", (req, res) =>
    dispatch(req, res, "unsupported"),
  );
  server.maxConnections = MAX_CONNECTIONS;
  server.setTimeout(idleMs, (socket) => socket.destroy());

  const bindHost = options.bindHost ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  log(`ui listener on ${bindHost}:${port}`);

  // Ends expired sessions' logins without waiting for a request.
  const sweeper = setInterval(() => sessions.sweep(), SWEEP_MS);
  sweeper.unref();

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweeper);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
