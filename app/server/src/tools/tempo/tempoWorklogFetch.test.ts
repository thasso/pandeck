import { afterEach, describe, expect, test, vi } from "vitest";
import { setRetrySleepForTests } from "../../httpRetry.ts";
import {
  installRemoteTempoPort,
  type TempoGatewayRequest,
} from "../../remoteTempo.ts";
import {
  fetchAllWorklogs,
  fetchWorklogs,
  tempoCall,
  tempoJson,
} from "./tempoWorklogFetch.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setRetrySleepForTests(null);
});

describe("tempoJson retry policy", () => {
  function flakyOnce() {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 503 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return () => calls;
  }

  test("GET retries, a worklog POST does not", async () => {
    setRetrySleepForTests(async () => {});
    const url = new URL("https://api.tempo.io/4/worklogs");
    let calls = flakyOnce();
    await expect(tempoJson(url, "at", "GET")).resolves.toEqual({ ok: true });
    expect(calls()).toBe(2);
    calls = flakyOnce();
    await expect(tempoJson(url, "at", "POST", { x: 1 })).rejects.toThrow(
      /HTTP 503/,
    );
    expect(calls()).toBe(1);
  });

  test("the read-only worklog search retries", async () => {
    setRetrySleepForTests(async () => {});
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 429 })
        : new Response(JSON.stringify({ results: [], metadata: {} }), {
            status: 200,
          });
    }) as unknown as typeof fetch;
    const page = await fetchWorklogs({
      ...base,
      maxResults: 10,
      filter: { projectIds: ["7"] },
    });
    expect(page.worklogs).toEqual([]);
    expect(calls).toBe(2);
  });
});

const base = {
  apiBaseUrl: "https://api.tempo.io/4",
  accessToken: "at",
  from: "2025-01-01",
  to: "2025-01-07",
};

function worklog(id: number, author = "me") {
  return {
    tempoWorklogId: id,
    issue: { id: String(10000 + id) },
    timeSpentSeconds: 60,
    startDate: "2025-01-01",
    author: { accountId: author },
  };
}

/** Serve `all` in pages honoring offset/limit, like Tempo does. */
function pagedTempo(all: ReturnType<typeof worklog>[]) {
  const calls: Array<{ url: URL; body: unknown }> = [];
  globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    const results = all.slice(offset, offset + limit);
    const next = offset + results.length < all.length ? "next" : undefined;
    return new Response(
      JSON.stringify({ results, metadata: { count: results.length, next } }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return calls;
}

describe("fetchWorklogs paging", () => {
  test("reports nextOffset instead of silently truncating", async () => {
    pagedTempo([worklog(1), worklog(2), worklog(3)]);
    const first = await fetchWorklogs({ ...base, maxResults: 2 });
    expect(first.worklogs.map((w) => w.tempoWorklogId)).toEqual([1, 2]);
    expect(first.nextOffset).toBe(2);
    const second = await fetchWorklogs({
      ...base,
      maxResults: 2,
      offset: first.nextOffset!,
    });
    expect(second.worklogs.map((w) => w.tempoWorklogId)).toEqual([3]);
    expect(second.nextOffset).toBeNull();
  });

  test("client-side author filter keeps scanning pages and reports raw offsets", async () => {
    const all = [
      worklog(1, "other"),
      worklog(2, "me"),
      worklog(3, "other"),
      worklog(4, "me"),
      worklog(5, "me"),
    ];
    pagedTempo(all);
    const page = await fetchWorklogs({
      ...base,
      maxResults: 2,
      authorAccountId: "me",
    });
    expect(page.worklogs.map((w) => w.tempoWorklogId)).toEqual([2, 4]);
    expect(page.nextOffset).toBe(4);
    expect(page.scanned).toBe(4);
  });

  test("issue/project filters go through Tempo's worklog search", async () => {
    const calls = pagedTempo([worklog(1)]);
    await fetchWorklogs({
      ...base,
      maxResults: 10,
      filter: { issueIds: ["10001"], projectIds: ["7"] },
    });
    expect(calls[0]!.url.pathname).toBe("/4/worklogs/search");
    expect(calls[0]!.body).toEqual({
      from: "2025-01-01",
      to: "2025-01-07",
      issueIds: [10001],
      projectIds: [7],
    });
  });

  test("fetchAllWorklogs follows next until exhausted", async () => {
    const all = Array.from({ length: 2500 }, (_, i) => worklog(i + 1));
    const calls = pagedTempo(all);
    const worklogs = await fetchAllWorklogs(base);
    expect(worklogs).toHaveLength(2500);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url.pathname).toBe("/4/worklogs");
  });
});

describe("through the gateway (Task-1608 AC5/AC5b)", () => {
  type Outcome =
    | { ok: true; status: number; body: string; retryAfter: string | null }
    | { ok: false; code: string }
    | "lost";
  /** A counting `tempo.api` port answering `outcomes` in turn (the last repeats). */
  function countingPort(...outcomes: Outcome[]) {
    const requests: TempoGatewayRequest[] = [];
    uninstallPort = installRemoteTempoPort({
      state: () => "ready",
      async call(request) {
        requests.push(structuredClone(request));
        const outcome =
          outcomes[Math.min(requests.length, outcomes.length) - 1]!;
        // The request reached the gateway; its answer did not come back.
        if (outcome === "lost") throw new Error("socket closed after send");
        return outcome;
      },
    });
    return requests;
  }
  let uninstallPort = () => {};
  afterEach(() => {
    uninstallPort();
    uninstallPort = () => {};
  });
  const status = (
    code: number,
    body = "",
    retryAfter: string | null = null,
  ): Outcome => ({ ok: true, status: code, body, retryAfter });
  const gateway = { gateway: true } as const;

  test("a create or an update makes exactly one tempo.api request for 503, 429, failed, unavailable and an answer lost after send", async () => {
    const delays: number[] = [];
    setRetrySleepForTests(async (ms) => {
      delays.push(ms);
    });
    const writes = [
      { route: "worklogs.create", body: { issueId: 1 } },
      { route: "worklogs.update", id: "424242", body: { issueId: 1 } },
    ] as const;
    const outcomes: Array<[Outcome, RegExp]> = [
      [status(503, "busy"), /Tempo API returned HTTP 503: busy/],
      [status(429, "slow", "1"), /Tempo API returned HTTP 429: slow/],
      [
        { ok: false, code: "failed" },
        /The Tempo request failed at the gateway\./,
      ],
      [
        { ok: false, code: "gateway_unavailable" },
        /The credential gateway is unreachable or its answer was lost\./,
      ],
      ["lost", /socket closed after send/],
    ];
    for (const write of writes)
      for (const [outcome, error] of outcomes)
        for (const retry of [undefined, true]) {
          const requests = countingPort(outcome);
          await expect(
            tempoCall(gateway, write, retry ? { retry } : {}),
            `${write.route} ${JSON.stringify(outcome)}`,
          ).rejects.toThrow(error);
          expect(requests).toHaveLength(1);
          expect(requests[0]).toEqual({ query: {}, ...write });
          uninstallPort();
        }
    expect(delays).toEqual([]);
  });

  test("a search answering 429 then 200 makes two requests, waits Retry-After and calls onRetry once", async () => {
    const delays: number[] = [];
    setRetrySleepForTests(async (ms) => {
      delays.push(ms);
    });
    const requests = countingPort(
      status(429, "", "2"),
      status(200, JSON.stringify({ results: [worklog(1)], metadata: {} })),
    );
    const onRetry = vi.fn();
    const page = await fetchWorklogs({
      ...gateway,
      from: "2025-01-01",
      to: "2025-01-07",
      maxResults: 10,
      filter: { projectIds: ["7"] },
      onRetry,
    });
    expect(page.worklogs.map((w) => w.tempoWorklogId)).toEqual([1]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({
      route: "worklogs.search",
      query: { offset: "0", limit: "10" },
      body: { from: "2025-01-01", to: "2025-01-07", projectIds: [7] },
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith({
      attempt: 1,
      delayMs: 2000,
      status: 429,
    });
    expect(delays).toEqual([2000]);
  });

  test("a list answering failed five times makes five requests (the shared attempts), then throws the fixed text", async () => {
    setRetrySleepForTests(async () => {});
    const requests = countingPort({ ok: false, code: "failed" });
    const onRetry = vi.fn();
    await expect(
      fetchWorklogs({ ...gateway, ...range, maxResults: 10, onRetry }),
    ).rejects.toThrow("The Tempo request failed at the gateway.");
    expect(requests).toHaveLength(5);
    expect(onRetry).toHaveBeenCalledTimes(4);
    for (const code of ["timeout", "tempo_busy", "gateway_unavailable"]) {
      uninstallPort();
      const again = countingPort({ ok: false, code }, status(200, "{}"));
      await fetchWorklogs({ ...gateway, ...range, maxResults: 10 });
      expect(again, code).toHaveLength(2);
    }
  });

  test("a fixed refusal is final: a read is not asked again", async () => {
    setRetrySleepForTests(async () => {});
    for (const [code, text] of [
      [
        "key_not_connected",
        "Tempo is not connected at the gateway; add your Tempo API token on the gateway's page.",
      ],
      [
        "tempo_not_offered",
        "This gateway does not offer Tempo; ask its operator to turn it on.",
      ],
      [
        "result_too_large",
        "Tempo's answer is too large for the gateway to forward.",
      ],
    ] as const) {
      const requests = countingPort({ ok: false, code });
      await expect(
        fetchWorklogs({ ...gateway, ...range, maxResults: 10 }),
      ).rejects.toThrow(text);
      expect(requests, code).toHaveLength(1);
      uninstallPort();
    }
  });

  test("Tempo's error text is kept for a status answer; a 401 gets the gateway token remedy", async () => {
    const body = JSON.stringify({ errors: [{ message: "Issue not found" }] });
    countingPort(status(400, body));
    await expect(
      tempoCall(gateway, { route: "worklogs.create", body: {} }),
    ).rejects.toThrow(`Tempo API returned HTTP 400: ${body}`);
    uninstallPort();
    countingPort(status(302, "moved"));
    await expect(
      tempoCall(gateway, { route: "accounts.list", query: {} }),
    ).rejects.toThrow("Tempo API returned HTTP 302: moved");
    uninstallPort();
    countingPort(status(401, "nope"));
    await expect(
      tempoCall(gateway, { route: "worklogs.list", query: {} }),
    ).rejects.toThrow(
      "Tempo rejected the gateway's API token; enter a new one on the gateway's page.",
    );
  });

  test("lists and exports read the same pages as local mode, 1000 per page, the query the local URL carries", async () => {
    const all = Array.from({ length: 2500 }, (_, i) =>
      worklog(i + 1, i % 2 ? "me" : "other"),
    );
    const local = pagedTempo(all);
    const localList = await fetchWorklogs({
      ...base,
      maxResults: 600,
      authorAccountId: "me",
    });
    const localAll = await fetchAllWorklogs(base);
    globalThis.fetch = vi.fn(async () => {
      throw new Error("client mode must not fetch Tempo");
    }) as unknown as typeof fetch;
    const requests: TempoGatewayRequest[] = [];
    uninstallPort = installRemoteTempoPort({
      state: () => "ready",
      async call(request) {
        requests.push(request);
        const offset = Number(request.query.offset);
        const limit = Number(request.query.limit);
        const results = all.slice(offset, offset + limit);
        const next = offset + results.length < all.length ? "next" : undefined;
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ results, metadata: { next } }),
          retryAfter: null,
        };
      },
    });
    expect(
      await fetchWorklogs({
        ...gateway,
        ...range,
        maxResults: 600,
        authorAccountId: "me",
      }),
    ).toEqual(localList);
    expect(await fetchAllWorklogs({ ...gateway, ...range })).toEqual(localAll);
    expect(requests.map((r) => r.query)).toEqual(
      local.map((c) => Object.fromEntries(c.url.searchParams)),
    );
    expect(requests.every((r) => r.route === "worklogs.list")).toBe(true);
    expect(requests.map((r) => r.query.limit)).toContain("1000");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

const range = { from: "2025-01-01", to: "2025-01-07" };
