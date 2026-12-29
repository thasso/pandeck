/**
 * The edge's listeners for enrolled clients (plan Task-1384 §1-2, M13):
 *
 * - the enrollment port, HTTPS with the edge's server certificate and no
 *   client certificate: `POST /enroll {code, publicKeyPem}` uses up a
 *   one-time code and answers `{clientId, certificatePem, caPem, modelPort,
 *   clientPort}`; an optional `mcpTokenHash` becomes the client's MCP token.
 *   With `approvalOrigin` (Task-1410), `POST /enroll/start` opens a request
 *   for the page to approve and `POST /enroll/poll {requestId}` collects it,
 *   answering the same fields (`enrollmentApproval.ts`). With
 *   `devboxApproval` (Task-1410 PR2), a start carrying a devbox's proof of
 *   its owner is approved without a click when the proof holds
 *   (`devboxProof.ts`, `ClientRegistry.approveAutomatically`);
 * - the model port, HTTP over mutual TLS, the same routes as the loopback
 *   listener through a forwarder that spends only the calling client's
 *   leases, and serves its requests without a lease token from its user's
 *   machine pool (Task-1424, `machinePool.ts`), whose pins a client
 *   revocation drops;
 * - the client port, TLS with mutual TLS, serving gateway client 1.0
 *   (`clientMethods.ts`).
 *
 * The model port is a TLS server that hands each admitted socket to an
 * unlistened HTTP parser, not an `https.Server`: Bun 1.4.2 verifies client
 * certificates on an `https.Server` but its sockets have no
 * `getPeerCertificate()`, so the client could not be named (Task-1401). Its
 * request deadlines are ours (`modelConnection`), the same on both runtimes:
 * Node enforces an HTTP server's header and request timeouts only once that
 * server listens, and Bun's parser enforces none on a handed-in socket.
 *
 * With tools (Task-1397, `edgeTools.ts`), `/mcp` on the model port is the
 * edge's MCP endpoint and never reaches the forwarder. It needs the client's
 * certificate, no `Origin` header, and that client's MCP token, kept only as
 * its hash (`clientRegistry.ts`); each tool call reads the user's credential
 * from the vault and keeps nothing. Gateway client 1.x's `tools.list` and
 * `tools.call` (Task-1398), and 1.1's `tools.prepare` and `tools.apply`
 * (Task-1463 P6a), run the same host, with the same per-call vault read for
 * the client's user from the registry; a client's `tools.call` of a write
 * tool is refused there before any read.
 *
 * The user's tool exposure policy (Task-1551, `toolExposure.ts`), loaded
 * from `stateDir` at start, reaches the host only as each caller's `exposed`
 * predicate for its channel (`pandeck` for `tools.*`, `mcp` for `/mcp`):
 * the host lists, refuses and logs by it, this listener builds no tool
 * answer. A 1.13 client's `tools.list` also names the Pandeck-hosted tools
 * turned off (`localToolsOff`), its `github.api` may name its tool, and
 * after a change `toolsChanged` tells that user's 1.13 connections.
 *
 * Gateway client 1.19's settings methods (Task-1652, `settingsProfiles.ts`)
 * read and write the client's user's settings profile, opened from
 * `stateDir` at start; a write that touched something pushes exactly its
 * touched events as `settings.events` to that user's 1.19 connections.
 *
 * Gateway client 1.5's `git.pushTicket` (Task-1447, `gitPush.ts`) mints a
 * push ticket for the calling client and one repository, in edge memory
 * only; no vault call and no GitHub credential.
 *
 * Gateway client 1.6's `github.api` (Task-1448, `githubApi.ts`) forwards an
 * allowlisted GitHub API call with the client's user's own GitHub token,
 * read from the vault per call; it writes its own log line.
 *
 * Gateway client 1.8's `forgejo.api` (Task-1607, `forgejoApi.ts`) forwards
 * an allowlisted Forgejo API call to the instance the page config pins, with
 * the client's user's Forgejo token read from the vault per call; it writes
 * its own log line.
 *
 * Git push (Task-1447): a model-port connection that negotiates ALPN
 * `pandeck-push/1` (the model server alone offers it) goes to the raw push
 * handler (`gitPushRoute.ts`) instead of the HTTP parser; every other offer
 * is the model path, unchanged. A `/github-git/` request on the HTTP parser
 * is refused `not-push`. Every push line and record shows only fixed paths.
 *
 * The gateway's CA is the only trust root on both mutual-TLS ports. The
 * client is the common name of its certificate, matched by fingerprint, and
 * is checked on every connection and again on every request and method, so a
 * revocation takes effect at once. The CA and the edge's server certificate
 * live in `edge-tls.json`, the clients in `clients.json` (`clientRegistry.ts`),
 * both under the state directory.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { normalizeForgejoInstance } from "../../../shared/forgejoInstance.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import {
  WorkerConnection,
  WorkerMethodError,
  WorkerRequestError,
  type ConnectionLimits,
  type MethodContext,
  type MethodHandler,
} from "../workerProtocol/connection.ts";
import { createPrivateJsonFile } from "../privateJsonFile.ts";
import {
  ACCOUNT_ROUTING_MINOR,
  CLIENT_METHODS,
  CLIENT_REVOKED,
  CODER_API_MINOR,
  COMPAT_ACCOUNTS_MINOR,
  GATEWAY_CLIENT_PROTOCOL,
  GATEWAY_CLIENT_VERSION,
  GMAIL_WATCH_MINOR,
  LOGIN_CLEAR_MINOR,
  SCHEDULE_WAKE_MINOR,
  SETTINGS_MINOR,
  SLACK_WATCH_MINOR,
  TOOL_CARD_PAYLOAD_MINOR,
  TOOLS_CHANGED_MINOR,
  UNKNOWN_ACCOUNT,
  decodeAccountId,
  decodeAccountUpdate,
  decodeClientGrant,
  decodeCoderClientInput,
  decodeCompatSave,
  decodeGitCredentialRequest,
  decodeGitPushTicketRequest,
  decodeIntegration,
  decodeIntegrationSet,
  decodeIntegrationStatusRequest,
  decodeLoginClear,
  decodeScheduleWakeAttended,
  decodeScheduleWakeRelease,
  decodeScheduleWakeSet,
  decodeSettingsItems,
  decodeSettingsSubscribe,
  decodeSettingsWrite,
  decodeToolApply,
  decodeToolCall,
  decodeJiraApiRequest,
  decodeSlackWatchRequest,
  decodeGmailWatchRequest,
  decodeKeyedApiRequest,
  decodeTempoApiRequest,
  decodeToolPrepare,
  decodeUploadOpen,
  decodeUploadPut,
  decodeUploadRelease,
  integrationFailure,
  isIntegrationFailure,
  decodeLoginId,
  decodeLoginInput,
  decodeLoginStart,
  encodeClientMessage,
  encodeCoderClientAnswer,
  gatewayClientSpeaks,
  settingsFailure,
  shownClientVersion,
  type ClientAccount,
  type ForgejoStatusAnswer,
  type KeyedStatusAnswer,
  type StatusIntegration,
} from "./clientMethods.ts";
import type { CompatFillOutcome } from "./compatAccounts.ts";
import type { CompatDiscoveryLimits } from "./compatDiscovery.ts";
import type { CompatUpstream } from "./compatUpstream.ts";
import {
  ClientRegistry,
  ClientRegistryLockedError,
  ENROLLMENT_REQUEST_TTL_MS,
  isHash,
  mcpTokenMatches,
  newClientId,
  type AccountRouting,
  type GatewayClient,
} from "./clientRegistry.ts";
import type { DevboxApproval } from "./devboxProof.ts";
import {
  exposureCatalog,
  openToolExposure,
  type ToolChannel,
  type ToolExposure,
} from "./toolExposure.ts";
import { openMcpGrants, type McpGrants } from "./mcpGrants.ts";
import {
  openSettingsProfiles,
  type SettingsEvent,
} from "./settingsProfiles.ts";
import { createGitCredentialGate, gitCredentialFor } from "./gitCredential.ts";
import { createGithubApi, type GithubApiLimits } from "./githubApi.ts";
import { githubCoverage } from "./githubCoverage.ts";
import { createForgejoApi, type ForgejoApiLimits } from "./forgejoApi.ts";
import { createCoderApi, WAKE_PROBE_TIMEOUT_MS } from "./coderApi.ts";
import { openScheduleWakes } from "./scheduleWakes.ts";
import {
  createPushTickets,
  gitPushRefusal,
  gitPushShownPath,
  pushTicketFor,
} from "./gitPush.ts";
import {
  createGitPushRoute,
  PUSH_ALPN,
  type GitPushEvent,
  type GitPushLimits,
  type GitPushRoute,
  type GitPushTimers,
} from "./gitPushRoute.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import type {
  CredentialOutcome,
  EdgeTools,
  TransferTiming,
  UploadScope,
} from "./edgeTools.ts";
import {
  isTransferTarget,
  TRANSFER_SHOWN_PATH,
  type AdmittedClient,
  type ConnectRefusal,
  type LocalAnswer,
  type RawObservation,
  type TraceRequest,
  type MachineAccess,
} from "./forward.ts";
import { createRelayDedup, RELAY_RID } from "./relayDedup.ts";
import {
  createRelayObservations,
  type ObservationsCommitted,
} from "./relayObservations.ts";
import type { RequestLog } from "./requestLog.ts";
import { MachinePool, type MachinePinRecord } from "./machinePool.ts";
import { LoginRefusal, type LoginActor } from "./logins.ts";
import {
  createUserOperations,
  PAGE_ENROLLMENT_LIMITS,
  UserOperationRefusal,
  type GithubPatStatus,
  type UserAccountRecord,
  type UserOperations,
} from "./userOperations.ts";
import type { VaultPort } from "./vaultPort.ts";
import {
  INVALID_PARAMS,
  OWNER_CONFLICT,
  STATE_WRITE_FAILED,
  UNKNOWN_LEASE,
  decodeLeaseRevoke,
  decodeLeaseSessionBind,
  decodeWorkerReconcile,
  encodeControlDone,
  encodeLeaseGranted,
  encodeLeaseRevoked,
  encodeLeasesRevoked,
} from "./controlMethods.ts";
import type { LeaseBinding, LeaseTable } from "./leases.ts";
import {
  isLoginProfile,
  type LoginProfile,
  type ProfileRegistry,
} from "./profiles.ts";
import { refusalResponse } from "./refusals.ts";
import type { KeyedService, KeyedServices } from "./apiKeyRecord.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { StateWriteError } from "./state.ts";
import {
  POLL_ADVICE_SECONDS,
  PollLimiter,
  decodePoll,
  decodeStart,
  registryRefused,
  type AutomaticRefused,
} from "./enrollmentApproval.ts";
import {
  clientPublicKey,
  edgeTlsFor,
  issueClientCertificate,
  type EdgeTls,
} from "./x509.ts";

/**
 * What a client may make the edge buffer or run (Task-1441 P7a, AC3): its
 * messages are small (a tool call, an apply's approved items, an upload's
 * `uploads.put` of at most 1 MiB, Task-1441 P8a), so the 100 MiB file answers
 * only ever travel the other way and an upload arrives in chunks, one at a
 * time.
 */
export const CLIENT_LIMITS: ConnectionLimits = {
  maxMessageBytes: 2 * 1024 * 1024,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxPartialMessages: 8,
  maxServing: 256,
};
/**
 * Methods that write their own one line per call (Task-1448 AC4), so the
 * wrapper adds none.
 */
const SELF_LOGGED_METHODS: ReadonlySet<string> = new Set([
  CLIENT_METHODS.githubApi,
  CLIENT_METHODS.forgejoApi,
  CLIENT_METHODS.coderApi,
]);
/** The one method whose byte stream reaches its handler uncopied (F004a). */
const UPLOAD_PUT_METHODS: ReadonlySet<string> = new Set([
  CLIENT_METHODS.uploadsPut,
]);
/**
 * How long a file answer's last frame may wait to flush before the edge ends
 * that client's connection (H1): `FILE_TRANSFER_MS` 60 s plus a margin.
 */
const FILE_OUTPUT_MS = 65_000;
const MAX_ENROLL_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 64;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const ENROLL_WINDOW_MS = 60_000;
const ENROLL_ATTEMPTS = 30;
const MAX_ENROLL_SOURCES = 4_096;
/** How long `integrations.set` and a checked status wait for Atlassian. */
const INTEGRATION_CHECK_MS = 15_000;

/**
 * The enrollment port's socket idle bounds: `baseMs` always, `proofMs`
 * while a start's devbox proof runs (at most 6 s plus two registry locks of
 * at most 1 s each), restored before the answer.
 */
interface EnrollIdle {
  baseMs: number;
  proofMs: number;
}

const ENROLL_IDLE: EnrollIdle = { baseMs: 10_000, proofMs: 15_000 };

/**
 * The model port's request deadlines, each a separate phase of a
 * connection:
 *
 * - `headersMs`: while the connection awaits a request (after the handshake,
 *   and whenever its last open request's response has ended), the next
 *   request's headers must be complete within this;
 * - `requestMs`: each request's body must be complete within this, counted
 *   from its headers, by its own timer;
 * - `idleMs`: while awaiting a request, the socket may stay silent this long.
 *
 * Nothing bounds a response: a long, quiet model stream is never cut.
 */
export interface ModelDeadlines {
  headersMs: number;
  requestMs: number;
  idleMs: number;
}

/** The values of Node's `https.Server` defaults the port had before. */
const MODEL_DEADLINES: ModelDeadlines = {
  headersMs: 60_000,
  requestMs: 300_000,
  idleMs: 5_000,
};

export interface ClientListenerOptions {
  /** Where the three ports bind; `127.0.0.1` unless given. */
  bindHost?: string;
  /** DNS names and IPs in the edge's server certificate; the first is its CN. */
  hosts?: string[];
  /** 0 (the default) picks a free port. */
  modelPort?: number;
  clientPort?: number;
  enrollPort?: number;
  /**
   * The gateway page's public origin. With it the enrollment port also
   * serves approval enrollment (`/enroll/start`, `/enroll/poll`), whose link
   * points there; without it both are unknown paths.
   */
  approvalOrigin?: string;
  /**
   * The gateway page offers "Sign in with Atlassian" (Task-1411 D2): on page
   * and client alike, a new API token is refused
   * `integration_sign_in_required` (`userOperations.ts`).
   */
  atlassianSignIn?: boolean;
  /**
   * The edge's `githubPersonalTokens` switch (Task-1566), read once at edge
   * start from the page's config: on, the page may store and check a user's
   * GitHub personal access token (`userOperations.ts`), the GitHub tools
   * on `tools.call` and `/mcp` route to it (`gatewayTools/github.ts`) and
   * `github.api` takes `credential: "pat"` (`githubApi.ts`). Off (the
   * default), no `github-pat` record is read, written or used.
   */
  githubPersonalTokens?: boolean;
  /** The PAT switch is on and the edge has no GitHub App preset. */
  githubPatOnly?: boolean;
  /**
   * The page config's `slack.userTokens` switch (Task-1620), read once at
   * edge start: on, the user's Slack credential is the token they pasted on
   * the page, the `slack-token` record, for the page (`userOperations.ts`)
   * and every Slack tool on `tools.call` and `/mcp`; no `slack` OAuth record
   * is read (ruling OD2: no fallback). Off (the default), no `slack-token`
   * record is read, written or used.
   */
  slackUserTokens?: boolean;
  /**
   * The page config's Forgejo instance (Task-1607), read once at edge start:
   * the only place `forgejo.api` sends a user's Forgejo token. Absent, it
   * answers `forgejo_not_configured`.
   */
  forgejoBaseUrl?: string;
  /** The pinned origin for Coder workspace management, not for enrollment. */
  coderDeploymentUrl?: string;
  /**
   * The edge's `context7` and `braveSearch` switches (Task-1609) and its
   * `tempo` switch (Task-1608), read once at edge start from the page's
   * config: on, the page may store and check that service's key
   * (`userOperations.ts`) and `keyed.api` (Tempo: `tempo.api`) forwards with
   * it. Off (the default), its record is never read, written or used, and
   * the call answers `keyed_not_offered` (`tempo_not_offered`) before any
   * vault read.
   */
  keyedServices?: KeyedServices;
  /**
   * Zero-click enrollment (Task-1410 PR2), only with `approvalOrigin`: a
   * start's devbox proof is checked and, when it holds, the request approved
   * at once. Without it a proof is ignored (`not_configured`).
   */
  devboxApproval?: DevboxApproval;
}

interface ClientListenerDeps {
  stateDir: string;
  requests?: Pick<RequestLog, "record">;
  onObservationsCommitted?:
    ((event: ObservationsCommitted) => void) | undefined;
  relayDedupIntervals?: number | undefined;
  leases: LeaseTable;
  profiles: ProfileRegistry;
  /** The forwarding pairs; edge-owned compatible accounts fill them. */
  compat: CompatUpstream;
  /** The profiles renewal found needing a login. */
  needsLogin: () => string[];
  /**
   * Builds the model forwarder, with `clientOf: peerClientId`, the
   * listener's machine path and the fill for edge-owned compatible accounts
   * (Task-1610).
   */
  forwarder: (
    machine: MachineAccess,
    compatFill: (profileId: string) => Promise<CompatFillOutcome>,
  ) => {
    handleRequest: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      admitted: AdmittedClient,
    ) => void;
    observeLocal: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      admitted?: AdmittedClient,
      shownPath?: string,
    ) => LocalAnswer;
    observeRaw: (
      req: TraceRequest,
      admitted: AdmittedClient | undefined,
      shownPath: string,
    ) => RawObservation;
    refuseConnect: (
      req: http.IncomingMessage,
      socket: Duplex,
      head: Buffer,
      admitted: AdmittedClient | undefined,
      refusal: ConnectRefusal,
    ) => void;
  };
  /** The saved machine pins and their writer; without them, memory only. */
  machinePins?:
    | {
        restored: readonly MachinePinRecord[];
        persist: (records: MachinePinRecord[]) => void;
      }
    | undefined;
  log: (line: string) => void;
  now?: () => number;
  /** The vault's side of logins and integration credentials. */
  vault: Pick<
    VaultPort,
    | "login"
    | "newTokenFile"
    | "discardCredential"
    | "integrationPut"
    | "integrationGet"
    | "integrationClear"
    | "integrationConnect"
    | "githubToken"
  >;
  /** The edge's tools; without them `/mcp` answers 400 and integrations refuse. */
  tools?: EdgeTools | undefined;
  /** Test seam: shorter model-port deadlines; no entry passes it. */
  modelDeadlines?: ModelDeadlines | undefined;
  /**
   * Test seam: a shorter Atlassian check deadline than
   * `INTEGRATION_CHECK_MS`; no entry passes it.
   */
  integrationCheckMs?: number | undefined;
  /**
   * Test seam: a shorter file-answer drain bound than `FILE_OUTPUT_MS`; no
   * entry passes it.
   */
  fileOutputMs?: number | undefined;
  /** Test seam: shorter enrollment-port idle bounds; no entry passes it. */
  enrollIdle?: EnrollIdle | undefined;
  /**
   * Test seam: where the push route connects for github.com, its TLS name
   * still `github.com`; no entry passes it.
   */
  githubGitEndpoint?: TokenEndpoint | undefined;
  /** Test seam: the push route's shorter bounds; no entry passes it. */
  gitPushLimits?: Partial<GitPushLimits> | undefined;
  /**
   * Test seam: where `github.api` connects for api.github.com, its TLS name
   * still `api.github.com`; no entry passes it.
   */
  githubApiEndpoint?: TokenEndpoint | undefined;
  /** Test seam: `github.api`'s shorter bounds; no entry passes it. */
  githubApiLimits?: Partial<GithubApiLimits> | undefined;
  /**
   * Test seam: where `forgejo.api` connects for the pinned instance, its TLS
   * name still the instance's; no entry passes it.
   */
  forgejoApiEndpoint?: TokenEndpoint | undefined;
  /** Tests only: moves the connection, not the Coder origin. */
  coderEndpoint?: TokenEndpoint | undefined;
  /** Tests only: drive the real Coder and probe abort signals. */
  coderDeadline?: ((ms: number) => AbortSignal) | undefined;
  /** Tests only: replace the Schedule wake timer, not the clock or deadlines. */
  scheduleWakeTimer?:
    ((callback: () => void, delay: number) => () => void) | undefined;
  /** Test seam: `forgejo.api`'s other bounds; no entry passes it. */
  forgejoApiLimits?: Partial<ForgejoApiLimits> | undefined;
  /**
   * Test seam: where each Context7 or Brave key check connects, its TLS
   * name still the fixed origin's; no entry passes it.
   */
  apiKeyEndpoints?: Partial<Record<KeyedService, TokenEndpoint>> | undefined;
  /** Test seam: the CA a page discovery's https endpoint is checked against. */
  compatCa?: string | string[] | undefined;
  /** Test seam: a page discovery's shorter bounds; no entry passes it. */
  compatDiscoveryLimits?: CompatDiscoveryLimits | undefined;
  /** Test seam: the push route's stamps, numbers only. */
  gitPushDebug?: ((event: GitPushEvent) => void) | undefined;
  /** Tests only: drive the push route's timers. */
  gitPushTimers?: GitPushTimers | undefined;
}

export interface RunningClientListener {
  readonly modelPort: number;
  readonly clientPort: number;
  readonly enrollPort: number;
  /** The gateway's CA, PEM: what a relay trusts the edge with. */
  readonly caPem: string;
  /** The model port's deadlines in force. */
  readonly modelDeadlines: Readonly<ModelDeadlines>;
  /** The push route's slots and live connections, counts only. */
  readonly gitPush: Pick<GitPushRoute, "inFlight" | "connections">;
  readonly registry: ClientRegistry;
  /** The clients' machine pools: pins, benches and machine leases. */
  readonly machinePool: MachinePool;
  /**
   * The user-scoped account and login operations, which the client methods
   * and the gateway page both use.
   */
  readonly userOperations: UserOperations;
  /** Owner-bound Coder operations for the client and page, never the edge tool host. */
  readonly coderApi: ReturnType<typeof createCoderApi>;
  /** Adds or replaces a user's account and tells its clients. */
  putAccount(account: UserAccountRecord): void;
  /** Removes an account, revokes its leases and tells its clients. */
  removeAccount(profileId: string): void;
  /** Sends every connected client its user's accounts again. */
  accountsChanged(): void;
  /** The users' tool exposure policy (Task-1551), for the gateway page. */
  readonly toolExposure: ToolExposure;
  /**
   * Tells `userId`'s 1.13 connections that their tool exposure policy
   * changed (`tools.changed`), after a successful set.
   */
  toolsChanged(userId: string): void;
  /** Direct `/mcp` connections' grants (`mcpGrants.ts`), for the page. */
  readonly mcpGrants: McpGrants;
  /** Every scope `/mcp` has a tool for, with those tools, sorted. */
  mcpScopes(): McpScope[];
  /**
   * `/mcp` for a direct connection the page's OAuth gate authenticated: the
   * same handler as an enrolled client's, as the grant's user, offering only
   * tools the user's `/mcp` switches and the grant's scopes both allow.
   */
  handleGrantMcp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    grant: { userId: string; grantId: string },
  ): void;
  /**
   * `/mcp-transfer/<id>` on the page (Task-1470 D2): admitted only for a
   * direct address whose grant is still live and its user's, while the
   * user's `/mcp` switches and the grant's scopes still offer an upload
   * tool. `timing` lifts the page's body bound once admitted.
   */
  handleGrantTransfer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    timing: TransferTiming,
  ): void;
  /** Whether an upload used `req`'s socket (AC4), for the page. */
  heldByTransfer(req: http.IncomingMessage): boolean;
  /** Marks and closes an upload refused by the page before dispatch (AC4). */
  closeRefusedTransfer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void;
  close(): Promise<void>;
}

/** One scope a direct `/mcp` connection can be granted. */
interface McpScope {
  scope: string;
  integration: string;
  effect: "read" | "write";
  tools: string[];
}

/** `<integration>:<effect>`, the integration being the name's first word. */
function mcpScopeName(name: string, effect: "read" | "write"): string {
  return `${name.split("_", 1)[0]}:${effect}`;
}

function mcpScopes(scopeOf: ReadonlyMap<string, string>): McpScope[] {
  const byScope = new Map<string, McpScope>();
  for (const [name, scope] of scopeOf) {
    const [integration, effect] = scope.split(":") as [
      string,
      "read" | "write",
    ];
    const entry = byScope.get(scope) ?? {
      scope,
      integration,
      effect,
      tools: [],
    };
    entry.tools.push(name);
    byScope.set(scope, entry);
  }
  return [...byScope.values()]
    .map((entry) => ({ ...entry, tools: entry.tools.sort() }))
    .sort((a, b) => a.scope.localeCompare(b.scope));
}

/** The peer's certificate identity on an authorized mutual-TLS socket. */
function peerIdentity(
  socket: net.Socket,
): { clientId: string; fingerprint: string } | undefined {
  const tlsSocket = socket as tls.TLSSocket;
  if (!tlsSocket.authorized || !tlsSocket.getPeerCertificate) return undefined;
  const cert = tlsSocket.getPeerCertificate();
  const cn = cert?.subject?.CN;
  const clientId = Array.isArray(cn) ? undefined : cn;
  return clientId && cert.fingerprint256
    ? { clientId, fingerprint: cert.fingerprint256 }
    : undefined;
}

/** The client id the request's certificate names, for the forwarder. */
export function peerClientId(
  req: Pick<http.IncomingMessage, "socket">,
): string | undefined {
  return peerIdentity(req.socket)?.clientId;
}

/** One model-port connection's deadlines, from its handoff to HTTP. */
export interface ModelConnection {
  /** Called on each request's `request` event, before any handling. */
  request(req: http.IncomingMessage, res: http.ServerResponse): void;
}

/**
 * Enforces `ModelDeadlines` on a socket through public events only. A request
 * is open from its `request` event until its response finishes or closes;
 * pipelined requests can be open together. The connection awaits a request
 * (headers timer and socket idle timeout) only at the handoff and whenever
 * the count of open requests drops to zero, and any request ends that. Each
 * request's body timer is its own, cleared only by its own `end` or `close`.
 * Every expiry destroys the socket, whose `close` clears every timer.
 */
export function modelConnection(
  socket: net.Socket,
  deadlines: ModelDeadlines,
): ModelConnection {
  let open = 0;
  let headers: NodeJS.Timeout | undefined;
  const bodies = new Set<NodeJS.Timeout>();
  const expire = (): void => {
    socket.destroy();
  };
  const awaitRequest = (): void => {
    clearTimeout(headers);
    headers = setTimeout(expire, deadlines.headersMs);
    socket.setTimeout(deadlines.idleMs);
  };
  socket.on("timeout", expire);
  socket.once("close", () => {
    clearTimeout(headers);
    for (const timer of bodies) clearTimeout(timer);
    bodies.clear();
    socket.setTimeout(0);
  });
  awaitRequest();
  return {
    request(req, res) {
      open++;
      clearTimeout(headers);
      headers = undefined;
      socket.setTimeout(0);
      const body = setTimeout(expire, deadlines.requestMs);
      bodies.add(body);
      const received = (): void => {
        clearTimeout(body);
        bodies.delete(body);
      };
      req.once("end", received);
      req.once("close", received);
      let ended = false;
      const responded = (): void => {
        if (ended) return;
        ended = true;
        if (--open === 0 && !socket.destroyed) awaitRequest();
      };
      res.once("finish", responded);
      res.once("close", responded);
    },
  };
}

function loadEdgeTls(stateDir: string, hosts: string[]): EdgeTls {
  const file = createPrivateJsonFile(
    join(stateDir, "edge-tls.json"),
    "gateway edge TLS",
    { privateDirectory: "enforce" },
  );
  const existing = file.read<EdgeTls, EdgeTls | undefined>((value) => value);
  const next = edgeTlsFor(hosts, existing);
  if (next !== existing) file.write(next);
  return next;
}

async function listen(
  server: net.Server,
  port: number,
  host: string,
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

function json(
  res: http.ServerResponse,
  status: number,
  value: unknown,
  headers: http.OutgoingHttpHeaders = {},
): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

export async function startClientListener(
  deps: ClientListenerDeps,
  options: ClientListenerOptions = {},
): Promise<RunningClientListener> {
  const { leases, profiles, log } = deps;
  const forgejoBaseUrl = normalizeForgejoInstance(options.forgejoBaseUrl);
  if (options.forgejoBaseUrl !== undefined && forgejoBaseUrl === undefined)
    throw new Error("forgejo.baseUrl is not an https:// instance URL");
  const now = deps.now ?? Date.now;
  const enrollIdle = deps.enrollIdle ?? ENROLL_IDLE;
  const bindHost = options.bindHost ?? "127.0.0.1";
  const edgeTls = loadEdgeTls(
    deps.stateDir,
    options.hosts ?? ["localhost", "127.0.0.1"],
  );
  const registry = new ClientRegistry(deps.stateDir, now, log);
  // The edge's tools are fixed at its start, so the policy's catalog is.
  const catalog = exposureCatalog(deps.tools?.host);
  const toolExposure = openToolExposure(deps.stateDir, catalog, log);
  // Direct `/mcp` connections (`docs/gateway-mcp.md`): their grants, and the
  // scope each `/mcp` tool falls under, `<integration>:<effect>`.
  const mcpGrants = openMcpGrants(deps.stateDir, now, log);
  const mcpScopeOf = new Map(
    catalog
      .filter((entry) => entry.mcp)
      .map((entry) => [entry.name, mcpScopeName(entry.name, entry.effect)]),
  );
  // Each user's settings profile (Task-1652); its `seq` lives only here.
  const settingsProfiles = openSettingsProfiles(deps.stateDir, log);
  const settingsSeq = new Map<string, number>();
  const relayDedup = createRelayDedup({
    now,
    log,
    ...(deps.relayDedupIntervals === undefined
      ? {}
      : { maxIntervals: deps.relayDedupIntervals }),
  });
  const observations = deps.requests
    ? createRelayObservations({
        hosts: edgeTls.hosts,
        certificate: edgeTls.serverCertPem,
        dedup: relayDedup,
        requests: deps.requests,
        now,
        log,
        onCommitted: deps.onObservationsCommitted,
      })
    : undefined;
  // Usable accounts and their Priority are read per selection, so account,
  // login and Priority changes reach the pools without a call here. Enterprise
  // is not passed: machine sessions carry no enterprise requirement.
  const machinePool = new MachinePool({
    leases,
    accountRoutingOf: (userId) => registry.accountRoutingOf(userId),
    profile: (profileId) => profiles.get(profileId),
    needsLogin: deps.needsLogin,
    now,
    persist: deps.machinePins?.persist,
    log,
  });
  try {
    machinePool.restore(deps.machinePins?.restored ?? []);
  } catch {
    // Its pins are loaded; a lease release that failed to save is retried by
    // the next sweep.
    log("machine pins: restore sweep failed; retried by the next sweep");
  }
  const sockets = new Set<net.Socket>();
  const authenticated = new Map<net.Socket, GatewayClient>();
  const knownClients = new Set<string>();
  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      authenticated.delete(socket);
    });
  };
  const mutualTls = {
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    key: edgeTls.serverKeyPem,
    cert: edgeTls.serverCertPem,
    ca: edgeTls.caCertPem,
    requestCert: true,
    rejectUnauthorized: true,
  };

  /** TLS verifies the chain, dates and key possession before the registry check. */
  const admitClient = (
    socket: net.Socket,
  ): GatewayClient | typeof CLIENT_REVOKED | undefined => {
    const identity = peerIdentity(socket);
    if (!identity) return undefined;
    const client = registry.matchCertificate(
      identity.clientId,
      identity.fingerprint,
    );
    if (!client) return undefined;
    if (client.revokedAt !== undefined) return CLIENT_REVOKED;
    authenticated.set(socket, client);
    knownClients.add(client.id);
    return client;
  };

  /** The socket's client while it is enrolled with that certificate. */
  const activeClient = (socket: net.Socket): GatewayClient | undefined => {
    const admission = admitClient(socket);
    return admission === CLIENT_REVOKED ? undefined : admission;
  };

  // --- accounts ---------------------------------------------------------

  /**
   * The user's accounts as a peer of `peerVersion` reads them: compatible
   * accounts from 1.9 (Task-1610), login status from 1.17 (Task-1616),
   * Enterprise and Priority from 1.18 (Task-1645).
   */
  const accountsOf = (
    userId: string,
    peerVersion: string | undefined,
  ): ClientAccount[] => {
    const accounts: ClientAccount[] = [
      ...(gatewayClientSpeaks(peerVersion, LOGIN_CLEAR_MINOR)
        ? userOperations.accounts(userId)
        : userOperations
            .accounts(userId)
            .map(({ loginRunning: _, ...account }) => account)),
      ...(gatewayClientSpeaks(peerVersion, COMPAT_ACCOUNTS_MINOR)
        ? userOperations.compatAccounts(userId)
        : []),
    ];
    if (!gatewayClientSpeaks(peerVersion, ACCOUNT_ROUTING_MINOR))
      return accounts;
    const routing = registry.accountRoutingOf(userId);
    return accounts.map((account) => ({
      ...account,
      ...(routing.get(account.id) ?? { enterprise: false, priority: 0 }),
    }));
  };

  /**
   * What a grant binds for the user's own account: a login's token file, or
   * an edge-owned compatible account with none (Task-1610).
   */
  const grantBinding = (userId: string, accountId: string): LeaseBinding => {
    const compatible = userOperations.ownedCompat(userId, accountId);
    if (compatible)
      return { profileId: compatible.id, provider: "openai-compatible" };
    const profile = ownedAccount(userId, accountId);
    return {
      profileId: profile.id,
      provider: profile.provider,
      tokenFile: profile.tokenFile,
    };
  };

  /** The user's login account by id, or the unknown-account failure. */
  const ownedAccount = (userId: string, accountId: string): LoginProfile => {
    const profile = profiles.get(accountId);
    if (
      !profile ||
      !isLoginProfile(profile) ||
      registry.ownerOf(accountId) !== userId
    )
      throw new WorkerMethodError(
        UNKNOWN_ACCOUNT,
        "The gateway holds no such account for this user.",
      );
    return profile;
  };

  const connections = new Map<WorkerConnection, GatewayClient>();

  const revokeClient = (clientId: string): void => {
    scheduleWakes.revoke(clientId);
    // Remove before cancellation: a driver's final event must not push again.
    for (const [connection, client] of connections) {
      if (client.id !== clientId) continue;
      connections.delete(connection);
      connection.end("the client is no longer active");
    }
    for (const [socket, client] of authenticated)
      if (client.id === clientId) socket.destroy();
    userOperations.endActor({ kind: "client", id: clientId });
    // Before the leases: dropping pins never throws, a failed lease save may.
    machinePool.dropClient(clientId);
    leases.revokeWhere(
      (record) => record.owner.clientId === clientId,
      "session-ended",
    );
  };

  const canPush = (
    connection: WorkerConnection,
    client: GatewayClient,
  ): boolean => {
    try {
      if (registry.active(client.id, client.fingerprint)) return true;
      revokeClient(client.id);
    } catch {
      connections.delete(connection);
      connection.end("the client registry is unavailable");
      log("client registry unavailable");
    }
    return false;
  };

  const accountsChanged = (minor?: number): void => {
    for (const [connection, client] of connections) {
      if (
        minor !== undefined &&
        !gatewayClientSpeaks(connection.peerVersion, minor)
      )
        continue;
      if (!canPush(connection, client)) continue;
      try {
        connection
          .request(
            CLIENT_METHODS.accountsChanged,
            encodeClientMessage({
              accounts: accountsOf(client.userId, connection.peerVersion),
            }),
          )
          .catch(() => log(`client ${client.id} accounts.changed: failed`));
      } catch {
        connections.delete(connection);
        connection.end("the client registry is unavailable");
        log("client registry unavailable");
      }
    }
  };

  /** `tools.changed {}` to `userId`'s 1.13 connections only (Task-1551). */
  const toolsChanged = (userId: string): void => {
    for (const [connection, client] of connections) {
      if (client.userId !== userId) continue;
      if (!gatewayClientSpeaks(connection.peerVersion, TOOLS_CHANGED_MINOR))
        continue;
      if (!canPush(connection, client)) continue;
      try {
        connection
          .request(CLIENT_METHODS.toolsChanged, encodeClientMessage({}))
          .catch(() => log(`client ${client.id} tools.changed: failed`));
      } catch {
        connections.delete(connection);
        connection.end("the client registry is unavailable");
        log("client registry unavailable");
      }
    }
  };

  /**
   * `settings.events` with exactly a write's touched events to every 1.19
   * connection of `userId`, the writer's included (Task-1652). One frame,
   * one more `seq`; a failed send is logged, never retried.
   */
  const settingsChanged = (
    userId: string,
    namespace: string,
    events: SettingsEvent[],
  ): void => {
    const seq = (settingsSeq.get(userId) ?? 0) + 1;
    settingsSeq.set(userId, seq);
    for (const [connection, client] of connections) {
      if (client.userId !== userId) continue;
      if (!gatewayClientSpeaks(connection.peerVersion, SETTINGS_MINOR))
        continue;
      if (!canPush(connection, client)) continue;
      try {
        connection
          .request(
            CLIENT_METHODS.settingsEvents,
            encodeClientMessage({ namespace, seq, events }),
          )
          .catch(() => log(`client ${client.id} settings.events: failed`));
      } catch {
        connections.delete(connection);
        connection.end("the client registry is unavailable");
        log("client registry unavailable");
      }
    }
  };

  const putAccount = (
    { userId, ...profile }: UserAccountRecord,
    routing?: Partial<AccountRouting>,
  ): void => {
    profiles.upsert(profile);
    registry.setAccountOwner(profile.id, userId, routing);
    accountsChanged();
  };

  const removeAccount = (profileId: string): void => {
    profiles.remove(profileId);
    leases.revokeWhere(
      (record) => record.profileId === profileId,
      "profile-removed",
    );
    registry.removeAccount(profileId);
    accountsChanged();
  };

  const isClientActive = (clientId: string): boolean => {
    try {
      return registry
        .clients()
        .some(
          (client) => client.id === clientId && client.revokedAt === undefined,
        );
    } catch {
      return false;
    }
  };

  /** The client as a login actor: active while enrolled and not revoked. */
  const actorOf = (client: GatewayClient): LoginActor => ({
    kind: "client",
    id: client.id,
    userId: client.userId,
    active: () => isClientActive(client.id),
  });

  /** A fresh deadline, created where each check starts. */
  const checkSignal = (): AbortSignal =>
    AbortSignal.timeout(deps.integrationCheckMs ?? INTEGRATION_CHECK_MS);

  const githubPersonalTokens = options.githubPersonalTokens === true;
  const keyedServices: KeyedServices = {
    context7: options.keyedServices?.context7 === true,
    brave: options.keyedServices?.brave === true,
    tempo: options.keyedServices?.tempo === true,
  };
  const slackUserTokens = options.slackUserTokens === true;
  const userOperations = createUserOperations({
    vault: deps.vault,
    atlassianSignIn: options.atlassianSignIn === true,
    githubPersonalTokens,
    githubEndpoint: deps.githubApiEndpoint,
    slackUserTokens,
    forgejoBaseUrl,
    forgejoEndpoint: deps.forgejoApiEndpoint,
    coderDeploymentUrl: options.coderDeploymentUrl,
    coderEndpoint: deps.coderEndpoint,
    keyedServices,
    apiKeyEndpoints: deps.apiKeyEndpoints,
    now,
    integrations: () => deps.tools?.integrations,
    checkSignal,
    registry,
    clientRevoked: (clientId) => revokeClient(clientId),
    profiles,
    ownerOf: (profileId) => registry.ownerOf(profileId),
    accountsOf: (userId) => registry.accountsOf(userId),
    needsLogin: deps.needsLogin,
    putAccount,
    removeAccount,
    compat: deps.compat,
    compatCa: deps.compatCa,
    compatDiscoveryLimits: deps.compatDiscoveryLimits,
    loginChanged: () => accountsChanged(LOGIN_CLEAR_MINOR),
    // Only a client's connections take events; a session reads its login.
    send: (actor, loginId, accountId, event) => {
      if (actor.kind !== "client") return;
      for (const [connection, client] of connections)
        if (client.id === actor.id && canPush(connection, client))
          connection
            .request(
              CLIENT_METHODS.loginEvent,
              encodeClientMessage({ loginId, accountId, event }),
            )
            .catch(() => log(`client ${client.id} logins.event: failed`));
    },
    log,
  });

  const coderApi = createCoderApi({
    deploymentUrl: options.coderDeploymentUrl,
    endpoint: deps.coderEndpoint,
    vault: deps.vault,
    users: userOperations,
    deadline: deps.coderDeadline,
    log,
  });

  function registryClients() {
    // Existing wake state implies a registry existed, even across a restart.
    return registry
      .clients(scheduleWakes.hasBindings())
      .filter((client) => client.revokedAt === undefined);
  }

  const scheduleWakes = openScheduleWakes({
    stateDir: deps.stateDir,
    coder: coderApi,
    now,
    log,
    timer: deps.scheduleWakeTimer,
    active: ({ id, userId }) =>
      registryClients().some(
        (client) => client.id === id && client.userId === userId,
      ),
    connected: (id) =>
      [...connections.values()].some((client) => client.id === id),
    async probe(id, preWrite) {
      const snapshot = [...connections]
        .filter(([, client]) => client.id === id)
        .map(([peer]) => peer);
      if (snapshot.length === 0 || preWrite.aborted) return false;
      const timeout =
        deps.coderDeadline?.(WAKE_PROBE_TIMEOUT_MS) ??
        AbortSignal.timeout(WAKE_PROBE_TIMEOUT_MS);
      const signal = AbortSignal.any([preWrite, timeout]);
      const pending = new Set(snapshot);
      let answered = false;
      let abort = () => {};
      const expired = new Promise<void>((resolve) => {
        abort = resolve;
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", abort, { once: true });
      });
      const settled = Promise.all(
        snapshot.map(async (peer) => {
          try {
            await peer.request(
              CLIENT_METHODS.scheduleWakeProbe,
              encodeClientMessage({}),
            );
            answered = true;
          } catch (error) {
            // Even unknown-method is an answer from the box. A local close isn't.
            if (error instanceof WorkerRequestError) answered = true;
          } finally {
            pending.delete(peer);
          }
        }),
      );
      await Promise.race([settled, expired]);
      signal.removeEventListener("abort", abort);
      if (signal.aborted)
        for (const peer of pending) peer.end("Schedule wake probe timed out");
      return answered;
    },
  });

  function requireScheduleWake(peerVersion: string | undefined) {
    if (!gatewayClientSpeaks(peerVersion, SCHEDULE_WAKE_MINOR))
      throw new WorkerMethodError(
        "schedule_wake_outdated",
        "Schedule wake requires gateway client 1.23.",
      );
  }

  /** A login refusal as the method error the client sees. */
  const loginCall = <T>(call: () => T): T => {
    try {
      return call();
    } catch (err) {
      if (err instanceof LoginRefusal)
        throw new WorkerMethodError(err.code, err.message);
      throw err;
    }
  };

  // --- gateway client 1.0 -----------------------------------------------

  type ClientMethod = (
    payload: Payload,
    client: GatewayClient,
    /** Aborts on the client's `cancel` or when its connection ends. */
    signal: AbortSignal,
    /** When the answer has left (Task-1441 P7a, H1). */
    context: MethodContext | undefined,
    /**
     * The connection's upload scope (Task-1441 P8a, v10 S1), made once per
     * connection; absent when the edge has no upload store.
     */
    uploads: UploadScope | undefined,
    /** The version the connection's handshake named. */
    peerVersion: string | undefined,
    openedAt: number,
  ) => Payload | Promise<Payload>;

  /** The connection's upload scope, or the fixed refusal. */
  const uploadScope = (uploads: UploadScope | undefined): UploadScope =>
    uploads ?? integrationFailure("tools_unavailable");

  /**
   * The user's integration credential, read from the vault on every call.
   * Slack's is the pasted token's `slack-token` record with the switch on
   * (Task-1620), else the `slack` OAuth record; never both.
   */
  const vaultCredential =
    (userId: string) =>
    (
      integration: "atlassian" | "slack" | "github" | "google",
      signal: AbortSignal,
    ): Promise<CredentialOutcome> =>
      deps.vault
        .integrationGet(
          userId,
          integration === "slack" && slackUserTokens
            ? "slack-token"
            : integration,
          { signal },
        )
        .catch(() => ({ ok: false, unavailable: true }));
  /**
   * A tool caller's credential reads: the user's integration credential,
   * and with the switch on (Task-1566) their GitHub personal access token
   * record; with it off the caller has no token read at all.
   */
  const toolCredentials = (userId: string) => ({
    credential: vaultCredential(userId),
    ...(githubPersonalTokens
      ? {
          githubPat: (signal: AbortSignal): Promise<CredentialOutcome> =>
            deps.vault
              .integrationGet(userId, "github-pat", { signal })
              .catch(() => ({ ok: false, unavailable: true })),
          githubCoverage: (
            accessToken: string,
            target: { owner: string; repo: string },
            signal: AbortSignal,
          ) =>
            githubCoverage(accessToken, target, {
              signal,
              endpoint: deps.githubApiEndpoint,
            }),
        }
      : {}),
  });
  /**
   * A direct grant's `/mcp` exposure: the user's `/mcp` switch
   * and the grant's scopes, both read per call.
   */
  const grantExposed =
    (userId: string, grantId: string) =>
    (name: string): boolean => {
      const scope = mcpScopeOf.get(name);
      return (
        scope !== undefined &&
        toolExposure.allows(userId, "mcp", name) &&
        (mcpGrants.scopesOf(grantId)?.includes(scope) ?? false)
      );
    };
  /** The edge's tool host, or the fixed refusal. */
  const toolHost = (): EdgeTools["host"] =>
    deps.tools?.host ?? integrationFailure("tools_unavailable");

  /**
   * The caller's channel predicate (Task-1551): the store's answer only;
   * the host builds and logs every refusal.
   */
  const exposedFor =
    (client: GatewayClient, channel: ToolChannel) =>
    (name: string): boolean =>
      toolExposure.allows(client.userId, channel, name);

  /** An integration refusal as the method error the client sees. */
  const integrationCall = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (err) {
      if (err instanceof UserOperationRefusal && isIntegrationFailure(err.code))
        integrationFailure(err.code);
      throw err;
    }
  };

  /**
   * One integration's status for its user. The credential views send only
   * what Settings shows, never a token, its kind, when it was added or a scope.
   */
  const integrationStatusOf = async (
    integration: StatusIntegration,
    userId: string,
    check: boolean,
  ): Promise<object> => {
    switch (integration) {
      case "atlassian":
        return userOperations.atlassianStatus(userId, { check });
      case "github": {
        let status: GithubPatStatus;
        try {
          status = await userOperations.githubPatStatus(userId, { check });
        } catch (err) {
          if (
            err instanceof UserOperationRefusal &&
            err.code === "integration_not_configured"
          )
            return { pat: null };
          throw err;
        }
        return {
          pat: status.configured
            ? {
                configured: true,
                login: status.login,
                ...(status.problem !== undefined
                  ? { problem: status.problem }
                  : {}),
              }
            : { configured: false },
        };
      }
      case "slack":
        return userOperations.slackStatus(userId);
      case "google": {
        const status = await userOperations.googleStatus(userId);
        return status.connected
          ? { connected: true, email: status.email }
          : status;
      }
      case "forgejo": {
        if (forgejoBaseUrl === undefined)
          return { token: null } satisfies ForgejoStatusAnswer;
        const status = await userOperations.forgejoStatus(userId, { check });
        return {
          token: status.configured
            ? {
                configured: true,
                ...(status.login !== undefined ? { login: status.login } : {}),
                ...(status.problem !== undefined
                  ? { problem: status.problem }
                  : {}),
              }
            : { configured: false },
        } satisfies ForgejoStatusAnswer;
      }
      case "context7":
      case "brave": {
        if (!keyedServices[integration])
          return { key: null } satisfies KeyedStatusAnswer;
        const status = await userOperations.apiKeyStatus(integration, userId, {
          check,
        });
        return {
          key: status.configured
            ? {
                configured: true,
                ...(status.problem !== undefined
                  ? { problem: status.problem }
                  : {}),
              }
            : { configured: false },
        } satisfies KeyedStatusAnswer;
      }
    }
  };

  /**
   * At most 8 `git.credential` calls in flight per client (Task-1446 P-8),
   * each holding its slot until the vault answers or times out.
   */
  const gitCredentials = createGitCredentialGate(8);
  /**
   * Push tickets (Task-1447, 1.5's `git.pushTicket`): edge memory only, as
   * hashes, each for the calling client and one repository.
   */
  const pushTickets = createPushTickets();
  /**
   * `github.api` (Task-1448): its slots are per client and per edge, its
   * user the client's from the registry, its log line its own.
   */
  const githubApi = createGithubApi({
    vault: deps.vault,
    githubPersonalTokens,
    toolOff: (userId, tool) => !toolExposure.allows(userId, "pandeck", tool),
    log,
    endpoint: deps.githubApiEndpoint,
    limits: deps.githubApiLimits,
  });
  /**
   * `forgejo.api` (Task-1607): as `github.api`, with the pinned instance
   * and a large-answer sub-pool.
   */
  const forgejoApi = createForgejoApi({
    vault: deps.vault,
    instance: forgejoBaseUrl,
    log,
    endpoint: deps.forgejoApiEndpoint,
    limits: deps.forgejoApiLimits,
  });

  const methods: Record<string, ClientMethod> = {
    [CLIENT_METHODS.hello]: (_payload, client) =>
      encodeClientMessage({
        clientId: client.id,
        userId: client.userId,
        forgejoInstance: forgejoBaseUrl ?? null,
      }),
    [CLIENT_METHODS.listAccounts]: (
      _payload,
      client,
      _signal,
      _context,
      _uploads,
      peerVersion,
    ) =>
      encodeClientMessage({ accounts: accountsOf(client.userId, peerVersion) }),
    [CLIENT_METHODS.grant]: (payload, client) => {
      const grant = decodeClientGrant(payload);
      return encodeLeaseGranted(
        leases.grant(grantBinding(client.userId, grant.accountId), {
          kind: "engine",
          owner: {
            workerId: grant.workerId,
            ...(grant.sessionId !== undefined
              ? { sessionId: grant.sessionId }
              : {}),
            clientId: client.id,
          },
        }),
      );
    },
    [CLIENT_METHODS.clientLease]: (payload, client) => {
      const binding = grantBinding(client.userId, decodeAccountId(payload));
      // One per account and client: the client asks again after a restart.
      leases.revokeWhere(
        (record) =>
          record.kind === "server" &&
          record.owner.clientId === client.id &&
          record.profileId === binding.profileId,
        "session-ended",
      );
      return encodeLeaseGranted(
        leases.grant(binding, {
          kind: "server",
          owner: { serverBootId: `client:${client.id}`, clientId: client.id },
        }),
      );
    },
    [CLIENT_METHODS.bindSession]: (payload, client) => {
      const { leaseId, sessionId } = decodeLeaseSessionBind(payload);
      const outcome =
        leases.clientOf(leaseId) === client.id
          ? leases.bindSession(leaseId, sessionId)
          : "unknown";
      if (outcome === "unknown")
        throw new WorkerMethodError(
          UNKNOWN_LEASE,
          "The gateway holds no live lease by this id.",
        );
      if (outcome === "server")
        throw new WorkerMethodError(
          INVALID_PARAMS,
          "A client lease has no session.",
        );
      if (outcome === "conflict")
        throw new WorkerMethodError(
          OWNER_CONFLICT,
          "The lease is bound to another session.",
        );
      return encodeControlDone();
    },
    [CLIENT_METHODS.revoke]: (payload, client) => {
      const { leaseId, reason } = decodeLeaseRevoke(payload);
      return encodeLeaseRevoked(
        leases.clientOf(leaseId) === client.id &&
          leases.revoke(leaseId, reason),
      );
    },
    [CLIENT_METHODS.reconcileWorker]: (payload, client) => {
      const { workerId, live } = decodeWorkerReconcile(payload);
      const keep = new Set(live);
      return encodeLeasesRevoked(
        leases.revokeWhere(
          (record) =>
            record.kind === "engine" &&
            record.owner.clientId === client.id &&
            record.owner.workerId === workerId &&
            !keep.has(record.leaseId),
          "session-ended",
        ),
      );
    },
    [CLIENT_METHODS.loginStart]: (payload, client) => {
      const start = decodeLoginStart(payload);
      return encodeClientMessage(
        loginCall(() => userOperations.startLogin(actorOf(client), start)),
      );
    },
    [CLIENT_METHODS.loginInput]: (payload, client) => {
      const { loginId, text } = decodeLoginInput(payload);
      loginCall(() =>
        userOperations.inputLogin(actorOf(client), loginId, text),
      );
      return encodeControlDone();
    },
    [CLIENT_METHODS.loginCancel]: (payload, client) => {
      const loginId = decodeLoginId(payload);
      loginCall(() => userOperations.cancelLogin(actorOf(client), loginId));
      return encodeControlDone();
    },
    [CLIENT_METHODS.loginClear]: (payload, client) => {
      const accountId = decodeLoginClear(payload);
      loginCall(() => userOperations.clearLogin(client.userId, accountId));
      return encodeControlDone();
    },
    // The method's cancel signal stays unused: a set or check runs to its
    // own deadline.
    [CLIENT_METHODS.integrationSet]: async (payload, client) => {
      const { input } = decodeIntegrationSet(payload);
      return encodeClientMessage(
        await integrationCall(() =>
          userOperations.setAtlassian(client.userId, input),
        ),
      );
    },
    [CLIENT_METHODS.integrationClear]: async (payload, client) => {
      decodeIntegration(payload);
      await integrationCall(() => userOperations.clearAtlassian(client.userId));
      return encodeControlDone();
    },
    [CLIENT_METHODS.integrationStatus]: async (payload, client) => {
      const { integration, check } = decodeIntegrationStatusRequest(payload);
      return encodeClientMessage(
        await integrationCall(() =>
          integrationStatusOf(integration, client.userId, check),
        ),
      );
    },
    [CLIENT_METHODS.slackWatch]: async (
      payload,
      client,
      signal,
      context,
      _uploads,
      peerVersion,
    ) => {
      if (!gatewayClientSpeaks(peerVersion, SLACK_WATCH_MINOR))
        return encodeClientMessage({ ok: false, code: "unsupported" });
      const credential = vaultCredential(client.userId);
      return encodeClientMessage(
        await toolHost().slackWatch(decodeSlackWatchRequest(payload), {
          clientId: client.id,
          exposed: exposedFor(client, "pandeck"),
          pastedToken: slackUserTokens,
          credential: (readSignal) => credential("slack", readSignal),
          signal,
          ...(context
            ? {
                onSettled: (fn: () => void) =>
                  context.onSettled(fn, {
                    ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
                    reason: "a slack.watch answer did not drain",
                  }),
              }
            : {}),
        }),
      );
    },
    // 1.24: the registry user's Google view under their Pandeck Gmail read
    // exposure; an older peer gets no vault read or dispatch.
    [CLIENT_METHODS.gmailWatch]: async (
      payload,
      client,
      signal,
      context,
      _uploads,
      peerVersion,
    ) => {
      if (!gatewayClientSpeaks(peerVersion, GMAIL_WATCH_MINOR))
        return encodeClientMessage({ ok: false, code: "unsupported" });
      const credential = vaultCredential(client.userId);
      return encodeClientMessage(
        await toolHost().gmailWatch(decodeGmailWatchRequest(payload), {
          clientId: client.id,
          exposed: exposedFor(client, "pandeck"),
          credential: (readSignal) => credential("google", readSignal),
          signal,
          ...(context
            ? {
                onSettled: (fn: () => void) =>
                  context.onSettled(fn, {
                    ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
                    reason: "a gmail.watch answer did not drain",
                  }),
              }
            : {}),
        }),
      );
    },
    [CLIENT_METHODS.jiraApi]: async (payload, client, signal, context) =>
      encodeClientMessage(
        await toolHost().jiraApi(decodeJiraApiRequest(payload), {
          clientId: client.id,
          ...toolCredentials(client.userId),
          signal,
          ...(context
            ? {
                onSettled: (fn: () => void) =>
                  context.onSettled(fn, {
                    ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
                    reason: "a jira.api answer did not drain",
                  }),
              }
            : {}),
        }),
      ),
    // Task-1609: the service's switch first, so a switched-off service never
    // reads the vault or reaches the host; the caller may read only the
    // requested service's record, after the host's route admission.
    [CLIENT_METHODS.keyedApi]: async (payload, client, signal, context) => {
      const request = decodeKeyedApiRequest(payload);
      const { service } = request;
      if (!keyedServices[service])
        return encodeClientMessage({ ok: false, code: "keyed_not_offered" });
      return encodeClientMessage(
        await toolHost().keyedApi(request, {
          clientId: client.id,
          signal,
          key: (keySignal) =>
            deps.vault
              .integrationGet(client.userId, service, { signal: keySignal })
              .catch(() => ({ ok: false, unavailable: true }) as const),
          ...(context
            ? {
                onSettled: (fn: () => void) =>
                  context.onSettled(fn, {
                    ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
                    reason: "a keyed.api answer did not drain",
                  }),
              }
            : {}),
        }),
      );
    },
    // Task-1608: as `keyed.api`, the `tempo` switch first, so with it off
    // nothing reads the vault or reaches the host; the caller may read only
    // the user's `tempo` record, after the host's allowlist admitted the call.
    [CLIENT_METHODS.tempoApi]: async (payload, client, signal, context) => {
      const request = decodeTempoApiRequest(payload);
      if (!keyedServices.tempo)
        return encodeClientMessage({ ok: false, code: "tempo_not_offered" });
      return encodeClientMessage(
        await toolHost().tempoApi(request, {
          clientId: client.id,
          signal,
          key: (keySignal) =>
            deps.vault
              .integrationGet(client.userId, "tempo", { signal: keySignal })
              .catch(() => ({ ok: false, unavailable: true }) as const),
          ...(context
            ? {
                onSettled: (fn: () => void) =>
                  context.onSettled(fn, {
                    ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
                    reason: "a tempo.api answer did not drain",
                  }),
              }
            : {}),
        }),
      );
    },
    [CLIENT_METHODS.coderApi]: async (
      payload,
      client,
      signal,
      context,
      _uploads,
      peerVersion,
    ) => {
      if (!gatewayClientSpeaks(peerVersion, CODER_API_MINOR))
        throw new WorkerMethodError(
          "coder_outdated",
          "Coder requires gateway client 1.22.",
        );
      const input = decodeCoderClientInput(payload);
      // Only a live registry client can reach this handler. Pandeck owns
      // approval of apply; the edge owns identity, selection and replay checks.
      const answer = await coderApi.call(client.userId, input, signal);
      context?.onSettled(() => {}, {
        ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
        reason: "a coder.api answer did not drain",
      });
      return encodeCoderClientAnswer(answer);
    },
    [CLIENT_METHODS.scheduleWakeSet]: async (
      payload,
      client,
      signal,
      _context,
      _uploads,
      peerVersion,
      openedAt,
    ) => {
      requireScheduleWake(peerVersion);
      return encodeClientMessage(
        await scheduleWakes.set(
          client,
          decodeScheduleWakeSet(payload),
          openedAt,
          signal,
        ),
      );
    },
    [CLIENT_METHODS.scheduleWakeAttended]: (
      payload,
      client,
      _signal,
      _context,
      _uploads,
      peerVersion,
    ) => {
      requireScheduleWake(peerVersion);
      decodeScheduleWakeAttended(payload);
      return encodeClientMessage(scheduleWakes.attended(client));
    },
    [CLIENT_METHODS.scheduleWakeRelease]: async (
      payload,
      client,
      signal,
      _context,
      _uploads,
      peerVersion,
      openedAt,
    ) => {
      requireScheduleWake(peerVersion);
      return encodeClientMessage(
        await scheduleWakes.release(
          client,
          decodeScheduleWakeRelease(payload),
          openedAt,
          signal,
        ),
      );
    },
    // Only what the user's policy offers to Pandeck; a 1.13 client also
    // learns which of the tools it hosts itself are off (Task-1551).
    [CLIENT_METHODS.toolsList]: (
      _payload,
      client,
      _signal,
      _context,
      _uploads,
      peerVersion,
    ) =>
      encodeClientMessage({
        tools: toolHost().list(exposedFor(client, "pandeck")),
        ...(gatewayClientSpeaks(peerVersion, TOOLS_CHANGED_MINOR)
          ? { localToolsOff: toolExposure.localToolsOff(client.userId) }
          : {}),
      }),
    // The tool's own failure is an answer, not a failed call; the user is
    // the registry's, never a payload's.
    // A client never writes in one call: the host refuses a write tool here.
    // A file tool runs only with the connection's `onSettled` (J1), and its
    // answer is the JSON plus the bytes as the `file` stream. Whatever its
    // answer (a file, a failure, a cancel or timeout reply, plain text), a
    // file call's response holds the permit until it drains, so a client that
    // stops reading is ended after the drain bound rather than holding it.
    [CLIENT_METHODS.toolsCall]: async (
      payload,
      client,
      signal,
      context,
      _uploads,
      peerVersion,
    ) => {
      const { name, args, cardPayload } = decodeToolCall(payload);
      const drain = {
        ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
        reason: "a file call's answer did not drain",
      };
      const answer = await toolHost().callForClient(name, args, {
        clientId: client.id,
        exposed: exposedFor(client, "pandeck"),
        ...toolCredentials(client.userId),
        signal,
        ...(context ? { onSettled: (fn) => context.onSettled(fn, drain) } : {}),
        ...(cardPayload &&
        gatewayClientSpeaks(peerVersion, TOOL_CARD_PAYLOAD_MINOR)
          ? { cardPayload: true }
          : {}),
      });
      if (!answer.ok || !answer.file) return encodeClientMessage(answer);
      const { bytes, ...file } = answer.file;
      return {
        json: { ok: true, text: answer.text, file },
        bytes: { file: bytes },
      };
    },
    // Declared upload sources (1.3) reach the host only as its option.
    [CLIENT_METHODS.toolsPrepare]: async (payload, client, signal) => {
      const { name, args, uploads } = decodeToolPrepare(payload);
      return encodeClientMessage(
        await toolHost().prepare(
          name,
          args,
          {
            clientId: client.id,
            exposed: exposedFor(client, "pandeck"),
            ...toolCredentials(client.userId),
            signal,
          },
          ...(uploads ? [{ uploads }] : []),
        ),
      );
    },
    // The signal is the client's cancel: the host starts no further item
    // after it and never aborts a running request. An apply naming an
    // upload (1.3) holds it until its answer drains, so only then does it
    // register `onSettled`: a plain apply keeps the ordinary counting.
    [CLIENT_METHODS.toolsApply]: async (
      payload,
      client,
      signal,
      context,
      uploads,
    ) => {
      const { name, request, uploadId } = decodeToolApply(payload);
      const host = toolHost();
      const scope = uploadId === undefined ? undefined : uploadScope(uploads);
      const drain = {
        ms: deps.fileOutputMs ?? FILE_OUTPUT_MS,
        reason: "an upload apply's answer did not drain",
      };
      return encodeClientMessage(
        await host.apply(
          name,
          request,
          {
            clientId: client.id,
            exposed: exposedFor(client, "pandeck"),
            ...toolCredentials(client.userId),
            signal,
            ...(scope && context
              ? {
                  onSettled: (fn: () => void) => context.onSettled(fn, drain),
                }
              : {}),
          },
          ...(scope && uploadId !== undefined
            ? [{ upload: { id: uploadId, scope } }]
            : []),
        ),
      );
    },
    // Upload methods (1.3): never a credential, never upstream; every
    // failure is the store's fixed `tool_error` answer.
    [CLIENT_METHODS.uploadsOpen]: (
      payload,
      _client,
      _signal,
      _context,
      uploads,
    ) => {
      const scope = uploadScope(uploads);
      const request = decodeUploadOpen(payload);
      return encodeClientMessage(
        request ? scope.open(request) : scope.invalid(),
      );
    },
    // Synchronous: the chunk's slices (`bytePartsMethods`) are copied
    // before this returns, so no slice or received chunk is kept past its
    // own serve.
    [CLIENT_METHODS.uploadsPut]: (
      payload,
      _client,
      _signal,
      _context,
      uploads,
    ) => {
      const scope = uploadScope(uploads);
      const { uploadId, put } = decodeUploadPut(payload);
      if (!put) return encodeClientMessage(scope.invalid(uploadId));
      const { chunk, ...request } = put;
      return encodeClientMessage(scope.put(request, chunk));
    },
    [CLIENT_METHODS.uploadsRelease]: (
      payload,
      _client,
      _signal,
      _context,
      uploads,
    ) => {
      const scope = uploadScope(uploads);
      const uploadId = decodeUploadRelease(payload);
      return encodeClientMessage(
        uploadId === undefined ? scope.invalid() : scope.release(uploadId),
      );
    },
    [CLIENT_METHODS.gitCredential]: (payload, client) => {
      // A request that does not decode is refused before it takes a slot.
      // The connection's signal is not passed on: the slot is held until the
      // vault answers or times out, also when the connection ends (F006).
      const request = decodeGitCredentialRequest(payload);
      return gitCredentials.run(client.id, () =>
        gitCredentialFor(deps.vault, client.userId, request),
      );
    },
    [CLIENT_METHODS.gitPushTicket]: (payload, client) =>
      pushTicketFor(
        pushTickets,
        client.id,
        decodeGitPushTicketRequest(payload),
      ),
    // The signal is the client's cancel or the connection's end: either
    // aborts the request to GitHub. The answer holds its slot until it has
    // drained, so a client that stops reading cannot pile answers up on the
    // edge; it is ended after the drain bound.
    [CLIENT_METHODS.githubApi]: (payload, client, signal, context) =>
      githubApi.call(payload, client, signal, context),
    // As `github.api`: cancel aborts the request to Forgejo, and the answer
    // holds its slots until it has drained.
    [CLIENT_METHODS.forgejoApi]: (payload, client, signal, context) =>
      forgejoApi.call(payload, client, signal, context),
    [CLIENT_METHODS.removeAccount]: (payload, client) => {
      const accountId = decodeAccountId(payload);
      loginCall(() => userOperations.removeAccount(client.userId, accountId));
      return encodeControlDone();
    },
    [CLIENT_METHODS.updateAccount]: (payload, client) => {
      const { accountId, ...update } = decodeAccountUpdate(payload);
      loginCall(() =>
        userOperations.updateAccount(client.userId, accountId, update),
      );
      return encodeControlDone();
    },
    // 1.9 (Task-1610): the user is the certificate's, never the payload's.
    [CLIENT_METHODS.compatSave]: async (payload, client) => {
      const input = decodeCompatSave(payload);
      const accountId = await userOperations.saveCompat(client.userId, input);
      return encodeClientMessage({ accountId });
    },
    // 1.19 (Task-1652): the certificate's user's profile only.
    [CLIENT_METHODS.settingsSubscribe]: (payload, client) => {
      const digest = decodeSettingsSubscribe(payload);
      const seq = settingsSeq.get(client.userId) ?? 0;
      if (digest) {
        const answer = settingsProfiles.digest(client.userId);
        if (!answer.ok) settingsFailure(answer.code);
        const { namespace, entries } = answer;
        return encodeClientMessage({ namespace, seq, entries });
      }
      const answer = settingsProfiles.snapshot(client.userId);
      if (!answer.ok) settingsFailure(answer.code);
      const { namespace, events } = answer;
      return encodeClientMessage({ namespace, seq, events });
    },
    [CLIENT_METHODS.settingsItems]: (payload, client) => {
      const answer = settingsProfiles.items(
        client.userId,
        decodeSettingsItems(payload),
      );
      if (!answer.ok) settingsFailure(answer.code);
      const { namespace, events } = answer;
      return encodeClientMessage({ namespace, events });
    },
    [CLIENT_METHODS.settingsWrite]: (payload, client) => {
      const { events, mode } = decodeSettingsWrite(payload);
      const answer = settingsProfiles.apply(client.userId, events, mode);
      if (!answer.ok) settingsFailure(answer.code);
      const { namespace, touched } = answer;
      if (touched.length > 0)
        settingsChanged(client.userId, namespace, touched);
      return encodeClientMessage({
        revisions: touched.map(({ id, revision }) => ({ id, revision })),
      });
    },
  };

  const attachClient = (socket: tls.TLSSocket, client: GatewayClient): void => {
    const identity = peerIdentity(socket)!;
    const openedAt = now();
    // One upload scope per connection: the connection's identity for the
    // store, never named on the wire (Task-1441 P8a).
    const uploads = deps.tools?.uploads?.scope(client.userId);
    const handlers: Record<string, MethodHandler> = {};
    for (const [method, body] of Object.entries(methods))
      handlers[method] = (payload, signal, context) => {
        try {
          if (!registry.active(identity.clientId, identity.fingerprint)) {
            setImmediate(() => {
              try {
                revokeClient(client.id);
              } catch {
                log("client revocation persistence failed");
              }
            });
            throw new WorkerMethodError(
              CLIENT_REVOKED,
              "The client is revoked.",
            );
          }
        } catch (err) {
          if (!(err instanceof WorkerMethodError))
            setImmediate(() =>
              connection.end("the client registry is unavailable"),
            );
          return Promise.reject(
            err instanceof WorkerMethodError
              ? err
              : new WorkerMethodError(
                  STATE_WRITE_FAILED,
                  "The client registry is unavailable.",
                ),
          );
        }
        return (async () => {
          try {
            const answer = await body(
              payload,
              client,
              signal,
              context,
              uploads,
              connection.peerVersion,
              openedAt,
            );
            if (!SELF_LOGGED_METHODS.has(method))
              log(`client ${client.id} ${method}: ok`);
            return answer;
          } catch (err) {
            const failure =
              err instanceof StateWriteError
                ? new WorkerMethodError(STATE_WRITE_FAILED, err.message)
                : err;
            if (
              !(err instanceof ClientRegistryLockedError) &&
              !SELF_LOGGED_METHODS.has(method)
            )
              log(
                `client ${client.id} ${method}: ${failure instanceof WorkerMethodError ? failure.code : "failed"}`,
              );
            throw failure;
          }
        })();
      };
    const connection: WorkerConnection = new WorkerConnection(
      socketEndpoint(socket),
      {
        protocol: GATEWAY_CLIENT_PROTOCOL,
        handshake: {
          role: "server",
          admit: (hello) => {
            if (!GATEWAY_CLIENT_PROTOCOL.compatible(hello.version))
              return `this endpoint speaks ${GATEWAY_CLIENT_VERSION} only`;
            // Which client speaks which minor (Task-1551 L0); only a
            // version the pattern admits is shown.
            log(
              `client ${client.id} speaks ${shownClientVersion(hello.version)}`,
            );
            return undefined;
          },
        },
        handlers,
        limits: CLIENT_LIMITS,
        // A put's chunk reaches the store as the received slices, which it
        // copies into place: one copy per put, not three (F004a).
        bytePartsMethods: UPLOAD_PUT_METHODS,
        onEnd: () => {
          connections.delete(connection);
          // Unattached uploads go; one an apply took waits for its holds.
          uploads?.end();
        },
      },
    );
    connections.set(connection, client);
  };

  // --- servers ----------------------------------------------------------

  const refuseClient = (socket: net.Socket): void => {
    log("client connection refused: unknown or revoked certificate");
    socket.destroy();
  };

  const revokedBody = JSON.stringify({ error: CLIENT_REVOKED });
  const revokedHttp = Buffer.from(
    `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(revokedBody)}\r\nconnection: close\r\n\r\n${revokedBody}`,
  );
  const refuseRevokedModel = (socket: tls.TLSSocket): void => {
    // Refuse the connection before either model handler takes it. Discard any
    // bytes already on the way; the endpoint flushes with a bounded close.
    const endpoint = socketEndpoint(socket);
    socket.resume();
    endpoint.write(revokedHttp);
    endpoint.close();
  };

  const refuseRevokedClient = (socket: tls.TLSSocket): void => {
    // Use the ordinary hello/refused exchange and its handshake/close bounds.
    // No method handler or authenticated connection is installed.
    new WorkerConnection(socketEndpoint(socket), {
      protocol: GATEWAY_CLIENT_PROTOCOL,
      handshake: { role: "server", admit: () => CLIENT_REVOKED },
    });
  };

  /**
   * `/mcp` (Task-1397), in order: no `Origin`, then the client's own MCP
   * token. It never forwards, so a lease token opens no tool and an MCP token
   * spends no lease. Refusals are fixed; no header value is logged or echoed.
   */
  const mcpGate = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    client: GatewayClient,
    tools: EdgeTools,
    answer: LocalAnswer,
  ): void => {
    const refuse = (
      status: number,
      error: string,
      headers: Record<string, string> = {},
    ): void => {
      req.resume();
      const body = JSON.stringify({ error });
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...headers,
      });
      res.end(body);
    };
    // The request's line, written by its record, names the refusal.
    if (req.headers.origin !== undefined) {
      answer.refuse("mcp-origin");
      return refuse(403, "origin not allowed");
    }
    const bearer = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(
      req.headers.authorization ?? "",
    )?.[1];
    if (!bearer || !mcpTokenMatches(client, bearer)) {
      answer.refuse("mcp-token");
      return refuse(401, "mcp token required", {
        "www-authenticate": "Bearer",
      });
    }
    // The relay names its loopback port on `/mcp` alone (Task-1470 D4); a
    // relay too old to send it, or a malformed value, leaves no origin.
    const port = req.headers["x-pandeck-relay-port"];
    const origin =
      typeof port === "string" &&
      /^[1-9][0-9]{0,4}$/.test(port) &&
      Number(port) <= 65535
        ? `http://127.0.0.1:${port}`
        : undefined;
    tools.handleMcp(req, res, {
      clientId: client.id,
      transferCaller: {
        userId: client.userId,
        binding: { path: "relay", clientId: client.id },
        ...(origin ? { origin } : {}),
      },
      exposed: exposedFor(client, "mcp"),
      ...toolCredentials(client.userId),
    });
  };

  /**
   * `/mcp-transfer/<id>` from a relay (Task-1470 D2): bound to the verified
   * mTLS client and its user, and admitted only while that client is still
   * active and its `/mcp` exposure still offers an upload tool. The model
   * connection's 300 s request deadline already bounds the body.
   */
  const transferGate = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    client: GatewayClient,
    tools: EdgeTools,
  ): void =>
    tools.handleTransfer(
      req,
      res,
      {
        listener: { path: "relay", userId: client.userId, clientId: client.id },
        exposed: (owner) => {
          let current: GatewayClient | undefined;
          try {
            current = activeClient(req.socket);
          } catch {
            return undefined;
          }
          return current?.id === client.id &&
            current.userId === owner.userId &&
            owner.binding.path === "relay" &&
            owner.binding.clientId === client.id
            ? exposedFor(current, "mcp")
            : undefined;
        },
      },
      { admitLongBody: () => {} },
    );

  const forwarder = deps.forwarder(
    {
      pool: machinePool,
      // Checked again after the credential wait: a revocation meanwhile wins.
      userOf: (req) => activeClient(req.socket)?.userId,
    },
    (profileId) => userOperations.fillCompat(profileId),
  );
  const modelDeadlines = deps.modelDeadlines ?? MODEL_DEADLINES;
  const modelConnections = new WeakMap<net.Socket, ModelConnection>();
  /** Cached mTLS identity attributes refusals, never permission to route. */
  const modelAdmission = (socket: net.Socket) => {
    let client: GatewayClient | undefined;
    let registryUnavailable = false;
    try {
      client = activeClient(socket);
    } catch {
      registryUnavailable = true;
    }
    const known = client ?? authenticated.get(socket);
    const admitted: AdmittedClient | undefined = known && {
      id: known.id,
      label: known.label,
      userId: known.userId,
    };
    return { client, admitted, registryUnavailable };
  };
  /**
   * Reserves the request's relay id before any attributed trace: the
   * disposition of what was supplied, or `unattributed` with no client.
   */
  const reserveRelayId = (
    rawHeaders: readonly string[],
    admitted: AdmittedClient | undefined,
  ):
    "unattributed" | "none" | "invalid" | "new" | "present" | "below-floor" => {
    const supplied: string[] = [];
    for (let i = 0; i + 1 < rawHeaders.length; i += 2)
      if (rawHeaders[i]!.toLowerCase() === "x-pandeck-relay-id")
        supplied.push(rawHeaders[i + 1]!);
    if (!admitted) return "unattributed";
    if (!supplied.length) return "none";
    const match = supplied.length === 1 ? RELAY_RID.exec(supplied[0]!) : null;
    if (!match) {
      admitted.ridDiagnostic = "invalid";
      return "invalid";
    }
    admitted.rid = supplied[0]!;
    const disposition = relayDedup.enter(
      admitted.id,
      match[1]!,
      Number(match[2]),
    );
    if (disposition === "present")
      log(
        `relay request: client=${admitted.id} rid=${admitted.rid} duplicate-rid`,
      );
    if (disposition === "below-floor") admitted.ridDiagnostic = "below-floor";
    return disposition;
  };
  /** Ordinary requests and CONNECT: only a replayed id is refused. */
  const duplicateRelayId = (
    rawHeaders: readonly string[],
    admitted: AdmittedClient | undefined,
  ): boolean => reserveRelayId(rawHeaders, admitted) === "present";
  /**
   * The push route (D14): exactly one well-formed id not seen before, so a
   * missing, repeated, malformed or replayed one is refused, and so is one
   * below the floor, whose freshness cannot be known. Unattributed heads go
   * on to the admission refusals.
   */
  const pushRelayIdRefused = (
    rawHeaders: readonly string[],
    admitted: AdmittedClient | undefined,
  ): boolean => {
    const disposition = reserveRelayId(rawHeaders, admitted);
    return (
      disposition === "none" ||
      disposition === "invalid" ||
      disposition === "present" ||
      disposition === "below-floor"
    );
  };
  // Never listened: only admitted sockets reach it, through `connection`.
  /**
   * All three model request events start here (AC4): a request on a socket
   * an upload used starts no deadline and is not dispatched. An unsupported
   * expectation ends here before dispatch or any new model deadline. For
   * `100-continue`, the transfer handler sends 100 only after admission;
   * every other request gets it at once.
   */
  const dispatchModel = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    expectation?: "continue" | "unsupported",
  ): void => {
    const connection = modelConnections.get(req.socket);
    if (!connection) {
      req.socket.destroy();
      return;
    }
    if (deps.tools?.heldByTransfer(req)) return;
    const transfer = isTransferTarget(req.url ?? "");
    if (expectation === "unsupported") {
      if (deps.tools && transfer) deps.tools.closeRefusedTransfer(req, res);
      else res.once("finish", () => req.socket.destroySoon());
      res.writeHead(417, { connection: "close", "content-length": "0" });
      res.end();
      return;
    }
    connection.request(req, res);
    if (expectation === "continue" && !(deps.tools && transfer))
      res.writeContinue();
    serveModel(req, res);
  };
  const modelHttp = http.createServer(dispatchModel);
  modelHttp.on("checkContinue", (req, res) =>
    dispatchModel(req, res, "continue"),
  );
  modelHttp.on("checkExpectation", (req, res) =>
    dispatchModel(req, res, "unsupported"),
  );
  // Its own timeouts are off, so the socket's timeout is ours alone. Set as
  // properties: Bun 1.4.2 ignores `keepAliveTimeout` as an option.
  modelHttp.keepAliveTimeout = 0;
  modelHttp.headersTimeout = 0;
  modelHttp.requestTimeout = 0;
  // CONNECT never tunnels here, whatever the bearer: the method floor refuses
  // it marked and recorded, after the same admission as any request
  // (Task-1430 PR3). Parse errors, TRACK included, keep the runtime's own
  // 400 with no record (D-PR3-7): no `clientError` listener.
  modelHttp.on(
    "connect",
    (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const peer = req.socket;
      if (!modelConnections.has(peer)) {
        socket.destroy();
        return;
      }
      // The same first step as `dispatchModel` (AC4): a CONNECT after an
      // upload on this socket is not dispatched; closed with the transfer.
      if (deps.tools?.heldByTransfer(req)) return;
      const { client, admitted, registryUnavailable } = modelAdmission(
        req.socket,
      );
      if (duplicateRelayId(req.rawHeaders, admitted)) {
        const { status, body } = refusalResponse(
          { case: "duplicate-rid" },
          "claude",
        );
        socket.on("error", () => socket.destroy());
        socket.end(
          `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
        );
        return;
      }
      const refusal: ConnectRefusal = registryUnavailable
        ? { case: "registry-unavailable" }
        : !client
          ? { case: "forbidden" }
          : { case: "denied", id: "method" };
      forwarder.refuseConnect(req, socket, head, admitted, refusal);
    },
  );
  const serveModel = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    // Every request is observed once: here when the listener answers it
    // itself, else by the forwarder. Without a resolved client, a line only.
    const { client, admitted, registryUnavailable } = modelAdmission(
      req.socket,
    );
    // A push target shows only its fixed path, on every exit below; an
    // upload address only `/mcp-transfer` (the trace masks it anyway).
    const shown = gitPushShownPath(req.url ?? "");
    const transfer = deps.tools && isTransferTarget(req.url ?? "");
    const traced = shown ?? (transfer ? TRANSFER_SHOWN_PATH : undefined);
    // Only an active client may ingest. The path is not parsed, so a
    // malformed target cannot throw here.
    if (
      client &&
      admitted &&
      (req.url ?? "").split("?")[0] === "/relay/observations" &&
      observations
    )
      return observations(req, res, admitted);
    // An upload refused here, before its gate, keeps the gate's refusal
    // contract (AC4, D11): the socket is marked before the reply, its body
    // is never read, and it closes shortly after; nothing later on it is
    // dispatched. Any other request keeps its own handling.
    const refusedTransfer = (): http.OutgoingHttpHeaders => {
      if (!(deps.tools && transfer)) return {};
      deps.tools.closeRefusedTransfer(req, res);
      return { connection: "close" };
    };
    if (duplicateRelayId(req.rawHeaders, admitted)) {
      const closing = refusedTransfer();
      const { status, body } = refusalResponse(
        { case: "duplicate-rid" },
        "claude",
      );
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...closing,
      });
      res.end(body);
      if (!closing.connection) req.resume();
      return;
    }
    if (registryUnavailable) {
      const closing = refusedTransfer();
      forwarder
        .observeLocal(req, res, admitted, traced)
        .refuse("registry-unavailable");
      return json(res, 503, { error: "client registry unavailable" }, closing);
    }
    if (!client || !admitted) {
      refusedTransfer();
      forwarder.observeLocal(req, res, admitted, traced).refuse("forbidden");
      const { status, body } = refusalResponse({ case: "forbidden" }, "claude");
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        connection: "close",
      });
      res.end(body);
      return;
    }
    if (deps.tools && transfer) {
      forwarder.observeLocal(req, res, admitted, TRANSFER_SHOWN_PATH);
      return transferGate(req, res, client, deps.tools);
    }
    // Without tools `/mcp` is an unknown path to the forwarder, as before.
    if (deps.tools && (req.url ?? "").split("?")[0] === "/mcp")
      return mcpGate(
        req,
        res,
        client,
        deps.tools,
        forwarder.observeLocal(req, res, admitted),
      );
    // Push goes only over its own ALPN connection, never this parser.
    if (shown) {
      forwarder
        .observeLocal(req, res, admitted, shown)
        .refuse("git-push-not-push");
      const { status, body } = gitPushRefusal("not-push");
      res.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
      req.resume();
      return;
    }
    forwarder.handleRequest(req, res, admitted);
  };
  const pushRoute = createGitPushRoute({
    vault: deps.vault,
    // Task-1567: the route's credential work shares `git.credential`'s
    // per-client gate, and the PAT is a candidate only with the switch on.
    gitCredentials,
    githubPersonalTokens,
    githubPatOnly: options.githubPatOnly,
    githubApiEndpoint: deps.githubApiEndpoint,
    tickets: pushTickets,
    admit: (socket) => {
      const { client, admitted, registryUnavailable } = modelAdmission(socket);
      return { client, admitted, registryUnavailable };
    },
    relayIdRefused: pushRelayIdRefused,
    observe: (view, admitted, shownPath) =>
      forwarder.observeRaw(view, admitted, shownPath),
    githubEndpoint: deps.githubGitEndpoint,
    limits: {
      headMs: modelDeadlines.headersMs,
      bodyMs: modelDeadlines.requestMs,
      ...deps.gitPushLimits,
    },
    debug: deps.gitPushDebug,
    timers: deps.gitPushTimers,
  });
  // Only the model server offers the push protocol; `mutualTls` and the
  // client server stay without ALPN.
  const model = tls.createServer(
    { ...mutualTls, ALPNProtocols: [PUSH_ALPN, "http/1.1"] },
    (socket) => {
      track(socket);
      try {
        const admission = admitClient(socket);
        if (admission === CLIENT_REVOKED) return refuseRevokedModel(socket);
        if (!admission) return refuseClient(socket);
      } catch {
        socket.destroy();
        return;
      }
      if (socket.alpnProtocol === PUSH_ALPN) return pushRoute.accept(socket);
      modelConnections.set(socket, modelConnection(socket, modelDeadlines));
      modelHttp.emit("connection", socket);
    },
  );
  // A plain TLS server does not close timed-out handshakes (below).
  model.on("tlsClientError", (_err, socket) => socket.destroy());

  const clientServer = tls.createServer(mutualTls, (socket) => {
    track(socket);
    try {
      const admission = admitClient(socket);
      if (admission === CLIENT_REVOKED) return refuseRevokedClient(socket);
      if (!admission) return refuseClient(socket);
      attachClient(socket, admission);
    } catch {
      socket.destroy();
    }
  });
  // Unlike HTTPS, a plain TLS server does not close timed-out handshakes.
  // Release their connection slots instead of retaining silent TCP peers.
  clientServer.on("tlsClientError", (_err, socket) => socket.destroy());

  let ports = { modelPort: 0, clientPort: 0 };
  const attempts = new Map<string, { until: number; count: number }>();
  const admitEnrollment = (address: string): boolean => {
    const time = now();
    for (const [source, entry] of attempts)
      if (entry.until <= time) attempts.delete(source);
    let entry = attempts.get(address);
    if (!entry) {
      if (attempts.size >= MAX_ENROLL_SOURCES) return false;
      entry = { until: time + ENROLL_WINDOW_MS, count: 0 };
      attempts.set(address, entry);
    }
    return ++entry.count <= ENROLL_ATTEMPTS;
  };
  const approvalOrigin = options.approvalOrigin?.replace(/\/+$/, "");
  const polls = new PollLimiter();
  const sourceOf = (req: http.IncomingMessage): string =>
    req.socket.remoteAddress ?? "unknown";
  const refuseAttempts = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    res.setHeader("retry-after", "60");
    res.setHeader("connection", "close");
    req.resume();
    json(res, 429, { error: "too many enrollment attempts" });
  };
  /** The JSON body within `MAX_ENROLL_BYTES`; undefined when not JSON. */
  const readBody = (
    req: http.IncomingMessage,
    then: (body: unknown) => void,
  ): void => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ENROLL_BYTES) req.destroy();
      else chunks.push(chunk);
    });
    req.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      } catch {
        body = undefined;
      }
      then(body);
    });
  };
  const enrolled = (
    res: http.ServerResponse,
    clientId: string,
    certificatePem: string,
  ): void =>
    json(res, 200, {
      clientId,
      certificatePem,
      caPem: edgeTls.caCertPem,
      ...ports,
    });
  /** A new client id and its certificate for a request's stored key. */
  const issueFor = (publicKeyPem: string) => {
    const publicKey = clientPublicKey(publicKeyPem);
    if (!publicKey) throw new Error("The request's key is not EC P-256.");
    const clientId = newClientId();
    return {
      clientId,
      ...issueClientCertificate(edgeTls, clientId, publicKey),
    };
  };

  /** `POST /enroll`: a typed one-time code. */
  const redeemCode = (
    body: unknown,
    _req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    const fields = (body ?? {}) as Record<string, unknown>;
    const code = fields.code;
    const publicKey =
      typeof fields.publicKeyPem === "string"
        ? clientPublicKey(fields.publicKeyPem)
        : undefined;
    if (typeof code !== "string" || !publicKey)
      return json(res, 400, { error: "code and an EC P-256 key needed" });
    const mcpTokenHash = fields.mcpTokenHash;
    if (mcpTokenHash !== undefined && !isHash(mcpTokenHash))
      return json(res, 400, { error: "malformed MCP token hash" });
    let certificatePem = "";
    const client = registry.redeem(code, ({ userId, label }) => {
      const id = newClientId();
      const issued = issueClientCertificate(edgeTls, id, publicKey);
      certificatePem = issued.certificatePem;
      return {
        id,
        userId,
        label,
        fingerprint: issued.fingerprint,
        createdAt: now(),
        ...(mcpTokenHash !== undefined ? { mcpTokenHash } : {}),
      };
    });
    if (!client) {
      log("enrollment refused: unknown, used or expired code");
      return json(res, 403, { error: "unknown, used or expired code" });
    }
    log(`enrolled client ${client.id} for user ${client.userId}`);
    enrolled(res, client.id, certificatePem);
  };

  /**
   * A start's devbox proof, checked and, when it holds, the request approved:
   * undefined then, else why not. The socket keeps the raised idle bound
   * while the proof runs and has the baseline back before the answer; the
   * connection's end aborts the proof. Only the token's hash outlives this.
   */
  const approveByProof = async (
    requestId: string,
    token: string,
    req: http.IncomingMessage,
  ): Promise<AutomaticRefused | undefined> => {
    const declined = (
      reason: AutomaticRefused,
      code?: string,
    ): AutomaticRefused => {
      log(
        `automatic enrollment declined: ${reason}${code === undefined ? "" : ` (${code})`}`,
      );
      return reason;
    };
    const devbox = options.devboxApproval;
    if (!devbox) return declined("not_configured");
    const ended = new AbortController();
    const onClose = (): void => ended.abort();
    req.socket.setTimeout(enrollIdle.proofMs);
    req.socket.once("close", onClose);
    try {
      const proof = await devbox.verify(token, { now, signal: ended.signal });
      if (!proof.ok) return declined(proof.reason, proof.code);
      // Nobody would collect an approval for a connection already gone.
      if (ended.signal.aborted) return declined("unavailable");
      const tokenHash = createHash("sha256")
        .update(token, "utf8")
        .digest("hex");
      let outcome;
      try {
        outcome = registry.approveAutomatically(
          requestId,
          {
            issuer: devbox.issuer,
            subject: proof.subject,
            email: proof.email,
            tokenHash,
            notAfter: proof.notAfter,
          },
          PAGE_ENROLLMENT_LIMITS,
        );
      } catch (err) {
        // The request is open: the page can still approve it.
        if (err instanceof ClientRegistryLockedError)
          return declined("unavailable");
        throw err;
      }
      if (outcome.status !== "approved")
        return declined(registryRefused(outcome.status));
      log(
        `enrollment request approved automatically for user ${outcome.userId}${outcome.created ? ", new user" : ""}`,
      );
      return undefined;
    } finally {
      req.socket.removeListener("close", onClose);
      req.socket.setTimeout(enrollIdle.baseMs);
    }
  };

  /**
   * `POST /enroll/start`: a machine asks to be approved, a devbox maybe with
   * its proof. The request opens first, under the same admission as without
   * one; a proof that does not hold leaves it to the page.
   */
  const startRequest = async (
    body: unknown,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const start = decodeStart(body);
    if (!start)
      return json(res, 400, {
        error: "an EC P-256 key, an MCP token hash and a name needed",
      });
    const { devboxToken, ...request } = start;
    const outcome = registry.startRequest({ ...request, from: sourceOf(req) });
    if (!outcome.ok) {
      res.setHeader("retry-after", "60");
      return outcome.reason === "source_limit"
        ? json(res, 429, { error: "too many open enrollment requests" })
        : json(res, 503, { error: "enrollment requests full" });
    }
    log("enrollment request started");
    const answer = {
      requestId: outcome.requestId,
      userCode: outcome.userCode,
      verificationUri: `${approvalOrigin}/#enroll=${outcome.userCode}`,
      expiresInSeconds: ENROLLMENT_REQUEST_TTL_MS / 1000,
      intervalSeconds: POLL_ADVICE_SECONDS,
    };
    if (devboxToken === undefined)
      return json(res, 200, { ...answer, approval: "browser" });
    const refused = await approveByProof(outcome.requestId, devboxToken, req);
    json(
      res,
      200,
      refused === undefined
        ? { ...answer, approval: "automatic" }
        : { ...answer, approval: "browser", automaticRefused: refused },
    );
  };

  /**
   * `POST /enroll/poll`: the machine collects its decision. A malformed or
   * unknown id costs a per-source attempt and allocates nothing else; a known
   * one is limited per request.
   */
  const pollRequest = (
    body: unknown,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    const requestId = decodePoll(body);
    const key =
      requestId === undefined ? undefined : registry.knownRequest(requestId);
    if (requestId === undefined || key === undefined) {
      if (!admitEnrollment(sourceOf(req))) return refuseAttempts(req, res);
      return requestId === undefined
        ? json(res, 400, { error: "requestId needed" })
        : json(res, 404, { error: "unknown request" });
    }
    if (!polls.admit(key, now())) {
      res.setHeader("retry-after", String(POLL_ADVICE_SECONDS));
      return json(res, 429, { error: "slow_down" });
    }
    const outcome = registry.collect(requestId, issueFor);
    switch (outcome.status) {
      case "approved":
        if (outcome.first)
          log(`enrolled client ${outcome.clientId} by approval`);
        return enrolled(res, outcome.clientId, outcome.certificatePem);
      case "pending":
        return json(res, 202, { status: "pending" });
      case "denied":
        return json(res, 403, { error: "denied" });
      case "expired":
        return json(res, 410, { error: "expired" });
      case "revoked":
        return json(res, 410, { error: "revoked" });
      case "unknown":
        return json(res, 404, { error: "unknown request" });
    }
  };

  const enroll = https.createServer(
    {
      key: edgeTls.serverKeyPem,
      cert: edgeTls.serverCertPem,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000,
    },
    (req, res) => {
      req.on("error", () => {});
      const route =
        req.method !== "POST"
          ? undefined
          : req.url === "/enroll"
            ? redeemCode
            : req.url === "/enroll/start"
              ? approvalOrigin === undefined
                ? undefined
                : startRequest
              : req.url === "/enroll/poll"
                ? pollRequest
                : undefined;
      if (!route) return json(res, 404, { error: "not found" });
      // A poll is limited once its id is read: per request when known.
      if (route !== pollRequest && !admitEnrollment(sourceOf(req)))
        return refuseAttempts(req, res);
      const failed = (err: unknown): void => {
        if (!(err instanceof ClientRegistryLockedError))
          log("enrollment failed: client registry unavailable");
        if (res.headersSent) res.destroy();
        else json(res, 503, { error: "client registry unavailable" });
      };
      readBody(req, (body) => {
        try {
          // The start is async; its rejection is a throw like the others'.
          void Promise.resolve(route(body, req, res)).catch(failed);
        } catch (err) {
          failed(err);
        }
      });
    },
  );
  for (const server of [model, clientServer, enroll]) {
    server.maxConnections = MAX_CONNECTIONS;
    server.on("connection", track);
  }
  enroll.setTimeout(enrollIdle.baseMs, (socket) => socket.destroy());

  const modelPort = await listen(model, options.modelPort ?? 0, bindHost);
  const clientPort = await listen(
    clientServer,
    options.clientPort ?? 0,
    bindHost,
  );
  ports = { modelPort, clientPort };
  const enrollPort = await listen(enroll, options.enrollPort ?? 0, bindHost);
  log(
    `client listener on ${bindHost}: model ${modelPort}, client ${clientPort}, enroll ${enrollPort}`,
  );

  // The admin CLI writes from another process. Also cover clients with leases
  // or running logins but no current connection. A failed read gives no new
  // revocation evidence; preserve the last successfully observed state.
  let registryReadFailed = false;
  const sweepRevocations = () => {
    let active: Set<string>;
    try {
      active = new Set(registryClients().map((client) => client.id));
    } catch {
      if (!registryReadFailed)
        log("client revocation check deferred: client registry unavailable");
      registryReadFailed = true;
      return;
    }
    registryReadFailed = false;
    scheduleWakes.prune(active);
    for (const record of leases.records())
      if (record.owner.clientId) knownClients.add(record.owner.clientId);
    for (const clientId of knownClients) {
      if (active.has(clientId)) continue;
      try {
        revokeClient(clientId);
      } catch {
        log("client revocation persistence failed");
      }
    }
  };
  if (scheduleWakes.hasBindings()) sweepRevocations();
  scheduleWakes.start();
  const revocations = setInterval(sweepRevocations, 250);
  revocations.unref();

  return {
    modelPort,
    clientPort,
    enrollPort,
    caPem: edgeTls.caCertPem,
    modelDeadlines,
    gitPush: pushRoute,
    registry,
    machinePool,
    userOperations,
    coderApi,
    putAccount,
    removeAccount,
    accountsChanged,
    toolExposure,
    toolsChanged,
    mcpGrants,
    mcpScopes: () => mcpScopes(mcpScopeOf),
    handleGrantMcp(req, res, grant) {
      if (!deps.tools) {
        req.resume();
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      deps.tools.handleMcp(req, res, {
        clientId: `grant ${grant.grantId}`,
        transferCaller: {
          userId: grant.userId,
          binding: { path: "direct", grantId: grant.grantId },
          // The page's public origin: direct grants exist only with the page.
          ...(approvalOrigin === undefined ? {} : { origin: approvalOrigin }),
        },
        exposed: grantExposed(grant.userId, grant.grantId),
        ...toolCredentials(grant.userId),
      });
    },
    handleGrantTransfer(req, res, timing) {
      if (!deps.tools) {
        res.writeHead(404, {
          "content-type": "application/json",
          connection: "close",
        });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      deps.tools.handleTransfer(
        req,
        res,
        {
          listener: { path: "direct" },
          // The grant re-read now: live, still the owner's, and its scopes.
          exposed: ({ userId, binding }) =>
            binding.path === "direct" &&
            mcpGrants.list(userId).some((grant) => grant.id === binding.grantId)
              ? grantExposed(userId, binding.grantId)
              : undefined,
        },
        timing,
      );
    },
    heldByTransfer: (req) => deps.tools?.heldByTransfer(req) ?? false,
    closeRefusedTransfer: (req, res) =>
      deps.tools?.closeRefusedTransfer(req, res),
    async close() {
      clearInterval(revocations);
      scheduleWakes.close();
      relayDedup.close();
      userOperations.close();
      for (const connection of [...connections.keys()])
        connection.end("the gateway closed");
      const closed = Promise.all(
        [model, clientServer, enroll].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await closed;
    },
  };
}
