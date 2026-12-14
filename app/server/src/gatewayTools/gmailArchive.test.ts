/**
 * The edge's Gmail archive (Task-1576): prepare's inbox listing and its
 * refusals (AC3), apply's bound, fence, ledger and after-send texts (AC4),
 * `/mcp`'s one call (AC5), the credential sentinels (AC6), the log lines
 * (AC2), the client route's refusal (AC1) and the shown text's cleaning
 * (O001). Through the tool host over `EDGE_TOOLS`, with global `fetch`
 * stubbed by a fake Gmail that answers only `gmail.googleapis.com`. Every
 * token, subject, email and id is fake.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { syntheticEchoSecret } from "../test/credentialOracle.ts";
import { clearGmailLabelCaches } from "../googleGmailRead.ts";
import {
  GMAIL_ARCHIVE_DESCRIPTION,
  NO_INBOX_MESSAGES,
  tooManyMessagesText,
} from "../gmailArchive.ts";
import {
  GOOGLE_500_BODY,
  GOOGLE_TEST_TOKEN,
  prefixThenErrorResponse,
} from "../test/googleReadFixtures.ts";
import { edgeField } from "./gmailArchive.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";
import {
  ITEMS_INVALID,
  PROPOSAL_WITHHELD,
  RESULT_WITHHELD,
  STOPPED,
  TWO_PHASE_ONLY,
  type ApplyAnswer,
} from "./twoPhase.ts";
import { STOP_TEXT } from "./writeCall.ts";

const NAME = "google_gmail_archive";
const SCOPE = (...names: string[]) =>
  names.map((name) => `https://www.googleapis.com/auth/${name}`).join(" ");
const ALL_SCOPES = `openid ${SCOPE("userinfo.email", "gmail.modify")}`;
const READONLY_SCOPES = `openid ${SCOPE("userinfo.email", "gmail.readonly")}`;
/** 2026-12-04T13:05:07.890Z: the log line keeps the second. */
const EXPIRES_AT = Date.UTC(2026, 11, 4, 13, 5, 7, 890);
const BATCH_URL =
  "https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify";

const INPUT_TEXT =
  "threadIds must hold Gmail thread ids from google_gmail_read.";
const SUBJECT_UNBOUND =
  "The gateway's Google account id cannot be bound to a proposal; nothing was written.";
const SCOPE_TEXT =
  "Google did not grant Gmail archive permission; connect Google again on the gateway's page and allow it.";
const ACCOUNT_CHANGED =
  "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.";
const NOT_CONFIRMED =
  "Gmail did not confirm the archive; some of these emails may already be archived. Check the inbox before asking again.";
const PREPARE_TIMEOUT =
  "Preparing the changes took too long; nothing was written. Send fewer items.";
const WRITE_TIMEOUT =
  "The tool timed out; some changes may have been applied, so check before retrying.";
const UNREADABLE = "Google's answer could not be read.";
const NOT_FOUND = "Google found no such item, or this user cannot read it.";

function viewOf(overrides: Record<string, unknown> = {}) {
  return {
    kind: "google-oauth",
    subject: "subject-a",
    email: "ada.edge@example.test",
    scope: ALL_SCOPES,
    accessToken: GOOGLE_TEST_TOKEN,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

let lines: string[] = [];

/** One request the fake Gmail saw. */
interface Seen {
  method: string;
  url: string;
  auth: string | null;
  body?: string;
  redirect?: RequestRedirect;
  signal?: AbortSignal;
}
let seen: Seen[] = [];
let unexpected: string[] = [];

beforeEach(() => {
  lines = [];
  seen = [];
  unexpected = [];
  clearGmailLabelCaches();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // AC6: no line, ever, carries the token.
  assert.ok(!lines.join("\n").includes(GOOGLE_TEST_TOKEN));
  assert.deepEqual(unexpected, []);
});

const posts = () => seen.filter((request) => request.method === "POST");

function message(
  id: string,
  threadId: string,
  labels: string[],
  from: string,
  subject: string,
) {
  return {
    id,
    threadId,
    labelIds: labels,
    payload: {
      headers: [
        { name: "From", value: from },
        { name: "Subject", value: subject },
      ],
    },
  };
}

const item = (
  messageId: string,
  threadId: string,
  sender: string,
  subject: string,
) => ({
  messageId,
  threadId,
  sender,
  subject,
  gmailUrl: `https://mail.google.com/mail/u/0/#all/${threadId}`,
});

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A response held until the request's signal aborts. */
const held = (init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () =>
      reject(new DOMException("aborted", "AbortError")),
    );
  });

type Answer = Response | ((init: RequestInit) => Promise<Response> | Response);

/**
 * The fake Gmail: `threads` answers each thread's metadata read (404 when
 * absent), `post` the one `batchModify` (204 by default). Anything else is
 * recorded as unexpected and fails the test.
 */
function stubGmail(threads: Record<string, Answer>, post?: Answer) {
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      seen.push({
        method,
        url: url.href,
        auth: new Headers(init.headers).get("authorization"),
        ...(typeof init.body === "string" ? { body: init.body } : {}),
        ...(init.redirect ? { redirect: init.redirect } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
      // A fixture's response is cloned, so one answers every test.
      const respond = (answer: Answer) =>
        typeof answer === "function" ? answer(init) : answer.clone();
      if (url.origin === "https://gmail.googleapis.com") {
        const thread = /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/.exec(
          url.pathname,
        )?.[1];
        if (method === "GET" && thread !== undefined) {
          assert.equal(
            url.search,
            "?format=metadata&metadataHeaders=From&metadataHeaders=Subject",
          );
          const answer = threads[thread];
          return answer
            ? respond(answer)
            : json({ error: { code: 404, message: "Not Found" } }, 404);
        }
        if (method === "POST" && url.href === BATCH_URL)
          return post ? respond(post) : new Response(null, { status: 204 });
      }
      unexpected.push(`${method} ${url.href}`);
      throw new Error(`unexpected request ${method} ${url.href}`);
    },
  );
}

const TWO_THREADS = {
  "thread-a": json({
    id: "thread-a",
    messages: [
      message(
        "message-a",
        "thread-a",
        ["INBOX", "UNREAD"],
        "Alice Example <alice@example.com>",
        "Quarterly plan",
      ),
      message(
        "sent-reply",
        "thread-a",
        ["SENT"],
        "Me <me@example.com>",
        "Re: Quarterly plan",
      ),
    ],
  }),
  "thread-b": json({
    id: "thread-b",
    messages: [
      message(
        "message-b",
        "thread-b",
        ["INBOX"],
        "Bob Example <bob@example.com>",
        "Travel receipt",
      ),
    ],
  }),
};
const TWO_ITEMS = [
  item(
    "message-a",
    "thread-a",
    "Alice Example <alice@example.com>",
    "Quarterly plan",
  ),
  item(
    "message-b",
    "thread-b",
    "Bob Example <bob@example.com>",
    "Travel receipt",
  ),
];

function callerOf(
  view: object = viewOf(),
  signal?: AbortSignal,
): ToolCaller & { reads: string[] } {
  const reads: string[] = [];
  return {
    clientId: "client-google-1",
    exposed: () => true,
    reads,
    ...(signal ? { signal } : {}),
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve<CredentialOutcome>({
        ok: true,
        credential: JSON.stringify(view),
      });
    },
  };
}

/** A caller whose credential read answers only when `release` runs. */
function heldCaller(signal?: AbortSignal) {
  let release: () => void = () => {};
  const caller: ToolCaller = {
    clientId: "client-google-1",
    exposed: () => true,
    ...(signal ? { signal } : {}),
    credential: () =>
      new Promise<CredentialOutcome>((resolve) => {
        release = () =>
          resolve({ ok: true, credential: JSON.stringify(viewOf()) });
      }),
  };
  return { caller, release: () => release() };
}

const host = () =>
  createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });

async function apply(
  items: unknown[],
  caller: ToolCaller = callerOf(),
  site = "subject-a",
): Promise<ApplyAnswer> {
  return host().apply(NAME, { site, items }, caller);
}

const allPossible = (count: number) =>
  Array.from({ length: count }, () => "possible");

describe("google_gmail_archive prepare (AC3)", () => {
  test("lists every inbox message as the local card does, reading only", async () => {
    stubGmail(TWO_THREADS);
    const caller = callerOf();
    const answer = await host().prepare(
      NAME,
      { threadIds: [" thread-a ", "thread-b", "thread-a", ""] },
      caller,
    );
    assert.deepEqual(answer, {
      ok: true,
      site: "subject-a",
      items: TWO_ITEMS,
      warnings: [],
    });
    assert.deepEqual(caller.reads, ["google"]);
    assert.deepEqual(
      seen.map(({ method, url, auth }) => [method, url, auth]),
      ["thread-a", "thread-b"].map((id) => [
        "GET",
        `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        `Bearer ${GOOGLE_TEST_TOKEN}`,
      ]),
    );
    // AC2: the view's line precedes the call's.
    assert.equal(
      lines[0],
      "google view google_gmail_archive client client-google-1 expires 2026-12-04T13:05:07Z",
    );
    assert.match(
      lines[1]!,
      /^tool google_gmail_archive prepare client client-google-1 ok \d+ms$/,
    );
    assert.equal(lines.length, 2);
  });

  test("a read-only grant is refused before any Gmail request", async () => {
    stubGmail(TWO_THREADS);
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-a"] },
      callerOf(viewOf({ scope: READONLY_SCOPES })),
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: SCOPE_TEXT,
    });
    assert.deepEqual(seen, []);
  });

  test("the schema's bounds refuse before the credential is read", async () => {
    stubGmail(TWO_THREADS);
    for (const threadIds of [
      [],
      Array.from({ length: 101 }, (_, index) => `t${index}`),
      "thread-a",
      [7],
    ]) {
      const caller = callerOf();
      const answer = await host().prepare(NAME, { threadIds }, caller);
      assert.equal(answer.ok, false);
      assert.equal(!answer.ok && answer.code, "invalid_params");
      assert.deepEqual(caller.reads, []);
    }
    const extra = callerOf();
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-a"], query: "in:inbox" },
      extra,
    );
    assert.equal(!answer.ok && answer.code, "invalid_params");
    assert.deepEqual(extra.reads, []);
    assert.deepEqual(seen, []);
  });

  test("ids outside Gmail's form are refused before the credential is read", async () => {
    stubGmail(TWO_THREADS);
    for (const threadIds of [
      ["a/b"],
      ["../messages/batchModify"],
      ["thread a"],
      [" ", ""],
      ["x".repeat(129)],
    ]) {
      const caller = callerOf();
      assert.deepEqual(await host().prepare(NAME, { threadIds }, caller), {
        ok: false,
        code: "tool_error",
        message: INPUT_TEXT,
      });
      assert.deepEqual(caller.reads, []);
    }
    assert.deepEqual(seen, []);
  });

  test("no inbox message, or more than 200, is the local refusal", async () => {
    stubGmail({
      "thread-sent": json({
        id: "thread-sent",
        messages: [message("m1", "thread-sent", ["SENT"], "Me", "Hi")],
      }),
      "thread-empty": json({ id: "thread-empty" }),
      "thread-big": json({
        id: "thread-big",
        messages: Array.from({ length: 201 }, (_, index) =>
          message(
            `m${index}`,
            "thread-big",
            ["INBOX"],
            "S",
            `Subject ${index}`,
          ),
        ),
      }),
    });
    assert.deepEqual(
      await host().prepare(
        NAME,
        { threadIds: ["thread-sent", "thread-empty"] },
        callerOf(),
      ),
      { ok: false, code: "tool_error", message: NO_INBOX_MESSAGES },
    );
    assert.deepEqual(
      await host().prepare(NAME, { threadIds: ["thread-big"] }, callerOf()),
      { ok: false, code: "tool_error", message: tooManyMessagesText(201) },
    );
    assert.deepEqual(posts(), []);
  });

  test("Google's failures answer fixed texts, never its body", async () => {
    stubGmail({
      "thread-500": json(GOOGLE_500_BODY, 500),
      "thread-noid": json({ messages: [] }),
      "thread-badid": json({
        id: "thread-badid",
        messages: [message("bad/id", "thread-badid", ["INBOX"], "S", "x")],
      }),
      "thread-labels": json({
        id: "thread-labels",
        messages: [{ id: "m1", labelIds: "INBOX" }],
      }),
    });
    const cases: Array<[string, string]> = [
      ["thread-404", NOT_FOUND],
      ["thread-500", "Google answered HTTP 500."],
      ["thread-noid", UNREADABLE],
      ["thread-badid", UNREADABLE],
      ["thread-labels", UNREADABLE],
    ];
    for (const [threadId, message] of cases)
      assert.deepEqual(
        await host().prepare(NAME, { threadIds: [threadId] }, callerOf()),
        { ok: false, code: "tool_error", message },
        threadId,
      );
    assert.deepEqual(posts(), []);
  });

  test("the subject binds when it fits the client's 253 bound, else refuses", async () => {
    stubGmail(TWO_THREADS);
    const fits = "s".repeat(253);
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-b"] },
      callerOf(viewOf({ subject: fits })),
    );
    assert.equal(answer.ok && answer.site, fits);
    // The view decoder admits 255 printable characters; the client's apply
    // decoder 253, so 254 and 255 are the archive's own refusal.
    for (const subject of ["s".repeat(254), "s".repeat(255)]) {
      seen = [];
      assert.deepEqual(
        await host().prepare(
          NAME,
          { threadIds: ["thread-b"] },
          callerOf(viewOf({ subject })),
        ),
        { ok: false, code: "tool_error", message: SUBJECT_UNBOUND },
      );
      assert.deepEqual(seen, []);
    }
    assert.deepEqual(
      await host().prepare(
        NAME,
        { threadIds: ["thread-b"] },
        callerOf(viewOf({ subject: "evil host" })),
      ),
      {
        ok: false,
        code: "tool_error",
        message:
          "The stored Google credential is invalid; connect Google again on the gateway's page.",
      },
    );
    assert.deepEqual(seen, []);
  });

  test("200 CJK items at the longest fields stay under the proposal cap", async () => {
    const sender = "送".repeat(400);
    const subject = "件".repeat(600);
    stubGmail({
      "thread-cjk": json({
        id: "thread-cjk",
        messages: Array.from({ length: 200 }, (_, index) =>
          message(`m${index}`, "thread-cjk", ["INBOX"], sender, subject),
        ),
      }),
    });
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-cjk"] },
      callerOf(),
    );
    assert.ok(answer.ok, JSON.stringify(answer).slice(0, 300));
    assert.equal(answer.items.length, 200);
    assert.deepEqual(answer.items[0], {
      messageId: "m0",
      threadId: "thread-cjk",
      sender: `${"送".repeat(320)}…`,
      subject: `${"件".repeat(500)}…`,
      gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-cjk",
    });
  });

  test("a read held past prepare's 30 s ends as its timeout, nothing written", async () => {
    vi.useFakeTimers();
    stubGmail({ "thread-held": held });
    const pending = host().prepare(
      NAME,
      { threadIds: ["thread-held"] },
      callerOf(),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    assert.deepEqual(await pending, {
      ok: false,
      code: "timeout",
      message: PREPARE_TIMEOUT,
    });
    assert.equal(seen[0]?.signal?.aborted, true);
    assert.deepEqual(posts(), []);
  });

  test("O001: shown headers are cleaned and cut on the card", async () => {
    stubGmail({
      "thread-u": json({
        id: "thread-u",
        messages: [
          message(
            "m-u",
            "thread-u",
            ["INBOX"],
            "Eve\uD800 <eve@example.com>\u0007",
            `\u0000${"ü".repeat(499)}😀tail`,
          ),
          message("m-c", "thread-u", ["INBOX"], "\u0001\u0002", "\n\t"),
        ],
      }),
    });
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-u"] },
      callerOf(),
    );
    assert.ok(answer.ok);
    assert.deepEqual(answer.items, [
      item("m-u", "thread-u", "Eve� <eve@example.com>", `${"ü".repeat(499)}…`),
      item("m-c", "thread-u", "(unknown sender)", "(no subject)"),
    ]);
  });
});

describe("edgeField (O001)", () => {
  test.each([
    ["a\uD800b", 10, "a�b"],
    ["\uDC00x", 10, "�x"],
    ["x\uD83D", 10, "x�"],
    ["😀", 10, "😀"],
    ["a\u0000b\nc\u007f", 10, "a b c"],
    ["  x  ", 10, "x"],
    ["xxxxxxxxxx", 5, "xxxxx…"],
    ["xxxxx", 5, "xxxxx"],
    ["abcd😀e", 5, "abcd…"],
    ["abc😀e", 5, "abc😀…"],
    ["中文字符串", 3, "中文字…"],
  ])("%j cut to %i is %j", (value, max, expected) => {
    assert.equal(edgeField(value, max), expected);
  });
});

describe("google_gmail_archive apply (AC4)", () => {
  test("archives exactly the approved ids in one POST, every item possible", async () => {
    stubGmail({});
    const caller = callerOf();
    const answer = await apply(TWO_ITEMS, caller);
    assert.deepEqual(answer, {
      ok: true,
      effects: "possible",
      results: [
        { messageId: "message-a", effects: "possible" },
        { messageId: "message-b", effects: "possible" },
      ],
    });
    assert.deepEqual(caller.reads, ["google"]);
    assert.equal(seen.length, 1);
    const [post] = posts();
    assert.equal(post!.url, BATCH_URL);
    assert.equal(post!.auth, `Bearer ${GOOGLE_TEST_TOKEN}`);
    assert.equal(post!.redirect, "manual");
    assert.deepEqual(JSON.parse(post!.body!), {
      ids: ["message-a", "message-b"],
      removeLabelIds: ["INBOX"],
    });
    assert.equal(
      lines[0],
      "google view google_gmail_archive client client-google-1 expires 2026-12-04T13:05:07Z",
    );
    assert.match(
      lines[1]!,
      /^tool google_gmail_archive apply client client-google-1 ok \d+ms$/,
    );
  });

  test("Gmail's `{}` and 200 empty answers also confirm", async () => {
    for (const body of ["{}", "", " {} "]) {
      stubGmail({}, new Response(body, { status: 200 }));
      assert.equal((await apply(TWO_ITEMS)).ok, true, JSON.stringify(body));
    }
  });

  test("200 items go in the one request", async () => {
    stubGmail({});
    const items = Array.from({ length: 200 }, (_, index) =>
      item(`m${index}`, `t${index % 7}`, "S", "x"),
    );
    const answer = await apply(items);
    assert.ok(answer.ok);
    assert.equal(answer.results.length, 200);
    assert.equal(posts().length, 1);
    assert.equal(JSON.parse(posts()[0]!.body!).ids.length, 200);
  });

  test("another subject is refused unsent, nothing written", async () => {
    stubGmail({});
    assert.deepEqual(await apply(TWO_ITEMS, callerOf(), "subject-b"), {
      ok: false,
      code: "tool_error",
      message: ACCOUNT_CHANGED,
      effects: "none",
    });
    assert.deepEqual(seen, []);
  });

  test("a read-only grant is refused unsent", async () => {
    stubGmail({});
    assert.deepEqual(
      await apply(TWO_ITEMS, callerOf(viewOf({ scope: READONLY_SCOPES }))),
      {
        ok: false,
        code: "tool_error",
        message: `${SCOPE_TEXT} Nothing was written.`,
        effects: "none",
      },
    );
    assert.deepEqual(seen, []);
  });

  test("tampered items are invalid, unsent", async () => {
    stubGmail({});
    const [a, b] = TWO_ITEMS as [(typeof TWO_ITEMS)[0], (typeof TWO_ITEMS)[0]];
    for (const items of [
      [],
      [{ ...a, extra: 1 }],
      [{ ...a, messageId: "a/b" }],
      [a, { ...b, messageId: "message-a" }],
      [{ ...a, gmailUrl: "https://evil.example/#all/thread-a" }],
      [{ ...a, sender: "" }],
      [{ ...a, subject: "x".repeat(502) }],
      [{ ...a, subject: "bad\u0000" }],
      [{ ...a, sender: "x\uD800" }],
      Array.from({ length: 201 }, (_, index) =>
        item(`m${index}`, "t", "S", "x"),
      ),
    ])
      assert.deepEqual(
        await apply(items),
        {
          ok: false,
          code: "invalid_params",
          message: ITEMS_INVALID,
          effects: "none",
        },
        JSON.stringify(items).slice(0, 200),
      );
    assert.deepEqual(seen, []);
  });

  test("a cancel at admission stops before the send", async () => {
    stubGmail({});
    const answer = await apply(
      TWO_ITEMS,
      callerOf(viewOf(), AbortSignal.abort()),
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: STOPPED,
      effects: "none",
    });
    assert.deepEqual(seen, []);
  });

  test("a cancel during the held credential read stops before the send", async () => {
    stubGmail({});
    const cancel = new AbortController();
    const { caller, release } = heldCaller(cancel.signal);
    const pending = apply(TWO_ITEMS, caller);
    await Promise.resolve();
    cancel.abort();
    release();
    assert.deepEqual(await pending, {
      ok: false,
      code: "tool_error",
      message: STOPPED,
      effects: "none",
    });
    assert.deepEqual(seen, []);
  });

  test("past the stop cutoff nothing is sent", async () => {
    vi.useFakeTimers();
    stubGmail({});
    const { caller, release } = heldCaller();
    const pending = apply(TWO_ITEMS, caller);
    await vi.advanceTimersByTimeAsync(38_001);
    release();
    assert.deepEqual(await pending, {
      ok: false,
      code: "tool_error",
      message: STOP_TEXT,
      effects: "none",
    });
    assert.deepEqual(seen, []);
  });

  test("the deadline during the credential read ends with nothing sent", async () => {
    vi.useFakeTimers();
    stubGmail({});
    const { caller, release } = heldCaller();
    const pending = apply(TWO_ITEMS, caller);
    await vi.advanceTimersByTimeAsync(45_000);
    assert.deepEqual(await pending, {
      ok: false,
      code: "timeout",
      message: WRITE_TIMEOUT,
      effects: "none",
    });
    release();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(seen, []);
  });

  test("a cancel once the POST left does not stop it", async () => {
    const cancel = new AbortController();
    let answer: (res: Response) => void = () => {};
    stubGmail(
      {},
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const pending = apply(TWO_ITEMS, callerOf(viewOf(), cancel.signal));
    await vi.waitFor(() => assert.equal(posts().length, 1));
    cancel.abort();
    assert.equal(posts()[0]!.signal?.aborted, false);
    answer(new Response(null, { status: 204 }));
    assert.equal((await pending).ok, true);
  });

  test("every failure after the send says the emails may be archived", async () => {
    const failures: Array<[string, Answer]> = [
      ["500", json(GOOGLE_500_BODY, 500)],
      ["401", json({ error: { code: 401 } }, 401)],
      [
        "302",
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/" },
        }),
      ],
      [
        "network",
        () => Promise.reject(new TypeError("fetch failed: socket closed")),
      ],
      ["body", json({ error: "unexpected" })],
      ["array", json([])],
      ["text", new Response("done", { status: 200 })],
      ["oversize", new Response(" ".repeat(5_000), { status: 200 })],
      ["stream", () => prefixThenErrorResponse(10)],
    ];
    for (const [label, post] of failures) {
      seen = [];
      stubGmail({}, post);
      assert.deepEqual(
        await apply(TWO_ITEMS),
        {
          ok: false,
          code: "tool_error",
          message: NOT_CONFIRMED,
          effects: "possible",
          itemEffects: allPossible(2),
        },
        label,
      );
      assert.equal(posts().length, 1, label);
    }
  });

  test("the deadline during the POST aborts it, every item possible", async () => {
    vi.useFakeTimers();
    stubGmail({}, held);
    const pending = apply(TWO_ITEMS);
    await vi.advanceTimersByTimeAsync(45_000);
    assert.deepEqual(await pending, {
      ok: false,
      code: "timeout",
      message: WRITE_TIMEOUT,
      effects: "possible",
      itemEffects: allPossible(2),
    });
    assert.equal(posts()[0]!.signal?.aborted, true);
  });
});

describe("google_gmail_archive credential sentinels (AC6)", () => {
  test("derived Google access-token forms also withhold proposals and results", async () => {
    const token = syntheticEchoSecret("Gmail archive");
    const echo = Buffer.from(token).toString("base64url");
    const caller = callerOf(viewOf({ accessToken: token }));
    stubGmail({
      "thread-s": json({
        id: "thread-s",
        messages: [message("m-s", "thread-s", ["INBOX"], "S", `see ${echo}`)],
      }),
    });
    const prepared = await host().prepare(
      NAME,
      { threadIds: ["thread-s"] },
      caller,
    );
    assert.ok(!prepared.ok && prepared.message === PROPOSAL_WITHHELD);
    const applied = await apply([item(echo, "thread-s", "S", "x")], caller);
    assert.ok(!applied.ok && applied.message === RESULT_WITHHELD);
    assert.equal(posts().length, 1);
  });
  test("a proposal carrying the token is withheld", async () => {
    stubGmail({
      "thread-s": json({
        id: "thread-s",
        messages: [
          message(
            "m-s",
            "thread-s",
            ["INBOX"],
            "S",
            `see ${GOOGLE_TEST_TOKEN}`,
          ),
        ],
      }),
    });
    const answer = await host().prepare(
      NAME,
      { threadIds: ["thread-s"] },
      callerOf(),
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: PROPOSAL_WITHHELD,
    });
    assert.ok(!JSON.stringify(answer).includes(GOOGLE_TEST_TOKEN));
  });

  test("a result carrying the token is withheld after the send", async () => {
    stubGmail({});
    const answer = await apply([item(GOOGLE_TEST_TOKEN, "thread-s", "S", "x")]);
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: RESULT_WITHHELD,
      effects: "possible",
      itemEffects: ["possible"],
    });
    assert.equal(posts().length, 1);
  });
});

describe("google_gmail_archive routes (AC1, AC5)", () => {
  test("a client's tools.call is refused unread and unsent", async () => {
    stubGmail(TWO_THREADS);
    const caller = callerOf();
    assert.deepEqual(
      await host().callForClient(NAME, { threadIds: ["thread-a"] }, caller),
      { ok: false, code: "invalid_params", message: TWO_PHASE_ONLY },
    );
    assert.deepEqual(caller.reads, []);
    assert.deepEqual(seen, []);
  });

  test("the client listing is two-phase with the local description; /mcp's says no approval", () => {
    const listed = host()
      .list(() => true)
      .find((tool) => tool.name === NAME);
    assert.equal(listed?.twoPhase, true);
    assert.equal(listed?.effect, "write");
    assert.equal(listed?.actionKey, "google:write");
    const mcp = host()
      .mcpList(() => true)
      .find((tool) => tool.name === NAME);
    assert.ok(
      mcp?.description.startsWith(
        "Archives the inbox messages of the given Gmail threads immediately, with no approval step; call it only when the user explicitly asks to archive these threads.",
      ),
    );
    assert.notEqual(mcp?.description, GMAIL_ARCHIVE_DESCRIPTION);
  });

  test("/mcp archives in one call", async () => {
    stubGmail(TWO_THREADS);
    const answer = await host().mcpCall(
      NAME,
      { threadIds: ["thread-a", "thread-b"] },
      callerOf(),
    );
    assert.deepEqual(answer, {
      ok: true,
      text: JSON.stringify({ status: "archived", messages: 2, threads: 2 }),
    });
    assert.deepEqual(
      seen.map((request) => request.method),
      ["GET", "GET", "POST"],
    );
    assert.deepEqual(JSON.parse(posts()[0]!.body!), {
      ids: ["message-a", "message-b"],
      removeLabelIds: ["INBOX"],
    });
  });

  test("/mcp refusals and a cancel before the send send nothing", async () => {
    stubGmail(TWO_THREADS);
    assert.deepEqual(
      await host().mcpCall(
        NAME,
        { threadIds: ["thread-a"] },
        callerOf(viewOf({ scope: READONLY_SCOPES })),
      ),
      { ok: false, code: "tool_error", message: SCOPE_TEXT },
    );
    const cancel = new AbortController();
    stubGmail({
      "thread-a": () => {
        cancel.abort();
        return TWO_THREADS["thread-a"].clone();
      },
    });
    const answer = await host().mcpCall(
      NAME,
      { threadIds: ["thread-a"] },
      callerOf(viewOf(), cancel.signal),
    );
    assert.equal(!answer.ok && answer.code, "cancelled");
    assert.deepEqual(posts(), []);
  });

  test("/mcp after the send: Gmail's failure and the deadline say it may have run", async () => {
    stubGmail(TWO_THREADS, json(GOOGLE_500_BODY, 500));
    assert.deepEqual(
      await host().mcpCall(NAME, { threadIds: ["thread-b"] }, callerOf()),
      { ok: false, code: "tool_error", message: NOT_CONFIRMED },
    );
    vi.useFakeTimers();
    seen = [];
    stubGmail(
      {
        "thread-b": json({
          id: "thread-b",
          messages: [message("message-b", "thread-b", ["INBOX"], "B", "x")],
        }),
      },
      held,
    );
    const pending = host().mcpCall(
      NAME,
      { threadIds: ["thread-b"] },
      callerOf(),
    );
    await vi.advanceTimersByTimeAsync(45_000);
    assert.deepEqual(await pending, {
      ok: false,
      code: "timeout",
      message: WRITE_TIMEOUT,
    });
    assert.equal(posts()[0]!.signal?.aborted, true);
  });
});
