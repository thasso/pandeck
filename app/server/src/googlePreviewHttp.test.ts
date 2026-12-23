/**
 * The Drive and Gmail preview routes (Task-1575 AC7): in client mode both
 * use the gateway and no local Google
 * credential; in server mode they answer as they did inside `index.ts`. The
 * local previews are the real ones, wrapped so a test can see or stub a call.
 */
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import {
  acceptRemoteTools,
  applyListing,
  installRemoteToolPort,
  markDisconnected,
  RemoteToolRefusal,
  type RemoteToolPort,
} from "./remoteTools.ts";
import { EDGE_TOOLS } from "./gatewayTools/tools.ts";
import { createToolHost } from "./gatewayTools/host.ts";
import {
  DISABLED,
  NO_TOOLS,
  UNREACHABLE,
} from "./tools/gateway/remoteReadRules.ts";
import { userTimeZone } from "./userProfile.ts";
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
const { handleGooglePreviewRequest, isGooglePreviewPath } =
  await import("./googlePreviewHttp.ts");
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

async function request(
  path: string,
  closeWhileWaiting = false,
): Promise<Captured> {
  const captured: Captured = { status: 0, headers: {}, body: undefined };
  const res = Object.assign(new EventEmitter(), {
    writeHead(status: number, headers: Record<string, string>) {
      captured.status = status;
      captured.headers = headers;
      return this;
    },
    end(chunk?: string) {
      captured.body = chunk === undefined ? undefined : JSON.parse(chunk);
      return this;
    },
  }) as unknown as ServerResponse;
  const pending = handleGooglePreviewRequest(
    res,
    new URL(`http://localhost${path}`),
    HEADERS,
  );
  if (closeWhileWaiting) res.emit("close");
  await pending;
  assert.equal(res.listenerCount("close"), 0);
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

const listing = createToolHost(EDGE_TOOLS, { log: () => {} }).list(() => true);
async function clientRequest(
  path: string,
  options: {
    enabled?: boolean;
    offered?: boolean;
    connected?: boolean;
    withPort?: boolean;
    call?: RemoteToolPort["call"];
    closeWhileWaiting?: boolean;
  } = {},
) {
  seedStaleGoogleCredential(options.enabled ?? true);
  const call = vi.fn<RemoteToolPort["call"]>(
    options.call ??
      (async () => ({
        ok: true as const,
        text: JSON.stringify({ text: "preview", timeZone: "UTC" }),
      })),
  );
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteToolPort({
    call,
    prepare: unused,
    apply: unused,
    callFile: unused,
    uploads: { open: unused, put: unused, release: () => {} },
  });
  applyListing(acceptRemoteTools(options.offered === false ? [] : listing));
  if (options.connected === false) markDisconnected();
  if (options.withPort === false) uninstall();
  try {
    const use = await observeGoogleUse(() =>
      inClientMode(() => request(path, options.closeWhileWaiting)),
    );
    assertNoLocalGoogleUse(use);
    assert.deepEqual(use.requests, []);
    assert.ok(use.outcome.ok);
    assert.equal(drivePreview.mock.calls.length, 0);
    assert.equal(gmailPreview.mock.calls.length, 0);
    return { response: use.outcome.value, call };
  } finally {
    uninstall();
  }
}

test("P1 Drive uses gateway with decoded id, finite maxChars and local zone", async () => {
  const payload = {
    file: { id: "a/b" },
    exportMimeType: "text/plain",
    truncated: false,
    textCharCount: 7,
    text: "preview",
  };
  const { response, call } = await clientRequest(
    "/api/google/drive/file/a%2Fb/preview?maxChars=16000",
    {
      call: async () => ({
        ok: true,
        text: JSON.stringify({ ...payload, timeZone: "UTC" }),
      }),
    },
  );
  assert.deepEqual(response, { status: 200, headers: HEADERS, body: payload });
  assert.deepEqual(call.mock.calls[0]?.slice(0, 2), [
    "google_drive_preview",
    { fileId: "a/b", maxChars: 16000, timeZone: userTimeZone() },
  ]);
  assert.equal(call.mock.calls.length, 1);
});
test.each(["", "?maxChars=wrong", "?maxChars=Infinity"])(
  "P2 Gmail defaults maxChars: %s",
  async (query) => {
    const { response, call } = await clientRequest(
      `/api/google/gmail/thread/t%201/preview${query}`,
    );
    assert.deepEqual(response, {
      status: 200,
      headers: HEADERS,
      body: { text: "preview" },
    });
    assert.deepEqual(call.mock.calls[0]?.slice(0, 2), [
      "google_gmail_thread_preview",
      { threadId: "t 1", maxChars: 30000, timeZone: userTimeZone() },
    ]);
  },
);
test.each([
  [{ enabled: false }, 409, DISABLED.google],
  [
    { offered: false },
    409,
    "This credential gateway does not offer Google previews.",
  ],
  [{ connected: false }, 503, UNREACHABLE],
  [{ withPort: false }, 503, UNREACHABLE],
] as const)(
  "P3/P4 guards prevent port and local calls: %o",
  async (options, status, error) => {
    for (const path of [
      "/api/google/drive/file/x/preview",
      "/api/google/gmail/thread/y/preview",
    ]) {
      const { response, call } = await clientRequest(path, options);
      assert.deepEqual(response, { status, headers: HEADERS, body: { error } });
      assert.equal(call.mock.calls.length, 0);
    }
  },
);
test("client malformed ids and Drive nonfinite limits never use local credentials", async () => {
  const malformed = await clientRequest(
    "/api/google/drive/file/%E0%A4%A/preview",
  );
  assert.equal(malformed.response.status, 500);
  assert.equal(malformed.call.mock.calls.length, 0);
  const { call } = await clientRequest(
    "/api/google/drive/file/x/preview?maxChars=Infinity",
  );
  assert.equal(call.mock.calls[0]?.[1].maxChars, 20000);
});
test("client disconnect aborts the port call and removes its response listener", async () => {
  let signal: AbortSignal | undefined;
  const { response } = await clientRequest(
    "/api/google/gmail/thread/t/preview",
    {
      closeWhileWaiting: true,
      call: async (_name, _args, current) => {
        signal = current;
        return new Promise((resolve) =>
          current.addEventListener(
            "abort",
            () => resolve({ ok: false, code: "cancelled", message: "" }),
            { once: true },
          ),
        );
      },
    },
  );
  assert.equal(signal?.aborted, true);
  assert.equal(response.status, 502);
});
test("P5 edge failures and unreadable answers use fixed HTTP errors", async () => {
  const unreadable = "The gateway answered something this server can't show.";
  const rows: Array<[RemoteToolPort["call"], number, string]> = [
    [
      async () => ({
        ok: false,
        code: "tool_error",
        message: "Connect Google on the gateway's page.",
      }),
      502,
      "Connect Google on the gateway's page.",
    ],
    ...["[]", "null", '"text"', "broken"].map(
      (text): [RemoteToolPort["call"], number, string] => [
        async () => ({ ok: true, text }),
        502,
        unreadable,
      ],
    ),
    [
      async () => {
        throw new RemoteToolRefusal("gateway_unavailable");
      },
      503,
      UNREACHABLE,
    ],
    [
      async () => {
        throw new RemoteToolRefusal("tools_unavailable");
      },
      503,
      NO_TOOLS,
    ],
    [
      async () => {
        throw new Error("private transport detail");
      },
      503,
      UNREACHABLE,
    ],
  ];
  for (const path of [
    "/api/google/drive/file/x/preview",
    "/api/google/gmail/thread/y/preview",
  ]) {
    for (const [call, status, error] of rows) {
      const { response } = await clientRequest(path, { call });
      assert.deepEqual(response, { status, headers: HEADERS, body: { error } });
    }
  }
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
