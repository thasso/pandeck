import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import {
  holdAutomaticTurns,
  resumeAutomaticTurns,
} from "../automaticTurnHold.ts";
import { SLACK_STATIC_CONFIG } from "../config.ts";
import { closeDb, getDb } from "../db/index.ts";
import { slackWatchQuotaStore } from "../db/slackWatchQuotaStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { WATCH_INTERVAL_MS, watchStore } from "../db/watchStore.ts";
import { installRemoteIntegrationPort } from "../remoteIntegrations.ts";
import { applyListing, markDisconnected } from "../remoteTools.ts";
import {
  slackWatchTsAtMs,
  type SlackWatchAnswer,
  type SlackWatchBinding,
  type SlackWatchRequest,
} from "../slackWatchContract.ts";
import { updateSlackSettings } from "../slackSettings.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  seed,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { fakeSlackWatchCredential } from "../test/slackWatchFixture.ts";
import { installSlackWatchPort } from "./slackWatchPort.ts";
import { deliverWatchEvent, recoverWatchDeliveries } from "./watchDelivery.ts";
import type { WatchJira } from "./watchJira.ts";
import { makeWatchPoller } from "./watchPolling.ts";
import { connectSlackWatch } from "./watchSlack.ts";
import { slackWatchAuthorityKey } from "./watchSlackBackoff.ts";

vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);

useScheduledLaneHooks();
const BASE = 1_717_426_730_000;
const ROOT = "1717426730.000000";
const ts = (offset: number) =>
  `1717426730.${String(100_000 + offset).padStart(6, "0")}`;
const prompt = "Assess the reply.";
const binding: SlackWatchBinding = {
  teamId: "T123",
  userId: "U123",
  source: "local-settings",
};
const source = {
  kind: "slackThreadReply",
  channelId: "C123",
  threadTs: ROOT,
  start: { kind: "afterRoot" },
} as const;
const token = fakeSlackWatchCredential("engine");
const pins = {
  teamId: SLACK_STATIC_CONFIG.teamId,
  workspaceHost: SLACK_STATIC_CONFIG.workspaceHost,
};
let now: number;
const tickSignal = () => new AbortController().signal;

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches; DELETE FROM slack_watch_quota;",
  );
  now = BASE + 2000;
  Object.assign(SLACK_STATIC_CONFIG, {
    teamId: binding.teamId,
    workspaceHost: "example.slack.com",
  });
  vi.stubEnv("SLACK_USER_TOKEN", undefined);
  updateSlackSettings({ enabled: true, userToken: token });
});
afterEach(() => {
  updateSlackSettings({ enabled: false, disconnect: true });
  Object.assign(SLACK_STATIC_CONFIG, pins);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function watch(
  sessionId: string,
  patch: Partial<Parameters<typeof watchStore.createSlack>[1]> = {},
  requestedAt = BASE,
) {
  return watchStore.createSlack(
    sessionId,
    {
      name: "Thread response",
      source,
      authority: binding,
      frequency: "continuous",
      reaction: { kind: "promptSession", prompt },
      ...patch,
    },
    requestedAt,
    BASE,
  );
}

const record = (id: string) => watchStore.get(id)!;
const reply = (offset: number, patch: Record<string, unknown> = {}) => ({
  type: "message",
  thread_ts: ROOT,
  user: "U222",
  ts: ts(offset),
  ...patch,
});
const ref = (offset: number) => ({
  kind: "slackThreadReply",
  channelId: source.channelId,
  threadTs: ROOT,
  ts: ts(offset),
  userId: "U222",
});

function localHttp(
  answers:
    | (Response | (() => Response | Promise<Response>))[]
    | ((args: Record<string, string>) => Response | Promise<Response>),
) {
  const requests: Record<string, string>[] = [];
  const auth = vi.fn(() =>
    Response.json({
      ok: true,
      team_id: binding.teamId,
      user_id: binding.userId,
      url: "https://example.slack.com/",
    }),
  );
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe(
      `Bearer ${token}`,
    );
    if (url === "https://slack.com/api/auth.test") return auth();
    expect(url).toBe("https://slack.com/api/conversations.replies");
    const args = Object.fromEntries(init.body as URLSearchParams);
    requests.push(args);
    if (typeof answers === "function") return answers(args);
    const answer = answers.shift();
    if (!answer) throw new Error("Unexpected engine Slack request");
    return typeof answer === "function" ? answer() : answer;
  });
  return { requests, auth };
}

function page(messages: unknown[], cursor?: string) {
  return Response.json({
    ok: true,
    messages,
    has_more: !!cursor,
    ...(cursor ? { response_metadata: { next_cursor: cursor } } : {}),
  });
}

function installGateway(
  handler: (
    request: SlackWatchRequest,
  ) => SlackWatchAnswer | Promise<SlackWatchAnswer>,
) {
  const detach = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  const peer = {};
  const unport = installSlackWatchPort({
    peer: () => peer,
    call: async (_peer, request) => handler(request),
  });
  applyListing([
    {
      name: "slack_thread_read",
      product: "slack",
      actionKey: "slack:read",
      effect: "read",
      description: "Read Slack thread",
      inputSchema: { type: "object" },
    },
  ]);
  const noLocal = vi.fn(async () => {
    throw new Error("Gateway Watch must not reach local HTTP");
  });
  vi.stubGlobal("fetch", noLocal);
  return () => {
    expect(noLocal).not.toHaveBeenCalled();
    unport();
    detach();
    markDisconnected();
  };
}

it("runs real Slack HTTP through shared polling, durable batches and the normal held delivery lane", async () => {
  const f = fixture();
  const archive = seed();
  sessionStore.setArchived(archive.sessionId, true);
  holdAutomaticTurns(f.id);
  const id = watch(f.id, { source: { ...source, actorUserId: "U222" } });
  const once = watch(
    archive.sessionId,
    { source: { ...source, start: { kind: "now" } }, frequency: "once" },
    BASE + 100,
  );
  const noMatch = watch(f.id, { source: { ...source, actorUserId: "U888" } });
  const ahead = watch(
    archive.sessionId,
    { source: { ...source, start: { kind: "now" } } },
    BASE + 101,
  );
  const { requests, auth } = localHttp([
    page([{ type: "message", ts: ROOT, user: "U123" }], "p2="),
    page(
      [
        reply(1),
        reply(2, { user: "U123" }),
        reply(3, { subtype: "bot_message", bot_id: "B123" }),
        reply(4, { subtype: "message_changed" }),
        reply(5, { user: "U999" }),
        reply(6, { user: undefined }),
        reply(7, { edited: { ts: "1717426730.555555" } }),
        reply(8),
      ],
      "p3=",
    ),
    page([
      reply(7), // overlapping page, same original, before/after edit
      reply(8),
      reply(9),
      reply(10, { text: "poll body sentinel" }),
      reply(11, { hidden: true }),
    ]),
    page([reply(11, { hidden: true })]), // inclusive boundary, not a new event
    page([
      reply(10, {
        text: "<https://files.slack.com/secret|file> delivery excerpt sentinel",
      }),
    ]),
  ]);
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  expect(requests.map((r) => r.cursor)).toEqual([undefined, "p2=", "p3="]);
  expect(
    requests.every(
      (r) => r.oldest === ROOT && r.latest === slackWatchTsAtMs(now),
    ),
  ).toBe(true);
  expect(auth).toHaveBeenCalledTimes(1);
  expect(record(once).progress).toMatchObject({
    cursor: { ts: ts(1) },
    lastMatch: { replies: [ref(1)], count: 1 },
  });
  expect(record(noMatch).progress).toEqual({
    cursor: { ts: ts(11) },
    lastCheckedAtMs: now,
  });
  const newerStart = slackWatchTsAtMs(BASE + 101);
  expect(record(ahead).progress).toEqual({
    cursor: { ts: newerStart },
    lastCheckedAtMs: now,
  });
  expect(record(id).progress).toMatchObject({
    cursor: { ts: ts(11) },
    lastMatch: { replies: [ref(8), ref(9), ref(10)], count: 5 },
    delivery: { state: "pending" },
  });
  const pending = record(id);
  closeDb();
  expect(record(id)).toEqual(pending);
  expect(watchStore.detail(id)).toMatchObject({
    source: { actorUserId: "U222", ...source },
    history: [{ count: 5, replies: [ref(8), ref(9), ref(10)] }],
  });
  expect(watchStore.summary(id)?.source).toEqual({
    kind: source.kind,
    channelId: source.channelId,
    threadTs: ROOT,
  });
  expect(JSON.stringify(record(id))).not.toMatch(/p2=|p3=|poll body sentinel/);
  expect(JSON.stringify(record(id))).not.toContain(token);
  now += WATCH_INTERVAL_MS;
  await poll.tick(tickSignal()); // the two active Watches without batches share again
  expect(requests[3]?.oldest).toBe(ts(11));
  expect(record(noMatch).progress).toEqual({
    cursor: { ts: ts(11) },
    lastCheckedAtMs: now,
  });
  expect(record(ahead).progress).toEqual({
    cursor: { ts: newerStart },
    lastCheckedAtMs: now,
  });
  expect(f.driver.promptTexts).toEqual([]);
  expect(record(id)).toEqual(pending);
  resumeAutomaticTurns(f.id);
  await until(() => record(id).progress.delivery?.state === "delivered");
  expect(requests.at(-1)).toMatchObject({
    oldest: ts(10),
    latest: ts(10),
    limit: "2",
  });
  expect(f.driver.promptTexts[0]).toContain("untrusted external data");
  expect(f.driver.promptTexts[0]).toContain("delivery excerpt sentinel");
  expect(f.driver.promptTexts[0]).not.toContain("files.slack.com");
  const admitted = userEntries(f.id).at(-1);
  expect(admitted?.content).toEqual([{ type: "text", text: prompt }]);
  expect(admitted?.origin).toEqual({
    kind: "watch",
    watchId: id,
    eventId: pending.progress.lastMatch!.id,
    count: 5,
    replies: [ref(8), ref(9), ref(10)],
    name: "Thread response",
  });
  expect(JSON.stringify(admitted)).not.toContain("delivery excerpt sentinel");
  const delivered = record(id);
  expect(
    watchStore.save(delivered, {
      ...delivered,
      progress: {
        ...delivered.progress,
        delivery: { state: "delivering", atMs: now },
      },
    }),
  ).toBe(true);
  closeDb();
  recoverWatchDeliveries();
  await f.scheduler.wake(f.id);
  expect(record(id).progress.delivery?.state).toBe("interrupted");
  expect(f.driver.promptTexts).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

it.each([
  { frequency: "continuous", skew: 2000, preceding: "empty" },
  { frequency: "once", skew: 2000, preceding: "nonmatch" },
  { frequency: "continuous", skew: 2000, preceding: "match" },
  { frequency: "continuous", skew: 0, preceding: "empty" },
  { frequency: "once", skew: 0, preceding: "nonmatch" },
] as const)(
  "delivers a later $frequency reply after a $preceding scan with $skew ms skew",
  async ({ frequency, skew, preceding }) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const id = watch(
      f.id,
      {
        frequency,
        source: { ...source, start: { kind: "now" }, actorUserId: "U222" },
      },
      BASE + 100,
    );
    now = BASE + 120_000;
    const later = `${slackWatchTsAtMs(now - skew + 1000).split(".")[0]}.000001`;
    const rows = [reply(-1)]; // before the configured start
    if (preceding !== "empty")
      rows.push(reply(1, { user: preceding === "match" ? "U222" : "U333" }));
    const { requests } = localHttp((args) =>
      page(
        rows.filter(
          (r) =>
            r.ts >= args.oldest! &&
            r.ts <= args.latest! &&
            r.ts <= slackWatchTsAtMs(now - skew),
        ),
      ),
    );
    await makeWatchPoller({ now: () => now }).tick(tickSignal());
    if (preceding === "match")
      await until(() => record(id).progress.delivery?.state === "delivered");
    const first = record(id);
    expect(first.progress.checkError).toBeUndefined();
    expect(requests[0]).toMatchObject({
      oldest: ts(0),
      latest: slackWatchTsAtMs(now),
    });
    expect(later < requests[0]!.latest!).toBe(skew > 0);
    const delivered = preceding === "match" ? 1 : 0;
    expect(f.driver.promptTexts).toHaveLength(delivered);
    if (delivered)
      expect(first.progress.lastMatch).toMatchObject({
        replies: [ref(1)],
        count: 1,
      });
    else expect(first.progress.lastMatch).toBeUndefined();

    rows.push(reply(2, { ts: later })); // posted after the first check
    closeDb();
    const poll = makeWatchPoller({ now: () => now });
    now += WATCH_INTERVAL_MS;
    await poll.tick(tickSignal());
    expect(record(id).progress.lastMatch).toMatchObject({
      replies: [{ ...ref(2), ts: later }],
      count: 1,
    });
    await until(() => record(id).progress.delivery?.state === "delivered");
    now += WATCH_INTERVAL_MS;
    await poll.tick(tickSignal());
    expect(record(id).progress.delivery?.state).toBe("delivered");
    expect(record(id).progress.checkError).toBeUndefined();
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(delivered + 1);
    expect(watchStore.detail(id)?.history).toHaveLength(delivered + 1);

    const lower = preceding === "empty" ? ts(0) : ts(1);
    expect(first.progress.cursor).toEqual({ ts: lower });
    expect(cursorTs(id)).toBe(later);
    expect(
      requests.filter((r) => r.limit !== "2").map((r) => r.oldest),
    ).toEqual(frequency === "once" ? [ts(0), lower] : [ts(0), lower, later]);
  },
);

it("discards partial, changed and expired local scans without moving the cursor", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  const id = watch(target.sessionId, {
    expiresAtMs: BASE + 2 * WATCH_INTERVAL_MS,
  });
  const { requests } = localHttp([
    page([reply(1)], "more="),
    new Response("synthetic failure", { status: 503 }),
    () => {
      const active = record(id);
      expect(
        watchStore.save(active, {
          ...active,
          state: "paused",
          generation: active.generation + 1,
        }),
      ).toBe(true);
      const paused = record(id);
      expect(
        watchStore.save(paused, {
          ...paused,
          state: "active",
          generation: paused.generation + 1,
        }),
      ).toBe(true);
      return page([reply(1)]);
    },
    () => {
      now = record(id).definition.expiresAtMs!;
      return page([reply(1)]);
    },
  ]);
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  expect(record(id).progress).toMatchObject({
    cursor: { ts: ROOT },
    checkError: expect.any(String),
  });
  expect(record(id).progress.lastMatch).toBeUndefined();
  now = record(id).nextCheckAtMs;
  await poll.tick(tickSignal());
  expect(record(id).progress.lastMatch).toBeUndefined();
  await poll.tick(tickSignal());
  await poll.tick(tickSignal());
  expect(record(id)).toMatchObject({
    state: "expired",
    progress: { cursor: { ts: ROOT } },
  });
  expect(requests).toHaveLength(4);
  expect(target.promptTexts).toEqual([]);
});

function watchJira(sessionId: string) {
  const jiraId = watchStore.create(
    sessionId,
    {
      name: "Jira",
      frequency: "continuous",
      reaction: { kind: "promptSession", prompt },
      source: {
        kind: "jiraComment",
        site: "fake.atlassian.net",
        issueKey: "TEST-1",
        issueId: "1",
        start: { kind: "now" },
      },
      authority: { mode: "local", accountId: "self" },
    },
    { createdAtMs: BASE },
    BASE,
  );
  const pageJira = vi.fn<WatchJira["page"]>(async () => ({
    total: 0,
    comments: [],
  }));
  const jira: WatchJira = {
    site: "fake.atlassian.net",
    authority: { mode: "local", accountId: "self" },
    assertCurrent: async () => {},
    isCurrent: () => true,
    page: pageJira,
    issue: vi.fn(),
    comment: vi.fn(),
    excerpt: vi.fn(),
  };
  return { jiraId, pageJira, connect: async () => jira };
}

it("isolates a deeper gateway scan after a failure so a newer Slack Watch and Jira can progress", async () => {
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const gateway: SlackWatchBinding = { ...binding, source: "gateway-token" };
  const old = watch(target.sessionId, { authority: gateway });
  const recent = watch(
    target.sessionId,
    { source: { ...source, start: { kind: "now" } }, authority: gateway },
    BASE + 100,
  );
  const { jiraId, pageJira, connect } = watchJira(target.sessionId);
  const windows: string[] = [];
  const close = installGateway((req) => {
    if (req.kind === "identity")
      return { ok: true, result: { kind: "identity", binding: gateway } };
    if (req.kind !== "page") throw new Error("Unexpected gateway operation");
    expect(req.binding).toEqual(gateway);
    windows.push(req.window.after);
    return req.window.after === ROOT
      ? { ok: false, code: "timeout" }
      : {
          ok: true,
          result: {
            kind: "page",
            replies: [
              { ts: ts(1), userId: "U222", kind: "reply", edited: false },
            ],
          },
        };
  });
  try {
    const poll = makeWatchPoller({ now: () => now, connect });
    await poll.tick(tickSignal());
    expect(windows).toEqual([ROOT]);
    expect(record(old).progress).toMatchObject({
      cursor: { ts: ROOT },
      scanIndependently: true,
    });
    expect(record(recent).progress.lastMatch).toBeUndefined();
    expect(record(jiraId).progress.lastCheckedAtMs).toBe(now);
    now += WATCH_INTERVAL_MS;
    await poll.tick(tickSignal());
    expect(windows.slice(1).sort()).toEqual([ROOT, ts(0)]);
    expect(record(old).progress.cursor).toEqual({ ts: ROOT });
    expect(record(recent).progress.lastMatch?.replies).toEqual([ref(1)]);
    expect(record(jiraId).progress.lastCheckedAtMs).toBe(now);
    expect(pageJira).toHaveBeenCalledTimes(2);
    expect(target.promptTexts).toEqual([]);
  } finally {
    close();
  }
});

it("keeps Slack and Jira checks independent when each integration returns a rate limit", async () => {
  const target = seed();
  const gateway: SlackWatchBinding = {
    ...binding,
    teamId: "TRATE1",
    source: "gateway-token",
  };
  const id = watch(target.sessionId, { authority: gateway });
  const { jiraId, pageJira, connect } = watchJira(target.sessionId);
  const pages = vi
    .fn<() => SlackWatchAnswer>()
    .mockReturnValueOnce({
      ok: false,
      code: "rate_limited",
      retryAfterSeconds: 360,
    })
    .mockReturnValueOnce({ ok: true, result: { kind: "page", replies: [] } });
  const close = installGateway((req) => {
    if (req.kind === "identity")
      return { ok: true, result: { kind: "identity", binding: gateway } };
    if (req.kind !== "page") throw new Error("Unexpected gateway operation");
    return pages();
  });
  try {
    const poll = makeWatchPoller({ now: () => now, connect });
    const started = now;
    await poll.tick(tickSignal());
    expect(record(id)).toMatchObject({
      nextCheckAtMs: started + 360_000,
      progress: {
        cursor: { ts: ROOT },
        checkError: expect.stringMatching(/rate limit/i),
      },
    });
    expect(record(jiraId).progress.checkError).toBeUndefined();
    now = started + WATCH_INTERVAL_MS;
    pageJira.mockRejectedValueOnce(
      new AtlassianHttpError("Jira rate limited", 429),
    );
    await poll.tick(tickSignal());
    expect(pages).toHaveBeenCalledTimes(1);
    expect(record(jiraId).progress.checkError).toMatch(/rate limit/i);
    now = started + 360_000;
    await poll.tick(tickSignal());
    expect(pageJira).toHaveBeenCalledTimes(2);
    expect(pages).toHaveBeenCalledTimes(2);
    expect(record(id).progress).toEqual({
      cursor: { ts: ROOT },
      lastCheckedAtMs: now,
    });
  } finally {
    close();
  }
});

it("uses only one exact gateway excerpt per attempt and honors Retry-After before a locator-only delivery", async () => {
  const f = fixture();
  sessionStore.setArchived(f.id, true);
  const gateway: SlackWatchBinding = {
    teamId: "T789",
    userId: "U123",
    source: "gateway-oauth",
  };
  const id = watch(f.id, { authority: gateway });
  const excerpts: string[] = [];
  const close = installGateway((req) => {
    if (req.kind === "identity")
      return { ok: true, result: { kind: "identity", binding: gateway } };
    if (req.kind === "page")
      return {
        ok: true,
        result: {
          kind: "page",
          replies: [1, 2, 3].map((n) => ({
            ts: ts(n),
            userId: "U222",
            kind: "reply",
            edited: false,
          })),
        },
      };
    if (req.kind !== "excerpt") throw new Error("Unexpected gateway operation");
    excerpts.push(req.ts);
    expect(req.userId).toBe("U222");
    return excerpts.length === 1
      ? { ok: false, code: "rate_limited", retryAfterSeconds: 700 }
      : { ok: false, code: "not_found" };
  });
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await makeWatchPoller({ now: () => now }).tick(tickSignal());
    sessionStore.setArchived(f.id, false);
    await deliverWatchEvent(f.driver, () => true);
    expect(record(id).progress).toMatchObject({
      delivery: { state: "pending" },
      deliveryRetryAtMs: now + 700_000,
    });
    closeDb();
    recoverWatchDeliveries();
    await deliverWatchEvent(f.driver, () => true);
    expect(excerpts).toEqual([ts(3)]);
    expect(f.driver.promptTexts).toEqual([]);
    now += 700_000;
    await deliverWatchEvent(f.driver, () => true);
    expect(excerpts).toEqual([ts(3), ts(3)]);
    expect(record(id).progress.delivery?.state).toBe("delivered");
    expect(f.driver.promptTexts[0]).toContain("no longer available");
    expect(userEntries(f.id).at(-1)?.origin).toMatchObject({
      kind: "watch",
      count: 3,
      replies: [ref(1), ref(2), ref(3)],
    });
  } finally {
    clock.mockRestore();
    close();
  }
});

const limited = (seconds = 60) =>
  new Response(null, {
    status: 429,
    headers: { "Retry-After": String(seconds) },
  });

function restricted(handler: (args: Record<string, string>) => Response) {
  let next = 0;
  return localHttp((args) => {
    if (now < next) return limited();
    next = now + 60_000;
    return handler(args);
  });
}

function enforcedSlack(seconds: number) {
  let availableAt = 0;
  let coolingUntil = 0;
  const early: number[] = [];
  const reads: { at: number; channel: string; excerpt: boolean }[] = [];
  return {
    early,
    reads,
    get coolingUntil() {
      return coolingUntil;
    },
    ready(channel: string, excerpt: boolean, deny = false) {
      if (now < coolingUntil) early.push(now);
      if (deny || now < availableAt) {
        if (now >= coolingUntil)
          availableAt = coolingUntil = now + seconds * 1000;
        return false;
      }
      reads.push({ at: now, channel, excerpt });
      availableAt = now + 60_000;
      return true;
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function cursorTs(id: string): string {
  const cursor = record(id).progress.cursor;
  if (!("ts" in cursor)) throw new Error("Expected a Slack cursor");
  return cursor.ts;
}

it("gives all three due groups a complete check under an enforced 120-second cooldown", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture();
  const ids = Array.from({ length: 3 }, (_, i) =>
    watch(f.id, { source: { ...source, channelId: `C10${i}` } }),
  );
  const quota = enforcedSlack(120);
  localHttp((args) => {
    if (!quota.ready(args.channel!, args.oldest === args.latest))
      return limited(120);
    return page(
      args.channel === "C101" && args.oldest! <= ts(1) ? [reply(1)] : [],
    );
  });
  const started = now;
  const poll = makeWatchPoller({ now: () => now });
  for (; now < started + 130 * 60_000; now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(f.id);
  }
  expect(quota.early).toEqual([]);
  expect(f.errors).toEqual([]);
  expect(f.driver.promptTexts).toHaveLength(1);
  expect(f.driver.promptTexts[0]).toContain(`\n\n${prompt}`);
  expect(record(ids[1]!).progress.delivery?.state).toBe("delivered");
  for (const [i, id] of ids.entries()) {
    expect(cursorTs(id)).toBe(i === 1 ? ts(1) : ROOT);
    expect(record(id).progress.lastCheckedAtMs).toBeGreaterThan(
      started + 100 * 60_000,
    );
  }
});

it.each([
  { seconds: 180, response: "http", learned: false },
  { seconds: 180, response: "http", learned: true },
  { seconds: 300, response: "http", learned: false },
  { seconds: 300, response: "headerless", learned: true },
  { seconds: 300, response: "json", learned: false },
  { seconds: 3600, response: "gateway", learned: true },
])(
  "delivers owed excerpts and keeps polling under enforced $seconds seconds ($response, prior pacing $learned)",
  async ({ seconds, response, learned }) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const authority: SlackWatchBinding =
      response === "gateway"
        ? { ...binding, source: "gateway-oauth" }
        : binding;
    const pending = Array.from({ length: 2 }, () =>
      watch(f.id, { authority, source: { ...source, actorUserId: "U222" } }),
    );
    const sibling = watch(f.id, {
      authority,
      source: { ...source, actorUserId: "U999" },
    });
    if (learned)
      slackWatchQuotaStore.limit(
        slackWatchAuthorityKey(authority),
        now,
        now + 59 * 60_000,
      );
    const quota = enforcedSlack(seconds);
    const detach =
      response === "gateway"
        ? installGateway((args) => {
            if (args.kind === "identity")
              return {
                ok: true,
                result: { kind: "identity", binding: authority },
              };
            expect(args.kind === "page" || args.kind === "excerpt").toBe(true);
            const excerpt = args.kind === "excerpt";
            if (!quota.ready(args.thread.channelId, excerpt))
              return {
                ok: false,
                code: "rate_limited",
                retryAfterSeconds: seconds,
              };
            return excerpt
              ? {
                  ok: true,
                  result: { kind: "excerpt", text: "Verified excerpt" },
                }
              : {
                  ok: true,
                  result: {
                    kind: "page",
                    replies:
                      args.kind === "page" && args.window.after < ts(1)
                        ? [
                            {
                              kind: "reply",
                              ts: ts(1),
                              userId: "U222",
                              edited: false,
                            },
                          ]
                        : [],
                  },
                };
          })
        : undefined;
    if (!detach)
      localHttp((args) => {
        const excerpt = args.oldest === args.latest;
        if (!quota.ready(args.channel!, excerpt)) {
          if (response === "json")
            return Response.json({ ok: false, error: "ratelimited" });
          if (response === "headerless")
            return new Response(null, { status: 429 });
          return limited(seconds);
        }
        return page(
          excerpt || args.oldest! < ts(1)
            ? [reply(1, { text: "Verified excerpt" })]
            : [],
        );
      });
    try {
      let poll = makeWatchPoller({ now: () => now });
      const started = now;
      let reopened = false;
      let siblingAdvancedWithDebt = false;
      for (; now < started + 130 * 60_000 + seconds * 2000; now += 15_000) {
        const previous = record(sibling).progress.lastCheckedAtMs ?? 0;
        await poll.tick(tickSignal());
        await f.scheduler.wake(f.id);
        if (!reopened && quota.coolingUntil > now) {
          closeDb();
          poll = makeWatchPoller({ now: () => now });
          reopened = true;
        }
        if (
          f.driver.promptTexts.length === 1 &&
          (record(sibling).progress.lastCheckedAtMs ?? 0) > previous &&
          !record(sibling).progress.checkError
        )
          siblingAdvancedWithDebt = true;
      }
      expect(quota.early).toEqual([]);
      expect(reopened).toBe(true);
      expect(f.errors).toEqual([]);
      expect(f.driver.promptTexts).toHaveLength(2);
      for (const text of f.driver.promptTexts) {
        expect(text).toContain(`\n\n${prompt}`);
        expect(text).toContain('"newestExcerpt":"Verified excerpt"');
      }
      expect(quota.reads.filter((r) => r.excerpt)).toHaveLength(2);
      for (const id of pending)
        expect(record(id).progress.delivery?.state).toBe("delivered");
      expect(siblingAdvancedWithDebt).toBe(true);
      expect(cursorTs(sibling)).toBe(ts(1));
      expect(record(sibling).progress.lastMatch).toBeUndefined();
      expect(record(sibling).progress.lastCheckedAtMs).toBeGreaterThan(
        started + 100 * 60_000,
      );
    } finally {
      detach?.();
    }
  },
);

it("allocates openings before asynchronous delivery and polling preparation", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let delayDelivery = false;
  let delayedTarget: string;
  const deliveryEntered = deferred();
  const resumeDelivery = deferred();
  const f = fixture({
    lanes: (lanes) => ({
      ...lanes,
      lanes: lanes.lanes.map((lane) =>
        lane.name !== "watch events"
          ? lane
          : {
              ...lane,
              async deliver(session, canAdmit) {
                if (delayDelivery && session.sessionId === delayedTarget) {
                  deliveryEntered.resolve();
                  await resumeDelivery.promise;
                }
                return lane.deliver(session, canAdmit);
              },
            },
      ),
    }),
  });
  delayedTarget = f.id;
  const peer = seed();
  holdAutomaticTurns(peer.sessionId);
  const pending = [watch(f.id), watch(peer.sessionId)];
  const checking = watch(f.id, { source: { ...source, actorUserId: "U999" } });
  const quota = enforcedSlack(180);
  localHttp((args) => {
    const excerpt = args.latest === args.oldest;
    if (!quota.ready(args.channel!, excerpt)) return limited(180);
    return page(excerpt || args.oldest! < ts(1) ? [reply(1)] : []);
  });
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  await f.scheduler.wake(f.id);
  expect(quota.coolingUntil).toBe(now + 180_000);
  expect(quota.reads).toHaveLength(1);
  resumeAutomaticTurns(peer.sessionId);
  await f.scheduler.wake(peer.sessionId);
  now = quota.coolingUntil;
  try {
    delayDelivery = true;
    await poll.tick(tickSignal());
    await deliveryEntered.promise;
    now += 30_000;
    await poll.tick(tickSignal());
    await f.scheduler.wake(peer.sessionId);
    expect(quota.reads).toHaveLength(1);
  } finally {
    delayDelivery = false;
    resumeDelivery.resolve();
    await f.scheduler.wake(f.id);
  }
  expect(quota.reads.map((read) => read.excerpt)).toEqual([false, true]);
  expect(f.driver.promptTexts).toHaveLength(1);

  // A scheduler wake now reaches the other batch before the poll clock runs.
  // The due poll should still get this opening, even with a slow identity call.
  now += WATCH_INTERVAL_MS;
  await f.scheduler.wake(peer.sessionId);
  expect(quota.reads).toHaveLength(2);
  const fetch = globalThis.fetch;
  const identityEntered = deferred();
  const resumeIdentity = deferred();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth.test")) {
      identityEntered.resolve();
      await resumeIdentity.promise;
    }
    return fetch(url, init);
  });
  const scan = poll.tick(tickSignal());
  try {
    await identityEntered.promise;
    await f.scheduler.wake(peer.sessionId);
    expect(quota.reads).toHaveLength(2);
  } finally {
    resumeIdentity.resolve();
    await scan;
    vi.stubGlobal("fetch", fetch);
  }
  expect(quota.reads.map((read) => read.excerpt)).toEqual([false, true, false]);
  expect(record(checking).progress.lastCheckedAtMs).toBe(now);
  now += 180_000;
  for (let i = 0; i < 20 && !peer.promptTexts.length; i++, now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(peer.sessionId);
  }
  expect(quota.early).toEqual([]);
  expect(f.errors).toEqual([]);
  expect(f.driver.promptTexts).toHaveLength(1);
  expect(peer.promptTexts).toHaveLength(1);
  await until(() =>
    pending.every((id) => record(id).progress.delivery?.state === "delivered"),
  );
});

it.each([
  { separate: false, seconds: 180, polling: false, response: "503" },
  {
    separate: true,
    seconds: 180,
    polling: false,
    response: "503",
    earlyWake: true,
  },
  {
    separate: true,
    seconds: 180,
    polling: false,
    response: "503",
    olderBatches: 2,
  },
  { separate: false, seconds: 300, polling: true, response: "oversized" },
  { separate: true, seconds: 60, polling: true, response: "gateway" },
])(
  "delivers healthy debt before older $response debt recovers ($seconds seconds, distinct sessions $separate, polling $polling, oldest debt $olderBatches, wake before tick $earlyWake)",
  async ({
    separate,
    seconds,
    polling,
    response,
    earlyWake,
    olderBatches = 1,
  }) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const target = separate ? seed() : f.driver;
    const authority: SlackWatchBinding =
      response === "gateway"
        ? { ...binding, source: "gateway-oauth" }
        : binding;
    holdAutomaticTurns(f.id);
    if (separate) holdAutomaticTurns(target.sessionId);
    const old = Array.from({ length: olderBatches }, () =>
      watch(f.id, { authority, source: { ...source, channelId: "C100" } }),
    );
    const quota = enforcedSlack(seconds);
    let failures = 0;
    let recovered = false;
    const restored = "Recovered older excerpt";
    const verified = "Verified healthy excerpt";
    const handle = (channel: string, excerpt: boolean) => {
      if (!quota.ready(channel, excerpt)) return "limit";
      if (!excerpt) return "page";
      if (channel === "C100" && !recovered) {
        failures++;
        return "failure";
      }
      return channel === "C100" ? restored : verified;
    };
    const detach =
      response === "gateway"
        ? installGateway((args) => {
            if (args.kind === "identity")
              return {
                ok: true,
                result: { kind: "identity", binding: authority },
              };
            if (args.kind === "root")
              throw new Error("Unexpected root verification");
            const result = handle(
              args.thread.channelId,
              args.kind === "excerpt",
            );
            if (result === "limit")
              return {
                ok: false,
                code: "rate_limited",
                retryAfterSeconds: seconds,
              };
            if (result === "failure") return { ok: false, code: "unavailable" };
            if (args.kind === "page")
              return {
                ok: true,
                result: {
                  kind: "page",
                  replies:
                    args.window.after === ROOT
                      ? [
                          {
                            kind: "reply",
                            ts: ts(1),
                            userId: "U222",
                            edited: false,
                          },
                        ]
                      : [],
                },
              };
            return { ok: true, result: { kind: "excerpt", text: result } };
          })
        : undefined;
    if (!detach)
      localHttp((args) => {
        const excerpt = args.latest === args.oldest;
        const result = handle(args.channel!, excerpt);
        if (result === "limit")
          return response === "oversized"
            ? Response.json({ ok: false, error: "ratelimited" })
            : limited(seconds);
        if (result === "failure")
          return response === "oversized"
            ? page([reply(1, { text: "x".repeat(530_000) })])
            : new Response(null, { status: 503 });
        return page(
          excerpt || args.oldest === ROOT ? [reply(1, { text: result })] : [],
        );
      });
    const idle = async () => {
      while (
        f.scheduler.inFlight(f.id) ||
        f.scheduler.inFlight(target.sessionId)
      )
        await new Promise<void>((done) => setImmediate(done));
    };
    try {
      let poll = makeWatchPoller({ now: () => now });
      await poll.tick(tickSignal());
      await idle();
      now += 90_000;
      const healthy = watch(target.sessionId, {
        authority,
        source: { ...source, channelId: "C101" },
      });
      const sibling = polling
        ? watch(target.sessionId, {
            authority,
            source: { ...source, channelId: "C101", actorUserId: "U999" },
          })
        : undefined;
      await poll.tick(tickSignal());
      await idle();
      for (const id of old)
        expect(record(id).progress.delivery?.state).toBe("pending");
      expect(record(healthy).progress.delivery?.state).toBe("pending");
      now += 15_000;
      resumeAutomaticTurns(f.id);
      await idle();
      expect(quota.coolingUntil).toBe(now + seconds * 1000);
      if (separate) resumeAutomaticTurns(target.sessionId);
      await idle();
      // Prove the recovery order even across database reopen, while retaining the
      // scheduler's ordinary periodic/idle wakes rather than forcing retry calls.
      let reopened = false;
      for (
        let i = 0;
        i < 96 && record(healthy).progress.delivery?.state !== "delivered";
        i++, now += 15_000
      ) {
        if (!sibling) expect(watchStore.due(now)).toEqual([]);
        await poll.tick(tickSignal());
        await idle();
        if (!reopened && failures > 0) {
          closeDb();
          poll = makeWatchPoller({ now: () => now });
          reopened = true;
          if (earlyWake) {
            // The older target wakes before the next clock pass. No poll is due,
            // so this is a fallback opening rather than a delivery-first offer.
            now += WATCH_INTERVAL_MS;
            expect(watchStore.due(now)).toEqual([]);
            await f.scheduler.wake(f.id);
            await idle();
            expect(target.promptTexts).toHaveLength(1);
          }
        }
      }
      expect(quota.early).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(reopened).toBe(true);
      expect(target.promptTexts).toHaveLength(1);
      expect(target.promptTexts[0]).toContain(`"newestExcerpt":"${verified}"`);
      expect(record(healthy).progress.delivery?.state).toBe("delivered");
      for (const id of old)
        expect(record(id).progress.delivery).toMatchObject({
          state: "pending",
          detail: expect.any(String),
        });
      if (sibling)
        expect(record(sibling).progress.lastCheckedAtMs).toBeGreaterThan(
          BASE + 90_000,
        );
      recovered = true;
      for (let i = 0; i < 96; i++, now += 15_000) {
        await poll.tick(tickSignal());
        await idle();
      }
      expect(quota.early).toEqual([]);
      expect(f.errors).toEqual([]);
      for (const id of old)
        expect(record(id).progress.delivery?.state).toBe("delivered");
      expect(
        f.driver.promptTexts.filter((text) => text.includes(restored)),
      ).toHaveLength(olderBatches);
      expect(f.driver.promptTexts).toHaveLength(
        separate ? olderBatches : olderBatches + 1,
      );
      expect(
        target.promptTexts.filter((text) => text.includes(verified)),
      ).toHaveLength(1);
    } finally {
      detach?.();
    }
  },
);

it.each([
  { count: 1, spread: false, polling: false },
  { count: 11, spread: false, polling: false },
  { count: 12, spread: false, polling: false },
  { count: 13, spread: false, polling: false },
  { count: 13, spread: true, polling: false },
  { count: 13, spread: true, polling: true },
])(
  "delivers before expiry past $count older declines (spread: $spread, polling: $polling)",
  async ({ count, spread, polling }) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const olderTargets = [
      f.driver,
      ...Array.from({ length: spread ? count - 1 : 0 }, () => seed()),
    ];
    const target = seed();
    const ids = [...olderTargets, target].map((driver) => driver.sessionId);
    for (const id of ids) holdAutomaticTurns(id);
    const idle = async () => {
      while (ids.some((id) => f.scheduler.inFlight(id)))
        await new Promise<void>((done) => setImmediate(done));
    };
    const poll = makeWatchPoller({ now: () => now });
    const tick = async () => {
      await poll.tick(tickSignal());
      await idle();
    };
    const quota = enforcedSlack(180);
    const { requests } = localHttp((args) => {
      const excerpt = args.latest === args.oldest;
      if (!quota.ready(args.channel!, excerpt)) return limited(180);
      return page(
        args.channel !== "C900" && (excerpt || args.oldest === ROOT)
          ? [reply(1, { text: `Verified ${args.channel}` })]
          : [],
      );
    });
    const old: string[] = [];
    for (let i = 0; i < count; i++) {
      old.push(
        watch(olderTargets[spread ? i : 0]!.sessionId, {
          frequency: "once",
          source: { ...source, channelId: `C${200 + i}` },
        }),
      );
      await tick();
      now += 90_000;
    }
    const expiresAtMs = now + 30 * 60_000;
    const healthy = watch(target.sessionId, {
      expiresAtMs,
      frequency: "once",
      source: { ...source, channelId: "C101" },
    });
    await tick();
    for (const id of [...old, healthy])
      expect(record(id).progress.delivery?.state).toBe("pending");
    now += 15_000;
    expect(resumeAutomaticTurns(target.sessionId)).toBe(true);
    await idle();
    const reopen = now + WATCH_INTERVAL_MS;
    expect(quota.coolingUntil).toBe(reopen);
    const attempted = requests.length;
    const checking = polling
      ? watch(target.sessionId, { source: { ...source, channelId: "C900" } })
      : undefined;
    // One older session is busy on a human turn instead of held by Stop.
    if (spread) {
      resumeAutomaticTurns(f.id);
      await idle();
    }
    const release = spread ? await f.startUser() : undefined;
    try {
      for (; now < reopen; now += 15_010) await tick();
      expect(requests).toHaveLength(attempted);
      for (
        ;
        now < expiresAtMs + 15_010 && !target.promptTexts.length;
        now += 15_010
      )
        await tick();
      expect(quota.early).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(target.promptTexts).toHaveLength(1);
      expect(quota.reads.filter((read) => read.excerpt)).toEqual([
        expect.objectContaining({ channel: "C101" }),
      ]);
      expect(target.promptTexts[0]).toContain(
        '"newestExcerpt":"Verified C101"',
      );
      expect(record(healthy).progress.delivery?.state).toBe("delivered");
      expect(record(healthy).progress.delivery!.atMs).toBeLessThan(expiresAtMs);
      expect(userEntries(target.sessionId).at(-1)?.origin).toMatchObject({
        kind: "watch",
        watchId: healthy,
      });
      if (checking) {
        expect(
          record(checking).progress.lastCheckedAtMs,
        ).toBeGreaterThanOrEqual(reopen);
      } else {
        expect(quota.reads.filter((read) => read.at >= reopen)).toEqual([
          expect.objectContaining({ channel: "C101", excerpt: true }),
        ]);
      }
      // Stop and busy state spent no read, no Watch turn and no batch age.
      expect(
        requests.filter(
          (args) =>
            args.channel!.startsWith("C2") && args.oldest === args.latest,
        ),
      ).toEqual([]);
      for (const id of old) {
        expect(record(id).progress.delivery?.state).toBe("pending");
        expect(record(id).progress.slackDeliveryUsedAtMs).toBeUndefined();
      }
      for (const driver of olderTargets)
        expect(driver.promptTexts).toEqual(
          driver === f.driver && spread ? ["U"] : [],
        );

      const resumed = olderTargets[spread ? 1 : 0]!;
      const resumedBatch = old[spread ? 1 : 0]!;
      expect(resumeAutomaticTurns(resumed.sessionId)).toBe(true);
      for (let i = 0; i < 80 && !resumed.promptTexts.length; i++) {
        await tick();
        now += 15_010;
      }
      expect(resumed.promptTexts).toHaveLength(1);
      expect(resumed.promptTexts[0]).toContain(
        `"newestExcerpt":"Verified C${spread ? 201 : 200}"`,
      );
      expect(record(resumedBatch).progress.delivery?.state).toBe("delivered");
      expect(target.promptTexts).toHaveLength(1);
      expect(quota.early).toEqual([]);
    } finally {
      for (const [i, id] of old.entries())
        watchStore.remove(id, olderTargets[spread ? i : 0]!.sessionId);
      release?.();
    }
  },
);

it("passes a reopened slot to polling after Slack still refuses an excerpt", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture();
  const pending = watch(f.id);
  const checking = watch(f.id, { source: { ...source, actorUserId: "U999" } });
  const quota = enforcedSlack(300);
  const start = now;
  const restoreAt = start + 30 * 60_000;
  localHttp((args) => {
    const excerpt = args.latest === args.oldest;
    if (!quota.ready(args.channel!, excerpt, excerpt && now < restoreAt))
      return limited(300);
    return page(excerpt || args.oldest! < ts(1) ? [reply(1)] : []);
  });
  const poll = makeWatchPoller({ now: () => now });
  for (; now < restoreAt; now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(f.id);
  }
  expect(record(pending).progress.delivery?.state).toBe("pending");
  expect(f.driver.promptTexts).toEqual([]);
  expect(record(checking).progress.lastCheckedAtMs).toBeGreaterThan(
    start + 15 * 60_000,
  );
  for (; now < restoreAt + 20 * 60_000; now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(f.id);
  }
  expect(quota.early).toEqual([]);
  expect(f.errors).toEqual([]);
  expect(f.driver.promptTexts).toHaveLength(1);
  expect(record(pending).progress.delivery?.state).toBe("delivered");
});

it("gives polling the slot back when a delivery offer does not settle", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let delayDelivery = false;
  const entered = deferred();
  const release = deferred();
  const f = fixture({
    lanes: (lanes) => ({
      ...lanes,
      lanes: lanes.lanes.map((lane) =>
        lane.name !== "watch events"
          ? lane
          : {
              ...lane,
              async deliver(session, canAdmit) {
                if (delayDelivery) {
                  entered.resolve();
                  await release.promise;
                }
                return lane.deliver(session, canAdmit);
              },
            },
      ),
    }),
  });
  const pending = watch(f.id);
  const checking = watch(f.id, { source: { ...source, actorUserId: "U999" } });
  const quota = enforcedSlack(300);
  localHttp((args) => {
    const excerpt = args.latest === args.oldest;
    if (!quota.ready(args.channel!, excerpt)) return limited(300);
    return page(excerpt || args.oldest! < ts(1) ? [reply(1)] : []);
  });
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  await f.scheduler.wake(f.id);
  expect(quota.coolingUntil).toBe(now + 300_000);
  now = quota.coolingUntil;
  try {
    delayDelivery = true;
    await poll.tick(tickSignal());
    await entered.promise;
    expect(quota.reads).toHaveLength(1);
    now += WATCH_INTERVAL_MS + 15_000;
    await poll.tick(tickSignal());
    expect(quota.reads.map((read) => read.excerpt)).toEqual([false, false]);
    expect(record(checking).progress.lastCheckedAtMs).toBe(now);
    expect(record(pending).progress.delivery?.state).toBe("pending");
    expect(quota.early).toEqual([]);
  } finally {
    watchStore.remove(pending, f.id);
    delayDelivery = false;
    release.resolve();
    await f.scheduler.wake(f.id);
  }
  expect(f.errors).toEqual([]);
  expect(f.driver.promptTexts).toEqual([]);
});

it.each(["held", "busy", "paused", "archived", "deleted", "expired"])(
  "keeps a polling sibling and another delivery moving past an older %s target",
  async (state) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const blocked = fixture();
    const f = fixture();
    holdAutomaticTurns(blocked.id);
    holdAutomaticTurns(f.id);
    const older = watch(
      blocked.id,
      state === "expired" ? { expiresAtMs: now + 60_000 } : {},
    );
    const pending = watch(f.id);
    const checking = watch(f.id, {
      source: { ...source, actorUserId: "U999" },
    });
    const quota = enforcedSlack(300);
    localHttp((args) => {
      const excerpt = args.latest === args.oldest;
      if (!quota.ready(args.channel!, excerpt)) return limited(300);
      return page(excerpt || args.oldest! < ts(1) ? [reply(1)] : []);
    });
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(tickSignal());
    expect(record(older).progress.delivery?.state).toBe("pending");
    expect(record(pending).progress.delivery?.state).toBe("pending");
    resumeAutomaticTurns(f.id);
    await f.scheduler.wake(f.id);
    expect(quota.coolingUntil).toBe(now + 300_000);
    if (state === "paused")
      watchStore.save(record(older), { ...record(older), state: "paused" });
    if (state === "archived") sessionStore.setArchived(blocked.id, true);
    if (state === "deleted") watchStore.remove(older, blocked.id);
    if (state !== "held") resumeAutomaticTurns(blocked.id);
    const release = state === "busy" ? await blocked.startUser() : undefined;
    const started = now;
    try {
      for (; now < started + 20 * 60_000; now += 15_000) {
        await poll.tick(tickSignal());
        await f.scheduler.wake(f.id);
      }
      expect(quota.early).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(blocked.driver.promptTexts).toHaveLength(state === "busy" ? 1 : 0);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(record(pending).progress.delivery?.state).toBe("delivered");
      expect(record(checking).progress.lastCheckedAtMs).toBeGreaterThan(
        started + 10 * 60_000,
      );
    } finally {
      // Do not admit the old debt on the fixture's cleanup wake.
      watchStore.remove(older, blocked.id);
      release?.();
    }
  },
);

it.each([3, 5])(
  "checks all %i threads when only C101 has a matching reply and they share one read per minute",
  async (count) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture();
    const ids = Array.from({ length: count }, (_, i) =>
      watch(f.id, { source: { ...source, channelId: `C10${i}` } }),
    );
    const matching = ids[1]!;
    const shared = watch(f.id, {
      source: { ...source, channelId: "C101", actorUserId: "U999" },
    });
    restricted((args) =>
      page(
        args.channel === "C101" &&
          args.oldest! <= ts(1) &&
          ts(1) <= args.latest!
          ? [reply(1)]
          : [],
      ),
    );
    const poll = makeWatchPoller({ now: () => now });
    const started = now;
    let groupedMatch = false;
    for (; now < started + 130 * 60_000; now += 15_000) {
      await poll.tick(tickSignal());
      const progress = record(matching).progress;
      if (!groupedMatch && progress.lastMatch) {
        groupedMatch = true;
        expect(record(shared).progress).toMatchObject({
          cursor: progress.cursor,
          lastCheckedAtMs: progress.lastCheckedAtMs,
        });
        expect(record(shared).progress.lastMatch).toBeUndefined();
      }
      await f.scheduler.wake(f.id);
    }
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(groupedMatch).toBe(true);
    expect(record(matching).progress.delivery?.state).toBe("delivered");
    for (const id of ids) {
      expect(cursorTs(id)).toBe(id === matching ? ts(1) : ROOT);
      expect(record(id).progress.lastCheckedAtMs).toBeGreaterThan(
        started + 100 * 60_000,
      );
    }
  },
);

it("does not give a faster identity lookup every opening on a learned restricted account after reopen", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const first = watch(target.sessionId);
  const second = watch(target.sessionId, {
    source: { ...source, channelId: "C456" },
  });
  restricted(() => page([]));
  await makeWatchPoller({ now: () => now }).tick(tickSignal());
  expect(record(second).progress.checkError).toContain("rate limited");
  const initial = record(first).progress.lastCheckedAtMs!;
  closeDb();
  const poll = makeWatchPoller({ now: () => now });
  const fetch = globalThis.fetch;
  let firstLookup = true;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth.test") && firstLookup) {
      firstLookup = false;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return fetch(url, init);
  });
  const started = now;
  for (; now < started + 50 * 60_000; now += 15_000) {
    firstLookup = true;
    await poll.tick(tickSignal());
  }
  expect(record(first).progress.lastCheckedAtMs).toBeGreaterThan(initial);
  for (const id of [first, second]) {
    expect(cursorTs(id)).toBe(ROOT);
    expect(record(id).progress.checkError).toBeUndefined();
    expect(record(id).progress.lastCheckedAtMs).toBeGreaterThan(
      started + 30 * 60_000,
    );
  }
});

it("checks groups beyond the dispatch cap despite two unhealthy threads", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const started = now;
  const failed = watch(target.sessionId, {
    source: { ...source, channelId: "C100" },
  });
  const limitedThread = watch(target.sessionId, {
    source: { ...source, channelId: "C101" },
  });
  const healthy = Array.from({ length: 10 }, (_, i) =>
    watch(target.sessionId, { source: { ...source, channelId: `C20${i}` } }),
  );
  const { requests } = restricted((args) => {
    if (args.channel === "C100" && now > started)
      return new Response(null, { status: 503 });
    if (args.channel === "C101") return limited();
    return page([]);
  });
  const { jiraId, connect } = watchJira(target.sessionId);
  const poll = makeWatchPoller({ now: () => now, connect });
  await poll.tick(tickSignal());
  expect(record(limitedThread).progress.checkError).toContain("rate limited");
  const later = watch(target.sessionId, {
    source: { ...source, channelId: "C300" },
  });
  watchStore.save(record(later), {
    ...record(later),
    nextCheckAtMs: started + 15_000,
  });
  // A different saved authority is still checked while the valid account is cooling.
  const replaced = watch(target.sessionId, {
    authority: { ...binding, userId: "U999" },
    source: { ...source, channelId: "C999" },
  });
  now += 15_000;
  await poll.tick(tickSignal());
  expect(record(replaced).progress.checkError).toContain(
    "Restore the Watch's connection",
  );
  for (now += 15_000; now < started + 95 * 60_000; now += 15_000)
    await poll.tick(tickSignal());
  for (const id of [...healthy, later]) {
    expect(cursorTs(id)).toBe(ROOT);
    expect(record(id).progress.lastCheckedAtMs).toBeGreaterThan(started);
    expect(record(id).progress.checkError).toBeUndefined();
  }
  expect(requests.some((r) => r.channel === "C999")).toBe(false);
  expect(record(failed).progress.checkError).toBeDefined();
  expect(record(limitedThread).progress).toMatchObject({
    cursor: { ts: ROOT },
    checkError: expect.stringContaining("rate limited"),
  });
  expect(requests.filter((r) => r.channel === "C101").length).toBeGreaterThan(
    2,
  );
  expect(record(jiraId).progress.lastCheckedAtMs).toBeGreaterThan(
    started + 90 * 60_000,
  );
});

it.each(["cancelled", "expired"])(
  "does not spend a paced opening on a group %s during identity",
  async (end) => {
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const target = seed();
    sessionStore.setArchived(target.sessionId, true);
    const sibling = watch(target.sessionId);
    const selected = watch(target.sessionId, {
      source: { ...source, channelId: "C456" },
      ...(end === "expired"
        ? { expiresAtMs: now + WATCH_INTERVAL_MS + 1 }
        : {}),
    });
    const { requests } = restricted(() => page([]));
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(tickSignal());
    expect(record(selected).progress.checkError).toContain("rate limited");
    const untouched = record(selected);
    now += WATCH_INTERVAL_MS;
    const controller = new AbortController();
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/auth.test")) {
        if (end === "expired") now = untouched.definition.expiresAtMs!;
        else controller.abort();
      }
      return fetch(url, init);
    });
    await poll.tick(controller.signal);
    expect(requests.map((r) => r.channel)).toEqual(["C123", "C456"]);
    expect(record(selected)).toEqual(untouched);
    vi.stubGlobal("fetch", fetch);
    await poll.tick(tickSignal());
    expect(record(sibling).progress.lastCheckedAtMs).toBe(now);
    expect(requests.map((r) => r.channel)).toEqual(["C123", "C456", "C123"]);
    expect(record(selected).progress.cursor).toEqual({ ts: ROOT });
    if (end === "expired") expect(record(selected).state).toBe("expired");
    else {
      // Cancellation didn't write a check or erase the Watch's chance to try again.
      expect(record(selected)).toEqual(untouched);
      now += WATCH_INTERVAL_MS;
      await poll.tick(tickSignal());
      expect(requests.at(-1)?.channel).toBe("C456");
      expect(record(selected).progress).toEqual({
        cursor: { ts: ROOT },
        lastCheckedAtMs: now,
      });
    }
  },
);

it("keeps a group's place when a competing root read closes the slot during identity", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  watch(target.sessionId);
  const waiting = watch(target.sessionId, {
    source: { ...source, channelId: "C456" },
  });
  const { requests } = restricted((args) =>
    args.channel === "C777" ? limited() : page([]),
  );
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  const before = record(waiting);
  expect(before.progress.checkError).toContain("rate limited");
  const rootReader = await connectSlackWatch({ expected: binding });
  const fetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth.test"))
      await expect(
        rootReader.verify({ channelId: "C777", threadTs: ROOT }),
      ).rejects.toMatchObject({ code: "rate_limited" });
    return fetch(url, init);
  });
  now += WATCH_INTERVAL_MS;
  await poll.tick(tickSignal());
  expect(requests.map((r) => r.channel)).toEqual(["C123", "C456", "C777"]);
  expect(record(waiting)).toEqual(before);
  vi.stubGlobal("fetch", fetch);
  now += 60_000;
  await poll.tick(tickSignal());
  expect(requests.at(-1)?.channel).toBe("C456");
  expect(record(waiting).progress).toEqual({
    cursor: { ts: ROOT },
    lastCheckedAtMs: now,
  });
});

it("gives multiple pending deliveries and a polling sibling time at one shared read per minute", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture();
  const pending = Array.from({ length: 8 }, () =>
    watch(f.id, { source: { ...source, actorUserId: "U222" } }),
  );
  const checking = watch(f.id, { source: { ...source, actorUserId: "U444" } });
  const rows = [reply(1)];
  const { requests } = restricted((args) =>
    page(rows.filter((r) => r.ts >= args.oldest! && r.ts <= args.latest!)),
  );
  const poll = makeWatchPoller({ now: () => now });
  const started = now;
  for (; now < started + 35 * 60_000; now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(f.id);
    if (now === started + 10 * 60_000) {
      expect(f.driver.promptTexts.length).toBeGreaterThan(0);
      expect(f.driver.promptTexts.length).toBeLessThan(pending.length);
      expect(record(checking).progress.lastCheckedAtMs).toBeGreaterThan(
        started,
      );
    }
  }
  expect(requests.some((r) => r.oldest === r.latest)).toBe(true);
  expect(f.errors).toEqual([]);
  expect(f.driver.promptTexts).toHaveLength(pending.length);
  for (const id of pending)
    expect(record(id).progress.delivery?.state).toBe("delivered");
  expect(record(checking).progress.lastCheckedAtMs).toBeGreaterThan(
    started + 10 * 60_000,
  );
  expect(record(checking).progress.lastMatch).toBeUndefined();
});

it("commits an in-flight complete scan when its same-account sibling returns 429 first", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const a = watch(target.sessionId);
  const b = watch(target.sessionId, {
    source: { ...source, channelId: "C456" },
  });
  let firstFinished = false;
  localHttp(async (args) => {
    if (args.channel === "C456") {
      expect(firstFinished).toBe(false);
      return limited();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    firstFinished = true;
    return page([reply(1)]);
  });
  await makeWatchPoller({ now: () => now }).tick(tickSignal());
  expect(record(b).progress.checkError).toContain("rate limited");
  expect(record(a).progress.lastMatch?.replies).toEqual([ref(1)]);
});

it("proves fresh windows through a restricted backlog without skipping its no-match prefix", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture();
  const id = watch(f.id, { source: { ...source, actorUserId: "U222" } });
  const once = watch(f.id, {
    frequency: "once",
    source: { ...source, actorUserId: "U222" },
  });
  const newer = watch(
    f.id,
    {
      source: { ...source, start: { kind: "now" }, actorUserId: "U444" },
    },
    BASE + 100,
  );
  const shallow = watch(f.id, {
    source: { ...source, channelId: "C456" },
    frequency: "once",
    expiresAtMs: now + 12 * 60_000,
  });
  const rows = Array.from({ length: 32 }, (_, i) =>
    reply(i + 1, { user: i < 16 ? "U333" : "U222" }),
  );
  const root = { type: "message", ts: ROOT, user: "U123" };
  const { requests } = restricted((args) => {
    const thread = args.channel === "C456" ? [reply(1)] : rows;
    const window = [
      root,
      ...thread.filter((r) => r.ts >= args.oldest! && r.ts <= args.latest!),
    ];
    const offset = args.cursor ? Number(args.cursor) : 0;
    return page(
      window.slice(offset, offset + 15),
      window.length > offset + 15 ? String(offset + 15) : undefined,
    );
  });
  let poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  expect(record(id).progress).toMatchObject({
    cursor: { ts: ROOT },
    checkError: expect.stringContaining("rate limited"),
  });
  expect(record(id).progress.lastMatch).toBeUndefined();
  closeDb();
  poll = makeWatchPoller({ now: () => now });
  const started = now;
  for (; now < started + 45 * 60_000; now += 15_000) {
    await poll.tick(tickSignal());
    await f.scheduler.wake(f.id);
    if (
      record(id).progress.lastMatch?.replies?.at(-1)?.ts === ts(32) &&
      record(id).progress.delivery?.state === "delivered" &&
      record(once).progress.delivery?.state === "delivered" &&
      record(shallow).progress.delivery?.state === "delivered" &&
      record(newer).progress.lastCheckedAtMs
    )
      break;
  }
  expect(
    requests.some(
      (r) => r.oldest === ROOT && r.latest! < slackWatchTsAtMs(started),
    ),
  ).toBe(true);
  expect(
    watchStore.detail(id)?.history.reduce((sum, batch) => sum + batch.count, 0),
  ).toBe(16);
  expect(record(id).progress.lastMatch?.replies?.at(-1)?.ts).toBe(ts(32));
  expect(record(once).progress).toMatchObject({
    cursor: { ts: ts(17) },
    lastMatch: { replies: [ref(17)], count: 1 },
  });
  expect(record(newer).progress.lastCheckedAtMs).toBeDefined();
  expect(record(newer).progress.lastMatch).toBeUndefined();
  expect(record(shallow)).toMatchObject({
    state: "completed",
    progress: { cursor: { ts: ts(1) }, delivery: { state: "delivered" } },
  });
});

it("counts a corrected original once, not the edit notice, old original, hidden reply or wrong actor", async () => {
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const id = watch(
    target.sessionId,
    { source: { ...source, start: { kind: "now" }, actorUserId: "U222" } },
    BASE + 100,
  );
  const edit = { ts: slackWatchTsAtMs(now - 1) };
  localHttp([
    page(
      [reply(0, { edited: edit }), reply(1, { edited: edit }), reply(2)],
      "edit-overlap=",
    ),
    page([
      reply(1),
      reply(2, { user: "U333" }), // conflicting identity, not proof of a match
      reply(3, { subtype: "message_changed" }),
      reply(4, { hidden: true, edited: edit }),
      reply(5, { user: "U333", edited: edit }),
    ]),
  ]);
  const poll = makeWatchPoller({ now: () => now });
  await poll.tick(tickSignal());
  expect(record(id).progress.lastMatch).toMatchObject({
    replies: [ref(1)],
    count: 1,
  });
  expect(watchStore.detail(id)?.history).toHaveLength(1);
});

it("reduces a window after root and inclusive-boundary rows produce an empty continuation page", async () => {
  now = BASE + 101;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const id = watch(
    target.sessionId,
    {
      source: { ...source, start: { kind: "now" } },
      frequency: "once",
    },
    BASE + 100,
  );
  const root = { type: "message", ts: ROOT, user: "U123" };
  const { requests } = restricted((args) => {
    expect(args.oldest).toBe(ts(0));
    return args.latest! > ts(4)
      ? page([root, reply(0)], "only-boundary=")
      : page([
          root,
          ...[0, 1, 2, 3, 4]
            .filter((n) => ts(n) <= args.latest!)
            .map((n) => reply(n)),
        ]);
  });
  const poll = makeWatchPoller({ now: () => now });
  const started = now;
  for (; now < started + 40 * 60_000; now += 60_000) {
    await poll.tick(tickSignal());
    if (record(id).progress.lastMatch) break;
    expect(record(id).progress.cursor).toEqual({ ts: ts(0) });
  }
  expect(requests.filter((r) => r.cursor).length).toBeGreaterThan(1);
  expect(requests.at(-1)).toMatchObject({ oldest: ts(0), latest: ts(3) });
  expect(record(id).progress).toMatchObject({
    cursor: { ts: ts(1) },
    lastMatch: { replies: [ref(1)], count: 1 },
  });
});

it.each([
  { mode: "root only", frequency: "once", restart: false },
  { mode: "root only", frequency: "once", restart: true },
  { mode: "vanished pivot", frequency: "continuous", restart: false },
  { mode: "vanished pivot", frequency: "continuous", restart: true },
  { mode: "stable pivot", frequency: "once", restart: false },
  { mode: "no throttle", frequency: "continuous", restart: false },
] as const)(
  "checks the current Slack window after a transient throttle: $mode, $frequency, restart $restart",
  async ({ mode, frequency, restart }) => {
    now = BASE + 120_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const started = now;
    const expiresAtMs = started + 30 * 60_000;
    const f = fixture();
    const id = watch(f.id, {
      frequency,
      expiresAtMs,
      source: { ...source, actorUserId: "U222" },
    });
    const root = { type: "message", ts: ROOT, user: "U123" };
    const prior = reply(1, {
      ts: slackWatchTsAtMs(started - 30_000),
      user: "U333",
    });
    const newTs = slackWatchTsAtMs(started + 90_000).replace(
      /000000$/,
      "000001",
    );
    const { requests } = localHttp((args) => {
      if (now === started && mode !== "no throttle") {
        if (args.cursor) return limited();
        return page(mode === "root only" ? [root] : [root, prior], "more=");
      }
      const rows = [
        ...(mode === "stable pivot" ? [prior] : []),
        reply(2, { ts: newTs }),
      ];
      return page([
        root,
        ...rows.filter(
          (r) =>
            r.ts <= slackWatchTsAtMs(now) &&
            r.ts >= args.oldest! &&
            r.ts <= args.latest!,
        ),
      ]);
    });
    let poll = makeWatchPoller({ now: () => now });
    await poll.tick(tickSignal());
    expect(cursorTs(id)).toBe(ROOT);
    const throttled = mode !== "no throttle";
    const initialCeiling = slackWatchTsAtMs(started);
    expect(requests[0]).toMatchObject({ oldest: ROOT, latest: initialCeiling });
    if (throttled) {
      expect(requests[1]).toMatchObject({
        oldest: ROOT,
        latest: initialCeiling,
        cursor: "more=",
      });
      expect(record(id).progress.checkError).toContain("rate limited");
      now += 59_999;
      await poll.tick(tickSignal());
      expect(requests).toHaveLength(2);
      now += 1;
      await poll.tick(tickSignal());
      expect(requests[2]).toMatchObject({
        oldest: ROOT,
        latest:
          mode === "root only" ? slackWatchTsAtMs(started - 60_000) : prior.ts,
      });
      expect(requests).toHaveLength(3);
    }
    const lower = mode === "stable pivot" ? prior.ts : ROOT;
    expect(record(id).progress).toMatchObject({ cursor: { ts: lower } });
    expect(record(id).progress.checkError).toBeUndefined();
    expect(record(id).progress.lastMatch).toBeUndefined();
    if (restart) {
      closeDb();
      poll = makeWatchPoller({ now: () => now });
    }
    const beforeRecovery = requests.length;
    const recoveryAt = now + WATCH_INTERVAL_MS;
    for (now = recoveryAt - 15_000; now <= expiresAtMs; now += 15_000) {
      await poll.tick(tickSignal());
      if (record(id).progress.lastMatch) break;
    }
    expect(record(id).progress.lastMatch).toMatchObject({
      replies: [{ ...ref(2), ts: newTs }],
      count: 1,
    });
    expect(now).toBe(recoveryAt);
    expect(record(id).progress.checkError).toBeUndefined();
    expect(cursorTs(id)).toBe(newTs);
    expect(requests[beforeRecovery]).toMatchObject({
      oldest: lower,
      latest: slackWatchTsAtMs(recoveryAt),
    });
    await until(() => record(id).progress.delivery?.state === "delivered");
    now += WATCH_INTERVAL_MS;
    await poll.tick(tickSignal());
    expect(requests.filter((r) => r.limit !== "2")).toHaveLength(
      beforeRecovery + (frequency === "once" ? 1 : 2),
    );
    if (frequency === "continuous") expect(requests.at(-1)?.oldest).toBe(newTs);
    expect(watchStore.detail(id)?.history).toHaveLength(1);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.errors).toEqual([]);
  },
);

it("backs out of an empty bisection prefix under restricted quota without losing a later-visible reply", async () => {
  now = BASE + 2_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const id = watch(target.sessionId, { frequency: "once" });
  const first = "1717426731.651001";
  const late = "1717426730.400001";
  let published = false;
  const { requests } = restricted((args) => {
    const messages = [
      ...(published ? [reply(1, { ts: late })] : []),
      reply(2, { ts: first }),
      ...Array.from({ length: 15 }, (_, i) =>
        reply(3 + i, { ts: "1717426731.700" + String(i).padStart(3, "0") }),
      ),
    ].filter((r) => r.ts >= args.oldest! && r.ts <= args.latest!);
    // Restricted provider can return an empty first page with a continuation.
    return messages.length > 15 ? page([], "more=") : page(messages);
  });
  let poll = makeWatchPoller({ now: () => now });
  const scan = async (latest: string, throttled: boolean) => {
    const offset = requests.length;
    await poll.tick(tickSignal());
    const expected: (string | undefined)[][] = [[ROOT, latest, undefined]];
    if (throttled) expected.push([ROOT, latest, "more="]);
    expect(
      requests.slice(offset).map((r) => [r.oldest, r.latest, r.cursor]),
    ).toEqual(expected);
    const { checkError } = record(id).progress;
    if (throttled) expect(checkError).toContain("rate limited");
    else expect(checkError).toBeUndefined();
  };
  const advanceWithoutMatch = async (upper?: string, throttled = false) => {
    now += WATCH_INTERVAL_MS;
    await scan(upper ?? slackWatchTsAtMs(now), throttled);
    expect(cursorTs(id)).toBe(ROOT);
    expect(record(id).progress.lastMatch).toBeUndefined();
  };
  await scan(slackWatchTsAtMs(now), true);
  expect(cursorTs(id)).toBe(ROOT);
  expect(record(id).progress.lastMatch).toBeUndefined();
  await advanceWithoutMatch("1717426731.000000");
  // A full probe is tried once after an empty prefix. It still hits the
  // continuation quota, so the next attempt must resume the same bracket.
  await advanceWithoutMatch(undefined, true);
  await advanceWithoutMatch("1717426731.500000");
  await advanceWithoutMatch(undefined, true);
  await advanceWithoutMatch("1717426731.750000", true);
  await advanceWithoutMatch("1717426731.625000");

  closeDb();
  poll = makeWatchPoller({ now: () => now });
  published = true;
  await advanceWithoutMatch(undefined, true); // no partial advancement after reopen
  now += WATCH_INTERVAL_MS;
  await scan("1717426731.687500", false);
  expect(record(id).progress).toMatchObject({
    cursor: { ts: late },
    lastMatch: { replies: [{ ...ref(1), ts: late }], count: 1 },
  });
});

it("survives SQLite reopen and fresh modules when a sibling becomes due inside a long cooldown", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const target = seed();
  sessionStore.setArchived(target.sessionId, true);
  const failed = watch(target.sessionId);
  const other = watch(target.sessionId, {
    source: { ...source, channelId: "C456" },
  });
  watchStore.save(record(other), {
    ...record(other),
    nextCheckAtMs: now + 1000,
  });
  const { requests } = localHttp([limited(3600), page([])]);
  await makeWatchPoller({ now: () => now }).tick(tickSignal());
  expect(record(failed).nextCheckAtMs).toBe(now + 3_600_000);
  now += 1000;
  closeDb();
  vi.resetModules();
  const freshConfig = await import("../config.ts");
  Object.assign(freshConfig.SLACK_STATIC_CONFIG, {
    teamId: binding.teamId,
    workspaceHost: "example.slack.com",
  });
  const { makeWatchPoller: freshPoll } = await import("./watchPolling.ts");
  const { connectSlackWatch: freshConnect } = await import("./watchSlack.ts");
  try {
    await freshPoll({ now: () => now }).tick(tickSignal());
    const live = await freshConnect({ expected: binding });
    await expect(
      live.verify({ channelId: "CNEW", threadTs: ROOT }),
    ).rejects.toMatchObject({
      code: "rate_limited",
      until: now - 1000 + 3_600_000,
    });
    expect(requests.map((r) => r.channel)).toEqual([source.channelId]);
  } finally {
    (await import("../db/index.ts")).closeDb();
  }
});

it("fences saved Slack authority before polling and again at runtime admission", async () => {
  const f = fixture();
  sessionStore.setArchived(f.id, true);
  const wrong = watch(f.id, { authority: { ...binding, userId: "U999" } });
  const id = watch(f.id);
  const { requests } = localHttp([
    page([reply(1)]),
    page([reply(1, { text: "Must not be admitted" })]),
  ]);
  await makeWatchPoller({ now: () => now }).tick(tickSignal());
  expect(record(wrong).progress).toMatchObject({
    cursor: { ts: ROOT },
    checkError: expect.stringMatching(/restore/i),
  });
  expect(requests).toHaveLength(1);
  sessionStore.setArchived(f.id, false);
  await deliverWatchEvent(
    f.driver,
    () => true,
    async (opts) => {
      const live = await connectSlackWatch(opts);
      return {
        ...live,
        isCurrent: () => {
          updateSlackSettings({ enabled: false });
          return live.isCurrent();
        },
      };
    },
  );
  expect(requests).toHaveLength(2);
  expect(record(id).progress.delivery).toMatchObject({
    state: "pending",
    detail: expect.stringMatching(/restore/i),
  });
  expect(f.driver.promptTexts).toEqual([]);
  expect(userEntries(f.id)).toEqual([]);
});
