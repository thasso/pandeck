/**
 * The local `google_drive_upload` against a Google peer that stalls
 * (Task-1713 F-M1-2), through Node's own `fetch` and a loopback HTTP peer.
 * The local apply is bounded by the edge's upload deadline for its bytes
 * (`uploadApplyDeadlineMs`), the proposal's reads by a write's 45 s base
 * deadline (`UPLOAD_WRITE_BASE_MS`). Only `setTimeout`/`clearTimeout` are faked, so the deadline is
 * advanced while the peer holds its answer.
 *
 * Every `https://www.googleapis.com` request goes to the peer, path and
 * query unchanged, with the caller's own init; any other request fails, so
 * no test reaches a real service.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import type { ApprovalCard } from "@assistant/shared";
import type { ToolCallContext } from "../../mcp/tool.ts";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({
    enabled: true,
    grantedScopes: ["https://www.googleapis.com/auth/drive"],
  }),
  ensureGoogleAccessToken: async () => "drive-token",
}));

const { googleDriveUploadTool } = await import("./googleDriveUploadTools.ts");
const { approvalsForSession, resolveApproval, setApprovalBroadcastForTests } =
  await import("../../pendingApprovals.ts");
const { listSessionAttachments } = await import("../../sessionAttachments.ts");
const { uploadApplyDeadlineMs, UPLOAD_WRITE_BASE_MS } =
  await import("../../uploadApplyDeadline.ts");

const GOOGLE = "https://www.googleapis.com";
const FOLDER = "application/vnd.google-apps.folder";
const BYTES = Buffer.from(Array.from({ length: 3072 }, (_, i) => i % 256));
const NOT_STARTED =
  "Google Drive did not start the upload; nothing was written.";
const UNCONFIRMED =
  "Google Drive did not confirm the upload; the file may already be there. Check Drive before asking again.";

/** Where the peer stops answering. */
type Stall =
  "none" | "root" | "initiation" | "put-before-headers" | "put-after-headers";

let stall: Stall = "none";
/** Each request the peer received, and when its connection ended. */
let seen: { method: string; path: string; closed: Promise<void> }[] = [];

function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://peer");
  const { method = "GET" } = req;
  const closed = new Promise<void>((resolve) => res.once("close", resolve));
  const json = (body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  req.resume();
  req.on("end", () => {
    seen.push({ method, path: url.pathname, closed });
    if (method === "GET" && url.pathname === "/drive/v3/files/root") {
      if (stall === "root") return;
      return json({ id: "rootId", name: "My Drive", mimeType: FOLDER });
    }
    if (method === "POST" && url.pathname === "/upload/drive/v3/files") {
      if (stall === "initiation") return;
      res.writeHead(200, {
        location: `${GOOGLE}/upload/drive/v3/files?uploadType=resumable&upload_id=fixture-upload`,
      });
      return res.end();
    }
    if (method === "PUT" && url.searchParams.get("upload_id")) {
      if (stall === "put-before-headers") return;
      res.writeHead(200, { "content-type": "application/json" });
      if (stall === "put-after-headers") {
        res.flushHeaders();
        return;
      }
      return res.end(
        JSON.stringify({
          id: "newFile",
          name: "report.pdf",
          mimeType: "application/pdf",
          parents: ["rootId"],
          webViewLink: "https://drive.google.com/file/d/newFile/view",
        }),
      );
    }
    json({ error: { code: 404 } }, 404);
  });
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

let hostDir: string;
let sessionId: string;
let sessions = 0;
beforeEach(() => {
  hostDir = mkdtempSync(join(tmpdir(), "drive-upload-loopback-"));
  sessionId = `drive-upload-loopback-${++sessions}`;
  stall = "none";
  seen = [];
  setApprovalBroadcastForTests(() => {});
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setApprovalBroadcastForTests(null);
  server.closeAllConnections();
  rmSync(hostDir, { recursive: true, force: true });
});

function propose() {
  const sourcePath = join(hostDir, "report.pdf");
  writeFileSync(sourcePath, BYTES);
  return googleDriveUploadTool.execute(
    { items: [{ operation: "create", sourcePath }] },
    {
      session: { sessionId },
      toolCallId: "drive-upload-call",
    } as ToolCallContext,
  );
}

/** Settles `run` with the faked deadline, checking it holds until `ms`. */
async function expireAfter<T>(
  run: Promise<T>,
  ms: number,
  stalled: () => boolean,
): Promise<T> {
  let settled = false;
  const outcome = run.finally(() => {
    settled = true;
  });
  outcome.catch(() => {});
  await vi.waitFor(() => assert.ok(stalled(), "the peer holds a request"), {
    interval: 1,
  });
  await vi.advanceTimersByTimeAsync(ms - 1_000);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  return outcome;
}

const stalledOn = (method: string) => () =>
  seen.some((entry) => entry.method === method);

describe("the local apply is bounded by the edge's upload deadline", () => {
  test.each<[Stall, string, string]>([
    ["initiation", "POST", NOT_STARTED],
    ["put-before-headers", "PUT", UNCONFIRMED],
    ["put-after-headers", "PUT", UNCONFIRMED],
  ])(
    "a peer stalling at %s fails the card with its outcome's text",
    async (where, method, text) => {
      await propose();
      const [card] = approvalsForSession(sessionId);
      assert.ok(card);
      stall = where;
      seen = [];
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { card: resolved } = await expireAfter(
        resolveApproval(card.id, "approved"),
        uploadApplyDeadlineMs(BYTES.length),
        stalledOn(method),
      );
      expect((resolved as ApprovalCard).status).toBe("failed");
      expect((resolved as ApprovalCard).error).toBe(text);
      // The abort ends the held request's connection.
      await seen.find((entry) => entry.method === method)!.closed;
    },
  );
});

test("the proposal's reads are bounded by a write's 45 s base deadline", async () => {
  stall = "root";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const err = await expireAfter(
    propose(),
    UPLOAD_WRITE_BASE_MS,
    stalledOn("GET"),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(
    "Google Drive did not answer in time; nothing was prepared. Ask for the upload again.",
  );
  expect(approvalsForSession(sessionId)).toEqual([]);
  expect(listSessionAttachments(sessionId)).toEqual([]);
  await seen[0]!.closed;
});
