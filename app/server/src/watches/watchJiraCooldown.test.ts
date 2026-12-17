import { expect, it, vi } from "vitest";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore } from "../db/watchStore.ts";
import type { JiraApiAnswer } from "../gatewayTools/jiraApi.ts";
import { installRemoteJiraPort } from "../remoteJira.ts";
import { makeWatchPoller } from "./watchPolling.ts";

const config = vi.hoisted(() => ({
  jiraHost: "fake.atlassian.net",
  gateway: true,
  readGeneration: "synthetic",
}));
vi.mock("../jiraSettings.ts", async (load) => ({
  ...(await load<typeof import("../jiraSettings.ts")>()),
  getPinnedJiraReadConfig: async () => config,
  cachedJiraReadConfig: () => config,
}));

const myself = "/rest/api/3/myself";
const healthyPage = "/rest/api/3/issue/41/comment";
const siblingPage = "/rest/api/3/issue/42/comment";
const accountId = "watching-user";
const ok = (body: object): JiraApiAnswer => ({
  ok: true,
  body: JSON.stringify(body),
});

function holdReply() {
  let reply!: (answer: JiraApiAnswer) => void;
  const pending = new Promise<JiraApiAnswer>((resolve) => {
    reply = resolve;
  });
  return { pending, reply };
}

it.each([
  "before final identity dispatch",
  "while final identity is in flight",
])(
  "keeps dispatch and acceptance separate when a gateway Jira 429 arrives %s",
  async (order) => {
    const sessionId = `watch-jira-cooldown-${order}`;
    sessionStore.upsert({
      id: sessionId,
      harness: "pi",
      agentType: "assistant",
    });
    const now = Date.parse("2026-03-01T10:00:00Z");
    const cursor = { createdAtMs: now - 1000 };
    const add = (issueId: string) =>
      watchStore.create(
        sessionId,
        {
          name: `Watch TEST-${issueId}`,
          source: {
            kind: "jiraComment",
            site: config.jiraHost,
            issueId,
            issueKey: `TEST-${issueId}`,
            start: { kind: "now" },
          },
          frequency: "once",
          expiresAtMs: now + 120_000,
          reaction: { kind: "promptSession", prompt: "Assess the reply." },
          authority: { mode: "gateway", accountId },
        },
        cursor,
        now,
      );
    const healthy = add("41");
    const sibling = add("42");
    const page = holdReply();
    const limit = holdReply();
    const finalIdentity = holdReply();
    const identity = ok({ accountId });
    const completePage = ok({
      startAt: 0,
      maxResults: 50,
      total: 1,
      comments: [
        {
          id: "93",
          author: { accountId: "external-person" },
          created: new Date(now - 500).toISOString(),
        },
      ],
    });
    const requests: string[] = [];
    const uninstall = installRemoteJiraPort({
      available: () => true,
      async call({ path, query }) {
        requests.push(path);
        if (path === myself)
          return requests.length === 1 ? identity : finalIdentity.pending;
        expect(query?.watchAccountId).toBe(accountId);
        if (path === healthyPage) return page.pending;
        if (path === siblingPage) return limit.pending;
        throw new Error(`Unexpected Jira fixture path: ${path}`);
      },
    });
    const caller = new AbortController();
    // Neither the poller's Jira port nor assertCurrent is mocked: the second
    // /myself below has passed through connectWatchJira and remoteJira.
    const tick = makeWatchPoller({ now: () => now }).tick(caller.signal);
    const inFlight = order === "while final identity is in flight";
    const initialRequests = [myself, healthyPage, siblingPage];
    const expectedRequests = inFlight
      ? [...initialRequests, myself]
      : initialRequests;
    try {
      await vi.waitFor(() => expect(requests).toEqual(initialRequests));
      if (inFlight) {
        page.reply(completePage);
        // Observe actual dispatch at the gateway boundary before releasing 429.
        await vi.waitFor(() => expect(requests).toEqual(expectedRequests));
      }
      limit.reply({ ok: false, code: "jira_http", status: 429 });
      await vi.waitFor(() =>
        expect(watchStore.get(sibling)?.progress.checkError).toContain(
          "rate limited",
        ),
      );
      expect(watchStore.get(healthy)?.progress).toEqual({ cursor });
      // The poller has now recorded cooldown. Let the already sent verification
      // finish, or release the page which would need to send one only now.
      if (inFlight) finalIdentity.reply(identity);
      else page.reply(completePage);
      await tick;
      expect(requests).toEqual(expectedRequests);
      const progress = watchStore.get(healthy)?.progress;
      if (inFlight) {
        expect(progress).toMatchObject({
          cursor: { commentId: "93", createdAtMs: now - 500 },
          lastMatch: {
            comments: [expect.objectContaining({ commentId: "93" })],
          },
          delivery: { state: "pending" },
        });
      } else {
        expect(progress).toEqual({ cursor });
      }
    } finally {
      caller.abort();
      uninstall();
      await Promise.allSettled([tick]);
      watchStore.removeForSession(sessionId);
      sessionStore.remove(sessionId);
    }
  },
);
