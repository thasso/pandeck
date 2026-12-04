// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingDocumentComment } from "./chatCommentPrompt.ts";
import { replayCommentSends, sendTrayToSession } from "./commentSends.ts";
import {
  readCommentSends,
  readPendingComments,
  trayStorageKey,
  writePendingComments,
} from "./pendingCommentStore.ts";

/**
 * A tray sent to an existing session leaves only into a durable send record,
 * and only the server's answer clears it: 2xx forgets it, 4xx restores the
 * tray, and no answer keeps it for a replay under the same request id.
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

const ids = () => readPendingComments(TRAY).map((comment) => comment.id);
const text = (comments: readonly { body: string }[]) =>
  comments.map((comment) => comment.body).join("\n");

function send() {
  return sendTrayToSession({
    trayKey: TRAY,
    sessionId: "s1",
    sessionTitle: "Plan review",
    text,
  });
}

type Reply = { status: number; body: unknown } | "offline";
let replies: Reply[] = [];
let requests: {
  url: string;
  body: { text: string; clientRequestId: string };
}[] = [];

beforeEach(() => {
  window.localStorage.clear();
  replies = [];
  requests = [];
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
      const reply = replies.shift() ?? "offline";
      if (reply === "offline")
        return Promise.reject(new TypeError("Failed to fetch"));
      return Promise.resolve(
        new Response(JSON.stringify(reply.body), { status: reply.status }),
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sending a tray to a session", () => {
  it("clears the tray and the record once the server confirms", async () => {
    writePendingComments(TRAY, [note("a"), note("b")]);
    replies = [{ status: 200, body: { queuedId: "q1" } }];

    const outcome = await send();

    expect(outcome).toEqual({
      kind: "sent",
      count: 2,
      sessionTitle: "Plan review",
    });
    expect(requests[0]?.url).toMatch(/\/api\/sessions\/s1\/queued-prompts$/);
    expect(requests[0]?.body.text).toBe("note a\nnote b");
    expect(ids()).toEqual([]);
    expect(readCommentSends()).toEqual([]);
  });

  it("claims exactly the versions it read: an edit that lands meanwhile stays", async () => {
    writePendingComments(TRAY, [note("a"), note("b")]);
    replies = [{ status: 200, body: { queuedId: "q1" } }];

    const outcome = await sendTrayToSession({
      trayKey: TRAY,
      sessionId: "s1",
      sessionTitle: "Plan review",
      text: (comments) => {
        // Another writer changes b between the snapshot and the removal.
        const key = `${TRAY}#b`;
        const stored = JSON.parse(window.localStorage.getItem(key)!) as {
          order: number;
          comment: PendingDocumentComment;
        };
        window.localStorage.setItem(
          key,
          JSON.stringify({ ...stored, comment: note("b", "edited b") }),
        );
        return text(comments);
      },
    });

    expect(outcome.kind).toBe("sent");
    expect(requests[0]?.body.text).toBe("note a\nnote b");
    expect(readPendingComments(TRAY).map((comment) => comment.body)).toEqual([
      "edited b",
    ]);
  });

  it("keeps an unanswered send and replays it with the same request id", async () => {
    writePendingComments(TRAY, [note("a")]);

    const first = await send();
    expect(first).toEqual({
      kind: "pending",
      count: 1,
      sessionTitle: "Plan review",
    });
    // Out of the tray, but not lost.
    expect(ids()).toEqual([]);
    expect(readCommentSends()).toHaveLength(1);

    // A 5xx is no answer either.
    replies = [{ status: 503, body: { error: "Server is restarting" } }];
    const quiet = vi.fn();
    await replayCommentSends(quiet);
    expect(quiet).not.toHaveBeenCalled();
    expect(readCommentSends()).toHaveLength(1);

    replies = [{ status: 200, body: { queuedId: "q1" } }];
    const report = vi.fn();
    await replayCommentSends(report);

    expect(report).toHaveBeenCalledWith({
      kind: "sent",
      count: 1,
      sessionTitle: "Plan review",
    });
    expect(requests).toHaveLength(3);
    const idsSent = new Set(requests.map((r) => r.body.clientRequestId));
    expect(idsSent.size).toBe(1);
    expect(new Set(requests.map((r) => r.body.text)).size).toBe(1);
    expect(readCommentSends()).toEqual([]);
    expect(ids()).toEqual([]);
  });

  it("puts the comments back on a refusal, in place and without duplicates", async () => {
    writePendingComments(TRAY, [note("a"), note("b")]);
    replies = [{ status: 404, body: { error: "That session is gone." } }];

    const outcome = await send();

    expect(outcome).toEqual({
      kind: "refused",
      count: 2,
      sessionTitle: "Plan review",
      error: "That session is gone.",
    });
    expect(ids()).toEqual(["a", "b"]);
    expect(readCommentSends()).toEqual([]);

    // A replayed refusal whose comment is already back is not doubled.
    writePendingComments(TRAY, [note("c")]);
    await send();
    writePendingComments(TRAY, [note("c")]);
    replies = [{ status: 400, body: { error: "text is required." } }];
    const report = vi.fn();
    await replayCommentSends(report);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "refused" }),
    );
    expect(ids()).toEqual(["c"]);
  });

  it("reports a refused storage write and leaves the tray alone", async () => {
    writePendingComments(TRAY, [note("a")]);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key.startsWith("assistant.commentSends#"))
        throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });

    const outcome = await send();

    expect(outcome.kind).toBe("failed");
    expect(requests).toHaveLength(0);
    expect(ids()).toEqual(["a"]);
  });

  it("reports nothing to send for an empty tray", async () => {
    expect(await send()).toEqual({ kind: "failed", error: "Nothing to send." });
    expect(requests).toHaveLength(0);
  });
});
