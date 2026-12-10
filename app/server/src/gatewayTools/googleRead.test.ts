/**
 * The edge's Google reads answer every failure with a fixed, edge-owned text
 * (Task-1574 plan v03 AC4). Sentinels sit in the input, in Google's error
 * body, reason and headers, and in the token; no answer or log line holds
 * one. Every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  GoogleAnswerError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
} from "../googleApi.ts";
import { clearCalendarTimeZoneCaches } from "../googleCalendarRead.ts";
import { clearGmailLabelCaches } from "../googleGmailRead.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import { googleFailureText } from "./googleRead.ts";
import { EDGE_TOOLS } from "./tools.ts";

const SENTINEL = "sentinel-do-not-echo";
const TOKEN = "fake-google-access-sentinel-do-not-echo";
const VIEW = {
  kind: "google-oauth",
  subject: "subject-sentinel-do-not-echo",
  email: "sentinel-do-not-echo@example.test",
  scope: [
    "openid",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/meetings.space.readonly",
  ].join(" "),
  accessToken: TOKEN,
  expiresAt: Date.UTC(2026, 11, 4, 14, 0, 0),
};
const ZONE = { timeZone: "Europe/Berlin" } as const;

let lines: string[] = [];
/** The answer for every request; a test sets it. */
let answer: () => Response = () => new Response("{}");

beforeEach(() => {
  lines = [];
  clearGmailLabelCaches();
  clearCalendarTimeZoneCaches();
  answer = () => new Response("{}");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer()),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const caller: ToolCaller = {
  clientId: "client-1",
  exposed: () => true,
  credential: () =>
    Promise.resolve({ ok: true, credential: JSON.stringify(VIEW) }),
};

async function failsWith(name: string, args: object, message: string) {
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  const result = await host.call(name, args, caller);
  assert.deepEqual(result, { ok: false, code: "tool_error", message }, name);
  const seen = JSON.stringify(result) + lines.join("\n");
  assert.ok(!seen.includes(SENTINEL), `${name}: ${message}`);
  assert.ok(!seen.includes(TOKEN));
}

/** A Google error answer with sentinels in its body, reason and headers. */
const googleError =
  (status: number, reason = SENTINEL) =>
  () =>
    new Response(
      JSON.stringify({
        error: {
          code: status,
          message: SENTINEL,
          status: SENTINEL,
          errors: [{ reason, message: SENTINEL, domain: SENTINEL }],
        },
      }),
      {
        status,
        headers: { "x-sentinel": SENTINEL, "www-authenticate": SENTINEL },
      },
    );

describe("input refusals answer the local wording without the input", () => {
  const rows: Array<[string, object, string]> = [
    [
      "google_calendar_list_events",
      {},
      "Provide date or both from and to to avoid an unbounded Google Calendar query.",
    ],
    [
      "google_calendar_list_events",
      { date: SENTINEL },
      "date must be a YYYY-MM-DD date.",
    ],
    [
      "google_calendar_list_events",
      { from: SENTINEL, to: SENTINEL },
      "from must be an RFC3339 date/time.",
    ],
    [
      "google_drive_search_files",
      { folderId: `https://example.test/${SENTINEL}/` },
      "Could not read a Google Drive id from that value.",
    ],
    [
      "google_drive_search_files",
      { date: SENTINEL },
      "date must be a YYYY-MM-DD date.",
    ],
    [
      "google_drive_search_files",
      { modifiedFrom: SENTINEL },
      "modifiedFrom must be an RFC3339 date/time.",
    ],
    [
      "google_drive_get_file",
      { fileId: `https://example.test/${SENTINEL}/` },
      "Could not read a Google Drive id from that value.",
    ],
    [
      "google_gmail_read",
      { mode: "thread" },
      "threadId is required when mode=thread.",
    ],
    [
      "google_gmail_read",
      { mode: "message", messageId: "   " },
      "messageId is required when mode=message.",
    ],
    [
      "google_meet_list_records",
      {},
      "Provide at least date, from/to, or meetingCode to avoid an unbounded Google Meet query.",
    ],
    [
      "google_meet_list_records",
      { date: SENTINEL },
      "date must be a YYYY-MM-DD date.",
    ],
    [
      "google_meet_list_records",
      { from: SENTINEL, to: "2026-07-07T00:00:00Z" },
      "from must be an RFC3339 date/time.",
    ],
  ];
  for (const [name, args, message] of rows)
    test(`${name} ${JSON.stringify(args)}`, async () => {
      const fetchMock = vi.mocked(fetch);
      await failsWith(name, { ...args, ...ZONE }, message);
      assert.equal(fetchMock.mock.calls.length, 0);
    });

  test("a date YYYY-MM-DD cannot hold is refused or read, never echoed", async () => {
    const host = createToolHost(EDGE_TOOLS, {
      log: (line) => lines.push(line),
    });
    const result = await host.call(
      "google_calendar_list_events",
      { date: "2026-02-31", ...ZONE },
      caller,
    );
    assert.ok(!JSON.stringify(result).includes("2026-02-31") || result.ok);
  });
});

describe("Google's failures answer fixed texts", () => {
  const read = ["google_drive_search_files", ZONE] as const;
  const rows: Array<[string, () => Response, string]> = [
    [
      "401",
      googleError(401),
      "Google rejected the credential; connect Google again on the gateway's page.",
    ],
    [
      "403 insufficientPermissions",
      googleError(403, "insufficientPermissions"),
      "Google did not grant Drive; connect Google again on the gateway's page and allow it.",
    ],
    [
      "403 rateLimitExceeded",
      googleError(403, "rateLimitExceeded"),
      "Google is rate-limiting the Drive API; try again in a minute.",
    ],
    [
      "403 userRateLimitExceeded",
      googleError(403, "userRateLimitExceeded"),
      "Google is rate-limiting the Drive API; try again in a minute.",
    ],
    [
      "429",
      googleError(429),
      "Google is rate-limiting the Drive API; try again in a minute.",
    ],
    [
      "404",
      googleError(404),
      "Google found no such item, or this user cannot read it.",
    ],
    ["403 other", googleError(403), "Google refused the Drive read."],
    ["400", googleError(400), "Google refused the Drive read."],
    ["500", googleError(500), "Google answered HTTP 500."],
    ["503", googleError(503), "Google answered HTTP 503."],
    [
      "301",
      () =>
        new Response(null, {
          status: 301,
          headers: { location: `https://example.test/${SENTINEL}` },
        }),
      "Google answered HTTP 301.",
    ],
    [
      "200 that is not JSON",
      () => new Response(`<html>${SENTINEL}</html>`),
      "Google's answer could not be read.",
    ],
    [
      "200 with the wrong shape",
      () => new Response(JSON.stringify({ files: SENTINEL })),
      "Google's answer could not be read.",
    ],
    [
      "a body stream that fails",
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(SENTINEL));
            },
          }),
        ),
      "Google did not answer; try again.",
    ],
  ];
  for (const [label, respond, message] of rows)
    test(label, async () => {
      answer = respond;
      await failsWith(...read, message);
    });

  test("a network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError(`fetch failed: ${SENTINEL}`);
      }),
    );
    await failsWith(...read, "Google did not answer; try again.");
  });

  test("each API names itself", async () => {
    answer = googleError(429);
    await failsWith(
      "google_calendar_list_events",
      { date: "2026-07-06", ...ZONE },
      "Google is rate-limiting the Calendar API; try again in a minute.",
    );
    await failsWith(
      "google_gmail_read",
      { mode: "search", ...ZONE },
      "Google is rate-limiting the Gmail API; try again in a minute.",
    );
    await failsWith(
      "google_meet_list_records",
      { date: "2026-07-06", ...ZONE },
      "Google is rate-limiting the Meet API; try again in a minute.",
    );
    answer = googleError(403);
    await failsWith(
      "google_meet_list_records",
      { date: "2026-07-06", ...ZONE },
      "Google refused the Meet read.",
    );
  });
});

describe("googleFailureText", () => {
  test("every class has its text; refusals keep only their edge text", () => {
    assert.equal(
      googleFailureText(
        new GoogleReadRefusal("input", `bad ${SENTINEL}`, "bad input."),
      ),
      "bad input.",
    );
    assert.equal(
      googleFailureText(new GoogleReadRefusal("folder", SENTINEL)),
      "That id is a Drive folder; list its contents with google_drive_search_files and folderId.",
    );
    assert.equal(
      googleFailureText(new GoogleReadRefusal("not-text", SENTINEL)),
      "This file is not readable as text; open its webViewLink.",
    );
    assert.equal(
      googleFailureText(new GoogleReadRefusal("export", SENTINEL)),
      "Google could not export this file as text.",
    );
    assert.equal(
      googleFailureText(new GoogleHttpError("gmail", 502, SENTINEL)),
      "Google answered HTTP 502.",
    );
    assert.equal(
      googleFailureText(new GoogleAnswerError()),
      "Google's answer could not be read.",
    );
    assert.equal(
      googleFailureText(new GoogleTooLargeError()),
      "Google's answer was too large to read.",
    );
    for (const err of [new Error(SENTINEL), SENTINEL, undefined])
      assert.equal(googleFailureText(err), "Google did not answer; try again.");
  });
});
