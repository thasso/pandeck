/**
 * The Drive and Gmail preview routes (Task-1575 AC7): in client mode both
 * answer a fixed 409 before reading the id and use no local Google
 * credential; in server mode they answer as they did inside `index.ts`. The
 * local previews are the real ones, wrapped so a test can see or stub a call.
 */
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { afterEach, test, vi } from "vitest";

// A configured OAuth client, so a local preview would refresh the stale token
// and the oracle's positive control can see it (`test/googleUseOracle.ts`).
vi.mock("./config.ts", async (importActual) => ({
  ...(await importActual<typeof import("./config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: "test-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-client-value",
}));
vi.mock("./tools/google/googleDriveTools.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("./tools/google/googleDriveTools.ts")>();
  return {
    ...actual,
    getGoogleDriveFileTextPreview: vi.fn(actual.getGoogleDriveFileTextPreview),
  };
});
vi.mock("./tools/google/googleGmailTools.ts", async (importActual) => {
  const actual =
    await importActual<typeof import("./tools/google/googleGmailTools.ts")>();
  return {
    ...actual,
    getGmailThreadTextPreview: vi.fn(actual.getGmailThreadTextPreview),
  };
});

const { getGoogleDriveFileTextPreview } =
  await import("./tools/google/googleDriveTools.ts");
const { getGmailThreadTextPreview } =
  await import("./tools/google/googleGmailTools.ts");
const {
  GOOGLE_PREVIEW_UNAVAILABLE,
  handleGooglePreviewRequest,
  isGooglePreviewPath,
} = await import("./googlePreviewHttp.ts");
const { installRemoteIntegrationPort } =
  await import("./remoteIntegrations.ts");
const {
  assertNoLocalGoogleUse,
  clearGoogleCredential,
  observeGoogleUse,
  seedStaleGoogleCredential,
} = await import("./test/googleUseOracle.ts");

const drivePreview = vi.mocked(getGoogleDriveFileTextPreview);
const gmailPreview = vi.mocked(getGmailThreadTextPreview);

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "http://localhost",
};

interface Captured {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function request(path: string): Promise<Captured> {
  const captured: Captured = { status: 0, headers: {}, body: undefined };
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      captured.status = status;
      captured.headers = headers;
      return this;
    },
    end(chunk?: string) {
      captured.body = chunk === undefined ? undefined : JSON.parse(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  await handleGooglePreviewRequest(
    res,
    new URL(`http://localhost${path}`),
    HEADERS,
  );
  return captured;
}

/** Client mode for `run`: a remote integration port no test calls. */
async function inClientMode<T>(run: () => Promise<T>): Promise<T> {
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteIntegrationPort({
    set: unused,
    clear: unused,
    status: unused,
  });
  try {
    return await run();
  } finally {
    uninstall();
  }
}

afterEach(() => {
  clearGoogleCredential();
  drivePreview.mockClear();
  gmailPreview.mockClear();
});

test("only the two preview paths are routed here", () => {
  for (const path of [
    "/api/google/drive/file/x/preview",
    "/api/google/gmail/thread/y/preview",
  ])
    assert.equal(isGooglePreviewPath(path), true, path);
  for (const path of [
    "/api/google/drive/file/x",
    "/api/google/gmail/thread/y/previews",
    "/api/google/oauth/start",
    "/api/google/meet/x/preview",
  ])
    assert.equal(isGooglePreviewPath(path), false, path);
});

test("client mode: both previews answer 409 and use no local Google credential, even with an old local token", async () => {
  seedStaleGoogleCredential();
  for (const path of [
    "/api/google/drive/file/x/preview",
    "/api/google/gmail/thread/y/preview?maxChars=100",
    // Not even a malformed id is decoded.
    "/api/google/drive/file/%E0%A4%A/preview",
  ]) {
    const use = await observeGoogleUse(() => inClientMode(() => request(path)));
    assertNoLocalGoogleUse(use);
    assert.deepEqual(use.requests, [], path);
    assert.ok(use.outcome.ok);
    assert.deepEqual(
      use.outcome.value,
      {
        status: 409,
        headers: HEADERS,
        body: { error: GOOGLE_PREVIEW_UNAVAILABLE },
      },
      path,
    );
  }
  assert.equal(
    GOOGLE_PREVIEW_UNAVAILABLE,
    "Google previews are not available in client mode.",
  );
  assert.equal(drivePreview.mock.calls.length, 0);
  assert.equal(gmailPreview.mock.calls.length, 0);
});

test("server mode: a preview runs the local preview with the decoded id and maxChars", async () => {
  drivePreview.mockResolvedValueOnce({ text: "drive" } as never);
  assert.deepEqual(await request("/api/google/drive/file/a%2Fb/preview"), {
    status: 200,
    headers: HEADERS,
    body: { text: "drive" },
  });
  assert.deepEqual(drivePreview.mock.calls, [["a/b", 20_000]]);

  gmailPreview.mockResolvedValueOnce({ text: "gmail" } as never);
  assert.deepEqual(
    await request("/api/google/gmail/thread/t%201/preview?maxChars=500"),
    { status: 200, headers: HEADERS, body: { text: "gmail" } },
  );
  gmailPreview.mockResolvedValueOnce({ text: "default" } as never);
  await request("/api/google/gmail/thread/t2/preview");
  assert.deepEqual(gmailPreview.mock.calls, [
    ["t 1", 500],
    ["t2", 30_000],
  ]);
});

test("server mode: a failing preview answers 500 with its text", async () => {
  gmailPreview.mockRejectedValueOnce(new Error("Thread not found."));
  assert.deepEqual(await request("/api/google/gmail/thread/z/preview"), {
    status: 500,
    headers: HEADERS,
    body: { error: "Thread not found." },
  });
  // A malformed id fails as before, without a preview call.
  const malformed = await request("/api/google/drive/file/%E0%A4%A/preview");
  assert.equal(malformed.status, 500);
  assert.equal(drivePreview.mock.calls.length, 0);
});

test("server mode: the real local preview refreshes the stored token (the oracle's positive control)", async () => {
  seedStaleGoogleCredential();
  const use = await observeGoogleUse(() =>
    request("/api/google/drive/file/x/preview"),
  );
  assert.deepEqual(use.googleRequests, [
    "POST https://oauth2.googleapis.com/token",
  ]);
  assert.ok(use.outcome.ok);
  assert.equal(use.outcome.value.status, 500);
  assert.deepEqual(drivePreview.mock.calls, [["x", 20_000]]);
});
