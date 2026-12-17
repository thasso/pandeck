import { afterEach, describe, expect, it, vi } from "vitest";
import { createJiraApi, type JiraApiAnswer } from "../gatewayTools/jiraApi.ts";
import type { JiraConfig } from "../jiraClient.ts";
import { installRemoteJiraPort } from "../remoteJira.ts";
import { connectWatchJira } from "./watchJira.ts";

const setting = vi.hoisted(() => ({ config: null as JiraConfig | null }));
vi.mock("../jiraSettings.ts", () => ({
  getPinnedJiraReadConfig: async () => setting.config,
  cachedJiraReadConfig: () => setting.config,
}));
const host = "watch-synthetic.atlassian.net";
const token = "fake-watch-token-ignore-never-real";
const accountId = "watching-user";
afterEach(() => {
  vi.unstubAllGlobals();
  setting.config = null;
});

describe.each(["local", "gateway"] as const)(
  "Watch Jira %s transport",
  (mode) => {
    it("resolves the issue and exact anchor, pages with a finite query, and retrieves only a bounded safe excerpt", async () => {
      const basic = {
        atlassianEmail: "fake@example.test",
        atlassianToken: token,
      };
      setting.config = {
        jiraHost: host,
        ...(mode === "gateway" ? { gateway: true } : basic),
      };
      const expected = {
        id: "9",
        created: "2026-03-01T10:00:00.000Z",
        author: { accountId: "external-person" },
      };
      const fetch = vi.fn(async (url: URL) => {
        expect(url.hostname).toBe(host);
        if (url.pathname.endsWith("/myself"))
          return Response.json({ accountId });
        if (url.pathname.endsWith("/issue/TEST-42"))
          return Response.json({ id: "42", key: "TEST-42" });
        if (url.pathname.endsWith("/issue/42/comment/9"))
          return Response.json({
            ...expected,
            body: `${token} ${"a".repeat(8000)}`,
          });
        expect(url.pathname).toBe("/rest/api/3/issue/42/comment");
        expect(Object.fromEntries(url.searchParams)).toEqual({
          startAt: "50",
          maxResults: "50",
          orderBy: "-created",
        });
        return Response.json({
          total: 51,
          startAt: 50,
          maxResults: 50,
          comments: [expected],
        });
      });
      vi.stubGlobal("fetch", fetch);
      const api = createJiraApi(() => {});
      const gateway = vi.fn(
        (request: Parameters<typeof api>[0], signal: AbortSignal) =>
          api(request, {
            clientId: "test-client",
            signal,
            credential: async () => ({
              ok: true,
              credential: JSON.stringify({
                site: host,
                email: basic.atlassianEmail,
                token,
              }),
            }),
          }),
      );
      const uninstall =
        mode === "gateway"
          ? installRemoteJiraPort({ available: () => true, call: gateway })
          : undefined;
      try {
        const jira = await connectWatchJira();
        expect(jira.authority).toEqual({ mode, accountId });
        expect(await jira.issue("TEST-42")).toEqual({
          issueId: "42",
          issueKey: "TEST-42",
        });
        const ref = {
          authorAccountId: "external-person",
          commentId: "9",
          createdAtMs: Date.parse(expected.created),
        };
        expect(await jira.comment("42", "9")).toEqual(ref);
        expect(await jira.page("42", 50)).toEqual({
          total: 51,
          comments: [ref],
        });
        const excerpt = await jira.excerpt("42", "9");
        expect(excerpt).not.toContain(token);
        expect(excerpt).toContain("aaa");
        expect(excerpt.length).toBeLessThanOrEqual(2000);
        if (mode === "gateway")
          expect(gateway).toHaveBeenCalledWith(
            expect.objectContaining({
              query: expect.objectContaining({ watchAccountId: accountId }),
            }),
            expect.any(AbortSignal),
          );
        else expect(gateway).not.toHaveBeenCalled();
        setting.config = null;
        expect(jira.isCurrent()).toBe(false);
      } finally {
        uninstall?.();
      }
    });
  },
);

it.each(["queue", "busy response"])(
  "does not send a Watch gateway request after a settings change in the %s",
  async (wait) => {
    setting.config = { jiraHost: host, gateway: true };
    let respond!: (answer: JiraApiAnswer) => void;
    const response = new Promise<JiraApiAnswer>((resolve) => {
      respond = resolve;
    });
    const availablePage = {
      ok: true,
      body: JSON.stringify({
        startAt: 0,
        maxResults: 50,
        total: 0,
        comments: [],
      }),
    } as const;
    const call = vi
      .fn(async () => availablePage as JiraApiAnswer)
      .mockResolvedValueOnce({ ok: true, body: JSON.stringify({ accountId }) })
      .mockReturnValueOnce(response);
    const uninstall = installRemoteJiraPort(
      { available: () => true, call },
      { inFlight: 1, busyRetryMs: [0] },
    );
    try {
      const jira = await connectWatchJira();
      const first = jira.page("42", 0);
      expect(call).toHaveBeenCalledTimes(2);
      const next = wait === "queue" ? jira.page("42", 0) : first;
      expect(call).toHaveBeenCalledTimes(2);
      setting.config = null;
      respond(
        wait === "queue" ? availablePage : { ok: false, code: "jira_busy" },
      );
      if (wait === "queue") await first;
      await expect(next).rejects.toThrow(/connection changed/);
      await expect(jira.assertCurrent()).rejects.toThrow(/connection changed/);
      expect(call).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
    }
  },
);

it.each(["queued identity", "busy retry"])(
  "checks the poller's dispatch guard again for a %s",
  async (wait) => {
    setting.config = { jiraHost: host, gateway: true };
    let respond!: (answer: JiraApiAnswer) => void;
    const response = new Promise<JiraApiAnswer>((resolve) => {
      respond = resolve;
    });
    const availablePage = {
      ok: true,
      body: JSON.stringify({
        startAt: 0,
        maxResults: 50,
        total: 0,
        comments: [],
      }),
    } as const;
    const call = vi
      .fn(async () => availablePage as JiraApiAnswer)
      .mockResolvedValueOnce({ ok: true, body: JSON.stringify({ accountId }) })
      .mockReturnValueOnce(response);
    const uninstall = installRemoteJiraPort(
      { available: () => true, call },
      { inFlight: 1, busyRetryMs: [0] },
    );
    let cooling = false;
    try {
      const jira = await connectWatchJira(undefined, () => {
        if (cooling) throw new Error("poll cooldown");
      });
      const first = jira.page("42", 0);
      const next = wait === "queued identity" ? jira.assertCurrent() : first;
      expect(call).toHaveBeenCalledTimes(2);
      cooling = true;
      respond(
        wait === "queued identity"
          ? availablePage
          : { ok: false, code: "jira_busy" },
      );
      if (wait === "queued identity") {
        await Promise.all([
          expect(first).resolves.toEqual({ total: 0, comments: [] }),
          expect(next).rejects.toThrow("poll cooldown"),
        ]);
      } else {
        await expect(next).rejects.toThrow("poll cooldown");
      }
      expect(call).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
    }
  },
);

it("doesn't read any upstream resource with Jira disabled", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(connectWatchJira()).rejects.toThrow(/Enable and connect Jira/);
  expect(fetch).not.toHaveBeenCalled();
});
