import { afterEach, expect, test, vi } from "vitest";
import {
  GithubHttpError,
  githubGraphqlRateLimit,
  githubPaginate,
  githubPrincipal,
  githubRateLimit,
  githubRequest,
  knownGithubLogin,
  rememberGithubLogin,
  resolveAuthenticatedLogin,
  type GithubApiConfig,
  type GithubGatewayConfig,
  type GithubGatewayRequest,
  type GithubGatewayTransport,
  type GithubTokenConfig,
} from "./githubClient.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function config(token: string): GithubTokenConfig {
  return { token, apiBaseUrl: "https://api.github.com" };
}

function headerOf(init: RequestInit | undefined, name: string) {
  return (init?.headers as Record<string, string> | undefined)?.[name];
}

test("a repeated GET is conditional and a 304 answers with the cached body", async () => {
  const fetchMock = vi.fn(
    async (_input: string | URL | Request, init?: RequestInit) =>
      headerOf(init, "If-None-Match") === '"v1"'
        ? new Response(null, {
            status: 304,
            headers: { "x-ratelimit-remaining": "4990" },
          })
        : new Response(JSON.stringify({ number: 7 }), {
            status: 200,
            headers: { etag: '"v1"', link: '<https://next>; rel="next"' },
          }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const first = await githubRequest(config("ghp_etag"), "GET", "/pulls/7");
  const second = await githubRequest(config("ghp_etag"), "GET", "/pulls/7");

  expect(headerOf(fetchMock.mock.calls[0]![1], "If-None-Match")).toBe(
    undefined,
  );
  expect(headerOf(fetchMock.mock.calls[1]![1], "If-None-Match")).toBe('"v1"');
  expect(second.data).toEqual(first.data);
  expect(second.status).toBe(200);
  expect(second.nextUrl).toBe("https://next");
  expect(second.rateRemaining).toBe(4990);
});

test("the ETag cache is per token and never conditions a write", async () => {
  const fetchMock = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { etag: '"v1"' },
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  await githubRequest(config("ghp_a"), "GET", "/user");
  await githubRequest(config("ghp_b"), "GET", "/user");
  await githubRequest(config("ghp_a"), "POST", "/user", { body: {} });

  expect(headerOf(fetchMock.mock.calls[1]![1], "If-None-Match")).toBe(
    undefined,
  );
  expect(headerOf(fetchMock.mock.calls[2]![1], "If-None-Match")).toBe(
    undefined,
  );
});

test("the rate limit is reported until its window resets", async () => {
  vi.useFakeTimers();
  try {
    const reset = Math.floor(Date.now() / 1_000) + 600;
    globalThis.fetch = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: {
            "x-ratelimit-remaining": "321",
            "x-ratelimit-reset": String(reset),
          },
        }),
    ) as unknown as typeof fetch;

    expect(githubRateLimit(config("ghp_rate"))).toBe(null);
    await githubRequest(config("ghp_rate"), "GET", "/rate");
    expect(githubRateLimit(config("ghp_rate"))).toEqual({
      remaining: 321,
      resetAt: reset * 1_000,
    });

    // A window that has reset is a full budget, not the stale remainder.
    vi.setSystemTime(reset * 1_000);
    expect(githubRateLimit(config("ghp_rate"))).toBe(null);
  } finally {
    vi.useRealTimers();
  }
});

test("only the core REST budget is recorded, never GraphQL or search", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    const [remaining, resource] =
      path === "/graphql"
        ? ["4900", "graphql"]
        : path.startsWith("/search/")
          ? ["29", undefined]
          : ["450", "core"];
    return new Response("{}", {
      status: 200,
      headers: {
        "x-ratelimit-remaining": remaining,
        "x-ratelimit-reset": String(reset),
        ...(resource ? { "x-ratelimit-resource": resource } : {}),
      },
    });
  }) as unknown as typeof fetch;

  await githubRequest(config("ghp_core"), "GET", "/repos/o/r/pulls/1");
  await githubRequest(config("ghp_core"), "POST", "/graphql", { body: {} });
  await githubRequest(config("ghp_core"), "GET", "/search/issues");

  expect(githubRateLimit(config("ghp_core"))?.remaining).toBe(450);
});

test("the GraphQL budget is recorded apart from the REST one: only GraphQL answers with whole-number headers, the lowest remainder per window, a later window replacing it", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  const answers: Record<string, string>[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    const headers =
      path === "/graphql"
        ? answers.shift()!
        : {
            "x-ratelimit-remaining": "450",
            "x-ratelimit-reset": String(reset),
            "x-ratelimit-resource": "core",
          };
    return new Response("{}", { status: 200, headers });
  }) as unknown as typeof fetch;
  const cfg = config("ghp_graphql_budget");
  const graphql = (headers: Record<string, string>) => {
    answers.push(headers);
    return githubRequest(cfg, "POST", "/graphql", { body: {} });
  };
  const rate = (remaining: string, windowReset: number, resource?: string) => ({
    "x-ratelimit-remaining": remaining,
    "x-ratelimit-reset": String(windowReset),
    ...(resource !== undefined ? { "x-ratelimit-resource": resource } : {}),
  });

  expect(githubGraphqlRateLimit(cfg)).toBe(null);
  await githubRequest(cfg, "GET", "/repos/o/r/pulls/1");
  expect(githubGraphqlRateLimit(cfg)).toBe(null);
  await graphql(rate("4900", reset, "graphql"));
  await graphql(rate("4950", reset));
  expect(githubGraphqlRateLimit(cfg)).toEqual({
    remaining: 4900,
    resetAt: reset * 1_000,
  });
  // Another resource, malformed numbers and a late earlier window: ignored.
  await graphql(rate("1", reset, "search"));
  await graphql(rate("4.5", reset, "graphql"));
  await graphql(rate("-1", reset, "graphql"));
  await graphql(rate("2", reset - 3_600, "graphql"));
  await graphql({ "x-ratelimit-remaining": "3" });
  expect(githubGraphqlRateLimit(cfg)?.remaining).toBe(4900);
  await graphql(rate("4999", reset + 3_600, "graphql"));
  expect(githubGraphqlRateLimit(cfg)?.remaining).toBe(4999);
  // The REST budget never moved, nor took a GraphQL answer.
  expect(githubRateLimit(cfg)?.remaining).toBe(450);
});

test("the GraphQL budget map is bounded: past its size the least recently answered principal goes", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  globalThis.fetch = vi.fn(
    async () =>
      new Response("{}", {
        status: 200,
        headers: {
          "x-ratelimit-remaining": "100",
          "x-ratelimit-reset": String(reset),
          "x-ratelimit-resource": "graphql",
        },
      }),
  ) as unknown as typeof fetch;
  for (let i = 0; i <= 32; i++)
    await githubRequest(config(`ghp_bound_${i}`), "POST", "/graphql", {
      body: {},
    });
  expect(githubGraphqlRateLimit(config("ghp_bound_0"))).toBe(null);
  expect(githubGraphqlRateLimit(config("ghp_bound_1"))?.remaining).toBe(100);
  expect(githubGraphqlRateLimit(config("ghp_bound_32"))?.remaining).toBe(100);
});

test("an unusable GraphQL reset records nothing on any status: milliseconds as seconds, unsafe, ended or beyond the longest timer delay; the prior window and every principal stay, and a later good window still replaces it", async () => {
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const good = nowSeconds + 600;
  const later = good + 3_600;
  const day = 86_400;
  let next: { status: number; headers: Record<string, string> } = {
    status: 200,
    headers: {},
  };
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ message: "x" }), {
        status: next.status,
        headers: next.headers,
      }),
  ) as unknown as typeof fetch;
  const graphql = async (
    cfg: GithubTokenConfig,
    remaining: string,
    reset: string,
    status = 200,
  ) => {
    next = {
      status,
      headers: {
        "x-ratelimit-remaining": remaining,
        "x-ratelimit-reset": reset,
        "x-ratelimit-resource": "graphql",
      },
    };
    await githubRequest(cfg, "POST", "/graphql", { body: {} }).catch(
      (err: unknown) => expect(err).toBeInstanceOf(GithubHttpError),
    );
  };
  const cfg = config("ghp_graphql_unusable");
  await graphql(cfg, "4000", String(good));
  const window = { remaining: 4_000, resetAt: good * 1_000 };
  expect(githubGraphqlRateLimit(cfg)).toEqual(window);

  for (const reset of [
    String(later * 1_000), // milliseconds supplied as seconds
    "99999999999999", // unsafe once in milliseconds
    "999999999999999",
    String(nowSeconds - 60), // already ended
    String(nowSeconds + 25 * day), // beyond 2^31-1 ms
  ])
    for (const status of [200, 403])
      for (const remaining of ["0", "10"]) {
        await graphql(cfg, remaining, reset, status);
        expect(githubGraphqlRateLimit(cfg)).toEqual(window);
      }

  // Up to the longest timer delay is a usable window.
  const far = nowSeconds + 24 * day;
  await graphql(cfg, "4321", String(far));
  expect(githubGraphqlRateLimit(cfg)).toEqual({
    remaining: 4_321,
    resetAt: far * 1_000,
  });

  // An unusable answer from a new principal evicts no one from a full map.
  for (let i = 0; i < 32; i++)
    await graphql(config(`ghp_unusable_${i}`), "100", String(good));
  await graphql(config("ghp_unusable_new"), "0", String(later * 1_000));
  expect(githubGraphqlRateLimit(config("ghp_unusable_new"))).toBe(null);
  for (let i = 0; i < 32; i++)
    expect(githubGraphqlRateLimit(config(`ghp_unusable_${i}`))?.remaining).toBe(
      100,
    );
});

test("a valid Retry-After is exposed on a successful answer too; none or an invalid one adds nothing", async () => {
  const hints = ["120", "soon", null];
  globalThis.fetch = vi.fn(async () => {
    const hint = hints.shift();
    return new Response("{}", {
      status: 200,
      headers: hint ? { "retry-after": hint } : {},
    });
  }) as unknown as typeof fetch;
  const before = Date.now();
  const hinted = await githubRequest(
    config("ghp_retry_200"),
    "POST",
    "/graphql",
    {
      body: {},
    },
  );
  expect(hinted.retryAt! - before).toBeGreaterThanOrEqual(120_000);
  expect(hinted.retryAt! - Date.now()).toBeLessThanOrEqual(120_000);
  for (let i = 0; i < 2; i++) {
    const res = await githubRequest(
      config("ghp_retry_200"),
      "POST",
      "/graphql",
      {
        body: {},
      },
    );
    expect(res).not.toHaveProperty("retryAt");
  }
});

test("refuseRedirects: a token request follows no redirect and fails as its status; without it, nothing changes", async () => {
  const fetchMock = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(null, {
        status: 302,
        headers: { location: "https://api.github.com/elsewhere" },
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const error = await githubRequest(
    config("ghp_redirect"),
    "POST",
    "/graphql",
    {
      body: {},
      refuseRedirects: true,
    },
  ).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(GithubHttpError);
  expect((error as GithubHttpError).status).toBe(302);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![1]?.redirect).toBe("manual");
  await githubRequest(config("ghp_redirect"), "GET", "/x").catch(() => {});
  expect(fetchMock.mock.calls[1]![1]).not.toHaveProperty("redirect");
});

test("out-of-order answers keep the lowest remainder of their window", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  const answer = (remaining: number, windowReset: number) =>
    new Response("{}", {
      status: 200,
      headers: {
        "x-ratelimit-remaining": String(remaining),
        "x-ratelimit-reset": String(windowReset),
        "x-ratelimit-resource": "core",
      },
    });
  const answers = [
    answer(100, reset),
    answer(101, reset),
    answer(4999, reset - 3_600),
    answer(4998, reset + 3_600),
  ];
  globalThis.fetch = vi.fn(async () =>
    answers.shift()!,
  ) as unknown as typeof fetch;
  const read = () => githubRequest(config("ghp_order"), "POST", "/x");

  await read();
  await read();
  expect(githubRateLimit(config("ghp_order"))?.remaining).toBe(100);
  await read(); // a late answer from the previous window
  expect(githubRateLimit(config("ghp_order"))?.remaining).toBe(100);
  await read(); // the next window replaces it
  expect(githubRateLimit(config("ghp_order"))?.remaining).toBe(4998);
});

// A merge answering 409 carries the id of the request already running, which
// the caller follows; only the statuses a caller names come back, and even
// they are never cached.
test("an accepted error status returns its body; any other still throws", async () => {
  const fetchMock = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ uuid: "req-1", message: "in progress" }), {
        status: 409,
        headers: { etag: '"v1"' },
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const accepted = await githubRequest<{ uuid?: string }>(
    config("ghp_accept"),
    "GET",
    "/pulls/7/merge-async/req-1",
    { acceptStatuses: [409] },
  );
  expect(accepted.status).toBe(409);
  expect(accepted.data.uuid).toBe("req-1");
  await githubRequest(
    config("ghp_accept"),
    "GET",
    "/pulls/7/merge-async/req-1",
    {
      acceptStatuses: [409],
    },
  );
  expect(headerOf(fetchMock.mock.calls[1]![1], "If-None-Match")).toBe(
    undefined,
  );
  await expect(
    githubRequest(config("ghp_accept"), "GET", "/pulls/7/merge-async/req-1"),
  ).rejects.toThrow(/HTTP 409/);
  await expect(
    githubRequest(config("ghp_accept"), "PUT", "/pulls/7/merge-async", {
      acceptStatuses: [404],
    }),
  ).rejects.toThrow(/HTTP 409/);
});

/* ------------------------- the gateway transport (V3) ------------------------- */

type Sent = GithubGatewayRequest & { signal?: AbortSignal | undefined };

/** A gateway whose answers `reply` makes, under `transport.login`'s login. */
function gateway(
  reply: (request: GithubGatewayRequest) => {
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
    login?: string;
  },
): { config: GithubGatewayConfig; sent: Sent[]; as(login: string): void } {
  const sent: Sent[] = [];
  let login = "octo-user";
  let last: string | null = null;
  const transport: GithubGatewayTransport = {
    get login() {
      return last;
    },
    async send(request, signal) {
      sent.push({ ...request, signal });
      const out = reply(request);
      last = out.login ?? login;
      return {
        status: out.status,
        headers: out.headers ?? {},
        body: out.body === undefined ? "" : JSON.stringify(out.body),
        login: last,
      };
    },
  };
  return {
    config: { gateway: transport, apiBaseUrl: "https://api.github.com" },
    sent,
    as(next) {
      login = next;
    },
  };
}

test("the gateway leg sends path and query apart, and follows an absolute Link as path and query", async () => {
  const { config, sent } = gateway((request) =>
    request.query.page === "2"
      ? { status: 200, body: [{ n: 2 }] }
      : {
          status: 200,
          body: [{ n: 1 }],
          headers: {
            link: '<https://api.github.com/repos/acme/web/pulls?state=open&page=2>; rel="next"',
          },
        },
  );
  const page = await githubPaginate<{ n: number }>(
    config,
    "/repos/acme/web/pulls",
    { query: { state: "open" }, maxItems: 5 },
  );
  expect(page.items).toEqual([{ n: 1 }, { n: 2 }]);
  expect(sent.map(({ method, path, query }) => [method, path, query])).toEqual([
    ["GET", "/repos/acme/web/pulls", { per_page: "5", state: "open" }],
    ["GET", "/repos/acme/web/pulls", { state: "open", page: "2" }],
  ]);
});

test("the gateway leg refuses a foreign origin and a non-default Accept before sending", async () => {
  const { config, sent } = gateway(() => ({ status: 200, body: {} }));
  await expect(
    githubRequest(config, "GET", "https://example.com/repos/acme/web"),
  ).rejects.toThrow(
    "The gateway forwards GitHub requests only to https://api.github.com.",
  );
  await expect(
    githubRequest(config, "GET", "/repos/acme/web/pulls/1", {
      accept: "application/vnd.github.diff",
    }),
  ).rejects.toThrow(
    "The gateway forwards GitHub requests only with the default Accept header.",
  );
  expect(sent).toHaveLength(0);
});

test("the gateway leg carries the body and the caller's signal, and ETags only on a GET", async () => {
  const { config, sent } = gateway(() => ({
    status: 200,
    body: { ok: true },
    headers: { etag: '"w1"' },
  }));
  const controller = new AbortController();
  await githubRequest(config, "POST", "/graphql", {
    body: { query: "query { viewer { login } }", variables: {} },
    signal: controller.signal,
  });
  await githubRequest(config, "POST", "/graphql", {
    body: { query: "query { viewer { login } }", variables: {} },
  });
  expect(sent[0]).toMatchObject({
    method: "POST",
    path: "/graphql",
    query: {},
    body: { query: "query { viewer { login } }", variables: {} },
  });
  expect(sent[0]!.signal).toBe(controller.signal);
  expect(sent.every((request) => request.ifNoneMatch === undefined)).toBe(true);
});

test("a 304 under the cached login answers from the cache; one under a changed login is asked again plainly", async () => {
  const gw = gateway((request) =>
    request.ifNoneMatch === '"v1"'
      ? { status: 304 }
      : { status: 200, body: { title: "fresh" }, headers: { etag: '"v1"' } },
  );
  const first = await githubRequest(
    gw.config,
    "GET",
    "/repos/acme/web/pulls/7",
  );
  const cached = await githubRequest(
    gw.config,
    "GET",
    "/repos/acme/web/pulls/7",
  );
  expect(cached.data).toEqual(first.data);
  expect(gw.sent).toHaveLength(2);
  expect(gw.sent[1]!.ifNoneMatch).toBe('"v1"');

  // The gateway's GitHub login changed between the two answers.
  gw.as("other-user");
  const again = await githubRequest(
    gw.config,
    "GET",
    "/repos/acme/web/pulls/7",
  );
  expect(gw.sent).toHaveLength(4);
  expect(gw.sent[2]!.ifNoneMatch).toBe('"v1"');
  expect(gw.sent[3]!.ifNoneMatch).toBeUndefined();
  expect(again.data).toEqual({ title: "fresh" });
  // Now cached under the new login: conditional again.
  await githubRequest(gw.config, "GET", "/repos/acme/web/pulls/7");
  expect(gw.sent[4]!.ifNoneMatch).toBe('"v1"');
});

test("the rate map and ETag cache are keyed by principal: a gateway login never shares a token's or another login's", async () => {
  const later = Math.floor(Date.now() / 1000) + 600;
  const gw = gateway(() => ({
    status: 200,
    body: {},
    headers: {
      etag: '"p1"',
      "x-ratelimit-remaining": "321",
      "x-ratelimit-reset": String(later),
      "x-ratelimit-resource": "core",
    },
  }));
  await githubRequest(gw.config, "GET", "/repos/acme/principal");
  expect(githubPrincipal(gw.config)).toBe("gateway:octo-user");
  expect(githubRateLimit(gw.config)?.remaining).toBe(321);
  expect(githubRateLimit(config("fake-pat-0001"))).toBeNull();

  gw.as("other-user");
  await githubRequest(gw.config, "GET", "/repos/acme/principal");
  expect(githubPrincipal(gw.config)).toBe("gateway:other-user");
  // The first call under the new login was sent conditionally (the old
  // login's ETag), answered 200, and is now keyed by the new login.
  expect(githubRateLimit(gw.config)?.remaining).toBe(321);

  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { etag: '"p1"' },
      }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await githubRequest(config("fake-pat-0001"), "GET", "/repos/acme/principal");
  // A token never inherits the gateway's cached entry for the same URL.
  const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
  expect(init).toBeDefined();
  expect(
    (init.headers as Record<string, string>)["If-None-Match"],
  ).toBeUndefined();
});

/* ----------------------- gateway `@me` (Task-1450 §1) ----------------------- */

test("gateway @me: GET /user through the transport, on first use with no prior answer, never conditional and never direct", async () => {
  const fetchMock = vi.fn(async () => {
    throw new Error("direct fetch");
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const gw = gateway(() => ({ status: 200, body: { login: "Octo-User" } }));
  expect(gw.config.gateway.login).toBeNull();
  expect(await resolveAuthenticatedLogin(gw.config)).toBe("Octo-User");
  expect(
    gw.sent.map((r) => [r.method, r.path, r.query, r.ifNoneMatch]),
  ).toEqual([["GET", "/user", {}, undefined]]);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the known login is bound to the exact token, and to a gateway config's latest answer", async () => {
  const fetchMock = vi.fn(async () => {
    throw new Error("no request expected");
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const alice = config("known-login-token-a");
  const bob = config("known-login-token-b");
  expect(knownGithubLogin(alice)).toBeNull();
  rememberGithubLogin(alice, "alice");
  expect(knownGithubLogin(alice)).toBe("alice");
  // The same answer saves a later `/user`.
  expect(await resolveAuthenticatedLogin(alice)).toBe("alice");
  // A replaced token proves nothing about who it acts as.
  expect(knownGithubLogin(bob)).toBeNull();
  // Neither does a stateless one, nor is it kept.
  const stateless: GithubTokenConfig = { ...alice, stateless: true };
  rememberGithubLogin(stateless, "mallory");
  expect(knownGithubLogin(stateless)).toBeNull();
  expect(knownGithubLogin(alice)).toBe("alice");
  expect(fetchMock).not.toHaveBeenCalled();

  let who = "octo-user";
  const gw = gateway(() => ({ status: 200, body: {}, login: who }));
  expect(knownGithubLogin(gw.config)).toBeNull();
  await githubRequest(gw.config, "GET", "/repos/acme/web");
  expect(knownGithubLogin(gw.config)).toBe("octo-user");
  who = "other-user";
  await githubRequest(gw.config, "GET", "/repos/acme/other");
  expect(knownGithubLogin(gw.config)).toBe("other-user");
  // A gateway config's login is its transport's, never one remembered here.
  rememberGithubLogin(gw.config, "mallory");
  expect(knownGithubLogin(gw.config)).toBe("other-user");
});

test("gateway @me is never cached: a login changed between two calls is the new one", async () => {
  let who = "octo-user";
  const gw = gateway(() => ({
    status: 200,
    body: { login: who },
    headers: { etag: '"u1"' },
    login: who,
  }));
  expect(await resolveAuthenticatedLogin(gw.config)).toBe("octo-user");
  who = "other-user";
  expect(await resolveAuthenticatedLogin(gw.config)).toBe("other-user");
  expect(gw.sent).toHaveLength(2);
  expect(gw.sent.every((r) => r.ifNoneMatch === undefined)).toBe(true);
});

test("gateway @me: a body login other than the answer's, a missing one, a non-2xx status, a broken body or a refusal is null", async () => {
  const cases: Array<() => { status: number; body?: unknown; login?: string }> =
    [
      () => ({ status: 200, body: { login: "someone-else" } }),
      () => ({ status: 200, body: {} }),
      () => ({ status: 200, body: { login: 7 } }),
      () => ({ status: 401, body: { login: "octo-user" } }),
      () => ({ status: 304 }),
    ];
  for (const reply of cases)
    expect(await resolveAuthenticatedLogin(gateway(reply).config)).toBeNull();
  const broken: GithubGatewayConfig = {
    apiBaseUrl: "https://api.github.com",
    gateway: {
      login: null,
      send: async () => ({
        status: 200,
        headers: {},
        body: "not json",
        login: "octo-user",
      }),
    },
  };
  expect(await resolveAuthenticatedLogin(broken)).toBeNull();
  const refused: GithubGatewayConfig = {
    apiBaseUrl: "https://api.github.com",
    gateway: {
      login: null,
      send: async () => {
        throw new Error("The gateway does not forward this GitHub request.");
      },
    },
  };
  expect(await resolveAuthenticatedLogin(refused)).toBeNull();
});

test("gateway @me sends with the PAT route's credential through its own transport", async () => {
  const seen: GithubGatewayRequest[] = [];
  const pat: GithubGatewayConfig = {
    apiBaseUrl: "https://api.github.com",
    credential: "pat",
    gateway: {
      login: null,
      send: async (request) => {
        // As `remoteGithub.ts`'s PAT transport adds it.
        seen.push({ ...request, credential: "pat" });
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ login: "octo-pat" }),
          login: "octo-pat",
        };
      },
    },
  };
  expect(await resolveAuthenticatedLogin(pat)).toBe("octo-pat");
  expect(seen.map((r) => [r.path, r.credential])).toEqual([["/user", "pat"]]);
});

test("nextLinked reads a next relation in every RFC 8288 form; nextUrl and ordinary paging are unchanged", async () => {
  const next = "https://api.github.com/x?page=2";
  const cases: [string | undefined, boolean, string | null][] = [
    [undefined, false, null],
    [`<${next}>; rel="next"`, true, next],
    [`<${next}>; rel=next`, true, null],
    [`<${next}>; type="application/json"; rel="next"`, true, null],
    [`<${next}>; rel="prev next"`, true, null],
    [`<${next}>; REL="NEXT"`, true, null],
    [`<${next}>; rel="next", <${next}>; rel="last"`, true, next],
    [`<${next}>; rel="prev", <${next}>; rel="first"`, false, null],
    [`<https://api.github.com/x?rel=next>; rel="last"`, false, null],
    [`<${next}>; rel="nextish"`, false, null],
  ];
  for (const [link, linked, url] of cases) {
    const { config } = gateway(() => ({
      status: 200,
      body: [],
      ...(link === undefined ? {} : { headers: { link } }),
    }));
    const res = await githubRequest(config, "GET", "/repos/acme/web/pulls");
    expect([link, res.nextLinked, res.nextUrl]).toEqual([link, linked, url]);
  }
});

test("a 304's live Link replaces the cached one, for this and every later revalidation; a 304 without one keeps the cached Link", async () => {
  const next = "https://api.github.com/x?page=2";
  let live: string | undefined;
  const gw = gateway((request) =>
    request.ifNoneMatch === '"l1"'
      ? { status: 304, ...(live ? { headers: { link: live } } : {}) }
      : { status: 200, body: { n: 1 }, headers: { etag: '"l1"' } },
  );
  const read = () => githubRequest(gw.config, "GET", "/repos/acme/web/links");
  expect((await read()).nextLinked).toBe(false);
  expect((await read()).nextLinked).toBe(false);
  live = `<${next}>; rel="next"`;
  const revalidated = await read();
  expect([revalidated.nextLinked, revalidated.nextUrl]).toEqual([true, next]);
  expect(revalidated.data).toEqual({ n: 1 });
  live = undefined;
  expect((await read()).nextLinked).toBe(true);
  live = `<${next}>; rel="prev"`;
  expect((await read()).nextLinked).toBe(false);
  expect(gw.sent.slice(1).every((r) => r.ifNoneMatch === '"l1"')).toBe(true);
});

test("answeredBy sees every answer's principal before its status or body: a refused error or broken answer rejects as an account change, its rate headers still kept; an accepted one is unchanged", async () => {
  const later = Math.floor(Date.now() / 1000) + 900;
  const rate = {
    "x-ratelimit-remaining": "77",
    "x-ratelimit-reset": String(later),
    "x-ratelimit-resource": "core",
  };
  for (const reply of [
    { status: 404, body: { message: "SENTINEL" } },
    { status: 403, body: { message: "SENTINEL" } },
    { status: 200, body: undefined },
  ]) {
    const seen: string[] = [];
    const gw = gateway(() => ({ ...reply, headers: rate, login: "mallory" }));
    const error = await githubRequest(gw.config, "GET", "/repos/acme/web/x", {
      answeredBy: (principal) => {
        seen.push(principal);
        return principal === "gateway:octo-user";
      },
    }).catch((err: unknown) => err);
    expect((error as Error).name).toBe("GithubPrincipalChanged");
    expect((error as Error).message).not.toContain("SENTINEL");
    expect(seen[0]).toBe("gateway:mallory");
    expect(gw.sent).toHaveLength(1);
    expect(githubRateLimit({ ...gw.config })?.remaining).toBe(77);
  }
  const gw = gateway(() => ({ status: 200, body: { ok: true } }));
  const res = await githubRequest(gw.config, "GET", "/repos/acme/web/y", {
    answeredBy: () => true,
  });
  expect(res.data).toEqual({ ok: true });
});

test("a guarded gateway 304 with nothing cached fails as HTTP 304 after one send; unguarded it is asked again plainly", async () => {
  const gw = gateway((request) =>
    gw.sent.length === 1
      ? { status: 304 }
      : { status: 200, body: { path: request.path } },
  );
  const error = await githubRequest(gw.config, "GET", "/repos/acme/web/g1", {
    dispatchGuard: () => undefined,
  }).catch((err: unknown) => err);
  expect((error as { status?: number }).status).toBe(304);
  expect(gw.sent).toHaveLength(1);

  const plain = gateway((request) =>
    plain.sent.length === 1
      ? { status: 304 }
      : { status: 200, body: { path: request.path } },
  );
  const res = await githubRequest(plain.config, "GET", "/repos/acme/web/g2");
  expect(res.data).toEqual({ path: "/repos/acme/web/g2" });
  expect(plain.sent).toHaveLength(2);
});

/* ------------------- overlapping conditional answers ------------------- */

type Scripted = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};

const NEXT_PAGE = '<https://api.github.com/x?page=2>; rel="next"';
const FIRST_PAGE = '<https://api.github.com/x?page=1>; rel="first"';
const full = (n: number, etag: string, link?: string): Scripted => ({
  status: 200,
  body: { n },
  headers: { etag, ...(link ? { link } : {}) },
});
const unchanged = (link?: string): Scripted => ({
  status: 304,
  headers: link ? { link } : {},
});

function opening(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

let overlapSeq = 0;

/**
 * One route, through a token's fetch or a gateway transport, whose answers
 * are scripted in send order; a step may wait to be released. `sent` holds
 * each request's validator.
 */
function overlapRoute(kind: "token" | "gateway") {
  const script: { reply: Scripted; wait?: Promise<void> }[] = [];
  const sent: (string | null)[] = [];
  const answerFor = async (validator: string | null) => {
    sent.push(validator);
    const step = script.shift();
    if (!step) throw new Error("unscripted request");
    await step.wait;
    return step.reply;
  };
  overlapSeq += 1;
  let routeConfig: GithubApiConfig;
  if (kind === "token") {
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const out = await answerFor(headerOf(init, "If-None-Match") ?? null);
      return new Response(
        out.status === 304 ? null : JSON.stringify(out.body ?? {}),
        { status: out.status, headers: out.headers ?? {} },
      );
    }) as typeof fetch;
    routeConfig = config(`fake-overlap-${overlapSeq}`);
  } else {
    const login = `overlap-${overlapSeq}`;
    const transport: GithubGatewayTransport = {
      get login() {
        return login;
      },
      async send(request) {
        const out = await answerFor(request.ifNoneMatch ?? null);
        return {
          status: out.status,
          headers: out.headers ?? {},
          body: out.status === 304 ? "" : JSON.stringify(out.body ?? {}),
          login,
        };
      },
    };
    routeConfig = { gateway: transport, apiBaseUrl: "https://api.github.com" };
  }
  return {
    sent,
    /** Scripts the next answer; `held` keeps it until opened. */
    next(reply: Scripted, held?: { wait: Promise<void> }) {
      script.push({ reply, ...(held ? { wait: held.wait } : {}) });
    },
    read: (path = "/repos/acme/web/overlap") =>
      githubRequest(routeConfig, "GET", path),
  };
}

test.each(["token", "gateway"] as const)(
  "%s: a revalidation that overlapped a newer 304 naming a next page cannot clear it with its headerless 304; it answers paged too, and only a later revalidation replaces the Link",
  async (kind) => {
    const route = overlapRoute(kind);
    route.next(full(1, '"a"'));
    expect((await route.read()).nextLinked).toBe(false);
    const held = opening();
    route.next(unchanged(), held);
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(2));
    route.next(unchanged(NEXT_PAGE));
    expect((await route.read()).nextLinked).toBe(true);
    held.open();
    const old = await older;
    expect([old.nextLinked, old.data]).toEqual([true, { n: 1 }]);
    route.next(unchanged());
    expect((await route.read()).nextLinked).toBe(true);
    route.next(unchanged(FIRST_PAGE));
    expect((await route.read()).nextLinked).toBe(false);
    expect(route.sent.slice(1).every((v) => v === '"a"')).toBe(true);
  },
);

test.each(
  (["token", "gateway"] as const).flatMap((kind) =>
    (["next lands first", "next lands last"] as const).map(
      (order) => [kind, order] as const,
    ),
  ),
)(
  "%s: of two simultaneous revalidations whose live Links differ, the one naming a next page holds whichever lands last (%s)",
  async (kind, order) => {
    const route = overlapRoute(kind);
    route.next(full(1, '"a"'));
    await route.read();
    const paged = opening();
    const first = opening();
    route.next(unchanged(NEXT_PAGE), paged);
    route.next(unchanged(FIRST_PAGE), first);
    const both = [route.read(), route.read()];
    await vi.waitFor(() => expect(route.sent).toHaveLength(3));
    const [early, late] =
      order === "next lands first" ? [paged, first] : [first, paged];
    early.open();
    await (order === "next lands first" ? both[0] : both[1]);
    late.open();
    const answers = await Promise.all(both);
    expect(answers[0]!.nextLinked).toBe(true);
    expect(answers[1]!.nextLinked).toBe(order === "next lands first");
    route.next(unchanged());
    expect((await route.read()).nextLinked).toBe(true);
  },
);

test.each(["token", "gateway"] as const)(
  "%s: a 304 landing after its entry was replaced under another ETag answers from what it validated, never mixed with the replacement, and does not bring it back",
  async (kind) => {
    const route = overlapRoute(kind);
    route.next(full(1, '"a"'));
    await route.read();
    const held = opening();
    route.next(unchanged(), held);
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(2));
    route.next(full(2, '"b"', NEXT_PAGE));
    expect((await route.read()).nextLinked).toBe(true);
    held.open();
    const old = await older;
    expect([old.data, old.nextLinked]).toEqual([{ n: 1 }, false]);
    route.next(unchanged());
    const later = await route.read();
    expect([later.data, later.nextLinked]).toEqual([{ n: 2 }, true]);
    expect(route.sent.at(-1)).toBe('"b"');
  },
);

test.each(["token", "gateway"] as const)(
  "%s: a 304 landing after its entry was evicted answers from what it validated and does not bring it back",
  async (kind) => {
    const route = overlapRoute(kind);
    route.next(full(1, '"a"', NEXT_PAGE));
    await route.read();
    const held = opening();
    route.next(unchanged(), held);
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(2));
    for (let i = 0; i < 256; i += 1) {
      route.next(full(i, `"f${i}"`));
      await route.read(`/repos/acme/web/fill/${i}`);
    }
    held.open();
    const old = await older;
    expect([old.data, old.nextLinked]).toEqual([{ n: 1 }, true]);
    route.next(full(3, '"c"'));
    expect((await route.read()).data).toEqual({ n: 3 });
    expect(route.sent.at(-1)).toBe(null);
  },
);

test.each(["token", "gateway"] as const)(
  "%s: an older full answer for the same ETag, landing after a newer 304 named a next page, cannot clear it",
  async (kind) => {
    const route = overlapRoute(kind);
    const held = opening();
    route.next(full(1, '"a"'), held);
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(1));
    route.next(full(1, '"a"'));
    await route.read();
    route.next(unchanged(NEXT_PAGE));
    expect((await route.read()).nextLinked).toBe(true);
    held.open();
    expect((await older).nextLinked).toBe(true);
    route.next(unchanged());
    expect((await route.read()).nextLinked).toBe(true);
    // Serial full answers still replace the entry as before.
    route.next(full(1, '"a"'));
    expect((await route.read()).nextLinked).toBe(false);
    route.next(unchanged());
    expect((await route.read()).nextLinked).toBe(false);
  },
);

test.each(
  (["token", "gateway"] as const).flatMap((kind) =>
    (["cold", "primed"] as const).map((start) => [kind, start] as const),
  ),
)(
  "%s (%s): a full answer overtaken by another ETag's full answer answers its own caller but leaves the newer entry, whose validator is sent next",
  async (kind, start) => {
    const route = overlapRoute(kind);
    if (start === "primed") {
      route.next(full(0, '"z"'));
      await route.read();
    }
    const held = opening();
    route.next(full(1, '"a"'), held);
    const older = route.read();
    await vi.waitFor(() =>
      expect(route.sent).toHaveLength(start === "primed" ? 2 : 1),
    );
    route.next(full(2, '"b"', NEXT_PAGE));
    expect((await route.read()).nextLinked).toBe(true);
    held.open();
    const old = await older;
    expect([old.data, old.nextLinked]).toEqual([{ n: 1 }, false]);
    route.next(unchanged());
    const later = await route.read();
    expect(route.sent.at(-1)).toBe('"b"');
    expect([later.data, later.nextLinked]).toEqual([{ n: 2 }, true]);
  },
);

test.each(
  (["token", "gateway"] as const).flatMap((kind) =>
    (["no ETag", "too large to cache"] as const).map(
      (answer) => [kind, answer] as const,
    ),
  ),
)(
  "%s: an overtaken full answer with %s does not delete the newer entry",
  async (kind, answer) => {
    const route = overlapRoute(kind);
    route.next(full(0, '"z"'));
    await route.read();
    const held = opening();
    route.next(
      answer === "no ETag"
        ? { status: 200, body: { n: 1 } }
        : {
            status: 200,
            body: { s: "x".repeat(300_000) },
            headers: { etag: '"a"' },
          },
      held,
    );
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(2));
    route.next(full(2, '"b"', NEXT_PAGE));
    await route.read();
    held.open();
    await older;
    route.next(full(2, '"b"', NEXT_PAGE));
    await route.read();
    expect(route.sent.at(-1)).toBe('"b"');
  },
);

test.each(["token", "gateway"] as const)(
  "%s: a delayed full answer whose slot was evicted meanwhile fills it, and serial full answers still replace an entry",
  async (kind) => {
    const route = overlapRoute(kind);
    const held = opening();
    route.next(full(1, '"a"'), held);
    const older = route.read();
    await vi.waitFor(() => expect(route.sent).toHaveLength(1));
    route.next(full(2, '"b"'));
    await route.read();
    for (let i = 0; i < 256; i += 1) {
      route.next(full(i, `"e${i}"`));
      await route.read(`/repos/acme/web/evict/${i}`);
    }
    held.open();
    await older;
    route.next(full(3, '"c"'));
    await route.read();
    expect(route.sent.at(-1)).toBe('"a"');
    route.next(unchanged());
    expect((await route.read()).data).toEqual({ n: 3 });
    expect(route.sent.at(-1)).toBe('"c"');
  },
);

test("gateway: an answer under a login other than the one asked proves no overlap; it fills the cache as before", async () => {
  const sent: (string | null)[] = [];
  let login: string | null = null;
  const transport: GithubGatewayTransport = {
    get login() {
      return login;
    },
    async send(request) {
      sent.push(request.ifNoneMatch ?? null);
      login = "discovered";
      return request.ifNoneMatch === '"a"'
        ? { status: 304, headers: {}, body: "", login }
        : {
            status: 200,
            headers: { etag: '"a"' },
            body: JSON.stringify({ n: 1 }),
            login,
          };
    },
  };
  const gw = { gateway: transport, apiBaseUrl: "https://api.github.com" };
  await githubRequest(gw, "GET", "/repos/acme/web/discover");
  const again = await githubRequest(gw, "GET", "/repos/acme/web/discover");
  expect(sent).toEqual([null, '"a"']);
  expect(again.data).toEqual({ n: 1 });
});

/**
 * One route whose fake GitHub answers `answer`, or `304` when the request
 * carries `answer`'s own ETag. `sent` holds each request's validator.
 */
function validatorRoute(kind: "token" | "gateway") {
  const route = {
    answer: { status: 200, body: {} as unknown, etag: '"0"' },
    sent: [] as (string | null)[],
    read: () => githubRequest(routeConfig, "GET", "/repos/acme/web/partial"),
  };
  const reply = (validator: string | null) => {
    route.sent.push(validator);
    const { status, body, etag } = route.answer;
    return validator === etag
      ? { status: 304, headers: {}, text: "" }
      : { status, headers: { etag }, text: JSON.stringify(body) };
  };
  overlapSeq += 1;
  let routeConfig: GithubApiConfig;
  if (kind === "token") {
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const out = reply(headerOf(init, "If-None-Match") ?? null);
      return new Response(out.status === 304 ? null : out.text, {
        status: out.status,
        headers: out.headers,
      });
    }) as typeof fetch;
    routeConfig = config(`fake-partial-${overlapSeq}`);
  } else {
    const login = `partial-${overlapSeq}`;
    const transport: GithubGatewayTransport = {
      get login() {
        return login;
      },
      async send(request) {
        const out = reply(request.ifNoneMatch ?? null);
        return {
          status: out.status,
          headers: out.headers,
          body: out.text,
          login,
        };
      },
    };
    routeConfig = { gateway: transport, apiBaseUrl: "https://api.github.com" };
  }
  return route;
}

test.each(["token", "gateway"] as const)(
  "%s: only a 200 is kept to revalidate: a later 304 never serves a 206 body as a 200, and a 206 replacing a kept 200 leaves nothing to revalidate",
  async (kind) => {
    const route = validatorRoute(kind);
    route.answer = { status: 206, body: { part: 1 }, etag: '"p1"' };
    expect((await route.read()).status).toBe(206);
    const again = await route.read();
    expect([again.status, again.data]).toEqual([206, { part: 1 }]);
    expect(route.sent).toEqual([null, null]);

    // A 200 is still kept, and its 304 still answers from it as a 200.
    route.answer = { status: 200, body: { whole: 1 }, etag: '"w1"' };
    expect((await route.read()).data).toEqual({ whole: 1 });
    const revalidated = await route.read();
    expect([revalidated.status, revalidated.data]).toEqual([200, { whole: 1 }]);
    expect(route.sent.slice(2)).toEqual([null, '"w1"']);

    // A partial answer to that revalidation replaces the kept 200.
    route.answer = { status: 206, body: { part: 2 }, etag: '"p2"' };
    expect((await route.read()).status).toBe(206);
    const after = await route.read();
    expect([after.status, after.data]).toEqual([206, { part: 2 }]);
    expect(route.sent.slice(4)).toEqual(['"w1"', null]);
  },
);
