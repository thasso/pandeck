/**
 * Direct `/mcp` with OAuth sign-in over the real edge (`gatewayEdge.ts`):
 * discovery, registration, the page's consent, the token endpoint, `/mcp`
 * with the grant's scopes and the user's switches read per call, refresh
 * rotation, revocation, the refusals that keep codes on loopback, and that
 * no token, code, verifier or state reaches a log line.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, test, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import type { EdgeTools } from "../gateway/edgeTools.ts";
import { edgeTlsFor } from "../gateway/x509.ts";
import { startEdge } from "../gatewayEdge.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  PUBLIC_ORIGIN,
  startFakeIssuer,
} from "../test/gatewayUiIssuer.ts";

const EDGE_ISSUER = "https://issuer.test";
const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: edgeTls.caCertPem, keepAlive: true });
const logs: string[] = [];
const open: { close(): Promise<void> | void }[] = [];
let distDir: string;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          ...options.headers,
          ...(options.body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(options.body)) }),
        },
        agent,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const json = (answer: Answer) => JSON.parse(answer.body) as Record<string, any>;

function cookieValue(answer: Answer, name: string): string | undefined {
  for (const line of answer.headers["set-cookie"] ?? [])
    if (line.startsWith(`${name}=`))
      return line.slice(name.length + 1).split(";")[0];
  return undefined;
}

/** The tools `/mcp` lists; `handleMcp` answers the names `exposed` allows. */
const TOOLS = [
  { name: "jira_get_issue", effect: "read" as const },
  { name: "jira_mutate_issue", effect: "write" as const },
  { name: "slack_search", effect: "read" as const },
];

function fakeTools(): EdgeTools {
  const listed = TOOLS.map((tool) => ({
    ...tool,
    description: "d",
    inputSchema: {},
    actionKey: tool.name,
  }));
  const handleMcp: EdgeTools["handleMcp"] = (req, res, caller) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        clientId: caller.clientId,
        exposed: TOOLS.map((tool) => tool.name).filter((name) =>
          caller.exposed(name),
        ),
      }),
    );
  };
  return {
    handleMcp,
    handleTransfer: () => {},
    heldByTransfer: () => false,
    closeRefusedTransfer: () => {},
    host: {
      jiraApi: () => Promise.reject(new Error("unused")),
      keyedApi: () => Promise.reject(new Error("unused")),
      tempoApi: () => Promise.reject(new Error("unused")),
      list: () => listed,
      mcpList: () => TOOLS,
      clientOnlyNames: () => [],
      callForClient: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    },
    integrations: {
      atlassian: {
        parse: () => ({ ok: false }),
        check: () => Promise.resolve({ ok: false, problem: "failed" }),
        describe: () => undefined,
      },
      slack: { describe: () => undefined },
    },
  } as unknown as EdgeTools;
}

async function startUi(mcpOAuth: boolean) {
  const edgeIssuer = await startFakeIssuer({
    advertised: EDGE_ISSUER,
    now: () => Date.now(),
  });
  open.push({ close: () => edgeIssuer.close() });
  mkdirSync(DATA_DIR, { recursive: true });
  const dir = mkdtempSync(join(DATA_DIR, "gateway-mcp-oauth-"));
  writeFileSync(join(dir, "cert.pem"), edgeTls.serverCertPem);
  writeFileSync(join(dir, "key.pem"), edgeTls.serverKeyPem, { mode: 0o600 });
  const uiConfig = join(dir, "ui.json");
  writeFileSync(
    uiConfig,
    JSON.stringify({
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      certFile: join(dir, "cert.pem"),
      keyFile: join(dir, "key.pem"),
      distDir,
      oidc: {
        issuer: EDGE_ISSUER,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_PW,
      },
      allow: { emailDomains: ["example.org"] },
      ...(mcpOAuth ? { mcpOAuth: true } : {}),
    }),
    { mode: 0o600 },
  );
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const edge = await startEdge(
    {
      stateDir: join(dir, "state"),
      port: 0,
      modelPort: 0,
      clientPort: 0,
      enrollPort: 0,
      uiConfig,
    },
    {
      log: (line) => logs.push(line),
      oidcTestOptions: {
        fetch: (url, init) =>
          fetch(url.replace(EDGE_ISSUER, edgeIssuer.listening), init),
      },
      tools: fakeTools(),
    },
  );
  open.push(edge);
  const port = edge.uiPort!;
  const signIn = async (): Promise<string> => {
    const login = await request(port, "/auth/login");
    const provider = new URL(login.headers.location!);
    const signin = cookieValue(login, "__Host-pgw_signin")!;
    const code = edgeIssuer.authorize(provider, {
      claims: (claims) => ({ ...claims, sub: "subject-1" }),
    });
    const answer = await request(
      port,
      `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(provider.searchParams.get("state")!)}`,
      { headers: { cookie: `__Host-pgw_signin=${signin}` } },
    );
    const session = cookieValue(answer, "__Host-pgw_session");
    assert.ok(session, "signed in");
    return `__Host-pgw_session=${session}`;
  };
  return { port, signIn };
}

const MUTATION = {
  origin: PUBLIC_ORIGIN,
  "x-gateway-ui": "1",
  "content-type": "application/json",
};

const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values).toString(),
});

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};

beforeAll(() => {
  distDir = mkdtempSync(join(tmpdir(), "gateway-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>g</title>",
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!.close();
  logs.length = 0;
});

test("without mcpOAuth every direct /mcp route is 404", async () => {
  const { port, signIn } = await startUi(false);
  for (const path of [
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/oauth/authorize?client_id=x",
  ])
    assert.equal((await request(port, path)).status, 404, path);
  for (const path of ["/mcp", "/oauth/register", "/oauth/token"])
    assert.equal(
      (await request(port, path, { method: "POST", body: "{}" })).status,
      404,
      path,
    );
  const cookie = await signIn();
  assert.equal(
    (await request(port, "/api/mcp/connections", { headers: { cookie } }))
      .status,
    404,
  );
});

test("sign-in, consent, /mcp with the grant's scopes, refresh, revoke", async () => {
  const { port, signIn } = await startUi(true);
  const resource = `${PUBLIC_ORIGIN}/mcp`;

  // Discovery.
  const unauthenticated = await request(port, "/mcp", {
    method: "POST",
    body: "{}",
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal(
    unauthenticated.headers["www-authenticate"],
    `Bearer resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
  );
  const prm = json(
    await request(port, "/.well-known/oauth-protected-resource/mcp"),
  );
  assert.equal(prm.resource, resource);
  assert.deepEqual(prm.authorization_servers, [PUBLIC_ORIGIN]);
  assert.deepEqual(prm.scopes_supported, [
    "jira:read",
    "jira:write",
    "slack:read",
  ]);
  const asm = json(
    await request(port, "/.well-known/oauth-authorization-server"),
  );
  assert.equal(asm.issuer, PUBLIC_ORIGIN);
  assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);

  // Registration: loopback callbacks only, never from a browser.
  const refused = await request(port, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }),
  });
  assert.equal(refused.status, 400);
  assert.equal(json(refused).error, "invalid_redirect_uri");
  const fromBrowser = await request(port, "/oauth/register", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://evil.example",
    },
    body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:5555/callback"] }),
  });
  assert.equal(fromBrowser.status, 403);
  const registered = await request(port, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test harness",
      redirect_uris: ["http://127.0.0.1:5555/callback"],
    }),
  });
  assert.equal(registered.status, 201);
  const clientId = json(registered).client_id as string;
  assert.equal(json(registered).token_endpoint_auth_method, "none");

  // Authorization: any loopback port, PKCE S256 required.
  const { verifier, challenge } = pkce();
  const callback = "http://127.0.0.1:6000/callback";
  const authorizeUrl = (extra: Record<string, string>) =>
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      state: "state-123",
      resource,
      ...extra,
    })}`;
  const noPkce = await request(port, authorizeUrl({}));
  assert.equal(noPkce.status, 303);
  const noPkceTarget = new URL(noPkce.headers.location!);
  assert.equal(noPkceTarget.origin, "http://127.0.0.1:6000");
  assert.equal(noPkceTarget.searchParams.get("error"), "invalid_request");
  assert.equal(noPkceTarget.searchParams.get("state"), "state-123");
  const elsewhere = await request(
    port,
    authorizeUrl({
      redirect_uri: "http://127.0.0.1:6000/other",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }),
  );
  assert.equal(elsewhere.status, 400);
  assert.equal(elsewhere.headers.location, undefined);
  const authorized = await request(
    port,
    authorizeUrl({ code_challenge: challenge, code_challenge_method: "S256" }),
  );
  assert.equal(authorized.status, 303);
  const location = authorized.headers.location!;
  assert.ok(location.startsWith("/#mcp-authorize="), location);
  const consent = location.slice("/#mcp-authorize=".length);

  // The callback is required: the token request must have one to match.
  const { redirect_uri: _omitted, ...withoutCallback } = Object.fromEntries(
    new URL(
      `https://x${authorizeUrl({ code_challenge: challenge, code_challenge_method: "S256" })}`,
    ).searchParams,
  );
  const noCallback = await request(
    port,
    `/oauth/authorize?${new URLSearchParams(withoutCallback)}`,
  );
  assert.equal(noCallback.status, 400);
  assert.equal(noCallback.headers.location, undefined);

  // Consent on the page: session and CSRF gate.
  const cookie = await signIn();
  const me = json(await request(port, "/api/me", { headers: { cookie } }));
  assert.equal(
    (
      await request(port, "/api/mcp/authorize/describe", {
        method: "POST",
        headers: { ...MUTATION },
        body: JSON.stringify({ request: consent }),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await request(port, "/api/mcp/authorize/describe", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ request: consent }),
      })
    ).status,
    403,
  );
  const described = json(
    await request(port, "/api/mcp/authorize/describe", {
      method: "POST",
      headers: { ...MUTATION, cookie },
      body: JSON.stringify({ request: consent }),
    }),
  );
  assert.equal(described.clientName, "Test harness");
  assert.equal(described.callback, "127.0.0.1:6000");
  assert.deepEqual(described.defaultScopes, ["jira:read", "slack:read"]);
  const decide = (scopes: string[], approve = true, userId = me.userId) =>
    request(port, "/api/mcp/authorize/decide", {
      method: "POST",
      headers: { ...MUTATION, cookie },
      body: JSON.stringify({ request: consent, userId, approve, scopes }),
    });
  // The dialog showed another account than the session now holds.
  const switched = await decide(["jira:read"], true, "someone-else");
  assert.equal(switched.status, 409);
  assert.equal(json(switched).error, "session_changed");
  assert.equal((await decide(["unknown:read"])).status, 400);
  assert.equal((await decide([])).status, 400);
  const denied = new URL(json(await decide([], false)).redirect);
  assert.equal(denied.searchParams.get("error"), "access_denied");
  const approved = new URL(json(await decide(["jira:read"])).redirect);
  assert.equal(approved.origin + approved.pathname, callback);
  assert.equal(approved.searchParams.get("state"), "state-123");
  assert.equal(approved.searchParams.get("iss"), PUBLIC_ORIGIN);
  const code = approved.searchParams.get("code")!;

  // Token endpoint: the verifier and callback must match; a code works once.
  const exchange = (values: Record<string, string>) =>
    request(
      port,
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code,
        redirect_uri: callback,
        client_id: clientId,
        code_verifier: verifier,
        ...values,
      }),
    );
  const wrongVerifier = await exchange({ code_verifier: pkce().verifier });
  assert.equal(json(wrongVerifier).error, "invalid_grant");
  // The failed attempt used the code up.
  assert.equal(json(await exchange({})).error, "invalid_grant");
  const second = new URL(json(await decide(["jira:read"])).redirect);
  const tokenAnswer = await request(
    port,
    "/oauth/token",
    form({
      grant_type: "authorization_code",
      code: second.searchParams.get("code")!,
      redirect_uri: callback,
      client_id: clientId,
      code_verifier: verifier,
    }),
  );
  assert.equal(tokenAnswer.status, 200);
  assert.equal(tokenAnswer.headers["cache-control"], "no-store");
  const tokens = json(tokenAnswer);
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.scope, "jira:read");

  // /mcp: the grant's scopes and the user's switches, read per call.
  const mcp = (token: string, headers: Record<string, string> = {}) =>
    request(port, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, ...headers },
      body: "{}",
    });
  const first = json(await mcp(tokens.access_token));
  assert.deepEqual(first.exposed, ["jira_get_issue"]);
  assert.match(first.clientId, /^grant mg_/);
  assert.equal(
    (await mcp(tokens.access_token, { origin: PUBLIC_ORIGIN })).status,
    403,
  );
  const listedAnswer = await request(port, "/api/mcp/connections", {
    headers: { cookie },
  });
  assert.equal(listedAnswer.headers["cache-control"], "no-store");
  const listed = json(listedAnswer);
  assert.equal(listed.endpoint, `${PUBLIC_ORIGIN}/mcp`);
  assert.equal(listed.grants.length, 1);
  const grantId = listed.grants[0].id as string;
  const set = await request(port, "/api/mcp/connections/set", {
    method: "POST",
    headers: { ...MUTATION, cookie },
    body: JSON.stringify({ grantId, scopes: ["jira:read", "jira:write"] }),
  });
  assert.equal(set.status, 200);
  assert.deepEqual(json(await mcp(tokens.access_token)).exposed, [
    "jira_get_issue",
    "jira_mutate_issue",
  ]);
  const off = await request(port, "/api/tools/set", {
    method: "POST",
    headers: { ...MUTATION, cookie },
    body: JSON.stringify({
      name: "jira_get_issue",
      channel: "mcp",
      enabled: false,
    }),
  });
  assert.equal(off.status, 200);
  assert.deepEqual(json(await mcp(tokens.access_token)).exposed, [
    "jira_mutate_issue",
  ]);

  // A resource other than the endpoint is refused.
  const otherTarget = await request(
    port,
    "/oauth/token",
    form({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: "https://elsewhere.example/mcp",
    }),
  );
  assert.equal(json(otherTarget).error, "invalid_target");
  const repeated = await request(port, "/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `${new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource,
    })}&resource=${encodeURIComponent("https://elsewhere.example/mcp")}`,
  });
  assert.equal(json(repeated).error, "invalid_target");

  // Refresh: rotates, for the same client only.
  const refresh = (token: string, client = clientId) =>
    request(
      port,
      "/oauth/token",
      form({
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: client,
      }),
    );
  const refreshed = json(await refresh(tokens.refresh_token));
  assert.ok(refreshed.access_token);
  const other = json(
    await request(port, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:1/cb"] }),
    }),
  ).client_id as string;
  assert.equal(
    json(await refresh(refreshed.refresh_token, other)).error,
    "invalid_grant",
  );

  // Revoke: the tokens stop working at once.
  const revoked = await request(port, "/api/mcp/connections/revoke", {
    method: "POST",
    headers: { ...MUTATION, cookie },
    body: JSON.stringify({ grantId }),
  });
  assert.equal(revoked.status, 200);
  assert.equal((await mcp(refreshed.access_token)).status, 401);
  assert.equal(
    json(await refresh(refreshed.refresh_token)).error,
    "invalid_grant",
  );
  assert.equal(
    json(await refresh(tokens.refresh_token)).error,
    "invalid_grant",
  );

  // No secret in any log line.
  const secrets = [
    code,
    verifier,
    "state-123",
    tokens.access_token,
    tokens.refresh_token,
    refreshed.access_token,
    refreshed.refresh_token,
    "Test harness",
  ];
  for (const line of logs)
    for (const secret of secrets) assert.ok(!line.includes(secret), line);
});
