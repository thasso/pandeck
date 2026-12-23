/**
 * The Drive upload core's PUT against a real local HTTP peer, through
 * Node's own `fetch` (Task-1713 F-M1-1). Drive answers a finished upload
 * with headers first and the file JSON after; the response stream is wired
 * to the request's signal, so the body must not be retired (which aborts
 * that signal) before the answer is read. In-memory `Response` fakes are not
 * wired to the signal and cannot see this.
 *
 * Every `https://www.googleapis.com` request is sent by the real `fetch` to
 * the loopback peer, path and query unchanged, with the caller's own init
 * (signal, streamed body, `redirect`). Any other request fails: no test
 * reaches a real service.
 */
import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { edgeReadPolicy, type GoogleReadContext } from "./googleApi.ts";
import {
  applyDriveUpload,
  planDriveUpload,
  type DriveApplyDeps,
  type DriveUploadDestination,
  type DriveUploadSource,
} from "./googleDriveWrite.ts";

const GOOGLE = "https://www.googleapis.com";
const TOKEN = "TOKEN-SENTINEL-loopback";
const SESSION_ID = "SESSION-SENTINEL-loopback";
const FOLDER = "application/vnd.google-apps.folder";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** How long the peer holds the answer's JSON after flushing its headers. */
const ANSWER_DELAY_MS = 150;

const BYTES = new Uint8Array(Array.from({ length: 3000 }, (_, i) => i % 256));
const SHA = createHash("sha256").update(BYTES).digest("hex");

const SOURCE: DriveUploadSource = {
  name: "Plan.docx",
  mimeType: DOCX,
  size: BYTES.byteLength,
  sha256: SHA,
  source: "/home/alex/Plan.docx",
  stagedAttachmentId: "gup-0001",
};

const ROOT = { id: "root-ABC", name: "My Drive", mimeType: FOLDER };
const TARGET = {
  id: "fileQRS",
  name: "Target.docx",
  mimeType: DOCX,
  trashed: false,
  headRevisionId: "0BrevAAA",
  capabilities: { canEdit: true },
  webViewLink: "https://drive.google.com/file/d/fileQRS/view",
};
const NEW_FILE = {
  kind: "drive#file",
  id: "newFile1",
  name: "Plan.docx",
  mimeType: DOCX,
  parents: [ROOT.id],
  webViewLink: "https://drive.google.com/file/d/newFile1/view",
};

interface PutSeen {
  digest: string;
  closed: Promise<void>;
}

/** What the peer saw; reset per test. */
let puts: PutSeen[] = [];
/** The PUT's answer status and how long its JSON is held after the headers. */
let putAnswer: { status: number; delayMs: number } = {
  status: 200,
  delayMs: ANSWER_DELAY_MS,
};

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sessionUri(path: string): string {
  return `${GOOGLE}${path}?uploadType=resumable&upload_id=${SESSION_ID}`;
}

function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://peer");
  const { method } = req;
  if (method === "GET" && url.pathname === "/drive/v3/files/root")
    return sendJson(res, ROOT);
  if (method === "GET" && url.pathname === `/drive/v3/files/${TARGET.id}`)
    return sendJson(res, TARGET);
  if (method === "POST" && url.pathname === "/upload/drive/v3/files") {
    req.resume();
    res.writeHead(200, { location: sessionUri("/upload/drive/v3/files") });
    return res.end();
  }
  if (
    method === "PATCH" &&
    url.pathname === `/upload/drive/v3/files/${TARGET.id}`
  ) {
    req.resume();
    res.writeHead(200, {
      location: sessionUri(`/upload/drive/v3/files/${TARGET.id}`),
    });
    return res.end();
  }
  if (method === "PUT" && url.searchParams.get("upload_id") === SESSION_ID) {
    const hash = createHash("sha256");
    const closed = new Promise<void>((resolve) => res.once("close", resolve));
    req.on("data", (chunk: Buffer) => hash.update(chunk));
    req.on("end", () => {
      puts.push({ digest: hash.digest("hex"), closed });
      const answer = url.pathname.endsWith(`/${TARGET.id}`)
        ? { ...TARGET, kind: "drive#file", parents: [ROOT.id] }
        : NEW_FILE;
      // Headers now, the file JSON only after the delay.
      res.writeHead(putAnswer.status, { "content-type": "application/json" });
      res.flushHeaders();
      setTimeout(() => {
        if (!res.destroyed) res.end(JSON.stringify(answer));
      }, putAnswer.delayMs);
    });
    return;
  }
  sendJson(res, { error: { code: 404 } }, 404);
}

let server: Server;
let peerBase = "";
const nativeFetch = globalThis.fetch;

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  peerBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  puts = [];
  putAnswer = { status: 200, delayMs: ANSWER_DELAY_MS };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.origin !== GOOGLE) throw new Error("fixture: no network");
      return nativeFetch(`${peerBase}${url.pathname}${url.search}`, init);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function context(signal = new AbortController().signal): GoogleReadContext {
  return {
    accessToken: TOKEN,
    timeZone: "UTC",
    cacheKey: "loopback",
    signal,
    policy: edgeReadPolicy({ signal, describeFailure: () => "fixed" }),
  };
}

const deps: DriveApplyDeps = {
  stagedBytes: async () => BYTES,
  fence: () => {},
  beforeWrite: () => {},
};

test.each<[string, DriveUploadDestination, number, object]>([
  [
    "a create answered 200",
    { operation: "create" },
    200,
    {
      fileId: NEW_FILE.id,
      name: NEW_FILE.name,
      webViewLink: NEW_FILE.webViewLink,
    },
  ],
  [
    "a create answered 201",
    { operation: "create" },
    201,
    { fileId: NEW_FILE.id, name: NEW_FILE.name },
  ],
  [
    "a replace answered 200",
    { operation: "replace", fileId: TARGET.id },
    200,
    { fileId: TARGET.id, name: TARGET.name, webViewLink: TARGET.webViewLink },
  ],
])(
  "%s whose JSON follows its headers is confirmed with Drive's record",
  async (_name, destination, status, expected) => {
    putAnswer = { status, delayMs: ANSWER_DELAY_MS };
    const item = await planDriveUpload(context(), destination, SOURCE);
    const record = await applyDriveUpload(context(), item, deps);
    expect(record).toMatchObject({
      effects: "possible",
      mimeType: DOCX,
      ...expected,
    });
    expect(puts.map((put) => put.digest)).toEqual([SHA]);
  },
);

test("a deadline while the answer is held stops the call with its reason and ends the peer's connection", async () => {
  putAnswer = { status: 200, delayMs: 60_000 };
  const item = await planDriveUpload(
    context(),
    { operation: "create" },
    SOURCE,
  );
  const controller = new AbortController();
  const reason = new Error("deadline");
  const outcome = applyDriveUpload(context(controller.signal), item, deps).then(
    () => "resolved",
    (err: unknown) => err,
  );
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  controller.abort(reason);
  expect(await outcome).toBe(reason);
  await puts[0]!.closed;
  expect(puts[0]!.digest).toBe(SHA);
});

test("an error answer whose body is held is unconfirmed at once and ends the peer's connection", async () => {
  putAnswer = { status: 500, delayMs: 60_000 };
  const item = await planDriveUpload(
    context(),
    { operation: "create" },
    SOURCE,
  );
  const err = await applyDriveUpload(context(), item, deps).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(err).toMatchObject({ code: "unconfirmed" });
  await puts[0]!.closed;
});
