import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";

// config.ts captures integration secrets during module initialization. Supply a
// harmless test-only Slack app identity before slackSettings.ts reads it.
vi.mock("./config.ts", async (importActual) => {
  const actual = await importActual<typeof import("./config.ts")>();
  return {
    ...actual,
    SLACK_STATIC_CONFIG: {
      ...actual.SLACK_STATIC_CONFIG,
      workspaceHost: "example.slack.test",
      teamId: "T-test",
      clientId: "slack-client-id-sentinel",
      clientSecret: "slack-client-secret-sentinel",
      appToken: "",
      userScopes: ["search:read"],
      botScopes: ["chat:write"],
    },
  };
});

const { DATA_DIR } = await import("./config.ts");
const { installRemoteGatewayStatusPort, installRemoteIntegrationPort } =
  await import("./remoteIntegrations.ts");
type GatewayStatusPort = Parameters<typeof installRemoteGatewayStatusPort>[0];
const {
  createSlackOAuthStartUrl,
  getSlackPublicApiConfig,
  getSlackSettings,
  getSlackToolConfig,
  handleSlackOAuthCallback,
  testSlackSettings,
  updateSlackSettings,
} = await import("./slackSettings.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
  delete process.env.SLACK_TOKEN;
  delete process.env.SLACK_USER_TOKEN;
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

test("public Slack API projection ignores the ambiguous legacy token environment variable", () => {
  updateSlackSettings({ enabled: true, clearUserToken: true });
  process.env.SLACK_TOKEN = "xoxb-ambiguous";
  assert.throws(
    () => getSlackPublicApiConfig(),
    /Missing Slack personal user token/,
  );
  assert.throws(() => getSlackToolConfig("user"), /Missing Slack user token/);

  process.env.SLACK_USER_TOKEN = "xoxp-personal";
  assert.equal(getSlackPublicApiConfig().token, "xoxp-personal");
});

test("browser settings expose only end-user connection flags", () => {
  updateSlackSettings({
    enabled: true,
    userToken: "xoxp-personal",
    botToken: "xoxb-bot",
  });
  assert.deepEqual(Object.keys(getSlackSettings()).sort(), [
    "botTokenConfigured",
    "connected",
    "credentialStore",
    "enabled",
    "oauthClientConfigured",
    "socketMode",
    "userTokenConfigured",
  ]);
});

test("without a credential gateway Slack's credentials are local", () => {
  assert.equal(getSlackSettings().credentialStore, "local");
});

/**
 * Client mode for `run`: a remote integration port no test calls and, when
 * given, the gateway's status port.
 */
async function inClientMode(
  run: () => Promise<void>,
  statusPort?: GatewayStatusPort,
): Promise<void> {
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteIntegrationPort({
    set: unused,
    clear: unused,
    status: unused,
  });
  const uninstallStatus = statusPort
    ? installRemoteGatewayStatusPort(statusPort)
    : () => {};
  try {
    await run();
  } finally {
    uninstallStatus();
    uninstall();
  }
}

function slackStatusPort(
  slack: () => ReturnType<GatewayStatusPort["slack"]>,
): GatewayStatusPort {
  const unused = () => Promise.reject(new Error("unused"));
  return {
    githubPat: unused,
    google: unused,
    slack,
    forgejo: unused,
    apiKey: unused,
  };
}

test("client mode: the connection test calls no Slack, even with old local tokens", async () => {
  updateSlackSettings({
    enabled: true,
    userToken: "xoxp-stale",
    botToken: "xoxb-stale",
  });
  const fetchSpy = vi.fn(async () => new Response("{}"));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  let gateway: Awaited<ReturnType<GatewayStatusPort["slack"]>> = {
    state: "connected",
    teamName: "Acme",
  };
  let reads = 0;
  await inClientMode(
    async () => {
      assert.equal(getSlackSettings().credentialStore, "gateway");
      const { checkedAt, ...on } = await testSlackSettings();
      assert.equal(typeof checkedAt, "number");
      assert.deepEqual(on, {
        ok: true,
        message: "Slack is connected on your gateway.",
        gateway: { state: "connected", teamName: "Acme" },
      });
      for (const other of [
        { state: "absent" },
        { state: "problem", problem: "rejected" },
        { state: "outdated" },
        { state: "unavailable", reason: "vault_locked" },
      ] as const) {
        gateway = other;
        const { checkedAt: _at, ...answer } = await testSlackSettings();
        assert.deepEqual(answer, {
          ok: false,
          message: "Slack is not connected on your gateway.",
          gateway: other,
        });
      }

      // Off here, the gateway is still read (Task-1464).
      gateway = { state: "connected" };
      updateSlackSettings({ enabled: false });
      const { checkedAt: _offAt, ...off } = await testSlackSettings();
      assert.deepEqual(off, {
        ok: false,
        message: "Slack is disabled.",
        gateway: { state: "connected" },
      });
    },
    slackStatusPort(() => {
      reads += 1;
      return Promise.resolve(gateway);
    }),
  );
  assert.equal(reads, 6);
  assert.equal(fetchSpy.mock.calls.length, 0);
});

test("client mode without the link's status port: the gateway is unavailable", async () => {
  updateSlackSettings({ enabled: true });
  await inClientMode(async () => {
    const { checkedAt: _at, ...answer } = await testSlackSettings();
    assert.deepEqual(answer, {
      ok: false,
      message: "Slack is not connected on your gateway.",
      gateway: { state: "unavailable", reason: "gateway_unavailable" },
    });
  });
});

test("outside client mode the connection test still checks the stored tokens", async () => {
  updateSlackSettings({
    enabled: true,
    userToken: "xoxp-stale",
    botToken: "xoxb-stale",
  });
  const fetchSpy = vi.fn(
    async (_url: string | URL | Request) =>
      new Response(JSON.stringify({ ok: false })),
  );
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  await testSlackSettings();
  assert.ok(
    fetchSpy.mock.calls.some(
      ([url]) => String(url) === "https://slack.com/api/auth.test",
    ),
  );
});

test("Slack API projections select the personal or bot OAuth token", () => {
  updateSlackSettings({
    enabled: true,
    userToken: "xoxp-personal",
    botToken: "xoxb-bot",
  });

  assert.equal(getSlackPublicApiConfig().token, "xoxp-personal");
  assert.equal(getSlackToolConfig("user").token, "xoxp-personal");
  assert.equal(getSlackToolConfig("bot").token, "xoxb-bot");
});

test("OAuth state is single-use and rejects replayed callbacks", async () => {
  const authorize = new URL(
    createSlackOAuthStartUrl("https://pa.example.test"),
  );
  const state = authorize.searchParams.get("state")!;
  let exchanges = 0;
  globalThis.fetch = vi.fn(async () => {
    exchanges += 1;
    return new Response(
      JSON.stringify({
        ok: true,
        access_token: "xoxb-new",
        scope: "chat:write",
        bot_user_id: "B1",
        team: { id: authorize.searchParams.get("team") },
        authed_user: {
          id: "U1",
          scope: "search:read",
          access_token: "xoxp-new",
        },
      }),
    );
  }) as typeof fetch;

  const first = await handleSlackOAuthCallback(
    new URLSearchParams({ code: "code", state }),
    "https://pa.example.test",
  );
  const replay = await handleSlackOAuthCallback(
    new URLSearchParams({ code: "code", state }),
    "https://pa.example.test",
  );
  assert.equal(first.ok, true);
  assert.equal(replay.ok, false);
  assert.equal(exchanges, 1);
});

test("OAuth rejects expired state before token exchange", async () => {
  const authorize = new URL(
    createSlackOAuthStartUrl("https://pa.example.test"),
  );
  const state = authorize.searchParams.get("state")!;
  const path = join(DATA_DIR, "settings", "slack.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  saved.oauthStateCreatedAt = Date.now() - 11 * 60 * 1000;
  writeFileSync(path, JSON.stringify(saved));
  globalThis.fetch = vi.fn(async () => {
    throw new Error("must not exchange expired state");
  }) as typeof fetch;

  const result = await handleSlackOAuthCallback(
    new URLSearchParams({ code: "code", state }),
    "https://pa.example.test",
  );
  assert.equal(result.ok, false);
  assert.equal(vi.mocked(globalThis.fetch).mock.calls.length, 0);
});

test("OAuth rejects a token exchange for the wrong workspace", async () => {
  const authorize = new URL(
    createSlackOAuthStartUrl("https://pa.example.test"),
  );
  globalThis.fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          ok: true,
          access_token: "xoxb-new",
          team: { id: "T-wrong" },
          authed_user: { id: "U1", access_token: "xoxp-new" },
        }),
      ),
  ) as typeof fetch;
  const result = await handleSlackOAuthCallback(
    new URLSearchParams({
      code: "code",
      state: authorize.searchParams.get("state")!,
    }),
    "https://pa.example.test",
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /different workspace/);
});

test("Slack health checks authenticate both OAuth tokens and verify personal search", async () => {
  updateSlackSettings({
    enabled: true,
    userToken: "xoxp-personal",
    botToken: "xoxb-bot",
  });
  const requests: Array<{ url: string; authorization: string | null }> = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      if (url.endsWith("/auth.test"))
        return new Response(
          JSON.stringify({ ok: true, user: "tester", team: "workspace" }),
        );
      if (url.endsWith("/search.messages"))
        return new Response(
          JSON.stringify({ ok: true, messages: { total: 0 } }),
        );
      throw new Error(`Unexpected request: ${url}`);
    },
  ) as typeof fetch;

  await testSlackSettings();

  assert.deepEqual(requests, [
    {
      url: "https://slack.com/api/auth.test",
      authorization: "Bearer xoxp-personal",
    },
    {
      url: "https://slack.com/api/auth.test",
      authorization: "Bearer xoxb-bot",
    },
    {
      url: "https://slack.com/api/search.messages",
      authorization: "Bearer xoxp-personal",
    },
  ]);
});

test("connected needs both OAuth tokens, and disconnect clears both", () => {
  updateSlackSettings({ userToken: "xoxp-fixture", clearBotToken: true });
  assert.equal(getSlackSettings().connected, false);
  updateSlackSettings({ botToken: "xoxb-fixture" });
  assert.equal(getSlackSettings().connected, true);
  const settings = updateSlackSettings({ disconnect: true });
  assert.equal(settings.connected, false);
  assert.equal(settings.userTokenConfigured, false);
  assert.equal(settings.botTokenConfigured, false);
});
