import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SLACK_STATIC_CONFIG } from "../config.ts";
import { installRemoteIntegrationPort } from "../remoteIntegrations.ts";
import { applyListing, markDisconnected } from "../remoteTools.ts";
import type {
  SlackWatchAnswer,
  SlackWatchBinding,
} from "../slackWatchContract.ts";
import { updateSlackSettings } from "../slackSettings.ts";
import { fakeSlackWatchCredential } from "../test/slackWatchFixture.ts";
import { connectSlackWatch, type SlackWatchConnection } from "./watchSlack.ts";
import { installSlackWatchPort } from "./slackWatchPort.ts";

const ROOT = "1717426730.000001";
const A = "1717426730.000002";
const B = "1717426730.000003";
const thread = { channelId: "D123", threadTs: ROOT };
const token = fakeSlackWatchCredential("local");
const savedLocal: SlackWatchBinding = {
  teamId: "T123",
  userId: "U123",
  source: "local-settings",
};
const auth = {
  ok: true,
  team_id: "T123",
  user_id: "U123",
  url: "https://example.slack.com/",
};
const root = { type: "message", ts: ROOT, user: "U123" };
const reply = (ts: string) => ({
  type: "message",
  thread_ts: ROOT,
  ts,
  user: "U456",
});
const original = {
  teamId: SLACK_STATIC_CONFIG.teamId,
  workspaceHost: SLACK_STATIC_CONFIG.workspaceHost,
};

beforeEach(() => {
  Object.assign(SLACK_STATIC_CONFIG, {
    teamId: "T123",
    workspaceHost: "example.slack.com",
  });
  vi.stubEnv("SLACK_USER_TOKEN", undefined);
  updateSlackSettings({ enabled: true, userToken: token });
});
afterEach(() => {
  updateSlackSettings({ enabled: false, disconnect: true });
  Object.assign(SLACK_STATIC_CONFIG, original);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fakeSlack(
  answers: (Response | (() => Response | Promise<Response>))[],
) {
  const requests: {
    method: string;
    args: Record<string, string>;
    auth: string | null;
    signal: AbortSignal | undefined;
  }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url);
    expect(path.origin).toBe("https://slack.com");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    requests.push({
      method: path.pathname,
      args: Object.fromEntries(init.body as URLSearchParams),
      auth: new Headers(init.headers).get("authorization"),
      signal: init.signal ?? undefined,
    });
    const answer = answers.shift();
    if (!answer) throw new Error("Unexpected synthetic Slack call");
    return typeof answer === "function" ? answer() : answer;
  });
  return requests;
}

it("uses auth.test on the active env token, verifies the root, and proves a complete bounded read across cursor pages", async () => {
  const env = fakeSlackWatchCredential("env-override");
  vi.stubEnv("SLACK_USER_TOKEN", env);
  Object.assign(SLACK_STATIC_CONFIG, {
    teamId: "T123",
    workspaceHost: "example.slack.com",
  });
  const requests = fakeSlack([
    Response.json(auth),
    Response.json({ ok: true, messages: [root] }),
    Response.json({
      ok: true,
      messages: [
        root,
        {
          ...reply(A),
          edited: { ts: "1999999999.000000" },
          text: "not retained",
        },
      ],
      has_more: true,
      response_metadata: { next_cursor: "cursor1=" },
    }),
    Response.json({
      ok: true,
      messages: [
        reply(A),
        { ...reply(B), subtype: "bot_message", bot_id: "B123" },
      ],
      has_more: false,
    }),
    Response.json({
      ok: true,
      messages: [
        {
          ...reply(A),
          text: "Answer <https://files.slack.com/private|Private file> &amp; https://example.test/hidden",
          blocks: [{ text: "do not retain" }],
        },
      ],
    }),
  ]);
  const slack: SlackWatchConnection = await connectSlackWatch();
  expect(slack.binding).toEqual({
    teamId: "T123",
    userId: "U123",
    source: "local-env",
  });
  expect(() => slack.useVerifiedThread(thread)).toThrow(/connection/);
  const verified = await slack.verify(thread);
  const scan = verified.scan({ after: ROOT, through: B });
  expect(await scan.page()).toEqual({
    replies: [{ ts: A, userId: "U456", kind: "reply", edited: true }],
    complete: false,
  });
  expect(await scan.page()).toEqual({
    replies: [
      { ts: A, userId: "U456", kind: "reply", edited: false },
      { ts: B, userId: "U456", kind: "other", edited: false },
    ],
    complete: true,
  });
  await expect(verified.excerpt({ ts: A, userId: "U456" })).resolves.toBe(
    "Answer [reference] & [link]",
  );
  await slack.assertCurrent();
  expect(slack.isCurrent()).toBe(true);
  expect(requests.map((r) => [r.method, r.args])).toEqual([
    ["/api/auth.test", {}],
    ["/api/conversations.replies", { channel: "D123", ts: ROOT, limit: "1" }],
    [
      "/api/conversations.replies",
      {
        channel: "D123",
        ts: ROOT,
        oldest: ROOT,
        latest: B,
        inclusive: "true",
        limit: "15",
      },
    ],
    [
      "/api/conversations.replies",
      {
        channel: "D123",
        ts: ROOT,
        oldest: ROOT,
        latest: B,
        inclusive: "true",
        limit: "15",
        cursor: "cursor1=",
      },
    ],
    [
      "/api/conversations.replies",
      {
        channel: "D123",
        ts: ROOT,
        oldest: A,
        latest: A,
        inclusive: "true",
        limit: "2",
      },
    ],
  ]);
  expect(requests.every((r) => r.auth === `Bearer ${env}` && r.signal)).toBe(
    true,
  );
});

it.each([
  ["root only", [root]],
  ["inclusive lower boundary only", [reply(A)]],
  ["no Slack rows", []],
])(
  "follows a fresh continuation past %s in the same window",
  async (_label, messages) => {
    const requests = fakeSlack([
      Response.json(auth),
      Response.json({
        ok: true,
        messages,
        has_more: true,
        response_metadata: { next_cursor: "p2=" },
      }),
      Response.json({ ok: true, messages: [reply(B)], has_more: false }),
    ]);
    const slack = await connectSlackWatch({ expected: savedLocal });
    const scan = slack.useVerifiedThread(thread).scan({ after: A, through: B });
    await expect(scan.page()).resolves.toEqual({
      replies: [],
      complete: false,
    });
    await expect(scan.page()).resolves.toEqual({
      replies: [{ ts: B, userId: "U456", kind: "reply", edited: false }],
      complete: true,
    });
    const args = {
      channel: thread.channelId,
      ts: ROOT,
      oldest: A,
      latest: B,
      inclusive: "true",
      limit: "15",
    };
    expect(requests.map((request) => request.args)).toEqual([
      {},
      args,
      { ...args, cursor: "p2=" },
    ]);
  },
);

it("does not reset reply ordering across an empty page", async () => {
  const requests = fakeSlack([
    Response.json(auth),
    Response.json({
      ok: true,
      messages: [reply(B)],
      response_metadata: { next_cursor: "p2=" },
    }),
    Response.json({
      ok: true,
      messages: [],
      response_metadata: { next_cursor: "p3=" },
    }),
    Response.json({ ok: true, messages: [reply(A)], has_more: false }),
  ]);
  const slack = await connectSlackWatch({ expected: savedLocal });
  const scan = slack
    .useVerifiedThread(thread)
    .scan({ after: ROOT, through: B });
  expect((await scan.page()).complete).toBe(false);
  await expect(scan.page()).resolves.toEqual({ replies: [], complete: false });
  await expect(scan.page()).rejects.toMatchObject({ code: "invalid_answer" });
  await expect(scan.page()).rejects.toMatchObject({ code: "invalid_answer" });
  expect(requests.map((request) => request.args.cursor)).toEqual([
    undefined,
    undefined,
    "p2=",
    "p3=",
  ]);
});

it("rejects a replaced identity or deployment pin before reading a saved resource, and a bot before auth.test", async () => {
  const requests = fakeSlack([
    Response.json(auth),
    Response.json({ ...auth, user_id: "U999" }),
    Response.json(auth),
  ]);
  const first = await connectSlackWatch();
  updateSlackSettings({
    userToken: fakeSlackWatchCredential("different-user"),
  });
  await expect(first.verify(thread)).rejects.toMatchObject({
    code: "identity_changed",
  });
  await expect(
    connectSlackWatch({ expected: first.binding }),
  ).rejects.toMatchObject({ code: "identity_changed" });
  SLACK_STATIC_CONFIG.workspaceHost = "different.slack.com";
  await expect(connectSlackWatch()).rejects.toMatchObject({
    code: "identity_changed",
  });
  vi.stubEnv("SLACK_USER_TOKEN", fakeSlackWatchCredential("bot-check", "bot"));
  await expect(connectSlackWatch()).rejects.toMatchObject({ code: "rejected" });
  expect(requests.map((r) => r.method)).toEqual(
    Array(3).fill("/api/auth.test"),
  );
});

it("allows same-source rotation on a fresh check and rejects an in-flight reply after disabling and re-enabling Slack", async () => {
  const requests = fakeSlack([
    Response.json(auth),
    Response.json(auth),
    () => {
      updateSlackSettings({ enabled: false });
      updateSlackSettings({ enabled: true });
      return Response.json({ ok: true, messages: [reply(A)], has_more: false });
    },
  ]);
  const first = await connectSlackWatch();
  updateSlackSettings({ userToken: fakeSlackWatchCredential("rotated-user") });
  const rotated = await connectSlackWatch({ expected: first.binding });
  const scan = rotated
    .useVerifiedThread(thread)
    .scan({ after: ROOT, through: B });
  await expect(scan.page()).rejects.toMatchObject({ code: "identity_changed" });
  await expect(rotated.assertCurrent()).rejects.toMatchObject({
    code: "identity_changed",
  });
  expect(requests).toHaveLength(3);
});

it.each([
  [
    "another root",
    { ok: true, messages: [{ ...reply(A), thread_ts: A }], has_more: false },
  ],
  [
    "a lossy timestamp",
    { ok: true, messages: [reply("1717426730.00002")], has_more: false },
  ],
  ["a missing page indicator", { ok: true, messages: [] }],
  ["an incomplete empty page", { ok: true, messages: [], has_more: true }],
  [
    "a malformed continuation on an empty page",
    {
      ok: true,
      messages: [],
      has_more: true,
      response_metadata: { next_cursor: "p 2" },
    },
  ],
  [
    "an incomplete nonempty page",
    { ok: true, messages: [reply(A)], has_more: true },
  ],
  [
    "an item outside the window",
    { ok: true, messages: [reply("1717426730.000004")], has_more: false },
  ],
  [
    "a truncated result",
    {
      ok: true,
      messages: Array.from({ length: 16 }, () => reply(A)),
      has_more: false,
    },
  ],
])("does not return a scan page with %s", async (_label, payload) => {
  fakeSlack([Response.json(auth), Response.json(payload)]);
  const slack = await connectSlackWatch({ expected: savedLocal });
  const scan = slack
    .useVerifiedThread(thread)
    .scan({ after: ROOT, through: B });
  await expect(scan.page()).rejects.toMatchObject({ code: "invalid_answer" });
  await expect(scan.page()).rejects.toMatchObject({ code: "invalid_answer" });
});

it("does not verify a reply as a root, rejects a repeated continuation, and never fetches a bad locator", async () => {
  const requests = fakeSlack([
    Response.json(auth),
    Response.json({ ok: true, messages: [reply(A)] }),
    ...[0, 1].map(() =>
      Response.json({
        ok: true,
        messages: [reply(A)],
        response_metadata: { next_cursor: "same" },
      }),
    ),
  ]);
  const slack = await connectSlackWatch({ expected: savedLocal });
  await expect(
    slack.verify({ channelId: "general", threadTs: ROOT }),
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(slack.verify({ ...thread, threadTs: A })).rejects.toMatchObject({
    code: "not_found",
  });
  const scan = slack
    .useVerifiedThread(thread)
    .scan({ after: ROOT, through: B });
  expect((await scan.page()).complete).toBe(false);
  await expect(scan.page()).rejects.toMatchObject({ code: "invalid_answer" });
  expect(requests).toHaveLength(4);
});

it("does not leak rate limit headers or body, and bounds a chunked answer before JSON", async () => {
  const oversized = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(512 * 1024 + 1));
        c.close();
      },
    }),
  );
  const requests = fakeSlack([
    Response.json(auth),
    new Response("synthetic upstream detail", {
      status: 429,
      headers: { "Retry-After": "120" },
    }),
    oversized,
  ]);
  let now = Date.now();
  const slack = await connectSlackWatch({
    expected: savedLocal,
    now: () => now,
  });
  const saved = slack.useVerifiedThread(thread);
  const window = { after: ROOT, through: B };
  await expect(saved.scan(window).page()).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterSeconds: 120,
    message: "Slack rate limited the thread read. Try again later.",
  });
  await expect(saved.scan(window).page()).rejects.toMatchObject({
    code: "rate_limited",
  });
  expect(requests).toHaveLength(2);
  now += 120_000;
  await expect(saved.scan(window).page()).rejects.toMatchObject({
    code: "too_large",
  });
  expect(requests).toHaveLength(3);
});

it("rechecks the enabled gateway link before dispatch and rejects a response after settings change", async () => {
  const requests = fakeSlack([]);
  const install = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  const peer = {};
  const binding: SlackWatchBinding = {
    teamId: "T123",
    userId: "U123",
    source: "gateway-token",
  };
  const call = vi
    .fn<() => Promise<SlackWatchAnswer>>()
    .mockResolvedValueOnce({ ok: true, result: { kind: "identity", binding } })
    .mockResolvedValueOnce({ ok: true, result: { kind: "identity", binding } })
    .mockImplementationOnce(async () => {
      updateSlackSettings({ enabled: false });
      return { ok: true, result: { kind: "root" } };
    });
  const unport = installSlackWatchPort({ peer: () => peer, call });
  const offer = {
    name: "slack_thread_read",
    product: "slack",
    actionKey: "slack:read",
    effect: "read",
    description: "Read Slack thread",
    inputSchema: { type: "object" },
  } as const;
  try {
    applyListing([offer]);
    const first = await connectSlackWatch({ expected: binding });
    applyListing([]);
    await expect(first.verify(thread)).rejects.toMatchObject({
      code: "identity_changed",
    });
    applyListing([offer]);
    const second = await connectSlackWatch({ expected: binding });
    await expect(second.verify(thread)).rejects.toMatchObject({
      code: "identity_changed",
    });
    expect(call.mock.calls).toEqual([
      [peer, { kind: "identity" }, expect.any(AbortSignal)],
      [peer, { kind: "identity" }, expect.any(AbortSignal)],
      [peer, { kind: "root", binding, thread }, expect.any(AbortSignal)],
    ]);
    expect(requests).toEqual([]);
  } finally {
    unport();
    install();
    markDisconnected();
  }
});

it("bounds setup and stops late or cancelled requests without using local credentials in gateway mode", async () => {
  const requests = fakeSlack([() => new Promise<Response>(() => {})]);
  const deadline = new AbortController();
  const timer = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(deadline.signal);
  const checking = connectSlackWatch();
  deadline.abort();
  await expect(checking).rejects.toMatchObject({ code: "timeout" });
  expect(timer).toHaveBeenCalledWith(15_000);
  expect(requests[0]?.signal?.aborted).toBe(true);
  const cancel = new AbortController();
  cancel.abort();
  await expect(
    connectSlackWatch({ signal: cancel.signal }),
  ).rejects.toMatchObject({ code: "cancelled" });
  const install = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  const call = vi.fn();
  const unport = installSlackWatchPort({ peer: () => "unsupported", call });
  try {
    await expect(connectSlackWatch()).rejects.toMatchObject({
      code: "unsupported",
    });
    updateSlackSettings({ enabled: false });
    await expect(connectSlackWatch()).rejects.toMatchObject({
      code: "disabled",
    });
    expect(call).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  } finally {
    unport();
    install();
  }
});
