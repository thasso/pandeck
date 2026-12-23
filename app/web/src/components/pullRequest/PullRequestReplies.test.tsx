// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestRepliesSeenRequest,
  PullRequestReply,
  SessionListItem,
  TaskSummary,
  WorktreeRecord,
} from "@assistant/shared";

/**
 * Replies to you (`docs/pull-requests.md#replies-to-you`) on the row and the
 * detail page: the row's ONE action becomes a real link to the first unseen
 * reply, opening it marks EXACTLY the ids that turn is about against the head
 * shown and refetches, and the row keeps the A3 keyboard contract. The detail
 * page lists every unseen reply and marks those ids read.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const requests: PullRequestRepliesSeenRequest[] = [];
const toasts: string[] = [];
let answer: { recorded: boolean } | Error = { recorded: true };

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: (message: string) => toasts.push(message),
}));

vi.mock("../../lib/pullRequestsApi.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  markPullRequestRepliesSeen: async (
    request: PullRequestRepliesSeenRequest,
  ) => {
    requests.push(request);
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));

const { PullRequestBrowser } = await import("../PullRequestBrowser.tsx");
const { PullRequestDetailPage } = await import("./PullRequestDetailPage.tsx");
const { PullRequestActionsProvider } = await import("./PullRequestActions.tsx");
const { loading, ready } = await import("../../lib/loadState.ts");

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let reloads = 0;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  requests.length = 0;
  toasts.length = 0;
  reloads = 0;
  answer = { recorded: true };
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const HEAD = "a".repeat(40);
const NOW = Date.now();

function reply(
  id: string,
  author: string,
  patch: Partial<PullRequestReply> = {},
): PullRequestReply {
  return {
    id,
    author,
    at: NOW - 600_000,
    url: `https://github.com/acme/pa/pull/7#${id}`,
    ...patch,
  };
}

function pr(
  patch: Partial<PullRequestInventoryItem> & { number?: number } = {},
): PullRequestInventoryItem {
  const number = patch.number ?? 7;
  return {
    projectId: "pa",
    provider: "github",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://github.com/acme/pa",
    number,
    url: `https://github.com/acme/pa/pull/${number}`,
    title: `Pull request ${number}`,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    author: "alex",
    mine: false,
    reviewRequested: false,
    state: "open",
    headSha: HEAD,
    review: { changesRequested: false },
    viewerReview: {
      login: "me",
      latest: {
        id: "r1",
        verdict: "approved",
        submittedAt: NOW - 7_200_000,
        commitSha: HEAD,
      },
      standing: {
        id: "r1",
        verdict: "approved",
        submittedAt: NOW - 7_200_000,
        commitSha: HEAD,
      },
    },
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

const withReplies = (
  threads: PullRequestReply[],
  comments: PullRequestReply[] = [],
  patch: Partial<PullRequestInventoryItem> & { number?: number } = {},
) =>
  pr({
    ...patch,
    viewerReplies: {
      login: "me",
      threads: { replies: threads, count: threads.length },
      comments: { replies: comments, count: comments.length },
    },
  });

function renderBrowser(items: PullRequestInventoryItem[]) {
  const opened: number[] = [];
  act(() =>
    root!.render(
      <PullRequestBrowser
        inventory={ready(items)}
        onReload={() => {
          reloads += 1;
        }}
        projects={[]}
        onOpen={(target) => opened.push(target.number)}
        onReview={() => {}}
        density="tight"
      />,
    ),
  );
  const row = (n: number) =>
    container!.querySelector<HTMLElement>(
      `[data-list-row-id="pa#github#acme/pa#${n}"]`,
    )!;
  return { el: container!, row, opened };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("the row", () => {
  it("offers ONE action: a View reply link to the first unseen reply", () => {
    const { row } = renderBrowser([
      withReplies([reply("PRRC_1", "ana"), reply("PRRC_2", "lee")], [], {
        number: 1,
      }),
      withReplies([], [reply("IC_9", "sam")], { number: 2 }),
    ]);
    const link = row(1).querySelector<HTMLAnchorElement>("a")!;
    expect(link.textContent).toBe("View reply");
    expect(link.getAttribute("href")).toBe(
      "https://github.com/acme/pa/pull/7#PRRC_1",
    );
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noreferrer noopener");
    expect(row(2).querySelector("a")!.textContent).toBe("View comment");
    for (const n of [1, 2]) {
      expect(row(n).querySelectorAll("a, button")).toHaveLength(1);
      expect(row(n).getAttribute("data-pull-request-turn")).toBe("your-turn");
    }
    expect(
      row(1).querySelector("[data-pull-request-turn-line]")!.textContent,
    ).toBe("ana replied to your review · 2 new");
  });

  it("marks exactly the ids shown on the head shown, and refetches", async () => {
    const { row, opened } = renderBrowser([
      withReplies(
        [reply("PRRC_0", "ana", { seen: true }), reply("PRRC_1", "ana")],
        [reply("IC_9", "sam")],
        { number: 1 },
      ),
    ]);
    const link = row(1).querySelector<HTMLAnchorElement>("a")!;
    // jsdom does not navigate; the click handler is what is under test.
    link.addEventListener("click", (event) => event.preventDefault());
    act(() => link.click());
    await flush();
    expect(requests).toEqual([
      {
        projectId: "pa",
        provider: "github",
        repositoryKey: "acme/pa",
        number: 1,
        headSha: HEAD,
        ids: ["PRRC_1"],
      },
    ]);
    expect(reloads).toBe(1);
    // Opening the reply does not also open the row.
    expect(opened).toEqual([]);
  });

  it("says so, naming the pull request, when the mark is not recorded", async () => {
    answer = { recorded: false };
    const { row } = renderBrowser([
      withReplies([reply("PRRC_1", "ana")], [], { number: 1 }),
    ]);
    const link = row(1).querySelector<HTMLAnchorElement>("a")!;
    link.addEventListener("click", (event) => event.preventDefault());
    act(() => link.click());
    await flush();
    expect(reloads).toBe(0);
    expect(toasts).toEqual([
      "Replies on acme/pa#1 stay unread: the server could not record it.",
    ]);
  });

  it("keeps the keyboard contract: Enter opens the row, arrows move from the link", () => {
    const { row, opened } = renderBrowser([
      withReplies([reply("PRRC_1", "ana")], [], { number: 1 }),
      (({ viewerReview: _none, ...rest }) => rest)(
        pr({ number: 2, reviewRequested: true }),
      ),
      withReplies([], [reply("IC_9", "sam")], { number: 3 }),
    ]);
    const press = (target: HTMLElement, key: string) =>
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true }),
        );
      });
    for (const n of [1, 2, 3]) expect(row(n).tabIndex).toBe(0);
    act(() => row(1).focus());
    press(row(1), "Enter");
    expect(opened).toEqual([1]);
    const link = row(1).querySelector<HTMLAnchorElement>("a")!;
    act(() => link.focus());
    press(link, "ArrowDown");
    expect(document.activeElement).toBe(row(2));
    const comment = row(3).querySelector<HTMLAnchorElement>("a")!;
    act(() => comment.focus());
    press(comment, "ArrowUp");
    expect(document.activeElement).toBe(row(2));
    // Enter on the link is the link's, never the row's open.
    press(link, "Enter");
    expect(opened).toEqual([1]);
    expect(requests).toEqual([]);
  });

  it("offers no reply action once every reply is seen", () => {
    const { row } = renderBrowser([
      withReplies([reply("PRRC_1", "ana", { seen: true })], [], { number: 1 }),
    ]);
    expect(row(1).querySelector("a")).toBeNull();
    expect(row(1).querySelector("button")!.textContent).toBe("Open");
    expect(row(1).getAttribute("data-pull-request-turn")).toBe("done");
  });

  it("keeps proven but unlisted replies on your turn, linking to the pull request", async () => {
    const listed = [reply("PRRC_1", "ana", { seen: true })];
    const { row } = renderBrowser([
      pr({
        number: 1,
        viewerReplies: {
          login: "me",
          threads: { replies: listed, count: 6, incomplete: "truncated" },
          comments: { replies: [], count: 0 },
        },
      }),
    ]);
    expect(row(1).getAttribute("data-pull-request-turn")).toBe("your-turn");
    const link = row(1).querySelector<HTMLAnchorElement>("a")!;
    // It opens the pull request and marks nothing, and says so.
    expect(link.textContent).toBe("Open on GitHub");
    expect(link.getAttribute("aria-label")).toBe(
      "Open #1 on GitHub to read the replies to you",
    );
    expect(link.getAttribute("href")).toBe("https://github.com/acme/pa/pull/1");
    link.addEventListener("click", (event) => event.preventDefault());
    act(() => link.click());
    await flush();
    // Nothing it never listed is marked.
    expect(requests).toEqual([]);
  });
});

function renderDetail(item: PullRequestInventoryItem) {
  act(() =>
    root!.render(
      <PullRequestActionsProvider
        item={item}
        onReload={() => {
          reloads += 1;
        }}
        onStartSession={() => {}}
        onReview={() => {}}
        onStartReview={() => {}}
        onRetryReviewJob={() => {}}
        reviewJobs={[]}
      >
        <PullRequestDetailPage
          target={{
            projectId: item.projectId,
            provider: item.provider,
            repositoryKey: item.repositoryKey,
            number: item.number,
          }}
          state={ready(item)}
          onReload={() => {}}
          projects={[]}
          joins={{
            worktrees: { rows: [] as WorktreeRecord[], fresh: true },
            sessions: { rows: [] as SessionListItem[], fresh: true },
            tasks: { rows: [] as TaskSummary[], fresh: true },
          }}
          conversation={loading()}
          onReloadConversation={() => {}}
          onOpenWorktree={() => {}}
          onOpenSession={() => {}}
          onOpenTask={() => {}}
        />
      </PullRequestActionsProvider>,
    ),
  );
  return container!;
}

describe("the detail page", () => {
  it("lists every unseen reply and marks exactly those read", async () => {
    const page = renderDetail(
      withReplies(
        [reply("PRRC_0", "lee", { seen: true }), reply("PRRC_1", "ana")],
        [reply("IC_9", "sam")],
      ),
    );
    const list = page.querySelector("[data-pull-request-unseen-replies]")!;
    const items = [...list.querySelectorAll("li")];
    expect(items.map((li) => li.textContent)).toEqual([
      "anareplied to your review·10mOpen",
      "samcommented·10mOpen",
    ]);
    expect(
      [...list.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual([
      "https://github.com/acme/pa/pull/7#PRRC_1",
      "https://github.com/acme/pa/pull/7#IC_9",
    ]);
    const mark = [...page.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Mark as read",
    )!;
    act(() => mark.click());
    await flush();
    expect(requests).toEqual([
      {
        projectId: "pa",
        provider: "github",
        repositoryKey: "acme/pa",
        number: 7,
        headSha: HEAD,
        ids: ["PRRC_1", "IC_9"],
      },
    ]);
    expect(reloads).toBe(1);
  });

  it("stays when replies were found but not listed: N more on GitHub", async () => {
    const page = renderDetail(
      pr({
        viewerReplies: {
          login: "me",
          threads: {
            replies: [reply("PRRC_1", "ana", { seen: true })],
            count: 4,
            incomplete: "truncated",
          },
          comments: {
            replies: [reply("IC_9", "sam")],
            count: 3,
            incomplete: "truncated",
          },
        },
      }),
    );
    const list = page.querySelector("[data-pull-request-unseen-replies]")!;
    expect(
      [...list.querySelectorAll("li")].map((li) => li.textContent),
    ).toEqual(["samcommented·10mOpen"]);
    expect(page.textContent).toContain("6 unread");
    const more = [...page.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "5 more on GitHub",
    )!;
    expect(more.getAttribute("href")).toBe("https://github.com/acme/pa/pull/7");
    const mark = [...page.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Mark as read",
    )!;
    act(() => mark.click());
    await flush();
    // What it listed by id, and the unlisted ones, which the server resolves.
    expect(requests.map((request) => [request.ids, request.unlisted])).toEqual([
      [["IC_9"], true],
    ]);
  });

  it("marks the unlisted replies read when nothing listed is unread", async () => {
    const page = renderDetail(
      pr({
        viewerReplies: {
          login: "me",
          threads: {
            replies: [reply("PRRC_1", "ana", { seen: true })],
            count: 3,
            incomplete: "truncated",
          },
          comments: { replies: [], count: 0 },
        },
      }),
    );
    expect(page.textContent).toContain("2 more on GitHub");
    const mark = [...page.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Mark as read",
    )!;
    act(() => mark.click());
    await flush();
    expect(requests).toEqual([
      {
        projectId: "pa",
        provider: "github",
        repositoryKey: "acme/pa",
        number: 7,
        headSha: HEAD,
        ids: [],
        unlisted: true,
      },
    ]);
    expect(reloads).toBe(1);
  });

  it("shows nothing when no unseen reply is proven", () => {
    for (const item of [
      pr(),
      withReplies([reply("PRRC_1", "ana", { seen: true })]),
      pr({
        viewerReplies: {
          login: "me",
          threads: { replies: [], count: 0, incomplete: "truncated" },
          comments: { replies: [], count: 0, incomplete: "unreadable" },
        },
      }),
    ]) {
      const page = renderDetail(item);
      expect(page.querySelector("[data-pull-request-unseen-replies]")).toBe(
        null,
      );
      expect(page.textContent).not.toContain("Mark as read");
    }
  });
});
