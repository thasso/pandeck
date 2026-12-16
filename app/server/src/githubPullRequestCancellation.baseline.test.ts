import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { GithubTokenConfig } from "./githubClient.ts";
import { getGithubToolConfig } from "./githubSettings.ts";
import { hostingProviderFor } from "./gitHosting.ts";

vi.mock("./githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("GitHub comment preserves an already-aborted parent cancellation", async () => {
  const config: GithubTokenConfig = {
    token: "fake-cancellation-test-token",
    apiBaseUrl: "https://api.github.com",
    stateless: true,
  };
  vi.mocked(getGithubToolConfig).mockReturnValue(config);

  const reason = new DOMException("parent cancelled", "AbortError");
  const parent = new AbortController();
  parent.abort(reason);
  const provider = hostingProviderFor(
    { service: "github", owner: "org name", repo: "repo#name" },
    parent.signal,
  );
  const fetch = vi.fn(async (_input: URL, init: RequestInit) => {
    assert.equal(init.method, "POST");
    assert.equal(
      new URL(_input).pathname,
      "/repos/org%20name/repo%23name/issues/4/comments",
    );
    assert.deepEqual(JSON.parse(String(init.body)), { body: "hello" });
    assert.equal(init.signal?.aborted, true);
    assert.equal(init.signal?.reason, reason);
    throw init.signal?.reason;
  });
  vi.stubGlobal("fetch", fetch);

  let rejection: unknown;
  try {
    await provider.commentPullRequest(4, "hello");
  } catch (error) {
    rejection = error;
  }

  assert.equal(fetch.mock.calls.length, 1);
  assert.equal(rejection, reason);
  assert.equal(rejection instanceof Error && "kind" in rejection, false);
});
