/**
 * The dev server's "Sign in with Atlassian" (Task-1411), "Sign in with Slack"
 * (Task-1453), "Connect GitHub" (Task-1445) and "Connect Google" (Task-1573)
 * stay on localhost: the serve-only plugin replaces
 * `navigate.ts`, and that replacement turns each start answer (which the
 * shared decoder still pins to its provider) into this server's callback for
 * that provider, which finishes a fake sign-in. No network, no browser.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  decodeGatewayUiAtlassianConnectStart,
  decodeGatewayUiGithub,
  decodeGatewayUiGithubCheck,
  decodeGatewayUiGithubConnectStart,
  decodeGatewayUiGoogle,
  decodeGatewayUiGoogleConnectStart,
  decodeGatewayUiSlack,
  decodeGatewayUiSlackConnectStart,
} from "@assistant/shared/gatewayUi";
import { afterEach, expect, test, vi } from "vitest";
import { DEV_NAVIGATE, gatewayDevApi } from "../../gatewayDevApi.ts";

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) => void;

const NAVIGATE = fileURLToPath(new URL("./navigate.ts", import.meta.url));

function devServer() {
  const plugin = gatewayDevApi();
  let handler!: Handler;
  (plugin.configureServer as (server: unknown) => void)({
    middlewares: { use: (fn: Handler) => (handler = fn) },
  });
  return { plugin, handler };
}

/** One request through the dev middleware; answers status, headers and body. */
function request(
  handler: Handler,
  method: string,
  url: string,
  body: unknown = {},
) {
  return new Promise<{
    status: number;
    location?: string | undefined;
    body?: unknown;
  }>((resolve, reject) => {
    const req = Object.assign(new EventEmitter(), { method, url });
    const headers = new Map<string, string>();
    const res = {
      statusCode: 200,
      setHeader: (name: string, value: string) => headers.set(name, value),
      end(raw?: string) {
        resolve({
          status: this.statusCode,
          location: headers.get("location"),
          body: raw ? JSON.parse(raw) : undefined,
        });
      },
    };
    handler(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      () => reject(new Error(`not handled: ${url}`)),
    );
    if (method === "POST") {
      req.emit("data", JSON.stringify(body));
      req.emit("end");
    }
  });
}

/** The dev `goTo`, run against a stand-in window; answers where it went. */
async function devGoTo(url: string): Promise<string[]> {
  const went: string[] = [];
  vi.stubGlobal("window", {
    location: { assign: (to: string) => went.push(to) },
  });
  const source = Buffer.from(DEV_NAVIGATE).toString("base64");
  const { goTo } = (await import(
    /* @vite-ignore */ `data:text/javascript;base64,${source}`
  )) as { goTo: (url: string) => void };
  goTo(url);
  return went;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("the plugin serves only and replaces navigate.ts alone", () => {
  const { plugin } = devServer();
  expect(plugin.apply).toBe("serve");
  const load = plugin.load as (id: string) => string | null;
  expect(load(NAVIGATE)).toBe(DEV_NAVIGATE);
  expect(load(`${NAVIGATE}?t=1`)).toBe(DEV_NAVIGATE);
  expect(load(NAVIGATE.replace("navigate.ts", "gatewayApi.ts"))).toBeNull();
});

test("Sign in with Atlassian on the dev page ends on the dev callback, signed in", async () => {
  vi.stubEnv("GATEWAY_DEV_GENERIC", "");
  const { handler } = devServer();
  const start = await request(
    handler,
    "POST",
    "/api/integrations/atlassian/connect",
  );
  // The page's own decoder still accepts the answer.
  const decoded = decodeGatewayUiAtlassianConnectStart(start.body);
  expect(decoded).toBeDefined();

  const went = await devGoTo(decoded!.authorizeUrl);
  expect(went).toHaveLength(1);
  const target = new URL(went[0]!, "http://localhost:5180");
  // A path on this server: the browser never leaves localhost.
  expect(went[0]!.startsWith("/")).toBe(true);
  expect(target.origin).toBe("http://localhost:5180");
  expect(target.pathname).toBe("/auth/atlassian/callback");
  expect(target.searchParams.get("state")).toBe("FAKE_DEV_STATE");

  const back = await request(
    handler,
    "GET",
    `${target.pathname}${target.search}`,
  );
  expect(back).toMatchObject({ status: 303, location: "/" });
  const status = await request(handler, "GET", "/api/integrations/atlassian");
  expect(status.body).toMatchObject({
    connected: true,
    kind: "oauth",
    connectWith: "oauth",
  });
});

test("Sign in with Slack on the dev page ends on the Slack dev callback, connected", async () => {
  vi.stubEnv("GATEWAY_DEV_NO_SLACK", "");
  const { handler } = devServer();
  const before = await request(handler, "GET", "/api/integrations/slack");
  expect(decodeGatewayUiSlack(before.body)).toEqual({
    offered: true,
    connected: false,
  });
  const start = await request(
    handler,
    "POST",
    "/api/integrations/slack/connect",
  );
  const decoded = decodeGatewayUiSlackConnectStart(start.body);
  expect(decoded).toBeDefined();

  const went = await devGoTo(decoded!.authorizeUrl);
  expect(went).toHaveLength(1);
  expect(went[0]!.startsWith("/")).toBe(true);
  const target = new URL(went[0]!, "http://localhost:5180");
  expect(target.pathname).toBe("/auth/slack/callback");
  expect(target.searchParams.get("state")).toBe("FAKE_DEV_STATE");

  const back = await request(
    handler,
    "GET",
    `${target.pathname}${target.search}`,
  );
  expect(back).toMatchObject({ status: 303, location: "/" });
  const status = await request(handler, "GET", "/api/integrations/slack");
  expect(decodeGatewayUiSlack(status.body)).toMatchObject({
    offered: true,
    connected: true,
  });
  // Atlassian's record is untouched by the Slack sign-in.
  const atlassian = await request(
    handler,
    "GET",
    "/api/integrations/atlassian",
  );
  expect(atlassian.body).toMatchObject({ kind: "token" });
});

test("each provider's authorize URL goes to its own dev callback", async () => {
  const [atlassian] = await devGoTo(
    "https://auth.atlassian.com/authorize?state=A_STATE",
  );
  const [slack] = await devGoTo(
    "https://slack.com/oauth/v2/authorize?state=S_STATE",
  );
  expect(new URL(atlassian!, "http://dev").pathname).toBe(
    "/auth/atlassian/callback",
  );
  const [github] = await devGoTo(
    "https://github.com/login/oauth/authorize?state=G_STATE",
  );
  expect(new URL(slack!, "http://dev").pathname).toBe("/auth/slack/callback");
  expect(new URL(slack!, "http://dev").searchParams.get("state")).toBe(
    "S_STATE",
  );
  expect(new URL(github!, "http://dev").pathname).toBe("/auth/github/callback");
  expect(new URL(github!, "http://dev").searchParams.get("state")).toBe(
    "G_STATE",
  );
});

test("a dev callback's ?slack= code replays a failure; GATEWAY_DEV_NO_SLACK hides Slack", async () => {
  const { handler } = devServer();
  expect(
    await request(handler, "GET", "/auth/slack/callback?slack=team_mismatch"),
  ).toMatchObject({ status: 303, location: "/?slack=team_mismatch" });
  vi.stubEnv("GATEWAY_DEV_NO_SLACK", "1");
  const status = await request(handler, "GET", "/api/integrations/slack");
  expect(status.body).toEqual({ offered: false, connected: false });
  expect(
    await request(handler, "POST", "/api/integrations/slack/connect"),
  ).toMatchObject({ status: 404 });
});

test("GATEWAY_DEV_SLACK_PASTE shows the paste form: a user token's shape connects, nothing else does, and no sign-in starts (Task-1620)", async () => {
  vi.stubEnv("GATEWAY_DEV_NO_SLACK", "");
  vi.stubEnv("GATEWAY_DEV_SLACK_PASTE", "");
  const off = devServer().handler;
  expect(
    await request(off, "POST", "/api/integrations/slack/token", {
      token: "xoxp-t1620-dev-0001",
    }),
  ).toMatchObject({ status: 404 });

  vi.stubEnv("GATEWAY_DEV_SLACK_PASTE", "1");
  const { handler } = devServer();
  const before = await request(handler, "GET", "/api/integrations/slack");
  expect(decodeGatewayUiSlack(before.body)).toEqual({
    offered: true,
    paste: true,
    connected: false,
  });
  expect(
    await request(handler, "POST", "/api/integrations/slack/connect"),
  ).toMatchObject({ status: 404 });
  for (const token of ["xoxb-fake-t1620-bot-0001", 7, undefined])
    expect(
      await request(handler, "POST", "/api/integrations/slack/token", {
        token,
      }),
    ).toMatchObject({ status: 400, body: { error: "integration_invalid" } });
  const set = await request(handler, "POST", "/api/integrations/slack/token", {
    token: "xoxp-t1620-dev-0001",
  });
  expect(set.status).toBe(200);
  expect(decodeGatewayUiSlack(set.body)).toEqual({
    offered: true,
    paste: true,
    connected: true,
    teamName: "Dev workspace",
  });
  expect(JSON.stringify(set.body)).not.toContain("xoxp-");
});

test("Connect GitHub on the dev page ends on the GitHub dev callback, connected, and checks", async () => {
  vi.stubEnv("GATEWAY_DEV_NO_GITHUB", "");
  const { handler } = devServer();
  const before = await request(handler, "GET", "/api/integrations/github");
  expect(decodeGatewayUiGithub(before.body)).toEqual({
    offered: true,
    connected: false,
  });
  const check = (owner: string, repo: string) =>
    request(handler, "POST", "/api/integrations/github/check", {
      owner,
      repo,
    });
  expect(await check("castlabs", "pandeck-gateway-s1")).toMatchObject({
    status: 409,
    body: { error: "integration_sign_in_required" },
  });

  const start = await request(
    handler,
    "POST",
    "/api/integrations/github/connect",
  );
  const decoded = decodeGatewayUiGithubConnectStart(start.body);
  expect(decoded).toBeDefined();
  const went = await devGoTo(decoded!.authorizeUrl);
  expect(went).toHaveLength(1);
  expect(went[0]!.startsWith("/")).toBe(true);
  const target = new URL(went[0]!, "http://localhost:5180");
  expect(target.pathname).toBe("/auth/github/callback");
  expect(target.searchParams.get("state")).toBe("FAKE_DEV_STATE");
  expect(
    await request(handler, "GET", `${target.pathname}${target.search}`),
  ).toMatchObject({ status: 303, location: "/" });

  const status = await request(handler, "GET", "/api/integrations/github");
  expect(decodeGatewayUiGithub(status.body)).toEqual({
    offered: true,
    connected: true,
    login: "dev-user",
  });
  const ok = await check("castlabs", "pandeck-gateway-s1");
  expect(ok.status).toBe(200);
  expect(decodeGatewayUiGithubCheck(ok.body)).toMatchObject({
    repository: "castlabs/pandeck-gateway-s1",
  });
  expect(await check("castlabs", "pandeck-gateway-s1-noapp")).toMatchObject({
    status: 403,
    body: { error: "integration_denied" },
  });

  expect(
    await request(handler, "POST", "/api/integrations/github/clear"),
  ).toMatchObject({ status: 204 });
  const after = await request(handler, "GET", "/api/integrations/github");
  expect(decodeGatewayUiGithub(after.body)).toEqual({
    offered: true,
    connected: false,
  });
});

test("a dev callback's ?github= code replays a failure; GATEWAY_DEV_NO_GITHUB hides GitHub", async () => {
  const { handler } = devServer();
  expect(
    await request(
      handler,
      "GET",
      "/auth/github/callback?github=not_configured",
    ),
  ).toMatchObject({ status: 303, location: "/?github=not_configured" });
  // A replayed failure connects nothing.
  const status = await request(handler, "GET", "/api/integrations/github");
  expect(status.body).toMatchObject({ connected: false });
  vi.stubEnv("GATEWAY_DEV_NO_GITHUB", "1");
  expect(
    (await request(handler, "GET", "/api/integrations/github")).body,
  ).toEqual({ offered: false, connected: false });
  for (const path of ["connect", "clear", "check"])
    expect(
      await request(handler, "POST", `/api/integrations/github/${path}`),
    ).toMatchObject({ status: 404 });
});

test("Connect Google on the dev page ends on the Google dev callback with a partial grant", async () => {
  vi.stubEnv("GATEWAY_DEV_NO_GOOGLE", "");
  const { handler } = devServer();
  const before = await request(handler, "GET", "/api/integrations/google");
  expect(decodeGatewayUiGoogle(before.body)).toEqual({
    offered: true,
    connected: false,
  });
  const start = await request(
    handler,
    "POST",
    "/api/integrations/google/connect",
  );
  const decoded = decodeGatewayUiGoogleConnectStart(start.body);
  expect(decoded).toBeDefined();
  const went = await devGoTo(decoded!.authorizeUrl);
  expect(went).toHaveLength(1);
  const target = new URL(went[0]!, "http://localhost:5180");
  expect(target.pathname).toBe("/auth/google/callback");
  expect(target.searchParams.get("state")).toBe("FAKE_DEV_STATE");
  expect(
    await request(handler, "GET", `${target.pathname}${target.search}`),
  ).toMatchObject({ status: 303, location: "/" });
  const status = await request(handler, "GET", "/api/integrations/google");
  expect(decodeGatewayUiGoogle(status.body)).toEqual({
    offered: true,
    connected: true,
    email: "dev-user@example.test",
    granted: ["drive", "calendar"],
  });
  expect(
    await request(handler, "POST", "/api/integrations/google/clear"),
  ).toMatchObject({ status: 204 });
  const after = await request(handler, "GET", "/api/integrations/google");
  expect(decodeGatewayUiGoogle(after.body)).toEqual({
    offered: true,
    connected: false,
  });
});

test("a dev callback's ?google= code replays a failure; GATEWAY_DEV_NO_GOOGLE hides Google", async () => {
  const { handler } = devServer();
  expect(
    await request(
      handler,
      "GET",
      "/auth/google/callback?google=account_mismatch",
    ),
  ).toMatchObject({ status: 303, location: "/?google=account_mismatch" });
  const status = await request(handler, "GET", "/api/integrations/google");
  expect(status.body).toMatchObject({ connected: false });
  vi.stubEnv("GATEWAY_DEV_NO_GOOGLE", "1");
  expect(
    (await request(handler, "GET", "/api/integrations/google")).body,
  ).toEqual({ offered: false, connected: false });
  for (const path of ["connect", "clear"])
    expect(
      await request(handler, "POST", `/api/integrations/google/${path}`),
    ).toMatchObject({ status: 404 });
});
