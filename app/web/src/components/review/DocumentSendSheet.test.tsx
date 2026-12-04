// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  SessionListItem,
  WorktreeFileLogResponse,
} from "@assistant/shared";
import type { PendingDocumentComment } from "../../lib/chatCommentPrompt.ts";
import { fetchWorktreeFileLog } from "../../lib/worktrees.ts";
import { DocumentSendSheet } from "./DocumentSendSheet.tsx";
import type { SessionSendResult } from "./SessionTargetSheet.tsx";

vi.mock("../../lib/worktrees.ts", () => ({
  fetchWorktreeFileLog: vi.fn(),
}));

/**
 * Sending a document's comments waits for the server in the open sheet: busy
 * while it runs, closed on success, and on failure still open with the error
 * and everything the reader set. A retry of the same send reuses its request
 * id, so the server queues a send whose answer was lost only once.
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

const NOW = 1_800_000_000_000;
const DOCUMENT = { kind: "hostFile", path: "/tmp/example/plan.md" } as const;

function session(id: string): SessionListItem {
  return {
    id,
    harness: "pi",
    agentType: "assistant",
    title: id,
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000,
    messageCount: 2,
  } as SessionListItem;
}

function note(id: string, body = `note ${id}`): PendingDocumentComment {
  return {
    id,
    anchor: { kind: "document", document: DOCUMENT },
    body,
    createdAt: "2026-08-20T14:00:00.000Z",
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

type Props = ComponentProps<typeof DocumentSendSheet>;

/** Each call answers with the next pending promise the test resolves. */
function controlledSubmit() {
  const answers: ((result: SessionSendResult) => void)[] = [];
  const onSubmit = vi.fn<Props["onSubmit"]>(
    () =>
      new Promise<SessionSendResult>((resolve) => {
        answers.push(resolve);
      }),
  );
  const answer = async (result: SessionSendResult) => {
    await act(async () => {
      answers.shift()!(result);
      await Promise.resolve();
    });
  };
  return { onSubmit, answer };
}

function render(overrides: Partial<Props> = {}): Props {
  const props: Props = {
    count: 2,
    document: DOCUMENT,
    comments: [note("a"), note("b")],
    sessions: [session("alpha")],
    currentId: "alpha",
    archived: { sessions: [], loaded: true, pending: false, error: null },
    onRequestArchived: () => {},
    onClose: () => {},
    onSend: () => {},
    onSubmit: () => Promise.resolve({ ok: true }),
    ...overrides,
  };
  act(() => root.render(<DocumentSendSheet {...props} />));
  return props;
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

function textarea(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Message to send with the comments"]',
  )!;
}

function type(text: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(textarea(), text);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("stays open and busy while the send runs, and closes once it is confirmed", async () => {
  const onClose = vi.fn();
  const { onSubmit, answer } = controlledSubmit();
  render({ onClose, onSubmit });
  act(() => radio("alpha").click());
  type("Please address these.");

  act(() => button("Send").click());

  expect(onSubmit).toHaveBeenCalledWith(
    "alpha",
    "Please address these.",
    [note("a"), note("b")],
    expect.any(String),
  );
  expect(button("Send").getAttribute("aria-busy")).toBe("true");
  expect(textarea().disabled).toBe(true);
  expect(button("Cancel").disabled).toBe(true);
  expect(radio("alpha").getAttribute("aria-disabled")).toBe("true");
  expect(onClose).not.toHaveBeenCalled();

  await answer({ ok: true });
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the sheet, the message and the pick on failure, with the error in place", async () => {
  const onClose = vi.fn();
  const { onSubmit, answer } = controlledSubmit();
  render({ onClose, onSubmit });
  act(() => radio("alpha").click());
  type("Please address these.");
  act(() => button("Send").click());

  await answer({
    ok: false,
    error: "That session cannot take queued messages.",
  });

  expect(onClose).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(
    "That session cannot take queued messages.",
  );
  expect(textarea().value).toBe("Please address these.");
  expect(textarea().disabled).toBe(false);
  expect(radio("alpha").getAttribute("aria-checked")).toBe("true");
  expect(button("Send").disabled).toBe(false);
});

it("derives the same request id for the same bundle, in any sheet, and a new one for any change", async () => {
  const { onSubmit, answer } = controlledSubmit();
  const sessions = [session("alpha"), session("beta")];
  /** A fresh sheet — a reopen, a reload or another tab: nothing carried over. */
  const sendFromNewSheet = async (
    pick: string,
    message: string,
    comments: readonly PendingDocumentComment[] = [note("a"), note("b")],
  ) => {
    act(() => root.unmount());
    root = createRoot(container);
    render({ onSubmit, sessions, comments });
    act(() => radio(pick).click());
    type(message);
    act(() => button("Send").click());
    await answer({ ok: false, error: "Couldn't reach the server." });
  };
  const lastId = () => onSubmit.mock.calls.at(-1)?.[3];

  await sendFromNewSheet("alpha", "Please address these.");
  const id = lastId();
  expect(id).toMatch(/^cs2:[0-9a-f]{64}$/);
  // Retry in place.
  act(() => button("Send").click());
  await answer({ ok: false, error: "Couldn't reach the server." });
  expect(lastId()).toBe(id);
  // Reopened.
  await sendFromNewSheet("alpha", "Please address these.");
  expect(lastId()).toBe(id);
  // Another tab, which lists the same tray in another order.
  await sendFromNewSheet("alpha", "Please address these.", [
    note("b"),
    note("a"),
  ]);
  expect(lastId()).toBe(id);

  // A different message, recipient or comment body is a different request.
  await sendFromNewSheet("alpha", "Please address these, too.");
  const changedMessage = lastId();
  await sendFromNewSheet("beta", "Please address these.");
  const changedRecipient = lastId();
  await sendFromNewSheet("alpha", "Please address these.", [
    note("a"),
    note("b", "edited b"),
  ]);
  const changedBody = lastId();
  expect(
    new Set([id, changedMessage, changedRecipient, changedBody]).size,
  ).toBe(4);
});

it("suggests the sessions a Knowledge Base entry's log names, newest edit first", async () => {
  const entry = (sessionId: string | undefined, authoredAt: number) => ({
    oid: `oid-${authoredAt}`,
    shortOid: "abc1234",
    subject: "kb: edit",
    // The author is the title at commit time; it must play no part.
    author: "beta",
    authoredAt,
    path: "notes/plan.md",
    parentOid: "parent",
    ...(sessionId ? { sessionId } : {}),
  });
  const log: WorktreeFileLogResponse = {
    worktreeId: "knowledge",
    path: "notes/plan.md",
    entries: [
      entry(undefined, NOW - 1_000),
      entry("gamma", NOW - 60_000),
      entry("alpha", NOW - 3_600_000),
      entry("gamma", NOW - 7_200_000),
    ],
    truncated: false,
  };
  vi.mocked(fetchWorktreeFileLog).mockResolvedValueOnce(log);
  await act(async () => {
    render({
      document: { kind: "knowledgeFile", path: "notes/plan.md" },
      sessions: [session("alpha"), session("beta"), session("gamma")],
      currentId: null,
    });
    await Promise.resolve();
  });
  const suggested = [
    ...document.querySelectorAll<HTMLElement>('[role="radio"]'),
  ].filter((row) => row.textContent?.includes("Edited this entry"));
  expect(
    suggested.map((row) => row.textContent?.match(/alpha|beta|gamma/)?.[0]),
  ).toEqual(["gamma", "alpha"]);
  expect(fetchWorktreeFileLog).toHaveBeenCalledWith(
    "knowledge",
    "notes/plan.md",
  );
});
