import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// Mutable holder so tests can flip the "configured" state of the Context7 key.
const c7 = vi.hoisted(() => ({ key: "ctx7sk-test-key", gateway: false }));
vi.mock("../../context7Settings.ts", () => ({
  CONTEXT7_API_BASE: "https://context7.com/api/v2",
  getContext7ToolConfig() {
    if (c7.gateway) return { gateway: true };
    if (!c7.key)
      throw new Error(
        "Context7 is not configured: add a Context7 API key in Settings → Context7.",
      );
    return { apiKey: c7.key };
  },
}));

import {
  context7GetDocsTool,
  context7ResolveLibraryTool,
} from "./context7Tools.ts";
import {
  installRemoteKeyedApiPort,
  type KeyedAnswer,
  type KeyedRequest,
} from "../../remoteKeyedApi.ts";

const originalFetch = globalThis.fetch;
let uninstall = () => {};
beforeEach(() => {
  c7.key = "ctx7sk-test-key";
  c7.gateway = false;
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const context = {
  toolCallId: "c7-test",
  session: {
    sessionId: "s",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
};

function json(payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function parse(result: {
  content: Array<{ type: string; text?: string }>;
}): any {
  const block = result.content[0]!;
  return JSON.parse(block.type === "text" ? block.text! : "{}");
}

test("context7_resolve_library throws a clear error when not configured", async () => {
  c7.key = "";
  globalThis.fetch = vi.fn(async () => {
    throw new Error("should not be called");
  }) as typeof fetch;
  await expect(
    context7ResolveLibraryTool.execute({ libraryName: "react" }, context),
  ).rejects.toThrow(/not configured/i);
});

test("context7_resolve_library sends the bearer token and returns compact candidates", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        ...(init !== undefined ? { init } : {}),
      });
      return json({
        results: [
          {
            id: "/vercel/next.js",
            title: "Next.js",
            description: "React framework",
            trustScore: 9.5,
            totalSnippets: 1200,
          },
          { id: "", title: "junk with no id" },
        ],
      });
    },
  ) as typeof fetch;

  const result = await context7ResolveLibraryTool.execute(
    { libraryName: "next.js", query: "routing" },
    context,
  );
  const payload = parse(result);

  assert.equal(payload.count, 1); // the id-less result is dropped
  assert.equal(payload.results[0].id, "/vercel/next.js");
  assert.equal(payload.results[0].trustScore, 9.5);

  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/api/v2/libs/search");
  assert.equal(url.searchParams.get("libraryName"), "next.js");
  assert.equal(url.searchParams.get("query"), "routing");
  assert.equal(
    (calls[0]!.init!.headers as Record<string, string>).Authorization,
    "Bearer ctx7sk-test-key",
  );
});

test("context7_get_docs formats code + info snippets into Markdown and truncates", async () => {
  globalThis.fetch = vi.fn(async () =>
    json({
      infoSnippets: [{ content: "Next.js App Router overview." }],
      codeSnippets: [
        {
          codeTitle: "Define a page",
          codeLanguage: "tsx",
          codeList: [{ code: "export default function Page() {}" }],
        },
      ],
    }),
  ) as typeof fetch;

  const result = await context7GetDocsTool.execute(
    { libraryId: "/vercel/next.js", query: "app router" },
    context,
  );
  const payload = parse(result);

  assert.equal(payload.libraryId, "/vercel/next.js");
  assert.match(payload.content, /App Router overview/);
  assert.match(payload.content, /### Define a page/);
  assert.match(payload.content, /```tsx/);
  assert.equal(payload.truncated, false);
});

test("context7_get_docs passes through a plain-text response", async () => {
  globalThis.fetch = vi.fn(
    async () =>
      new Response("PLAIN TEXT DOCS", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }),
  ) as typeof fetch;

  const result = await context7GetDocsTool.execute(
    { libraryId: "/vercel/next.js", query: "x", maxChars: 5 },
    context,
  );
  const payload = parse(result);

  assert.equal(payload.content, "PLAIN");
  assert.equal(payload.truncated, true);
});

test("context7_get_docs requires both a libraryId and a query", async () => {
  globalThis.fetch = vi.fn() as unknown as typeof fetch;
  await expect(
    context7GetDocsTool.execute({ libraryId: "", query: "x" }, context),
  ).rejects.toThrow(/libraryId/i);
  await expect(
    context7GetDocsTool.execute({ libraryId: "/a/b", query: "" }, context),
  ).rejects.toThrow(/query/i);
});

// --- client mode (Task-1609) ------------------------------------------------

/** Client mode: the port answers `answer`; returns the requests it saw. */
function gatewayMode(
  answer: (request: KeyedRequest) => KeyedAnswer,
): KeyedRequest[] {
  c7.gateway = true;
  const seen: KeyedRequest[] = [];
  uninstall = installRemoteKeyedApiPort({
    state: () => "ready",
    call: async (request) => {
      seen.push(request);
      return answer(request);
    },
  });
  return seen;
}

test("client mode: both tools send the URL's query through the gateway, never fetch, and answer as directly", async () => {
  const resolveBody = {
    results: [
      { id: "/vercel/next.js", title: "Next.js", trustScore: 9.5 },
      { id: "", title: "junk with no id" },
    ],
  };
  const docsBody = {
    infoSnippets: [{ content: "Next.js App Router overview." }],
    codeSnippets: [
      {
        codeTitle: "Define a page",
        codeLanguage: "tsx",
        codeList: [{ code: "export default function Page() {}" }],
      },
    ],
  };
  // The direct path's answers, for comparison.
  globalThis.fetch = vi.fn(async (input: string | URL | Request) =>
    json(String(input).includes("/libs/search") ? resolveBody : docsBody),
  ) as typeof fetch;
  const directResolve = await context7ResolveLibraryTool.execute(
    { libraryName: "next.js", query: "routing" },
    context,
  );
  const directDocs = await context7GetDocsTool.execute(
    { libraryId: "/vercel/next.js", query: "app router" },
    context,
  );

  const fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const seen = gatewayMode((request) => ({
    ok: true,
    body: JSON.stringify(
      request.route === "libs.search" ? resolveBody : docsBody,
    ),
  }));
  expect(
    await context7ResolveLibraryTool.execute(
      { libraryName: "next.js", query: "routing" },
      context,
    ),
  ).toEqual(directResolve);
  expect(
    await context7GetDocsTool.execute(
      { libraryId: "/vercel/next.js", query: "app router" },
      context,
    ),
  ).toEqual(directDocs);
  // Without a query, the URL has none, and neither has the request.
  await context7ResolveLibraryTool.execute({ libraryName: "react" }, context);
  expect(seen).toEqual([
    {
      service: "context7",
      route: "libs.search",
      query: { libraryName: "next.js", query: "routing" },
    },
    {
      service: "context7",
      route: "context",
      query: {
        libraryId: "/vercel/next.js",
        query: "app router",
        type: "json",
      },
    },
    {
      service: "context7",
      route: "libs.search",
      query: { libraryName: "react" },
    },
  ]);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("client mode: free text with newline, tab and 3,000 characters reaches the gateway as it reaches the URL", async () => {
  const urls: URL[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    urls.push(new URL(String(input)));
    return json({ results: [] });
  }) as typeof fetch;
  const libraryName = `lib ${"x".repeat(2_996)}`;
  const query = "routing\ncache\tinvalidation";
  await context7ResolveLibraryTool.execute({ libraryName }, context);
  await context7GetDocsTool.execute(
    { libraryId: "/vercel/next.js", query },
    context,
  );
  const seen = gatewayMode(() => ({ ok: true, body: '{"results":[]}' }));
  await context7ResolveLibraryTool.execute({ libraryName }, context);
  await context7GetDocsTool.execute(
    { libraryId: "/vercel/next.js", query },
    context,
  );
  expect(libraryName).toHaveLength(3_000);
  expect(seen[0]!.query.libraryName).toBe(
    urls[0]!.searchParams.get("libraryName"),
  );
  expect(seen[0]!.query.libraryName).toBe(libraryName);
  expect(seen[1]!.query.query).toBe(urls[1]!.searchParams.get("query"));
  expect(seen[1]!.query.query).toBe(query);
});

test("client mode: a gateway failure is the port's fixed text, with the status and no upstream body", async () => {
  globalThis.fetch = vi.fn() as unknown as typeof fetch;
  gatewayMode(() => ({ ok: false, code: "upstream_http", status: 429 }));
  await expect(
    context7ResolveLibraryTool.execute({ libraryName: "react" }, context),
  ).rejects.toThrow("Context7 request failed (HTTP 429) at the gateway.");
  uninstall();
  gatewayMode(() => ({ ok: false, code: "key_not_connected" }));
  await expect(
    context7GetDocsTool.execute({ libraryId: "/a/b", query: "q" }, context),
  ).rejects.toThrow(
    "Context7 is not connected at the gateway; add your API key on the gateway's page.",
  );
});
