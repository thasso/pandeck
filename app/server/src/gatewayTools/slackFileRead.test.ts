/**
 * `slack_file_read` on the edge (Task-1614 V2): the local results with the
 * edge's identity, a binary as a file answer, the fixed failure texts, the
 * answer budget (D2) and the credential scan (D3). Sentinels sit in the
 * input, Slack's answers and headers; no answer or log line holds one, nor
 * the token T or its JSON-escaped form E(T). Every value is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createToolHost, type ToolCaller } from "./host.ts";
import { EDGE_TOOLS } from "./tools.ts";

const SENTINEL = "sentinel-do-not-echo";
const TOKEN = "xoxp-t1614-edge-0001";
const PASTED_VIEW = {
  kind: "slack-user-token",
  v: 1,
  teamId: "TEDGE01",
  workspaceHost: "acme.slack.com",
  userId: "UEDGE01",
  scope: "files:read",
  accessToken: TOKEN,
  addedAt: 1_700_000_000_000,
};
/** An OAuth token whose JSON form differs: it holds `"` and `\`. */
const OAUTH_TOKEN = `fake"oauth\\token-${SENTINEL}`;
const OAUTH_ESCAPED = JSON.stringify(OAUTH_TOKEN).slice(1, -1);
const OAUTH_VIEW = {
  kind: "slack-oauth",
  teamId: "TEDGE01",
  workspaceHost: "acme.slack.com",
  userId: "UEDGE01",
  scope: "files:read",
  accessToken: OAUTH_TOKEN,
  expiresAt: 4_102_444_800_000,
};
const WITHHELD =
  "The gateway withheld this Slack file: its content contains the gateway's own Slack credential.";

const IDENTITY = {
  provider: "slack",
  credential: "personal_user_oauth",
  teamId: "TEDGE01",
  workspaceHost: "acme.slack.com",
  source: "gateway-user-oauth",
};

const FILES_INFO = "https://slack.com/api/files.info";
type Route = (init: RequestInit) => Response | Promise<Response>;
let routes: Record<string, Route> = {};
let requests: { url: string; authorization: string | undefined }[] = [];
let lines: string[] = [];

beforeEach(() => {
  routes = {};
  requests = [];
  lines = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const headers = (init.headers ?? {}) as Record<string, string>;
      requests.push({ url, authorization: headers.authorization });
      const route = routes[url];
      if (!route) throw new Error(`unexpected ${url}`);
      return route(init);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const filesInfo = (file: Record<string, unknown>) => {
  routes[FILES_INFO] = () => new Response(JSON.stringify({ ok: true, file }));
};
const download = (url: string, route: Route) => {
  routes[url] = route;
};

/** A file-capable caller whose answers settle at once. */
function callerOf(
  view: object | string = PASTED_VIEW,
  exposed: (name: string) => boolean = () => true,
): ToolCaller & { reads: number } {
  const caller = {
    clientId: "client-1",
    reads: 0,
    exposed,
    credential: () => {
      caller.reads += 1;
      return Promise.resolve({
        ok: true as const,
        credential: typeof view === "string" ? view : JSON.stringify(view),
      });
    },
    onSettled: (fn: () => void) => fn(),
  };
  return caller;
}

async function call(args: object, caller: ToolCaller = callerOf()) {
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  return host.call("slack_file_read", args, caller);
}

/** Neither the sentinel nor any form of either token in `answer` or a log. */
function clean(answer: unknown) {
  const seen = [
    JSON.stringify(answer),
    answer && typeof answer === "object" && "text" in answer
      ? String(answer.text)
      : "",
    lines.join("\n"),
  ].join("\n");
  for (const form of [
    SENTINEL,
    TOKEN,
    OAUTH_TOKEN,
    OAUTH_ESCAPED,
    JSON.stringify(TOKEN),
  ])
    assert.ok(!seen.includes(form), form);
}

async function plain(args: object, expected: unknown, caller?: ToolCaller) {
  const answer = await call(args, caller);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(answer.ok);
  assert.equal(answer.file, undefined);
  assert.equal(answer.text, JSON.stringify(expected));
  assert.deepEqual(JSON.parse(answer.text), expected);
  clean(answer);
}

async function failsWith(args: object, message: string, caller?: ToolCaller) {
  const answer = await call(args, caller);
  assert.deepEqual(answer, { ok: false, code: "tool_error", message });
  clean(answer);
}

const textFile = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: "notes.txt",
  mimetype: "text/plain",
  url_private: `https://files.slack.com/files-pri/T1-${id}/notes.txt`,
  ...extra,
});

test("(a) a text file answers the local content result with the edge's identity", async () => {
  filesInfo({
    id: "F1",
    name: "notes.txt",
    title: "Notes",
    mimetype: "text/plain",
    filetype: "text",
    size: 11,
    permalink: "https://acme.slack.com/files/U1/F1/notes.txt",
    mode: "hosted",
    is_external: false,
    url_private_download: "https://files.slack.com/files-pri/T1-F1/notes.txt",
  });
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () =>
      new Response("hello world", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
  );
  await plain(
    {
      fileId: "F1",
      conversation: "C1",
      messageTs: "1717426730.000001",
      threadTs: "1717426700.000100",
    },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F1",
        name: "notes.txt",
        title: "Notes",
        mimetype: "text/plain",
        filetype: "text",
        size: 11,
        permalink: "https://acme.slack.com/files/U1/F1/notes.txt",
        mode: "hosted",
        isExternal: false,
        detectedMimeType: "text/plain",
      },
      origin: {
        conversation: "C1",
        messageTs: "1717426730.000001",
        threadTs: "1717426700.000100",
      },
      status: "content",
      content: "hello world",
      contentTruncated: false,
      downloadedBytes: 11,
    },
  );
  // (j) No users.info; the token went to files.info and the file host only.
  assert.deepEqual(requests, [
    { url: FILES_INFO, authorization: `Bearer ${TOKEN}` },
    {
      url: "https://files.slack.com/files-pri/T1-F1/notes.txt",
      authorization: `Bearer ${TOKEN}`,
    },
  ]);
  assert.deepEqual(lines.length, 1);
  assert.match(lines[0]!, /^tool slack_file_read client client-1 ok \d+ms$/);
});

test("(b) a PDF answers a file with the shared fields and downloaded_file", async () => {
  filesInfo({
    id: "F6",
    name: "doc.pdf",
    title: "Doc",
    mimetype: "application/pdf",
    filetype: "pdf",
    size: 5,
    url_private_download: "https://files.slack.com/files-pri/T1-F6/doc.pdf",
  });
  download(
    "https://files.slack.com/files-pri/T1-F6/doc.pdf",
    () =>
      new Response("%PDF-", { headers: { "content-type": "application/pdf" } }),
  );
  const answer = await call({ fileId: "F6", conversation: "C1" });
  assert.ok(answer.ok);
  assert.equal(
    answer.text,
    JSON.stringify({
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F6",
        name: "doc.pdf",
        title: "Doc",
        mimetype: "application/pdf",
        filetype: "pdf",
        size: 5,
        detectedMimeType: "application/pdf",
      },
      origin: { conversation: "C1" },
      status: "downloaded_file",
    }),
  );
  assert.deepEqual(answer.file, {
    name: "doc.pdf",
    mimeType: "application/pdf",
    size: 5,
    sha256: createHash("sha256").update("%PDF-").digest("hex"),
    bytes: new TextEncoder().encode("%PDF-"),
  });
  clean({ ...answer, file: undefined });
});

test("(c) metadata and status results equal the local ones with the edge's identity", async () => {
  filesInfo({ id: "F7", name: "gone.txt", mode: "tombstone" });
  await plain(
    { fileId: "F7" },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: { id: "F7", name: "gone.txt", mode: "tombstone" },
      origin: {},
      status: "deleted",
    },
  );
  filesInfo({
    id: "F8",
    title: "Design doc",
    mimetype: "application/vnd.google-apps.document",
    permalink: "https://acme.slack.com/files/U1/F8/design_doc",
    mode: "external",
    is_external: true,
    external_type: "gdrive",
    url_private: "https://docs.google.com/document/d/x",
  });
  await plain(
    { fileId: "F8" },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F8",
        title: "Design doc",
        mimetype: "application/vnd.google-apps.document",
        permalink: "https://acme.slack.com/files/U1/F8/design_doc",
        mode: "external",
        isExternal: true,
        externalType: "gdrive",
      },
      origin: {},
      status: "external_metadata_only",
    },
  );
  filesInfo({
    id: "F9",
    name: "nolink.txt",
    mimetype: "text/plain",
    permalink: "https://files.slack.com/files-pri/T1-F9/nolink.txt",
  });
  await plain(
    { fileId: "F9" },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: { id: "F9", name: "nolink.txt", mimetype: "text/plain" },
      origin: {},
      status: "download_unavailable",
    },
  );
  for (const [code, status] of [
    ["file_not_found", "inaccessible_or_deleted"],
    ["missing_scope", "files_read_scope_missing"],
    ["no_permission", "permission_restricted"],
  ] as const) {
    routes[FILES_INFO] = () =>
      new Response(JSON.stringify({ ok: false, error: code, x: SENTINEL }));
    await plain(
      { fileId: "F10", messageTs: "1717426730.000001" },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: { id: "F10" },
        origin: { messageTs: "1717426730.000001" },
        status,
      },
    );
  }
  assert.ok(requests.every((request) => request.url === FILES_INFO));
});

test("(c) a byte-limited text stream and an empty binary are download_limit_reached", async () => {
  filesInfo(textFile("F4"));
  download(
    "https://files.slack.com/files-pri/T1-F4/notes.txt",
    () =>
      new Response("abcdefghijkl", {
        headers: { "content-type": "text/plain" },
      }),
  );
  await plain(
    { fileId: "F4", maxDownloadBytes: 5 },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F4",
        name: "notes.txt",
        mimetype: "text/plain",
        detectedMimeType: "text/plain",
      },
      origin: {},
      status: "download_limit_reached",
      content: "abcde",
      contentTruncated: true,
      downloadedBytes: 5,
    },
  );
  filesInfo({
    id: "F5",
    name: "empty.pdf",
    mimetype: "application/pdf",
    url_private: "https://files.slack.com/files-pri/T1-F5/empty.pdf",
  });
  download(
    "https://files.slack.com/files-pri/T1-F5/empty.pdf",
    () => new Response("", { headers: { "content-type": "application/pdf" } }),
  );
  await plain(
    { fileId: "F5" },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F5",
        name: "empty.pdf",
        mimetype: "application/pdf",
        detectedMimeType: "application/pdf",
      },
      origin: {},
      status: "download_limit_reached",
      downloadedBytes: 0,
    },
  );
});

test("(d) a declared size over maxDownloadBytes downloads nothing", async () => {
  filesInfo(textFile("F3", { size: 1000 }));
  await plain(
    { fileId: "F3", maxDownloadBytes: 10 },
    {
      capability: "file_read",
      identity: IDENTITY,
      file: { id: "F3", name: "notes.txt", mimetype: "text/plain", size: 1000 },
      origin: {},
      status: "download_limit_reached",
      downloadedBytes: 0,
    },
  );
  assert.deepEqual(
    requests.map((request) => request.url),
    [FILES_INFO],
  );
});

test("(e, i) input refusals answer the local wording, before any Slack request", async () => {
  await failsWith(
    { fileId: SENTINEL },
    "fileId must be a Slack file id such as F123.",
  );
  await failsWith(
    { fileId: "F1", messageTs: "x" },
    "messageTs must be a Slack timestamp such as 1717426730.123456.",
  );
  await failsWith(
    { fileId: "F1", threadTs: SENTINEL },
    "threadTs must be a Slack timestamp such as 1717426730.123456.",
  );
  const schema = await call({ fileId: "F1", [SENTINEL]: 1 });
  assert.deepEqual(schema, {
    ok: false,
    code: "invalid_params",
    message: "Invalid arguments: an unknown property was given.",
  });
  clean(schema);
  assert.deepEqual(requests, []);
});

test("(e) files.info failures answer by kind, never by Slack's text", async () => {
  const refusal = (error: string) => () =>
    new Response(JSON.stringify({ ok: false, error, detail: SENTINEL }));
  for (const code of ["invalid_auth", "token_revoked", "account_inactive"]) {
    routes[FILES_INFO] = refusal(code);
    await failsWith(
      { fileId: "F1" },
      "Slack rejected the credential; reconnect Slack on the gateway's page.",
    );
  }
  routes[FILES_INFO] = refusal(`${SENTINEL}_code`);
  await failsWith({ fileId: "F1" }, "Slack refused files.info.");
  routes[FILES_INFO] = refusal("ratelimited");
  await failsWith(
    { fileId: "F1" },
    "Slack is rate-limiting files.info; try again in a minute.",
  );
  routes[FILES_INFO] = () =>
    new Response(SENTINEL, { status: 429, headers: { "retry-after": "30" } });
  await failsWith(
    { fileId: "F1" },
    "Slack is rate-limiting files.info; retry after 30 seconds.",
  );
  routes[FILES_INFO] = () =>
    new Response(`${SENTINEL} ${TOKEN}`, { status: 502 });
  await failsWith({ fileId: "F1" }, "Slack answered HTTP 502.");
  routes[FILES_INFO] = () => new Response(`<${SENTINEL}>`);
  await failsWith({ fileId: "F1" }, "Slack's answer could not be read.");
});

test("(e) download refusals: no request reaches an unsafe host", async () => {
  filesInfo(textFile("F1", { url_private: `not a url ${SENTINEL}` }));
  await failsWith(
    { fileId: "F1" },
    "Slack returned an invalid private file URL.",
  );
  for (const unsafe of [
    `https://evil.example/${SENTINEL}`,
    "https://files.slack.com:8443/F1",
    `https://user:${SENTINEL}@files.slack.com/F1`,
    "http://files.slack.com/F1",
  ]) {
    filesInfo(textFile("F1", { url_private: unsafe }));
    await failsWith(
      { fileId: "F1" },
      "Slack returned an unsafe private file URL.",
    );
  }
  filesInfo(textFile("F1"));
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () =>
      new Response(null, {
        status: 302,
        headers: { location: `https://evil.example/${SENTINEL}` },
      }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack file download redirected to an unsafe URL.",
  );
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () => new Response(null, { status: 302 }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack file download exceeded the redirect limit.",
  );
  assert.deepEqual(
    [
      ...new Set(
        requests
          .filter((request) => request.url !== FILES_INFO)
          .map((request) => new URL(request.url).host),
      ),
    ],
    ["files.slack.com"],
  );
});

test("(e) download statuses, rate limits and the timeout have fixed texts", async () => {
  filesInfo(textFile("F1"));
  const url = "https://files.slack.com/files-pri/T1-F1/notes.txt";
  download(url, () => new Response(SENTINEL, { status: 403 }));
  await failsWith(
    { fileId: "F1" },
    "Slack file download is inaccessible (HTTP 403).",
  );
  download(url, () => new Response(`${SENTINEL} ${TOKEN}`, { status: 500 }));
  await failsWith(
    { fileId: "F1" },
    "Slack file download failed with HTTP 500.",
  );
  download(
    url,
    () =>
      new Response(SENTINEL, { status: 429, headers: { "retry-after": "30" } }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack file download rate limited; retry after 30 seconds.",
  );
  for (const header of [SENTINEL, "0", "99999", undefined]) {
    download(
      url,
      () =>
        new Response(SENTINEL, {
          status: 429,
          ...(header !== undefined
            ? { headers: { "retry-after": header } }
            : {}),
        }),
    );
    await failsWith(
      { fileId: "F1" },
      "Slack file download rate limited; try again in a minute.",
    );
  }
  // The download's own 15 s deadline, told apart from the caller's abort.
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => deadline.signal);
  download(
    url,
    (init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () =>
          reject(init.signal!.reason as Error),
        );
        setTimeout(() =>
          deadline.abort(new DOMException(SENTINEL, "TimeoutError")),
        );
      }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack file download timed out after 15 seconds.",
  );
  assert.deepEqual(timeout.mock.calls, [[15_000]]);
});

test("(e) the vault's outcomes answer the credential texts, before any Slack request", async () => {
  const outcome = (value: object): ToolCaller => ({
    clientId: "client-1",
    exposed: () => true,
    credential: () => Promise.resolve(value as never),
    onSettled: (fn) => fn(),
  });
  await failsWith(
    { fileId: "F1" },
    "The vault is locked.",
    outcome({ ok: false, locked: true }),
  );
  await failsWith(
    { fileId: "F1" },
    "The vault did not answer; try again.",
    outcome({ ok: false, unavailable: true }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack is not connected for this user; connect it on the gateway's page.",
    outcome({ ok: false, absent: true }),
  );
  await failsWith(
    { fileId: "F1" },
    "Slack rejected the credential; reconnect Slack on the gateway's page.",
    outcome({ ok: false, rejected: true }),
  );
  await failsWith(
    { fileId: "F1" },
    "The stored Slack credential is invalid; reconnect Slack on the gateway's page.",
    callerOf({ ...PASTED_VIEW, accessToken: SENTINEL }),
  );
  assert.deepEqual(requests, []);
});

test("(e) turned off for Pandeck between the listing and the call: no credential read", async () => {
  let on = true;
  const caller = callerOf(PASTED_VIEW, () => on);
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  assert.ok(
    host.list(caller.exposed).some((tool) => tool.name === "slack_file_read"),
  );
  on = false;
  const answer = await host.call("slack_file_read", { fileId: "F1" }, caller);
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: "This tool is turned off for Pandeck on the gateway page.",
  });
  assert.equal(caller.reads, 0);
  assert.deepEqual(requests, []);
});

test("(e) one file transfer at a time: a second call is busy and reads nothing", async () => {
  filesInfo(textFile("F1"));
  let release = () => {};
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () =>
      new Promise((resolve) => {
        release = () => resolve(new Response("ok"));
      }),
  );
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  const first = host.call("slack_file_read", { fileId: "F1" }, callerOf());
  while (requests.length < 2) await new Promise((r) => setImmediate(r));
  const second = callerOf();
  assert.deepEqual(
    await host.call("slack_file_read", { fileId: "F1" }, second),
    {
      ok: false,
      code: "tool_error",
      message:
        "The gateway is already transferring a file; try again when it finishes. Nothing was downloaded.",
    },
  );
  assert.equal(second.reads, 0);
  release();
  assert.equal((await first).ok, true);
});

test("(f 1-5) a pasted token echoed in a body, chunks, metadata or a name withholds the answer", async () => {
  // 1. In a text body.
  filesInfo(textFile("F1"));
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () => new Response(`before ${TOKEN} after`),
  );
  await failsWith({ fileId: "F1" }, WITHHELD);
  // 2. In a binary body.
  const binary = (name = "doc.pdf") =>
    filesInfo({
      id: "F2",
      name,
      mimetype: "application/pdf",
      url_private: "https://files.slack.com/files-pri/T1-F2/doc.pdf",
    });
  binary();
  download(
    "https://files.slack.com/files-pri/T1-F2/doc.pdf",
    () => new Response(`%PDF-${TOKEN}`),
  );
  await failsWith({ fileId: "F2" }, WITHHELD);
  // 3. Split across two upstream chunks of a binary.
  const half = Math.floor(TOKEN.length / 2);
  download(
    "https://files.slack.com/files-pri/T1-F2/doc.pdf",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const encode = (text: string) => new TextEncoder().encode(text);
            controller.enqueue(encode(`%PDF-${TOKEN.slice(0, half)}`));
            controller.enqueue(encode(`${TOKEN.slice(half)}-end`));
            controller.close();
          },
        }),
      ),
  );
  await failsWith({ fileId: "F2" }, WITHHELD);
  // 4. In files.info's title on an external, metadata-only file.
  filesInfo({ id: "F3", title: `doc ${TOKEN}`, is_external: true });
  await failsWith({ fileId: "F3" }, WITHHELD);
  // 5. In a binary's name: the file's name and its JSON.
  binary(`${TOKEN}.pdf`);
  download(
    "https://files.slack.com/files-pri/T1-F2/doc.pdf",
    () => new Response("%PDF-"),
  );
  await failsWith({ fileId: "F2" }, WITHHELD);
});

test("(f 6) an OAuth token with escapable characters: raw, already escaped, in a body and in bytes", async () => {
  const oauth = callerOf(OAUTH_VIEW);
  assert.notEqual(OAUTH_ESCAPED, OAUTH_TOKEN);
  // 6a. JSON transport escapes T once: the parsed title is raw T.
  filesInfo({ id: "F3", title: OAUTH_TOKEN, is_external: true });
  await failsWith({ fileId: "F3" }, WITHHELD, oauth);
  // 6b. Slack escaped it again: the parsed title is E(T), which only the
  // value walk finds (its serialization holds E(E(T))).
  filesInfo({ id: "F3", title: OAUTH_ESCAPED, is_external: true });
  assert.ok(
    !JSON.stringify({ title: OAUTH_ESCAPED }).includes(OAUTH_ESCAPED),
    "the fixture's output holds only E(E(T))",
  );
  await failsWith({ fileId: "F3" }, WITHHELD, oauth);
  // 6c. A text body holding E(T) literally.
  filesInfo(textFile("F1"));
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () => new Response(`{"token":"${OAUTH_ESCAPED}"}`),
  );
  await failsWith({ fileId: "F1" }, WITHHELD, oauth);
  // 6d. A binary body holding the bytes of E(T).
  filesInfo({
    id: "F2",
    name: "doc.pdf",
    mimetype: "application/pdf",
    url_private: "https://files.slack.com/files-pri/T1-F2/doc.pdf",
  });
  download(
    "https://files.slack.com/files-pri/T1-F2/doc.pdf",
    () => new Response(`%PDF-${OAUTH_ESCAPED}`),
  );
  await failsWith({ fileId: "F2" }, WITHHELD, oauth);
});

test("(f 7) a token that spans the answer's JSON structure is caught in the serialized output", async () => {
  // No decoded key or value holds T; only the compact text does.
  const spanning = 'title":"Fstructural';
  filesInfo({ id: "F3", title: "Fstructural-doc", is_external: true });
  const answer = await call(
    { fileId: "F3" },
    callerOf({ ...OAUTH_VIEW, accessToken: spanning }),
  );
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: WITHHELD,
  });
  assert.ok(!JSON.stringify(answer).includes("Fstructural"));
  assert.ok(!lines.join("\n").includes("Fstructural"));
});

test("(g) a long text is cut to the 60,000-character answer, the longest that fits", async () => {
  filesInfo(textFile("F1"));
  const body = '"'.repeat(100_000);
  download(
    "https://files.slack.com/files-pri/T1-F1/notes.txt",
    () => new Response(body, { headers: { "content-type": "text/plain" } }),
  );
  const answer = await call({ fileId: "F1", maxCharacters: 100_000 });
  assert.ok(answer.ok, JSON.stringify(answer).slice(0, 200));
  assert.ok(answer.text.length <= 60_000);
  const payload = JSON.parse(answer.text) as Record<string, unknown>;
  const content = payload.content as string;
  assert.equal(payload.status, "content");
  assert.equal(payload.contentTruncated, true);
  assert.equal(payload.downloadedBytes, 100_000);
  assert.ok(content.endsWith("…"));
  const kept = content.slice(0, -1);
  assert.equal(kept, body.slice(0, kept.length));
  assert.ok(kept.length > 29_000);
  // One more kept character would not fit.
  assert.ok(
    JSON.stringify({
      ...payload,
      content: `${body.slice(0, kept.length + 1)}…`,
    }).length > 60_000,
  );
});

test("(g) the cut never ends inside a surrogate pair, at either parity", async () => {
  for (const lead of ["", "a"]) {
    filesInfo(textFile("F1"));
    const body = `${lead}${"😀".repeat(40_000)}`;
    download(
      "https://files.slack.com/files-pri/T1-F1/notes.txt",
      () => new Response(body, { headers: { "content-type": "text/plain" } }),
    );
    const answer = await call({ fileId: "F1", maxCharacters: 100_000 });
    assert.ok(answer.ok, lead);
    assert.ok(answer.text.length <= 60_000, lead);
    assert.ok(!/\\ud[89a-f]/i.test(answer.text), "no lone surrogate escape");
    const payload = JSON.parse(answer.text) as Record<string, unknown>;
    const kept = (payload.content as string).slice(0, -1);
    assert.equal(kept, body.slice(0, kept.length), lead);
    assert.ok(
      !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(
        kept,
      ),
      lead,
    );
    assert.equal(payload.contentTruncated, true);
    // The next whole code point would not fit.
    assert.ok(
      JSON.stringify({
        ...payload,
        content: `${body.slice(0, kept.length + 2)}…`,
      }).length > 60_000,
      lead,
    );
  }
});

test("(h) metadata over the budget is refused for size at the host", async () => {
  filesInfo({ id: "F8", title: "t".repeat(70_000), is_external: true });
  const answer = await call({ fileId: "F8" });
  assert.deepEqual(answer, {
    ok: false,
    code: "result_too_large",
    message: "The tool's result is too large.",
  });
});
