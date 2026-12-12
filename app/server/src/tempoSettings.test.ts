import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

// Inject Tempo OAuth client creds (config.ts computes these at import from env/app.json,
// neither of which is set in the temp test CWD). Everything else stays real, incl. the
// temp-dir DATA_DIR and the default JIRA_HOST.
vi.mock("./config.ts", async (importActual) => ({
  ...(await importActual<typeof import("./config.ts")>()),
  TEMPO_OAUTH_CLIENT_ID: "test-client",
  TEMPO_OAUTH_CLIENT_SECRET: "test-secret",
}));

const { DATA_DIR, JIRA_HOST } = await import("./config.ts");
const {
  createTempoOAuthStartUrl,
  handleTempoOAuthCallback,
  getTempoSettings,
  getTempoToolConfig,
  testTempoSettings,
  updateTempoSettings,
} = await import("./tempoSettings.ts");

import { updateJiraSettings } from "./jiraSettings.ts";
import {
  installRemoteIntegrationPort,
  rememberAtlassianStatus,
} from "./remoteIntegrations.ts";
import { installRemoteJiraPort } from "./remoteJira.ts";
import {
  installRemoteTempoPort,
  type TempoGatewayAnswer,
  type TempoGatewayRequest,
} from "./remoteTempo.ts";

const TEMPO_FILE = join(DATA_DIR, "settings", "tempo.json");
const originalFetch = globalThis.fetch;

function writeTempoFile(obj: Record<string, unknown>): void {
  mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
  writeFileSync(TEMPO_FILE, JSON.stringify(obj), "utf8");
}

beforeEach(() => {
  writeTempoFile({ enabled: false });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

test("no migration: a legacy combined tempo.json resets to clean defaults", () => {
  writeTempoFile({
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/999",
    authorAccountId: "legacy-acc",
    // legacy combined-shape markers that must trigger a full reset:
    tempoToken: "legacy-tempo",
    atlassianEmail: "legacy@example.com",
    atlassianToken: "legacy-jira",
    jiraHost: "legacy.atlassian.net",
  });
  const settings = getTempoSettings();
  assert.equal(settings.enabled, false);
  assert.equal(settings.apiBaseUrl, "https://api.tempo.io/4");
  assert.equal(settings.authorAccountId, "");
  assert.equal(settings.refreshTokenConfigured, false);
});

test("createTempoOAuthStartUrl builds the instance-hosted authorize URL with tenant_user + state", () => {
  const url = new URL(createTempoOAuthStartUrl("https://pa.example.net"));
  assert.equal(url.host, JIRA_HOST);
  assert.equal(
    url.pathname,
    "/plugins/servlet/ac/io.tempo.jira/oauth-authorize/",
  );
  assert.equal(url.searchParams.get("client_id"), "test-client");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "tenant_user");
  assert.ok((url.searchParams.get("state") ?? "").length > 10);
  assert.equal(
    url.searchParams.get("redirect_uri"),
    "https://pa.example.net/api/tempo/oauth/callback",
  );
});

test("handleTempoOAuthCallback rejects a mismatched state and accepts a matching one", async () => {
  const state = new URL(
    createTempoOAuthStartUrl("https://pa.example.net"),
  ).searchParams.get("state")!;

  const bad = await handleTempoOAuthCallback(
    new URLSearchParams({ code: "c", state: "wrong" }),
  );
  assert.equal(bad.ok, false);
  assert.match(bad.message, /state did not match/i);

  globalThis.fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          access_token: "at-1",
          refresh_token: "rt-1",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
  ) as unknown as typeof fetch;
  const ok = await handleTempoOAuthCallback(
    new URLSearchParams({ code: "c", state }),
    "https://pa.example.net",
  );
  assert.equal(ok.ok, true);
  assert.equal(getTempoSettings().refreshTokenConfigured, true);
});

test("getTempoToolConfig preserves the gateway Jira seam", async () => {
  writeTempoFile({
    enabled: true,
    accessToken: "at",
    refreshToken: "rt",
    accessTokenExpiresAt: Date.now() + 100000,
  });
  await updateJiraSettings({ enabled: true });
  const uninstall = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  const uninstallJira = installRemoteJiraPort({
    available: () => true,
    call: async () => ({ ok: true, body: "{}" }),
  });
  try {
    rememberAtlassianStatus({
      connected: false,
      site: JIRA_HOST,
      kind: "token",
    });
    assert.deepEqual((await getTempoToolConfig()).jira, {
      jiraHost: JIRA_HOST,
      gateway: true,
    });
    await updateJiraSettings({ enabled: false });
    assert.equal((await getTempoToolConfig()).jira, null);
  } finally {
    uninstallJira();
    uninstall();
  }
});

test("getTempoToolConfig refreshes an expired access token via the refresh token", async () => {
  writeTempoFile({
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "stale",
    refreshToken: "rt-1",
    accessTokenExpiresAt: Date.now() - 1000, // expired
  });
  const tokenCall = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          access_token: "fresh",
          refresh_token: "rt-2",
          expires_in: 3600,
        }),
        { status: 200 },
      ),
  );
  globalThis.fetch = tokenCall as unknown as typeof fetch;

  const config = await getTempoToolConfig();
  assert.ok("accessToken" in config);
  assert.equal(config.accessToken, "fresh");
  assert.ok(tokenCall.mock.calls.length >= 1);
  // rotated refresh token persisted
  assert.equal(getTempoSettings().refreshTokenConfigured, true);
});

test("a malformed refresh response fails loudly instead of returning the stale token", async () => {
  writeTempoFile({
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "stale",
    refreshToken: "rt-1",
    accessTokenExpiresAt: Date.now() - 1000,
  });
  // 2xx but missing access_token/expires_in.
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/oauth/token"))
      return new Response(JSON.stringify({ token_type: "bearer" }), {
        status: 200,
      });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;

  const status = await testTempoSettings();
  assert.equal(status.ok, false);
  assert.match(status.message, /refresh failed/i);
  // getTempoToolConfig should also throw rather than hand out the stale token.
  await assert.rejects(
    () => getTempoToolConfig(),
    /access_token or expires_in/,
  );
});

test("disconnect via clearTokens drops authorization", () => {
  writeTempoFile({
    enabled: true,
    accessToken: "at",
    refreshToken: "rt",
    accessTokenExpiresAt: Date.now() + 100000,
  });
  const cleared = updateTempoSettings({ clearTokens: true });
  assert.equal(cleared.refreshTokenConfigured, false);
});

test("moving the API to another host disconnects Tempo", () => {
  const connected = {
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "at",
    refreshToken: "rt",
    accessTokenExpiresAt: Date.now() + 100000,
  };
  writeTempoFile(connected);
  assert.equal(
    updateTempoSettings({ apiBaseUrl: "https://api.tempo.io/5" })
      .refreshTokenConfigured,
    true,
  );
  const moved = updateTempoSettings({ apiBaseUrl: "https://evil.test/4" });
  assert.equal(moved.refreshTokenConfigured, false);
  assert.equal(moved.apiBaseUrl, "https://evil.test/4");
});

test("a callback that finishes after the API moved does not reconnect or revert the save", async () => {
  writeTempoFile({ enabled: true, apiBaseUrl: "https://api.tempo.io/4" });
  const state = new URL(
    createTempoOAuthStartUrl("https://pa.example.net"),
  ).searchParams.get("state")!;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let requested!: () => void;
  const tokenRequested = new Promise<void>((resolve) => (requested = resolve));
  globalThis.fetch = vi.fn(async () => {
    requested();
    await released;
    return new Response(
      JSON.stringify({
        access_token: "at-late",
        refresh_token: "rt-late",
        expires_in: 3600,
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const callback = handleTempoOAuthCallback(
    new URLSearchParams({ code: "c", state }),
    "https://pa.example.net",
  );
  await tokenRequested;
  updateTempoSettings({
    apiBaseUrl: "https://new.example.net/4",
    enabled: false,
  });
  release();
  const result = await callback;

  assert.equal(result.ok, false);
  assert.match(result.message, /changed while connecting/);
  const settings = getTempoSettings();
  assert.equal(settings.refreshTokenConfigured, false);
  assert.equal(settings.apiBaseUrl, "https://new.example.net/4");
  assert.equal(settings.enabled, false);
});

test("a refresh that finishes after a disconnect does not reconnect", async () => {
  writeTempoFile({
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "stale",
    refreshToken: "rt-1",
    accessTokenExpiresAt: Date.now() - 1000,
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = vi.fn(async () => {
    await gate;
    return new Response(
      JSON.stringify({
        access_token: "fresh",
        refresh_token: "rt-2",
        expires_in: 3600,
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const pending = getTempoToolConfig();
  await new Promise((resolve) => setTimeout(resolve, 10));
  updateTempoSettings({ clearTokens: true });
  release();
  await pending;
  assert.equal(getTempoSettings().refreshTokenConfigured, false);
});

describe("client mode (Task-1608 AC4/AC6)", () => {
  const STORED = {
    enabled: true,
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "at-local",
    refreshToken: "rt-local",
    // Expired: server mode would refresh it at once.
    accessTokenExpiresAt: Date.now() - 1000,
  };
  let requests: TempoGatewayRequest[] = [];
  let uninstall = () => {};
  let fetched: string[] = [];
  /** Installs a `tempo.api` port answering `answer`, and a fetch that records. */
  function clientMode(
    answer: TempoGatewayAnswer = {
      ok: true,
      status: 200,
      body: JSON.stringify({ results: [], metadata: {} }),
      retryAfter: null,
    },
    state: "ready" | "tempo_unsupported" = "ready",
  ): void {
    requests = [];
    fetched = [];
    uninstall = installRemoteTempoPort({
      state: () => state,
      async call(request) {
        requests.push(request);
        return answer;
      },
    });
    globalThis.fetch = vi.fn(async (input: unknown) => {
      fetched.push(String(input));
      throw new Error("client mode must not fetch");
    }) as unknown as typeof fetch;
  }
  const stored = () =>
    JSON.parse(readFileSync(TEMPO_FILE, "utf8")) as Record<string, unknown>;
  afterEach(() => {
    uninstall();
    uninstall = () => {};
  });

  test("a tool call is exactly one tempo.api request: no local token read, no OAuth refresh, no fetch", async () => {
    writeTempoFile(STORED);
    clientMode();
    const config = await getTempoToolConfig();
    assert.deepEqual(config, {
      gateway: true,
      authorAccountId: "",
      jira: null,
    });
    const { tempoListWorklogsTool } =
      await import("./tools/tempo/tempoTools.ts");
    await tempoListWorklogsTool.execute(
      {
        from: "2026-11-02",
        includeAllAuthors: true,
        jiraEnrichment: false,
      } as never,
      {} as never,
    );
    assert.deepEqual(requests, [
      {
        route: "worklogs.list",
        query: {
          offset: "0",
          limit: "100",
          from: "2026-11-02",
          to: "2026-11-02",
        },
      },
    ]);
    assert.deepEqual(fetched, []);
    // The local grant is left exactly as it was: never refreshed or rewritten.
    assert.equal(stored().accessToken, STORED.accessToken);
    assert.equal(stored().refreshToken, STORED.refreshToken);
    assert.equal(stored().accessTokenExpiresAt, STORED.accessTokenExpiresAt);
  });

  test("disabled stays disabled, and a stored non-default API base is refused with a fixed text before any request", async () => {
    writeTempoFile({ ...STORED, enabled: false });
    clientMode();
    await assert.rejects(getTempoToolConfig(), /Tempo tools are disabled/);
    writeTempoFile({ ...STORED, apiBaseUrl: "https://tempo.elsewhere.test/4" });
    await assert.rejects(
      getTempoToolConfig(),
      /^Error: In client mode Tempo is reached only at https:\/\/api\.tempo\.io\/4 through the gateway; set the Tempo API base URL back to it\.$/,
    );
    const status = await testTempoSettings();
    assert.equal(status.ok, false);
    assert.equal(
      status.message,
      "In client mode Tempo is reached only at https://api.tempo.io/4 through the gateway; set the Tempo API base URL back to it.",
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(fetched, []);
  });

  test("OAuth start and callback refuse with a fixed text, build no authorize URL and write nothing", async () => {
    writeTempoFile(STORED);
    clientMode();
    const before = readFileSync(TEMPO_FILE, "utf8");
    const text =
      "In client mode Tempo uses the API token on the gateway's page; this server does not connect Tempo by OAuth.";
    assert.throws(
      () => createTempoOAuthStartUrl("https://pa.example.net"),
      (err: Error) => err.message === text,
    );
    assert.deepEqual(
      await handleTempoOAuthCallback(
        new URLSearchParams({ code: "c", state: "s" }),
      ),
      { ok: false, message: text },
    );
    assert.equal(readFileSync(TEMPO_FILE, "utf8"), before);
    assert.deepEqual(fetched, []);
  });

  test("a patch may not move the API base; enable and clearTokens stay local and send nothing", () => {
    writeTempoFile(STORED);
    clientMode();
    const before = readFileSync(TEMPO_FILE, "utf8");
    assert.throws(
      () =>
        updateTempoSettings({ apiBaseUrl: "https://tempo.elsewhere.test/4" }),
      (err: Error) =>
        err.message ===
        "In client mode Tempo is reached only at https://api.tempo.io/4 through the gateway; its API base URL cannot be changed.",
    );
    assert.equal(readFileSync(TEMPO_FILE, "utf8"), before);
    assert.equal(
      updateTempoSettings({ apiBaseUrl: "https://api.tempo.io/4" }).apiBaseUrl,
      "https://api.tempo.io/4",
    );
    assert.equal(updateTempoSettings({ enabled: false }).enabled, false);
    const cleared = updateTempoSettings({ clearTokens: true });
    assert.equal(cleared.refreshTokenConfigured, false);
    assert.equal(stored().accessToken, "");
    assert.deepEqual(requests, []);
    assert.deepEqual(fetched, []);
  });

  test("the public settings say where the credential is", () => {
    writeTempoFile(STORED);
    assert.equal(getTempoSettings().credentialStore, "local");
    clientMode();
    assert.equal(getTempoSettings().credentialStore, "gateway");
  });

  test("Test is one worklogs.list call through the gateway with fixed texts; an old edge is sent nothing", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const cases: Array<[TempoGatewayAnswer, boolean, string]> = [
      [
        { ok: true, status: 200, body: "{}", retryAfter: null },
        true,
        "The gateway's Tempo API token works.",
      ],
      [
        { ok: true, status: 401, body: "unauthorized", retryAfter: null },
        false,
        "Tempo rejected the gateway's API token; enter a new one on the gateway's page.",
      ],
      [
        {
          ok: true,
          status: 403,
          body: '{"message":"scope"}',
          retryAfter: null,
        },
        false,
        'Tempo API returned HTTP 403: {"message":"scope"}',
      ],
      [
        { ok: false, code: "key_not_connected" },
        false,
        "Tempo is not connected at the gateway; add your Tempo API token on the gateway's page.",
      ],
      [
        { ok: false, code: "tempo_busy" },
        false,
        "Too many Tempo requests through the gateway at once; try again.",
      ],
    ];
    for (const [answer, ok, message] of cases) {
      writeTempoFile(STORED);
      clientMode(answer);
      const status = await testTempoSettings();
      assert.equal(status.ok, ok, message);
      assert.equal(status.message, message);
      assert.deepEqual(requests, [
        {
          route: "worklogs.list",
          query: { from: today, to: today, limit: "1" },
        },
      ]);
      assert.deepEqual(fetched, []);
      uninstall();
    }
    clientMode(undefined, "tempo_unsupported");
    const old = await testTempoSettings();
    assert.equal(old.ok, false);
    assert.equal(
      old.message,
      "The gateway does not forward Tempo requests; update the gateway.",
    );
    assert.deepEqual(requests, []);
  });
});
