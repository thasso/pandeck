import { afterEach, expect, it, vi } from "vitest";
import type {
  SlackWatchBinding,
  SlackWatchRequest,
} from "../slackWatchContract.ts";
import { fakeSlackWatchCredential } from "../test/slackWatchFixture.ts";
import { createSlackWatchApi } from "./slackWatchApi.ts";

const ROOT = "1717426730.000001";
const TS = "1717426730.000002";
const token = fakeSlackWatchCredential("vault");
const binding: SlackWatchBinding = {
  teamId: "T123",
  userId: "U123",
  source: "gateway-oauth",
};
const request: SlackWatchRequest = {
  kind: "page",
  binding,
  thread: { channelId: "C123", threadTs: ROOT },
  window: { after: ROOT, through: TS },
};
const row = { type: "message", thread_ts: ROOT, ts: TS, user: "U456" };
const reply = (patch: Record<string, unknown> = {}) =>
  Response.json({ ok: true, messages: [row], has_more: false, ...patch });

function view(pasted = false, patch: Record<string, unknown> = {}) {
  return {
    ok: true as const,
    credential: JSON.stringify({
      ...(pasted
        ? { kind: "slack-user-token", v: 1, addedAt: 1234 }
        : { kind: "slack-oauth", expiresAt: 4_102_444_800_000 }),
      accessToken: token,
      teamId: "T123",
      userId: "U123",
      workspaceHost: "example.slack.com",
      scope: "channels:history",
      ...patch,
    }),
  };
}
function caller(pastedToken = false) {
  return {
    clientId: "test-client",
    exposed: vi.fn(() => true),
    pastedToken,
    credential: vi.fn(async (_signal: AbortSignal) => view(pastedToken)),
  };
}
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])(
  "uses the calling vault's fresh view, with the same credential before and after the read (pasted=%s)",
  async (pasted) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply());
    vi.stubGlobal("fetch", fetch);
    const c = caller(pasted);
    const api = createSlackWatchApi(() => {});
    const identity = {
      ...binding,
      source: pasted ? "gateway-token" : "gateway-oauth",
    } as const;
    expect(await api({ kind: "identity" }, c)).toEqual({
      ok: true,
      result: { kind: "identity", binding: identity },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await api({ ...request, binding: identity }, c)).toEqual({
      ok: true,
      result: {
        kind: "page",
        replies: [{ ts: TS, userId: "U456", kind: "reply", edited: false }],
      },
    });
    expect(c.credential).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "https://slack.com/api/conversations.replies",
    );
    expect(
      new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization"),
    ).toBe(`Bearer ${token}`);
  },
);

it("does not dispatch on denied access, permission loss while awaiting the vault, or a changed binding", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createSlackWatchApi(() => {});
  const c = caller();
  c.exposed.mockReturnValueOnce(false);
  expect(await api(request, c)).toEqual({ ok: false, code: "not_allowed" });
  expect(c.credential).not.toHaveBeenCalled();
  c.credential.mockImplementationOnce(async () => {
    c.exposed.mockReturnValueOnce(false);
    return view();
  });
  expect(await api(request, c)).toEqual({ ok: false, code: "not_allowed" });
  for (const patch of [{ teamId: "T999" }, { userId: "U999" }]) {
    c.credential.mockResolvedValueOnce(view(false, patch));
    expect(await api(request, c)).toEqual({
      ok: false,
      code: "identity_changed",
    });
  }
  expect(await api(request, caller(true))).toEqual({
    ok: false,
    code: "identity_changed",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("drops in-flight answers for rotated tokens and revoked policy, and doesn't retry 429", async () => {
  const c = caller();
  const fetch = vi.fn(async () => reply());
  vi.stubGlobal("fetch", fetch);
  const api = createSlackWatchApi(() => {});
  c.credential
    .mockResolvedValueOnce(view())
    .mockResolvedValueOnce(
      view(false, { accessToken: fakeSlackWatchCredential("replacement") }),
    );
  expect(await api(request, c)).toEqual({
    ok: false,
    code: "identity_changed",
  });
  fetch.mockImplementationOnce(async () => {
    c.exposed.mockReturnValueOnce(false);
    return reply();
  });
  expect(await api(request, c)).toEqual({ ok: false, code: "not_allowed" });
  fetch.mockResolvedValueOnce(
    new Response("never expose", {
      status: 429,
      headers: { "Retry-After": "30" },
    }),
  );
  expect(await api(request, c)).toEqual({
    ok: false,
    code: "rate_limited",
    retryAfterSeconds: 30,
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("withholds echoed credential text or cursor and never repeats upstream errors in logs", async () => {
  const sink = vi.fn();
  const api = createSlackWatchApi(sink);
  const c = caller();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(reply({ response_metadata: { next_cursor: token } }))
    .mockResolvedValueOnce(
      reply({ messages: [{ ...row, text: "a".repeat(1999) + token }] }),
    )
    .mockResolvedValueOnce(Response.json({ ok: false, error: token }));
  vi.stubGlobal("fetch", fetch);
  expect(await api(request, c)).toEqual({ ok: false, code: "invalid_answer" });
  expect(
    await api(
      {
        kind: "excerpt",
        binding,
        thread: request.thread,
        ts: TS,
        userId: "U456",
      },
      c,
    ),
  ).toEqual({ ok: false, code: "invalid_answer" });
  expect(await api(request, c)).toEqual({ ok: false, code: "unavailable" });
  expect(JSON.stringify(sink.mock.calls)).not.toContain(token);
});

it("fences an aborted vault wait, and holds per-client slots through output settlement", async () => {
  const c = caller();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const api = createSlackWatchApi(() => {});
  const abort = new AbortController();
  c.credential.mockImplementationOnce(() => new Promise(() => {}));
  const pending = api(request, { ...c, signal: abort.signal });
  abort.abort();
  expect(await pending).toEqual({ ok: false, code: "cancelled" });
  expect(fetch).not.toHaveBeenCalled();
  const settlements: (() => void)[] = [];
  const held = { ...c, onSettled: (fn: () => void) => settlements.push(fn) };
  for (let i = 0; i < 4; i++)
    expect((await api({ kind: "identity" }, held)).ok).toBe(true);
  expect(await api({ kind: "identity" }, held)).toEqual({
    ok: false,
    code: "busy",
  });
  settlements.shift()!();
  expect((await api({ kind: "identity" }, held)).ok).toBe(true);
  settlements.forEach((settle) => settle());
});
