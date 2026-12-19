/**
 * V3 routing table (Task-1448, AC5): in client mode a repository the
 * gateway's GitHub App installation covers takes the gateway, never the PAT;
 * with an edge before gateway client 1.7 an uncovered one takes the PAT or
 * nothing; with GitHub not connected at the gateway, and in server mode,
 * everything is today's path. Settings names the coverage only in client
 * mode.
 *
 * V5 (Task-1566 plan-v03 §5): with a 1.7 edge, every uncovered repository
 * and every unscoped search takes the gateway's personal access token
 * config, whether or not this server holds a token; a covered one keeps the
 * user config.
 *
 * V1 (Task-1450 plan-v03 §1): the GitHub write tools' resolver
 * `githubWriteConfigFor` takes exactly that route, so in client mode with an
 * edge of 1.7 or newer the local token is never selected nor sent; it adds
 * only the Settings texts for a disabled integration and a missing route.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  currentGithubViewerLogin,
  getGithubSettings,
  githubConfigForRepo,
  githubConfigForUnscopedSearch,
  githubWriteConfigFor,
  testGithubSettings,
  updateGithubSettings,
} from "./githubSettings.ts";
import { installRemoteGatewayStatusPort } from "./remoteIntegrations.ts";
import {
  githubPrincipal,
  githubRequest,
  rememberGithubLogin,
  type GithubApiConfig,
  type GithubGatewayRequest,
} from "./githubClient.ts";
import {
  githubGatewayPatConfig,
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubResult,
} from "./remoteGithub.ts";

const PAT = "fake-pat-0001";
let handle: RemoteGithubHandle | undefined;
let notConnected = false;
/** The client link is down: every call after the coverage read fails. */
let linkLost = false;
/** Every request the fake edge saw. */
let sent: GithubGatewayRequest[] = [];

beforeEach(() => {
  notConnected = false;
  linkLost = false;
  sent = [];
  updateGithubSettings({ enabled: true, token: PAT });
});

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
});

function ok(body: unknown, login = "octo-user"): RemoteGithubResult {
  return {
    ok: true,
    answer: {
      status: 200,
      headers: {},
      body: JSON.stringify(body),
      login,
    },
  };
}

function github(request: GithubGatewayRequest): RemoteGithubResult {
  if (notConnected) return { ok: false, code: "github_not_connected" };
  // Before any success, so no route's send gets through a lost link.
  if (linkLost) return { ok: false, code: "gateway_unavailable" };
  if (request.path === "/user/installations")
    return ok({
      installations: [
        { id: 1, account: { login: "acme" }, repository_selection: "all" },
        { id: 2, account: { login: "beta" }, repository_selection: "selected" },
      ],
    });
  if (request.path === "/user/installations/2/repositories")
    return ok({ repositories: [{ full_name: "beta/one" }] });
  if (request.path === "/repos/gamma/web")
    // The PAT's owner may be another login than the connection's.
    return ok({}, request.credential === "pat" ? "octo-pat" : "octo-user");
  if (/^\/repos\/[^/]+\/[^/]+$/.test(request.path)) return ok({});
  return { ok: false, code: "github_not_allowed" };
}

/** Client mode with an edge of `edge` (1.7 speaks `credential: "pat"`). */
async function clientMode(edge: "1.6" | "1.7" = "1.6"): Promise<void> {
  let reads = 0;
  handle = installRemoteGithub(
    {
      async call(request) {
        sent.push(request);
        if (request.path === "/user/installations") reads += 1;
        return github(request);
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  const before = reads;
  handle.connected(edge === "1.7");
  await vi.waitFor(() => expect(reads).toBeGreaterThan(before));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const via = (config: GithubApiConfig | null) =>
  config === null
    ? "none"
    : "gateway" in config
      ? config.credential === "pat"
        ? "gateway-pat"
        : "gateway"
      : config.token;

test("client mode, 1.6 edge: an all installation covers every repository of its owner; a selected one only its listed repositories", async () => {
  await clientMode();
  expect(via(githubConfigForRepo("acme", "web"))).toBe("gateway");
  expect(via(githubConfigForRepo("ACME", "Other"))).toBe("gateway");
  expect(via(githubConfigForRepo("beta", "one"))).toBe("gateway");
  expect(via(githubConfigForRepo("beta", "two"))).toBe(PAT);
  expect(via(githubConfigForRepo("gamma", "web"))).toBe(PAT);
  expect(getGithubSettings().gatewayCoverage).toEqual([
    { owner: "acme", repositories: "all" },
    { owner: "beta", repositories: 1 },
  ]);
});

test("client mode, 1.6 edge, without a PAT: an uncovered repository has no config, a covered one keeps the gateway", async () => {
  updateGithubSettings({ clearToken: true });
  await clientMode();
  expect(via(githubConfigForRepo("beta", "two"))).toBe("none");
  expect(via(githubConfigForRepo("beta", "one"))).toBe("gateway");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway");
});

test("1.6 edge: GitHub not connected at the gateway clears the coverage: today's path", async () => {
  await clientMode();
  notConnected = true;
  handle!.connected(false);
  await vi.waitFor(() =>
    expect(getGithubSettings().gatewayCoverage).toEqual([]),
  );
  expect(via(githubConfigForRepo("acme", "web"))).toBe(PAT);
  updateGithubSettings({ clearToken: true });
  expect(via(githubConfigForRepo("acme", "web"))).toBe("none");
  expect(via(githubConfigForUnscopedSearch())).toBe("none");
});

test("server mode is unchanged: the PAT for every repository, no coverage in Settings", () => {
  expect(via(githubConfigForRepo("acme", "web"))).toBe(PAT);
  expect(via(githubConfigForUnscopedSearch())).toBe(PAT);
  expect(getGithubSettings().gatewayCoverage).toBeNull();
  updateGithubSettings({ enabled: false });
  expect(via(githubConfigForRepo("acme", "web"))).toBe("none");
});

test("1.6 edge: an unscoped search takes the PAT before the gateway", async () => {
  await clientMode();
  expect(via(githubConfigForUnscopedSearch())).toBe(PAT);
  expect(githubGatewayPatConfig()).toBeNull();
});

// --- V5: an edge of gateway client 1.7 (Task-1566) ---------------------------

test("V5, 1.7 edge: covered → the user config; uncovered (private or public) and unscoped → the PAT config, even with a local PAT", async () => {
  await clientMode("1.7");
  expect(via(githubConfigForRepo("acme", "web"))).toBe("gateway");
  expect(via(githubConfigForRepo("beta", "one"))).toBe("gateway");
  // The local Settings PAT serves none of it in client mode.
  expect(via(githubConfigForRepo("beta", "two"))).toBe("gateway-pat");
  expect(via(githubConfigForRepo("gamma", "web"))).toBe("gateway-pat");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway-pat");
  updateGithubSettings({ clearToken: true });
  expect(via(githubConfigForRepo("gamma", "web"))).toBe("gateway-pat");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway-pat");
});

test("V5, 1.7 edge: GitHub not connected at the gateway clears the coverage; every repository then takes the PAT config", async () => {
  await clientMode("1.7");
  notConnected = true;
  handle!.connected(true);
  await vi.waitFor(() =>
    expect(getGithubSettings().gatewayCoverage).toEqual([]),
  );
  expect(via(githubConfigForRepo("acme", "web"))).toBe("gateway-pat");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway-pat");
});

test("V5: before the first connect the edge's version is unknown, and client mode still never takes the local PAT", () => {
  handle = installRemoteGithub(
    { call: () => Promise.resolve({ ok: false, code: "gateway_unavailable" }) },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  expect(via(githubConfigForRepo("gamma", "web"))).toBe("gateway-pat");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway-pat");
});

test("V5, 1.7 → 1.6: a reconnect to an older edge drops the PAT config, and PR5's routing is back exactly", async () => {
  await clientMode("1.7");
  expect(via(githubConfigForRepo("gamma", "web"))).toBe("gateway-pat");
  handle!.connected(false);
  expect(via(githubConfigForRepo("gamma", "web"))).toBe(PAT);
  expect(via(githubConfigForRepo("acme", "web"))).toBe("gateway");
  expect(via(githubConfigForUnscopedSearch())).toBe(PAT);
});

test('V5: the PAT config sends `credential: "pat"`, the user config never; their principals and logins stay apart', async () => {
  await clientMode("1.7");
  const user = githubConfigForRepo("acme", "web")!;
  const pat = githubConfigForRepo("gamma", "web")!;
  sent = [];
  await githubRequest(pat, "GET", "/repos/gamma/web");
  expect(sent.map((r) => r.credential)).toEqual(["pat"]);
  expect(githubPrincipal(pat)).toBe("gateway-pat:octo-pat");
  expect(githubPrincipal(user)).toBe("gateway:octo-user");
  sent = [];
  await githubRequest(user, "GET", "/repos/gamma/web");
  expect(sent.map((r) => r.credential)).toEqual([undefined]);
  // The user config's answer leaves the PAT config's login alone.
  expect(githubPrincipal(pat)).toBe("gateway-pat:octo-pat");
  expect(githubPrincipal(user)).toBe("gateway:octo-user");
});

test("V5: server mode has no PAT config", () => {
  expect(githubGatewayPatConfig()).toBeNull();
  expect(via(githubConfigForRepo("gamma", "web"))).toBe(PAT);
});

// --- V1: the write tools' resolver (Task-1450) --------------------------------

const SENTINEL = "local-settings-sentinel-v1";
const DISABLED = "GitHub tools are disabled. Enable them in Settings → GitHub.";
const MISSING =
  "Missing GitHub token. Add a personal access token in Settings → GitHub.";

/** Each route for a covered and an uncovered repository. */
const writeRoutes = () => [
  via(githubWriteConfigFor("acme", "web", "github_mutate_issue")),
  via(githubWriteConfigFor("gamma", "web", "github_mutate_issue")),
];

/**
 * Sends one request through each route's config and returns what reached the
 * fake edge; global `fetch` throws, so a direct request fails the test.
 */
async function sendThroughBoth(): Promise<GithubGatewayRequest[]> {
  sent = [];
  for (const [owner, repo] of [
    ["acme", "web"],
    ["gamma", "web"],
  ] as const)
    await githubRequest(
      githubWriteConfigFor(owner, repo, "github_mutate_issue"),
      "GET",
      `/repos/${owner}/${repo}`,
    );
  return sent;
}

function stubFetch() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("direct fetch in client mode"));
}

test("V1 server mode: the Settings token for every repository", () => {
  updateGithubSettings({ token: SENTINEL });
  expect(writeRoutes()).toEqual([SENTINEL, SENTINEL]);
});

test("V1 server mode: disabled and missing-token texts, unchanged", () => {
  updateGithubSettings({ clearToken: true });
  expect(() =>
    githubWriteConfigFor("acme", "web", "github_mutate_issue"),
  ).toThrow(MISSING);
  updateGithubSettings({ enabled: false, token: SENTINEL });
  expect(() =>
    githubWriteConfigFor("acme", "web", "github_mutate_issue"),
  ).toThrow(DISABLED);
});

test("V1 before the first connect: the gateway PAT route for covered and uncovered, never the local token, zero direct fetches", async () => {
  updateGithubSettings({ token: SENTINEL });
  const fetch = stubFetch();
  try {
    handle = installRemoteGithub(
      {
        async call(request) {
          sent.push(request);
          return { ok: false, code: "gateway_unavailable" };
        },
      },
      { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
    );
    expect(writeRoutes()).toEqual(["gateway-pat", "gateway-pat"]);
    await expect(
      githubRequest(
        githubWriteConfigFor("acme", "web", "github_mutate_issue"),
        "GET",
        "/repos/acme/web",
      ),
    ).rejects.toThrow("The credential gateway is unreachable");
    expect(sent.map((r) => r.credential)).toEqual(["pat"]);
    expect(JSON.stringify(sent)).not.toContain(SENTINEL);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("V1 1.7 edge, connected: covered → the App user route, uncovered → the gateway PAT route; nothing direct, the token never sent", async () => {
  updateGithubSettings({ token: SENTINEL });
  await clientMode("1.7");
  const fetch = stubFetch();
  try {
    expect(writeRoutes()).toEqual(["gateway", "gateway-pat"]);
    const seen = await sendThroughBoth();
    expect(seen.map((r) => [r.path, r.credential])).toEqual([
      ["/repos/acme/web", undefined],
      ["/repos/gamma/web", "pat"],
    ]);
    expect(JSON.stringify(seen)).not.toContain(SENTINEL);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("V1 1.7 edge, link lost: the last routes stay, a send on either fails gateway_unavailable, no outage fallback to the local token", async () => {
  updateGithubSettings({ token: SENTINEL });
  await clientMode("1.7");
  linkLost = true;
  const fetch = stubFetch();
  try {
    expect(writeRoutes()).toEqual(["gateway", "gateway-pat"]);
    sent.length = 0;
    for (const [owner, repo] of [
      ["acme", "web"],
      ["gamma", "web"],
    ] as const)
      await expect(
        githubRequest(
          githubWriteConfigFor(owner, repo, "github_mutate_issue"),
          "GET",
          `/repos/${owner}/${repo}`,
        ),
      ).rejects.toThrow("The credential gateway is unreachable");
    expect(sent.map((r) => [r.path, r.credential])).toEqual([
      ["/repos/acme/web", undefined],
      ["/repos/gamma/web", "pat"],
    ]);
    expect(JSON.stringify(sent)).not.toContain(SENTINEL);
    expect(writeRoutes()).toEqual(["gateway", "gateway-pat"]);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("V1 1.7 edge, GitHub not connected at the gateway: the gateway PAT route for both, nothing direct", async () => {
  updateGithubSettings({ token: SENTINEL });
  await clientMode("1.7");
  notConnected = true;
  handle!.connected(true);
  await vi.waitFor(() =>
    expect(getGithubSettings().gatewayCoverage).toEqual([]),
  );
  notConnected = false;
  const fetch = stubFetch();
  try {
    expect(writeRoutes()).toEqual(["gateway-pat", "gateway-pat"]);
    const seen = await sendThroughBoth();
    expect(seen.map((r) => r.credential)).toEqual(["pat", "pat"]);
    expect(JSON.stringify(seen)).not.toContain(SENTINEL);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("V1 edge older than 1.7 and a 1.7 → 1.6 reconnect: covered → the gateway, uncovered → the Settings token (inherited fallback)", async () => {
  updateGithubSettings({ token: SENTINEL });
  await clientMode("1.6");
  expect(writeRoutes()).toEqual(["gateway", SENTINEL]);
  handle!.uninstall();
  await clientMode("1.7");
  expect(writeRoutes()).toEqual(["gateway", "gateway-pat"]);
  handle!.connected(false);
  expect(writeRoutes()).toEqual(["gateway", SENTINEL]);
});

test("V1 client mode with Settings → GitHub off: the disabled text, nothing sent", async () => {
  await clientMode("1.7");
  updateGithubSettings({ enabled: false, token: SENTINEL });
  sent = [];
  expect(() =>
    githubWriteConfigFor("acme", "web", "github_mutate_issue"),
  ).toThrow(DISABLED);
  expect(() =>
    githubWriteConfigFor("gamma", "web", "github_mutate_issue"),
  ).toThrow(DISABLED);
  expect(sent).toEqual([]);
});

test("V1 client mode without a local token: every route still resolves through the gateway", async () => {
  updateGithubSettings({ clearToken: true });
  await clientMode("1.7");
  expect(writeRoutes()).toEqual(["gateway", "gateway-pat"]);
});

test("Task-1551 V5: a write config names its tool on both gateway routes; server mode's token config is unchanged", async () => {
  updateGithubSettings({ token: SENTINEL });
  expect(via(githubWriteConfigFor("acme", "web", "github_delete_branch"))).toBe(
    SENTINEL,
  );
  await clientMode("1.7");
  sent = [];
  for (const [owner, repo] of [
    ["acme", "web"],
    ["gamma", "web"],
  ] as const)
    await githubRequest(
      githubWriteConfigFor(owner, repo, "github_delete_branch"),
      "GET",
      `/repos/${owner}/${repo}`,
    );
  expect(sent.map((r) => [r.path, r.credential, r.tool])).toEqual([
    ["/repos/acme/web", undefined, "github_delete_branch"],
    ["/repos/gamma/web", "pat", "github_delete_branch"],
  ]);
});

// --- Task-1631: the gateway's personal access token in Settings --------------

test("Task-1631 AC7: server mode's test has no gatewayPat and is local", async () => {
  updateGithubSettings({ clearToken: true });
  expect(getGithubSettings().credentialStore).toBe("local");
  const { checkedAt: _at, ...status } = await testGithubSettings();
  expect(status).toEqual({
    ok: false,
    message: "A GitHub personal access token is required.",
  });
});

test("Task-1631 AC7: client mode's test carries the gateway's token state, a check, and the local token's own result", async () => {
  updateGithubSettings({ clearToken: true });
  await clientMode("1.7");
  expect(getGithubSettings().credentialStore).toBe("gateway");
  const checks: boolean[] = [];
  let answer: Awaited<
    ReturnType<
      Parameters<typeof installRemoteGatewayStatusPort>[0]["githubPat"]
    >
  > = { state: "connected", login: "octo-pat" };
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteGatewayStatusPort({
    githubPat: (check) => {
      checks.push(check);
      return Promise.resolve(answer);
    },
    slack: unused,
    google: unused,
    forgejo: unused,
    apiKey: unused,
  });
  try {
    for (const state of [
      { state: "connected", login: "octo-pat" },
      { state: "absent" },
      { state: "problem", problem: "other_user", login: "octo-pat" },
      { state: "off" },
      { state: "outdated", patRoute: true },
      { state: "unavailable", reason: "vault_locked" },
    ] as const) {
      answer = state;
      const { checkedAt: _at, ...status } = await testGithubSettings();
      expect(status).toEqual({
        ok: true,
        message: "No token on this machine.",
        gatewayPat: state,
      });
    }
    // GitHub off here: the gateway's token is still read.
    answer = { state: "connected", login: "octo-pat" };
    updateGithubSettings({ enabled: false });
    const { checkedAt: _offAt, ...off } = await testGithubSettings();
    expect(off).toEqual({
      ok: true,
      message: "GitHub tools are disabled.",
      gatewayPat: { state: "connected", login: "octo-pat" },
    });
    expect(checks).toEqual([true, true, true, true, true, true, true]);
  } finally {
    uninstall();
  }
  // Without the link's status port the gateway is unavailable.
  updateGithubSettings({ enabled: true });
  const { checkedAt: _at, ...status } = await testGithubSettings();
  expect(status.gatewayPat).toEqual({
    state: "unavailable",
    reason: "gateway_unavailable",
  });
});

// --- Who "you" are, for review evidence bound to it (Task-1670) ---------------

test("server mode: you are the login proven for the configured PAT, and nobody after it is replaced or GitHub is off", () => {
  const first = "fake-pat-viewer-a";
  updateGithubSettings({ token: first });
  expect(currentGithubViewerLogin("acme", "web")).toBeNull();
  rememberGithubLogin(
    { token: first, apiBaseUrl: "https://api.github.com" },
    "alice",
  );
  expect(currentGithubViewerLogin("acme", "web")).toBe("alice");
  updateGithubSettings({ token: "fake-pat-viewer-b" });
  expect(currentGithubViewerLogin("acme", "web")).toBeNull();
  updateGithubSettings({ token: first });
  expect(currentGithubViewerLogin("acme", "web")).toBe("alice");
  updateGithubSettings({ enabled: false });
  expect(currentGithubViewerLogin("acme", "web")).toBeNull();
});

test("client mode: a covered repository's you is the gateway connection's latest login, an uncovered one keeps the PAT's", async () => {
  updateGithubSettings({ token: "fake-pat-viewer-c" });
  await clientMode();
  expect(currentGithubViewerLogin("acme", "web")).toBe("octo-user");
  // Unproven for this PAT: unknown rather than the gateway's login.
  expect(currentGithubViewerLogin("gamma", "web")).toBeNull();
  // Uninstalled (server mode again): the gateway's login no longer applies.
  handle!.uninstall();
  handle = undefined;
  expect(currentGithubViewerLogin("acme", "web")).toBeNull();
});
