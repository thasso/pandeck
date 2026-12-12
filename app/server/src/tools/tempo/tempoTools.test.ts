import { afterEach, describe, expect, test, vi } from "vitest";
import type { TempoToolConfig } from "../../tempoSettings.ts";

// Override only getTempoToolConfig; keep resolveTempoAuthorAccountId and everything else real.
vi.mock("../../tempoSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../tempoSettings.ts")>()),
  getTempoToolConfig: vi.fn(),
}));

const { getTempoToolConfig } = await import("../../tempoSettings.ts");
const { tempoListWorklogsTool, tempoMutateWorklogsTool } =
  await import("./tempoTools.ts");
const { createApproval, resolveApproval, setApprovalBroadcastForTests } =
  await import("../../pendingApprovals.ts");

setApprovalBroadcastForTests(() => {});

function payloadOf(result: {
  content: Array<{ type: string; text?: string }>;
}) {
  return JSON.parse(
    result.content[0]!.type === "text"
      ? (result.content[0]!.text ?? "{}")
      : "{}",
  );
}

import { installRemoteJiraPort } from "../../remoteJira.ts";
import {
  installRemoteTempoPort,
  type TempoGatewayAnswer,
  type TempoGatewayRequest,
} from "../../remoteTempo.ts";
import { setRetrySleepForTests } from "../../httpRetry.ts";

const originalFetch = globalThis.fetch;

test("tempo_list_worklogs enriches through gateway Jira without a site fetch", async () => {
  setConfig({ jiraHost: "a.atlassian.net", gateway: true });
  const paths: string[] = [];
  const uninstall = installRemoteJiraPort({
    available: () => true,
    call: async (request) => {
      paths.push(request.path);
      return {
        ok: true,
        body: JSON.stringify(
          request.path.endsWith("myself")
            ? { accountId: "user" }
            : {
                id: "10001",
                key: "OPS-1",
                fields: { summary: "Gateway issue" },
              },
        ),
      };
    },
  });
  const fetched: string[] = [];
  globalThis.fetch = vi.fn(async (input) => {
    fetched.push(String(input));
    return worklogPage();
  });
  try {
    const result = await tempoListWorklogsTool.execute(
      { from: "2026-07-13", includeAllAuthors: true } as never,
      {} as never,
    );
    const payload = payloadOf(result);
    expect(payload.jiraEnrichment).toBe("on");
    expect(payload.worklogs[0].issue.key).toBe("OPS-1");
    expect(paths).toContain("/rest/api/3/issue/10001");
    expect(fetched.every((url) => !url.includes("/rest/api/"))).toBe(true);
  } finally {
    uninstall();
  }
});
const mockedGetConfig = vi.mocked(getTempoToolConfig);

function setConfig(jira: TempoToolConfig["jira"]): void {
  mockedGetConfig.mockResolvedValue({
    apiBaseUrl: "https://api.tempo.io/4",
    accessToken: "at",
    authorAccountId: "",
    jira,
  });
}

function worklogPage() {
  return new Response(
    JSON.stringify({
      results: [
        {
          tempoWorklogId: 1,
          issue: { id: "10001", key: "OPS-1", summary: "Echoed by Tempo" },
          timeSpentSeconds: 3600,
          startDate: "2026-07-13",
        },
      ],
      metadata: {},
    }),
    { status: 200 },
  );
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
});

describe("tempo_list_worklogs Jira-off degrade", () => {
  test("returns raw issue ids only (no key/summary/url) when Jira is unavailable", async () => {
    setConfig(null);
    globalThis.fetch = vi.fn(async () =>
      worklogPage(),
    ) as unknown as typeof fetch;

    const result = await tempoListWorklogsTool.execute(
      { from: "2026-07-13" } as never,
      {} as never,
    );
    const payload = JSON.parse(
      result.content[0]!.type === "text" ? result.content[0]!.text : "{}",
    );

    expect(payload.jiraEnrichment).toBe("off");
    expect(payload.jiraHost).toBeNull();
    const wl = payload.worklogs[0];
    expect(wl.issue.id).toBe("10001"); // raw id retained
    expect(wl.issue.key).toBeNull(); // Tempo-echoed key suppressed
    expect(wl.issue.summary).toBeNull();
    expect(wl.issue.issueUrl).toBeNull();
  });
});

describe("tempo_list_worklogs paging and compact output", () => {
  const jira = {
    jiraHost: "example.atlassian.net",
    atlassianEmail: "a@b.c",
    atlassianToken: "t",
  };
  function tempoWithThree(calls: string[]) {
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.hostname === "api.tempo.io") {
        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));
        const all = [1, 2, 3].map((id) => ({
          tempoWorklogId: id,
          issue: { id: id === 3 ? "10002" : "10001" },
          timeSpentSeconds: 600 * id,
          startDate: "2026-07-13",
          author: { accountId: "me" },
        }));
        const results = all.slice(offset, offset + limit);
        return new Response(
          JSON.stringify({
            results,
            metadata: {
              next: offset + results.length < all.length ? "n" : undefined,
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname.includes("/rest/api/3/issue/"))
        return new Response(
          JSON.stringify({
            id: url.pathname.endsWith("10002") ? "10002" : "10001",
            key: url.pathname.endsWith("10002") ? "OPS-2" : "OPS-1",
            fields: { summary: "S", project: { key: "OPS" } },
          }),
          { status: 200 },
        );
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
  }

  test("returns nextOffset when the page is full and continues from it", async () => {
    setConfig(null);
    tempoWithThree([]);
    const first = payloadOf(
      await tempoListWorklogsTool.execute(
        {
          from: "2026-07-13",
          includeAllAuthors: true,
          maxResults: 2,
        } as never,
        {} as never,
      ),
    );
    expect(first.worklogCount).toBe(2);
    expect(first.nextOffset).toBe(2);
    expect(first.exhausted).toBe(false);
    expect(first.notes.join(" ")).toMatch(/offset=2/);
    const second = payloadOf(
      await tempoListWorklogsTool.execute(
        {
          from: "2026-07-13",
          includeAllAuthors: true,
          maxResults: 2,
          offset: 2,
        } as never,
        {} as never,
      ),
    );
    expect(second.worklogs.map((w: { id: number }) => w.id)).toEqual([3]);
    expect(second.nextOffset).toBeNull();
    expect(second.exhausted).toBe(true);
  });

  test("output=totals groups without returning worklogs", async () => {
    setConfig(jira);
    tempoWithThree([]);
    const payload = payloadOf(
      await tempoListWorklogsTool.execute(
        {
          from: "2026-07-13",
          includeAllAuthors: true,
          output: "totals",
          groupBy: ["project", "issue"],
        } as never,
        {} as never,
      ),
    );
    expect(payload.worklogs).toBeUndefined();
    expect(payload.totalSeconds).toBe(3600);
    expect(payload.totals).toEqual([
      expect.objectContaining({
        projectKey: "OPS",
        issueKey: "OPS-1",
        seconds: 1800,
        count: 2,
      }),
      expect.objectContaining({
        projectKey: "OPS",
        issueKey: "OPS-2",
        seconds: 1800,
        count: 1,
      }),
    ]);
  });

  test("jiraEnrichment=false skips Jira even when it is configured", async () => {
    setConfig(jira);
    const calls: string[] = [];
    tempoWithThree(calls);
    const payload = payloadOf(
      await tempoListWorklogsTool.execute(
        {
          from: "2026-07-13",
          includeAllAuthors: true,
          jiraEnrichment: false,
        } as never,
        {} as never,
      ),
    );
    expect(payload.jiraEnrichment).toBe("off");
    expect(payload.worklogs[0].issue.key).toBeNull();
    expect(calls.some((c) => c.includes("/rest/api/"))).toBe(false);
  });
});

describe("tempo_mutate_worklogs hard Jira requirement", () => {
  test("throws when Jira is unavailable, regardless of session context", async () => {
    setConfig(null);
    const ctx = {
      session: { sessionManager: { appendCustomEntry: () => "entry-1" } },
    };
    await expect(
      tempoMutateWorklogsTool.execute(
        {
          items: [
            {
              action: "create",
              issueKey: "OPS-1",
              date: "2026-07-13",
              startTime: "09:00",
              activityKey: "MEETING",
              description: "x",
            },
          ],
        } as never,
        ctx as never,
      ),
    ).rejects.toThrow(/requires the Jira integration/i);
  });
});

describe("client mode through tempo.api (Task-1608 AC5/AC5b)", () => {
  let uninstallTempo = () => {};
  afterEach(() => {
    uninstallTempo();
    uninstallTempo = () => {};
    setRetrySleepForTests(null);
  });
  const jira = { jiraHost: "a.atlassian.net", gateway: true } as const;
  function gatewayConfig(): void {
    mockedGetConfig.mockResolvedValue({
      gateway: true,
      authorAccountId: "me",
      jira,
    });
  }
  /** A counting port answering each request with `answer(request)`. */
  function tempoPort(
    answer: (request: TempoGatewayRequest) => TempoGatewayAnswer | "lost",
  ): TempoGatewayRequest[] {
    const requests: TempoGatewayRequest[] = [];
    uninstallTempo = installRemoteTempoPort({
      state: () => "ready",
      async call(request) {
        requests.push(structuredClone(request));
        const outcome = answer(request);
        if (outcome === "lost") throw new Error("socket closed after send");
        return outcome;
      },
    });
    return requests;
  }
  function noFetch(): string[] {
    const fetched: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      fetched.push(String(input));
      throw new Error("client mode must not fetch");
    }) as unknown as typeof fetch;
    return fetched;
  }
  const item = (
    clientId: string,
    action: "create" | "update",
    worklogId?: string,
  ) => ({
    clientId,
    action,
    ...(worklogId ? { worklogId } : {}),
    issueKey: "OPS-1",
    issueId: "10001",
    date: "2026-11-02",
    startTime: "09:00:00",
    timeSpentSeconds: 3600,
    duration: "1h",
    activityKey: "DEV",
    description: "Pairing",
  });
  async function approve(items: ReturnType<typeof item>[]) {
    const card = createApproval({
      sessionId: `tempo-gateway-${Math.random()}`,
      kind: "tempoWorklog",
      title: "Log time",
      body: {
        kind: "tempoWorklog",
        jiraHost: jira.jiraHost,
        timezone: "UTC",
        items,
      },
    });
    return (await resolveApproval(card.id, "approved")).card;
  }

  test("the approved card writes each row with exactly one request, and a busy, failed or lost answer fails only that row", async () => {
    setRetrySleepForTests(async () => {
      throw new Error("a write must never wait to be repeated");
    });
    gatewayConfig();
    const fetched = noFetch();
    const outcomes: Record<string, TempoGatewayAnswer | "lost"> = {
      ok: {
        ok: true,
        status: 200,
        body: JSON.stringify({
          tempoWorklogId: 77,
          self: "https://api.tempo.io/4/worklogs/77",
        }),
        retryAfter: null,
      },
      s503: { ok: true, status: 503, body: "busy", retryAfter: null },
      s429: { ok: true, status: 429, body: "slow", retryAfter: "1" },
      failed: { ok: false, code: "failed" },
      unavailable: { ok: false, code: "gateway_unavailable" },
      lost: "lost",
    };
    const requests = tempoPort(
      (request) =>
        outcomes[(request.body as { description: string }).description]!,
    );
    const rows = Object.keys(outcomes).flatMap((key, i) => [
      { ...item(`c${i}`, "create"), description: key },
      { ...item(`u${i}`, "update", String(4000 + i)), description: key },
    ]);
    const card = await approve(rows);
    // One request per row, never more.
    expect(requests).toHaveLength(rows.length);
    expect(requests.map((r) => r.route)).toEqual(
      rows.map((row) =>
        row.action === "create" ? "worklogs.create" : "worklogs.update",
      ),
    );
    expect(requests[1]).toEqual({
      route: "worklogs.update",
      id: "4000",
      query: {},
      body: {
        issueId: "10001",
        timeSpentSeconds: 3600,
        startDate: "2026-11-02",
        startTime: "09:00:00",
        description: "ok",
        authorAccountId: "me",
        attributes: [{ key: "_Account_", value: "DEV" }],
      },
    });
    expect(card.body.kind).toBe("tempoWorklog");
    const written = card.body.kind === "tempoWorklog" ? card.body.items : [];
    expect(written.slice(0, 2).map((row) => row.resultWorklogId)).toEqual([
      "77",
      "77",
    ]);
    expect(written.slice(0, 2).every((row) => row.error === undefined)).toBe(
      true,
    );
    expect(written.slice(2).map((row) => row.error)).toEqual([
      "Tempo API returned HTTP 503: busy",
      "Tempo API returned HTTP 503: busy",
      "Tempo API returned HTTP 429: slow",
      "Tempo API returned HTTP 429: slow",
      "The Tempo request failed at the gateway.",
      "The Tempo request failed at the gateway.",
      "The credential gateway is unreachable or its answer was lost.",
      "The credential gateway is unreachable or its answer was lost.",
      "socket closed after send",
      "socket closed after send",
    ]);
    expect(fetched).toEqual([]);
  });

  test("tempo_list_worklogs reads Tempo through tempo.api and enriches only through jira.api", async () => {
    gatewayConfig();
    const fetched = noFetch();
    const jiraPaths: string[] = [];
    const uninstallJira = installRemoteJiraPort({
      available: () => true,
      call: async (request) => {
        jiraPaths.push(request.path);
        return {
          ok: true,
          body: JSON.stringify({
            id: "10001",
            key: "OPS-1",
            fields: { summary: "Gateway issue" },
          }),
        };
      },
    });
    const requests = tempoPort(() => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        results: [
          {
            tempoWorklogId: 1,
            issue: { id: "10001" },
            timeSpentSeconds: 3600,
            startDate: "2026-07-13",
          },
        ],
        metadata: {},
      }),
      retryAfter: null,
    }));
    try {
      const payload = payloadOf(
        await tempoListWorklogsTool.execute(
          { from: "2026-07-13", includeAllAuthors: true } as never,
          {} as never,
        ),
      );
      expect(payload.worklogs[0].issue.key).toBe("OPS-1");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.route).toBe("worklogs.list");
      expect(requests[0]!.query).toMatchObject({
        from: "2026-07-13",
        offset: "0",
      });
      expect(jiraPaths).toContain("/rest/api/3/issue/10001");
      expect(fetched).toEqual([]);
    } finally {
      uninstallJira();
    }
  });

  test("the proposal reads Tempo accounts through tempo.api and Jira only through jira.api", async () => {
    gatewayConfig();
    const fetched = noFetch();
    const jiraPaths: string[] = [];
    const uninstallJira = installRemoteJiraPort({
      available: () => true,
      call: async (request) => {
        jiraPaths.push(request.path);
        const body = request.path.endsWith("/editmeta")
          ? {
              fields: {
                customfield_10800: {
                  allowedValues: [{ id: "5", value: "Development" }],
                },
              },
            }
          : {
              id: "10001",
              key: "OPS-1",
              fields: { summary: "Gateway issue", project: { key: "OPS" } },
            };
        return { ok: true, body: JSON.stringify(body) };
      },
    });
    const requests = tempoPort(() => ({
      ok: true,
      status: 200,
      body: JSON.stringify({
        results: [{ id: 5, key: "DEV", name: "Development" }],
        metadata: {},
      }),
      retryAfter: null,
    }));
    try {
      const result = await tempoMutateWorklogsTool.execute(
        {
          items: [
            {
              action: "create",
              issueKey: "OPS-1",
              date: "2026-11-02",
              startTime: "09:00",
              duration: "1h",
              activityKey: "DEV",
              description: "Pairing",
            },
          ],
        } as never,
        {
          session: { sessionId: "tempo-gateway-proposal" },
          toolCallId: "t1",
        } as never,
      );
      expect(
        result.content[0]!.type === "text" && result.content[0]!.text,
      ).toMatch(/Prepared a Tempo worklog proposal for 1 entry/);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((r) => r.route === "accounts.list")).toBe(true);
      expect(requests[0]!.query).toEqual({ offset: "0", limit: "100" });
      expect(jiraPaths.length).toBeGreaterThan(0);
      expect(fetched).toEqual([]);
    } finally {
      uninstallJira();
    }
  });
});
