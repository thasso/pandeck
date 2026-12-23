// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectRecord,
  PullRequestInventoryItem,
} from "@assistant/shared";
import type {
  PullRequestReviewJob,
  PullRequestReviewJobState,
} from "@assistant/shared/pullRequestReviewJobs";
vi.mock("../../lib/worktrees.ts", () => ({ retireWorktree: vi.fn() }));
const { PullRequestBrowser } = await import("../PullRequestBrowser.tsx");
const { PullRequestReviewJobNote } =
  await import("./PullRequestReviewJobNote.tsx");
import { ready } from "../../lib/loadState.ts";
import {
  latestReviewJobs,
  onReviewJobSettled,
  reviewJobArrivalNotice,
  reviewJobCoversHead,
  reviewJobsArrived,
  type ReviewJobSettled,
} from "../../lib/pullRequestReviewJobs.ts";

/**
 * Where a Start review job stands, as the user reads it: the row's line and
 * one action, the detail page's note, and the toast a job owes on arrival.
 * The failures these cover: a job stuck reading as in flight, a failure
 * without its reason or Retry, a Retry offered where it could start a second
 * session, and a toast raised from state instead of on arrival.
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
const HEAD = "a".repeat(40);

function pr(number: number): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    number,
    repoWebUrl: "https://forge/acme/pa",
    url: `https://forge/acme/pa/pulls/${number}`,
    title: `Pull request ${number}`,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    author: "alex",
    // A review asked of you: "Your turn", a group that starts open.
    mine: false,
    reviewRequested: true,
    state: "open",
    headSha: HEAD,
    sessionIds: [],
    taskIds: [],
  };
}

function job(
  number: number,
  state: PullRequestReviewJobState,
  patch: Partial<PullRequestReviewJob> = {},
): PullRequestReviewJob {
  return {
    id: `job-${number}-${state}`,
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    number,
    headSha: HEAD,
    title: `Pull request ${number}`,
    state,
    retryable: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function render(node: Parameters<Root["render"]>[0]) {
  act(() => root!.render(node));
  return container!;
}

function rowOf(el: HTMLElement, number: number): HTMLElement {
  const row = el.querySelector<HTMLElement>(
    `[data-list-row-id="pa#forgejo#acme/pa#${number}"]`,
  );
  if (!row) throw new Error(`no row for #${number}`);
  return row;
}

const NOOP = () => {};

describe("the row under a Start review job", () => {
  function rows() {
    const retried: string[] = [];
    const sessions: string[] = [];
    const reviewed: number[] = [];
    const opened: number[] = [];
    const el = render(
      <PullRequestBrowser
        inventory={ready([
          pr(1),
          pr(2),
          pr(3),
          pr(4),
          pr(5),
          { ...pr(6), ci: { state: "failure", total: 1 } },
          pr(7),
        ])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={(target) => opened.push(target.number)}
        onReview={(item) => reviewed.push(item.number)}
        density="tight"
        reviewJobs={[
          job(1, "queued"),
          job(2, "preparing"),
          job(3, "started", { sessionId: "s-1" }),
          job(4, "failed", {
            reason:
              "The provider answered 529 Overloaded. Retry sends it to the same session.",
          }),
          job(5, "refused", {
            reason: "#5 was closed before its review started.",
            retryable: false,
          }),
          job(6, "starting"),
          // An older head's outcome is history.
          job(7, "failed", { headSha: "b".repeat(40) }),
        ]}
        onRetryReviewJob={(id) => retried.push(id)}
        onOpenSession={(id) => sessions.push(id)}
      />,
    );
    return { el, retried, sessions, reviewed, opened };
  }
  const line = (el: HTMLElement, number: number) =>
    rowOf(el, number).querySelector("[data-pull-request-turn-line]")
      ?.textContent;
  const buttons = (el: HTMLElement, number: number) => [
    ...rowOf(el, number).querySelectorAll<HTMLButtonElement>("button"),
  ];

  it("replaces the line with the job's stage, busy only in flight", () => {
    const { el } = rows();
    expect(line(el, 1)).toBe("Review queued");
    expect(line(el, 2)).toBe("Preparing review checkout");
    expect(line(el, 6)).toBe("Starting review session");
    expect(line(el, 3)).toBe("Review session started");
    expect(line(el, 4)).toBe(
      "Review failed · The provider answered 529 Overloaded",
    );
    expect(line(el, 5)).toBe(
      "Review failed · #5 was closed before its review started",
    );
    expect(line(el, 7)).toBe("Review requested");
    // The whole reason is the line's tooltip.
    expect(
      rowOf(el, 4)
        .querySelector("[data-pull-request-turn-line]")
        ?.getAttribute("title"),
    ).toBe(
      "Review failed · The provider answered 529 Overloaded. Retry sends it to the same session.",
    );
    const busy = (number: number) =>
      rowOf(el, number).querySelector('[data-slot="spinner"], .animate-spin');
    expect(busy(1)).not.toBeNull();
    expect(busy(2)).not.toBeNull();
    expect(busy(3)).toBeNull();
    expect(busy(4)).toBeNull();
  });

  it("keeps the group and the blocker, and adds no chip of its own", () => {
    const { el } = rows();
    for (const number of [1, 2, 3, 4, 5, 6, 7])
      expect(rowOf(el, number).dataset["pullRequestTurn"]).toBe("your-turn");
    expect(rowOf(el, 6).textContent).toContain("CI failed");
    // The job speaks in the line, never as a chip: the only chip is the
    // blocker.
    const chips = (number: number) =>
      [...rowOf(el, number).querySelectorAll(".group\\/badge")].map(
        (chip) => chip.textContent,
      );
    expect(chips(1)).toEqual([]);
    expect(chips(4)).toEqual([]);
    expect(chips(6)).toEqual(["CI failed"]);
  });

  it("offers exactly one action, the job's where it speaks", () => {
    const { el } = rows();
    const labels = (number: number) =>
      buttons(el, number).map((button) => button.getAttribute("aria-label"));
    expect(labels(1)).toEqual(["Open #1"]);
    expect(labels(6)).toEqual(["Open #6"]);
    expect(labels(3)).toEqual(["Open review #3"]);
    expect(labels(4)).toEqual(["Retry review of #4"]);
    // A retry cannot help: the turn's own action.
    expect(labels(5)).toEqual(["Review #5"]);
    expect(labels(7)).toEqual(["Review #7"]);
  });

  it("acts without opening the row, and never navigates to a session by itself", () => {
    const { el, retried, sessions, reviewed, opened } = rows();
    expect(sessions).toEqual([]);
    act(() => buttons(el, 4)[0]!.click());
    expect(retried).toEqual(["job-4-failed"]);
    act(() => buttons(el, 3)[0]!.click());
    expect(sessions).toEqual(["s-1"]);
    act(() => buttons(el, 5)[0]!.click());
    expect(reviewed).toEqual([5]);
    expect(opened).toEqual([]);
    // Open is the detail page, which shows the progress.
    act(() => buttons(el, 1)[0]!.click());
    expect(opened).toEqual([1]);
  });

  it("speaks for the newest job of a pull request, and only for its head", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([pr(1)])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        reviewJobs={[
          job(1, "queued", { id: "old", createdAt: 1 }),
          job(1, "failed", {
            id: "new",
            createdAt: 2,
            headSha: "b".repeat(40),
          }),
        ]}
      />,
    );
    // The newest job is for another head, so the row is the turn's again.
    expect(line(el, 1)).toBe("Review requested");
  });
});

describe("the detail page's job note", () => {
  it("shows a job in flight as status, a started one with its session", () => {
    const opened: string[] = [];
    let el = render(
      <PullRequestReviewJobNote
        job={job(1, "preparing")}
        onRetry={NOOP}
        onOpenSession={(id) => opened.push(id)}
      />,
    );
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      "Preparing the checkout at aaaaaaa",
    );
    expect(el.textContent).not.toContain("Retry");

    el = render(
      <PullRequestReviewJobNote
        job={job(1, "started", { sessionId: "s-9" })}
        onRetry={NOOP}
        onOpenSession={(id) => opened.push(id)}
      />,
    );
    expect(el.textContent).toContain("Review of aaaaaaa started.");
    const open = [...el.querySelectorAll("button")].find((button) =>
      /Open session/.test(button.textContent ?? ""),
    )!;
    act(() => open.click());
    expect(opened).toEqual(["s-9"]);
  });

  it("states a failure with the server's reason and Retry, and no Retry where it could not help", () => {
    const retried: string[] = [];
    let el = render(
      <PullRequestReviewJobNote
        job={job(1, "failed", {
          reason: "The provider answered 529. Retry sends it again.",
          sessionId: "s-2",
        })}
        onRetry={(id) => retried.push(id)}
        onOpenSession={NOOP}
      />,
    );
    expect(el.textContent).toContain("The provider answered 529.");
    expect(el.textContent).toContain("Open session");
    const retry = [...el.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    )!;
    act(() => retry.click());
    expect(retried).toEqual(["job-1-failed"]);

    el = render(
      <PullRequestReviewJobNote
        job={job(1, "failed", {
          reason: "A session may exist that this job never learned of.",
          retryable: false,
        })}
        onRetry={NOOP}
        onOpenSession={NOOP}
      />,
    );
    expect(el.textContent).toContain("never learned of");
    expect(
      [...el.querySelectorAll("button")].some(
        (button) => button.textContent === "Retry",
      ),
    ).toBe(false);
  });
});

describe("the job model", () => {
  it("keys each pull request's newest job by its row id", () => {
    const map = latestReviewJobs([
      job(1, "failed", { id: "a", createdAt: 1 }),
      job(1, "started", { id: "b", createdAt: 5 }),
      job(2, "queued", { id: "c", createdAt: 3 }),
    ]);
    expect(map.get("pa#forgejo#acme/pa#1")?.id).toBe("b");
    expect(map.get("pa#forgejo#acme/pa#2")?.id).toBe("c");
  });

  it("covers the head only while in flight or started for that head", () => {
    expect(reviewJobCoversHead(job(1, "queued"), HEAD)).toBe(true);
    expect(reviewJobCoversHead(job(1, "started"), HEAD.toUpperCase())).toBe(
      true,
    );
    expect(reviewJobCoversHead(job(1, "failed"), HEAD)).toBe(false);
    expect(reviewJobCoversHead(job(1, "queued"), "b".repeat(40))).toBe(false);
    expect(reviewJobCoversHead(undefined, HEAD)).toBe(false);
  });

  it("owes a notice only for a job this browser saw in flight that settled", () => {
    // First sight (a reload's snapshot): nothing arrived, nothing to say.
    expect(reviewJobArrivalNotice(undefined, job(1, "started"))).toBe(
      undefined,
    );
    expect(
      reviewJobArrivalNotice(job(1, "started"), job(1, "started")),
    ).toBeUndefined();
    expect(
      reviewJobArrivalNotice(job(1, "preparing"), job(1, "starting")),
    ).toBeUndefined();
    expect(
      reviewJobArrivalNotice(
        job(1, "starting"),
        job(1, "started", { sessionId: "s-1" }),
      ),
    ).toEqual({
      message: "Review of #1 Pull request 1 started.",
      tone: "success",
      sessionId: "s-1",
    });
    expect(
      reviewJobArrivalNotice(
        job(1, "preparing"),
        job(1, "refused", { reason: "dirty" }),
      ),
    ).toEqual({
      message: "Review of #1 Pull request 1 was refused: dirty",
      tone: "error",
    });
  });

  it("announces a settlement once, whether it arrives as an event or again in a snapshot", () => {
    const heard: ReviewJobSettled[] = [];
    const stop = onReviewJobSettled((settled) => heard.push(settled));
    try {
      const before = [job(7, "starting", { id: "job-7", updatedAt: 10 })];
      const after = job(7, "started", {
        id: "job-7",
        updatedAt: 11,
        sessionId: "s-7",
      });
      reviewJobsArrived(before, [after]);
      // The same settlement again, before the replica caught up.
      reviewJobsArrived(before, [after]);
      expect(heard.map((settled) => settled.job.id)).toEqual(["job-7"]);
    } finally {
      stop();
    }
  });
});
