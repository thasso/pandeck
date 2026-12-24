/**
 * Direct `/mcp` with OAuth sign-in on the gateway page's origin
 * (`docs/gateway-mcp.md` "Direct connection", the contract in
 * `docs/workers.md` "The gateway's sign-in and UI"). A harness is given
 * `<publicOrigin>/mcp`, finds this authorization server through the MCP
 * discovery documents, registers itself, sends the user's browser to the
 * page to approve a choice of tool scopes, and calls `/mcp` with the access
 * token it got for the code.
 *
 * - Registration (`/oauth/register`, RFC 7591) stores nothing: the client id
 *   is the harness's name and callback URLs, encoded. Only `http` callbacks
 *   on `127.0.0.1`, `localhost` or `[::1]` are accepted, so a code only ever
 *   reaches the computer the browser runs on; the port may differ from the
 *   registered one (RFC 8252 7.3).
 * - `/oauth/authorize` checks the request and sends the browser to the
 *   page with it in the fragment (`#mcp-authorize=`); the page asks the user,
 *   and only its session's click (`/api/mcp/authorize/decide`) mints a code.
 *   PKCE with S256 is required. A code is used once, within five minutes,
 *   by the same client id, callback and verifier.
 * - `/oauth/token` exchanges a code or a refresh token (`grant_type`) for
 *   tokens from the injected `GatewayWebMcp`, which keeps the grants.
 * - `/mcp` needs no `Origin` and a live access token; the port then serves
 *   it as the grant's user with the grant's scopes, read per call.
 * - `/oauth/register`, `/oauth/token` and `/mcp` refuse any `Origin`: no
 *   browser calls them, and they answer no CORS.
 *
 * Refusals and logs are fixed: no token, code, verifier, state, client
 * name or callback in either.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  decodeGatewayUiMcpDecision,
  decodeGatewayUiMcpGrantRef,
  decodeGatewayUiMcpGrantSet,
  decodeGatewayUiMcpRequestRef,
  type GatewayUiMcpGrant,
  type GatewayUiMcpScope,
} from "@assistant/shared/gatewayUi";
import { parseJson } from "./accounts.ts";

/** The page's body bound: only an admitted upload may lift it (U8, D11). */
export interface TransferTiming {
  admitLongBody(): void;
}

/** Whether `url` is an `/mcp` upload address's raw target (Task-1470 D2). */
export function isTransferTarget(url: string): boolean {
  return url.startsWith("/mcp-transfer/");
}

/** Tokens the port answers for a code or a refresh. */
export interface GatewayWebMcpTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds. */
  expiresIn: number;
  scopes: readonly string[];
}

/**
 * What the page needs of the edge's direct `/mcp` connections. Anything
 * thrown means the store is unavailable; the user comes from the session or
 * from an access token, never from a body.
 */
export interface GatewayWebMcp {
  /** Every scope `/mcp` has a tool for. */
  scopes(): GatewayUiMcpScope[];
  create(input: {
    userId: string;
    clientId: string;
    clientName: string;
    scopes: readonly string[];
  }): GatewayWebMcpTokens | "limit_reached";
  refresh(
    refreshToken: string,
    clientId: string,
  ): GatewayWebMcpTokens | undefined;
  authenticate(
    accessToken: string,
  ): { userId: string; grantId: string } | undefined;
  /** Runs `/mcp` for the grant; answers the response itself. */
  serve(
    req: IncomingMessage,
    res: ServerResponse,
    grant: { userId: string; grantId: string },
  ): void;
  /**
   * `/mcp-transfer/<id>` (Task-1470 D2): the edge redeems the upload address
   * and reads its body, answering itself. It calls `timing.admitLongBody()`
   * only once the address is admitted, and never logs the secret or the id.
   */
  transfer(
    req: IncomingMessage,
    res: ServerResponse,
    timing: TransferTiming,
  ): void;
  /**
   * The listener's first step for every HTTP request event (AC4): true when
   * an upload used the socket, so the request is not dispatched; closed
   * with the transfer.
   */
  heldByTransfer(req: IncomingMessage): boolean;
  /** Marks and closes the socket of an upload refused before `transfer`. */
  closeRefusedTransfer(req: IncomingMessage, res: ServerResponse): void;
  list(userId: string): GatewayUiMcpGrant[];
  setScopes(
    userId: string,
    grantId: string,
    scopes: readonly string[],
  ): boolean;
  revoke(userId: string, grantId: string): boolean;
}

type Send = (
  res: ServerResponse,
  status: number,
  headers?: Record<string, string | string[]>,
  body?: string | Buffer,
) => void;

const CLIENT_PREFIX = "pgmc_";
const MAX_CLIENT_ID_CHARS = 2048;
const MAX_REDIRECT_CHARS = 200;
const MAX_REDIRECTS = 5;
const MAX_CLIENT_NAME = 100;
const DEFAULT_CLIENT_NAME = "MCP client";
const MAX_STATE_CHARS = 1024;
const MAX_FORM_BYTES = 8 * 1024;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CODES = 256;
const MAX_CODES_PER_USER = 16;
/**
 * The socket's idle bound while `/mcp` runs: past the exchange's own bound
 * (the longest tool deadline plus 5 s, 155 s today), so the handler ends it.
 */
const MCP_IDLE_MS = 170_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{1,200})$/;
/** Characters a name cannot show: controls, separators, format marks. */
const UNDISPLAYABLE = /[\p{C}\p{Zl}\p{Zp}]/gu;
/** The page's API paths for consent and connections. */
const API_PREFIX = "/api/mcp/";
/** The fragment the page reads an authorization request from. */
const MCP_AUTHORIZE_FRAGMENT = "#mcp-authorize=";
/** The page API body bound: a consent request is up to 8,192 characters. */
export const MCP_API_BODY_BYTES = 16 * 1024;

interface Client {
  name: string;
  redirectUris: string[];
}

/** One checked authorization request, as `/oauth/authorize` passed it on. */
interface AuthorizeRequest {
  clientId: string;
  client: Client;
  redirectUri: string;
  challenge: string;
  state: string | undefined;
}

interface PendingCode {
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  scopes: string[];
  expiresAt: number;
}

const sha256 = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

const b64 = (value: string): string =>
  Buffer.from(value, "utf8").toString("base64url");

function unb64(value: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A loopback `http` callback with no credentials or fragment, else undefined. */
function loopbackUrl(raw: unknown): URL | undefined {
  if (typeof raw !== "string" || raw.length > MAX_REDIRECT_CHARS)
    return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    !raw.includes("#")
    ? url
    : undefined;
}

/** The registered callback `raw` matches, any port, else undefined. */
function matchRedirect(client: Client, raw: string): string | undefined {
  const wanted = loopbackUrl(raw);
  if (!wanted) return undefined;
  return client.redirectUris.some((registered) => {
    const url = new URL(registered);
    return (
      url.hostname === wanted.hostname &&
      url.pathname === wanted.pathname &&
      url.search === wanted.search
    );
  })
    ? raw
    : undefined;
}

function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_CLIENT_NAME;
  const name = raw.replace(UNDISPLAYABLE, " ").trim().slice(0, MAX_CLIENT_NAME);
  return name === "" ? DEFAULT_CLIENT_NAME : name;
}

function encodeClient(client: Client): string {
  return (
    CLIENT_PREFIX +
    b64(JSON.stringify({ n: client.name, r: client.redirectUris }))
  );
}

/** The client an id names, checked again; undefined for any other id. */
function decodeClient(clientId: unknown): Client | undefined {
  if (
    typeof clientId !== "string" ||
    clientId.length > MAX_CLIENT_ID_CHARS ||
    !clientId.startsWith(CLIENT_PREFIX)
  )
    return undefined;
  const value = unb64(clientId.slice(CLIENT_PREFIX.length)) as {
    n?: unknown;
    r?: unknown;
  } | null;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.n !== "string" ||
    !Array.isArray(value.r) ||
    value.r.length === 0 ||
    value.r.length > MAX_REDIRECTS ||
    !value.r.every((uri) => loopbackUrl(uri) !== undefined)
  )
    return undefined;
  return { name: cleanName(value.n), redirectUris: value.r as string[] };
}

function encodeRequest(request: AuthorizeRequest): string {
  return b64(
    JSON.stringify({
      c: request.clientId,
      u: request.redirectUri,
      h: request.challenge,
      s: request.state ?? null,
    }),
  );
}

/** A consent fragment's request, every part checked again. */
function decodeRequest(raw: string): AuthorizeRequest | undefined {
  const value = unb64(raw) as Record<string, unknown> | null | undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const client = decodeClient(value.c);
  if (!client || typeof value.u !== "string") return undefined;
  const redirectUri = matchRedirect(client, value.u);
  if (
    !redirectUri ||
    typeof value.h !== "string" ||
    !PKCE_RE.test(value.h) ||
    (value.s !== null &&
      (typeof value.s !== "string" || value.s.length > MAX_STATE_CHARS))
  )
    return undefined;
  return {
    clientId: value.c as string,
    client,
    redirectUri,
    challenge: value.h,
    state: typeof value.s === "string" ? value.s : undefined,
  };
}

/** `redirectUri` with the answer's parameters added. */
function callbackWith(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}

function readLimited(
  req: IncomingMessage,
  limit: number,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    if (Number(req.headers["content-length"] ?? 0) > limit) {
      req.resume();
      return resolve(undefined);
    }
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

export interface McpOAuthOptions {
  publicOrigin: string;
  port: GatewayWebMcp;
  send: Send;
  log: (line: string) => void;
  now: () => number;
  /** The listener's baseline idle bound, restored after `/mcp`. */
  idleMs: number;
}

export function createMcpOAuth(options: McpOAuthOptions) {
  const { publicOrigin: origin, port, send, log, now, idleMs } = options;
  const resource = `${origin}/mcp`;
  const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const codes = new Map<string, PendingCode>();
  /** Every `resource` indicator (RFC 8707, repeatable) names the endpoint. */
  const knownTargets = (targets: string[]): boolean =>
    targets.every((target) => target === resource || target === `${resource}/`);

  const json = (
    res: ServerResponse,
    status: number,
    value: unknown,
    headers: Record<string, string> = {},
  ): void =>
    send(
      res,
      status,
      {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...headers,
      },
      JSON.stringify(value),
    );
  const noStore = { "cache-control": "no-store", pragma: "no-cache" };
  const oauthError = (
    res: ServerResponse,
    status: number,
    error: string,
    description?: string,
  ): void =>
    json(
      res,
      status,
      description ? { error, error_description: description } : { error },
      noStore,
    );
  const textPage = (res: ServerResponse, status: number, body: string) =>
    send(
      res,
      status,
      {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
      body,
    );

  const scopeNames = (): Set<string> =>
    new Set(port.scopes().map((scope) => scope.scope));

  const sweepCodes = (): void => {
    for (const [key, code] of codes)
      if (now() >= code.expiresAt) codes.delete(key);
  };

  const protectedResource = () => ({
    resource,
    authorization_servers: [origin],
    scopes_supported: [...scopeNames()],
    bearer_methods_supported: ["header"],
    resource_name: "Pandeck gateway",
  });

  const authorizationServer = () => ({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...scopeNames()],
    authorization_response_iss_parameter_supported: true,
  });

  const register = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const body = await readLimited(req, MAX_FORM_BYTES);
    if (!body) return oauthError(res, 413, "invalid_client_metadata");
    const value = parseJson(body) as Record<string, unknown> | undefined;
    if (typeof value !== "object" || value === null)
      return oauthError(res, 400, "invalid_client_metadata");
    const uris = value.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECTS ||
      !uris.every((uri) => loopbackUrl(uri) !== undefined)
    )
      return oauthError(
        res,
        400,
        "invalid_redirect_uri",
        "Only http callbacks on 127.0.0.1, localhost or [::1] are accepted.",
      );
    const grantTypes = value.grant_types ?? ["authorization_code"];
    const responseTypes = value.response_types ?? ["code"];
    if (
      !Array.isArray(grantTypes) ||
      !grantTypes.includes("authorization_code") ||
      !grantTypes.every(
        (type) => type === "authorization_code" || type === "refresh_token",
      ) ||
      !Array.isArray(responseTypes) ||
      !responseTypes.every((type) => type === "code")
    )
      return oauthError(res, 400, "invalid_client_metadata");
    const client: Client = {
      name: cleanName(value.client_name),
      redirectUris: [...new Set(uris as string[])],
    };
    const clientId = encodeClient(client);
    if (clientId.length > MAX_CLIENT_ID_CHARS)
      return oauthError(res, 400, "invalid_client_metadata");
    json(
      res,
      201,
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(now() / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      noStore,
    );
  };

  const authorize = (url: URL, res: ServerResponse): void => {
    const params = url.searchParams;
    const clientId = params.get("client_id");
    const client = decodeClient(clientId);
    if (!client)
      return textPage(
        res,
        400,
        "Unknown client. Start the sign-in again from the harness.",
      );
    // Required, so the token request's own `redirect_uri` always has one to match.
    const rawRedirect = params.get("redirect_uri");
    const redirectUri =
      rawRedirect === null ? undefined : matchRedirect(client, rawRedirect);
    if (!redirectUri)
      return textPage(
        res,
        400,
        "Unknown callback. Start the sign-in again from the harness.",
      );
    const state = params.get("state") ?? undefined;
    const fail = (error: string): void =>
      send(res, 303, {
        location: callbackWith(redirectUri, {
          error,
          ...(state !== undefined && state.length <= MAX_STATE_CHARS
            ? { state }
            : {}),
          iss: origin,
        }),
        "cache-control": "no-store",
      });
    if (params.get("response_type") !== "code")
      return fail("unsupported_response_type");
    const challenge = params.get("code_challenge");
    if (
      challenge === null ||
      !PKCE_RE.test(challenge) ||
      params.get("code_challenge_method") !== "S256" ||
      (state !== undefined && state.length > MAX_STATE_CHARS)
    )
      return fail("invalid_request");
    if (!knownTargets(params.getAll("resource"))) return fail("invalid_target");
    const request = encodeRequest({
      clientId: clientId!,
      client,
      redirectUri,
      challenge,
      state,
    });
    send(res, 303, {
      location: `/${MCP_AUTHORIZE_FRAGMENT}${request}`,
      "cache-control": "no-store",
    });
  };

  const tokenAnswer = (res: ServerResponse, tokens: GatewayWebMcpTokens) =>
    json(
      res,
      200,
      {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        scope: tokens.scopes.join(" "),
      },
      noStore,
    );

  const token = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const body = await readLimited(req, MAX_FORM_BYTES);
    if (!body) return oauthError(res, 413, "invalid_request");
    const type = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim();
    if (type.toLowerCase() !== "application/x-www-form-urlencoded")
      return oauthError(res, 400, "invalid_request");
    const form = new URLSearchParams(body.toString("utf8"));
    const clientId = form.get("client_id") ?? basicClientId(req);
    if (clientId === undefined || clientId === null || !decodeClient(clientId))
      return oauthError(res, 401, "invalid_client");
    if (!knownTargets(form.getAll("resource")))
      return oauthError(res, 400, "invalid_target");
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const key = CODE_RE.test(code) ? sha256(code).toString("hex") : "";
      const pending = codes.get(key);
      codes.delete(key);
      const verifier = form.get("code_verifier") ?? "";
      if (
        !pending ||
        now() >= pending.expiresAt ||
        pending.clientId !== clientId ||
        pending.redirectUri !== form.get("redirect_uri") ||
        !PKCE_RE.test(verifier) ||
        sha256(verifier).toString("base64url") !== pending.challenge
      ) {
        log("ui mcp: code refused");
        return oauthError(res, 400, "invalid_grant");
      }
      let tokens: GatewayWebMcpTokens | "limit_reached";
      try {
        tokens = port.create({
          userId: pending.userId,
          clientId,
          clientName: pending.clientName,
          scopes: pending.scopes,
        });
      } catch {
        log(`ui mcp: grant failed user=${pending.userId}`);
        return oauthError(res, 503, "temporarily_unavailable");
      }
      if (tokens === "limit_reached") {
        log(`ui mcp: grant refused (limit) user=${pending.userId}`);
        return oauthError(
          res,
          400,
          "access_denied",
          "Too many connections. Revoke one on the gateway page.",
        );
      }
      log(`ui mcp: connected user=${pending.userId}`);
      return tokenAnswer(res, tokens);
    }
    if (grantType === "refresh_token") {
      let tokens: GatewayWebMcpTokens | undefined;
      try {
        tokens = port.refresh(form.get("refresh_token") ?? "", clientId);
      } catch {
        log("ui mcp: refresh failed");
        return oauthError(res, 503, "temporarily_unavailable");
      }
      if (!tokens) {
        log("ui mcp: refresh refused");
        return oauthError(res, 400, "invalid_grant");
      }
      return tokenAnswer(res, tokens);
    }
    return oauthError(res, 400, "unsupported_grant_type");
  };

  const mcp = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.headers.origin !== undefined) {
      req.resume();
      return json(res, 403, { error: "origin not allowed" });
    }
    const bearer = BEARER_RE.exec(req.headers.authorization ?? "")?.[1];
    let grant: { userId: string; grantId: string } | undefined;
    try {
      grant = bearer === undefined ? undefined : port.authenticate(bearer);
    } catch {
      grant = undefined;
    }
    if (!grant) {
      req.resume();
      return json(
        res,
        401,
        { error: "sign-in required" },
        {
          "www-authenticate": `Bearer resource_metadata="${metadataUrl}"${bearer === undefined ? "" : ', error="invalid_token"'}`,
        },
      );
    }
    res.setHeader("cache-control", "no-store");
    req.socket.setTimeout(MCP_IDLE_MS);
    res.once("close", () => req.socket.setTimeout(idleMs));
    port.serve(req, res, grant);
  };

  /**
   * The routes outside the page's session and mutation gate: discovery,
   * registration, authorization, tokens, `/mcp` and its upload addresses.
   * True when it answered.
   */
  const publicRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    timing: TransferTiming,
  ): Promise<boolean> => {
    const method = req.method ?? "GET";
    const path = url.pathname;
    // Before any body byte: the edge decides, and refuses any `Origin`.
    if (isTransferTarget(req.url ?? "")) {
      port.transfer(req, res, timing);
      return true;
    }
    if (path === "/mcp") {
      mcp(req, res);
      return true;
    }
    if (
      method === "GET" &&
      (path === "/.well-known/oauth-protected-resource" ||
        path === "/.well-known/oauth-protected-resource/mcp")
    ) {
      json(res, 200, protectedResource(), { "cache-control": "no-cache" });
      return true;
    }
    if (
      method === "GET" &&
      path === "/.well-known/oauth-authorization-server"
    ) {
      json(res, 200, authorizationServer(), { "cache-control": "no-cache" });
      return true;
    }
    if (method === "GET" && path === "/oauth/authorize") {
      authorize(url, res);
      return true;
    }
    if (path === "/oauth/register" || path === "/oauth/token") {
      if (method !== "POST") {
        req.resume();
        json(res, 405, { error: "method not allowed" }, { allow: "POST" });
        return true;
      }
      if (req.headers.origin !== undefined) {
        req.resume();
        json(res, 403, { error: "origin not allowed" });
        return true;
      }
      await (path === "/oauth/register" ? register(req, res) : token(req, res));
      return true;
    }
    return false;
  };

  const connections = (userId: string) => ({
    endpoint: resource,
    scopes: port.scopes(),
    grants: port.list(userId),
  });

  /** A non-empty (`required`) subset of the scopes `/mcp` has, else undefined. */
  const knownScopes = (
    scopes: readonly string[],
    required: boolean,
  ): string[] | undefined => {
    const known = scopeNames();
    const unique = [...new Set(scopes)];
    return unique.every((scope) => known.has(scope)) &&
      (!required || unique.length > 0)
      ? unique
      : undefined;
  };

  /**
   * `/api/mcp/*` behind the page's session and mutation gate: the consent
   * request's description and decision, and the user's connections.
   */
  const api = (
    method: string,
    path: string,
    body: Buffer,
    userId: string,
    res: ServerResponse,
  ): void => {
    try {
      if (method === "GET" && path === `${API_PREFIX}connections`)
        return json(res, 200, connections(userId));
      if (method !== "POST") return textPage(res, 404, "not found");
      const value = parseJson(body);
      if (path === `${API_PREFIX}authorize/describe`) {
        const raw = decodeGatewayUiMcpRequestRef(value);
        const request = raw === undefined ? undefined : decodeRequest(raw);
        if (!request) return json(res, 400, { error: "bad_request" });
        const scopes = port.scopes();
        return json(res, 200, {
          clientName: request.client.name,
          callback: new URL(request.redirectUri).host,
          scopes,
          defaultScopes: scopes
            .filter((scope) => scope.effect === "read")
            .map((scope) => scope.scope),
        });
      }
      if (path === `${API_PREFIX}authorize/decide`) {
        const decision = decodeGatewayUiMcpDecision(value);
        const request = decision ? decodeRequest(decision.request) : undefined;
        if (!decision || !request)
          return json(res, 400, { error: "bad_request" });
        // The dialog's user, compared only: the session decides who approves.
        if (decision.userId !== userId) {
          log(`ui mcp: decision refused (session changed) user=${userId}`);
          return json(res, 409, { error: "session_changed" });
        }
        const base = { state: request.state, iss: origin };
        if (!decision.approve) {
          log(`ui mcp: denied user=${userId}`);
          return json(res, 200, {
            redirect: callbackWith(request.redirectUri, {
              error: "access_denied",
              ...base,
            }),
          });
        }
        const scopes = knownScopes(decision.scopes, true);
        if (!scopes) return json(res, 400, { error: "bad_request" });
        sweepCodes();
        const mine = [...codes.values()].filter(
          (code) => code.userId === userId,
        );
        if (codes.size >= MAX_CODES || mine.length >= MAX_CODES_PER_USER)
          return json(res, 503, { error: "unavailable" });
        const code = randomBytes(32).toString("base64url");
        codes.set(sha256(code).toString("hex"), {
          userId,
          clientId: request.clientId,
          clientName: request.client.name,
          redirectUri: request.redirectUri,
          challenge: request.challenge,
          scopes,
          expiresAt: now() + CODE_TTL_MS,
        });
        log(`ui mcp: approved user=${userId} scopes=${scopes.length}`);
        return json(res, 200, {
          redirect: callbackWith(request.redirectUri, { code, ...base }),
        });
      }
      if (path === `${API_PREFIX}connections/set`) {
        const request = decodeGatewayUiMcpGrantSet(value);
        const scopes = request ? knownScopes(request.scopes, false) : undefined;
        if (!request || !scopes)
          return json(res, 400, { error: "bad_request" });
        if (!port.setScopes(userId, request.grantId, scopes))
          return json(res, 404, { error: "unknown_grant" });
        log(`ui mcp: scopes set user=${userId} scopes=${scopes.length}`);
        return json(res, 200, connections(userId));
      }
      if (path === `${API_PREFIX}connections/revoke`) {
        const grantId = decodeGatewayUiMcpGrantRef(value);
        if (!grantId) return json(res, 400, { error: "bad_request" });
        if (!port.revoke(userId, grantId))
          return json(res, 404, { error: "unknown_grant" });
        log(`ui mcp: revoked user=${userId}`);
        return json(res, 200, connections(userId));
      }
      return textPage(res, 404, "not found");
    } catch {
      log(`ui mcp: store unavailable user=${userId}`);
      return json(res, 503, { error: "unavailable" });
    }
  };

  return { publicRoute, api };
}

/** The user name of an HTTP Basic `Authorization`, for `client_id`. */
function basicClientId(req: IncomingMessage): string | undefined {
  const match = /^Basic ([A-Za-z0-9+/=]{1,4096})$/.exec(
    req.headers.authorization ?? "",
  );
  if (!match) return undefined;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon <= 0) return undefined;
  try {
    return decodeURIComponent(decoded.slice(0, colon));
  } catch {
    return undefined;
  }
}
