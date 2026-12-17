import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore } from "../db/watchStore.ts";
import { updateJiraSettings } from "../jiraSettings.ts";
import { FakeRuntimeDriver } from "../test/fakeRuntimeDriver.ts";
import { searchJiraUsers } from "./jiraUserSearch.ts";
import { changeWatch } from "./watchCommands.ts";
import { deliverWatchEvent } from "./watchDelivery.ts";
import { makeWatchPoller } from "./watchPolling.ts";

const now = Date.parse("2026-03-01T10:00:00Z");
const cursor = { createdAtMs: now };
const source = {
  kind: "jiraComment",
  site: "example.atlassian.net",
  issueKey: "TEST-42",
  issueId: "42",
  start: { kind: "now" },
} as const;
const reaction = {
  kind: "promptSession",
  prompt: "Assess the reply.",
} as const;
const authority = { mode: "local", accountId: "self" } as const;
const comment = (id: number) => ({
  id: String(id),
  created: new Date(now + id).toISOString(),
  author: { accountId: "qa" },
  body: "Synthetic reply",
});
const myself = "/rest/api/3/myself";
const issue = "/rest/api/3/issue/TEST-42";
const page = "/rest/api/3/issue/42/comment";
let sessionId: string;
let sequence = 0;

beforeEach(async () => {
  sessionId = `settings-fence-${sequence++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    messageCount: 2,
  });
  await updateJiraSettings({
    enabled: true,
    atlassianEmail: "fence@example.test",
    atlassianToken: "synthetic-token-before",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  watchStore.removeForSession(sessionId);
  sessionStore.remove(sessionId);
});

function bindFetch(read: (url: URL) => Promise<Response>) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(url.hostname).toBe(source.site);
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Basic ${Buffer.from("fence@example.test:synthetic-token-before").toString("base64")}`,
    );
    const offset = url.searchParams.get("startAt");
    requests.push(
      `${url.pathname}${offset === null ? "" : `?startAt=${offset}`}`,
    );
    return url.pathname === myself
      ? Response.json({ accountId: "self" })
      : read(url);
  });
  return requests;
}

function createWatch() {
  return watchStore.create(
    sessionId,
    { name: "QA reply", source, reaction, authority, frequency: "continuous" },
    cursor,
    now,
  );
}

it.each(["disable after page one", "replace before head recheck"])(
  "does not dispatch another poll read when Jira settings %s",
  async (change) => {
    const id = createWatch();
    const requests = bindFetch(async (url) => {
      const startAt = Number(url.searchParams.get("startAt"));
      if (change === "disable after page one" && startAt === 0)
        await updateJiraSettings({ enabled: false });
      if (change === "replace before head recheck" && startAt === 1)
        await updateJiraSettings({ atlassianToken: "synthetic-token-after" });
      return Response.json({
        startAt,
        maxResults: 1,
        total: 2,
        comments: [comment(2 - startAt)],
      });
    });
    await makeWatchPoller().tick(new AbortController().signal);
    expect(requests).toEqual([
      myself,
      `${page}?startAt=0`,
      ...(change === "replace before head recheck"
        ? [`${page}?startAt=1`]
        : []),
    ]);
    expect(watchStore.get(id)?.progress).toMatchObject({
      cursor,
      checkError: expect.stringContaining("connection changed"),
    });
    expect(watchStore.get(id)?.progress.lastMatch).toBeUndefined();
  },
);

it("drops an in-flight people search even when Jira is switched off and back on before it returns", async () => {
  const fetch = vi.fn(async () => {
    await updateJiraSettings({ enabled: false });
    await updateJiraSettings({ enabled: true });
    return Response.json([
      { accountId: "person-1", displayName: "Synthetic person", active: true },
    ]);
  });
  vi.stubGlobal("fetch", fetch);
  await expect(searchJiraUsers("Synthetic")).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("connection changed"),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not read the anchor when Jira is disabled during issue lookup", async () => {
  const requests = bindFetch(async (url) => {
    if (url.pathname !== issue) return Response.json(comment(1));
    await updateJiraSettings({ enabled: false });
    return Response.json({ id: source.issueId, key: source.issueKey });
  });
  await expect(
    changeWatch(
      {
        kind: "create",
        sessionId,
        name: "QA reply",
        issueKey: source.issueKey,
        afterCommentId: "1",
        frequency: "once",
        prompt: reaction.prompt,
      },
      () => true,
    ),
  ).rejects.toThrow(/connection changed/);
  expect(requests).toEqual([myself, issue]);
  expect(watchStore.forSession(sessionId)).toEqual([]);
});

it("does not read another excerpt or deliver when Jira credentials change during delivery", async () => {
  const id = createWatch();
  const row = watchStore.get(id)!;
  const { kind, site, issueId, issueKey } = source;
  watchStore.save(row, {
    ...row,
    progress: {
      cursor,
      lastMatch: {
        id: "test-batch",
        count: 2,
        comments: [1, 2].map((id) => ({
          kind,
          site,
          issueId,
          issueKey,
          commentId: String(id),
          createdAtMs: now + id,
        })),
        matchedAtMs: now,
      },
      delivery: { state: "pending", atMs: now },
    },
  });
  const requests = bindFetch(async (url) => {
    if (url.pathname.endsWith("/1"))
      await updateJiraSettings({ atlassianToken: "synthetic-token-after" });
    return Response.json(comment(Number(url.pathname.split("/").at(-1))));
  });
  const driver = new FakeRuntimeDriver(sessionId);
  await deliverWatchEvent(driver, () => true);
  expect(requests).toEqual([myself, `${page}/1`]);
  expect(driver.promptTexts).toEqual([]);
  expect(watchStore.get(id)?.progress.delivery).toMatchObject({
    state: "pending",
    detail: expect.stringContaining("connection changed"),
  });
});
