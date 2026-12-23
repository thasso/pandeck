/**
 * The Google read core's two policies (Task-1574 plan v03 AC1b, AC6, AC6b,
 * AC8): the edge's URL check, its bounded readers and strict JSON, against
 * the local policy's unchanged behavior. Every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import {
  GoogleAnswerError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
  LOCAL_POLICY,
  edgeReadPolicy,
  googleGetJson,
  googleGetText,
  type GoogleReadContext,
  type GoogleReadPolicy,
} from "./googleApi.ts";
import { hasEndpointShape, isMeetResourceName } from "./googleAnswerShapes.ts";
import {
  clearGmailLabelCaches,
  runGmailRead,
  type GmailReadParams,
} from "./googleGmailRead.ts";
import { listMeetArtifactsForConferenceRecord } from "./googleMeetArtifacts.ts";
import { stubGoogleFetch } from "./test/googleReadFixtures.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const edge = (): GoogleReadPolicy =>
  edgeReadPolicy({
    signal: new AbortController().signal,
    describeFailure: () => "fixed",
  });

test("attachment preflight preserves hard answer, call and request bounds", async () => {
  const policy = edge();
  assert.equal(policy.attachmentFits(1024), true);
  assert.equal(policy.attachmentFits(13 * 1024 * 1024), false);
  assert.equal(policy.attachmentFits(null), true);
  for (let i = 0; i < 3; i++)
    await policy.readBody(new Response("x".repeat(16 * 1024 * 1024 - 1024)));
  assert.equal(policy.attachmentFits(1024), false);
  const requests = edge();
  for (let i = 0; i < 200; i++) requests.beforeRequest(undefined);
  assert.equal(requests.attachmentFits(1), false);
  assert.equal(LOCAL_POLICY.attachmentFits(10 * 1024 ** 3), true);
});

test("T7 both policies share the extraction limits and own their skip notes", () => {
  const policy = edge();
  assert.equal(LOCAL_POLICY.attachmentExtraction, policy.attachmentExtraction);
  assert.deepEqual(LOCAL_POLICY.attachmentExtraction, {
    maxEntryBytes: 256 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    maxEntries: 256,
  });
  assert.equal(
    LOCAL_POLICY.attachmentSkipNote("a.docx"),
    "Attachment: a.docx (not read: too large)",
  );
  assert.equal(
    policy.attachmentSkipNote("a.docx"),
    "Attachment: a.docx (not read through the gateway: too large)",
  );
});

const ctxOf = (policy: GoogleReadPolicy): GoogleReadContext => ({
  accessToken: "fake-token",
  timeZone: "UTC",
  cacheKey: "subject-a",
  policy,
});

/** A streamed body from `chunks`, counting pulls and noting a cancel. */
function streamed(chunks: Uint8Array[], failAfter = false) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = chunks[state.pulled];
      state.pulled += 1;
      if (chunk) controller.enqueue(chunk);
      else if (failAfter) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.error(new Error("stream reset"));
      } else controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status: 200 }), state };
}

const bytes = (text: string) => new TextEncoder().encode(text);

/** `text`'s bytes split into chunks at the given byte offsets. */
function split(text: string, ...at: number[]): Uint8Array[] {
  const all = bytes(text);
  const cuts = [0, ...at, all.byteLength];
  return cuts.slice(1).map((end, i) => all.slice(cuts[i]!, end));
}

const TEXT_POLICIES = [
  ["EDGE", edge],
  ["LOCAL", () => LOCAL_POLICY],
] as const;

async function readText(
  policy: () => GoogleReadPolicy,
  response: Response,
  maxChars: number,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response),
  );
  return googleGetText(ctxOf(policy()), "drive", "files/x?alt=media", maxChars);
}

for (const [name, policy] of TEXT_POLICIES)
  describe(`the ${name} text reader`, () => {
    const policyText = (response: Response, maxChars: number) =>
      readText(policy, response, maxChars);

    test("a body of exactly maxChars is read whole; maxChars + 1 stops at the prefix", async () => {
      assert.equal(
        await policyText(new Response("a".repeat(10)), 10),
        "a".repeat(10),
      );
      assert.equal(
        await policyText(new Response("a".repeat(11)), 10),
        "a".repeat(11),
      );
      assert.equal(
        await policyText(new Response("a".repeat(50)), 10),
        "a".repeat(11),
      );
    });

    test("a 300,000-char body pulls at most one chunk past the prefix and is cancelled", async () => {
      const chunk = bytes("z".repeat(16_384));
      const { response, state } = streamed(Array(19).fill(chunk));
      const text = await policyText(response, 12_000);
      assert.equal(text, "z".repeat(12_001));
      assert.ok(state.pulled <= 2, `pulled ${state.pulled}`);
      assert.ok(state.cancelled);
    });

    for (const [label, char] of [
      ["é (2 bytes)", "é"],
      ["an emoji (4 bytes)", "😀"],
    ] as const)
      test(`${label} split across chunks decodes as res.text() does`, async () => {
        const text = `${"a".repeat(5)}${char}${"b".repeat(10)}`;
        for (let cut = 1; cut < bytes(char).byteLength; cut += 1) {
          const expected = (await new Response(text).text()).slice(0, 9);
          const { response } = streamed(split(text, 5 + cut));
          assert.equal(await policyText(response, 8), expected, `cut ${cut}`);
        }
      });

    test("prefix then error returns the prefix, body cancelled", async () => {
      const { response, state } = streamed([bytes("p".repeat(12_002))], true);
      assert.equal(await policyText(response, 12_000), "p".repeat(12_001));
      assert.ok(state.cancelled);
    });

    test("an error before the prefix is complete is thrown", async () => {
      const { response } = streamed([bytes("p".repeat(100))], true);
      await assert.rejects(policyText(response, 12_000), /stream reset/);
    });
  });

/** An error answer whose body fails before any byte. */
function failedBody(status: number, err: unknown = new Error("body reset")) {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(err);
      },
    }),
    { status },
  );
}

/** An error answer whose body runs past the edge's 16 MiB answer limit. */
function oversizedBody(status: number) {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 17) controller.close();
        else controller.enqueue(chunk);
      },
    }),
    { status },
  );
}

const answering = (response: () => Response) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response()),
  );

const getJson = (policy: GoogleReadPolicy) =>
  googleGetJson(ctxOf(policy), "driveFiles", "files");
const getText = (policy: GoogleReadPolicy) =>
  googleGetText(ctxOf(policy), "drive", "files/x?alt=media", 100);

describe("F001 an error answer's failed body on the edge", () => {
  for (const [label, read] of [
    ["JSON", getJson],
    ["text", getText],
  ] as const) {
    test(`${label}: a 401 keeps its status and latches the call`, async () => {
      answering(() => failedBody(401));
      const policy = edge();
      await assert.rejects(
        read(policy),
        (err: unknown) =>
          err instanceof GoogleHttpError &&
          err.status === 401 &&
          err.reasons.length === 0,
      );
      assert.throws(
        () => policy.beforeRequest(undefined),
        (err: unknown) => err instanceof GoogleHttpError && err.status === 401,
      );
    });

    test(`${label}: a 403 keeps its status, with no reason invented`, async () => {
      answering(() => failedBody(403));
      const policy = edge();
      await assert.rejects(read(policy), (err: unknown) => {
        assert.ok(err instanceof GoogleHttpError);
        assert.equal(err.status, 403);
        assert.deepEqual(err.reasons, []);
        assert.equal(policy.isTerminal(err), false);
        return true;
      });
      policy.beforeRequest(undefined);
    });

    test(`${label}: an abort while the body is read stays an abort`, async () => {
      const abort = new DOMException("aborted", "AbortError");
      answering(() => failedBody(401, abort));
      await assert.rejects(read(edge()), (err: unknown) => err === abort);
    });

    test(`${label}: an oversized 500 body is too large; an oversized 401 body stays a 401`, async () => {
      answering(() => oversizedBody(500));
      await assert.rejects(read(edge()), GoogleTooLargeError);
      answering(() => oversizedBody(401));
      const policy = edge();
      await assert.rejects(
        read(policy),
        (err: unknown) => err instanceof GoogleHttpError && err.status === 401,
      );
      assert.throws(() => policy.beforeRequest(undefined));
    });

    test(`${label}: LOCAL still throws the body's own failure`, async () => {
      answering(() => failedBody(401));
      await assert.rejects(read(LOCAL_POLICY), /^Error: body reset$/);
    });
  }

  test("LOCAL Meet artifacts still record the failure and read the recordings", async () => {
    const stub = stubGoogleFetch((url) =>
      url.pathname.endsWith("/transcripts") ? failedBody(401) : undefined,
    );
    const result = await listMeetArtifactsForConferenceRecord({
      ctx: { ...ctxOf(LOCAL_POLICY), cacheKey: "local" },
      recordName: "conferenceRecords/rec-1",
      includeTranscriptEntries: true,
    });
    assert.deepEqual(result.errors, ["transcripts: body reset"]);
    assert.deepEqual(
      stub.seen.map((r) => r.url.pathname.split("/").at(-1)),
      ["transcripts", "recordings"],
    );
  });
});

describe("the edge's terminal latch", () => {
  const terminal: Array<[string, unknown]> = [
    ["a 401", new GoogleHttpError("meet", 401, "{}")],
    [
      "missing scope",
      new GoogleHttpError(
        "meet",
        403,
        JSON.stringify({
          error: { errors: [{ reason: "insufficientPermissions" }] },
        }),
      ),
    ],
    ["a too-large answer", new GoogleTooLargeError()],
    ["an AbortError", Object.assign(new Error("x"), { name: "AbortError" })],
  ];
  for (const [label, err] of terminal)
    test(`after ${label}, even a swallowed one, no request starts`, () => {
      const policy = edge();
      policy.beforeRequest(undefined);
      policy.afterFailure(err);
      assert.equal(policy.isTerminal(err), true);
      assert.throws(
        () => policy.beforeRequest(undefined),
        (thrown) => thrown === err,
      );
    });

  test("other failures leave later requests open", () => {
    const policy = edge();
    for (const err of [
      new GoogleHttpError("meet", 500, "{}"),
      new GoogleHttpError("meet", 403, "{}"),
      new GoogleAnswerError(),
      new TypeError("fetch failed"),
    ]) {
      policy.afterFailure(err);
      assert.equal(policy.isTerminal(err), false);
      policy.beforeRequest(undefined);
    }
  });

  test("an aborted call sends nothing more", () => {
    const controller = new AbortController();
    const policy = edgeReadPolicy({
      signal: controller.signal,
      describeFailure: () => "fixed",
    });
    policy.beforeRequest(undefined);
    controller.abort(new Error("gone"));
    assert.throws(() => policy.beforeRequest(undefined), /gone/);
  });

  test("the 201st request of a call is refused, and stays refused", () => {
    const policy = edge();
    for (let i = 0; i < 200; i += 1) policy.beforeRequest(undefined);
    assert.throws(() => policy.beforeRequest(undefined), GoogleTooLargeError);
    assert.throws(() => policy.beforeRequest(undefined), GoogleTooLargeError);
  });

  test("an opted-in 600-request cap counts down and refuses request 601", () => {
    const policy = edgeReadPolicy({
      signal: new AbortController().signal,
      describeFailure: () => "fixed",
      maxRequests: 600,
    });
    assert.equal(LOCAL_POLICY.requestsRemaining(), Infinity);
    assert.equal(policy.requestsRemaining(), 600);
    for (let i = 0; i < 599; i++) policy.beforeRequest(undefined);
    assert.equal(policy.requestsRemaining(), 1);
    assert.equal(policy.attachmentFits(null), true);
    policy.beforeRequest(undefined);
    assert.equal(policy.requestsRemaining(), 0);
    assert.equal(policy.attachmentFits(null), false);
    assert.throws(() => policy.beforeRequest(undefined), GoogleTooLargeError);
  });

  test("export fallback: EDGE only after HTTP 400; LOCAL after anything", () => {
    const policy = edge();
    assert.equal(
      policy.exportFallback(new GoogleHttpError("drive", 400, "{}")),
      true,
    );
    for (const err of [
      new GoogleHttpError("drive", 500, "{}"),
      new GoogleHttpError("drive", 401, "{}"),
      new GoogleHttpError("drive", 404, "{}"),
      new TypeError("fetch failed"),
    ]) {
      assert.equal(policy.exportFallback(err), false);
      assert.equal(LOCAL_POLICY.exportFallback(err), true);
    }
  });
});

describe("the edge's URLs", () => {
  const refused = [
    "https://attacker.invalid/x",
    "http://www.googleapis.com/drive/v3/files",
    "//attacker.invalid/x",
    "/files",
    "../gmail/v1/users/me/labels",
    "files/../../gmail",
    "files/%2e%2e/x",
    "files/%2E/x",
    "files\\x",
    "javascript:alert(1)",
    "",
  ];
  for (const path of refused)
    test(`refuses ${JSON.stringify(path)}`, () => {
      assert.throws(
        () => edge().resolveUrl("drive", path),
        (err: unknown) =>
          err instanceof GoogleReadRefusal &&
          err.edgeText === "That is not a Google id the gateway can read.",
      );
    });

  test("joins a core-built path to its API's base", () => {
    assert.equal(
      edge().resolveUrl(
        "meet",
        "conferenceRecords/r-1/transcripts?pageSize=100",
      ),
      "https://meet.googleapis.com/v2/conferenceRecords/r-1/transcripts?pageSize=100",
    );
    assert.equal(
      edge().resolveUrl("gmail", "threads/a%2F..%2Fb"),
      "https://gmail.googleapis.com/gmail/v1/users/me/threads/a%2F..%2Fb",
    );
  });

  test("LOCAL keeps today's handling", () => {
    assert.equal(
      LOCAL_POLICY.resolveUrl(
        "drive",
        "https://www.googleapis.com/drive/v3/files?q=1",
      ),
      "https://www.googleapis.com/drive/v3/files?q=1",
    );
    assert.equal(
      LOCAL_POLICY.resolveUrl("drive", "/files"),
      "https://www.googleapis.com/drive/v3/files",
    );
    assert.deepEqual(LOCAL_POLICY.requestInit, {});
    assert.equal(edge().requestInit.redirect, "manual");
  });
});

describe("JSON parsing", () => {
  test("EDGE: an empty, invalid or misshapen body is an answer error", () => {
    const policy = edge();
    for (const text of ["", "{", "null", "[]", '{"files":5}'])
      assert.throws(
        () => policy.parseJson(text, "driveFiles"),
        GoogleAnswerError,
        text,
      );
    assert.deepEqual(policy.parseJson("{}", "driveFiles"), {});
  });

  test("LOCAL: today's casts, an empty body is {}", () => {
    assert.deepEqual(LOCAL_POLICY.parseJson("", "driveFiles"), {});
    assert.deepEqual(LOCAL_POLICY.parseJson('{"files":5}', "driveFiles"), {
      files: 5,
    });
    assert.equal(LOCAL_POLICY.isTerminal(new Error("x")), false);
    assert.equal(LOCAL_POLICY.exportFallback(new Error("x")), true);
  });

  test("the attachment endpoint stays fail-closed, though no edge tool reads it", () => {
    assert.ok(hasEndpointShape("gmailAttachment", { data: "YWJj" }));
    for (const value of [{}, { data: 5 }, [], null, "YWJj"])
      assert.ok(!hasEndpointShape("gmailAttachment", value), String(value));
  });

  test("Drive's importFormats answer has a closed minimum shape (Task-1713)", () => {
    for (const value of [
      { importFormats: {} },
      {
        importFormats: {
          "text/csv": ["application/vnd.google-apps.spreadsheet"],
        },
      },
      { importFormats: { "text/plain": [] }, kind: "drive#about" },
    ])
      assert.ok(hasEndpointShape("driveAbout", value), JSON.stringify(value));
    for (const value of [
      {},
      { importFormats: [] },
      { importFormats: null },
      {
        importFormats: {
          "text/csv": "application/vnd.google-apps.spreadsheet",
        },
      },
      { importFormats: { "text/csv": [5] } },
      [],
      null,
    ])
      assert.ok(!hasEndpointShape("driveAbout", value), JSON.stringify(value));
  });

  test("Meet resource names", () => {
    for (const name of [
      "conferenceRecords/r-1",
      "spaces/abc_DEF~1.2",
      "conferenceRecords/r-1/participants/p-1/participantSessions/s-1",
      "conferenceRecords/r-1/transcripts/t-1/entries/e-1",
    ])
      assert.ok(isMeetResourceName(name), name);
    for (const name of [
      "conferenceRecords",
      "conferenceRecords/",
      "conferenceRecords/..",
      "conferenceRecords/./participants/p",
      "conferenceRecords/r/participants/..",
      "users/1",
      "spaces/a?b",
      "spaces/a#b",
      "spaces/a/b",
      "conferenceRecords/r-1/secrets/x",
      "https://attacker.invalid/x",
      5,
    ])
      assert.ok(!isMeetResourceName(name), String(name));
  });

  test("a 2xx JSON answer goes through the policy's parser", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("")),
    );
    await assert.rejects(
      googleGetJson(ctxOf(edge()), "gmailLabels", "labels"),
      GoogleAnswerError,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("")),
    );
    assert.deepEqual(
      await googleGetJson(ctxOf(LOCAL_POLICY), "gmailLabels", "labels"),
      {},
    );
  });
});

describe("AC8 LOCAL label caching is unchanged", () => {
  test("two local reads within 10 minutes read the labels once", async () => {
    clearGmailLabelCaches();
    const stub = stubGoogleFetch();
    const ctx = { ...ctxOf(LOCAL_POLICY), cacheKey: "local" };
    const params: GmailReadParams = { mode: "search", labelIds: ["Label_1"] };
    await runGmailRead(params, ctx);
    await runGmailRead(params, ctx);
    assert.equal(
      stub.seen.filter((r) => r.url.pathname.endsWith("/labels")).length,
      1,
    );
  });
});
