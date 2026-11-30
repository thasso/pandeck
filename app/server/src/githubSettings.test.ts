/**
 * V3 routing table (Task-1448, AC5): in client mode a repository the
 * gateway's GitHub App installation covers takes the gateway, never the PAT;
 * an uncovered one takes the PAT or nothing; with GitHub not connected at the
 * gateway, and in server mode, everything is today's path. Settings names the
 * coverage only in client mode.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  getGithubSettings,
  githubConfigForRepo,
  githubConfigForUnscopedSearch,
  updateGithubSettings,
} from "./githubSettings.ts";
import type { GithubApiConfig, GithubGatewayRequest } from "./githubClient.ts";
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubResult,
} from "./remoteGithub.ts";

const PAT = "fake-pat-0001";
let handle: RemoteGithubHandle | undefined;
let notConnected = false;

beforeEach(() => {
  notConnected = false;
  updateGithubSettings({ enabled: true, token: PAT });
});

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
});

function ok(body: unknown): RemoteGithubResult {
  return {
    ok: true,
    answer: {
      status: 200,
      headers: {},
      body: JSON.stringify(body),
      login: "octo-user",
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
  return { ok: false, code: "github_not_allowed" };
}

async function clientMode(): Promise<void> {
  let reads = 0;
  handle = installRemoteGithub(
    {
      async call(request) {
        if (request.path === "/user/installations") reads += 1;
        return github(request);
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
  );
  const before = reads;
  handle.connected();
  await vi.waitFor(() => expect(reads).toBeGreaterThan(before));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const via = (config: GithubApiConfig | null) =>
  config === null ? "none" : "gateway" in config ? "gateway" : config.token;

test("client mode: an all installation covers every repository of its owner; a selected one only its listed repositories", async () => {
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

test("client mode without a PAT: an uncovered repository has no config, a covered one keeps the gateway", async () => {
  updateGithubSettings({ clearToken: true });
  await clientMode();
  expect(via(githubConfigForRepo("beta", "two"))).toBe("none");
  expect(via(githubConfigForRepo("beta", "one"))).toBe("gateway");
  expect(via(githubConfigForUnscopedSearch())).toBe("gateway");
});

test("GitHub not connected at the gateway clears the coverage: today's path", async () => {
  await clientMode();
  notConnected = true;
  handle!.connected();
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

test("an unscoped search takes the PAT before the gateway", async () => {
  await clientMode();
  expect(via(githubConfigForUnscopedSearch())).toBe(PAT);
});
