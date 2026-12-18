// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  WorktreeRecord,
  WorktreeRetireRequest,
  WorktreeRetireResponse,
} from "@assistant/shared";
import type { UIStateWorktreeSlice } from "./overlayTypes.ts";
import type { WorktreeOverlayState } from "./WorktreeOverlays.tsx";
import type { AssistantActions } from "../../hooks/useAssistant.ts";

/**
 * The app-level Remove, opened from a surface that holds only a worktree id (a
 * sidebar row before its full menu is built, the session inspector's worktree
 * tree), is the SAME verified removal as the worktree page's: it goes through
 * `retireWorktree`, never a second, unverified path, and the overlay closes
 * once the removal succeeded.
 */

const retires: { id: string; input: WorktreeRetireRequest }[] = [];
let response: WorktreeRetireResponse;

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: () => {},
}));

vi.mock("../../lib/worktrees.ts", () => ({
  retireWorktree: async (id: string, input: WorktreeRetireRequest) => {
    retires.push({ id, input });
    return response;
  },
}));

const { WorktreeOverlays } = await import("./WorktreeOverlays.tsx");

const WORKTREE: WorktreeRecord = {
  id: "wt-1",
  projectId: "pa",
  mainRepoRoot: "/repo",
  path: "/worktrees/wt-1",
  branch: "feat/done",
  baseBranch: "main",
  baseCommit: "abc",
  status: "active",
  sessionIds: [],
  taskIds: [],
  createdAt: 0,
  updatedAt: 0,
};

const STATE = {
  worktrees: [WORKTREE],
  worktreeStatuses: {},
  worktreeNameProposal: null,
  worktreeMerge: {},
  settings: {},
  sessions: [],
  sessionListFresh: true,
} as unknown as UIStateWorktreeSlice;

let host: HTMLDivElement;
let root: Root | undefined;
const changes: WorktreeOverlayState[] = [];

beforeEach(() => {
  retires.length = 0;
  changes.length = 0;
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

async function openRemove(): Promise<void> {
  await act(async () => {
    root = createRoot(host);
    root.render(
      <WorktreeOverlays
        overlay={{
          createForProjectId: null,
          mergeWorktreeId: null,
          removeWorktreeId: WORKTREE.id,
        }}
        onChange={(next) => changes.push(next)}
        state={STATE}
        projects={[]}
        actions={{} as AssistantActions}
        onOpenSession={() => {}}
      />,
    );
  });
}

function confirmButton(): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent === "Remove worktree",
  );
  if (!(button instanceof HTMLButtonElement))
    throw new Error("no confirm button");
  return button;
}

it("removes through the verified flow and closes on success", async () => {
  response = {
    worktreeId: WORKTREE.id,
    status: "retired",
    branch: WORKTREE.branch,
    baseBranch: WORKTREE.baseBranch,
    branchDeleted: true,
    settledSessions: 0,
    deliveryVerified: true,
  };
  await openRemove();

  expect(document.body.textContent).toContain("verifies");
  await act(async () => confirmButton().click());

  expect(retires).toEqual([
    { id: WORKTREE.id, input: { deleteBranch: true, force: false } },
  ]);
  expect(changes.at(-1)).toEqual({
    createForProjectId: null,
    mergeWorktreeId: null,
    removeWorktreeId: null,
  });
});

it("keeps a refusal on the open dialog instead of closing", async () => {
  response = {
    worktreeId: WORKTREE.id,
    status: "refused",
    branch: WORKTREE.branch,
    baseBranch: WORKTREE.baseBranch,
    refusal: "feat/done is not contained in the refreshed main.",
    refusalKind: "delivery",
  };
  await openRemove();
  await act(async () => confirmButton().click());

  expect(document.body.textContent).toContain("is not contained");
  expect(document.body.textContent).toContain("remove anyway");
  expect(changes).toEqual([]);
});
