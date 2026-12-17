import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ApprovalCard,
  JiraIssueMutationItemDisplay,
} from "@assistant/shared";
import type { WatchCommand } from "@assistant/shared/watches";
import { approvalStore } from "../db/approvalStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore } from "../db/watchStore.ts";
import { updateJiraSettings } from "../jiraSettings.ts";
import { createApproval } from "../pendingApprovals.ts";
import { changeWatch } from "./watchCommands.ts";

const site = "example.atlassian.net";
const created = Date.parse("2026-03-01T10:00:00Z");
let sessionId: string;
let otherSessionId: string;
let sequence = 0;

beforeEach(async () => {
  sessionId = `posted-comment-${sequence}`;
  otherSessionId = `posted-comment-other-${sequence++}`;
  for (const id of [sessionId, otherSessionId])
    sessionStore.upsert({
      id,
      harness: "pi",
      agentType: "assistant",
      messageCount: 2,
    });
  await updateJiraSettings({
    enabled: true,
    atlassianEmail: "posted@example.test",
    atlassianToken: "synthetic-token",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const id of [sessionId, otherSessionId]) {
    watchStore.removeForSession(id);
    sessionStore.remove(id);
  }
});

/** A fake Jira: who is connected, the issue, and the posted comment's author. */
function stubJira({
  me = "self",
  author = "self",
}: { me?: string; author?: string } = {}) {
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    expect(url.hostname).toBe(site);
    reads.push(url.pathname);
    if (url.pathname === "/rest/api/3/myself")
      return Response.json({ accountId: me });
    if (url.pathname === "/rest/api/3/issue/TEST-42")
      return Response.json({ id: "42", key: "TEST-42" });
    if (url.pathname === "/rest/api/3/issue/42/comment/1001")
      return Response.json({
        id: "1001",
        created: new Date(created).toISOString(),
        author: { accountId: author },
        body: "Synthetic post",
      });
    return new Response("{}", { status: 404 });
  });
  return reads;
}

/** `base` with `patch` applied; an `undefined` in it removes that field. */
type Patch<T> = { [K in keyof T]?: T[K] | undefined };
function patched<T extends object>(base: T, patch: Patch<T>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch))
    if (value === undefined) delete out[key];
    else out[key] = value;
  return out as T;
}

function item(
  patch: Patch<JiraIssueMutationItemDisplay> = {},
): JiraIssueMutationItemDisplay {
  return patched<JiraIssueMutationItemDisplay>(
    {
      clientId: "item-1",
      issueKey: "TEST-42",
      operation: "comment",
      commentBody: "Synthetic post",
      fieldChanges: [],
      resultCommentId: "1001",
    },
    patch,
  );
}

/** A settled Jira card in `owner`'s session, as an executed approval leaves it. */
function postedCard({
  owner = sessionId,
  jiraHost = site,
  items = [item()],
  settled = { status: "executed", decision: "approved" },
}: {
  owner?: string;
  jiraHost?: string;
  items?: JiraIssueMutationItemDisplay[];
  settled?: Pick<ApprovalCard, "status" | "decision">;
} = {}): string {
  const card = createApproval({
    sessionId: owner,
    kind: "jiraIssue",
    title: "Comment on TEST-42",
    body: {
      kind: "jiraIssue",
      jiraHost,
      items: [item({ resultCommentId: undefined })],
    },
  });
  approvalStore.update({
    card: { ...card, ...settled, body: { kind: "jiraIssue", jiraHost, items } },
    context: {},
  });
  return card.id;
}

function create(
  approvalId: string,
  patch: Patch<Extract<WatchCommand, { kind: "create" }>> = {},
): Extract<WatchCommand, { kind: "create" }> {
  return patched<Extract<WatchCommand, { kind: "create" }>>(
    {
      kind: "create",
      sessionId,
      name: "Replies on TEST-42",
      issueKey: "TEST-42",
      afterCommentId: "1001",
      frequency: "once",
      prompt: "Assess the reply.",
      site,
      postedComment: { approvalId, itemIndex: 0 },
    },
    patch,
  );
}

const viewing = (id: string) => id === sessionId;

it("creates a Watch after the confirmed comment, bound to its site and issue", async () => {
  const reads = stubJira();
  const approvalId = postedCard();
  await changeWatch(
    create(approvalId, { authorAccountId: "qa-person" }),
    viewing,
  );
  const [row] = watchStore.forSession(sessionId);
  expect(row?.definition.source).toEqual({
    kind: "jiraComment",
    site,
    issueKey: "TEST-42",
    issueId: "42",
    authorAccountId: "qa-person",
    start: { kind: "afterComment", commentId: "1001" },
  });
  // Starts strictly after the posted comment, so replies since count.
  expect(row?.progress.cursor).toEqual({
    commentId: "1001",
    createdAtMs: created,
  });
  expect(row?.definition.authority).toEqual({
    mode: "local",
    accountId: "self",
  });
  expect(reads).toContain("/rest/api/3/issue/42/comment/1001");
});

it.each([
  ["another session's card", { owner: "other" }],
  [
    "a rejected card",
    { settled: { status: "rejected", decision: "rejected" } },
  ],
  ["a pending card", { settled: { status: "pending" } }],
  ["a failed comment item", { items: [item({ error: "Jira refused it." })] }],
  [
    "a post without Jira's comment ID",
    { items: [item({ resultCommentId: undefined })] },
  ],
  ["a malformed comment ID", { items: [item({ resultCommentId: "1001abc" })] }],
  ["an edit item", { items: [item({ operation: "edit" })] }],
  ["a card with no plain site", { jiraHost: "http://example.atlassian.net" }],
] as const)(
  "refuses %s without reading Jira or saving",
  async (_name, setup) => {
    const reads = stubJira();
    const approvalId = postedCard({
      ...setup,
      ...("owner" in setup ? { owner: otherSessionId } : {}),
    } as Parameters<typeof postedCard>[0]);
    await expect(changeWatch(create(approvalId), viewing)).rejects.toThrow(
      /no confirmed Jira comment post/,
    );
    expect(reads).toEqual([]);
    expect(watchStore.forSession(sessionId).length > 0).toBe(false);
  },
);

it("refuses the wrong card row even when another row has the requested comment", async () => {
  const reads = stubJira();
  const approvalId = postedCard({
    items: [item({ resultCommentId: "1002" }), item()],
  });
  await expect(changeWatch(create(approvalId), viewing)).rejects.toThrow(
    /must be the posted comment's/,
  );
  await expect(
    changeWatch(
      create(approvalId, { postedComment: { approvalId, itemIndex: 2 } }),
      viewing,
    ),
  ).rejects.toThrow(/no confirmed Jira comment post/);
  expect(reads).toEqual([]);
});

it("refuses a missing card and never falls back to starting now", async () => {
  const reads = stubJira();
  await expect(changeWatch(create("appr_missing"), viewing)).rejects.toThrow(
    /no confirmed Jira comment post/,
  );
  expect(reads).toEqual([]);
});

it.each([
  ["another issue", { issueKey: "TEST-43" }],
  ["another comment", { afterCommentId: "1002" }],
  ["no starting comment", { afterCommentId: undefined }],
])("refuses a request naming %s than the card's post", async (_name, patch) => {
  const reads = stubJira();
  const approvalId = postedCard();
  await expect(changeWatch(create(approvalId, patch), viewing)).rejects.toThrow(
    /must be the posted comment's/,
  );
  expect(reads).toEqual([]);
});

it("refuses when the form's site isn't the card's", async () => {
  stubJira();
  const approvalId = postedCard();
  await expect(
    changeWatch(create(approvalId, { site: "other.atlassian.net" }), viewing),
  ).rejects.toThrow(/connection changed since this comment was posted/);
});

it("refuses a stale card from another Jira site before reading the issue", async () => {
  const reads = stubJira();
  const approvalId = postedCard({ jiraHost: "other.atlassian.net" });
  await expect(
    changeWatch(create(approvalId, { site: "other.atlassian.net" }), viewing),
  ).rejects.toThrow(/different site than the one this comment was posted on/);
  expect(reads).toEqual(["/rest/api/3/myself"]);
});

it("refuses when another Jira account is connected than the one that posted", async () => {
  stubJira({ me: "self", author: "previous-account" });
  const approvalId = postedCard();
  await expect(changeWatch(create(approvalId), viewing)).rejects.toThrow(
    /didn't post this comment/,
  );
  expect(watchStore.forSession(sessionId).length > 0).toBe(false);
});

it("requires the card's session to be the one open on the connection", async () => {
  const reads = stubJira();
  const approvalId = postedCard();
  await expect(
    changeWatch(create(approvalId), (id) => id === otherSessionId),
  ).rejects.toThrow(/Open the session/);
  expect(reads).toEqual([]);
});

it("refuses a manual create whose chosen author came from another site", async () => {
  stubJira();
  await expect(
    changeWatch(
      {
        kind: "create",
        sessionId,
        name: "QA reply",
        issueKey: "TEST-42",
        frequency: "once",
        prompt: "Assess the reply.",
        authorAccountId: "qa-person",
        site: "other.atlassian.net",
      },
      viewing,
    ),
  ).rejects.toThrow(/connection changed/);
  expect(watchStore.forSession(sessionId).length > 0).toBe(false);
});
