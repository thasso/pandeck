import { afterEach, expect, test, vi } from "vitest";
import {
  githubPaginate,
  githubPrincipal,
  githubRateLimit,
  githubRequest,
  resolveAuthenticatedLogin,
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
