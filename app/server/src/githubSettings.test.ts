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
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  getGithubSettings,
  githubConfigForRepo,
  githubConfigForUnscopedSearch,
  updateGithubSettings,
} from "./githubSettings.ts";
import {
  githubPrincipal,
  githubRequest,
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
/** Every request the fake edge saw. */
let sent: GithubGatewayRequest[] = [];

beforeEach(() => {
  notConnected = false;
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
