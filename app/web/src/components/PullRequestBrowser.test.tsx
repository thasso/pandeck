// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectRecord,
  PullRequestInventoryItem,
  WorktreeCleanupItem,
} from "@assistant/shared";
const { PullRequestBrowser, PullRequestListToolbar } =
  await import("./PullRequestBrowser.tsx");
import {
  DEFAULT_PULL_REQUEST_VIEW,
  type PullRequestListView,
  type PullRequestTarget,
} from "../lib/pullRequestInbox.ts";
import { failed, idle, loading, ready, refreshing } from "../lib/loadState.ts";

/**
 * What the browser DRAWS for each of the five states, and in what order.
 *
 * The failures these cover are the silent ones: an unanswered inventory that
 * says "nothing needs you" (R1), a poll that replaces the rows with skeletons
 * (R2), and a group order that stops putting somebody else's blocked review
 * first.
 */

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
  root = null;
  container = null;
});

const PROJECTS: ProjectRecord[] = [
  { id: "pa", name: "Pandeck", key: "PA", status: "active" },
];

function pr(
  patch: Partial<PullRequestInventoryItem> & { number: number },
): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://forge/acme/pa",
    url: `https://forge/acme/pa/pulls/${patch.number}`,
    title: `Pull request ${patch.number}`,
    headBranch: `branch-${patch.number}`,
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    // Read and unobjected: yours, waiting for review (their turn).
    review: { changesRequested: false },
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

function render(node: Parameters<Root["render"]>[0]) {
  act(() => root!.render(node));
  return container!;
}

const NOOP = () => {};

describe("PullRequestBrowser", () => {
  it("reserves the rows while the inventory is silent, and claims nothing", () => {
    const el = render(
      <PullRequestBrowser
        inventory={loading()}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(
      el.querySelector('[aria-label="Loading pull requests"]'),
    ).not.toBeNull();
    // R1: an unanswered source may not tell the user their list is empty.
    expect(el.textContent).not.toContain("No pull requests need you");
    expect(el.querySelector("[data-pull-request-row]")).toBeNull();
  });

  it("groups by whose turn it is, your turn first and cleanup last", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, updatedAt: 100 }),
          pr({ number: 2, mine: false, reviewRequested: true, updatedAt: 1 }),
          pr({ number: 3, state: "merged", worktreeId: "wt", updatedAt: 500 }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(
      [...el.querySelectorAll("h2")].map((node) =>
        node.textContent?.replace(/\d+$/, ""),
      ),
    ).toEqual(["Your turn", "Their turn", "Needs cleanup"]);
    // …and the freshest pull request of all does not jump the groups.
    expect(
      [...el.querySelectorAll("[data-pull-request-row]")].map((node) =>
        node.getAttribute("data-list-row-id"),
      ),
    ).toEqual([
      "pa#forgejo#acme/pa#2",
      "pa#forgejo#acme/pa#1",
      "pa#forgejo#acme/pa#3",
    ]);
  });

  it("counts each group's rows in its header, the quiet group too", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, review: { changesRequested: true } }),
          pr({ number: 2, mine: false, reviewRequested: true }),
          pr({ number: 3, mine: false, teamReviewRequests: ["core"] }),
          pr({ number: 4, draft: true }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(
      [...el.querySelectorAll("h2")].map((node) => node.textContent),
    ).toEqual(["Your turn2", "Other2"]);
    // Other starts closed: its rows are not drawn until it is opened.
    expect(el.querySelectorAll("[data-pull-request-row]")).toHaveLength(2);
  });

  it("says whose turn in ONE line of words, with a blocker chip and no badges", () => {
    const head = "b".repeat(40);
    const changes = {
      id: "r1",
      verdict: "changes-requested" as const,
      submittedAt: 1,
      commitSha: "a".repeat(40),
    };
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({
            number: 1,
            provider: "github",
            mine: false,
            author: "lee",
            reviewRequested: false,
            headSha: head,
            review: { changesRequested: true },
            viewerReview: { login: "me", latest: changes, standing: changes },
            followed: { since: 1, reasons: ["reviewed"] },
            worktreeId: "wt-1",
          }),
          pr({
            number: 2,
            provider: "github",
            mine: false,
            author: "alex",
            headSha: changes.commitSha,
            review: { changesRequested: true },
            viewerReview: { login: "me", latest: changes, standing: changes },
            followed: { since: 1, reasons: ["reviewed"] },
          }),
          pr({
            number: 3,
            ci: { state: "failure", total: 4 },
            mergeable: false,
          }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        onReview={NOOP}
        density="comfortable"
      />,
    );
    const row = (n: number) =>
      el.querySelector(`[data-list-row-id$="#acme/pa#${n}"]`)!;
    const line = (n: number) =>
      row(n).querySelector("[data-pull-request-turn-line]")!.textContent;
    expect(line(1)).toBe("Head changed since you requested changes");
    expect(line(2)).toBe("You requested changes · waiting for alex");
    expect(line(3)).toBe("Fix CI");
    expect(row(3).textContent).toContain("Conflicts");
    expect(row(3).textContent).toContain("you");
    expect(row(1).textContent).toContain("lee");
    // Branch, local checkout, reasons and routine CI are the page's.
    for (const n of [1, 2, 3]) {
      expect(row(n).textContent).not.toContain(`branch-${n}`);
      expect(row(n).textContent).not.toMatch(/local|following|mine|CI$/);
    }
    expect(row(1).getAttribute("aria-label")).toBe(
      "Pull request #1 Pull request 1 — Your turn: Head changed since you requested changes",
    );
    expect(row(3).getAttribute("aria-label")).toBe(
      "Pull request #3 Pull request 3 — Your turn: Fix CI, Conflicts",
    );
  });

  it("offers ONE action per row: Review, Open review on the staged one, else Open", () => {
    const reviewed: number[] = [];
    const opened: number[] = [];
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, mine: false, reviewRequested: true }),
          pr({ number: 2, mine: false, reviewRequested: true }),
          pr({ number: 3 }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={(target) => opened.push(target.number)}
        onReview={(item) => reviewed.push(item.number)}
        reviewing="pa#forgejo#acme/pa#2"
        density="tight"
      />,
    );
    const button = (n: number) =>
      el
        .querySelector(`[data-list-row-id="pa#forgejo#acme/pa#${n}"]`)!
        .querySelector("button");
    expect(button(1)!.textContent).toBe("Review");
    expect(button(2)!.textContent).toBe("Open review");
    // Your own pull request has no review to start: it opens.
    expect(button(3)!.textContent).toBe("Open");
    expect(button(3)!.getAttribute("aria-label")).toBe("Open #3");
    for (const n of [1, 2, 3]) {
      expect(
        el
          .querySelector(`[data-list-row-id="pa#forgejo#acme/pa#${n}"]`)!
          .querySelectorAll("button"),
      ).toHaveLength(1);
    }
    act(() => button(1)!.click());
    // The press reviews; it does not also open the row.
    expect(reviewed).toEqual([1]);
    expect(opened).toEqual([]);
    act(() => button(3)!.click());
    // Open opens exactly once (the row's own handler does not run too).
    expect(opened).toEqual([3]);
    expect(reviewed).toEqual([1]);
  });

  it("keeps every row keyboard-openable beside its action, and arrows move from either", () => {
    const reviewed: number[] = [];
    const opened: number[] = [];
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, mine: false, reviewRequested: true }),
          pr({ number: 2, mine: false, reviewRequested: true }),
          pr({ number: 3 }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={(target) => opened.push(target.number)}
        onReview={(item) => reviewed.push(item.number)}
        density="tight"
      />,
    );
    const row = (n: number) =>
      el.querySelector<HTMLElement>(
        `[data-list-row-id="pa#forgejo#acme/pa#${n}"]`,
      )!;
    const press = (target: HTMLElement, key: string) =>
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      });
    // The row is a tab stop of its own, not only its action.
    for (const n of [1, 2, 3]) {
      expect(row(n).tabIndex).toBe(0);
      // A row holding a button is not itself a button.
      expect(row(n).getAttribute("role")).not.toBe("button");
    }
    // Enter on the row opens the detail page, not the review.
    act(() => row(1).focus());
    press(row(1), "Enter");
    expect(opened).toEqual([1]);
    expect(reviewed).toEqual([]);
    // ArrowDown from the row's action moves to the next row.
    const review = row(1).querySelector("button")!;
    act(() => review.focus());
    press(review, "ArrowDown");
    expect(document.activeElement).toBe(row(2));
    press(row(2), "ArrowDown");
    expect(document.activeElement).toBe(row(3));
    const open = row(3).querySelector("button")!;
    act(() => open.focus());
    press(open, "ArrowUp");
    expect(document.activeElement).toBe(row(2));
    // Neither a key on the action nor its press reaches the row's open.
    press(review, "Enter");
    act(() => review.click());
    expect(reviewed).toEqual([1]);
    expect(opened).toEqual([1]);
  });

  it("offers Open instead of Review where the host cannot start one", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, mine: false, reviewRequested: true }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    const buttons = el.querySelectorAll("[data-pull-request-row] button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toBe("Open");
  });

  it("files unknown evidence and last-known follows under Other, never Done", () => {
    const approved = {
      id: "r2",
      verdict: "approved" as const,
      submittedAt: 1,
      commitSha: "a".repeat(40),
    };
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({
            number: 6,
            provider: "github",
            mine: false,
            headSha: approved.commitSha,
            viewerReview: { login: "me", latest: approved, standing: approved },
            followed: { since: 1, reasons: ["reviewed"] },
          }),
          pr({
            number: 7,
            provider: "github",
            mine: false,
            headSha: approved.commitSha,
            viewerReview: { login: "me", latest: approved, standing: approved },
            followed: { since: 1, reasons: ["reviewed"], unlisted: true },
            stale: { observedAt: Date.now() - 3_600_000, reason: "failed" },
          }),
          pr({
            number: 8,
            provider: "github",
            mine: false,
            viewerReview: { login: "me", incomplete: "truncated" },
            followed: { since: 1, reasons: ["reviewed"] },
          }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(
      [...el.querySelectorAll("h2")].map((node) => node.textContent),
    ).toEqual(["Done for now1", "Other2"]);
    act(() =>
      [...el.querySelectorAll<HTMLElement>("h2 button")]
        .find((node) => node.textContent?.startsWith("Other"))!
        .click(),
    );
    const line = (n: number) =>
      el
        .querySelector(`[data-list-row-id$="#acme/pa#${n}"]`)!
        .querySelector("[data-pull-request-turn-line]")!.textContent;
    expect(line(6)).toBe("You approved");
    expect(line(7)).toBe("Last known 1h · You approved");
    expect(line(8)).toBe("Your review unknown");
  });

  it("says empty only once the source answered with nothing", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(el.textContent).toContain("No pull requests need you right now.");
  });

  it("keeps the rows through a poll and marks it instead (R2)", () => {
    const el = render(
      <PullRequestBrowser
        inventory={refreshing([pr({ number: 5 })])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(el.querySelectorAll("[data-pull-request-row]")).toHaveLength(1);
    // The mark is the toolbar's, above the list.
    const bar = render(
      <PullRequestListToolbar
        view={DEFAULT_PULL_REQUEST_VIEW}
        onChange={NOOP}
        inventory={refreshing([pr({ number: 5 })])}
        projects={PROJECTS}
        fetchedAt={undefined}
        refreshing={false}
        onRefresh={NOOP}
      />,
    );
    expect(bar.textContent).toContain("Refreshing pull requests");
  });

  it("keeps the rows under a failed refresh and offers the retry", () => {
    const el = render(
      <PullRequestBrowser
        inventory={failed("forge unreachable", [pr({ number: 6 })])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(el.querySelector('[role="alert"]')!.textContent).toContain(
      "forge unreachable",
    );
    expect(el.querySelectorAll("[data-pull-request-row]")).toHaveLength(1);
  });

  it("shows a first-load failure on its own, with nothing to keep", () => {
    const el = render(
      <PullRequestBrowser
        inventory={failed("forge unreachable")}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect(el.textContent).not.toContain("No pull requests need you");
  });

  it("opens a row by its ids, not by the row object", () => {
    const opened: PullRequestTarget[] = [];
    const el = render(
      <PullRequestBrowser
        inventory={ready([pr({ number: 9 })])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={(target) => opened.push(target)}
        density="tight"
      />,
    );
    act(() => {
      el.querySelector<HTMLElement>("[data-pull-request-row]")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(opened).toEqual([
      {
        projectId: "pa",
        provider: "forgejo",
        repositoryKey: "acme/pa",
        number: 9,
      },
    ]);
  });

  // The collisions the server can actually produce, in ONE list: one project,
  // one number, a `pushurl` fork, and the same `owner/repo` under the other
  // provider. Addressing or selecting on a subset gives two rows one URL and
  // highlights both.
  describe("two repositories, one number", () => {
    const FORK = pr({
      number: 7,
      state: "merged",
      worktreeId: "wt",
      repositoryKey: "acme/pa-fork",
      repoWebUrl: "https://forge/acme/pa-fork",
    });
    const UPSTREAM = pr({ number: 7 });

    it("gives each row its own identity and its own target", () => {
      const opened: PullRequestTarget[] = [];
      const el = render(
        <PullRequestBrowser
          inventory={ready([UPSTREAM, FORK])}
          onReload={NOOP}
          projects={PROJECTS}
          onOpen={(target) => opened.push(target)}
          density="tight"
        />,
      );
      const rows = [
        ...el.querySelectorAll<HTMLElement>("[data-pull-request-row]"),
      ];
      expect(rows.map((row) => row.getAttribute("data-list-row-id"))).toEqual([
        "pa#forgejo#acme/pa#7",
        "pa#forgejo#acme/pa-fork#7",
      ]);
      act(() => {
        rows[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(opened).toEqual([
        {
          projectId: "pa",
          provider: "forgejo",
          repositoryKey: "acme/pa-fork",
          number: 7,
        },
      ]);
    });

    it("gives the same owner/repo under two providers its own row", () => {
      // `owner/repo` is unique within a provider, not across them: a project
      // with both remotes exposing `acme/pa` has two different #7s.
      const github = pr({
        number: 7,
        provider: "github",
        repoWebUrl: "https://github.com/acme/pa",
      });
      const opened: PullRequestTarget[] = [];
      const el = render(
        <PullRequestBrowser
          inventory={ready([UPSTREAM, github])}
          onReload={NOOP}
          projects={PROJECTS}
          selected={{
            projectId: "pa",
            provider: "github",
            repositoryKey: "acme/pa",
            number: 7,
          }}
          onOpen={(target) => opened.push(target)}
          density="tight"
        />,
      );
      const rows = [
        ...el.querySelectorAll<HTMLElement>("[data-pull-request-row]"),
      ];
      expect(rows.map((row) => row.getAttribute("data-list-row-id"))).toEqual([
        "pa#forgejo#acme/pa#7",
        "pa#github#acme/pa#7",
      ]);
      // Exactly one row is the routed one…
      expect(
        rows.map((row) => row.getAttribute("data-pull-request-row-active")),
      ).toEqual([null, "true"]);
      // …and each opens its own.
      act(() => {
        rows[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(opened).toEqual([
        {
          projectId: "pa",
          provider: "github",
          repositoryKey: "acme/pa",
          number: 7,
        },
      ]);
    });

    it("highlights only the repository the route names", () => {
      const el = render(
        <PullRequestBrowser
          inventory={ready([UPSTREAM, FORK])}
          onReload={NOOP}
          projects={PROJECTS}
          selected={{
            projectId: "pa",
            provider: "forgejo",
            repositoryKey: "acme/pa-fork",
            number: 7,
          }}
          onOpen={NOOP}
          density="tight"
        />,
      );
      expect(
        [...el.querySelectorAll("[data-pull-request-row]")].map((row) =>
          row.getAttribute("data-pull-request-row-active"),
        ),
      ).toEqual([null, "true"]);
    });
  });
});

function cleanupItem(
  id: string,
  state: "ready" | "blocked",
  reason?: string,
): WorktreeCleanupItem {
  return {
    worktree: {
      id,
      projectId: "pa",
      mainRepoRoot: "/repo",
      path: `/repo-${id}`,
      branch: `${id}-branch`,
      baseBranch: "main",
      baseCommit: "abc",
      status: "active",
      sessionIds: [],
      taskIds: [],
      createdAt: 0,
      updatedAt: 0,
    },
    state,
    reasons: reason ? [{ code: "dirty", text: reason }] : [],
    facts: {
      purpose: "feature",
      purposeRecorded: true,
      everHeld: true,
      liveSessions: [],
      liveCoordinators: [],
      openRun: false,
      mergeInFlight: false,
      checkout: "present",
      head: "d".repeat(40),
      dirtyFiles: reason ? 2 : 0,
      preservedBy: "base",
      reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 0 },
      lastActivityAt: 0,
    },
  };
}

describe("PullRequestBrowser worktree cleanup", () => {
  const worktrees = [
    cleanupItem("wt", "ready"),
    cleanupItem("other", "blocked", "Still in use."),
  ];
  const joined = [
    pr({ number: 31, state: "merged", worktreeId: "wt" }),
    pr({
      number: 31,
      state: "closed",
      worktreeId: "wt",
      provider: "github",
      repositoryKey: "fork/pa",
    }),
    pr({
      number: 32,
      state: "closed",
      worktreeId: "not-listed",
      headBranch: "wt-branch",
    }),
    pr({ number: 33, state: "open", worktreeId: "wt" }),
  ];
  const cleanup = {
    state: ready(worktrees),
    fetchedAt: 86_400_000,
    onReload: NOOP,
    onOpenReport: NOOP,
    selectedId: "wt",
  };
  const props = {
    inventory: ready(joined),
    onReload: NOOP,
    projects: PROJECTS,
    onOpen: NOOP,
    density: "tight" as const,
    cleanup,
  };
  const ids = (el: HTMLElement) =>
    [...el.querySelectorAll("[data-pull-request-row]")].map((r) =>
      r.getAttribute("data-list-row-id"),
    );

  it.each(["turn", "project", "date"] as const)(
    "folds only covered terminal rows before counting, grouped by %s",
    (groupBy) => {
      const listView = { ...DEFAULT_PULL_REQUEST_VIEW, groupBy };
      const el = render(<PullRequestBrowser {...props} listView={listView} />);
      expect(ids(el).sort()).toEqual([
        "pa#forgejo#acme/pa#32",
        "pa#forgejo#acme/pa#33",
      ]);
      expect(
        el.querySelectorAll('[data-list-row-id="worktree-cleanup:wt"]'),
      ).toHaveLength(1);
      const active = el.querySelector(
        '[data-cleanup-row][aria-current="page"]',
      );
      expect(active).not.toBeNull();
      if (groupBy === "turn")
        expect(el.textContent).toContain("Needs cleanup1");
      else expect([...el.querySelectorAll("h2")].slice(0, -1)).toHaveLength(1);
      render(
        <PullRequestBrowser
          {...props}
          listView={listView}
          cleanup={{ ...cleanup, state: refreshing([...worktrees]) }}
        />,
      );
      expect(el.querySelector('[data-cleanup-row][aria-current="page"]')).toBe(
        active,
      );
    },
  );

  it("keeps terminal details reachable when cleanup is cold, failed or not covered", () => {
    for (const state of [
      loading<WorktreeCleanupItem[]>(),
      failed<WorktreeCleanupItem[]>("cleanup failed"),
      failed("cleanup refresh failed", worktrees),
      ready(worktrees.slice(1)),
    ]) {
      const el = render(
        <PullRequestBrowser {...props} cleanup={{ ...cleanup, state }} />,
      );
      expect(ids(el)).toContain("pa#forgejo#acme/pa#31");
      expect(ids(el)).toContain("pa#github#fork/pa#31");
    }
  });

  it("applies project and cleanup reason filters consistently and explains folded results", () => {
    const renderFiltered = (overrides: Partial<PullRequestListView>) =>
      render(
        <PullRequestBrowser
          {...props}
          inventory={ready(joined.slice(0, 2))}
          listView={{ ...DEFAULT_PULL_REQUEST_VIEW, ...overrides }}
        />,
      );
    const el = renderFiltered({ reasons: ["cleanup"], projectId: "pa" });
    expect(el.textContent).toContain(
      "Finished pull requests with a checkout are listed under Worktree cleanup.",
    );
    expect(el.querySelectorAll("[data-cleanup-row]")).toHaveLength(2);
    renderFiltered({ reasons: ["cleanup"], projectId: "wrong-project" });
    expect(el.textContent).toContain("No pull requests match these filters.");
    expect(el.querySelectorAll("[data-cleanup-row]")).toHaveLength(0);
    renderFiltered({ reasons: ["yours"] });
    expect(el.querySelectorAll("[data-cleanup-row]")).toHaveLength(0);
  });

  it("moves between PR and cleanup rows from rows and their actions and opens only the focused object", async () => {
    const openReport = vi.fn();
    const openPr = vi.fn();
    const el = render(
      <PullRequestBrowser
        {...props}
        onOpen={openPr}
        cleanup={{ ...cleanup, onOpenReport: openReport }}
      />,
    );
    const terminal = el.querySelector<HTMLElement>(
      '[data-list-row-id$="acme/pa#32"]',
    )!;
    const first = el.querySelector<HTMLElement>(
      '[data-list-row-id="worktree-cleanup:wt"]',
    )!;
    const second = el.querySelector<HTMLElement>(
      '[data-list-row-id="worktree-cleanup:other"]',
    )!;
    const inspect = first.querySelector<HTMLButtonElement>("button")!;
    async function key(target: HTMLElement, key: string) {
      await act(async () => {
        target.focus();
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      });
    }
    await key(terminal.querySelector("button")!, "ArrowDown");
    expect(document.activeElement).toBe(first);
    await key(inspect, "ArrowDown");
    expect(document.activeElement).toBe(second);
    await key(second, "ArrowUp");
    expect(document.activeElement).toBe(first);
    await key(inspect, "ArrowUp");
    expect(document.activeElement).toBe(terminal);
    await key(first, "Enter");
    await key(inspect, "Enter");
    act(() => inspect.click());
    expect(openReport.mock.calls).toEqual([["wt"], ["wt"]]);
    expect(openPr).not.toHaveBeenCalled();
  });
  it("opens the selected cleanup report and retries a failed inventory read independently", async () => {
    const onReload = vi.fn();
    const onRefresh = vi.fn();
    const open = vi.fn();
    const el = render(
      <PullRequestBrowser
        inventory={failed("inventory read failed")}
        providerRefresh={{ notice: "disabled", onRefresh, refreshing: false }}
        onReload={onReload}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        cleanup={{
          state: ready([
            cleanupItem("wt", "blocked", "2 uncommitted files would be lost."),
          ]),
          fetchedAt: 86_400_000,
          onReload: NOOP,
          onOpenReport: open,
          selectedId: "wt",
        }}
      />,
    );
    expect(el.textContent).toContain("inventory read failed");
    expect(el.textContent).toContain("Worktree cleanup1");
    expect(el.textContent).toContain("wt-branch");
    const row = el.querySelector<HTMLElement>("[data-cleanup-row]")!;
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.tabIndex).toBe(0);
    const inspect = row.querySelector<HTMLButtonElement>(
      'button[aria-label="Inspect wt-branch"]',
    )!;
    act(() => inspect.click());
    act(() => row.click());
    await act(async () =>
      row.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
    expect(open.mock.calls).toEqual([["wt"], ["wt"], ["wt"]]);
    expect(el.textContent).not.toContain("Remove worktree");
    const retry = el.querySelector<HTMLButtonElement>('[role="alert"] button');
    expect(retry?.textContent).toBe("Retry");
    act(() => retry!.click());
    expect(onReload).toHaveBeenCalledOnce();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("keeps cleanup mounted through a disabled cold start and an incomplete refresh", () => {
    const onRefresh = vi.fn();
    const item = pr({ number: 17 });
    const selected = {
      projectId: item.projectId,
      provider: item.provider,
      repositoryKey: item.repositoryKey,
      number: item.number,
    };
    function view(
      inventory = idle<PullRequestInventoryItem[]>(),
      notice: "disabled" | "failed" = "disabled",
      showInventoryStatus = true,
    ) {
      return (
        <PullRequestBrowser
          inventory={inventory}
          providerRefresh={{ notice, onRefresh, refreshing: false }}
          showInventoryStatus={showInventoryStatus}
          onReload={NOOP}
          projects={PROJECTS}
          onOpen={NOOP}
          selected={selected}
          density="tight"
          cleanup={{
            state: ready([cleanupItem("wt", "blocked", "Still in use.")]),
            fetchedAt: 86_400_000,
            onReload: NOOP,
            onOpenReport: NOOP,
          }}
        />
      );
    }
    const el = render(view());
    const heading = [...el.querySelectorAll("h2")].find(
      (node) => node.textContent === "Worktree cleanup1",
    );
    expect(heading).toBeDefined();
    expect(el.textContent).toContain("Automatic pull request refresh is off");
    expect(el.textContent).not.toContain("No pull requests need you");
    act(() =>
      [...el.querySelectorAll("button")]
        .find((button) => button.textContent === "Refresh")!
        .click(),
    );
    expect(onRefresh).toHaveBeenCalledOnce();

    render(view(ready([item]), "failed"));
    expect(el.querySelector("[role=alert]")?.textContent).toContain(
      "saved results",
    );
    expect(
      el
        .querySelector("[data-pull-request-row]")
        ?.getAttribute("data-pull-request-row-active"),
    ).toBe("true");
    render(view(ready([item]), "failed", false));
    expect(el.querySelector("[role=alert]")).toBeNull();
    expect(
      el
        .querySelector("[data-pull-request-row]")
        ?.getAttribute("data-pull-request-row-active"),
    ).toBe("true");
    expect(heading?.isConnected).toBe(true);
    expect(el.textContent).toContain("wt-branch");
  });
});

describe("PullRequestListToolbar", () => {
  function refreshItem(): HTMLElement | undefined {
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="More pull request actions"]',
    );
    act(() => trigger!.click());
    return [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes("Refresh"));
  }

  it("offers Refresh in its actions menu, with the age of the shown answer", () => {
    const onRefresh = vi.fn();
    render(
      <PullRequestListToolbar
        view={DEFAULT_PULL_REQUEST_VIEW}
        onChange={NOOP}
        inventory={ready([pr({ number: 5 })])}
        projects={PROJECTS}
        fetchedAt={Date.now() - 5 * 60_000}
        refreshing={false}
        onRefresh={onRefresh}
      />,
    );
    const item = refreshItem();
    expect(item?.textContent).toContain("5m ago");
    act(() => item!.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  // The provider read takes seconds: the bar says so, and a second press
  // cannot start another.
  it("marks a running refresh and takes no press while it runs", () => {
    const onRefresh = vi.fn();
    const el = render(
      <PullRequestListToolbar
        view={DEFAULT_PULL_REQUEST_VIEW}
        onChange={NOOP}
        inventory={ready([pr({ number: 5 })])}
        projects={PROJECTS}
        fetchedAt={undefined}
        refreshing
        onRefresh={onRefresh}
      />,
    );
    expect(el.textContent).toContain("Refreshing pull requests");
    const item = refreshItem();
    expect(item?.hasAttribute("data-disabled")).toBe(true);
    act(() => item!.click());
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
