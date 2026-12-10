/**
 * V5 (Task-1448, D7): GitHub ticket search is typed. Each config group asks
 * issues and pull requests apart, unless the text names a type; answers merge
 * newest first and keep 10. Covered repositories take the gateway and the
 * others the PAT, in one search; a query over 1,024 characters is refused
 * here, and one failing request fails the GitHub source.
 */
import { afterEach, expect, test, vi } from "vitest";
import type {
  GithubGatewayConfig,
  GithubGatewayRequest,
  GithubTokenConfig,
} from "./githubClient.ts";
import { searchTickets, type GithubSearchConfigs } from "./ticketSearch.ts";

import { installRemoteJiraPort } from "./remoteJira.ts";

const originalFetch = globalThis.fetch;

test("Jira ticket search uses the gateway and configured-site browse URLs", async () => {
  const fetch = vi.fn();
  globalThis.fetch = fetch;
  const call = vi.fn(async () => ({
    ok: true as const,
    body: JSON.stringify({
      issues: [{ key: "A-1", fields: { summary: "Gateway result" } }],
    }),
  }));
  const uninstall = installRemoteJiraPort({ available: () => true, call });
  try {
    const result = await searchTickets(
      { q: "A-1", jiraProjects: [], repos: [] },
      { jiraHost: "a.atlassian.net", gateway: true },
      { forRepo: () => null, unscoped: null },
    );
    expect(result.results[0]).toMatchObject({
      title: "Gateway result",
      url: "https://a.atlassian.net/browse/A-1",
    });
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        site: "a.atlassian.net",
        method: "POST",
        path: "/rest/api/3/search/jql",
      }),
      expect.any(AbortSignal),
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    uninstall();
  }
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const PAT: GithubTokenConfig = {
  token: "fake-pat-0002",
  apiBaseUrl: "https://api.github.com",
};

type Item = { repo: string; number: number; updated: string; pr?: boolean };

function itemOf({ repo, number, updated, pr }: Item) {
  return {
    number,
    title: `${repo}#${number}`,
    state: "open",
    html_url: `https://github.com/${repo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${repo}`,
    updated_at: updated,
    ...(pr ? { pull_request: { merged_at: null } } : {}),
  };
}

/** A gateway answering each search with `answer(q)`. */
function gatewayFor(answer: (q: string) => Item[] | number): {
  config: GithubGatewayConfig;
  queries: string[];
} {
  const queries: string[] = [];
  return {
    queries,
    config: {
      apiBaseUrl: "https://api.github.com",
      gateway: {
        login: "octo-user",
        async send(request: GithubGatewayRequest) {
          expect(request.path).toBe("/search/issues");
          expect(request.query).toMatchObject({
            sort: "updated",
            order: "desc",
            per_page: "10",
          });
          const q = request.query.q!;
          queries.push(q);
          const out = answer(q);
          return typeof out === "number"
            ? {
                status: out,
                headers: {},
                body: JSON.stringify({ message: "Validation Failed" }),
                login: "octo-user",
              }
            : {
                status: 200,
                headers: {},
                body: JSON.stringify({ items: out.map(itemOf) }),
                login: "octo-user",
              };
        },
      },
    },
  };
}

/** The PAT's searches, through fetch. */
function patSearches(answer: (q: string) => Item[]): string[] {
  const queries: string[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const q = url.searchParams.get("q")!;
    queries.push(q);
    return new Response(JSON.stringify({ items: answer(q).map(itemOf) }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  return queries;
}

function search(q: string, repos: string[], github: GithubSearchConfigs) {
  return searchTickets({ q, jiraProjects: [], repos }, null, github);
}

const many = (repo: string, pr: boolean, from: number): Item[] =>
  Array.from({ length: 10 }, (_, i) => ({
    repo,
    number: from + i,
    // Interleaved: issues on even minutes, pull requests on odd ones.
    updated: `2026-11-30T10:${String(2 * i + (pr ? 1 : 0)).padStart(2, "0")}:00Z`,
    pr,
  }));

test("two typed requests per group, merged newest first and capped at 10", async () => {
  const gw = gatewayFor((q) =>
    q.endsWith(" is:pr")
      ? many("acme/web", true, 100)
      : many("acme/web", false, 1),
  );
  const { results, errors } = await search("flaky", ["acme/web"], {
    forRepo: () => gw.config,
    unscoped: null,
  });
  expect(errors).toEqual([]);
  expect(gw.queries.sort()).toEqual([
    "flaky repo:acme/web is:issue",
    "flaky repo:acme/web is:pr",
  ]);
  expect(results).toHaveLength(10);
  expect(results[0]).toMatchObject({
    ref: "acme/web#109",
    isPullRequest: true,
  });
  expect(results[1]).toMatchObject({
    ref: "acme/web#10",
    isPullRequest: false,
  });
  expect(results.at(-1)).toMatchObject({ ref: "acme/web#6" });
});

test("an empty query lists open tickets, typed", async () => {
  const gw = gatewayFor(() => []);
  await search("", ["acme/web"], { forRepo: () => gw.config, unscoped: null });
  expect(gw.queries.sort()).toEqual([
    "repo:acme/web is:open is:issue",
    "repo:acme/web is:open is:pr",
  ]);
});

test("text that names a type sends one request, unchanged", async () => {
  for (const typed of ["is:PR crash", "crash type:issue", "IS:pull-request"]) {
    const gw = gatewayFor(() => []);
    await search(typed, ["acme/web"], {
      forRepo: () => gw.config,
      unscoped: null,
    });
    expect(gw.queries).toEqual([`${typed} repo:acme/web`]);
  }
  // Not standalone: still typed by this server.
  const gw = gatewayFor(() => []);
  await search("-is:pr crash", ["acme/web"], {
    forRepo: () => gw.config,
    unscoped: null,
  });
  expect(gw.queries).toHaveLength(2);
});

test("covered repositories take the gateway and the others the PAT, in one search; one with neither is skipped", async () => {
  const gw = gatewayFor((q) =>
    q.endsWith("is:issue")
      ? [{ repo: "acme/web", number: 1, updated: "2026-11-30T09:00:00Z" }]
      : [],
  );
  const pat = patSearches((q) =>
    q.endsWith("is:pr")
      ? [
          {
            repo: "other/lib",
            number: 2,
            updated: "2026-11-30T11:00:00Z",
            pr: true,
          },
        ]
      : [],
  );
  const { results, errors } = await search(
    "bug",
    ["acme/web", "acme/api", "other/lib", "nobody/x"],
    {
      forRepo: (owner) =>
        owner === "acme" ? gw.config : owner === "other" ? PAT : null,
      unscoped: null,
    },
  );
  expect(errors).toEqual([]);
  expect(gw.queries.sort()).toEqual([
    "bug repo:acme/web repo:acme/api is:issue",
    "bug repo:acme/web repo:acme/api is:pr",
  ]);
  expect(pat.sort()).toEqual([
    "bug repo:other/lib is:issue",
    "bug repo:other/lib is:pr",
  ]);
  expect(results.map((result) => result.ref)).toEqual([
    "other/lib#2",
    "acme/web#1",
  ]);
});

test("without repositories: involves:@me on the unscoped config, or no GitHub source", async () => {
  const gw = gatewayFor(() => []);
  await search("x", [], { forRepo: () => null, unscoped: gw.config });
  expect(gw.queries.sort()).toEqual([
    "x involves:@me is:issue",
    "x involves:@me is:pr",
  ]);
  const none = await search("x", [], { forRepo: () => null, unscoped: null });
  expect(none).toEqual({ results: [], errors: [] });
});

test("a query over 1,024 characters is refused here with a fixed text; 1,024 is sent", async () => {
  const gw = gatewayFor(() => []);
  const configs = { forRepo: () => gw.config, unscoped: null };
  // "<q> repo:acme/web is:issue" is the longer of the pair by one character.
  const fits = "a".repeat(1024 - " repo:acme/web is:issue".length);
  await search(fits, ["acme/web"], configs);
  expect(Math.max(...gw.queries.map((q) => q.length))).toBe(1024);
  gw.queries.length = 0;
  const { results, errors } = await search(`${fits}a`, ["acme/web"], configs);
  expect(results).toEqual([]);
  expect(errors).toEqual([
    {
      source: "github",
      message:
        "The GitHub search is too long; shorten the text or the Project's repositories.",
    },
  ]);
  expect(gw.queries).toEqual([]);
});

test("F003: a type inside quotes does not count, one outside does, and unmatched or escaped quotes are refused here", async () => {
  const configs = (gw: ReturnType<typeof gatewayFor>) => ({
    forRepo: () => gw.config,
    unscoped: null,
  });
  // Quoted: this server adds both types.
  let gw = gatewayFor(() => []);
  await search(`"crash is:pr"`, ["acme/web"], configs(gw));
  expect(gw.queries).toEqual([
    `"crash is:pr" repo:acme/web is:issue`,
    `"crash is:pr" repo:acme/web is:pr`,
  ]);
  // Outside a phrase: one request, unchanged.
  gw = gatewayFor(() => []);
  await search(`"crash report" is:pr`, ["acme/web"], configs(gw));
  expect(gw.queries).toEqual([`"crash report" is:pr repo:acme/web`]);
  // Ambiguous quoting: no request, a fixed text.
  for (const q of [`is:pr "crash`, `"x\\" is:pr`]) {
    gw = gatewayFor(() => []);
    const { results, errors } = await search(q, ["acme/web"], configs(gw));
    expect(results).toEqual([]);
    expect(errors).toEqual([
      {
        source: "github",
        message:
          'The GitHub search has an unmatched or escaped quote; close each " phrase.',
      },
    ]);
    expect(gw.queries).toEqual([]);
  }
});

test("one failing request fails the GitHub source", async () => {
  const gw = gatewayFor((q) =>
    q.endsWith("is:pr")
      ? 422
      : [{ repo: "acme/web", number: 1, updated: "2026-11-30T09:00:00Z" }],
  );
  const { results, errors } = await search("bug", ["acme/web"], {
    forRepo: () => gw.config,
    unscoped: null,
  });
  expect(results).toEqual([]);
  expect(errors).toHaveLength(1);
  expect(errors[0]!.source).toBe("github");
  expect(errors[0]!.message).toMatch(/HTTP 422/);
});

test("an exact ref resolves through its repository's config", async () => {
  const sent: string[] = [];
  const config: GithubGatewayConfig = {
    apiBaseUrl: "https://api.github.com",
    gateway: {
      login: "octo-user",
      async send(request) {
        sent.push(request.path);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            title: "Fix it",
            state: "closed",
            html_url: "https://github.com/acme/web/issues/5",
          }),
          login: "octo-user",
        };
      },
    },
  };
  const { results } = await search("acme/web#5", [], {
    forRepo: (owner, repo) =>
      owner === "acme" && repo === "web" ? config : null,
    unscoped: null,
  });
  expect(sent).toEqual(["/repos/acme/web/issues/5"]);
  expect(results).toEqual([
    {
      source: "github",
      ref: "acme/web#5",
      title: "Fix it",
      status: "closed",
      url: "https://github.com/acme/web/issues/5",
      isPullRequest: false,
    },
  ]);
});
