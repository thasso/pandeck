import { afterEach, describe, expect, it, vi } from "vitest";
import type { GmailWatchRequest } from "../gmailWatchContract.ts";
import { gatewayGmailWatchBinding } from "../gmailWatchRead.ts";
import type { CredentialOutcome } from "../gateway/edgeTools.ts";
import { createGmailWatchApi } from "./gmailWatchApi.ts";

const sentinel = (...parts: string[]) =>
  ["FAKE", "GMAIL", "WATCH", ...parts, "SENTINEL"].join("-");
const TOKEN = sentinel("ACCESS");
const SUBJECT = sentinel("SUB");
const DISPLAY = "display.only@example.test";
const CANARY = "PRIVATE-CANARY-edge-41";
const THREAD = "18c0ffee";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const binding = gatewayGmailWatchBinding(SUBJECT);
const thread: GmailWatchRequest = {
  kind: "thread",
  binding,
  threadId: THREAD,
  sender: "boss@example.com",
};

function view(patch: Record<string, unknown> = {}): CredentialOutcome {
  return {
    ok: true,
    credential: JSON.stringify({
      kind: "google-oauth",
      subject: SUBJECT,
      email: DISPLAY,
      scope: `openid ${GMAIL_SCOPE}`,
      accessToken: TOKEN,
      expiresAt: 4_102_444_800_000,
      ...patch,
    }),
  };
}

function caller(...outcomes: CredentialOutcome[]) {
  const queue = [...outcomes];
  return {
    clientId: "client-1",
    exposed: vi.fn((_name: string) => true),
    credential: vi.fn(async (_signal: AbortSignal) => queue.shift() ?? view()),
  };
}

const threadAnswer = () =>
  Response.json({
    id: THREAD,
    snippet: CANARY,
    messages: [
      {
        id: "m1",
        labelIds: ["INBOX"],
        payload: {
          headers: [{ name: "From", value: `"${CANARY}" <boss@example.com>` }],
        },
      },
      { id: "m2", labelIds: ["SENT"] },
    ],
  });

afterEach(() => vi.unstubAllGlobals());

describe("gmail.watch on the edge", () => {
  it("identity is the vault subject's pin with no Gmail call; a thread read uses the same view before and after", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      threadAnswer(),
    );
    vi.stubGlobal("fetch", fetch);
    const lines: string[] = [];
    const api = createGmailWatchApi((line) => lines.push(line));
    const c = caller();
    expect(await api({ kind: "identity" }, c)).toEqual({
      ok: true,
      result: { kind: "identity", binding },
    });
    expect(fetch).not.toHaveBeenCalled();
    const answer = await api(thread, c);
    expect(answer).toEqual({
      ok: true,
      result: {
        kind: "thread",
        binding,
        threadId: THREAD,
        sender: "boss@example.com",
        messages: [
          { id: "m1", qualifies: true },
          { id: "m2", qualifies: false },
        ],
      },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${THREAD}?format=metadata&metadataHeaders=From`,
    ]);
    expect(
      new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization"),
    ).toBe(`Bearer ${TOKEN}`);
    // identity: one read; thread: before and after the GET.
    expect(c.credential).toHaveBeenCalledTimes(3);
    const serialized = JSON.stringify([answer, lines]);
    for (const secret of [CANARY, TOKEN, SUBJECT, DISPLAY])
      expect(serialized).not.toContain(secret);
    expect(lines).toEqual([
      expect.stringMatching(/^gmail\.watch: identity 200 \d+ms$/),
      expect.stringMatching(/^gmail\.watch: thread 200 \d+ms$/),
    ]);
  });

  it("refuses without exposure before the vault, and checks exposure at dispatch and on return", async () => {
    const fetch = vi.fn(async () => threadAnswer());
    vi.stubGlobal("fetch", fetch);
    const api = createGmailWatchApi(() => {});
    const off = caller();
    off.exposed.mockReturnValue(false);
    expect(await api(thread, off)).toEqual({ ok: false, code: "not_allowed" });
    expect(off.exposed).toHaveBeenCalledWith("google_gmail_read");
    expect(off.credential).not.toHaveBeenCalled();
    // Lost while Gmail answered: the result is dropped.
    const lost = caller();
    fetch.mockImplementationOnce(async () => {
      lost.exposed.mockReturnValue(false);
      return threadAnswer();
    });
    expect(await api(thread, lost)).toEqual({
      ok: false,
      code: "not_allowed",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await api({ ...thread, path: "/x" } as never, caller())).toEqual({
      ok: false,
      code: "invalid",
    });
  });

  it("compares the pin before thread access and never selects a credential from it", async () => {
    const fetch = vi.fn(async () => threadAnswer());
    vi.stubGlobal("fetch", fetch);
    const api = createGmailWatchApi(() => {});
    const other = gatewayGmailWatchBinding(sentinel("OTHER", "SUB"));
    expect(await api({ ...thread, binding: other }, caller())).toEqual({
      ok: false,
      code: "identity_changed",
    });
    // Same display email, different subject: still a different account.
    expect(
      await api(thread, caller(view({ subject: sentinel("SUB", "2") }))),
    ).toEqual({ ok: false, code: "identity_changed" });
    const local = {
      ...thread,
      binding: { ...binding, mode: "local" as const },
    };
    expect(await api(local, caller())).toEqual({
      ok: false,
      code: "identity_changed",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("discards a result after a replaced token, subject, expiry or lost Gmail grant", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => threadAnswer()),
    );
    const now = 1_000_000;
    const api = createGmailWatchApi(
      () => {},
      15_000,
      () => now,
    );
    const cases: [CredentialOutcome, string][] = [
      [view({ accessToken: sentinel("ACCESS", "2") }), "identity_changed"],
      [view({ subject: sentinel("SUB", "3") }), "identity_changed"],
      [view({ expiresAt: now }), "identity_changed"],
      [
        view({ scope: "openid https://www.googleapis.com/auth/drive" }),
        "scope",
      ],
      [{ ok: false, absent: true }, "not_connected"],
    ];
    for (const [after, code] of cases)
      expect(await api(thread, caller(view(), after))).toEqual({
        ok: false,
        code,
      });
  });

  it("maps vault outcomes, an expired view and a missing Gmail area before any Gmail call", async () => {
    const fetch = vi.fn(async () => threadAnswer());
    vi.stubGlobal("fetch", fetch);
    const api = createGmailWatchApi(() => {});
    const cases: [CredentialOutcome, string][] = [
      [{ ok: false, absent: true }, "not_connected"],
      [{ ok: false, rejected: true }, "rejected"],
      [{ ok: false, locked: true }, "unavailable"],
      [{ ok: false, unavailable: true }, "unavailable"],
      [{ ok: true, credential: "{" }, "rejected"],
      [
        { ok: true, credential: JSON.stringify({ kind: "slack-oauth" }) },
        "rejected",
      ],
      [view({ expiresAt: 1 }), "rejected"],
      [
        view({
          scope: "openid https://www.googleapis.com/auth/calendar.readonly",
        }),
        "scope",
      ],
    ];
    for (const [outcome, code] of cases) {
      expect(await api({ kind: "identity" }, caller(outcome))).toEqual({
        ok: false,
        code,
      });
      expect(await api(thread, caller(outcome))).toEqual({ ok: false, code });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("passes rate limits with a bounded retry and never Google's text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(CANARY, {
            status: 429,
            headers: { "retry-after": "42" },
          }),
      ),
    );
    const lines: string[] = [];
    const api = createGmailWatchApi((line) => lines.push(line));
    const answer = await api(thread, caller());
    expect(answer).toEqual({
      ok: false,
      code: "rate_limited",
      retryAfterSeconds: 42,
    });
    expect(lines.join("\n")).not.toContain(CANARY);
    expect(lines[0]).toMatch(/^gmail\.watch: thread rate_limited \d+ms$/);
  });

  it("holds four slots per client until settlement, then frees them", async () => {
    const pending: ((r: Response) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve))),
    );
    const api = createGmailWatchApi(() => {});
    const settle: (() => void)[] = [];
    const held = () => ({
      ...caller(),
      onSettled: (fn: () => void) => settle.push(fn),
    });
    const running = [0, 1, 2, 3].map(() => api(thread, held()));
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(await api(thread, held())).toEqual({ ok: false, code: "busy" });
    // Another client has its own slots.
    expect(
      await api({ kind: "identity" }, { ...caller(), clientId: "client-2" }),
    ).toMatchObject({ ok: true });
    for (const resolve of pending) resolve(threadAnswer());
    await Promise.all(running);
    // Answered but not yet flushed: still busy.
    expect(await api(thread, held())).toEqual({ ok: false, code: "busy" });
    settle.splice(0, 5).forEach((fn) => fn());
    expect(await api({ kind: "identity" }, held())).toMatchObject({ ok: true });
  });

  it("answers cancelled for the caller's abort and timeout for its own deadline, ending the GET", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>(() => {
            signals.push(init.signal as AbortSignal);
          }),
      ),
    );
    const abort = new AbortController();
    const cancelling = createGmailWatchApi(() => {})(thread, {
      ...caller(),
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    abort.abort();
    expect(await cancelling).toEqual({ ok: false, code: "cancelled" });
    expect(signals[0]?.aborted).toBe(true);
    const short = createGmailWatchApi(() => {}, 50);
    expect(await short(thread, caller())).toEqual({
      ok: false,
      code: "timeout",
    });
    expect(signals[1]?.aborted).toBe(true);
  });
});
