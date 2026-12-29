import { afterEach, describe, expect, test, vi } from "vitest";
import type { GmailWatchBinding } from "./gmailWatchContract.ts";
import {
  gatewayGmailWatchBinding,
  GmailWatchError,
  gmailWatchFailure,
  localGmailWatchBinding,
  parseGmailWatchFrom,
  readGmailWatchProfile,
  readGmailWatchThread,
} from "./gmailWatchRead.ts";

const TOKEN = ["FAKE", "GMAIL", "WATCH", "ACCESS", "SENTINEL"].join("-");
const CANARY = "PRIVATE-CANARY-7f3a";
const THREAD = "18c0ffeeThread";
const binding: GmailWatchBinding = { mode: "local", digest: "1a".repeat(32) };
const request = (sender?: string) => ({
  kind: "thread" as const,
  binding,
  threadId: THREAD,
  ...(sender === undefined ? {} : { sender }),
});
const from = (value: string) => ({ headers: [{ name: "From", value }] });

type Seen = { url: string; init: RequestInit };

function stubFetch(
  ...answers: (Response | ((seen: Seen) => Response | Promise<Response>))[]
): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call = { url, init };
    seen.push(call);
    const answer = answers.shift();
    if (!answer) throw new Error("Unexpected synthetic Gmail call");
    return typeof answer === "function" ? answer(call) : answer;
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function failure(promise: Promise<unknown>): Promise<GmailWatchError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GmailWatchError);
  return error as GmailWatchError;
}

describe("From parsing", () => {
  test("a bare address or one trailing angle address after a plain or quoted name", () => {
    for (const [value, expected] of [
      ["boss@example.com", "boss@example.com"],
      ["  Boss@Example.com  ", "boss@example.com"],
      ["<boss@example.com>", "boss@example.com"],
      ["Boss Person <Boss@Example.com>", "boss@example.com"],
      ['"Person, Boss" <boss@example.com>', "boss@example.com"],
      ['"Boss \\"The\\" Person" <boss@example.com>', "boss@example.com"],
      ['"<x@evil.example>" <boss@example.com>', "boss@example.com"],
      ["Jürgen Müller <boss@example.com>", "boss@example.com"],
      ["=?UTF-8?Q?J=C3=BCrgen?= <boss@example.com>", "boss@example.com"],
      ["J. R. Boss <boss@example.com>", "boss@example.com"],
      // A display name naming the watched address is not the sender.
      ['"boss@example.com" <attacker@evil.example>', "attacker@evil.example"],
    ] as const)
      expect(parseGmailWatchFrom(value), value).toBe(expected);
  });

  test("lists, spoofs, trailing text, nesting, comments and injection are unsupported", () => {
    for (const value of [
      "",
      "boss@example.com, other@example.com",
      "Boss <boss@example.com>, Other <other@example.com>",
      "Person, Boss <boss@example.com>",
      "boss@example.com <attacker@evil.example>",
      "Boss <boss@example.com> trailing",
      "Boss <boss@example.com",
      "Boss boss@example.com>",
      "<<boss@example.com>>",
      "Boss <x <boss@example.com>>",
      "Boss (comment) <boss@example.com>",
      "boss@example.com (Boss)",
      '"unterminated <boss@example.com>',
      '"Boss" x <boss@example.com>',
      "Boss < boss@example.com >",
      "Boss <boss@example.com>\r\nBcc: x@example.com",
      "Boss\t<boss@example.com>",
      "Boss <boss@example.com>\u0000",
      "group: boss@example.com;",
      `${"n".repeat(2050)} <boss@example.com>`,
    ])
      expect(parseGmailWatchFrom(value), value).toBeUndefined();
  });
});

describe("From outer spaces", () => {
  test("only outer ASCII spaces are trimmed, around long internal space runs; controls still refuse", () => {
    const run = " ".repeat(1900);
    for (const [value, expected] of [
      [`Boss${run}Person <boss@example.com>`, "boss@example.com"],
      [`"Boss${run}Person" <boss@example.com>`, "boss@example.com"],
      [
        `${" ".repeat(900)}Boss <Boss@Example.com>${" ".repeat(900)}`,
        "boss@example.com",
      ],
      [
        `${" ".repeat(1000)}boss@example.com${" ".repeat(1000)}`,
        "boss@example.com",
      ],
      [`boss@example.com${run}x`, undefined],
      [`Boss${run}<boss@example.com>${run}x`, undefined],
      [run, undefined],
      [`${run}\u0001`, undefined],
      [` Boss <boss@example.com>\t`, undefined],
      [`\u00a0boss@example.com`, undefined],
      [`boss@example.com\u00a0`, undefined],
    ] as const)
      expect(
        parseGmailWatchFrom(value),
        JSON.stringify(value.slice(0, 40)),
      ).toBe(expected);
  });
});

describe("bindings", () => {
  test("domain-separated, length-prefixed and different for any changed part", () => {
    const pin = {
      clientId: "client",
      refreshToken: "grant",
      email: "a@example.com",
    };
    const local = localGmailWatchBinding(pin);
    expect(local.mode).toBe("local");
    expect(local.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(localGmailWatchBinding({ ...pin })).toEqual(local);
    for (const changed of [
      { ...pin, refreshToken: "grant2" },
      { ...pin, email: "b@example.com" },
      { ...pin, clientId: "client2" },
      { clientId: "clientg", refreshToken: "rant", email: pin.email },
    ])
      expect(localGmailWatchBinding(changed).digest).not.toBe(local.digest);
    const gateway = gatewayGmailWatchBinding("sub-1");
    expect(gateway.mode).toBe("gateway");
    expect(gateway.digest).not.toBe(gatewayGmailWatchBinding("sub-2").digest);
    expect(JSON.stringify([local, gateway])).not.toMatch(/grant|sub-1|a@/);
  });
});

describe("thread metadata", () => {
  test("one exact metadata GET selecting only From for a filter, only Date otherwise", async () => {
    const seen = stubFetch(
      Response.json({ id: THREAD, messages: [{ id: "m1" }] }),
      Response.json({
        id: THREAD,
        messages: [{ id: "m1", payload: from("boss@example.com") }],
      }),
    );
    await readGmailWatchThread(
      request(),
      binding,
      TOKEN,
      AbortSignal.timeout(5000),
    );
    await readGmailWatchThread(
      request("boss@example.com"),
      binding,
      TOKEN,
      AbortSignal.timeout(5000),
    );
    expect(seen.map((s) => s.url)).toEqual([
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${THREAD}?format=metadata&metadataHeaders=Date`,
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${THREAD}?format=metadata&metadataHeaders=From`,
    ]);
    for (const { init } of seen) {
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      expect(new Headers(init.headers).get("authorization")).toBe(
        `Bearer ${TOKEN}`,
      );
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  test("labels: absent and empty qualify, any excluded label excludes, INBOX not required", async () => {
    stubFetch(
      Response.json({
        id: THREAD,
        snippet: CANARY,
        historyId: "9",
        messages: [
          { id: "noLabels", threadId: THREAD, snippet: CANARY },
          { id: "emptyLabels", labelIds: [] },
          { id: "archived", labelIds: ["IMPORTANT", "CATEGORY_PERSONAL"] },
          { id: "inbox", labelIds: ["INBOX", "UNREAD"] },
          { id: "draft", labelIds: ["DRAFT"] },
          { id: "sent", labelIds: ["SENT", "INBOX"] },
          { id: "spam", labelIds: ["SPAM"] },
          { id: "trash", labelIds: ["INBOX", "TRASH"] },
        ],
      }),
    );
    const result = await readGmailWatchThread(
      request(),
      binding,
      TOKEN,
      AbortSignal.timeout(5000),
    );
    expect(result).toEqual({
      kind: "thread",
      binding,
      threadId: THREAD,
      messages: [
        { id: "noLabels", qualifies: true },
        { id: "emptyLabels", qualifies: true },
        { id: "archived", qualifies: true },
        { id: "inbox", qualifies: true },
        { id: "draft", qualifies: false },
        { id: "sent", qualifies: false },
        { id: "spam", qualifies: false },
        { id: "trash", qualifies: false },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test("a malformed label ID after valid messages fails the whole read, filtered or not; unknown valid labels qualify", async () => {
    const boss = from("boss@example.com");
    for (const label of [
      "",
      " ",
      "\t",
      "SENT\n",
      "SENT ",
      " SENT",
      "IN\u0000BOX",
      "TRASH\u007f",
    ])
      for (const sender of [undefined, "boss@example.com"]) {
        stubFetch(
          Response.json({
            id: THREAD,
            messages: [
              { id: "ok1", labelIds: ["INBOX"], payload: boss },
              { id: "ok2", payload: boss },
              { id: "bad", labelIds: ["IMPORTANT", label], payload: boss },
            ],
          }),
        );
        const error = await failure(
          readGmailWatchThread(
            request(sender),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        );
        expect(
          error.code,
          `${JSON.stringify(label)} ${sender ?? "unfiltered"}`,
        ).toBe("invalid_answer");
      }
    for (const sender of [undefined, "boss@example.com"]) {
      stubFetch(
        Response.json({
          id: THREAD,
          messages: [
            {
              id: "m1",
              labelIds: ["Label_42", "CATEGORY_FORUMS", "x".repeat(256)],
              payload: boss,
            },
            { id: "m2", labelIds: ["Label_7", "SENT"], payload: boss },
          ],
        }),
      );
      const result = await readGmailWatchThread(
        request(sender),
        binding,
        TOKEN,
        AbortSignal.timeout(5000),
      );
      expect(result.messages).toEqual([
        { id: "m1", qualifies: true },
        { id: "m2", qualifies: false },
      ]);
    }
  });

  test("a filter matches exactly one From with the address; nothing else leaves", async () => {
    stubFetch(
      Response.json({
        id: THREAD,
        messages: [
          { id: "plain", payload: from("boss@example.com") },
          {
            id: "quoted",
            payload: from(`"Boss, ${CANARY}" <BOSS@example.com>`),
          },
          {
            id: "lower",
            payload: { headers: [{ name: "from", value: "boss@example.com" }] },
          },
          { id: "spoof", payload: from("boss@example.com <evil@example.net>") },
          { id: "list", payload: from("boss@example.com, other@example.com") },
          {
            id: "twoFrom",
            payload: {
              headers: [
                { name: "From", value: "boss@example.com" },
                { name: "From", value: "boss@example.com" },
              ],
            },
          },
          { id: "noFrom", payload: { headers: [] } },
          { id: "noPayload" },
          { id: "other", payload: from("other@example.com") },
          {
            id: "sentByBoss",
            labelIds: ["SENT"],
            payload: from("boss@example.com"),
          },
        ],
      }),
    );
    const result = await readGmailWatchThread(
      request("boss@example.com"),
      binding,
      TOKEN,
      AbortSignal.timeout(5000),
    );
    expect(result.sender).toBe("boss@example.com");
    expect(
      Object.fromEntries(result.messages.map((m) => [m.id, m.qualifies])),
    ).toEqual({
      plain: true,
      quoted: true,
      lower: true,
      spoof: false,
      list: false,
      twoFrom: false,
      noFrom: false,
      noPayload: false,
      other: false,
      sentByBoss: false,
    });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test("any broken structure, continuation, duplicate, mismatch or overflow fails the whole read", async () => {
    const message = { id: "m1" };
    const cases: [unknown, string][] = [
      [{ id: "other", messages: [message] }, "invalid_answer"],
      [{ messages: [message] }, "invalid_answer"],
      [{ id: THREAD, messages: [] }, "invalid_answer"],
      [{ id: THREAD }, "invalid_answer"],
      [
        { id: THREAD, messages: [message], nextPageToken: "p2" },
        "invalid_answer",
      ],
      [{ id: THREAD, messages: [message, { id: "m1" }] }, "invalid_answer"],
      [
        { id: THREAD, messages: [{ id: "m1", threadId: "other" }] },
        "invalid_answer",
      ],
      [{ id: THREAD, messages: [{ id: "bad/id" }] }, "invalid_answer"],
      [{ id: THREAD, messages: [{ id: "x".repeat(129) }] }, "invalid_answer"],
      [
        { id: THREAD, messages: [{ id: "m1", labelIds: "INBOX" }] },
        "invalid_answer",
      ],
      [
        { id: THREAD, messages: [{ id: "m1", labelIds: [7] }] },
        "invalid_answer",
      ],
      [{ id: THREAD, messages: [{ id: "m1", payload: [] }] }, "invalid_answer"],
      [
        { id: THREAD, messages: [{ id: "m1", payload: { headers: {} } }] },
        "invalid_answer",
      ],
      [
        {
          id: THREAD,
          messages: [
            { id: "m1", payload: { headers: [{ name: "From", value: 1 }] } },
          ],
        },
        "invalid_answer",
      ],
      [{ id: THREAD, messages: ["m1"] }, "invalid_answer"],
      [[], "invalid_answer"],
      [
        {
          id: THREAD,
          messages: Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}` })),
        },
        "too_large",
      ],
    ];
    for (const [json, code] of cases) {
      stubFetch(Response.json(json));
      const error = await failure(
        readGmailWatchThread(
          request("boss@example.com"),
          binding,
          TOKEN,
          AbortSignal.timeout(5000),
        ),
      );
      expect(error.code, JSON.stringify(json).slice(0, 80)).toBe(code);
    }
    stubFetch(
      Response.json({
        id: THREAD,
        messages: Array.from({ length: 1000 }, (_, i) => ({ id: `m${i}` })),
      }),
    );
    const full = await readGmailWatchThread(
      request(),
      binding,
      TOKEN,
      AbortSignal.timeout(5000),
    );
    expect(full.messages).toHaveLength(1000);
  });

  test("refuses invalid input or a different binding before any request", async () => {
    const seen = stubFetch();
    expect(
      (
        await failure(
          readGmailWatchThread(
            { ...request(), threadId: "a/b" },
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("invalid");
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            { mode: "local", digest: "2b".repeat(32) },
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("identity_changed");
    expect(seen).toEqual([]);
  });

  test("HTTP failures map to fixed codes without provider text, and bodies are cancelled", async () => {
    const cancelled: number[] = [];
    const body = (status: number, text: string, headers: HeadersInit = {}) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
          cancel() {
            cancelled.push(status);
          },
        }),
        { status, headers },
      );
    const reason = (r: string) =>
      JSON.stringify({ error: { message: CANARY, errors: [{ reason: r }] } });
    const cases: [Response, string, number?][] = [
      [body(401, CANARY), "rejected"],
      [body(404, CANARY), "not_found"],
      [body(400, CANARY), "not_found"],
      [body(429, CANARY, { "retry-after": "120" }), "rate_limited", 120],
      [body(429, CANARY, { "retry-after": "99999" }), "rate_limited", 3600],
      [
        body(429, CANARY, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }),
        "rate_limited",
      ],
      [body(403, reason("insufficientPermissions")), "scope"],
      [body(403, reason("userRateLimitExceeded")), "rate_limited"],
      [
        body(403, reason("quotaExceeded"), { "retry-after": "5" }),
        "rate_limited",
        5,
      ],
      [body(403, reason("domainPolicy")), "unavailable"],
      [body(500, CANARY), "unavailable"],
      [
        body(302, CANARY, { location: "https://evil.example/" }),
        "invalid_answer",
      ],
      [new Response(null, { status: 204 }), "invalid_answer"],
    ];
    for (const [response, code, retry] of cases) {
      stubFetch(response);
      const error = await failure(
        readGmailWatchThread(
          request(),
          binding,
          TOKEN,
          AbortSignal.timeout(5000),
        ),
      );
      expect(error.code).toBe(code);
      expect(error.retryAfterSeconds).toBe(retry);
      expect(error.message).not.toContain(CANARY);
      expect(error.message).not.toMatch(/HTTP|\d{3}/);
    }
    expect(cancelled.sort()).toEqual([302, 400, 401, 404, 429, 429, 429, 500]);
    const redirected = Response.json({ id: THREAD, messages: [{ id: "m1" }] });
    Object.defineProperty(redirected, "url", {
      value: "https://evil.example/x",
    });
    stubFetch(redirected);
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("invalid_answer");
    expect(gmailWatchFailure(new Error(CANARY)).message).not.toContain(CANARY);
  });

  test("bounds decoded bytes, chunked included, and refuses non-JSON or bad UTF-8", async () => {
    const chunk = new TextEncoder().encode(" ".repeat(512 * 1024));
    let pulled = 0;
    let streamCancelled = false;
    stubFetch(
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(chunk);
          },
          cancel() {
            streamCancelled = true;
          },
        }),
      ),
    );
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("too_large");
    expect(pulled).toBeLessThanOrEqual(6);
    expect(streamCancelled).toBe(true);
    stubFetch(
      new Response("x", {
        headers: { "content-length": String(3 * 1024 * 1024) },
      }),
    );
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("too_large");
    stubFetch(new Response("not json"));
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("invalid_answer");
    stubFetch(new Response(new Uint8Array([0x7b, 0xff, 0x7d])));
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("invalid_answer");
  });

  test("cancellation while the body streams ends the read and cancels the body", async () => {
    let streamCancelled = false;
    const controller = new AbortController();
    stubFetch(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"id":"'));
            queueMicrotask(() => controller.abort());
          },
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            streamCancelled = true;
          },
        }),
      ),
    );
    await expect(
      readGmailWatchThread(request(), binding, TOKEN, controller.signal),
    ).rejects.toThrow();
    expect(streamCancelled).toBe(true);
  });

  test("a result that would echo the bearer is refused", async () => {
    stubFetch(Response.json({ id: THREAD, messages: [{ id: TOKEN }] }));
    expect(
      (
        await failure(
          readGmailWatchThread(
            request(),
            binding,
            TOKEN,
            AbortSignal.timeout(5000),
          ),
        )
      ).code,
    ).toBe("invalid_answer");
  });
});

describe("profile", () => {
  test("reads Gmail's own profile with the bearer and returns the lowercased address", async () => {
    const seen = stubFetch(
      Response.json({ emailAddress: "Me@Example.com", messagesTotal: 3 }),
    );
    expect(await readGmailWatchProfile(TOKEN, AbortSignal.timeout(5000))).toBe(
      "me@example.com",
    );
    expect(seen[0]?.url).toBe(
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
    );
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
  });

  test("refuses a missing, malformed or oversized profile", async () => {
    for (const response of [
      Response.json({}),
      Response.json({ emailAddress: "not an address" }),
      Response.json({ emailAddress: 7 }),
      new Response(
        JSON.stringify({
          emailAddress: "a@example.com",
          pad: "x".repeat(17 * 1024),
        }),
      ),
    ]) {
      stubFetch(response);
      const error = await failure(
        readGmailWatchProfile(TOKEN, AbortSignal.timeout(5000)),
      );
      expect(["invalid_answer", "too_large"]).toContain(error.code);
    }
  });
});
