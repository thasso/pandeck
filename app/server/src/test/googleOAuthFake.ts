/**
 * A loopback stand-in for Google's OAuth token endpoint and userinfo
 * (Task-1573): one HTTPS server presenting one CA-issued `*.googleapis.com`
 * certificate for both `oauth2.googleapis.com` and
 * `openidconnect.googleapis.com` (as `googleFake.ts`), reached through the
 * vault's connect override (`GoogleEndpoint`), so the TLS name and `Host`
 * stay the real ones and are recorded per request. It imports nothing from
 * `gateway/` (`workerBoundary.test.ts`).
 *
 * By default it answers `POST /token` as Google documents a web-server
 * client's offline grant: the exchange with an access token, a refresh token,
 * `expires_in`, `scope` and `token_type: "Bearer"`; a refresh without a new
 * refresh token (no rotation). `GET /v1/userinfo` answers the fake account
 * with a boolean `email_verified`. A test scripts otherwise; `hold` parks the
 * next request on a route.
 *
 * Every token, code, secret, id and address here is fake, `FAKE-…-SENTINEL`
 * shaped, and none looks like a real Google token.
 */
import type { ServerResponse } from "node:http";
import https from "node:https";
import type net from "node:net";
import type { TLSSocket } from "node:tls";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";

export const FAKE_GOOGLE_CLIENT = {
  clientId: "FAKE-GOOGLE-CLIENT-ID-SENTINEL.apps.example.test",
  clientSecret: "FAKE-GOOGLE-CLIENT-SECRET-SENTINEL",
};
export const FAKE_GOOGLE_CODE = "FAKE-GOOGLE-CODE-SENTINEL";
export const FAKE_GOOGLE_REDIRECT =
  "https://gateway.example.test/auth/google/callback";
export const FAKE_GOOGLE_SUB = "FAKE-GOOGLE-SUB-SENTINEL-1";
export const FAKE_GOOGLE_EMAIL = "fake.google.user@example.test";
export const FAKE_GOOGLE_SCOPE = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
].join(" ");
/** A fake value built from parts at runtime, never one literal. */
function sentinel(...parts: string[]): string {
  return ["FAKE", "GOOGLE", ...parts, "SENTINEL"].join("-");
}
/** Fixed token values tests script answers or records with; all fake. */
export const FAKE_GOOGLE_TOKENS = {
  storedRefresh: sentinel("REFRESH", "STORED"),
  scriptedAccess: sentinel("ACCESS", "SCRIPTED"),
  scriptedRefresh: sentinel("REFRESH", "SCRIPTED"),
  refreshedAccess: sentinel("ACCESS", "REFRESHED"),
  newRefresh: sentinel("REFRESH", "NEW"),
  plantedRefresh: sentinel("REFRESH", "PLANTED"),
  probeAccess: sentinel("ACCESS", "PROBE"),
} as const;
/** Error text Google might send; must never reach a log line or answer. */
export const FAKE_GOOGLE_ERROR_TEXT = "FAKE-GOOGLE-ERROR-TEXT-SENTINEL";

export type GoogleOAuthRoute = "token" | "userinfo" | "other";

export interface SeenGoogleOAuthRequest {
  route: GoogleOAuthRoute;
  method: string;
  /** The request target as sent, query included. */
  path: string;
  /** The TLS server name the client asked for. */
  servername: string | false | null;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** The form body's fields. */
  form: Record<string, string>;
}

export type GoogleOAuthResponder = (
  seen: SeenGoogleOAuthRequest,
  res: { status(code: number, body: unknown): void; raw: ServerResponse },
) => void;

export interface GoogleOAuthFake {
  /** The vault's `googleEndpoint`: where to connect and the CA. */
  readonly endpoint: {
    connect: { host: string; port: number };
    ca: string;
    timeoutMs?: number;
  };
  readonly seen: SeenGoogleOAuthRequest[];
  /** What `/token` answers; default the documented offline grant. */
  token: GoogleOAuthResponder;
  /** What `/v1/userinfo` answers; default the fake verified account. */
  userinfo: GoogleOAuthResponder;
  /** The `expires_in` the default token answers carry; 3599. */
  expiresInS: number;
  /** Refresh tokens the default token route issued at exchange, in order. */
  readonly issuedRefresh: string[];
  /** Access tokens the default token route issued, in order. */
  readonly issuedAccess: string[];
  /**
   * Parks the next request on `route` until `release()`: `arrived` settles
   * when it is parked.
   */
  hold(route: GoogleOAuthRoute): { arrived: Promise<void>; release(): void };
  /** Requests on one route. */
  on(route: GoogleOAuthRoute): SeenGoogleOAuthRequest[];
  /** The refresh tokens the vault sent in refreshes, in order. */
  refreshesSent(): string[];
  /** Back to the default answers, forgetting what was seen. */
  reset(): void;
  close(): Promise<void>;
}

export function googleJson(
  status: number,
  body: unknown,
): GoogleOAuthResponder {
  return (_seen, res) => res.status(status, body);
}

/** Userinfo for the fake account, with `change` applied. */
export function fakeUserinfo(
  change: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sub: FAKE_GOOGLE_SUB,
    name: "Fake Google User",
    email: FAKE_GOOGLE_EMAIL,
    email_verified: true,
    hd: "example.test",
    ...change,
  };
}

export async function startGoogleOAuthFake(): Promise<GoogleOAuthFake> {
  const ca = await loadOrCreateCa();
  // Bun's https.Server ignores SNICallback; one leaf must cover both names.
  const leaf = issueLeafCertificate(ca, "*.googleapis.com");
  const seen: SeenGoogleOAuthRequest[] = [];
  const issuedRefresh: string[] = [];
  const issuedAccess: string[] = [];
  const holds = new Map<
    GoogleOAuthRoute,
    { arrived: () => void; released: Promise<void> }
  >();
  let issued = 0;

  const defaultToken: GoogleOAuthResponder = (request, res) => {
    issued += 1;
    const access = `FAKE-GOOGLE-ACCESS-SENTINEL-${issued}`;
    issuedAccess.push(access);
    if (request.form.grant_type === "refresh_token") {
      res.status(200, {
        access_token: access,
        expires_in: fake.expiresInS,
        scope: FAKE_GOOGLE_SCOPE,
        token_type: "Bearer",
      });
      return;
    }
    const refresh = `FAKE-GOOGLE-REFRESH-SENTINEL-${issued}`;
    issuedRefresh.push(refresh);
    res.status(200, {
      access_token: access,
      expires_in: fake.expiresInS,
      refresh_token: refresh,
      scope: FAKE_GOOGLE_SCOPE,
      token_type: "Bearer",
      id_token: "FAKE-GOOGLE-ID-TOKEN-SENTINEL",
    });
  };
  const defaultUserinfo = googleJson(200, fakeUserinfo());

  const fake: GoogleOAuthFake = {
    endpoint: { connect: { host: "127.0.0.1", port: 0 }, ca: ca.certPem },
    seen,
    issuedRefresh,
    issuedAccess,
    expiresInS: 3599,
    token: defaultToken,
    userinfo: defaultUserinfo,
    hold(route) {
      let arrived!: () => void;
      let release!: () => void;
      const arrivedP = new Promise<void>((resolve) => (arrived = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      holds.set(route, { arrived, released });
      return { arrived: arrivedP, release };
    },
    on: (route) => seen.filter((request) => request.route === route),
    refreshesSent: () =>
      fake
        .on("token")
        .filter((request) => request.form.grant_type === "refresh_token")
        .map((request) => request.form.refresh_token ?? ""),
    reset() {
      seen.length = 0;
      fake.token = defaultToken;
      fake.userinfo = defaultUserinfo;
      fake.expiresInS = 3599;
      delete fake.endpoint.timeoutMs;
      holds.clear();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };

  const server = https.createServer(
    { key: leaf.keyPem, cert: leaf.certPem },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const path = req.url ?? "";
        const route: GoogleOAuthRoute =
          req.method === "POST" && path === "/token"
            ? "token"
            : req.method === "GET" && path === "/v1/userinfo"
              ? "userinfo"
              : "other";
        const body = Buffer.concat(chunks).toString("utf8");
        const request: SeenGoogleOAuthRequest = {
          route,
          method: req.method ?? "",
          path,
          servername: (req.socket as TLSSocket).servername,
          headers: req.headers,
          body,
          form: Object.fromEntries(new URLSearchParams(body)),
        };
        seen.push(request);
        const answer = {
          raw: res,
          status(code: number, payload: unknown) {
            if (res.destroyed) return;
            res.writeHead(code, { "content-type": "application/json" });
            res.end(
              typeof payload === "string" ? payload : JSON.stringify(payload),
            );
          },
        };
        const respond = (): void => {
          if (route === "token") fake.token(request, answer);
          else if (route === "userinfo") fake.userinfo(request, answer);
          else answer.status(404, { error: "not_found" });
        };
        const held = holds.get(route);
        if (held) {
          holds.delete(route);
          held.arrived();
          void held.released.then(respond);
        } else respond();
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  fake.endpoint.connect.port = (server.address() as net.AddressInfo).port;
  return fake;
}
