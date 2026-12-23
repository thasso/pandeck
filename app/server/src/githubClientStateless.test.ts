/**
 * Task-1449 V1b: a stateless token config (the gateway edge's) keeps nothing
 * in the client's module state, is sent only to https://api.github.com, and
 * follows a redirect only by code and only within that origin; a
 * credential-free download never carries a credential on any hop.
 */
import { afterEach, expect, test } from "vitest";
import {
  fetchRedirectedWithoutCredential,
  githubClientStateHolds,
  githubGraphqlRateLimit,
  GithubHttpError,
  GithubOriginRefusal,
  githubPrincipal,
  githubRateLimit,
  githubRequest,
  resolveAuthenticatedLogin,
  type GithubTokenConfig,
} from "./githubClient.ts";
import { githubGetActionsJobLog } from "./githubReadActions.ts";
import {
  GITHUB_SEARCH_TYPE_REFUSAL,
  githubSearchIssues,
} from "./githubRead.ts";
import { GITHUB_BINARY_NOTE, githubGetContent } from "./githubReadContent.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

type FetchCall = { url: string; init: RequestInit | undefined };

/** Answer each request by URL; record every request sent. */
function stubFetch(answer: (url: string, init?: RequestInit) => Response): {
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { calls };
}

function headerOf(call: FetchCall | undefined, name: string) {
  return (call?.init?.headers as Record<string, string> | undefined)?.[name];
}

function stateless(token: string): GithubTokenConfig {
  return { token, apiBaseUrl: "https://api.github.com", stateless: true };
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers });

const redirect = (status: number, location: string) =>
  new Response(null, { status, headers: { location } });

test("two identical stateless GETs keep no ETag, rate entry or login", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0001";
  const { calls } = stubFetch((url) =>
    url.endsWith("/user")
      ? json({ login: "octo-fixture" })
      : json(
          { number: 7 },
          {
            etag: '"v1"',
            "x-ratelimit-remaining": "4990",
            "x-ratelimit-reset": "1900000000",
            "x-ratelimit-resource": "core",
          },
        ),
  );
  const config = stateless(token);

  await githubRequest(config, "GET", "/repos/acme/app/pulls/7");
  await githubRequest(config, "GET", "/repos/acme/app/pulls/7");
  expect(await resolveAuthenticatedLogin(config)).toBe("octo-fixture");
  expect(await resolveAuthenticatedLogin(config)).toBe("octo-fixture");

  expect(calls.map((c) => c.url)).toEqual([
    "https://api.github.com/repos/acme/app/pulls/7",
    "https://api.github.com/repos/acme/app/pulls/7",
    "https://api.github.com/user",
    "https://api.github.com/user",
  ]);
  for (const call of calls) {
    expect(headerOf(call, "If-None-Match")).toBeUndefined();
    expect(headerOf(call, "Authorization")).toBe(`Bearer ${token}`);
    expect(call.init?.redirect).toBe("manual");
  }
  expect(githubRateLimit(config)).toBeNull();
  expect(githubPrincipal(config)).toBe("stateless");
  expect(githubClientStateHolds(token)).toBe(false);
  expect(githubClientStateHolds("octo-fixture")).toBe(false);
});

test("the Settings PAT still keeps its ETag and follows redirects natively", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0002";
  const { calls } = stubFetch(() => json({}, { etag: '"v1"' }));
  const config = { token, apiBaseUrl: "https://api.github.com" };

  await githubRequest(config, "GET", "/repos/acme/app");

  expect(calls[0]!.init?.redirect).toBeUndefined();
  expect(githubPrincipal(config)).toBe(token);
  expect(githubClientStateHolds(token)).toBe(true);
});

test("a stateless config refuses another origin before sending anything", async () => {
  const { calls } = stubFetch(() => json({}));
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0003";

  await expect(
    githubRequest(stateless(token), "GET", "https://evil.test/repos/acme/app"),
  ).rejects.toMatchObject({ name: "GithubOriginRefusal", kind: "url" });
  await expect(
    githubRequest(
      { ...stateless(token), apiBaseUrl: "https://ghe.example.test/api/v3" },
      "GET",
      "/repos/acme/app",
    ),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  await expect(
    githubRequest(stateless(token), "GET", "http://api.github.com/repos/a/b"),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  expect(calls).toEqual([]);
});

test("a stateless GET follows a same-origin redirect with its token", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0004";
  const { calls } = stubFetch((url) =>
    url.endsWith("/repos/acme/old-name")
      ? redirect(307, "/repositories/42")
      : json({ full_name: "acme/new-name" }),
  );

  const res = await githubRequest<{ full_name: string }>(
    stateless(token),
    "GET",
    "/repos/acme/old-name",
  );

  expect(res.data.full_name).toBe("acme/new-name");
  expect(calls.map((c) => c.url)).toEqual([
    "https://api.github.com/repos/acme/old-name",
    "https://api.github.com/repositories/42",
  ]);
  expect(headerOf(calls[1], "Authorization")).toBe(`Bearer ${token}`);
});

test("a stateless redirect off the API origin is refused and never sent", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0005";
  const { calls } = stubFetch(() =>
    redirect(302, "https://evil.test/collect?x=1"),
  );

  const err = await githubRequest(
    stateless(token),
    "GET",
    "/repos/acme/app",
  ).catch((e: unknown) => e);

  expect(err).toBeInstanceOf(GithubOriginRefusal);
  expect((err as GithubOriginRefusal).kind).toBe("redirect");
  expect((err as Error).message).not.toContain("evil.test");
  expect(calls.map((c) => c.url)).toEqual([
    "https://api.github.com/repos/acme/app",
  ]);
});

test("a stateless config refuses a redirect of a POST and a fourth hop", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0006";
  let n = 0;
  const { calls } = stubFetch(() => redirect(301, `/hop/${++n}`));

  await expect(
    githubRequest(stateless(token), "POST", "/graphql", { body: {} }),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  expect(calls).toHaveLength(1);

  calls.length = 0;
  await expect(
    githubRequest(stateless(token), "GET", "/repos/acme/app"),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  // The first request and three followed hops; the fourth is refused.
  expect(calls).toHaveLength(4);
});

test("a non-2xx answer is a GithubHttpError with the unchanged message", async () => {
  stubFetch(() => new Response('{"message":"Not Found"}', { status: 404 }));

  const err = await githubRequest(
    stateless("FAKE-GITHUB-TOKEN-SENTINEL-0007"),
    "GET",
    "/repos/acme/app",
  ).catch((e: unknown) => e);

  expect(err).toBeInstanceOf(GithubHttpError);
  expect((err as GithubHttpError).status).toBe(404);
  expect((err as Error).message).toBe(
    'GitHub API returned HTTP 404 for GET /repos/acme/app: {"message":"Not Found"}',
  );
});

test("a credential-free download sends only a User-Agent, on every hop", async () => {
  const { calls } = stubFetch((url) =>
    url.startsWith("https://raw.example.test/")
      ? redirect(302, "https://blob.example.test/signed/1")
      : new Response("bytes"),
  );

  const res = await fetchRedirectedWithoutCredential(
    "https://raw.example.test/acme/app/main/README.md",
  );

  expect(await res.text()).toBe("bytes");
  expect(calls.map((c) => c.url)).toEqual([
    "https://raw.example.test/acme/app/main/README.md",
    "https://blob.example.test/signed/1",
  ]);
  for (const call of calls) {
    expect(call.init?.headers).toEqual({ "User-Agent": "personal-assistant" });
    expect(call.init?.redirect).toBe("manual");
  }
});

test("a credential-free download refuses http and too many hops", async () => {
  const { calls } = stubFetch((url) =>
    url.includes("/to-http")
      ? redirect(302, "http://blob.example.test/plain")
      : redirect(302, "/loop"),
  );

  await expect(
    fetchRedirectedWithoutCredential("http://raw.example.test/file"),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  expect(calls).toEqual([]);

  await expect(
    fetchRedirectedWithoutCredential("https://raw.example.test/to-http"),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  expect(calls.map((c) => c.url)).toEqual(["https://raw.example.test/to-http"]);

  calls.length = 0;
  await expect(
    fetchRedirectedWithoutCredential(
      "https://raw.example.test/start",
      undefined,
      1,
    ),
  ).rejects.toBeInstanceOf(GithubOriginRefusal);
  expect(calls).toHaveLength(2);
});

test("a stateless job log sends its token to the API only, not to the blob", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0008";
  const { calls } = stubFetch((url) =>
    url.startsWith("https://api.github.com/")
      ? redirect(302, "https://blob.example.test/logs/9?sig=fixture")
      : new Response("step 1\nstep 2\n"),
  );

  const payload = await githubGetActionsJobLog(
    stateless(token),
    { repo: "acme/app", jobId: 9 },
    {},
  );

  expect(payload.log).toBe("step 1\nstep 2\n");
  expect(headerOf(calls[0], "Authorization")).toBe(`Bearer ${token}`);
  expect(calls[0]!.init?.redirect).toBe("manual");
  expect(calls[1]!.init?.headers).toEqual({
    "User-Agent": "personal-assistant",
  });
  expect(JSON.stringify(payload)).not.toContain(token);
});

test("without a session to stage in, a binary file answers metadata only", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
  stubFetch(() =>
    json({
      type: "file",
      path: "assets/logo.png",
      sha: "abc123",
      size: png.length,
      encoding: "base64",
      content: png.toString("base64"),
    }),
  );

  const payload = await githubGetContent(
    stateless("FAKE-GITHUB-TOKEN-SENTINEL-0009"),
    { repo: "acme/app", path: "assets/logo.png" },
    {},
  );

  expect(payload).toEqual({
    repo: "acme/app",
    path: "assets/logo.png",
    sha: "abc123",
    type: "file",
    size: png.length,
    name: "logo.png",
    status: "binary",
    note: GITHUB_BINARY_NOTE,
  });
});

test("without a default owner, a bare repository name is refused", async () => {
  const { calls } = stubFetch(() => json({}));

  await expect(
    githubGetActionsJobLog(
      stateless("FAKE-GITHUB-TOKEN-SENTINEL-0010"),
      { repo: "app", jobId: 1 },
      {},
    ),
  ).rejects.toMatchObject({ name: "GithubReadRefusal", kind: "repo" });
  expect(calls).toEqual([]);
});

test("an issue search that must name its type refuses an untyped query", async () => {
  const { calls } = stubFetch(() => json({ total_count: 0, items: [] }));
  const config = stateless("FAKE-GITHUB-TOKEN-SENTINEL-0011");

  await expect(
    githubSearchIssues(
      config,
      { q: "org:acme review-requested:@me" },
      { requireSearchType: true },
    ),
  ).rejects.toMatchObject({
    kind: "search_type",
    message: GITHUB_SEARCH_TYPE_REFUSAL,
  });
  expect(calls).toEqual([]);

  await githubSearchIssues(
    config,
    { q: "org:acme is:pr review-requested:@me" },
    { requireSearchType: true },
  );
  expect(calls).toHaveLength(1);
});

test("a stateless job log off the API origin is refused before sending", async () => {
  const { calls } = stubFetch(() => new Response("log"));

  await expect(
    githubGetActionsJobLog(
      {
        ...stateless("FAKE-GITHUB-TOKEN-SENTINEL-0012"),
        apiBaseUrl: "https://evil.test",
      },
      { repo: "acme/app", jobId: 9 },
      {},
    ),
  ).rejects.toMatchObject({ name: "GithubOriginRefusal", kind: "url" });
  expect(calls).toEqual([]);
});

test("each relative redirect resolves against the answer that carried it (F001)", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0013";
  const { calls } = stubFetch((url) => {
    if (url === "https://api.github.com/repos/acme/old/contents/README.md")
      return redirect(301, "/repositories/42/contents/README.md");
    if (url === "https://api.github.com/repositories/42/contents/README.md")
      return redirect(307, "?ref=main");
    return json({ type: "file", path: "README.md" });
  });

  await githubRequest(
    stateless(token),
    "GET",
    "/repos/acme/old/contents/README.md",
  );

  expect(calls.map((c) => c.url)).toEqual([
    "https://api.github.com/repos/acme/old/contents/README.md",
    "https://api.github.com/repositories/42/contents/README.md",
    "https://api.github.com/repositories/42/contents/README.md?ref=main",
  ]);
  for (const call of calls)
    expect(headerOf(call, "Authorization")).toBe(`Bearer ${token}`);
});

const pat = (token: string): GithubTokenConfig => ({
  token,
  apiBaseUrl: "https://api.github.com",
});

test.each([
  ["a local PAT", pat("FAKE-GITHUB-TOKEN-SENTINEL-0014")],
  ["a stateless config", stateless("FAKE-GITHUB-TOKEN-SENTINEL-0014")],
])(
  "%s keeps its token on a same-origin job-log redirect, not on storage (F002)",
  async (_name, config) => {
    const token = "FAKE-GITHUB-TOKEN-SENTINEL-0014";
    const { calls } = stubFetch((url) => {
      if (url === "https://api.github.com/repos/acme/old/actions/jobs/9/logs")
        return redirect(301, "/repositories/42/actions/jobs/9/logs");
      if (url === "https://api.github.com/repositories/42/actions/jobs/9/logs")
        return redirect(302, "https://blob.example.test/logs/9?sig=fixture");
      if (url === "https://blob.example.test/logs/9?sig=fixture")
        return redirect(302, "part-2?sig=fixture");
      return new Response("step 1\nstep 2\n");
    });

    const payload = await githubGetActionsJobLog(
      config,
      { repo: "acme/old", jobId: 9 },
      {},
    );

    expect(payload.log).toBe("step 1\nstep 2\n");
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/acme/old/actions/jobs/9/logs",
      "https://api.github.com/repositories/42/actions/jobs/9/logs",
      "https://blob.example.test/logs/9?sig=fixture",
      "https://blob.example.test/logs/part-2?sig=fixture",
    ]);
    expect(headerOf(calls[0], "Authorization")).toBe(`Bearer ${token}`);
    expect(headerOf(calls[1], "Authorization")).toBe(`Bearer ${token}`);
    for (const call of calls.slice(2))
      expect(call.init?.headers).toEqual({
        "User-Agent": "personal-assistant",
      });
    for (const call of calls) expect(call.init?.redirect).toBe("manual");
    expect(JSON.stringify(payload)).not.toContain(token);
  },
);

test("a job-log hop back to the API after storage stays credential-free (F002)", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0015";
  const { calls } = stubFetch((url) => {
    if (url === "https://api.github.com/repos/acme/app/actions/jobs/9/logs")
      return redirect(302, "https://blob.example.test/logs/9");
    if (url === "https://blob.example.test/logs/9")
      return redirect(302, "https://api.github.com/back/9");
    return new Response("log body");
  });

  const payload = await githubGetActionsJobLog(
    stateless(token),
    { repo: "acme/app", jobId: 9 },
    {},
  );

  expect(payload.log).toBe("log body");
  expect(calls.map((c) => c.url)).toEqual([
    "https://api.github.com/repos/acme/app/actions/jobs/9/logs",
    "https://blob.example.test/logs/9",
    "https://api.github.com/back/9",
  ]);
  expect(headerOf(calls[0], "Authorization")).toBe(`Bearer ${token}`);
  for (const call of calls.slice(1))
    expect(call.init?.headers).toEqual({ "User-Agent": "personal-assistant" });
});

test("a job log refuses an http hop and a fourth redirect (F002)", async () => {
  const { calls } = stubFetch((url) =>
    url.includes("/jobs/1/")
      ? redirect(302, "http://blob.example.test/plain")
      : redirect(301, `/hop/${calls.length}`),
  );

  await expect(
    githubGetActionsJobLog(
      pat("FAKE-GITHUB-TOKEN-SENTINEL-0016"),
      { repo: "acme/app", jobId: 1 },
      {},
    ),
  ).rejects.toMatchObject({ name: "GithubOriginRefusal", kind: "redirect" });
  expect(calls).toHaveLength(1);

  calls.length = 0;
  await expect(
    githubGetActionsJobLog(
      pat("FAKE-GITHUB-TOKEN-SENTINEL-0016"),
      { repo: "acme/app", jobId: 2 },
      {},
    ),
  ).rejects.toMatchObject({ name: "GithubOriginRefusal", kind: "redirect" });
  // The first request and three followed hops; the fourth is refused.
  expect(calls).toHaveLength(4);
});

test("a stateless GraphQL answer records no GraphQL budget, and refuseRedirects follows not even a same-origin redirect", async () => {
  const token = "FAKE-GITHUB-TOKEN-SENTINEL-0099";
  const { calls } = stubFetch((url) =>
    url.endsWith("/graphql")
      ? json(
          { data: {} },
          {
            "x-ratelimit-remaining": "4000",
            "x-ratelimit-reset": "1900000000",
            "x-ratelimit-resource": "graphql",
          },
        )
      : redirect(301, "https://api.github.com/graphql"),
  );
  const config = stateless(token);
  await githubRequest(config, "POST", "/graphql", { body: {} });
  expect(githubGraphqlRateLimit(config)).toBe(null);
  expect(githubClientStateHolds(token)).toBe(false);
  const error = await githubRequest(config, "GET", "/moved", {
    refuseRedirects: true,
  }).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(GithubHttpError);
  expect((error as GithubHttpError).status).toBe(301);
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
    "/graphql",
    "/moved",
  ]);
});
