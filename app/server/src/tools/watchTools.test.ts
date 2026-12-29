import { randomUUID } from "node:crypto";
import type { AgentType, ApprovalCard } from "@assistant/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionStore } from "../db/sessionStore.ts";
import { permanentAssistantStore } from "../db/permanentAssistantStore.ts";
import { isJiraWatch, watchStore } from "../db/watchStore.ts";
import { getDb } from "../db/index.ts";
import {
  approvalForId,
  approvalGrantsForSession,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  revokeApprovalGrant,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import {
  gmailBinding,
  gmailFake,
  resetGmailFake,
} from "../test/gmailWatchFake.ts";
import type { WatchJira } from "../watches/watchJira.ts";
import { watchTools } from "./watchTools.ts";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../watches/watchGmail.ts", async () =>
  (await import("../test/gmailWatchFake.ts")).gmailWatchMock(),
);
vi.mock("../watches/watchJira.ts", async (load) => ({
  ...(await load<typeof import("../watches/watchJira.ts")>()),
  connectWatchJira: connect,
}));

let caller: string;
let jira: Pick<
  WatchJira,
  "authority" | "site" | "issue" | "comment" | "assertCurrent" | "isCurrent"
>;
const sessions: string[] = [];
const [read, manage] = watchTools;
const CREATE = {
  operation: "create",
  name: " QA   reply ",
  issueKey: "TEST-42",
  prompt: "Assess it.",
  frequency: "once",
  authorAccountId: "asker",
  afterCommentId: "10",
} as const;

function session(
  agentType: AgentType = "developer",
  requiresEnterprise = false,
) {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType,
    title: "Test session",
    messageCount: 1,
    ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
  });
  sessions.push(id);
  return id;
}

const ctx = (id = caller) => ({
  toolCallId: "watch-tool-call",
  session: {
    sessionId: id,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
});

async function propose(
  request: Record<string, unknown> = CREATE,
  from = caller,
) {
  const result = await manage!.execute({ request }, ctx(from));
  expect(result.terminate).toBe(true);
  const cards = approvalsForSession(from);
  const card = cards.at(-1)!;
  expect(card.body.kind).toBe("watchChange");
  expect(result.content[0]).toMatchObject({ type: "text" });
  expect(JSON.stringify(result.content)).toContain(`pa://approval/${card.id}`);
  return card;
}

function approve(card: ApprovalCard, forSession = false) {
  return resolveApproval(card.id, "approved", undefined, { forSession });
}

async function createWatch() {
  const approval = await propose();
  expect((await approve(approval)).card.status).toBe("executed");
  const row = watchStore.forSession(caller)[0]!;
  if (!isJiraWatch(row)) throw new Error("Expected a Jira Watch");
  return row;
}

beforeEach(() => {
  caller = session();
  jira = {
    site: "watch-test.atlassian.net",
    authority: { mode: "local", accountId: "jira-self" },
    issue: vi.fn(async () => ({ issueKey: "TEST-42", issueId: "42" })),
    comment: vi.fn(async () => ({
      commentId: "10",
      createdAtMs: 2000,
      authorAccountId: "asker",
    })),
    assertCurrent: vi.fn(async () => {}),
    isCurrent: () => true,
  };
  connect.mockReset();
  connect.mockResolvedValue(jira);
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
});

afterEach(() => {
  setApprovalBroadcastForTests(null);
  permanentAssistantStore.clearSessionId();
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
});

it("binds a read-only proposal to the actual default target and Jira issue, and returns the Watch ID after approval", async () => {
  const expiry = Date.now() + 60_000;
  const card = await propose({ ...CREATE, expiresAtMs: expiry });
  expect(watchStore.list()).toEqual([]);
  expect(card).toMatchObject({
    sessionId: caller,
    sourceToolCallId: "watch-tool-call",
    status: "pending",
    body: {
      operation: "create",
      grantEligible: true,
      target: { sessionId: caller, title: "Test session", archived: false },
      settings: {
        name: "QA reply",
        prompt: "Assess it.",
        frequency: "once",
        expiresAtMs: expiry,
        source: {
          site: jira.site,
          issueId: "42",
          issueKey: "TEST-42",
          authorAccountId: "asker",
          start: { kind: "afterComment", commentId: "10" },
        },
      },
    },
  });
  expect(JSON.stringify(card)).not.toContain("jira-self");
  const settled = await approve(card);
  const [row] = watchStore.forSession(caller);
  expect(row?.progress.cursor).toEqual({ createdAtMs: 2000, commentId: "10" });
  expect(settled.card.status).toBe("executed");
  expect(settled.outcomePrompt).toContain(row!.id);
  expect(settled.card.resultSummary).toContain(row!.id);
  await expect(approve(card)).rejects.toThrow("already executed");
  expect(watchStore.list()).toHaveLength(1);
});

it("starts an unanchored Watch at execution, not when it was proposed", async () => {
  const { afterCommentId: _anchor, ...request } = CREATE;
  const clock = vi.spyOn(Date, "now");
  const start = Date.now();
  try {
    clock.mockReturnValue(start);
    const card = await propose(request);
    expect(card.body).toMatchObject({
      settings: { source: { start: { kind: "now" } } },
    });
    clock.mockReturnValue(start + 60_000);
    expect((await approve(card)).card.status).toBe("executed");
    expect(watchStore.forSession(caller)[0]?.progress.cursor).toEqual({
      createdAtMs: start + 60_000,
    });
    expect(jira.comment).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("rejects without writing or adopting a different grant", async () => {
  const card = await propose();
  const { card: settled } = await resolveApproval(card.id, "rejected");
  expect(settled.status).toBe("rejected");
  expect(watchStore.list()).toEqual([]);
  expect(approvalGrantsForSession(caller)).toEqual([]);
});

it("applies and echoes updates, pause, resume and delete only after approval", async () => {
  const { id } = await createWatch();
  const edit = await propose({
    operation: "update",
    id,
    version: 0,
    edit: { prompt: "A new prompt.", frequency: "continuous" },
  });
  expect(edit.body).toMatchObject({
    before: { prompt: "Assess it." },
    settings: { prompt: "A new prompt." },
  });
  expect(watchStore.detail(id)?.prompt).toBe("Assess it.");
  expect((await approve(edit)).card.status).toBe("executed");
  expect(watchStore.detail(id)).toMatchObject({
    version: 1,
    prompt: "A new prompt.",
    frequency: "continuous",
  });
  for (const [operation, state] of [
    ["pause", "paused"],
    ["resume", "active"],
    ["delete", undefined],
  ] as const) {
    const card = await propose({ operation, id, version: 1 });
    expect(watchStore.get(id)?.state).not.toBe(state);
    expect((await approve(card)).card).toMatchObject({
      status: "executed",
      resultSummary: expect.stringContaining(id),
    });
    expect(watchStore.get(id)?.state).toBe(state);
  }
});

it("scopes grants by operation and target, and checks revoked grants again on the idle edge", async () => {
  const other = session();
  grantApprovalForSession(caller, "schedule", true);
  grantApprovalForSession(caller, "jira:comment", true);
  const first = await propose();
  expect(first.autoApproved).toBeUndefined();
  expect((await approve(first, true)).card.status).toBe("executed");
  expect(approvalGrantsForSession(caller).map(({ key }) => key)).toEqual([
    "schedule",
    "jira:comment",
    "watch:create",
  ]);
  const own = watchStore.forSession(caller)[0]!;
  const pause = await propose({ operation: "pause", id: own.id, version: 0 });
  expect(pause.autoApproved).toBeUndefined();
  const cross = await propose({ ...CREATE, targetSessionId: other });
  expect(cross.autoApproved).toBeUndefined();
  expect(cross.body).toMatchObject({
    grantEligible: false,
    target: { sessionId: other },
  });
  const firstAuto = await propose();
  expect(firstAuto.autoApproved).toBe(true);
  expect(watchStore.list()).toHaveLength(1);
  await runAutoApprovals(caller, false);
  expect(approvalForId(firstAuto.id)?.status).toBe("executed");
  expect(watchStore.list()).toHaveLength(2);
  const revoked = await propose();
  revokeApprovalGrant(caller, "watch:create");
  await runAutoApprovals(caller, false);
  expect(approvalForId(revoked.id)?.status).toBe("pending");
  expect(approvalForId(revoked.id)?.autoApproved).toBeUndefined();
  expect(watchStore.list()).toHaveLength(2);
  expect((await approve(cross, true)).card.grantedForSession).toBeUndefined();
  expect(watchStore.forSession(other)).toHaveLength(1);
});

it("does not write under a grant revoked during approved Jira resolution", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  connect.mockResolvedValue({
    ...jira,
    assertCurrent: async () => revokeApprovalGrant(caller, "watch:create"),
  });
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)).toMatchObject({
    status: "failed",
    error: "The session grant was revoked.",
  });
  expect(watchStore.list()).toEqual([]);
});

it("does not execute after the proposing session or reviewed target changes", async () => {
  const target = session();
  const card = await propose({ ...CREATE, targetSessionId: target });
  sessionStore.setArchived(target, true);
  expect((await approve(card)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("target session changed"),
  });
  sessionStore.setArchived(target, false);
  const next = await propose({ ...CREATE, targetSessionId: target });
  connect.mockResolvedValue({
    ...jira,
    assertCurrent: async () => sessionStore.remove(target),
  });
  expect((await approve(next)).card.status).toBe("failed");
  expect(watchStore.list()).toEqual([]);
  connect.mockResolvedValue(jira);
  const last = await propose();
  sessionStore.setArchived(caller, true);
  expect((await approve(last)).card.status).toBe("failed");
  expect(watchStore.list()).toEqual([]);
});

it.each(["site", "account", "mode", "issue", "anchor", "live"] as const)(
  "refuses creation when the reviewed Jira %s changes",
  async (change) => {
    const card = await propose();
    const other = { ...jira };
    if (change === "site") other.site = "elsewhere.atlassian.net";
    if (change === "account")
      other.authority = { ...jira.authority, accountId: "replacement" };
    if (change === "mode")
      other.authority = { ...jira.authority, mode: "gateway" };
    if (change === "issue")
      other.issue = async () => ({ issueId: "999", issueKey: "TEST-42" });
    if (change === "anchor")
      other.comment = async () => ({
        commentId: "10",
        createdAtMs: 1000,
        authorAccountId: "asker",
      });
    if (change === "live") other.isCurrent = () => false;
    vi.mocked(jira.issue).mockClear();
    connect.mockResolvedValue(other);
    expect((await approve(card)).card.status).toBe("failed");
    expect(watchStore.list()).toEqual([]);
    if (change === "site" || change === "account" || change === "mode")
      expect(jira.issue).not.toHaveBeenCalled();
  },
);

it("does not resume under a different Jira connection, but allows a local pause or deletion", async () => {
  const { id } = await createWatch();
  connect.mockRejectedValue(new Error("Offline"));
  expect(
    (await approve(await propose({ operation: "pause", id, version: 0 }))).card
      .status,
  ).toBe("executed");
  const resume = await propose({ operation: "resume", id, version: 0 });
  connect.mockResolvedValue({
    ...jira,
    authority: { ...jira.authority, accountId: "replacement" },
  });
  expect((await approve(resume)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Restore the Watch's Jira connection"),
  });
  expect(watchStore.get(id)?.state).toBe("paused");
  expect(
    (await approve(await propose({ operation: "delete", id, version: 0 }))).card
      .status,
  ).toBe("executed");
});

it("refuses stale versions, state changes, owed prompt edits and ended operations at execution", async () => {
  const { id } = await createWatch();
  const edit = {
    operation: "update",
    id,
    version: 0,
    edit: { prompt: "Another prompt" },
  };
  await expect(propose({ ...edit, version: 9 })).rejects.toThrow("changed");
  const stale = await propose(edit);
  const row = watchStore.get(id)!;
  watchStore.saveDefinition(row, { ...row.definition, name: "Their name" });
  expect((await approve(stale)).card.status).toBe("failed");
  const later = { ...edit, version: 1 };
  const owed = await propose(later);
  const current = watchStore.get(id)!;
  expect(
    watchStore.save(current, {
      ...current,
      progress: {
        ...current.progress,
        delivery: { state: "pending", atMs: Date.now() },
      },
    }),
  ).toBe(true);
  expect((await approve(owed)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("match is waiting"),
  });
  expect(watchStore.detail(id)?.prompt).toBe("Assess it.");
  const pause = await propose({ operation: "pause", id, version: 1 });
  const pending = watchStore.get(id)!;
  expect(watchStore.save(pending, { ...pending, state: "completed" })).toBe(
    true,
  );
  expect((await approve(pause)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("ended"),
  });
  await expect(
    propose({ operation: "resume", id, version: 1 }),
  ).rejects.toThrow("ended");
  expect(
    (await approve(await propose({ operation: "delete", id, version: 1 }))).card
      .status,
  ).toBe("executed");
});

it("refuses an expiry that passes while the card awaits approval", async () => {
  const realNow = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(realNow);
  try {
    const card = await propose({ ...CREATE, expiresAtMs: realNow + 100 });
    clock.mockReturnValue(realNow + 100);
    expect((await approve(card)).card).toMatchObject({
      status: "failed",
      error: expect.stringContaining("expiry"),
    });
    expect(watchStore.list()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it("lists bounded summaries and reads visible details without disclosing authority or hidden targets", async () => {
  const row = await createWatch();
  const hidden = session("personal-assistant");
  const hiddenWatch = watchStore.create(
    hidden,
    row.definition,
    row.progress.cursor,
    Date.now(),
  );
  const other = session();
  watchStore.create(other, row.definition, row.progress.cursor, Date.now());
  const list = await read!.execute({}, ctx());
  expect(list.details).toMatchObject({
    sessionId: caller,
    count: 1,
    watches: [{ id: row.id, version: 0 }],
  });
  expect(JSON.stringify(list.details)).not.toContain("Assess it.");
  const detail = await read!.execute({ id: row.id }, ctx());
  expect(detail.details).toMatchObject({
    id: row.id,
    prompt: "Assess it.",
    version: 0,
  });
  expect(JSON.stringify(detail.details)).not.toMatch(/jira-self|authority/);
  await expect(
    read!.execute({ targetSessionId: hidden }, ctx()),
  ).rejects.toThrow("not available");
  await expect(read!.execute({ id: hiddenWatch }, ctx())).rejects.toThrow(
    "Watch not found",
  );
  await expect(
    propose({ operation: "delete", id: hiddenWatch, version: 0 }),
  ).rejects.toThrow("Watch not found");
  await expect(propose({ ...CREATE, targetSessionId: hidden })).rejects.toThrow(
    "not available",
  );
  permanentAssistantStore.setSessionId(hidden);
  await expect(
    propose({ ...CREATE, targetSessionId: caller }, hidden),
  ).resolves.toMatchObject({ sessionId: hidden });
});

it("reads Slack Watches without authority and pauses, edits and removes them without Slack or Jira", async () => {
  const now = Date.now();
  const source = {
    kind: "slackThreadReply",
    channelId: "C123",
    threadTs: "1717426730.000001",
    actorUserId: "U777",
    start: { kind: "afterRoot" },
  } as const;
  const id = watchStore.createSlack(
    caller,
    {
      name: "Slack thread",
      frequency: "once",
      source,
      authority: { teamId: "T999", userId: "U888", source: "gateway-token" },
      reaction: { kind: "promptSession", prompt: "Assess it." },
    },
    now,
    now,
  );
  expect((await read!.execute({}, ctx())).details).toMatchObject({
    watches: [
      {
        id,
        source: {
          kind: source.kind,
          channelId: source.channelId,
          threadTs: source.threadTs,
        },
      },
    ],
  });
  const detail = (await read!.execute({ id }, ctx())).details;
  expect(detail).toMatchObject({ id, source });
  expect(JSON.stringify(detail)).not.toMatch(
    /T999|U888|authority|gateway-token/,
  );
  // Slack is disabled here: none of these may need it.
  const pause = await propose({ operation: "pause", id, version: 0 });
  expect(pause.body).toMatchObject({ settings: { source, state: "paused" } });
  expect(JSON.stringify(pause)).not.toMatch(/T999|U888|gateway-token/);
  expect((await approve(pause)).card.status).toBe("executed");
  expect(watchStore.get(id)?.state).toBe("paused");
  const edit = await propose({
    operation: "update",
    id,
    version: 0,
    edit: { name: "Renamed thread" },
  });
  expect((await approve(edit)).card.status).toBe("executed");
  expect(watchStore.get(id)?.definition).toMatchObject({
    name: "Renamed thread",
    source,
    authority: { teamId: "T999", userId: "U888", source: "gateway-token" },
  });
  const removal = await propose({ operation: "delete", id, version: 1 });
  expect((await approve(removal)).card.status).toBe("executed");
  expect(watchStore.get(id)).toBeUndefined();
  expect(connect).not.toHaveBeenCalled();
});

it("lists a Gmail Watch by its thread alone, reads its sender only in detail, and pauses, edits and removes it with no Gmail read", async () => {
  resetGmailFake();
  const now = Date.now();
  const binding = gmailBinding("tool");
  const source = {
    kind: "gmailThreadReply",
    threadId: "thread-7",
    senderEmail: "qa@example.com",
  } as const;
  const id = watchStore.createGmail(
    caller,
    {
      name: "Gmail thread",
      frequency: "continuous",
      source,
      authority: binding,
      reaction: { kind: "promptSession", prompt: "Assess it." },
    },
    { gmailSeen: ["m1", "m2"] },
    now,
    now + 60_000,
  );
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      { id, source: { kind: "gmailThreadReply", threadId: "thread-7" } },
    ],
  });
  expect(JSON.stringify(listed)).not.toMatch(
    new RegExp(`qa@example\\.com|${binding.digest}|authority|gmailSeen|"m1"`),
  );
  const detail = (await read!.execute({ id }, ctx())).details;
  expect(detail).toMatchObject({ id, source });
  expect(JSON.stringify(detail)).not.toMatch(
    new RegExp(`${binding.digest}|authority|gmailSeen|"m1"`),
  );
  const pause = await propose({ operation: "pause", id, version: 0 });
  expect(pause.body).toMatchObject({ settings: { source, state: "paused" } });
  expect(JSON.stringify(pause)).not.toContain(binding.digest);
  expect((await approve(pause)).card.status).toBe("executed");
  expect(watchStore.get(id)?.state).toBe("paused");
  const edit = await propose({
    operation: "update",
    id,
    version: 0,
    edit: { name: "Renamed thread" },
  });
  expect((await approve(edit)).card.status).toBe("executed");
  expect(watchStore.get(id)?.definition).toMatchObject({
    name: "Renamed thread",
    source,
    authority: binding,
  });
  expect(watchStore.get(id)?.progress.cursor).toEqual({
    gmailSeen: ["m1", "m2"],
  });
  const removal = await propose({ operation: "delete", id, version: 1 });
  expect((await approve(removal)).card.status).toBe("executed");
  expect(watchStore.get(id)).toBeUndefined();
  expect(gmailFake.calls).toEqual([]);
  expect(connect).not.toHaveBeenCalled();
});

it("never exports enterprise Watch data to an ordinary session or schedules enterprise work into one", async () => {
  const enterprise = session("developer", true);
  await expect(
    propose({ ...CREATE, targetSessionId: caller }, enterprise),
  ).rejects.toThrow("enterprise-required target");
  const card = await propose(CREATE, enterprise);
  expect((await approve(card)).card.status).toBe("executed");
  const [watch] = watchStore.forSession(enterprise);
  await expect(read!.execute({ id: watch!.id }, ctx())).rejects.toThrow(
    "Watch not found",
  );
  await expect(
    propose({ operation: "delete", id: watch!.id, version: 0 }),
  ).rejects.toThrow("Watch not found");
});

it("uses one expiry boundary for agent detail, list filters and cards without changing stored progress", async () => {
  const now = Date.now();
  const expiresAtMs = now + 100;
  const { definition, progress } = await createWatch();
  const rows = (
    [
      ["active"],
      ["paused"],
      ["active", "pending"],
      ["active", "delivering"],
      ["completed", "delivered"],
      ["expired"],
    ] as const
  ).map(([state, delivery]) => {
    const id = watchStore.create(
      caller,
      { ...definition, expiresAtMs },
      progress.cursor,
      now,
    );
    const row = watchStore.get(id)!;
    watchStore.save(row, {
      ...row,
      state,
      progress: delivery
        ? {
            ...row.progress,
            lastMatch: {
              id: "batch",
              count: 1,
              matchedAtMs: now,
              comments: [
                {
                  kind: "jiraComment",
                  site: jira.site,
                  issueId: "42",
                  issueKey: "TEST-42",
                  commentId: "11",
                  createdAtMs: 2001,
                },
              ],
            },
            delivery: { state: delivery, atMs: now },
          }
        : row.progress,
    });
    return watchStore.get(id)!;
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAtMs - 1);
  try {
    expect(
      (await read!.execute({ id: rows[0]!.id }, ctx())).details,
    ).toMatchObject({ state: "active" });
    clock.mockReturnValue(expiresAtMs);
    for (const row of rows) {
      const state = row.state === "completed" ? "completed" : "expired";
      const detail = (await read!.execute({ id: row.id }, ctx())).details;
      expect.soft(detail).toMatchObject({ state });
      if (row.progress.delivery)
        expect(detail).toMatchObject({
          history: [{ delivery: row.progress.delivery }],
        });
      const list = (await read!.execute({ state }, ctx())).details;
      expect.soft(list).toMatchObject({
        watches: expect.arrayContaining([
          expect.objectContaining({ id: row.id, state }),
        ]),
      });
      const card = await propose({
        operation: "delete",
        id: row.id,
        version: 0,
      });
      expect.soft(card.body).toMatchObject({
        settings: {
          state,
          pendingMatch: row.progress.delivery?.state === "delivering",
        },
      });
      expect(watchStore.get(row.id)).toEqual(row);
    }
    expect(
      (await read!.execute({ state: "active" }, ctx())).details,
    ).toMatchObject({ count: 1 });
    expect(
      (await read!.execute({ state: "paused" }, ctx())).details,
    ).toMatchObject({ count: 0 });
  } finally {
    clock.mockRestore();
  }
});

it("rechecks the active Personal Assistant at read, proposal and approval", async () => {
  const previous = session("personal-assistant");
  const active = session("personal-assistant");
  permanentAssistantStore.setSessionId(previous);
  const card = await propose({ ...CREATE, targetSessionId: caller }, previous);
  permanentAssistantStore.setSessionId(active);
  await expect(
    read!.execute({ targetSessionId: caller }, ctx(previous)),
  ).rejects.toThrow("can't use Watch tools");
  await expect(
    manage!.execute({ request: CREATE }, ctx(previous)),
  ).rejects.toThrow("can't use Watch tools");
  expect((await approve(card)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("can't use Watch tools"),
  });
  await expect(
    read!.execute({ targetSessionId: caller }, ctx(active)),
  ).resolves.toMatchObject({ details: { count: 0 } });
});

it("rejects archived and non-user callers even if their persona has the tools", async () => {
  const archived = session("assistant");
  sessionStore.setArchived(archived, true);
  const internal = randomUUID();
  sessionStore.claimScope({
    id: internal,
    scope: "internal",
    harness: "pi",
    agentType: "developer",
  });
  sessions.push(internal);
  for (const id of [archived, internal]) {
    await expect(
      read!.execute({ targetSessionId: caller }, ctx(id)),
    ).rejects.toThrow("can't use Watch tools");
    await expect(manage!.execute({ request: CREATE }, ctx(id))).rejects.toThrow(
      "can't use Watch tools",
    );
  }
  expect(connect).not.toHaveBeenCalled();
});

it("rejects invalid arguments and ineligible calling sessions before any Jira lookup or card", async () => {
  for (const request of [
    { ...CREATE, owner: "user" },
    { ...CREATE, sessionId: caller },
    { ...CREATE, site: jira.site },
    { ...CREATE, newSession: {} },
    { ...CREATE, issueKey: "bad" },
    { ...CREATE, frequency: "maybe" },
    { ...CREATE, targetSessionId: "missing" },
    { operation: "delete", id: "bad", version: 0 },
    {
      operation: "update",
      id: randomUUID(),
      version: 0,
      edit: { issueKey: "OTHER-1" },
    },
  ])
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  await expect(
    manage!.execute({ request: CREATE }, ctx(session("workshop"))),
  ).rejects.toThrow("can't use Watch tools");
  sessionStore.upsert({
    id: caller,
    harness: "pi",
    agentType: "developer",
    mode: "plan",
  });
  await expect(manage!.execute({ request: CREATE }, ctx())).rejects.toThrow(
    "Plan mode",
  );
  await expect(read!.execute({ maxResults: 51 }, ctx())).rejects.toThrow(
    "maxResults",
  );
  expect(connect).not.toHaveBeenCalled();
  expect(approvalsForSession(caller)).toEqual([]);
  expect(watchStore.list()).toEqual([]);
});
