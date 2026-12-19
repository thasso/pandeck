// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorktreeCleanupFacts,
  WorktreeCleanupItem,
  WorktreeCleanupReasonCode,
  WorktreeCleanupState,
} from "@assistant/shared";
import { failed, idle, loading, ready, refreshing } from "../lib/loadState.ts";

const { WorktreeCleanupSection } = await import("./WorktreeCleanupSection.tsx");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = "";
  root = null;
  container = null;
});

const head = (id: string) => id.repeat(40).slice(0, 40);

function item(
  id: string,
  state: WorktreeCleanupState,
  reason?: string,
  code: WorktreeCleanupReasonCode = "dirty",
): WorktreeCleanupItem {
  const facts: WorktreeCleanupFacts = {
    purpose: "feature",
    purposeRecorded: true,
    everHeld: true,
    liveSessions: [],
    liveCoordinators: [],
    openRun: false,
    mergeInFlight: false,
    checkout: "present",
    head: head(id),
    dirtyFiles: 0,
    preservedBy: "base",
    reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 0 },
    lastActivityAt: 0,
  };
  return {
    worktree: {
      id,
      projectId: "pa",
      mainRepoRoot: "/repo",
      path: `/repo-${id}`,
      branch: `branch-${id}`,
      baseBranch: "main",
      baseCommit: "abc",
      status: "active",
      sessionIds: [],
      taskIds: [],
      createdAt: 0,
      updatedAt: 0,
    },
    state,
    reasons: reason ? [{ code, text: reason }] : [],
    facts,
  };
}

const PROJECTS = new Map([
  ["pa", { key: "PA", name: "Pandeck", color: "#000" }],
]);
const NOOP = () => {};

function render(
  state: Parameters<typeof WorktreeCleanupSection>[0]["cleanup"],
  onRemoveWorktree?: (id: string) => void,
) {
  act(() =>
    root!.render(
      <WorktreeCleanupSection
        cleanup={state}
        fetchedAt={10 * 86_400_000}
        projects={PROJECTS}
        density="tight"
        onReload={NOOP}
        onOpenWorktree={NOOP}
        onRemoveWorktree={onRemoveWorktree}
      />,
    ),
  );
  return container!;
}

const MIXED = [
  item("a", "ready"),
  item("b", "ready"),
  item("c", "inspect", "Removal deletes 1 ignored path: .env."),
  item(
    "e",
    "inspect",
    "Removal deletes what git status does not show (1 path): config/local.json (skip-worktree).",
    "unaccounted-content",
  ),
  item("d", "blocked", "2 uncommitted files would be lost."),
];

describe("WorktreeCleanupSection", () => {
  it("reserves a row while loading, states a failure, and is absent when answered empty", () => {
    expect(
      render(loading()).querySelector(
        '[aria-label="Loading worktree cleanup"]',
      ),
    ).not.toBeNull();
    expect(render(failed("boom")).textContent).toContain("boom");
    expect(render(ready([])).textContent).toBe("");
    expect(render(idle()).textContent).toBe("");
    expect(render(failed("read failed", [])).textContent).toContain(
      "read failed",
    );
  });

  it("lists every state and filters them, with no bulk selection", () => {
    const el = render(ready(MIXED));
    expect(el.querySelectorAll("[data-cleanup-row]")).toHaveLength(5);
    expect(el.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(el.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
    expect(el.textContent).not.toContain("Select all");
    expect(el.textContent).toContain("Removal deletes 1 ignored path: .env.");
    expect(el.textContent).toContain("2 uncommitted files would be lost.");
    act(() =>
      (
        el.querySelector('[aria-label="Blocked (1)"]') as HTMLButtonElement
      ).click(),
    );
    expect(
      [...el.querySelectorAll("[data-cleanup-row]")].map((row) =>
        row.getAttribute("data-cleanup-state"),
      ),
    ).toEqual(["blocked"]);
  });

  it("states an index-flagged edit as Needs inspection, naming the flag", () => {
    const el = render(ready(MIXED));
    const row = el.querySelector('[data-list-row-id="worktree-cleanup:e"]');
    expect(row?.getAttribute("data-cleanup-state")).toBe("inspect");
    expect(row?.textContent).toContain("config/local.json (skip-worktree)");
  });

  it("offers each row its own Remove, which opens the single removal by id", () => {
    const onRemoveWorktree = vi.fn();
    const el = render(ready(MIXED), onRemoveWorktree);
    const removes = [
      ...el.querySelectorAll<HTMLButtonElement>(
        'button[aria-label^="Remove worktree "]',
      ),
    ];
    expect(removes.map((entry) => entry.getAttribute("aria-label"))).toEqual(
      MIXED.map((entry) => `Remove worktree ${entry.worktree.branch}…`),
    );
    // Only a Ready row's Remove is marked out as the row's ask.
    expect(
      removes.map((entry) => entry.classList.contains("text-destructive")),
    ).toEqual(MIXED.map((entry) => entry.state === "ready"));
    act(() => removes[4]!.click()); // branch-d, a Blocked row
    expect(onRemoveWorktree).toHaveBeenCalledWith("d");
    expect(onRemoveWorktree).toHaveBeenCalledTimes(1);
  });

  it("offers no Remove when the host cannot remove", () => {
    const el = render(ready(MIXED));
    expect(
      el.querySelectorAll('button[aria-label^="Remove worktree "]'),
    ).toHaveLength(0);
  });

  it("marks a refresh over retained rows", () => {
    const el = render(refreshing([item("a", "inspect", "x")]));
    expect(el.textContent).toContain("Refreshing worktree cleanup");
    expect(el.querySelectorAll("[data-cleanup-row]")).toHaveLength(1);
  });
});
