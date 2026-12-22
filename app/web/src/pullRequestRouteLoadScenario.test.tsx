// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PullRequestConversationResponse,
  PullRequestInventoryItem,
  PullRequestInventoryResponse,
} from "@assistant/shared";
import { usePullRequestInventory } from "./hooks/usePullRequestInventory.ts";
import {
  pullRequestDetailState,
  type PullRequestTarget,
} from "./lib/pullRequestInbox.ts";
import { PullRequestBrowser } from "./components/PullRequestBrowser.tsx";
import { PullRequestInspector } from "./components/objectInspectors.tsx";
import { PullRequestDetailPage } from "./components/pullRequest/PullRequestDetailPage.tsx";
import { loading } from "./lib/loadState.ts";

/**
 * The Pull Requests routes' real ownership seam: ONE inventory read for the
 * whole app, polled only while a Pull Requests surface is on screen, with the
 * browser and the detail page reading the same projection.
 *
 * Every rule here fails silently. A detail page that fetched for itself would
 * render perfectly while doubling the provider traffic; a poll that reset the
 * key would blank the list once a minute; and a switch between pull requests
 * that kept the previous body would show the wrong pull request's checks under
 * the new number — the worst of the three, because it looks like an answer.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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
    // Read and unobjected, so the row lands in an open group (their turn);
    // an unread review files it under the collapsed Other.
    review: { changesRequested: false },
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

const ITEMS = [pr({ number: 1 }), pr({ number: 2 })];

const TARGET_1: PullRequestTarget = {
  projectId: "pa",
  provider: "forgejo",
  repositoryKey: "acme/pa",
  number: 1,
};
const TARGET_2: PullRequestTarget = { ...TARGET_1, number: 2 };

/** Fresh and empty: the join lists are not what these cases are about. */
const NO_JOINS = {
  worktrees: { rows: [], fresh: true },
  sessions: { rows: [], fresh: true },
  tasks: { rows: [], fresh: true },
} as const;

/**
 * The page's own second read is out of this seam: it is per pull request and
 * keyed by its own hook, never by the inventory.
 */
const NO_CONVERSATION = loading<PullRequestConversationResponse>();

/** Resolved by each test, so a pending first load can be observed. */
let answer: (response: PullRequestInventoryResponse) => void = () => {};
let answerPost: (response: Response) => void = () => {};
let requests = 0;
let posts = 0;
const SYNC_IDLE: PullRequestInventoryResponse["sync"] = {
  automatic: true,
  refreshing: false,
  failed: false,
};
const SYNC_OFF = { ...SYNC_IDLE, automatic: false };

/**
 * The route seam, without the shell: `active` is what App derives from the
 * route and the visible section, and `target` is what the route addresses.
 */
function PullRequestRouteHarness({
  active,
  target,
  dockOpen = false,
}: {
  active: boolean;
  target: PullRequestTarget | null;
  dockOpen?: boolean;
}) {
  const inventory = usePullRequestInventory(active);
  const detail = pullRequestDetailState(inventory.state, target);
  const providerRefresh = {
    notice: inventory.notice,
    detail: inventory.noticeDetail,
    limitation: inventory.limitation,
    refreshing: inventory.refreshing,
    onRefresh: inventory.refresh,
  };
  return target ? (
    <>
      <PullRequestDetailPage
        key={`${target.projectId}#${target.repositoryKey}#${target.number}`}
        target={target}
        state={detail}
        providerRefresh={providerRefresh}
        showInventoryStatus={!dockOpen}
        onReload={inventory.reload}
        projects={[]}
        joins={NO_JOINS}
        conversation={NO_CONVERSATION}
        onReloadConversation={() => {}}
        onOpenWorktree={() => {}}
        onOpenSession={() => {}}
        onOpenTask={() => {}}
      />
      <PullRequestInspector
        state={detail}
        projects={[]}
        joins={NO_JOINS}
        openers={{
          onOpenProject: () => {},
          onOpenTask: () => {},
          onOpenWorktree: () => {},
          onOpenSession: () => {},
          onOpenKnowledge: () => {},
        }}
        onStartSession={() => {}}
        onReload={inventory.reload}
        onRefresh={inventory.refresh}
        refreshing={inventory.refreshing}
        inventoryNotice={inventory.notice}
        inventoryNoticeDetail={inventory.noticeDetail}
        inventoryLimitation={inventory.limitation}
        showInventoryStatus={dockOpen}
      />
    </>
  ) : (
    <PullRequestBrowser
      inventory={inventory.state}
      providerRefresh={providerRefresh}
      onReload={inventory.reload}
      projects={[]}
      onOpen={() => {}}
      density="tight"
    />
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  requests = 0;
  posts = 0;
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      if (!url.endsWith("/api/pull-requests/refresh"))
        throw new Error(`Unexpected POST: ${url}`);
      posts += 1;
      return new Promise<Response>((resolve) => {
        answerPost = resolve;
      });
    }
    if (!url.endsWith("/api/pull-requests"))
      throw new Error(`Unexpected GET: ${url}`);
    requests += 1;
    return new Promise<Response>((resolve) => {
      answer = (response) => resolve(Response.json(response));
    });
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(node: Parameters<Root["render"]>[0]) {
  await act(async () => root!.render(node));
}

async function settle(items = ITEMS, sync = SYNC_IDLE, fetchedAt = 1) {
  await act(async () => answer({ status: "ready", items, fetchedAt, sync }));
}

async function settleCold(sync = SYNC_IDLE) {
  await act(async () =>
    answer({ status: "cold", items: [], fetchedAt: null, sync }),
  );
}

function refreshButton() {
  return [...container!.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Refresh",
  )!;
}

async function pressRefresh() {
  const button = refreshButton();
  expect(button).toBeDefined();
  await act(async () => {
    button.click();
    button.click();
  });
}

describe("Pull Requests route load scenario", () => {
  it("reads the inventory ONCE on the index and renders its rows", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    expect(requests).toBe(1);
    // R1 while the answer is outstanding: reserved rows, no empty claim.
    expect(
      container!.querySelector('[aria-label="Loading pull requests"]'),
    ).not.toBeNull();

    await settle();
    expect(requests).toBe(1);
    expect(container!.querySelectorAll("[data-pull-request-row]")).toHaveLength(
      2,
    );
  });

  it("follows a cold server build until it fails, then stops the spinner", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settleCold({ ...SYNC_IDLE, refreshing: true });
    expect(
      container!.querySelector('[aria-label="Loading pull requests"]'),
    ).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(requests).toBe(2);
    await settleCold({ ...SYNC_IDLE, failed: true });
    expect(
      container!.querySelector('[aria-label="Loading pull requests"]'),
    ).toBeNull();
    expect(container!.textContent).toContain(
      "Could not load pull requests from providers",
    );
    expect(container!.textContent).not.toContain("No pull requests need you");
    expect(refreshButton()).toBeDefined();
    expect(posts).toBe(0);
  });

  it("says why a cold build failed when the server knows", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settleCold({
      ...SYNC_IDLE,
      failed: true,
      failureReasons: ["The GitHub token lacks the read:org scope."],
    });
    expect(container!.textContent).toContain(
      "Could not load pull requests from providers. The GitHub token lacks the read:org scope.",
    );
    expect(refreshButton()).toBeDefined();
  });

  it("shows what the lists could not read beside the rows, without a failure", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    const limitation =
      "The GitHub token lacks the read:org scope, so review requests to your teams are not shown.";
    await settle(ITEMS, { ...SYNC_IDLE, limitations: [limitation] });
    expect(container!.textContent).toContain(limitation);
    expect(container!.textContent).not.toContain("Could not");
    expect(container!.querySelectorAll("[data-pull-request-row]")).toHaveLength(
      2,
    );
  });

  it("does not claim nothing needs you when the lists could not read everything", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    const limitation = "Team review requests are not shown.";
    await settle([], { ...SYNC_IDLE, limitations: [limitation] });
    expect(container!.textContent).toContain(
      "No pull requests in the available results.",
    );
    expect(container!.textContent).not.toContain("need you right now");
    expect(container!.textContent).toContain(limitation);
  });

  it("keeps the limitation beside the sync-off note and its Refresh", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    const limitation = "Team review requests are not shown.";
    await settle(ITEMS, { ...SYNC_OFF, limitations: [limitation] });
    expect(container!.textContent).toContain(
      "Automatic pull request refresh is off.",
    );
    expect(container!.textContent).toContain(limitation);
    expect(refreshButton()).toBeDefined();
  });

  it("keeps the limitation beside a failure elsewhere, with its reason", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    const limitation = "Team review requests are not shown.";
    await settle(ITEMS, {
      ...SYNC_IDLE,
      failed: true,
      failureReasons: ["GitHub is not answering (HTTP 502)."],
      limitations: [limitation],
    });
    expect(container!.textContent).toContain(
      "Could not refresh all pull requests. Showing the saved results. GitHub is not answering (HTTP 502).",
    );
    expect(container!.textContent).toContain(limitation);
    expect(refreshButton()).toBeDefined();
  });

  it("does not spin or claim empty when an enabled server has no build running", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settleCold();
    expect(
      container!.querySelector('[aria-label="Loading pull requests"]'),
    ).toBeNull();
    expect(container!.textContent).toContain(
      "Pull requests have not been loaded yet",
    );
    expect(container!.textContent).not.toContain("No pull requests need you");
    expect(refreshButton()).toBeDefined();
  });

  it("retries providers from a cold index with sync off and shows empty only after success", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settleCold(SYNC_OFF);
    expect(container!.textContent).toContain(
      "Automatic pull request refresh is off",
    );
    expect(
      container!.querySelector('[aria-label="Loading pull requests"]'),
    ).toBeNull();
    expect(container!.textContent).not.toContain("No pull requests need you");

    await pressRefresh();
    expect(posts).toBe(1);
    expect(requests).toBe(1);
    expect(refreshButton().disabled).toBe(true);
    await act(async () =>
      answerPost(
        Response.json({
          status: "ready",
          items: [],
          fetchedAt: 1,
          sync: SYNC_OFF,
        }),
      ),
    );
    expect(requests).toBe(2);
    await settle([], SYNC_OFF);
    expect(container!.textContent).toContain(
      "No pull requests in the saved results",
    );
    expect(container!.textContent).toContain(
      "Automatic pull request refresh is off",
    );
    expect(refreshButton().disabled).toBe(false);
  });

  it("retries from a failed deep link and attaches the answer to the current target", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settleCold({ ...SYNC_OFF, failed: true });
    expect(container!.textContent).not.toContain("not in your inventory");
    await pressRefresh();
    expect(posts).toBe(1);
    await render(<PullRequestRouteHarness active target={TARGET_2} />);
    expect(refreshButton().disabled).toBe(true);
    await act(async () =>
      answerPost(Response.json({ error: "private text" }, { status: 500 })),
    );
    await settleCold({ ...SYNC_OFF, failed: true });
    expect(container!.textContent).not.toContain("private text");
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(refreshButton().disabled).toBe(false);

    await pressRefresh();
    await act(async () =>
      answerPost(
        Response.json({
          status: "ready",
          items: ITEMS,
          fetchedAt: 1,
          sync: SYNC_OFF,
        }),
      ),
    );
    await settle(ITEMS, SYNC_OFF);
    expect(posts).toBe(2);
    expect(container!.textContent).toContain("Pull request 2");
    expect(container!.textContent).not.toContain("Pull request 1");
    expect(container!.textContent).not.toContain(
      "Could not load pull requests",
    );
  });

  it("hands the failure and busy retry to the expanded dock without repeating the alert", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settleCold({ ...SYNC_OFF, failed: true });
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container!.querySelector('aside [role="alert"]')).toBeNull();
    await render(<PullRequestRouteHarness active target={TARGET_1} dockOpen />);
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container!.querySelector('aside [role="alert"]')).not.toBeNull();
    expect(container!.textContent).not.toContain("No related objects yet");
    await pressRefresh();
    expect(requests).toBe(1);
    expect(posts).toBe(1);
    await act(async () =>
      answerPost(Response.json({ error: "Unavailable" }, { status: 500 })),
    );
    await settleCold({ ...SYNC_OFF, failed: true });
    expect(refreshButton().disabled).toBe(false);
  });

  it("keeps an unanswered Refresh visible even when the local GET still answers", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settle(ITEMS, SYNC_OFF);
    await pressRefresh();
    // The request can fail before the refresh handler sets any server state.
    await act(async () =>
      answerPost(Response.json({ error: "Unavailable" }, { status: 502 })),
    );
    await settle(ITEMS, SYNC_OFF);
    expect(container!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container!.querySelectorAll("[data-pull-request-row]")).toHaveLength(
      2,
    );
    expect(refreshButton().disabled).toBe(false);
  });

  it("keeps the selected detail visible on refresh failure and recovers on a later poll", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settle(ITEMS, { ...SYNC_IDLE, failed: true });
    expect(container!.textContent).toContain("Pull request 1");
    expect(container!.textContent).toContain("Showing the saved results");
    await act(async () => vi.advanceTimersByTime(60_000));
    await settle(ITEMS, SYNC_IDLE, 2);
    expect(container!.textContent).toContain("Pull request 1");
    expect(container!.textContent).not.toContain("Showing the saved results");
  });

  it("polls while visible and stops the moment nothing shows it", async () => {
    await render(<PullRequestRouteHarness active target={null} />);
    await settle();
    expect(requests).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(requests).toBe(2);
    // R2: the poll is a refresh of the same key, so the rows stay put.
    expect(container!.querySelectorAll("[data-pull-request-row]")).toHaveLength(
      2,
    );

    await settle();
    await render(<PullRequestRouteHarness active={false} target={null} />);
    await act(async () => {
      vi.advanceTimersByTime(300_000);
    });
    expect(requests).toBe(2);
  });

  it("gives the detail page the SAME read, not a second one", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settle();
    expect(requests).toBe(1);
    expect(container!.textContent).toContain("Pull request 1");
  });

  it("places a different pull request's PLACEHOLDER, never the last body", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settle();
    expect(container!.textContent).toContain("Pull request 1");

    // R3, actually observed. Leaving the section drops the inventory, so
    // arriving at a DIFFERENT pull request is a real first load — and this is
    // the frame that matters: the new target must render its own loading
    // state, with none of the previous pull request left under it. Asserting
    // only the settled body (as the first version of this test did) passes
    // whether or not that rule holds, because both resolve from one answer.
    await render(<PullRequestRouteHarness active={false} target={TARGET_1} />);
    await render(<PullRequestRouteHarness active target={TARGET_2} />);
    expect(
      container!.querySelector('[aria-label="Loading pull request"]'),
    ).not.toBeNull();
    expect(container!.textContent).not.toContain("Pull request 1");
    expect(container!.textContent).not.toContain("not in your inventory");

    await settle();
    expect(container!.textContent).toContain("Pull request 2");
    expect(container!.textContent).not.toContain("Pull request 1");
  });

  it("swaps the body when the target moves within one settled answer", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_1} />);
    await settle();
    await render(<PullRequestRouteHarness active target={TARGET_2} />);
    expect(container!.textContent).toContain("Pull request 2");
    expect(container!.textContent).not.toContain("Pull request 1");
  });

  it("never resolves another repository's pull request of the same number", async () => {
    // The server emits this pair; addressing on project + number alone would
    // open whichever came first.
    const fork = pr({
      number: 1,
      repositoryKey: "acme/pa-fork",
      repoWebUrl: "https://forge/acme/pa-fork",
      title: "Fork's first",
    });
    await render(
      <PullRequestRouteHarness
        active
        target={{ ...TARGET_1, repositoryKey: "acme/pa-fork" }}
      />,
    );
    await settle([pr({ number: 1 }), fork]);
    expect(container!.textContent).toContain("Fork's first");
    expect(container!.textContent).not.toContain("Pull request 1");
  });

  it("says loading, not 'no such pull request', on a cold deep link", async () => {
    await render(<PullRequestRouteHarness active target={TARGET_2} />);
    expect(
      container!.querySelector('[aria-label="Loading pull request"]'),
    ).not.toBeNull();
    expect(container!.textContent).not.toContain("not in your inventory");

    // …and once the inventory has answered without it, it says so.
    await settle([pr({ number: 1 })]);
    expect(container!.textContent).toContain("not in your inventory");
  });
});
