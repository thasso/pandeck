/**
 * The edge's `VaultPort` over `gateway-vault/1.12` (plan Task-1394,
 * `vaultMethods.ts`): a vault in its own process, dialed over mutual TLS
 * with each side's self-signed certificate pinned. The edge then holds no
 * refresh token. It dials at once and again with backoff whenever the link
 * ends; on every connect it reads the vault's needs-login set and sends both
 * inputs, the profile registry and the live-lease set, which it sends again on
 * every change.
 *
 * With the link down, a credential read answers the marked "vault
 * unavailable" refusal, never needs-login, so no account is marked logged
 * out; `needsLogin()` answers the last set the vault told. No access token is
 * cached here: one round trip per forwarded request.
 */
import { randomBytes, X509Certificate } from "node:crypto";
import tls from "node:tls";
import {
  ATLASSIAN_CONNECT_WAIT_MS,
  ATLASSIAN_GET_WAIT_MS,
} from "./atlassianWait.ts";
import {
  WorkerConnection,
  WorkerRequestError,
  WorkerRequestNotSentError,
  type MethodHandler,
} from "../workerProtocol/connection.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import type { LeaseProvider, LoginBinding } from "./leases.ts";
import { LoginNotRun, LoginOutcomeUnknown } from "./logins.ts";
import type { GatewayProfile } from "./profiles.ts";
import {
  CODER_RECORD_MINOR,
  COMPAT_RECORD_MINOR,
  GATEWAY_VAULT_PROTOCOL,
  OUTSIDE_ACCOUNTS,
  VAULT_LIMITS,
  VAULT_LOCKED,
  VAULT_METHODS,
  VAULT_UNSEALED,
  accountTokenFile,
  isAtlassianSite,
  isCloudId,
  isGithubLogin,
  isGithubTokenRequest,
  isGoogleEmail,
  isGoogleScope,
  isSlackTeamId,
  isSlackTeamName,
  isPinnedPeer,
  vaultBody,
  vaultMessage,
  vaultSpeaks,
  type LoginFailure,
  type VaultLinkTls,
} from "./vaultMethods.ts";
import type { CredentialProblem } from "./refusals.ts";
import type {
  ConnectFailure,
  GithubToken,
  Integration,
  OAuthIntegration,
  IntegrationConnect,
  IntegrationConnectRequests,
  IntegrationRecord,
  IntegrationWrite,
  LoginDriverEvents,
  LoginRun,
  VaultCredential,
  VaultPort,
} from "./vaultPort.ts";

const REDIAL_MIN_MS = 500;
const REDIAL_MAX_MS = 10_000;
/** A credential read the vault has not answered by then is refused. */
const CREDENTIAL_TIMEOUT_MS = 30_000;
const KEEPALIVE_MS = 15_000;
/** Dial, TLS handshake and `vault.hello` each get this long. */
const CONNECT_TIMEOUT_MS = 10_000;
/** These bounds stop the edge's wait, not the vault's writer lane. */
const INTEGRATION_WRITE_TIMEOUT_MS = 10_000;
const INTEGRATION_GET_TIMEOUT_MS = 20_000;
const INTEGRATION_CONNECT_TIMEOUT_MS = 30_000;
/**
 * A `github.token` has 25 s inside the vault (a fresh user check, the
 * installation lookup, the mint and its proof, 8 s each); a late answer's
 * token is never cached there either.
 */
const INTEGRATION_TOKEN_TIMEOUT_MS = 30_000;
/** What the edge takes as a token: header-safe and bounded. */
const TOKEN_RE = /^[\x21-\x7e]{1,8192}$/;
/** Each token-only record's first vault minor (`vaultSpeaks`). */
const TOKEN_ONLY_SINCE: Partial<Record<Integration, number>> = {
  "github-pat": 4,
  forgejo: 6,
  // 1.8 was reserved for Task-1620, which landed at 1.10; no vault speaks it.
  context7: 9,
  brave: 9,
  "slack-token": 10,
  tempo: 11,
  coder: CODER_RECORD_MINOR,
};

const UNAVAILABLE: VaultCredential = {
  ok: false,
  refusal: { case: "vault-unavailable" },
};

/** Where the edge reaches the vault, and the pinned link TLS. */
export interface RemoteVaultOptions {
  host: string;
  port: number;
  tls: VaultLinkTls;
  /**
   * Test seam: overrides the edge's wait bound for every integration call.
   */
  integrationTimeoutMs?: number;
}

interface RemoteVaultDeps {
  /** The edge's whole profile registry, as `inputs.profiles` sends it. */
  profiles(): GatewayProfile[];
  /** The profiles with a live lease. */
  liveLeases(): string[];
  /** A profile's needs-login changed, as the vault told. */
  report(profileId: string, needsLogin: boolean): void;
  log(line: string): void;
  /** Test seam: the dial, TLS and hello deadline; 10 s. */
  connectTimeoutMs?: number;
}

export interface RemoteVault extends VaultPort {
  /** The edge's registry or leases changed: the inputs are sent again. */
  inputsChanged(): void;
  /** Whether the link is up; tests wait on it. */
  connected(): boolean;
  close(): void;
}

interface PendingLogin {
  events: LoginDriverEvents;
  /** The edge's own check, which the vault asks before moving it in. */
  commit(): boolean | Promise<boolean>;
  settle(error?: Error): void;
}

/** The edge's own text for a failure the vault names by code. */
const LOGIN_FAILURE_TEXT: Record<LoginFailure, string> = {
  cancelled: "The login was cancelled.",
  failed: "The login failed.",
};

const CREDENTIAL_PROBLEMS: readonly CredentialProblem[] = [
  "missing",
  "unreadable",
  "malformed",
];

/** A Node socket error's code, the only error text logged here. */
function socketErrorCode(err: unknown): string {
  const code =
    err instanceof Error && "code" in err ? String(err.code) : undefined;
  return code && /^E[A-Z_]{1,40}$/.test(code) ? code : "connection failed";
}

export function createRemoteVault(
  options: RemoteVaultOptions,
  deps: RemoteVaultDeps,
): RemoteVault {
  const { log } = deps;
  const pinned = new X509Certificate(options.tls.peerCertPem).fingerprint256;
  let connection: WorkerConnection | undefined;
  let accountsDir: string | undefined;
  let loginKinds = new Set<string>();
  const needing = new Set<string>();
  let closing = false;
  let redial: ReturnType<typeof setTimeout> | undefined;
  let backoff = REDIAL_MIN_MS;
  let lastSent: { profiles: string; liveLeases: string } | undefined;
  let sendQueued = false;
  const logins = new Map<string, PendingLogin>();
  const connectTimeoutMs = deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  /** The socket being dialed, so `close` can stop it. */
  let dialing: tls.TLSSocket | undefined;
  /** The connection waiting for its hello answer, likewise. */
  let opening: WorkerConnection | undefined;

  /**
   * The vault's answer as the edge's own value: a needs-login refusal names
   * the edge's registry entry, any other refusal is one this side knows, and
   * anything else is unavailable.
   */
  const decodeCredential = (
    binding: LoginBinding,
    value: unknown,
  ): VaultCredential => {
    if (typeof value !== "object" || value === null) return UNAVAILABLE;
    const answer = value as Record<string, unknown>;
    if (answer.ok === true) {
      const { headers, token } = answer;
      if (
        typeof token !== "string" ||
        typeof headers !== "object" ||
        headers === null ||
        Object.values(headers).some((v) => typeof v !== "string")
      )
        return UNAVAILABLE;
      return { ok: true, headers: headers as Record<string, string>, token };
    }
    if (answer.locked === true) return { ok: false, locked: true };
    const refusal = answer.refusal as Record<string, unknown> | undefined;
    if (refusal?.case === "needs-login") {
      const profile = deps
        .profiles()
        .find((candidate) => candidate.id === binding.profileId);
      return profile
        ? { ok: false, refusal: { case: "needs-login", name: profile.name } }
        : UNAVAILABLE;
    }
    const problem = CREDENTIAL_PROBLEMS.find((p) => p === refusal?.problem);
    return refusal?.case === "credential" && problem
      ? { ok: false, refusal: { case: "credential", problem } }
      : UNAVAILABLE;
  };

  const setNeedsLogin = (profileId: string, needsLogin: boolean): void => {
    if (needing.has(profileId) === needsLogin) return;
    if (needsLogin) needing.add(profileId);
    else needing.delete(profileId);
    deps.report(profileId, needsLogin);
  };

  const sendInputs = (open: WorkerConnection, force: boolean): void => {
    const profiles = JSON.stringify(deps.profiles());
    const liveLeases = JSON.stringify([...new Set(deps.liveLeases())].sort());
    const failed = (): void => log("vault inputs not sent");
    if (force || lastSent?.profiles !== profiles)
      open
        .request(
          VAULT_METHODS.profiles,
          vaultMessage({ profiles: JSON.parse(profiles) as unknown }),
        )
        .catch(failed);
    if (force || lastSent?.liveLeases !== liveLeases)
      open
        .request(
          VAULT_METHODS.liveLeases,
          vaultMessage({ profileIds: JSON.parse(liveLeases) as unknown }),
        )
        .catch(failed);
    lastSent = { profiles, liveLeases };
  };

  const handlers: Record<string, MethodHandler> = {
    [VAULT_METHODS.report]: (payload) => {
      const { profileId, needsLogin } = vaultBody(payload);
      if (typeof profileId === "string" && typeof needsLogin === "boolean")
        setNeedsLogin(profileId, needsLogin);
      return Promise.resolve(vaultMessage({}));
    },
    [VAULT_METHODS.loginEvent]: (payload) => {
      const { loginId, type, text } = vaultBody(payload);
      const login =
        typeof loginId === "string" ? logins.get(loginId) : undefined;
      if (login && typeof text === "string") {
        if (type === "output") login.events.output(text);
        else if (type === "url") login.events.url(text);
        else if (type === "code") login.events.code(text);
      }
      return Promise.resolve(vaultMessage({}));
    },
    [VAULT_METHODS.loginDone]: (payload) => {
      const { loginId, ok, error } = vaultBody(payload);
      const login =
        typeof loginId === "string" ? logins.get(loginId) : undefined;
      if (login)
        login.settle(
          ok === true
            ? undefined
            : new Error(
                LOGIN_FAILURE_TEXT[
                  error === "cancelled" ? "cancelled" : "failed"
                ],
              ),
        );
      return Promise.resolve(vaultMessage({}));
    },
    // Asked in the vault's writer lane: the edge's own check decides.
    [VAULT_METHODS.loginCommit]: async (payload) => {
      const { loginId } = vaultBody(payload);
      const login =
        typeof loginId === "string" ? logins.get(loginId) : undefined;
      let commit = false;
      try {
        commit = login ? (await login.commit()) === true : false;
      } catch {
        commit = false;
      }
      return vaultMessage({ commit });
    },
  };

  const schedule = (): void => {
    if (closing || redial) return;
    redial = setTimeout(() => void connect(), backoff);
    redial.unref();
    backoff = Math.min(backoff * 2, REDIAL_MAX_MS);
  };

  /** Dials and completes TLS within the deadline, or destroys the socket. */
  const dial = (): Promise<tls.TLSSocket> =>
    new Promise((resolveSocket, reject) => {
      const socket = tls.connect({
        host: options.host,
        port: options.port,
        key: options.tls.keyPem,
        cert: options.tls.certPem,
        ca: options.tls.peerCertPem,
        // Pinned on `secureConnect` (`isPinnedPeer`): the vault's certificate
        // itself, whatever name it holds, before any frame.
        rejectUnauthorized: false,
      });
      dialing = socket;
      const timer = setTimeout(() => {
        const err = Object.assign(new Error("dial timed out"), {
          code: "ETIMEDOUT",
        });
        socket.destroy(err);
      }, connectTimeoutMs);
      const settle = (): void => {
        clearTimeout(timer);
        if (dialing === socket) dialing = undefined;
      };
      socket.once("secureConnect", () => {
        if (!isPinnedPeer(socket, pinned)) {
          socket.destroy(
            new Error("the vault's certificate is not the pinned one"),
          );
          return;
        }
        settle();
        resolveSocket(socket);
      });
      socket.on("error", (err: Error) => {
        settle();
        reject(err);
      });
      socket.once("close", () => {
        settle();
        reject(new Error("closed while dialing"));
      });
    });

  const connect = async (): Promise<void> => {
    redial = undefined;
    let opened: WorkerConnection | undefined;
    try {
      const socket = await dial();
      socket.setKeepAlive(true, KEEPALIVE_MS);
      opened = new WorkerConnection(socketEndpoint(socket), {
        handshake: { role: "worker", workerId: "pandeck-gateway-edge" },
        protocol: GATEWAY_VAULT_PROTOCOL,
        handlers,
        limits: VAULT_LIMITS,
        onEnd: (_reason, { cause }) => {
          if (connection === opened) {
            connection = undefined;
            // Not a settlement: the vault may still run them.
            for (const login of logins.values())
              login.settle(
                new LoginOutcomeUnknown("The vault became unavailable."),
              );
            logins.clear();
            // The cause only: the reason may carry the vault's words.
            log(`vault link ended (${cause})`);
          }
          schedule();
        },
      });
      opening = opened;
      let helloTimer: ReturnType<typeof setTimeout> | undefined;
      const hello = vaultBody(
        await Promise.race([
          opened.request(VAULT_METHODS.hello, vaultMessage({})),
          new Promise<never>((_resolve, reject) => {
            helloTimer = setTimeout(
              () =>
                reject(
                  Object.assign(new Error("hello timed out"), {
                    code: "ETIMEDOUT",
                  }),
                ),
              connectTimeoutMs,
            );
          }),
        ]).finally(() => {
          clearTimeout(helloTimer);
          opening = undefined;
        }),
      );
      if (closing) {
        opened.end("the vault link closed");
        return;
      }
      accountsDir =
        typeof hello.accountsDir === "string" ? hello.accountsDir : undefined;
      loginKinds = new Set(
        Array.isArray(hello.loginKinds)
          ? hello.loginKinds.filter((kind) => typeof kind === "string")
          : [],
      );
      const told = new Set(
        Array.isArray(hello.needsLogin)
          ? hello.needsLogin.filter((id) => typeof id === "string")
          : [],
      );
      for (const id of needing) if (!told.has(id)) setNeedsLogin(id, false);
      for (const id of told) setNeedsLogin(id, true);
      connection = opened;
      backoff = REDIAL_MIN_MS;
      sendInputs(opened, true);
      log(
        `vault link up at ${options.host}:${options.port}${hello.locked === true ? " (vault locked)" : ""}`,
      );
    } catch (err) {
      opened?.end("the vault hello failed");
      log(`vault unreachable: ${socketErrorCode(err)}`);
      schedule();
    }
  };

  const request = (method: string, json: unknown) => {
    if (!connection) return Promise.reject(new Error("no vault link"));
    return connection.request(method, vaultMessage(json));
  };

  /**
   * One integration request, bounded (Task-1397): no link, the deadline or
   * `signal` first, or any request error answers unavailable; `VAULT_LOCKED`
   * answers locked. The signal and timer only end this wait. Do not pass them
   * to WorkerConnection.request: a vault get can start a rotating grant, and
   * it must finish and store its result even when the caller is gone.
   */
  const integrationCall = async <T>(
    method: string,
    json: unknown,
    decode: (body: Record<string, unknown>) => T,
    timeoutMs: number,
    signal?: AbortSignal,
    /** Sees a refusal's code before it becomes unavailable. */
    refused?: (code: string) => void,
  ): Promise<
    T | { ok: false; locked: true } | { ok: false; unavailable: true }
  > => {
    const unavailable = { ok: false, unavailable: true } as const;
    if (!connection || signal?.aborted) return unavailable;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = (): void => {};
    const giveUp = new Promise<typeof unavailable>((resolveGiveUp) => {
      timer = setTimeout(
        () => resolveGiveUp(unavailable),
        options.integrationTimeoutMs ?? timeoutMs,
      );
      onAbort = () => resolveGiveUp(unavailable);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const sent = request(method, json);
    sent.catch(() => {});
    try {
      return await Promise.race([
        sent.then((payload) => decode(vaultBody(payload))),
        giveUp,
      ]);
    } catch (err) {
      if (err instanceof WorkerRequestError) refused?.(err.code);
      return err instanceof WorkerRequestError && err.code === VAULT_LOCKED
        ? { ok: false, locked: true }
        : unavailable;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
  const decodeRecord = (body: Record<string, unknown>): IntegrationRecord => {
    const record = body.record;
    if (typeof record !== "object" || record === null)
      return { ok: false, unavailable: true };
    const r = record as Record<string, unknown>;
    if (r.ok === true && typeof r.credential === "string")
      return { ok: true, credential: r.credential };
    if (r.absent === true) return { ok: false, absent: true };
    if (r.rejected === true) return { ok: false, rejected: true };
    if (r.locked === true) return { ok: false, locked: true };
    return { ok: false, unavailable: true };
  };
  /**
   * A connect answer's failures every integration shares; `undefined` for
   * anything else, which the integration's own decoder reads.
   */
  const connectFailure = (
    a: Record<string, unknown>,
  ): ConnectFailure | undefined => {
    if (a.ok === true) return undefined;
    if (a.rejected === true) return { ok: false, rejected: true };
    if (a.unreachable === true) return { ok: false, unreachable: true };
    if (a.notConfigured === true) return { ok: false, notConfigured: true };
    if (a.locked === true) return { ok: false, locked: true };
    return undefined;
  };
  const connectAnswer = (
    body: Record<string, unknown>,
  ): Record<string, unknown> | undefined => {
    const answer = body.connect;
    return typeof answer === "object" && answer !== null
      ? (answer as Record<string, unknown>)
      : undefined;
  };
  /** Each integration's connect answer; any other shape is unavailable. */
  const decodeConnect: {
    [I in OAuthIntegration]: (
      body: Record<string, unknown>,
    ) => IntegrationConnect<I>;
  } = {
    atlassian: (body) => {
      const a = connectAnswer(body);
      if (!a) return { ok: false, unavailable: true };
      if (a.ok === true)
        return isAtlassianSite(a.site) && isCloudId(a.cloudId)
          ? { ok: true, site: a.site, cloudId: a.cloudId }
          : { ok: false, unavailable: true };
      if (a.site === "missing" || a.site === "ambiguous")
        return { ok: false, site: a.site };
      return connectFailure(a) ?? { ok: false, unavailable: true };
    },
    slack: (body) => {
      const a = connectAnswer(body);
      if (!a) return { ok: false, unavailable: true };
      if (a.ok === true) {
        const { teamId, teamName } = a;
        if (!isSlackTeamId(teamId)) return { ok: false, unavailable: true };
        if (teamName === undefined) return { ok: true, teamId };
        return isSlackTeamName(teamName)
          ? { ok: true, teamId, teamName }
          : { ok: false, unavailable: true };
      }
      if (a.team === "mismatch") return { ok: false, team: "mismatch" };
      return connectFailure(a) ?? { ok: false, unavailable: true };
    },
    github: (body) => {
      const a = connectAnswer(body);
      if (!a) return { ok: false, unavailable: true };
      if (a.ok === true)
        return isGithubLogin(a.login)
          ? { ok: true, login: a.login }
          : { ok: false, unavailable: true };
      return connectFailure(a) ?? { ok: false, unavailable: true };
    },
    google: (body) => {
      const a = connectAnswer(body);
      if (!a) return { ok: false, unavailable: true };
      if (a.ok === true)
        return isGoogleEmail(a.email) && isGoogleScope(a.scope)
          ? { ok: true, email: a.email, scope: a.scope }
          : { ok: false, unavailable: true };
      if (a.account === "mismatch") return { ok: false, account: "mismatch" };
      return connectFailure(a) ?? { ok: false, unavailable: true };
    },
  };
  /** A `github.token` answer; any other shape is unavailable. */
  const decodeGithubToken = (body: Record<string, unknown>): GithubToken => {
    const answer = body.token;
    if (typeof answer !== "object" || answer === null)
      return { ok: false, unavailable: true };
    const a = answer as Record<string, unknown>;
    if (a.ok === true)
      return typeof a.token === "string" &&
        TOKEN_RE.test(a.token) &&
        typeof a.expiresAt === "number" &&
        Number.isFinite(a.expiresAt)
        ? { ok: true, token: a.token, expiresAt: a.expiresAt }
        : { ok: false, unavailable: true };
    if (a.absent === true) return { ok: false, absent: true };
    if (a.rejected === true) return { ok: false, rejected: true };
    if (a.denied === true) return { ok: false, denied: true };
    if (a.locked === true) return { ok: false, locked: true };
    return { ok: false, unavailable: true };
  };
  const written = (): IntegrationWrite => ({ ok: true });
  /**
   * The linked vault answered a version older than the one that added this
   * token-only record (`github-pat` 1.4, `forgejo` 1.6, `context7` and
   * `brave` 1.9, `slack-token` 1.10, `tempo` 1.11, `coder` 1.12), so it keeps none.
   * Without a link (or before its handshake) this is false and the call
   * answers `unavailable` as any other.
   */
  const oldVault = (integration: Integration): boolean => {
    const since = TOKEN_ONLY_SINCE[integration];
    if (since === undefined) return false;
    const version = connection?.peerVersion;
    return version !== undefined && !vaultSpeaks(version, since);
  };
  /**
   * Whether the linked vault keeps no record of `integration`: a token-only
   * record before its version (`oldVault`), `openai-compatible` (Task-1610)
   * before 1.7. Asked nothing, such a vault's get is absent and its writes are
   * unavailable; before the handshake a compatible get is unavailable, never
   * absent.
   */
  const keepsNo = (integration: Integration): boolean => {
    if (integration === "openai-compatible")
      return !vaultSpeaks(connection?.peerVersion, COMPAT_RECORD_MINOR);
    // A Coder token also waits for the handshake to name its minor.
    return (
      (integration === "coder" && connection?.peerVersion === undefined) ||
      oldVault(integration)
    );
  };
  /** Each integration's connect over the link. */
  const connects: {
    [I in OAuthIntegration]: (
      userId: string,
      request: IntegrationConnectRequests[I],
    ) => Promise<IntegrationConnect<I>>;
  } = {
    atlassian: (userId, { code, redirectUri, site }) =>
      integrationCall(
        VAULT_METHODS.integrationConnect,
        {
          userId,
          integration: "atlassian",
          code,
          redirectUri,
          ...(site !== undefined ? { site } : {}),
        },
        decodeConnect.atlassian,
        ATLASSIAN_CONNECT_WAIT_MS,
      ),
    slack: (userId, { code, redirectUri, team }) =>
      integrationCall(
        VAULT_METHODS.integrationConnect,
        {
          userId,
          integration: "slack",
          code,
          redirectUri,
          ...(team !== undefined ? { team } : {}),
        },
        decodeConnect.slack,
        INTEGRATION_CONNECT_TIMEOUT_MS,
      ),
    github: (userId, { code, redirectUri }) =>
      integrationCall(
        VAULT_METHODS.integrationConnect,
        { userId, integration: "github", code, redirectUri },
        decodeConnect.github,
        INTEGRATION_CONNECT_TIMEOUT_MS,
      ),
    google: (userId, { code, redirectUri, subject }) =>
      integrationCall(
        VAULT_METHODS.integrationConnect,
        {
          userId,
          integration: "google",
          code,
          redirectUri,
          ...(subject !== undefined ? { subject } : {}),
        },
        decodeConnect.google,
        INTEGRATION_CONNECT_TIMEOUT_MS,
      ),
  };

  void connect();

  return {
    async credentialFor(binding: LoginBinding): Promise<VaultCredential> {
      if (!connection) return UNAVAILABLE;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<VaultCredential>((resolveTimeout) => {
        timer = setTimeout(
          () => resolveTimeout(UNAVAILABLE),
          CREDENTIAL_TIMEOUT_MS,
        );
      });
      try {
        return await Promise.race([
          request(VAULT_METHODS.credentialFor, { binding }).then((payload) =>
            decodeCredential(binding, vaultBody(payload).credential),
          ),
          timeout,
        ]);
      } catch (err) {
        // A binding the vault does not keep is refused like any other.
        if (err instanceof WorkerRequestError && err.code === OUTSIDE_ACCOUNTS)
          return { ok: false, refusal: { case: "forbidden" } };
        return UNAVAILABLE;
      } finally {
        clearTimeout(timer);
      }
    },
    upstream401(binding, sentToken) {
      request(VAULT_METHODS.upstream401, { binding, sentToken }).catch(() =>
        log("vault upstream401 not delivered"),
      );
    },
    needsLogin: () => [...needing],
    login(login, events): LoginRun | undefined {
      if (!connection || !loginKinds.has(login.kind)) return undefined;
      const loginId = randomBytes(12).toString("base64url");
      let settle!: (error?: Error) => void;
      const done = new Promise<void>((resolveDone, reject) => {
        settle = (error) => {
          logins.delete(loginId);
          if (error) reject(error);
          else resolveDone();
        };
      });
      logins.set(loginId, { events, commit: login.commit, settle });
      request(VAULT_METHODS.loginStart, {
        loginId,
        kind: login.kind,
        accountId: login.accountId,
        tokenFile: login.tokenFile,
      }).catch((err: unknown) =>
        settle(
          // Only the vault's own answer, or a start never sent, proves the
          // driver never ran; a lost link leaves it unknown.
          err instanceof WorkerRequestError ||
            err instanceof WorkerRequestNotSentError
            ? new LoginNotRun("This gateway cannot run that login now.")
            : new LoginOutcomeUnknown("The vault became unavailable."),
        ),
      );
      return {
        input: (text) => {
          request(VAULT_METHODS.loginInput, { loginId, text }).catch(() => {});
        },
        // The vault withdraws the run too: its credential is never moved in.
        cancel: () => {
          request(VAULT_METHODS.loginCancel, { loginId }).catch(() => {});
        },
        done,
      };
    },
    newTokenFile(kind: LeaseProvider, accountId: string): string {
      const file =
        accountsDir && accountTokenFile(accountsDir, kind, accountId);
      if (!file) throw new Error("The vault is unavailable.");
      return file;
    },
    discardCredential(accountId) {
      request(VAULT_METHODS.discard, { accountId }).catch(() =>
        log(`vault discard of account ${accountId} not delivered`),
      );
    },
    // A vault older than a token-only record's version is never asked about
    // it (Task-1566 O2, Task-1607): it keeps none, so a get is absent and a
    // write fails.
    integrationPut: async (userId, integration, credential) => {
      if (keepsNo(integration)) return { ok: false, unavailable: true };
      let unsealed = false;
      const outcome = await integrationCall(
        VAULT_METHODS.integrationPut,
        { userId, integration, credential },
        written,
        INTEGRATION_WRITE_TIMEOUT_MS,
        undefined,
        (code) => {
          unsealed = code === VAULT_UNSEALED;
        },
      );
      return unsealed ? { ok: false, unsealed: true } : outcome;
    },
    integrationGet: (userId, integration, { signal } = {}) =>
      // Before the handshake the vault's version is unknown. Don't report a
      // compatible or Coder record as absent before we can ask.
      (integration === "openai-compatible" || integration === "coder") &&
      connection?.peerVersion === undefined
        ? Promise.resolve({ ok: false, unavailable: true })
        : keepsNo(integration)
          ? Promise.resolve({ ok: false, absent: true })
          : integrationCall(
              VAULT_METHODS.integrationGet,
              { userId, integration },
              decodeRecord,
              integration === "atlassian"
                ? ATLASSIAN_GET_WAIT_MS
                : INTEGRATION_GET_TIMEOUT_MS,
              signal,
            ),
    integrationClear: (userId, integration) =>
      keepsNo(integration)
        ? Promise.resolve({ ok: false, unavailable: true })
        : integrationCall(
            VAULT_METHODS.integrationClear,
            { userId, integration },
            written,
            INTEGRATION_WRITE_TIMEOUT_MS,
          ),
    integrationConnect: (userId, integration, request) =>
      connects[integration](userId, request),
    // A 1.2 vault answers `unknown_method`: unavailable, like any request
    // error. An invalid request is never sent.
    githubToken: (userId, request, { signal } = {}) =>
      isGithubTokenRequest(request)
        ? integrationCall(
            VAULT_METHODS.githubToken,
            { userId, owner: request.owner, repo: request.repo },
            decodeGithubToken,
            INTEGRATION_TOKEN_TIMEOUT_MS,
            signal,
          )
        : Promise.resolve({ ok: false, invalid: true }),
    inputsChanged() {
      if (sendQueued) return;
      sendQueued = true;
      queueMicrotask(() => {
        sendQueued = false;
        if (connection) sendInputs(connection, false);
      });
    },
    connected: () => connection !== undefined,
    close() {
      closing = true;
      if (redial) clearTimeout(redial);
      dialing?.destroy();
      opening?.end("the vault link closed");
      connection?.end("the vault link closed");
    },
  };
}
