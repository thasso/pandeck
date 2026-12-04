// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingDocumentComment } from "./chatCommentPrompt.ts";
import { sendCommentsToSession } from "./commentSends.ts";
import {
  readPendingComments,
  trayStorageKey,
  updatePendingComment,
  writePendingComments,
} from "./pendingCommentStore.ts";

/**
 * A tray sent to an existing session is touched only once the server has
 * confirmed the queued prompt, and then only the versions that were sent. A
 * failure of any kind removes nothing.
 */

const TRAY = trayStorageKey("file:/tmp/example/plan.md");

function note(id: string, body = `note ${id}`): PendingDocumentComment {
  return {
    id,
    anchor: {
      kind: "document",
      document: { kind: "hostFile", path: "/tmp/example/plan.md" },
    },
    body,
    createdAt: "2026-08-20T14:00:00.000Z",
  };
}

const bodies = () => readPendingComments(TRAY).map((comment) => comment.body);

let requests: {
  url: string;
  body: { text: string; clientRequestId: string };
}[] = [];
let respond: (init: RequestInit) => Promise<Response>;

beforeEach(() => {
  window.localStorage.clear();
  requests = [];
  respond = () =>
    Promise.resolve(
      new Response(JSON.stringify({ queuedId: "q1" }), { status: 200 }),
    );
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      requests.push({
        url,
        body: JSON.parse(String(init.body)) as {
          text: string;
          clientRequestId: string;
        },
      });
      return respond(init);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function send(comments: readonly PendingDocumentComment[], timeoutMs?: number) {
  return sendCommentsToSession({
    trayKey: TRAY,
    sessionId: "s1",
    message: "Please address these.",
    comments,
    clientRequestId: "req-0001-abcd",
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

describe("sending tray comments to a session", () => {
  it("posts the snapshot, then removes only the versions it sent", async () => {
    writePendingComments(TRAY, [note("a"), note("b"), note("c")]);
    const snapshot = readPendingComments(TRAY).slice(
      0,
      2,
    ) as PendingDocumentComment[];
    // An edit lands while the request is in flight.
    respond = async () => {
      await updatePendingComment(TRAY, "b", "edited b", "note b");
      return new Response(JSON.stringify({ queuedId: "q1" }), {
        status: 200,
      });
    };

    const result = await send(snapshot);

    expect(result).toEqual({ ok: true });
    expect(requests[0]?.url).toMatch(/\/api\/sessions\/s1\/queued-prompts$/);
    expect(requests[0]?.body.clientRequestId).toBe("req-0001-abcd");
    expect(requests[0]?.body.text).toContain("Please address these.");
    expect(requests[0]?.body.text).toContain("note b");
    // a went; the edited b and the unsent c stay.
    expect(bodies()).toEqual(["edited b", "note c"]);
  });

  it.each([
    [
      "a refusal",
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "That session is gone." }), {
            status: 404,
          }),
        ),
      "That session is gone.",
    ],
    [
      "a server error",
      () => Promise.resolve(new Response("oops", { status: 503 })),
      "The server could not take the comments (503).",
    ],
    [
      "no network",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Couldn't reach the server. The comments were not removed; try again.",
    ],
  ])("removes nothing on %s", async (_label, reply, error) => {
    writePendingComments(TRAY, [note("a"), note("b")]);
    respond = reply;

    const result = await send(
      readPendingComments(TRAY) as PendingDocumentComment[],
    );

    expect(result).toEqual({ ok: false, error });
    expect(bodies()).toEqual(["note a", "note b"]);
  });

  it("gives up after its timeout and removes nothing", async () => {
    writePendingComments(TRAY, [note("a")]);
    respond = (init) =>
      new Promise((_resolve, reject) => {
        // What fetch rejects with when its timeout signal fires.
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("timed out", "TimeoutError")),
        );
      });

    const result = await send(
      readPendingComments(TRAY) as PendingDocumentComment[],
      20,
    );

    expect(result).toEqual({
      ok: false,
      error:
        "The server did not answer in time. The comments were not removed; try again.",
    });
    expect(bodies()).toEqual(["note a"]);
  });

  it("reports a tray it could not clear after a confirmed send", async () => {
    writePendingComments(TRAY, [note("a")]);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });

    const result = await send(
      readPendingComments(TRAY) as PendingDocumentComment[],
    );

    expect(result.ok).toBe(true);
    expect(result.ok && result.trayError).toMatch(/were sent/);
    expect(requests).toHaveLength(1);
  });
});
