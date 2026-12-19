// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectRecord,
  PullRequestInventoryItem,
} from "@assistant/shared";
const hoisted = vi.hoisted(() => ({ retire: vi.fn() }));
vi.mock("../lib/worktrees.ts", () => ({ retireWorktree: hoisted.retire }));
const { PullRequestBrowser, PullRequestListToolbar } =
  await import("./PullRequestBrowser.tsx");
import {
  DEFAULT_PULL_REQUEST_VIEW,
  type PullRequestTarget,
} from "../lib/pullRequestInbox.ts";
import { failed, loading, ready, refreshing } from "../lib/loadState.ts";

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

  it("names the groups in order and puts a review request first", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 1, updatedAt: 100 }),
          pr({ number: 2, reviewRequested: true, updatedAt: 1 }),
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
    ).toEqual(["Needs your review", "Yours", "Needs cleanup"]);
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

  it("keeps followed pull requests in Following, marking last-known ones", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({ number: 5, reviewRequested: true, updatedAt: 1 }),
          pr({
            number: 6,
            mine: false,
            followed: { since: 1, reasons: ["reviewed"] },
          }),
          pr({
            number: 7,
            mine: false,
            followed: { since: 1, reasons: ["reviewed"], unlisted: true },
            stale: { observedAt: Date.now() - 3_600_000, reason: "failed" },
          }),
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
    ).toEqual(["Needs your review", "Following"]);
    const row = (number: number) =>
      el.querySelector(`[data-list-row-id="pa#forgejo#acme/pa#${number}"]`)!;
    expect(row(6).textContent).toContain("following");
    expect(row(6).textContent).not.toContain("Last known");
    expect(row(7).textContent).toContain("Last known 1h");
  });

  it("marks a local checkout and a draft on the row", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([pr({ number: 4, draft: true, worktreeId: "wt-4" })])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
      />,
    );
    const row = el.querySelector("[data-pull-request-row]")!;
    expect(row.textContent).toContain("Draft");
    expect(row.textContent).toContain("local");
    expect(row.textContent).toContain("PA");
  });

  it("states your own review apart from the aggregate chip", () => {
    const head = "b".repeat(40);
    const changes = {
      id: "r1",
      verdict: "changes-requested" as const,
      submittedAt: 1,
      commitSha: "a".repeat(40),
    };
    const approved = { ...changes, id: "r2", verdict: "approved" as const };
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr({
            number: 1,
            mine: false,
            reviewRequested: true,
            headSha: head,
            review: { changesRequested: true },
            viewerReview: { login: "me", latest: changes, standing: changes },
          }),
          pr({
            number: 2,
            mine: false,
            reviewRequested: true,
            headSha: changes.commitSha,
            review: { changesRequested: true },
            viewerReview: { login: "me", latest: approved, standing: approved },
          }),
          pr({
            number: 3,
            mine: false,
            reviewRequested: true,
            review: { changesRequested: false },
            viewerReview: { login: "me", incomplete: "truncated" },
          }),
          // Forgejo: no evidence, so the row claims nothing about you.
          pr({
            number: 4,
            mine: false,
            reviewRequested: true,
            review: { changesRequested: true },
          }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="comfortable"
      />,
    );
    const row = (n: number) =>
      el.querySelector(`[data-list-row-id="pa#forgejo#acme/pa#${n}"]`)!;
    expect(row(1).textContent).toContain("Changes requested");
    expect(row(1).textContent).toContain("You: changes");
    expect(
      row(1).querySelector('[title="You requested changes"]'),
    ).not.toBeNull();
    expect(row(1).textContent).toContain("Head changed");
    expect(
      row(1).querySelector(
        '[title="Changes requested — your own request counts here"]',
      ),
    ).not.toBeNull();
    expect(row(2).textContent).toContain("You: approved");
    expect(row(2).textContent).not.toContain("Head changed");
    expect(
      row(2).querySelector('[title="Changes requested by another reviewer"]'),
    ).not.toBeNull();
    expect(row(3).textContent).toContain("You: unknown");
    expect(row(4).textContent).not.toMatch(/You:|Your review/);
  });

  it("does not call a change request another reviewer's while your standing verdict is unknown", () => {
    const comment = {
      id: "r2",
      verdict: "commented" as const,
      submittedAt: 2,
      commitSha: "a".repeat(40),
    };
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          // A later comment is proven; whether your change request still
          // stands is not (the opinionated list was cut before you).
          pr({
            number: 1,
            mine: false,
            reviewRequested: true,
            review: { changesRequested: true },
            viewerReview: {
              login: "me",
              latest: comment,
              incomplete: "truncated",
            },
          }),
          // Proven never to have reviewed: the objection is someone else's.
          pr({
            number: 2,
            mine: false,
            reviewRequested: true,
            review: { changesRequested: true },
            viewerReview: { login: "me", latest: null, standing: null },
          }),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="comfortable"
      />,
    );
    const row = (n: number) =>
      el.querySelector(`[data-list-row-id="pa#forgejo#acme/pa#${n}"]`)!;
    expect(row(1).textContent).toContain("You: commented");
    expect(
      row(1).querySelector('[title="Changes requested by another reviewer"]'),
    ).toBeNull();
    expect(row(1).querySelector('[title="Changes requested"]')).not.toBeNull();
    expect(
      row(1).querySelector(
        '[title^="You commented — whether you still request changes or approve is unknown"]',
      ),
    ).not.toBeNull();
    expect(
      row(2).querySelector('[title="Changes requested by another reviewer"]'),
    ).not.toBeNull();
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

describe("PullRequestBrowser idle worktrees", () => {
  it("shows the idle queue even when the pull-request inventory failed", () => {
    const el = render(
      <PullRequestBrowser
        inventory={failed("inventory read failed")}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        idle={{
          state: ready([
            {
              worktree: {
                id: "wt-idle",
                projectId: "pa",
                mainRepoRoot: "/repo",
                path: "/repo-idle",
                branch: "idle-branch",
                baseBranch: "main",
                baseCommit: "abc",
                status: "active",
                sessionIds: [],
                taskIds: [],
                createdAt: 0,
                updatedAt: 0,
              },
              kind: "uncommitted",
              changedFiles: 2,
              lastActivityAt: 0,
            },
          ]),
          fetchedAt: 86_400_000,
          onReload: NOOP,
          onOpenWorktree: NOOP,
          onRetired: NOOP,
        }}
      />,
    );
    expect(el.textContent).toContain("inventory read failed");
    expect(el.textContent).toContain("Idle worktrees1");
    expect(el.textContent).toContain("idle-branch");
  });
});

describe("PullRequestBrowser keeps a bulk retirement across the inventory answering", () => {
  it("does not lose the dialog or its refusal when the inventory arrives mid-run", async () => {
    let settle: (value: unknown) => void = () => {};
    hoisted.retire.mockImplementationOnce(
      () => new Promise((resolve) => (settle = resolve)),
    );
    const idleProps = {
      state: ready([
        {
          worktree: {
            id: "wt-done",
            projectId: "pa",
            mainRepoRoot: "/repo",
            path: "/repo-done",
            branch: "done-branch",
            baseBranch: "main",
            baseCommit: "abc",
            status: "active" as const,
            sessionIds: [],
            taskIds: [],
            treeSessionIds: ["s"],
            createdAt: 0,
            updatedAt: 0,
          },
          kind: "delivered" as const,
          lastActivityAt: 0,
        },
      ]),
      fetchedAt: 10 * 86_400_000,
      onReload: NOOP,
      onOpenWorktree: NOOP,
      onRetired: NOOP,
    };
    const browser = (
      inventory: Parameters<typeof PullRequestBrowser>[0]["inventory"],
    ) => (
      <PullRequestBrowser
        inventory={inventory}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        idle={idleProps}
      />
    );
    const el = render(browser(loading()));
    act(() =>
      [...el.querySelectorAll("button")]
        .find((button) =>
          button.textContent?.includes("Remove 1 with nothing unmerged…"),
        )!
        .click(),
    );
    act(() =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "Remove 1")!
        .click(),
    );
    // The inventory answers while the retirement is in flight.
    render(browser(ready([])));
    expect(document.body.textContent).toContain("Remove 1 worktree");
    await act(async () => {
      settle({
        worktreeId: "wt-done",
        status: "refused",
        refusal: "a session is live there",
        refusalKind: "sessions",
      });
    });
    expect(document.body.textContent).toContain(
      "0 removed; 1 refused — done-branch: a session is live there",
    );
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
