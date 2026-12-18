// @vitest-environment jsdom
import { act, useState } from "react";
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
 * once the removal succeeded. An answer that arrives after the worktree left
 * the list still reaches the user.
 */

const retires: { id: string; input: WorktreeRetireRequest }[] = [];
const toasts: { message: string; tone: string | undefined }[] = [];
let response: WorktreeRetireResponse;
let pending: Promise<WorktreeRetireResponse> | undefined;

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: (message: string, opts?: { tone?: string }) =>
    toasts.push({ message, tone: opts?.tone }),
}));

vi.mock("../../lib/worktrees.ts", () => ({
  retireWorktree: async (id: string, input: WorktreeRetireRequest) => {
    retires.push({ id, input });
    return pending ?? response;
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
  toasts.length = 0;
  pending = undefined;
  changes.length = 0;
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

function overlays(state: UIStateWorktreeSlice) {
  return (
    <WorktreeOverlays
      overlay={{
        createForProjectId: null,
        mergeWorktreeId: null,
        removeWorktreeId: WORKTREE.id,
      }}
      onChange={(next) => changes.push(next)}
      state={state}
      projects={[]}
      actions={{} as AssistantActions}
      onOpenSession={() => {}}
    />
  );
}

async function openRemove(): Promise<void> {
  await act(async () => {
    root = createRoot(host);
    root.render(overlays(STATE));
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

it("still reports a failure that arrives after the row left the list", async () => {
  // The server tombstones the row and broadcasts it gone BEFORE a failed
  // branch cleanup reaches this request, so the overlay unmounts first.
  let reject: (error: Error) => void = () => {};
  pending = new Promise((_, fail) => {
    reject = fail;
  });
  await openRemove();
  await act(async () => confirmButton().click());
  await act(async () => root!.render(overlays({ ...STATE, worktrees: [] })));
  expect(document.body.textContent).not.toContain("Remove worktree");

  await act(async () => {
    reject(new Error("Deleting branch feat/done failed; retry the cleanup."));
  });

  expect(toasts).toEqual([
    {
      message:
        "Removing feat/done: Deleting branch feat/done failed; retry the cleanup.",
      tone: "error",
    },
  ]);
});

it("still reports a failure the row's removal unmounts after it landed", async () => {
  // The other order: the HTTP answer lands inline first, then the list
  // broadcast drops the row and takes the open dialog with it.
  let reject: (error: Error) => void = () => {};
  pending = new Promise((_, fail) => {
    reject = fail;
  });
  await openRemove();
  await act(async () => confirmButton().click());
  await act(async () => {
    reject(new Error("Deleting branch feat/done failed; retry the cleanup."));
  });
  expect(document.body.textContent).toContain("retry the cleanup");
  expect(toasts).toEqual([]);

  await act(async () => root!.render(overlays({ ...STATE, worktrees: [] })));

  expect(toasts).toEqual([
    {
      message:
        "Removing feat/done: Deleting branch feat/done failed; retry the cleanup.",
      tone: "error",
    },
  ]);
});

it("reports a failure batched with the row's removal into one commit", async () => {
  // The answer and the list broadcast queued before React commits either:
  // the host unmounts in the same render the error would have landed in.
  let reject: (error: Error) => void = () => {};
  pending = new Promise((_, fail) => {
    reject = fail;
  });
  await openRemove();
  await act(async () => confirmButton().click());
  await act(async () => {
    reject(new Error("Deleting branch feat/done failed; retry the cleanup."));
    // Let the rejection reach the hook without committing its state update.
    await new Promise((resolve) => setTimeout(resolve, 0));
    root!.render(overlays({ ...STATE, worktrees: [] }));
  });

  expect(toasts).toEqual([
    {
      message:
        "Removing feat/done: Deleting branch feat/done failed; retry the cleanup.",
      tone: "error",
    },
  ]);
});

it("does not re-announce an error the user closed the dialog on", async () => {
  // A stateful parent, like the app's: Cancel's dismissal clears the overlay
  // and unmounts the hook in the same batch as the dialog closing.
  response = {
    worktreeId: WORKTREE.id,
    status: "refused",
    branch: WORKTREE.branch,
    baseBranch: WORKTREE.baseBranch,
    refusal: "feat/done is not contained in the refreshed main.",
    refusalKind: "delivery",
  };
  function Parent() {
    const [overlay, setOverlay] = useState<WorktreeOverlayState>({
      createForProjectId: null,
      mergeWorktreeId: null,
      removeWorktreeId: WORKTREE.id,
    });
    return overlay.removeWorktreeId ? (
      <WorktreeOverlays
        overlay={overlay}
        onChange={setOverlay}
        state={STATE}
        projects={[]}
        actions={{} as AssistantActions}
        onOpenSession={() => {}}
      />
    ) : null;
  }
  await act(async () => {
    root = createRoot(host);
    root.render(<Parent />);
  });
  await act(async () => confirmButton().click());
  expect(document.body.textContent).toContain("is not contained");
  const cancel = [...document.querySelectorAll("button")].find(
    (element) => element.textContent === "Cancel",
  )!;
  await act(async () => cancel.click());

  expect(document.body.textContent).not.toContain("Remove worktree");
  expect(toasts).toEqual([]);
});

it("does not let a late success dismiss a newer dialog", async () => {
  // The broadcast drops the row before the success answers; meanwhile the user
  // opened New worktree. The removal's completion must not close it.
  let resolve: (value: WorktreeRetireResponse) => void = () => {};
  pending = new Promise((done) => {
    resolve = done;
  });
  const overlayChanges: WorktreeOverlayState[] = [];
  function Parent({ worktrees }: { worktrees: WorktreeRecord[] }) {
    const [overlay, setOverlay] = useState<WorktreeOverlayState>({
      createForProjectId: null,
      mergeWorktreeId: null,
      removeWorktreeId: WORKTREE.id,
    });
    return (
      <>
        <button
          type="button"
          onClick={() =>
            setOverlay({
              createForProjectId: "pa",
              mergeWorktreeId: null,
              removeWorktreeId: null,
            })
          }
        >
          New worktree
        </button>
        <WorktreeOverlays
          overlay={overlay}
          onChange={(next) => {
            overlayChanges.push(next);
            setOverlay(next);
          }}
          state={{ ...STATE, worktrees }}
          projects={[]}
          actions={
            { proposeWorktreeName: () => {} } as unknown as AssistantActions
          }
          onOpenSession={() => {}}
        />
      </>
    );
  }
  await act(async () => {
    root = createRoot(host);
    root.render(<Parent worktrees={[WORKTREE]} />);
  });
  await act(async () => confirmButton().click());
  await act(async () => root!.render(<Parent worktrees={[]} />));
  const newWorktree = [...document.querySelectorAll("button")].find(
    (element) => element.textContent === "New worktree",
  )!;
  await act(async () => newWorktree.click());

  await act(async () => {
    resolve({
      worktreeId: WORKTREE.id,
      status: "retired",
      branch: WORKTREE.branch,
      baseBranch: WORKTREE.baseBranch,
      branchDeleted: true,
      settledSessions: 0,
      deliveryVerified: true,
    });
  });

  expect(overlayChanges).toEqual([]);
  expect(toasts.map((toast) => toast.tone)).toEqual(["success"]);
});
