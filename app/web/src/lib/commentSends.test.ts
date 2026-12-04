// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingDocumentComment } from "./chatCommentPrompt.ts";
import { commentSendRequestId, sendCommentsToSession } from "./commentSends.ts";
import {
  addPendingComment,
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

describe("revisions: a send names exactly the stored version it took", () => {
  /** The server's idempotency: a known request id queues nothing. */
  function serverShapedQueue() {
    const queued = new Map<string, string>();
    let count = 0;
    const edits: (() => Promise<unknown>)[] = [];
    respond = async (init) => {
      // Another tab edits while the request is in flight.
      await edits.shift()?.();
      const { clientRequestId } = JSON.parse(String(init.body)) as {
        clientRequestId: string;
      };
      if (!queued.has(clientRequestId)) {
        count += 1;
        queued.set(clientRequestId, `q${count}`);
      }
      return new Response(
        JSON.stringify({ queuedId: queued.get(clientRequestId) }),
        { status: 200 },
      );
    };
    return { edits, prompts: () => count };
  }

  async function sendTray() {
    const comments = readPendingComments(TRAY);
    const clientRequestId = commentSendRequestId("s1", "", comments);
    const result = await sendCommentsToSession({
      trayKey: TRAY,
      sessionId: "s1",
      message: "",
      comments,
      clientRequestId,
    });
    return { result, clientRequestId };
  }

  it("queues old -> new -> old as three prompts and removes only the last", async () => {
    const server = serverShapedQueue();
    addPendingComment(TRAY, note("a", "old"));
    server.edits.push(() => updatePendingComment(TRAY, "a", "new", "old"));
    server.edits.push(() => updatePendingComment(TRAY, "a", "old", "new"));

    const first = await sendTray();
    // Edited to "new" meanwhile: kept.
    expect(bodies()).toEqual(["new"]);
    const second = await sendTray();
    // Edited back to "old" meanwhile: kept, as a NEW version of the text.
    expect(bodies()).toEqual(["old"]);
    const third = await sendTray();

    expect([first, second, third].map((send) => send.result.ok)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      new Set([first, second, third].map((send) => send.clientRequestId)).size,
    ).toBe(3);
    expect(server.prompts()).toBe(3);
    expect(bodies()).toEqual([]);
  });

  it("gives every view the same id for the same stored version, and a new one per edit", () => {
    addPendingComment(TRAY, note("a"));
    const id = () => commentSendRequestId("s1", "m", readPendingComments(TRAY));
    const first = id();
    // Another view, or after a reload: the revision is stored with the comment.
    const stored = JSON.parse(window.localStorage.getItem(`${TRAY}#a`)!) as {
      comment: PendingDocumentComment;
    };
    expect(stored.comment.revision).toEqual(expect.any(String));
    expect(id()).toBe(first);
    return updatePendingComment(TRAY, "a", "note a", "note a").then(() => {
      // Saved with the same text: still a new version.
      expect(id()).not.toBe(first);
    });
  });

  it("still sends and cleans up a comment stored before revisions", async () => {
    serverShapedQueue();
    window.localStorage.setItem(
      `${TRAY}#legacy`,
      JSON.stringify({ order: 1, comment: note("legacy") }),
    );
    expect(readPendingComments(TRAY)[0]?.revision).toBeUndefined();

    const { result } = await sendTray();

    expect(result).toEqual({ ok: true });
    expect(bodies()).toEqual([]);
  });
});
