import { afterEach, expect, it, vi } from "vitest";
import { decodeJiraApiAnswer } from "../gateway/clientMethods.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import { createJiraApi, type JiraApiRequest } from "./jiraApi.ts";
import type { ToolCaller } from "./host.ts";
const request: JiraApiRequest = {
  site: "a.atlassian.net",
  method: "GET",
  path: "/rest/api/3/myself",
};
function caller(
  site = request.site,
  oauth = false,
  token = "t",
): Omit<ToolCaller, "exposed"> {
  return {
    clientId: "client",
    credential: vi.fn(async () => ({
      ok: true as const,
      credential: JSON.stringify(
        oauth
          ? {
              site,
              kind: "atlassian-oauth",
              cloudId: "12345678-1234-1234-1234-123456789abc",
              accessToken: token,
            }
          : {
              site,
              email: "test@example.org",
              token,
            },
      ),
    })),
  };
}
afterEach(() => vi.unstubAllGlobals());
it("refuses routes and other-site credentials before fetch", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  const c = caller();
  expect(
    await api({ ...request, path: "/rest/api/3/issue/A-1/../x" }, c),
  ).toEqual({ ok: false, code: "jira_not_allowed" });
  expect(c.credential).not.toHaveBeenCalled();
  expect(await api(request, caller("b.atlassian.net"))).toEqual({
    ok: false,
    code: "jira_other_site",
  });
  expect(await api(request, caller("b.atlassian.net", true))).toEqual({
    ok: false,
    code: "jira_other_site",
  });
  expect(fetch).not.toHaveBeenCalled();
});
it("maps credential failures without fetching", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  for (const [outcome, code] of [
    [{ ok: false, absent: true }, "jira_not_connected"],
    [{ ok: false, rejected: true }, "jira_rejected"],
    [{ ok: false, locked: true }, "jira_vault_unavailable"],
    [{ ok: false, unavailable: true }, "jira_vault_unavailable"],
    [{ ok: true, credential: "invalid" }, "jira_rejected"],
  ] as const) {
    expect(
      await api(request, {
        clientId: "client",
        credential: async () => outcome,
      }),
    ).toEqual({ ok: false, code });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("holds eight slots after completion until answer settlement", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}")),
  );
  const api = createJiraApi(() => {});
  const c = caller();
  const settlements: Array<() => void> = [];
  c.onSettled = (fn) => settlements.push(fn);
  for (let i = 0; i < 8; i++) expect((await api(request, c)).ok).toBe(true);
  expect(await api(request, c)).toEqual({ ok: false, code: "jira_busy" });
  expect(c.credential).toHaveBeenCalledTimes(8);
  settlements.shift()!();
  expect((await api(request, c)).ok).toBe(true);
  for (const settle of settlements) settle();
});
it("returns only fixed error codes and upstream status, not error text", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("SENSITIVE-MARKER", { status: 404 })),
  );
  const log = vi.fn();
  const api = createJiraApi(log);
  expect(await api(request, caller())).toEqual({
    ok: false,
    code: "jira_http",
    status: 404,
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("SENSITIVE-MARKER");
  expect(JSON.stringify(log.mock.calls)).not.toContain(request.site);
});
it("scrubs Jira API-token and OAuth success echoes and leaves JSON parseable", async () => {
  for (const oauth of [false, true]) {
    const token = syntheticEchoSecret(`jira ${oauth}`);
    const email = oauth ? undefined : "test@example.org";
    const forms = oracleForms(
      email ? { token, email } : { accessToken: token },
    );
    // Quote the raw token via the upstream JSON, not in the fixture itself.
    const echo = {
      raw: token,
      encoded: forms[1]!,
      piece: forms[1]!.slice(4, 20),
    };
    vi.stubGlobal("fetch", async () => Response.json(echo));
    const answer = decodeJiraApiAnswer({
      json: await createJiraApi(() => {})(
        request,
        caller(request.site, oauth, token),
      ),
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(hasEcho(answer.body, token, email)).toBe(false);
    expect(
      answer.body ===
        JSON.stringify({
          raw: "[redacted]",
          encoded: "[redacted]",
          piece: "[redacted]",
        }),
    ).toBe(true);
  }
});

it("uses Jira's real decoder bound after growth and logs only the fixed unsafe classification", async () => {
  const bound = 4 * 1024 * 1024;
  const log = vi.fn<(line: string) => void>();
  const api = createJiraApi(log);
  const c = caller(request.site, false, "7");
  vi.stubGlobal("fetch", async () => Response.json(echoGrowth(bound - 2)));
  const got = decodeJiraApiAnswer({ json: await api(request, c) });
  expect(got.ok).toBe(true);
  if (got.ok) {
    expect(got.body.length).toBe(bound);
    expect(hasEcho(got.body, "7", "test@example.org")).toBe(false);
  }
  vi.stubGlobal("fetch", async () => Response.json(echoGrowth(bound - 1)));
  const large = await api(request, c);
  expect(!large.ok && large.code).toBe("result_too_large");
  // An oversized upstream JSON result is still refused even if it would shrink.
  vi.stubGlobal("fetch", async () => Response.json("7".repeat(bound)));
  const rawLarge = await api(request, c);
  expect(!rawLarge.ok && rawLarge.code).toBe("result_too_large");
  const token = "redact";
  vi.stubGlobal("fetch", async () => Response.json(token));
  const failed = await api(request, caller(request.site, false, token));
  expect(!failed.ok && failed.code).toBe("failed");
  expect(log.mock.lastCall?.[0].includes("credential_echo")).toBe(true);
  expect(
    log.mock.calls.some(([line]) => hasEcho(line, token, "test@example.org")),
  ).toBe(false);
}, 30_000);

it("admits Watch comment GETs only with the bounded shape and bound account", async () => {
  const comment = {
    id: "9",
    created: "2026-03-01T10:00:00Z",
    author: { accountId: "someone", emailAddress: "private" },
    body: "external comment",
  };
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url.pathname.endsWith("/myself"))
      return Response.json({ accountId: "watcher" });
    expect(url.searchParams.has("watchAccountId")).toBe(false);
    if (url.pathname.endsWith("/comment/9")) return Response.json(comment);
    return Response.json({
      startAt: 0,
      maxResults: 50,
      total: 1,
      comments: [comment],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  const c = caller(request.site, true, syntheticEchoSecret("watch"));
  const page: JiraApiRequest = {
    ...request,
    path: "/rest/api/3/issue/42/comment",
    query: {
      startAt: "0",
      maxResults: "50",
      orderBy: "-created",
      watchAccountId: "watcher",
    },
  };
  const get: JiraApiRequest = {
    ...request,
    path: "/rest/api/3/issue/42/comment/9",
    query: { watchAccountId: "watcher" },
  };
  for (const bad of [
    { ...page, method: "POST" as const },
    { ...page, body: {} },
    { ...page, query: { ...page.query, maxResults: "1000" } },
    { ...page, query: { ...page.query, orderBy: ["-created"] } },
    { ...page, query: { ...page.query, expand: "renderedBody" } },
    { ...get, path: "/rest/api/3/issue/TEST-42/comment/9" },
    { ...get, query: {} },
  ])
    expect(await api(bad, c)).toEqual({ ok: false, code: "jira_not_allowed" });
  expect(c.credential).not.toHaveBeenCalled();
  expect(await api(get, caller("elsewhere.atlassian.net"))).toEqual({
    ok: false,
    code: "jira_other_site",
  });
  expect(fetch).not.toHaveBeenCalled();
  const wrongAccount = await api(
    { ...get, query: { watchAccountId: "other" } },
    c,
  );
  expect(wrongAccount).toEqual({ ok: false, code: "jira_rejected" });
  expect(fetch).toHaveBeenCalledTimes(1); // only myself, never the source
  const answer = await api(page, c);
  expect(answer.ok).toBe(true);
  if (answer.ok)
    expect(JSON.parse(answer.body)).toEqual({
      startAt: 0,
      maxResults: 50,
      total: 1,
      comments: [
        {
          id: comment.id,
          created: comment.created,
          author: { accountId: "someone" },
        },
      ],
    });
  const exact = await api(get, c);
  expect(exact.ok).toBe(true);
  if (exact.ok)
    expect(JSON.parse(exact.body)).toEqual({
      id: comment.id,
      created: comment.created,
      author: { accountId: "someone" },
      body: comment.body,
    });
});

it("allows the existing Jira routes and repeated account ids", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  for (const oauth of [false, true])
    for (const [method, path] of [
      ["GET", "issue/A-1"],
      ["GET", "issue/A-1/editmeta"],
      ["POST", "issue/bulkfetch"],
      ["POST", "search/jql"],
      ["GET", "project/A"],
      ["GET", "myself"],
      ["GET", "field"],
      ["GET", "user/bulk"],
    ] as const) {
      expect(
        (
          await api(
            {
              ...request,
              method,
              path: `/rest/api/3/${path}`,
              ...(path === "user/bulk"
                ? { query: { accountId: ["a", "b"] } }
                : {}),
            },
            caller(request.site, oauth),
          )
        ).ok,
      ).toBe(true);
    }
  expect(fetch).toHaveBeenCalledTimes(16);
});

it("admits a bounded people search and passes only id, name and active", async () => {
  const fetch = vi.fn(async (url: URL) => {
    expect(url.pathname).toBe("/rest/api/3/user/search");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "maxResults",
      "query",
    ]);
    return Response.json([
      {
        accountId: "qa-1",
        displayName: "QA Person",
        active: true,
        emailAddress: "private@example.test",
        avatarUrls: { "48x48": "https://x.test/a.png" },
        self: "https://a.atlassian.net/rest/api/3/user?accountId=qa-1",
      },
      ...Array.from({ length: 12 }, (_, index) => ({
        accountId: `extra-${index}`,
        displayName: `Extra ${index}`,
        active: false,
      })),
    ]);
  });
  vi.stubGlobal("fetch", fetch);
  const api = createJiraApi(() => {});
  const search: JiraApiRequest = {
    ...request,
    path: "/rest/api/3/user/search",
    query: { query: "QA", maxResults: "10" },
  };
  const c = caller(request.site, false, syntheticEchoSecret("search"));
  for (const bad of [
    { ...search, method: "POST" as const },
    { ...search, body: {} },
    { ...search, query: { query: "QA" } },
    { ...search, query: { query: "QA", maxResults: "50" } },
    { ...search, query: { query: " ", maxResults: "10" } },
    { ...search, query: { query: "q".repeat(101), maxResults: "10" } },
    { ...search, query: { query: ["a", "b"], maxResults: "10" } },
    { ...search, query: { query: "QA", maxResults: "10", accountId: "x" } },
  ])
    expect(await api(bad, c)).toEqual({ ok: false, code: "jira_not_allowed" });
  expect(c.credential).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  const answer = await api(search, c);
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  const users = JSON.parse(answer.body) as unknown[];
  expect(users).toHaveLength(10);
  expect(users[0]).toEqual({
    accountId: "qa-1",
    displayName: "QA Person",
    active: true,
  });
  expect(answer.body).not.toContain("private@example.test");
  expect(answer.body).not.toContain("avatar");
});
