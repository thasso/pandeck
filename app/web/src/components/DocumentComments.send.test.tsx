// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionListItem } from "@assistant/shared";
import {
  commentDocumentKey,
  type CommentDocument,
  type PendingDocumentComment,
} from "../lib/chatCommentPrompt.ts";
import { sendCommentsToSession } from "../lib/commentSends.ts";
import {
  readPendingComments,
  trayStorageKey,
  writePendingComments,
} from "../lib/pendingCommentStore.ts";
import {
  DocumentCommentHostProvider,
  DocumentCommentLayer,
  type DocumentCommentHost,
} from "./DocumentComments.tsx";

/**
 * A send that answers after the reader moved to another document belongs to
 * the document it was sent from: it cleans up THAT tray, and it neither closes
 * the new document's picker nor reports on the new document's tray.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

if (!window.matchMedia)
  window.matchMedia = (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as typeof window.matchMedia;

const A: CommentDocument = { kind: "hostFile", path: "/tmp/example/a.md" };
const B: CommentDocument = { kind: "hostFile", path: "/tmp/example/b.md" };
const TRAY_A = trayStorageKey(commentDocumentKey(A));
const TRAY_B = trayStorageKey(commentDocumentKey(B));

function note(document: CommentDocument, id: string): PendingDocumentComment {
  return {
    id,
    anchor: { kind: "document", document },
    body: `note ${id}`,
    createdAt: "2026-08-20T14:00:00.000Z",
  };
}

const alpha = {
  id: "alpha",
  harness: "pi",
  agentType: "assistant",
  title: "alpha",
  createdAt: 1,
  updatedAt: 2,
  messageCount: 2,
} as SessionListItem;

let container: HTMLDivElement;
let root: Root;
let answerFetch: (response: Response) => void;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answerFetch = resolve;
        }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

// The real send (its storage cleanup is what is asserted), reporting a tray
// error so a report landing on the wrong document would show.
const host: DocumentCommentHost = {
  sessions: [alpha],
  currentSessionId: null,
  archived: { sessions: [], loaded: true, pending: false, error: null },
  onRequestArchived: () => {},
  send: () => Promise.resolve(null),
  submit: async (trayKey, sessionId, message, comments, clientRequestId) => {
    const result = await sendCommentsToSession({
      trayKey,
      sessionId,
      message,
      comments,
      clientRequestId,
    });
    return result.ok
      ? { ok: true, trayError: "Reported on the tray it was sent from." }
      : result;
  },
};

function show(document: CommentDocument) {
  act(() =>
    root.render(
      <DocumentCommentHostProvider host={host}>
        <DocumentCommentLayer document={document} />
      </DocumentCommentHostProvider>,
    ),
  );
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

function radio(name: string): HTMLElement {
  const found = [
    ...document.querySelectorAll<HTMLElement>('[role="radio"]'),
  ].find((row) => row.textContent?.includes(name));
  if (!found) throw new Error(`no row ${name}`);
  return found;
}

it("lets a late answer for document A clean up A without touching B's picker or tray", async () => {
  writePendingComments(TRAY_A, [note(A, "a1"), note(A, "a2")]);
  writePendingComments(TRAY_B, [note(B, "b1")]);

  show(A);
  act(() => button("Send to session").click());
  act(() => radio("alpha").click());
  act(() => button("Send").click());
  expect(button("Send").getAttribute("aria-busy")).toBe("true");

  // The reader moves to B and opens its picker before A is answered.
  show(B);
  act(() => button("Send to session").click());
  expect(document.body.textContent).toContain("Send 1 comment");

  await act(async () => {
    answerFetch(
      new Response(JSON.stringify({ queuedId: "q1" }), { status: 200 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // A's sent versions left A's tray.
  expect(readPendingComments(TRAY_A)).toEqual([]);
  // B is as the reader left it: picker open, tray intact, no foreign report.
  expect(document.body.textContent).toContain("Send 1 comment");
  expect(button("Continue to new session").disabled).toBe(false);
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(readPendingComments(TRAY_B).map((comment) => comment.id)).toEqual([
    "b1",
  ]);
  expect(document.body.textContent).not.toContain(
    "Reported on the tray it was sent from.",
  );
});
