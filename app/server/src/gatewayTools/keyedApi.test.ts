import { afterEach, expect, it, vi } from "vitest";
import {
  KEYED_API_MAX_ANSWER_BYTES,
  decodeKeyedApiAnswer,
} from "../gateway/clientMethods.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import {
  createKeyedApi,
  type KeyedApiCaller,
  type KeyedApiRequest,
} from "./keyedApi.ts";

const FAKE_KEY = "fake-keyed-api-key-sentinel";
const record = JSON.stringify({ token: FAKE_KEY, addedAt: 1_900_000_000_000 });
const resolve: KeyedApiRequest = {
  service: "context7",
  route: "libs.search",
  query: { libraryName: "react", query: "hooks" },
};
const docs: KeyedApiRequest = {
  service: "context7",
  route: "context",
  query: { libraryId: "/facebook/react", query: "state", type: "json" },
};
const search: KeyedApiRequest = {
  service: "brave",
  route: "web.search",
  query: { q: "nixos", count: "5" },
};

function caller(
  outcome: Awaited<ReturnType<KeyedApiCaller["key"]>> = {
    ok: true,
    credential: record,
  },
): KeyedApiCaller & { key: ReturnType<typeof vi.fn> } {
  return { clientId: "client", key: vi.fn(async () => outcome) };
}

/** The one fetch call's URL and init. */
function fetched(fetch: ReturnType<typeof vi.fn>): {
  url: URL;
  init: RequestInit;
} {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
  return { url: new URL(String(url)), init };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("refuses unknown routes, extra or missing keys and unfixed values before the vault or the network", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createKeyedApi(() => {});
  const c = caller();
  for (const request of [
    { ...resolve, route: "libs.other" },
    { ...resolve, route: "web.search" },
    { ...search, route: "libs.search" },
    { ...resolve, service: "other" as "brave" },
    { ...resolve, route: "__proto__" },
    { ...resolve, query: { ...resolve.query, extra: "x" } },
    { ...resolve, query: { query: "hooks" } },
    { ...docs, query: { libraryId: "/a/b", type: "json" } },
    { ...docs, query: { ...docs.query, type: "txt" } },
    { ...search, query: { q: "x", count: "0" } },
    { ...search, query: { q: "x", count: "11" } },
    { ...search, query: { q: "x", count: "05" } },
    { ...search, query: { count: "5" } },
  ])
    expect(await api(request, c)).toEqual({
      ok: false,
      code: "keyed_not_allowed",
    });
  expect(c.key).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("forwards each route to its fixed origin with the host-built key header", async () => {
  for (const [request, origin, path, header] of [
    [resolve, "https://context7.com", "/api/v2/libs/search", "authorization"],
    [docs, "https://context7.com", "/api/v2/context", "authorization"],
    [
      search,
      "https://api.search.brave.com",
      "/res/v1/web/search",
      "x-subscription-token",
    ],
  ] as const) {
    const fetch = vi.fn(async () => new Response('{"results":[]}'));
    vi.stubGlobal("fetch", fetch);
    const api = createKeyedApi(() => {});
    expect(await api(request, caller())).toEqual({
      ok: true,
      body: '{"results":[]}',
    });
    const { url, init } = fetched(fetch);
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe(path);
    expect(Object.fromEntries(url.searchParams)).toEqual(request.query);
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    expect(headers.get(header)).toBe(
      header === "authorization" ? `Bearer ${FAKE_KEY}` : FAKE_KEY,
    );
    expect(headers.get("accept")).toBe("application/json");
  }
});

it("scrubs Context7 and Brave success bodies against the service key", async () => {
  for (const request of [resolve, search]) {
    const token = syntheticEchoSecret(request.service);
    const forms = oracleForms({ accessToken: token });
    vi.stubGlobal("fetch", async () => new Response(forms.join("~")));
    const c = caller({
      ok: true,
      credential: JSON.stringify({ token, addedAt: 1 }),
    });
    const got = decodeKeyedApiAnswer({
      json: await createKeyedApi(() => {})(request, c),
    });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(hasEcho(got.body, token)).toBe(false);
    expect(got.body === forms.map(() => "[redacted]").join("~")).toBe(true);
  }
});

it("uses the real keyed decoder cap after growth and fails closed on a marker collision", async () => {
  const log = vi.fn<(line: string) => void>();
  const call = createKeyedApi(log);
  const c = caller({
    ok: true,
    credential: JSON.stringify({ token: "7", addedAt: 1 }),
  });
  vi.stubGlobal(
    "fetch",
    async () => new Response(echoGrowth(KEYED_API_MAX_ANSWER_BYTES)),
  );
  const got = decodeKeyedApiAnswer({ json: await call(resolve, c) });
  expect(got.ok).toBe(true);
  if (got.ok) {
    expect(got.body.length).toBe(KEYED_API_MAX_ANSWER_BYTES);
    expect(hasEcho(got.body, "7")).toBe(false);
  }
  vi.stubGlobal(
    "fetch",
    async () => new Response(echoGrowth(KEYED_API_MAX_ANSWER_BYTES + 1)),
  );
  const large = await call(resolve, c);
  expect(!large.ok && large.code).toBe("result_too_large");
  const token = "redact";
  vi.stubGlobal("fetch", async () => new Response(token));
  const unsafe = await call(
    search,
    caller({ ok: true, credential: JSON.stringify({ token, addedAt: 1 }) }),
  );
  expect(!unsafe.ok && unsafe.code).toBe("failed");
  expect(log.mock.lastCall?.[0].includes("credential_echo")).toBe(true);
  expect(log.mock.calls.some(([line]) => hasEcho(line, token))).toBe(false);
}, 30_000);

it("admits free-text values with newline, tab and 10,000 characters unchanged", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const api = createKeyedApi(() => {});
  const long = "routing\ncache\tinvalidation ".repeat(400).slice(0, 10_000);
  const request = { ...docs, query: { ...docs.query, query: long } };
  expect((await api(request, caller())).ok).toBe(true);
  const { url } = fetched(fetch);
  expect(url.searchParams.get("query")).toBe(long);
  expect(url.search).toContain("%0A");
  expect(url.search).toContain("%09");
});

it("maps the vault's outcomes and an undecodable record without fetching", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createKeyedApi(() => {});
  for (const [outcome, code] of [
    [{ ok: false, absent: true }, "key_not_connected"],
    [{ ok: false, rejected: true }, "key_rejected"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
    [{ ok: true, credential: "not json" }, "key_not_connected"],
    [
      { ok: true, credential: JSON.stringify({ token: "a b" }) },
      "key_not_connected",
    ],
  ] as const)
    expect(await api(resolve, caller(outcome))).toEqual({ ok: false, code });
  expect(fetch).not.toHaveBeenCalled();
});

it("answers fixed codes with the status only, never upstream text, and never follows a redirect", async () => {
  const log = vi.fn();
  const api = createKeyedApi(log);
  for (const [status, answer] of [
    [401, { ok: false, code: "key_rejected" }],
    [403, { ok: false, code: "key_rejected" }],
    [429, { ok: false, code: "upstream_http", status: 429 }],
    [500, { ok: false, code: "upstream_http", status: 500 }],
    [302, { ok: false, code: "failed" }],
  ] as const) {
    const fetch = vi.fn(
      async () =>
        new Response("SENSITIVE-MARKER", {
          status,
          headers:
            status === 302 ? { Location: "https://elsewhere.test/" } : {},
        }),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await api(search, caller())).toEqual(answer);
    expect(fetch).toHaveBeenCalledTimes(1);
  }
  // A redirect fetch refuses (redirect: "error") is a plain failure.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("redirect");
    }),
  );
  expect(await api(search, caller())).toEqual({ ok: false, code: "failed" });
  const logged = JSON.stringify(log.mock.calls);
  expect(logged).not.toContain("SENSITIVE-MARKER");
  expect(logged).not.toContain(FAKE_KEY);
  expect(logged).not.toContain("nixos");
  expect(logged).toContain("keyed.api: brave/web.search upstream_http 429");
});

it("logs service, route, code and time only, never a key or a query value", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}")),
  );
  const log = vi.fn();
  const api = createKeyedApi(log);
  await api(docs, caller());
  await api({ ...docs, route: "secret-route-value" }, caller());
  const lines = log.mock.calls.map(([line]) => String(line));
  expect(lines[0]).toMatch(/^keyed\.api: context7\/context 200 \d+ms$/);
  expect(lines[1]).toBe("keyed.api: context7 unknown keyed_not_allowed 0ms");
  for (const line of lines)
    for (const secret of [FAKE_KEY, "/facebook/react", "state", "secret-route"])
      expect(line).not.toContain(secret);
});

it("refuses an answer past 4 MiB while reading it", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(chunk);
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body)),
  );
  const api = createKeyedApi(() => {});
  expect(await api(resolve, caller())).toEqual({
    ok: false,
    code: "result_too_large",
  });
  expect(pulled).toBeLessThan(8);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("a".repeat(4 * 1024 * 1024))),
  );
  expect((await api(resolve, caller())).ok).toBe(true);
});

it("holds eight slots per client until settlement, not until the fetch completes", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}")),
  );
  const api = createKeyedApi(() => {});
  const c = caller();
  const settlements: Array<() => void> = [];
  c.onSettled = (fn) => settlements.push(fn);
  for (let i = 0; i < 8; i++) expect((await api(resolve, c)).ok).toBe(true);
  // Every fetch has completed; the answers have not left the edge.
  expect(await api(resolve, c)).toEqual({ ok: false, code: "keyed_busy" });
  expect(c.key).toHaveBeenCalledTimes(8);
  const other = { ...caller(), clientId: "other-client" };
  expect((await api(resolve, other)).ok).toBe(true);
  settlements.shift()!();
  expect((await api(resolve, c)).ok).toBe(true);
  for (const settle of settlements) settle();
});

it("answers timeout at the deadline and cancelled on the caller's abort", async () => {
  const hanging = vi.fn(
    (_url: URL, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      }),
  );
  vi.stubGlobal("fetch", hanging);
  expect(await createKeyedApi(() => {}, 20)(resolve, caller())).toEqual({
    ok: false,
    code: "timeout",
  });
  const controller = new AbortController();
  const c = { ...caller(), signal: controller.signal };
  const pending = createKeyedApi(() => {})(resolve, c);
  setTimeout(() => controller.abort(), 10);
  expect(await pending).toEqual({ ok: false, code: "cancelled" });
  // An abort while the vault is asked: no fetch at all.
  hanging.mockClear();
  const slow = new AbortController();
  const waiting = createKeyedApi(() => {})(resolve, {
    clientId: "client",
    signal: slow.signal,
    key: () => new Promise(() => {}),
  });
  slow.abort();
  expect(await waiting).toEqual({ ok: false, code: "cancelled" });
  expect(hanging).not.toHaveBeenCalled();
});
