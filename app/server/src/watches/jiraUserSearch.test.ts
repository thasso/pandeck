/**
 * The Watch author picker's people search (`docs/watches.md`): one bounded
 * read through the enabled Jira integration, local or gateway, projected to
 * account ID, name and active flag. Every value is fake.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installJiraGatewayFetch, type JiraConfig } from "../jiraClient.ts";
import { installRemoteJiraPort } from "../remoteJira.ts";
import { handleJiraUserSearchApi, searchJiraUsers } from "./jiraUserSearch.ts";

const settings = vi.hoisted(() => ({
  config: null as JiraConfig | null,
  setup: vi.fn<() => Promise<JiraConfig | null>>(),
}));
vi.mock("../jiraSettings.ts", () => ({
  getPinnedJiraReadConfig: settings.setup,
  cachedJiraReadConfig: () => settings.config,
}));

const site = "example.atlassian.net";
const local: JiraConfig = {
  jiraHost: site,
  atlassianEmail: "search@example.test",
  atlassianToken: "synthetic-token",
};

const PEOPLE = [
  {
    accountId: "qa-1",
    displayName: "  QA\n  Person ",
    active: true,
    emailAddress: "private@example.test",
    avatarUrls: { "48x48": "https://x.test/a.png" },
  },
  { accountId: "qa-1", displayName: "Duplicate", active: true },
  { accountId: "bad id!", displayName: "Malformed", active: true },
  { accountId: "gone", displayName: "Former", active: false },
  { accountId: "nameless" },
  "not a person",
];

beforeEach(() => {
  settings.config = local;
  settings.setup.mockReset().mockImplementation(async () => settings.config);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function stubSearch(answer: () => Response | Promise<Response>) {
  const seen: URL[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    seen.push(url);
    return answer();
  });
  return seen;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("searchJiraUsers", () => {
  it("reads one bounded page and keeps only id, name and active", async () => {
    const seen = stubSearch(() => Response.json(PEOPLE));
    const answer = await searchJiraUsers("  QA  ");
    expect(answer).toEqual({
      site,
      users: [
        { accountId: "qa-1", displayName: "QA Person", active: true },
        { accountId: "gone", displayName: "Former", active: false },
        { accountId: "nameless", displayName: "", active: false },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("private@example.test");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.hostname).toBe(site);
    expect(seen[0]!.pathname).toBe("/rest/api/3/user/search");
    expect(Object.fromEntries(seen[0]!.searchParams)).toEqual({
      query: "QA",
      maxResults: "10",
    });
  });

  it("caps the people kept at ten and a name at 200 characters", async () => {
    stubSearch(() =>
      Response.json(
        Array.from({ length: 30 }, (_, index) => ({
          accountId: `person-${index}`,
          displayName: "n".repeat(500),
          active: true,
        })),
      ),
    );
    const { users } = await searchJiraUsers("n");
    expect(users).toHaveLength(10);
    expect(users[0]!.displayName).toHaveLength(200);
  });

  it.each([
    ["an empty query", ""],
    ["a blank query", "   "],
    ["a query over 100 characters", "q".repeat(101)],
  ])("refuses %s without reading Jira", async (_name, query) => {
    const seen = stubSearch(() => Response.json([]));
    await expect(searchJiraUsers(query)).rejects.toMatchObject({
      status: 400,
    });
    expect(seen).toEqual([]);
  });

  it("refuses when Jira isn't connected, or its site isn't plain HTTPS", async () => {
    const seen = stubSearch(() => Response.json([]));
    settings.config = null;
    await expect(searchJiraUsers("QA")).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Enable and connect Jira/),
    });
    settings.config = { ...local, jiraHost: "http://example.atlassian.net" };
    await expect(searchJiraUsers("QA")).rejects.toMatchObject({
      status: 409,
    });
    expect(seen).toEqual([]);
  });

  it.each([
    [403, /didn't allow searching people.*exact account ID/],
    [401, /didn't allow searching people/],
    [429, /rate limited/],
    [500, /Couldn't search Jira people/],
  ])(
    "maps HTTP %i to a plain reason, never Jira's text",
    async (status, reason) => {
      const seen = stubSearch(
        () =>
          new Response(JSON.stringify({ errorMessages: ["internal detail"] }), {
            status,
          }),
      );
      const failure = searchJiraUsers("QA");
      await expect(failure).rejects.toThrow(reason);
      await expect(failure).rejects.not.toThrow(/internal detail/);
      // No retry: the search is a single read.
      expect(seen).toHaveLength(1);
    },
  );

  it("refuses an answer that isn't a list", async () => {
    stubSearch(() => Response.json({ values: [] }));
    await expect(searchJiraUsers("QA")).rejects.toMatchObject({
      status: 502,
      message: expect.stringMatching(/unexpected people search answer/),
    });
  });

  it("allows four searches at once and refuses a fifth", async () => {
    const pending: (() => void)[] = [];
    stubSearch(
      () =>
        new Promise<Response>((resolve) =>
          pending.push(() => resolve(Response.json([]))),
        ),
    );
    const running = Array.from({ length: 4 }, () => searchJiraUsers("QA"));
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    await expect(searchJiraUsers("QA")).rejects.toMatchObject({ status: 429 });
    for (const release of pending) release();
    await Promise.all(running);
    stubSearch(() => Response.json([]));
    await expect(searchJiraUsers("QA")).resolves.toEqual({ site, users: [] });
  });

  it("bounds settings lookup and releases a slot on cancellation before setup finishes", async () => {
    const setup = deferred<JiraConfig>();
    settings.setup.mockReturnValue(setup.promise);
    const cancel = new AbortController();
    const seen = stubSearch(() => Response.json([]));
    const running = Array.from({ length: 4 }, () =>
      searchJiraUsers("QA", cancel.signal),
    );
    const fifth = searchJiraUsers("QA", cancel.signal);
    const all = Promise.allSettled([...running, fifth]);
    const settled = vi.fn();
    void all.then(settled);
    try {
      expect.soft(settings.setup).toHaveBeenCalledTimes(4);
      cancel.abort();
      await vi.waitFor(() => expect(settled).toHaveBeenCalled(), {
        timeout: 250,
      });
      const results = await all;
      expect(results.slice(0, 4).map((r) => r.status)).toEqual(
        Array(4).fill("rejected"),
      );
      expect(results[4]).toMatchObject({
        status: "rejected",
        reason: { status: 429 },
      });
      settings.setup.mockResolvedValue(local);
      await expect(searchJiraUsers("Next")).resolves.toEqual({
        site,
        users: [],
      });
      setup.resolve(local);
      expect(seen).toHaveLength(1);
    } finally {
      setup.resolve(local);
      await Promise.allSettled([...running, fifth]);
    }
  });

  it("starts its 15 second deadline before async setup and discards late setup", async () => {
    const setup = deferred<JiraConfig>();
    settings.setup.mockReturnValue(setup.promise);
    const timeout = new AbortController();
    const deadline = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(timeout.signal);
    const seen = stubSearch(() => Response.json([]));
    try {
      const search = searchJiraUsers("QA");
      const finished = vi.fn();
      void search.then(finished, finished);
      expect.soft(deadline).toHaveBeenCalledWith(15_000);
      timeout.abort();
      await vi.waitFor(() => expect(finished).toHaveBeenCalled(), {
        timeout: 250,
      });
      await expect(search).rejects.toThrow(/Couldn't search Jira people/);
      // A late setup result must not start a search.
      setup.resolve(local);
      await Promise.resolve();
      expect(seen).toEqual([]);
    } finally {
      setup.resolve(local);
      deadline.mockRestore();
    }
  });

  it.each([
    "queue",
    "busy retry",
    "site change",
    "mode change",
    "cancellation",
  ])(
    "fences gateway people search at %s and drops stale answers",
    async (scenario) => {
      settings.config = { jiraHost: site, gateway: true };
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      type GatewayCall = Parameters<typeof installRemoteJiraPort>[0]["call"];
      const first = deferred<Awaited<ReturnType<GatewayCall>>>();
      const ok = { ok: true as const, body: JSON.stringify(PEOPLE) };
      const call = vi
        .fn<GatewayCall>()
        .mockResolvedValue(ok)
        .mockReturnValueOnce(first.promise);
      const uninstall = installRemoteJiraPort(
        { available: () => true, call },
        { inFlight: 1, busyRetryMs: [0] },
      );
      const abort = new AbortController();
      try {
        const one = searchJiraUsers("First");
        await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
        const next =
          scenario === "busy retry"
            ? one
            : searchJiraUsers("Second", abort.signal);
        const results = Promise.allSettled([one, next]);
        // Let the second search reach the real gateway slot queue first.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (scenario === "cancellation") abort.abort();
        else if (scenario === "site change")
          settings.config = { jiraHost: "other.atlassian.net", gateway: true };
        else if (scenario === "mode change") settings.config = local;
        else settings.config = null;
        first.resolve(
          scenario === "busy retry" ? { ok: false, code: "jira_busy" } : ok,
        );
        const [initial, waiting] = await results;
        expect.soft(call).toHaveBeenCalledTimes(1);
        expect(initial?.status).toBe(
          scenario === "cancellation" ? "fulfilled" : "rejected",
        );
        expect(waiting?.status).toBe("rejected");
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        uninstall();
      }
    },
  );

  it("goes through the gateway with the same bounded request, never locally", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    settings.config = { jiraHost: site, gateway: true };
    const calls: unknown[][] = [];
    const uninstall = installJiraGatewayFetch(async <T>(...args: unknown[]) => {
      calls.push(args.slice(0, 5));
      return PEOPLE.slice(0, 1) as T;
    });
    try {
      expect(await searchJiraUsers("QA")).toEqual({
        site,
        users: [{ accountId: "qa-1", displayName: "QA Person", active: true }],
      });
    } finally {
      uninstall();
    }
    expect(calls).toEqual([
      [
        site,
        "GET",
        "/rest/api/3/user/search",
        { query: "QA", maxResults: "10" },
        undefined,
      ],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("GET /api/jira/users", () => {
  function exchange(method: string, query: string) {
    const req = { method, headers: {} } as IncomingMessage;
    const sent: { status?: number; body?: unknown } = {};
    const res = Object.assign(new EventEmitter(), {
      writeHead(status: number) {
        sent.status = status;
        return this;
      },
      end(text: string) {
        sent.body = JSON.parse(text);
      },
    }) as unknown as ServerResponse;
    const url = new URL(`http://localhost/api/jira/users?query=${query}`);
    return {
      res,
      sent,
      done: handleJiraUserSearchApi(req, res, url, () => ({})),
    };
  }

  it("answers the projected people", async () => {
    stubSearch(() => Response.json(PEOPLE.slice(0, 1)));
    const { sent, done } = exchange("GET", "QA");
    await done;
    expect(sent).toEqual({
      status: 200,
      body: {
        site,
        users: [{ accountId: "qa-1", displayName: "QA Person", active: true }],
      },
    });
  });

  it("answers only GET", async () => {
    const seen = stubSearch(() => Response.json([]));
    const { sent, done } = exchange("POST", "QA");
    await done;
    expect(sent.status).toBe(405);
    expect(seen).toEqual([]);
  });

  it("answers a refusal with its status and reason", async () => {
    stubSearch(() => new Response("{}", { status: 403 }));
    const { sent, done } = exchange("GET", "QA");
    await done;
    expect(sent.status).toBe(502);
    expect(sent.body).toEqual({
      error: expect.stringMatching(/exact account ID/),
    });
  });

  it("stops the read and answers nothing once the browser has gone", async () => {
    let aborted: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      (_url: URL, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          aborted = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const { res, sent, done } = exchange("GET", "QA");
    await vi.waitFor(() => expect(aborted).toBeDefined());
    res.emit("close");
    await done;
    expect(aborted?.aborted).toBe(true);
    expect(sent).toEqual({});
  });
});
