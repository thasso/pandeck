import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore } from "../db/watchStore.ts";
import type { JiraMutationParams } from "../jiraMutate.ts";
import {
  approvalForId,
  approvalsForSession,
  createApproval,
  grantApprovalForSession,
  resolveApproval,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import { jiraMutateIssueTool } from "../tools/jira/jiraTools.ts";
import { changeWatch } from "./watchCommands.ts";

const config = vi.hoisted(() => ({
  jiraHost: "alpha.atlassian.net",
  atlassianEmail: "approval@example.test",
  atlassianToken: "synthetic-jira-approval-token",
}));
vi.mock("../jiraSettings.ts", async (load) => ({
  ...(await load<typeof import("../jiraSettings.ts")>()),
  getJiraToolConfig: () => ({ ...config }),
  getPinnedJiraReadConfig: async () => ({
    ...config,
    readGeneration: "fixture",
  }),
  cachedJiraReadConfig: () => ({ ...config, readGeneration: "fixture" }),
}));

const site = "alpha.atlassian.net";
const issueKey = "TEST-42";
const comment = {
  operation: "comment",
  issue: issueKey,
  commentBody: "Synthetic post",
} as const;
let sessionId: string;
let sequence = 0;

beforeEach(() => {
  config.jiraHost = site;
  sessionId = `jira-approval-watch-${sequence++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    messageCount: 2,
  });
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  watchStore.removeForSession(sessionId);
  sessionStore.remove(sessionId);
  setApprovalBroadcastForTests(null);
});

function stubJira(postIds: Array<string | null> = ["1001"]) {
  const writes: [method: string, origin: string, path: string][] = [];
  const redirectPolicies: (RequestRedirect | undefined)[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (init.method !== "GET") {
      writes.push([init.method!, url.origin, url.pathname]);
      redirectPolicies.push(init.redirect);
      if (init.method === "POST" && url.pathname.endsWith("/comment")) {
        const id = postIds.shift();
        if (id === null) return Response.json({}, { status: 403 });
        return Response.json({ id }, { status: 201 });
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/mypermissions")) return Response.json({});
    if (url.pathname.endsWith("/myself"))
      return Response.json({ accountId: "poster" });
    if (url.pathname.endsWith(`/issue/${issueKey}`))
      return Response.json({ id: "42", key: issueKey });
    const id = url.pathname.match(/\/issue\/42\/comment\/(\d+)$/)?.[1];
    if (id)
      return Response.json({
        id,
        created: "2026-03-01T10:00:00Z",
        author: { accountId: "poster" },
      });
    throw new Error(`Unexpected Jira read: ${url.pathname}`);
  });
  return { writes, redirectPolicies };
}

async function prepare(...items: NonNullable<JiraMutationParams["items"]>) {
  await jiraMutateIssueTool.execute(
    { items },
    {
      toolCallId: "prepare-jira",
      session: { sessionId, harness: "pi", agentType: "assistant" },
    },
  );
  return approvalsForSession(sessionId).at(-1)!;
}

function watch(approvalId: string, itemIndex: number, afterCommentId: string) {
  return changeWatch(
    {
      kind: "create",
      sessionId,
      site,
      issueKey,
      name: "Watch for replies",
      frequency: "once",
      prompt: "Assess replies.",
      afterCommentId,
      postedComment: { approvalId, itemIndex },
    },
    (id) => id === sessionId,
  );
}

it.each(["manual", "automatic"])(
  "does not dispatch a restored Jira approval on a different site (%s)",
  async (mode) => {
    const { writes } = stubJira();
    if (mode === "automatic")
      grantApprovalForSession(sessionId, "jira:comment", true);
    const card = await prepare(comment);
    expect(Boolean(card.autoApproved)).toBe(mode === "automatic");
    closeDb();
    config.jiraHost = "beta.atlassian.net";
    if (mode === "automatic") await runAutoApprovals(sessionId);
    else await resolveApproval(card.id, "approved");
    expect.soft(writes).toEqual([]);
    expect(approvalForId(card.id)).toMatchObject({
      status: "failed",
      body: { jiraHost: site, items: [{ operation: "comment" }] },
    });
    config.jiraHost = site;
    await expect(watch(card.id, 0, "1001")).rejects.toThrow(
      /no confirmed Jira comment post/,
    );
    expect(watchStore.forSession(sessionId)).toEqual([]);
  },
);

it.each([undefined, "not a site", "https://alpha.atlassian.net/other"])(
  "refuses a mixed local card without a valid site (%s) before either write",
  async (jiraHost) => {
    const { writes } = stubJira();
    const card = createApproval({
      sessionId,
      kind: "jiraIssue",
      title: "Edit and comment",
      body: {
        kind: "jiraIssue",
        ...(jiraHost === undefined ? {} : { jiraHost }),
        items: [
          {
            clientId: "edit",
            issueKey,
            operation: "edit",
            fieldChanges: [
              { fieldId: "summary", label: "Summary", value: "Edited" },
            ],
          },
          {
            clientId: "post",
            issueKey,
            operation: "comment",
            commentBody: comment.commentBody,
            fieldChanges: [],
          },
        ],
      },
    });
    const result = await resolveApproval(card.id, "approved");
    expect.soft(writes).toEqual([]);
    expect(result.card.status).toBe("failed");
  },
);

it("uses the actual confirmed rows of a real, restored mixed Jira result despite duplicate and long labels", async () => {
  const { writes } = stubJira(["1001", "1002", null, "1004"]);
  const longLabel = "synthetic-label-".repeat(16);
  const card = await prepare(
    { ...comment, clientId: "item-2" },
    comment,
    { ...comment, clientId: longLabel },
    { ...comment, clientId: longLabel },
  );
  const { card: settled } = await resolveApproval(card.id, "approved");
  expect(settled.body).toMatchObject({
    items: [
      { clientId: "item-2", resultCommentId: "1001" },
      { clientId: "item-2", resultCommentId: "1002" },
      { clientId: longLabel, error: expect.any(String) },
      { clientId: longLabel, resultCommentId: "1004" },
    ],
  });
  closeDb();
  await expect(watch(card.id, 2, "1004")).rejects.toThrow(
    /no confirmed Jira comment post/,
  );
  await watch(card.id, 1, "1002");
  await watch(card.id, 3, "1004");
  await watch(card.id, 3, "1004"); // A separate deliberate Watch on the same post.
  expect(
    watchStore
      .forSession(sessionId)
      .map(({ progress: { cursor } }) =>
        "commentId" in cursor ? cursor.commentId : undefined,
      )
      .sort(),
  ).toEqual(["1002", "1004", "1004"]);
  expect(writes).toHaveLength(4);
});

it("allows a canonical same-site local approval and binds the Watch to that actual successful post", async () => {
  const { writes, redirectPolicies } = stubJira();
  config.jiraHost = "https://ALPHA.atlassian.net:443/";
  const card = await prepare(comment);
  config.jiraHost = site;
  const { card: settled } = await resolveApproval(card.id, "approved");
  expect(settled).toMatchObject({
    status: "executed",
    body: { jiraHost: "https://ALPHA.atlassian.net:443/" },
  });
  await watch(card.id, 0, "1001");
  expect(watchStore.forSession(sessionId)[0]?.definition.source).toMatchObject({
    site,
    issueKey,
    start: { kind: "afterComment", commentId: "1001" },
  });
  expect(writes).toEqual([
    ["POST", `https://${site}`, `/rest/api/3/issue/${issueKey}/comment`],
  ]);
  expect(redirectPolicies).toEqual(["error"]);
});
