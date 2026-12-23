// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestUnfollowRequest,
  SessionListItem,
  TaskSummary,
  WorktreeRecord,
} from "@assistant/shared";

/**
 * Following on the detail page (`docs/pull-requests.md#follows`): a followed
 * pull request says why and since when, last-known facts say how old they are,
 * and Unfollow addresses the pull request by all four identity components,
 * refetches the inventory and names the pull request in its toast — the page
 * it was on may be gone once the inventory drops it.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const requests: PullRequestUnfollowRequest[] = [];
const toasts: string[] = [];
let answer: { unfollowed: boolean } | Error = { unfollowed: true };

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: (message: string) => toasts.push(message),
}));

vi.mock("../../lib/pullRequestsApi.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  unfollowPullRequestFromView: async (request: PullRequestUnfollowRequest) => {
    requests.push(request);
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));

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
  answer = { unfollowed: true };
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function pr(
  patch: Partial<PullRequestInventoryItem> = {},
): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "github",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://github.com/acme/pa",
    number: 7,
    url: "https://github.com/acme/pa/pull/7",
    title: "Add the Pull Requests view",
    headBranch: "pull-requests",
    baseBranch: "main",
    author: "alex",
    mine: false,
    reviewRequested: false,
    state: "open",
    followed: { since: Date.now() - 3_600_000, reasons: ["reviewed"] },
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

function render(item: PullRequestInventoryItem) {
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

function unfollowButton(page: HTMLElement): HTMLButtonElement | undefined {
  return [...page.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Unfollow",
  );
}

it("states the follow and unfollows by the full identity", async () => {
  const page = render(pr());
  expect(page.textContent).toContain("Following");
  expect(page.textContent).toContain("You reviewed it · since 1h");

  await act(async () => {
    unfollowButton(page)!.click();
  });

  expect(requests).toEqual([
    {
      projectId: "pa",
      provider: "github",
      repositoryKey: "acme/pa",
      number: 7,
    },
  ]);
  expect(reloads).toBe(1);
  expect(toasts).toEqual(["No longer following acme/pa#7."]);
});

it("a refused unfollow names the pull request and refetches nothing", async () => {
  answer = new Error("busy");
  const page = render(pr());
  await act(async () => {
    unfollowButton(page)!.click();
  });
  expect(reloads).toBe(0);
  expect(toasts).toEqual(["Could not stop following acme/pa#7: busy"]);
});

it("offers no Unfollow on a pull request that is not followed", () => {
  const { followed: _none, ...plain } = pr();
  const page = render({ ...plain, mine: true });
  expect(unfollowButton(page)).toBeUndefined();
  expect(page.textContent).not.toContain("Following");
});

it("says last-known facts are last-known, with their age", () => {
  const page = render(
    pr({
      followed: {
        since: Date.now() - 7_200_000,
        reasons: ["review-requested"],
        unlisted: true,
      },
      stale: { observedAt: Date.now() - 7_200_000, reason: "failed" },
    }),
  );
  expect(page.textContent).toContain(
    "Last known 2h ago — the provider could not be re-read.",
  );
  expect(page.textContent).toContain(
    "You were asked to review it · since 2h · no longer listed for you",
  );
});
