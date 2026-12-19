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
 * Where a Start review job stands, as the user reads it: the row's signal
 * (and Retry), the detail page's note, and the toast a job owes on arrival.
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

describe("the row's Start review signal", () => {
  it("states each job's state and offers Retry only where it may help", () => {
    const retried: string[] = [];
    const el = render(
      <PullRequestBrowser
        inventory={ready([pr(1), pr(2), pr(3), pr(4), pr(5)])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        reviewJobs={[
          job(1, "queued"),
          job(2, "preparing"),
          job(3, "started", { sessionId: "s-1" }),
          job(4, "failed", { reason: "The provider answered 529." }),
          job(5, "refused", {
            reason: "#5 was closed before its review started.",
            retryable: false,
          }),
        ]}
        onRetryReviewJob={(id) => retried.push(id)}
      />,
    );
    expect(rowOf(el, 1).textContent).toContain("Review queued");
    expect(rowOf(el, 2).textContent).toContain("Preparing review");
    expect(rowOf(el, 3).textContent).toContain("Review started");
    expect(rowOf(el, 4).textContent).toContain("Review failed");
    // The reason rides the signal's title; the page states it as text.
    expect(
      rowOf(el, 4).querySelector('[title="The provider answered 529."]'),
    ).not.toBeNull();

    const retry = (number: number) =>
      rowOf(el, number).querySelector<HTMLButtonElement>(
        `button[aria-label="Retry review of #${number}"]`,
      );
    expect(retry(1)).toBeNull();
    expect(retry(3)).toBeNull();
    // Not retryable: the server said running it again cannot help.
    expect(retry(5)).toBeNull();
    act(() => retry(4)!.click());
    expect(retried).toEqual(["job-4-failed"]);
  });

  it("speaks for the newest job of a pull request", () => {
    const el = render(
      <PullRequestBrowser
        inventory={ready([pr(1)])}
        onReload={NOOP}
        projects={PROJECTS}
        onOpen={NOOP}
        density="tight"
        reviewJobs={[
          job(1, "failed", { id: "old", createdAt: 1 }),
          job(1, "queued", {
            id: "new",
            createdAt: 2,
            headSha: "b".repeat(40),
          }),
        ]}
      />,
    );
    expect(rowOf(el, 1).textContent).toContain("Review queued");
    expect(rowOf(el, 1).textContent).not.toContain("Review failed");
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
