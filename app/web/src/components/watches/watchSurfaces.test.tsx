// @vitest-environment jsdom
/**
 * The Watches page, a Watch's detail and the session header chip as rendered
 * (`docs/watches.md`, Web): cross-session controls without opening the
 * session, the Current/Ended filter, the detail read held while open, the
 * pending-match lock on prompt and run, a versioned save, an in-place refusal
 * with a way back to the current settings, and not-found.
 *   cd app/web && pnpm exec vitest run src/components/watches/watchSurfaces.test.tsx
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchDetail, WatchSummary } from "@assistant/shared/watches";
import type { UIState } from "../../hooks/useAssistant.ts";
import { failed, loading, ready, type LoadState } from "../../lib/loadState.ts";
import { DialogProvider } from "../common/dialogs.tsx";
import { WatchDetailPage } from "./WatchDetailPage.tsx";
import { WatchesPage } from "./WatchesPage.tsx";
import { WatchHeaderChip } from "./WatchHeaderChip.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let nextRequest = 0;
const changeWatch = vi.fn(() => `request-${++nextRequest}`);
const claimWatchControls = vi.fn();
const loadWatchDetail = vi.fn();
const releaseWatchDetail = vi.fn();
const onOpen = vi.fn();
const onRetry = vi.fn();
const actions = {
  changeWatch,
  claimWatchControls,
  loadWatchDetail,
  releaseWatchDetail,
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  nextRequest = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function summary(
  partial: Partial<WatchSummary> & { id: string },
): WatchSummary {
  return {
    sessionId: "session-1",
    name: `Watch ${partial.id}`,
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
    },
    frequency: "once",
    state: "active",
    lastCheckedAtMs: 1_800_000_000_000,
    ...partial,
  };
}

function detailOf(id: string, partial: Partial<WatchDetail> = {}): WatchDetail {
  return {
    id,
    version: 2,
    name: "QA reply",
    frequency: "once",
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
      authorAccountId: "qa-account",
      start: { kind: "afterComment", commentId: "11" },
    },
    prompt: "Assess the reply.",
    history: [],
    ...partial,
  };
}

const slack = {
  kind: "slackThreadReply",
  channelId: "C123",
  threadTs: "1717426730.000001",
} as const;
const slackMatch = {
  id: "slack-batch",
  count: 1,
  matchedAtMs: 42,
  replies: [{ ...slack, ts: "1717426730.000002", userId: "U123" }],
};
const slackReplyHref =
  "https://app.slack.com/archives/C123/p1717426730000002?thread_ts=1717426730.000001&cid=C123";

const github = {
  kind: "githubPullRequestState",
  repo: "acme/web",
  number: 7,
} as const;
const githubRef = { ...github, event: "closed", current: false } as const;
const githubMatch = {
  id: "github-batch",
  count: 1,
  matchedAtMs: 42,
  pullRequest: githubRef,
};
const githubHref = "https://github.com/acme/web/pull/7";

const ciSha = "0123456789abcdef0123456789abcdef01234567";
const ciFollow = { kind: "githubCi", repo: "acme/web", number: 7 } as const;
const ciPinned = { kind: "githubCi", repo: "acme/web", sha: ciSha } as const;
const ciRef = {
  kind: "githubCi",
  repo: "acme/web",
  number: 7,
  sha: ciSha,
  event: "failed",
  outcome: "failing",
  current: false,
} as const;
const ciMatch = { id: "ci-batch", count: 1, matchedAtMs: 42, ci: ciRef };
const ciCommitHref = `https://github.com/acme/web/commit/${ciSha}`;

const reviewSource = {
  kind: "githubPullRequestReview",
  repo: "acme/web",
  number: 7,
} as const;
const reviewRef = (
  reviewId: number,
  verdict: "approved" | "changesRequested" | "commented",
) =>
  ({
    ...reviewSource,
    reviewId,
    verdict,
    submittedAtMs: 1_700_000_000_000,
  }) as const;
const reviewMatch = {
  id: "review-batch",
  count: 4,
  matchedAtMs: 42,
  reviews: [
    reviewRef(8, "commented"),
    reviewRef(9, "changesRequested"),
    reviewRef(3_520_011_234, "approved"),
  ],
};
const reviewHref = (id: number) =>
  `https://github.com/acme/web/pull/7#pullrequestreview-${id}`;

const threadSource = {
  kind: "githubReviewThreadReply",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
} as const;
const threadRef = (replyId: number) =>
  ({
    ...threadSource,
    replyId,
    createdAtMs: 1_700_000_000_000,
  }) as const;
const threadMatch = {
  id: "thread-batch",
  count: 4,
  matchedAtMs: 42,
  threadReplies: [threadRef(8), threadRef(9), threadRef(3_520_011_234)],
};
const threadHref = (id: number) =>
  `https://github.com/acme/web/pull/7#discussion_r${id}`;

const resolutionSource = {
  kind: "githubReviewThreadResolved",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
} as const;
const resolutionMatch = {
  id: "resolution-batch",
  count: 1,
  matchedAtMs: 42,
  threadResolution: resolutionSource,
};

const commentSource = {
  kind: "githubPullRequestComment",
  repo: "acme/web",
  number: 7,
} as const;
const commentRef = (commentId: number, createdAtMs: number) => ({
  ...commentSource,
  commentId,
  createdAtMs,
});
const commentMatch = {
  id: "comment-batch",
  count: 5,
  matchedAtMs: 42,
  prComments: [
    commentRef(103, 1_000),
    commentRef(104, 2_000),
    commentRef(3_520_011_234, 3_000),
  ],
};
const commentHref = (id: number) =>
  `https://github.com/acme/web/pull/7#issuecomment-${id}`;

const issueSource = {
  kind: "githubIssueState",
  repo: "acme/web",
  number: 26_242,
} as const;
const issueRef = {
  ...issueSource,
  event: "closed",
  current: false,
} as const;
const issueMatch = {
  id: "issue-batch",
  count: 1,
  matchedAtMs: 42,
  issue: issueRef,
};

const issueCommentSource = {
  kind: "githubIssueComment",
  repo: "acme/web",
  number: 26_242,
} as const;
const issueCommentRef = (commentId: number, createdAtMs: number) => ({
  ...issueCommentSource,
  commentId,
  createdAtMs,
});
const issueCommentMatch = {
  id: "issue-comment-batch",
  count: 4,
  matchedAtMs: 42,
  issueComments: [
    issueCommentRef(201, 1_000),
    issueCommentRef(202, 2_000),
    issueCommentRef(3_520_011_299, 3_000),
  ],
};
const issueCommentHref = (id: number) =>
  `https://github.com/acme/web/issues/26242#issuecomment-${id}`;
const issueHref = "https://github.com/acme/web/issues/26242";

const requestSource = {
  kind: "githubReviewRequest",
  repo: "acme/web",
} as const;
const requestRef = (numbers: number[], current = false) => ({
  kind: "githubReviewRequest" as const,
  repo: "acme/web",
  recipient: "teams" as const,
  numbers,
  current,
});
const requestMatch = {
  id: "review-request-batch",
  count: 5,
  matchedAtMs: 42,
  reviewRequests: requestRef([2, 5, 6, 9, 11]),
};
const pullHref = (n: number) => `https://github.com/acme/web/pull/${n}`;

const runSource = {
  kind: "githubActionsRun",
  repo: "acme/web",
  runId: 51288089270,
} as const;
const runRef = {
  kind: "githubActionsRun",
  repo: "acme/web",
  runId: 51288089270,
  attempt: 1,
  conclusion: "failure",
  current: false,
} as const;
const runMatch = {
  id: "run-batch",
  count: 1,
  matchedAtMs: 42,
  actionsRun: runRef,
};
const runHref = "https://github.com/acme/web/actions/runs/51288089270";

const workflowSource = {
  kind: "githubActionsWorkflow",
  repo: "acme/web",
  workflowFile: "deploy.yml",
  event: "failures",
} as const;
const workflowRun = (runNumber: number, conclusion = "failure", attempt = 1) =>
  ({
    runNumber,
    runId: 9_000_000_000 + runNumber,
    attempt,
    conclusion,
  }) as const;
const workflowMatch = {
  id: "workflow-batch",
  count: 5,
  matchedAtMs: 42,
  actionsWorkflow: {
    kind: "githubActionsWorkflow",
    repo: "acme/web",
    workflowFile: "deploy.yml",
    event: "failures",
    runs: [workflowRun(9, "timed_out", 2), workflowRun(8), workflowRun(7)],
  },
};
const workflowRunHref = (n: number) =>
  `https://github.com/acme/web/actions/runs/${9_000_000_000 + n}`;
const workflowHref = "https://github.com/acme/web/actions/workflows/deploy.yml";

const gmailSource = {
  kind: "gmailThreadReply",
  threadId: "18c2f0a1b2c3d4e5",
} as const;
const gmailMatch = {
  id: "gmail-batch",
  count: 3,
  matchedAtMs: 42,
  gmailThread: { kind: "gmailThreadReply", threadId: "18c2f0a1b2c3d4e5" },
};

const text = () => document.body.textContent ?? "";

function buttonNamed(name: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll("button")].find(
    (element) =>
      element.getAttribute("aria-label") === name ||
      element.textContent?.trim() === name,
  );
  if (!button) throw new Error(`No button named ${name}`);
  return button;
}

function field<T extends HTMLElement>(label: string): T {
  const found = [...document.body.querySelectorAll("label")].find(
    (element) => element.textContent?.trim() === label,
  );
  const target = found && document.getElementById(found.htmlFor);
  if (!target) throw new Error(`No field labelled ${label}`);
  return target as T;
}

function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(element),
    "value",
  )!.set!;
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      }),
    );
  });
}

describe("the Watches page", () => {
  function renderPage(
    watches: WatchSummary[] | undefined,
    mutations: UIState["watchMutations"] = {},
  ) {
    act(() =>
      root.render(
        <DialogProvider>
          <WatchesPage
            watches={watches ?? []}
            answered={watches !== undefined}
            listError={null}
            onRetry={onRetry}
            connected
            mutations={mutations}
            actions={actions}
            onOpen={onOpen}
          />
        </DialogProvider>,
      ),
    );
  }

  it("identifies a Slack Watch and links to the matched reply", () => {
    renderPage([summary({ id: "w1", source: slack, lastMatch: slackMatch })]);
    expect(text()).toContain("Slack thread");
    expect(
      container.querySelector(`a[href="${slackReplyHref}"]`)?.textContent,
    ).toBe("Reply 1");
  });

  it("identifies a GitHub Watch, links its pull request change and says a merge ended it", () => {
    renderPage([
      summary({ id: "w1", source: github, lastMatch: githubMatch }),
      summary({
        id: "w2",
        source: github,
        state: "completed",
        endedBy: "pullRequestMerged",
      }),
    ]);
    expect(text()).toContain("acme/web#7");
    expect(
      [...container.querySelectorAll(`a[href="${githubHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toContain("Closed without merging");
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request merged, so this Watch ended without a match.",
    );
  });

  it("drops a malformed or unknown pull request ref instead of linking it", () => {
    const refs = [
      { ...githubRef, repo: "acme/web/extra" },
      { ...githubRef, number: 0 },
      { ...githubRef, event: "edited" },
      { ...githubRef, kind: "jiraComment" },
      // An imported event must be the string itself, never coerced to one.
      { ...githubRef, event: { toString: 0 } },
      { ...githubRef, event: ["closed"] },
      { ...githubRef, event: ["conflict"], headSha: "b".repeat(40) },
      null,
    ];
    for (const pullRequest of refs) {
      renderPage([
        summary({
          id: "w1",
          source: github,
          lastMatch: {
            ...githubMatch,
            pullRequest: pullRequest as unknown as typeof githubRef,
          },
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.startsWith("https://github.com/"),
        ),
      ).toEqual([]);
    }
  });

  it("links a head change's two commits and a conflict's head, and says a close ended it", () => {
    const headA = "a".repeat(40);
    const headB = "b".repeat(40);
    renderPage([
      summary({
        id: "w1",
        source: github,
        lastMatch: {
          ...githubMatch,
          pullRequest: {
            ...github,
            event: "headChanged",
            current: false,
            previousHeadSha: headA,
            headSha: headB,
          },
        },
      }),
      summary({
        id: "w2",
        source: github,
        lastMatch: {
          ...githubMatch,
          pullRequest: {
            ...github,
            event: "conflict",
            current: false,
            headSha: headB,
          },
        },
      }),
      summary({
        id: "w3",
        source: github,
        state: "completed",
        endedBy: "pullRequestClosed",
      }),
    ]);
    const linkText = (href: string) =>
      [...container.querySelectorAll(`a[href="${href}"]`)].map(
        (link) => link.textContent,
      );
    expect(linkText(githubHref)).toEqual(
      expect.arrayContaining(["Head commit changed", "Merge conflict"]),
    );
    expect(linkText(`https://github.com/acme/web/commit/${headA}`)).toEqual([
      headA.slice(0, 12),
    ]);
    expect(linkText(`https://github.com/acme/web/commit/${headB}`)).toEqual([
      headB.slice(0, 12),
      headB.slice(0, 12),
    ]);
    expect(
      container
        .querySelector(`a[href="https://github.com/acme/web/commit/${headB}"]`)
        ?.getAttribute("title"),
    ).toBe(headB);
    expect(text()).toContain("→");
    expect(text()).toContain("at " + headB.slice(0, 12));
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request closed without merging, so this Watch ended without a match.",
    );
  });

  it("drops an imported head change or conflict ref with a malformed commit instead of linking it", () => {
    const head = "c".repeat(40);
    const refs = [
      { event: "headChanged", headSha: head },
      { event: "headChanged", headSha: head, previousHeadSha: "abc" },
      {
        event: "headChanged",
        headSha: head.toUpperCase(),
        previousHeadSha: head,
      },
      { event: "headChanged", headSha: 7, previousHeadSha: head },
      { event: "conflict" },
      { event: "conflict", headSha: `${head}/../x` },
      { event: "conflict", headSha: head, repo: "acme/web/extra" },
    ];
    for (const ref of refs) {
      renderPage([
        summary({
          id: "w1",
          source: github,
          lastMatch: {
            ...githubMatch,
            pullRequest: {
              ...github,
              current: false,
              ...ref,
            } as unknown as typeof githubRef,
          },
        }),
      ]);
      expect(text()).toContain("acme/web#7");
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.startsWith("https://github.com/"),
        ),
      ).toEqual([]);
    }
  });

  it("identifies a CI Watch, links the observed commit and its pull request, and says a close ended it", () => {
    renderPage([
      summary({ id: "w1", source: ciFollow, lastMatch: ciMatch }),
      summary({ id: "w2", source: ciPinned }),
      summary({
        id: "w3",
        source: ciFollow,
        state: "completed",
        endedBy: "pullRequestClosed",
      }),
    ]);
    expect(text()).toContain("CI acme/web#7");
    expect(text()).toContain("CI acme/web@0123456789ab");
    const commit = container.querySelector(`a[href="${ciCommitHref}"]`);
    expect(commit?.textContent).toBe(
      "Failed while other checks still ran at 0123456789ab",
    );
    expect(commit?.getAttribute("title")).toBe(ciSha);
    expect(
      [...container.querySelectorAll(`a[href="${githubHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toContain("#7");
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request closed without merging, so this Watch ended without a match.",
    );
  });

  it("identifies a review Watch, links each matched review by its anchor with the verdict first seen, and says the final check ended it", () => {
    renderPage([
      summary({ id: "w1", source: reviewSource, lastMatch: reviewMatch }),
      summary({
        id: "w2",
        source: reviewSource,
        state: "completed",
        endedBy: "pullRequestMerged",
      }),
    ]);
    expect(text()).toContain("Reviews acme/web#7");
    expect(
      [8, 9, 3_520_011_234].map(
        (id) =>
          container.querySelector(`a[href="${reviewHref(id)}"]`)?.textContent,
      ),
    ).toEqual(["Reviewed", "Changes requested", "Approved"]);
    expect(
      container
        .querySelector(`a[href="${reviewHref(8)}"]`)
        ?.getAttribute("title"),
    ).toMatch(/^Submitted /);
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request merged and its final review check found no match, so this Watch ended.",
    );
    expect(text()).not.toContain("ended without a match");
  });

  it("identifies a discussion Watch, links each matched reply by its anchor and says the final check ended it", () => {
    renderPage([
      summary({ id: "w1", source: threadSource, lastMatch: threadMatch }),
      summary({
        id: "w2",
        source: threadSource,
        state: "completed",
        endedBy: "pullRequestClosed",
      }),
    ]);
    expect(text()).toContain("Discussion acme/web#7, comment 51");
    expect(
      [8, 9, 3_520_011_234].map((id) =>
        container
          .querySelector(`a[href="${threadHref(id)}"]`)
          ?.textContent?.startsWith("Reply, "),
      ),
    ).toEqual([true, true, true]);
    expect(
      container
        .querySelector(`a[href="${threadHref(8)}"]`)
        ?.getAttribute("title"),
    ).toMatch(/^Created /);
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request closed without merging and its final check found no new reply, so this Watch ended.",
    );
  });

  it("identifies a discussion resolution Watch, links its original comment and says the final check ended it", () => {
    renderPage([
      summary({
        id: "w1",
        source: resolutionSource,
        lastMatch: resolutionMatch,
      }),
      summary({
        id: "w2",
        source: resolutionSource,
        state: "completed",
        endedBy: "pullRequestMerged",
      }),
    ]);
    expect(text()).toContain("Resolution of acme/web#7, comment 51");
    expect(
      container.querySelector(`a[href="${threadHref(51)}"]`)?.textContent,
    ).toBe("Discussion resolved");
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "didn’t see the discussion become resolved, so this Watch ended.",
    );
  });

  it("identifies a pull request comment Watch, links each kept comment and says the final check ended it", () => {
    renderPage([
      summary({ id: "w1", source: commentSource, lastMatch: commentMatch }),
      summary({
        id: "w2",
        source: commentSource,
        state: "completed",
        endedBy: "pullRequestClosed",
      }),
    ]);
    expect(text()).toContain("Comments on acme/web#7");
    for (const id of [103, 104, 3_520_011_234])
      expect(
        container
          .querySelector(`a[href="${commentHref(id)}"]`)
          ?.textContent?.startsWith("Comment, "),
      ).toBe(true);
    act(() => buttonNamed("Ended").click());
    expect(text()).toContain(
      "The pull request closed without merging and its final check found no new comment that counts, so this Watch ended.",
    );
  });

  it("drops a malformed, miscounted, mixed or self-contradicting comment batch instead of linking it", () => {
    for (const lastMatch of [
      { ...commentMatch, count: 2 },
      { ...commentMatch, count: 1001 },
      {
        ...commentMatch,
        prComments: [{ ...commentRef(103, 1_000), commentId: 0 }],
        count: 1,
      },
      {
        ...commentMatch,
        prComments: [
          { ...commentRef(103, 1_000), url: "https://untrusted.test" },
        ],
        count: 1,
      },
      {
        ...commentMatch,
        prComments: [
          commentRef(103, 1_000),
          { ...commentRef(104, 2_000), repo: "acme/api" },
        ],
        count: 2,
      },
      { ...commentMatch, threadReplies: [threadRef(9)] },
      { ...commentMatch, prComments: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: commentSource,
          lastMatch: lastMatch as unknown as typeof commentMatch,
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.includes("#issuecomment-"),
        ),
      ).toEqual([]);
    }
  });

  it("identifies an issue Watch and links its closed, reopened and already-closed matches to the issue", () => {
    renderPage([
      summary({ id: "w1", source: issueSource, lastMatch: issueMatch }),
      summary({
        id: "w2",
        source: issueSource,
        lastMatch: {
          ...issueMatch,
          issue: { ...issueRef, event: "reopened" },
        },
      }),
      summary({
        id: "w3",
        source: issueSource,
        lastMatch: { ...issueMatch, issue: { ...issueRef, current: true } },
      }),
    ]);
    expect(text()).toContain("Issue acme/web#26242");
    expect(
      [...container.querySelectorAll(`a[href="${issueHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toEqual(["Closed", "Reopened", "Already closed when the Watch started"]);
  });

  it("identifies a review request Watch and links its first three pull requests with how many more", () => {
    renderPage([
      summary({ id: "w1", source: requestSource, lastMatch: requestMatch }),
    ]);
    expect(text()).toContain("Review requests in acme/web");
    for (const n of [2, 5, 6])
      expect(
        container.querySelector(`a[href="${pullHref(n)}"]`)?.textContent,
      ).toBe(`#${n}`);
    for (const n of [9, 11])
      expect(container.querySelector(`a[href="${pullHref(n)}"]`)).toBeNull();
    expect(text()).toContain("and 2 more");
  });

  it("drops a malformed, miscounted or mixed review request match instead of linking it", () => {
    for (const lastMatch of [
      { ...requestMatch, count: 2 },
      { ...requestMatch, reviewRequests: requestRef([5, 2]), count: 2 },
      { ...requestMatch, reviewRequests: requestRef([0]), count: 1 },
      {
        ...requestMatch,
        reviewRequests: { ...requestRef([2]), url: "https://untrusted.test" },
        count: 1,
      },
      { ...requestMatch, issue: issueRef },
      { ...requestMatch, issueComments: [issueCommentRef(201, 1_000)] },
      { ...requestMatch, reviewRequests: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: requestSource,
          lastMatch: lastMatch as unknown as typeof requestMatch,
        }),
      ]);
      expect(container.querySelector('a[href*="/pull/"]')).toBeNull();
    }
  });

  it("identifies an Actions run Watch and links the run page with its conclusion, a rerun's attempt and an already finished run", () => {
    renderPage([
      summary({ id: "w1", source: runSource, lastMatch: runMatch }),
      summary({
        id: "w2",
        source: runSource,
        lastMatch: {
          ...runMatch,
          actionsRun: { ...runRef, attempt: 3, conclusion: "success" },
        },
      }),
      summary({
        id: "w3",
        source: runSource,
        lastMatch: {
          ...runMatch,
          actionsRun: { ...runRef, conclusion: "unavailable", current: true },
        },
      }),
    ]);
    expect(text()).toContain("Actions run 51288089270 in acme/web");
    expect(
      [...container.querySelectorAll(`a[href="${runHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toEqual([
      "Failed",
      "Succeeded, attempt 3",
      "Finished with no conclusion (finished when the Watch started)",
    ]);
  });

  it("identifies a workflow Watch and links at most three matched runs, highest first, with how many more", () => {
    renderPage([
      summary({
        id: "w1",
        source: workflowSource,
        frequency: "continuous",
        lastMatch: workflowMatch as unknown as typeof runMatch,
      }),
    ]);
    expect(text()).toContain("Workflow deploy.yml in acme/web");
    expect(
      [...container.querySelectorAll('a[href*="/actions/runs/"]')].map(
        (link) => [link.getAttribute("href"), link.textContent],
      ),
    ).toEqual([
      [workflowRunHref(9), "Run #9: Timed out, attempt 2"],
      [workflowRunHref(8), "Run #8: Failed"],
      [workflowRunHref(7), "Run #7: Failed"],
    ]);
    expect(text()).toContain("and 2 more");
  });

  it("drops a malformed, miscounted or mixed workflow match instead of linking it", () => {
    const ref = workflowMatch.actionsWorkflow;
    for (const lastMatch of [
      { ...workflowMatch, count: 2 },
      { ...workflowMatch, count: 1_001 },
      {
        ...workflowMatch,
        actionsWorkflow: { ...ref, runs: [...ref.runs].reverse() },
      },
      {
        ...workflowMatch,
        actionsWorkflow: {
          ...ref,
          runs: [workflowRun(9, "success"), workflowRun(8), workflowRun(7)],
        },
      },
      {
        ...workflowMatch,
        actionsWorkflow: { ...ref, url: "https://untrusted.test" },
      },
      { ...workflowMatch, actionsWorkflow: { ...ref, workflowFile: "../x" } },
      { ...workflowMatch, actionsRun: runRef },
      { ...workflowMatch, actionsWorkflow: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: workflowSource,
          frequency: "continuous",
          lastMatch: lastMatch as unknown as typeof runMatch,
        }),
      ]);
      expect(container.querySelector('a[href*="/actions/runs/"]')).toBeNull();
      expect(text()).not.toContain("Run #");
    }
  });

  it("identifies a Gmail Watch by its thread and shows its last match as a count, never a link, sender or message", () => {
    renderPage([
      summary({
        id: "w1",
        source: gmailSource,
        frequency: "continuous",
        lastMatch: gmailMatch as unknown as typeof runMatch,
      }),
    ]);
    expect(text()).toContain("Gmail thread 18c2f0a1b2c3d4e5");
    expect(text()).toContain("3 new messages");
    expect(container.querySelector('a[href*="mail.google"]')).toBeNull();
    for (const lastMatch of [
      { ...gmailMatch, count: 0 },
      { ...gmailMatch, count: 1_001 },
      {
        ...gmailMatch,
        gmailThread: {
          ...gmailMatch.gmailThread,
          senderEmail: "qa@example.com",
        },
      },
      {
        ...gmailMatch,
        gmailThread: { kind: "gmailThreadReply", threadId: "x y" },
      },
      { ...gmailMatch, actionsRun: runRef },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: gmailSource,
          frequency: "continuous",
          lastMatch: lastMatch as unknown as typeof runMatch,
        }),
      ]);
      expect(text()).not.toContain("new message");
      expect(text()).not.toContain("qa@example.com");
    }
  });

  it("drops a malformed, miscounted or mixed run match instead of linking it", () => {
    for (const lastMatch of [
      { ...runMatch, count: 2 },
      { ...runMatch, actionsRun: { ...runRef, attempt: 0 } },
      { ...runMatch, actionsRun: { ...runRef, conclusion: "in_progress" } },
      { ...runMatch, actionsRun: { ...runRef, runId: "51288089270" } },
      { ...runMatch, actionsRun: { ...runRef, repo: "acme" } },
      {
        ...runMatch,
        actionsRun: { ...runRef, url: "https://untrusted.test" },
      },
      { ...runMatch, issue: issueRef },
      { ...runMatch, reviewRequests: requestRef([2]) },
      { ...runMatch, actionsRun: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: runSource,
          lastMatch: lastMatch as unknown as typeof runMatch,
        }),
      ]);
      expect(container.querySelector('a[href*="/actions/runs/"]')).toBeNull();
      expect(text()).not.toContain("Failed");
    }
  });

  it("identifies an issue comment Watch and links each kept comment on the issue page, never the pull request page", () => {
    renderPage([
      summary({
        id: "w1",
        source: issueCommentSource,
        lastMatch: issueCommentMatch,
      }),
    ]);
    expect(text()).toContain("Comments on issue acme/web#26242");
    for (const id of [201, 202, 3_520_011_299])
      expect(
        container
          .querySelector(`a[href="${issueCommentHref(id)}"]`)
          ?.textContent?.startsWith("Comment, "),
      ).toBe(true);
    expect(container.querySelector('a[href*="/pull/"]')).toBeNull();
  });

  it("drops a malformed, miscounted or mixed issue comment batch instead of linking it", () => {
    for (const lastMatch of [
      { ...issueCommentMatch, count: 2 },
      {
        ...issueCommentMatch,
        issueComments: [{ ...issueCommentRef(201, 1_000), commentId: 0 }],
        count: 1,
      },
      {
        ...issueCommentMatch,
        issueComments: [
          { ...issueCommentRef(201, 1_000), kind: "githubPullRequestComment" },
        ],
        count: 1,
      },
      {
        ...issueCommentMatch,
        issueComments: [
          { ...issueCommentRef(201, 1_000), url: "https://untrusted.test" },
        ],
        count: 1,
      },
      { ...issueCommentMatch, prComments: [commentRef(103, 1_000)] },
      { ...issueCommentMatch, issue: issueRef },
      { ...issueCommentMatch, issueComments: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: issueCommentSource,
          lastMatch: lastMatch as unknown as typeof issueCommentMatch,
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.includes("#issuecomment-"),
        ),
      ).toEqual([]);
    }
  });

  it("drops a malformed, foreign, miscounted or mixed issue ref instead of linking it", () => {
    for (const lastMatch of [
      { ...issueMatch, count: 2 },
      { ...issueMatch, issue: { ...issueRef, number: 0 } },
      { ...issueMatch, issue: { ...issueRef, repo: "acme/web/extra" } },
      { ...issueMatch, issue: { ...issueRef, event: "merged" } },
      {
        ...issueMatch,
        issue: { ...issueRef, event: "reopened", current: true },
      },
      { ...issueMatch, issue: { ...issueRef, url: "https://untrusted.test" } },
      { ...issueMatch, issue: { ...issueRef, kind: "githubPullRequestState" } },
      { ...issueMatch, pullRequest: githubRef },
      { ...issueMatch, prComments: [commentRef(103, 1_000)] },
      { ...issueMatch, threadReplies: [threadRef(9)] },
      { ...issueMatch, issueComments: [issueCommentRef(201, 1_000)] },
      { ...issueMatch, issue: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: issueSource,
          lastMatch: lastMatch as unknown as typeof issueMatch,
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.startsWith("https://github.com/"),
        ),
      ).toEqual([]);
    }
  });

  it("drops a malformed, foreign or mixed resolution ref instead of linking it", () => {
    for (const lastMatch of [
      { ...resolutionMatch, count: 2 },
      {
        ...resolutionMatch,
        threadResolution: { ...resolutionSource, rootCommentId: 0 },
      },
      {
        ...resolutionMatch,
        threadResolution: {
          ...resolutionSource,
          url: "https://untrusted.test",
        },
      },
      { ...resolutionMatch, threadReplies: [threadRef(9)] },
      { ...resolutionMatch, threadResolution: null },
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: resolutionSource,
          lastMatch: lastMatch as unknown as typeof resolutionMatch,
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.includes("#discussion_r"),
        ),
      ).toEqual([]);
    }
  });

  it("drops a malformed or foreign discussion ref instead of linking it", () => {
    for (const ref of [
      { ...threadRef(9), replyId: 0 },
      { ...threadRef(9), replyId: 51 },
      { ...threadRef(9), replyId: "9" },
      { ...threadRef(9), repo: "https://untrusted.test/x" },
      { ...threadRef(9), kind: "githubPullRequestReview" },
      null,
    ]) {
      renderPage([
        summary({
          id: "w1",
          source: threadSource,
          lastMatch: {
            ...threadMatch,
            threadReplies: [ref] as unknown as typeof threadMatch.threadReplies,
          },
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.includes("#discussion_r"),
        ),
      ).toEqual([]);
    }
  });

  it("drops a malformed or foreign review ref instead of linking it", () => {
    const refs = [
      { ...reviewRef(8, "approved"), reviewId: 0 },
      { ...reviewRef(8, "approved"), reviewId: "8" },
      { ...reviewRef(8, "approved"), reviewId: Number.MAX_SAFE_INTEGER + 1 },
      { ...reviewRef(8, "approved"), repo: "acme/web/extra" },
      { ...reviewRef(8, "approved"), verdict: "dismissed" },
      { ...reviewRef(8, "approved"), kind: "githubCi" },
      { ...reviewRef(8, "approved"), submittedAtMs: 8.64e16 },
      null,
    ];
    for (const ref of refs) {
      renderPage([
        summary({
          id: "w1",
          source: reviewSource,
          lastMatch: {
            ...reviewMatch,
            reviews: [ref] as unknown as typeof reviewMatch.reviews,
          },
        }),
      ]);
      const links = [...container.querySelectorAll("a")].filter((link) =>
        link.getAttribute("href")?.includes("#pullrequestreview-"),
      );
      if (
        ref &&
        typeof ref.submittedAtMs === "number" &&
        ref.submittedAtMs > 1e16
      )
        // A time out of range only loses its title, never the link.
        expect(links.map((link) => link.getAttribute("title"))).toEqual([null]);
      else expect(links).toEqual([]);
    }
    renderPage([
      summary({
        id: "w1",
        source: reviewSource,
        lastMatch: {
          ...reviewMatch,
          reviews: "nope" as unknown as typeof reviewMatch.reviews,
        },
      }),
    ]);
    expect(text()).toContain("Reviews acme/web#7");
  });

  it("drops a malformed CI ref instead of linking it", () => {
    const refs = [
      { ...ciRef, sha: ciSha.slice(0, 12) },
      { ...ciRef, sha: ciSha.toUpperCase() },
      { ...ciRef, repo: "acme/web/extra" },
      { ...ciRef, outcome: "pending" },
      { ...ciRef, kind: "githubPullRequestState" },
      null,
    ];
    for (const ci of refs) {
      renderPage([
        summary({
          id: "w1",
          source: ciFollow,
          lastMatch: { ...ciMatch, ci: ci as unknown as typeof ciRef },
        }),
      ]);
      expect(
        [...container.querySelectorAll("a")].filter((link) =>
          link.getAttribute("href")?.startsWith("https://github.com/"),
        ),
      ).toEqual([]);
    }
  });

  it("lists every session's current Watches and controls them in place", async () => {
    renderPage(undefined);
    expect(text()).not.toContain("No current Watches");
    renderPage([
      summary({ id: "w1", name: "Alpha" }),
      summary({
        id: "w2",
        name: "Bravo",
        sessionId: "session-2",
        state: "paused",
        checkError: "Jira is turned off in Settings.",
      }),
      summary({ id: "w3", name: "Charlie", state: "completed" }),
    ]);
    // Attention first; the ended Watch waits behind the filter.
    const names = [...container.querySelectorAll("a[href^='/watches/']")].map(
      (link) => link.textContent,
    );
    expect(names).toEqual(["Bravo", "Alpha"]);
    expect(text()).toContain("Jira is turned off in Settings.");
    expect(
      container.querySelector("[data-list-row-id='w2'] a[href*='session-2']"),
    ).not.toBeNull();

    act(() => buttonNamed("Resume Bravo").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "setPaused",
      id: "w2",
      paused: false,
    });

    act(() => buttonNamed("Remove Alpha").click());
    await act(async () => buttonNamed("Remove Watch").click());
    expect(changeWatch).toHaveBeenLastCalledWith({ kind: "delete", id: "w1" });

    renderPage([summary({ id: "w1", name: "Alpha" })], {
      w1: {
        requestId: "request-2",
        load: failed("This Watch no longer exists."),
      },
    });
    expect(text()).toContain("This Watch no longer exists.");
    expect(claimWatchControls).toHaveBeenLastCalledWith("page", ["w1"]);

    act(() => buttonNamed("Ended").click());
    expect(text()).toContain("No ended Watches.");
  });
});

describe("the Watches page's claims", () => {
  it("claims a refusal only while its row is drawn", () => {
    let watches = [
      summary({ id: "w1", name: "Alpha" }),
      summary({ id: "w3", name: "Charlie", state: "completed" }),
    ];
    const render = (mutations: UIState["watchMutations"]) =>
      act(() =>
        root.render(
          <DialogProvider>
            <WatchesPage
              watches={watches}
              answered
              listError={null}
              onRetry={onRetry}
              connected
              mutations={mutations}
              actions={actions}
              onOpen={onOpen}
            />
          </DialogProvider>,
        ),
      );
    render({});
    act(() => buttonNamed("Pause Alpha").click());
    render({ w1: { requestId: "request-1", load: loading() } });
    expect(claimWatchControls).toHaveBeenLastCalledWith("page", ["w1"]);
    // Filtered away before the refusal lands: no row would show it, so the
    // page must not claim it and the shell announces it instead.
    act(() => buttonNamed("Ended").click());
    expect(claimWatchControls).toHaveBeenLastCalledWith("page", []);
    act(() => buttonNamed("Current").click());
    expect(claimWatchControls).toHaveBeenLastCalledWith("page", ["w1"]);
    // A row that disappears takes its claim with it.
    watches = watches.slice(1);
    render({ w1: { requestId: "request-1", load: loading() } });
    expect(claimWatchControls).toHaveBeenLastCalledWith("page", []);
  });
});

describe("a Watch's detail", () => {
  function renderDetail({
    watch,
    detail,
    mutations = {},
    answered = true,
  }: {
    watch: WatchSummary | undefined;
    detail?: LoadState<WatchDetail | null>;
    mutations?: UIState["watchMutations"];
    answered?: boolean;
  }) {
    act(() =>
      root.render(
        <DialogProvider>
          <WatchDetailPage
            id="w1"
            watch={watch}
            revision={watch ? 4 : undefined}
            answered={answered}
            listError={null}
            onRetry={onRetry}
            detail={detail}
            connected
            mutations={mutations}
            actions={actions}
            onOpen={onOpen}
          />
        </DialogProvider>,
      ),
    );
  }

  it("holds the detail read while open and shows settings, source and history", () => {
    const watch = summary({ id: "w1", name: "QA reply" });
    renderDetail({ watch, detail: loading() });
    expect(loadWatchDetail).toHaveBeenCalledWith("w1");
    renderDetail({
      watch,
      detail: ready(
        detailOf("w1", {
          history: [
            {
              id: "b1",
              count: 2,
              matchedAtMs: 1_800_000_000_000,
              comments: [],
              delivery: { state: "delivered", atMs: 1_800_000_000_100 },
            },
          ],
        }),
      ),
    });
    expect(field<HTMLTextAreaElement>("Prompt for the session").value).toBe(
      "Assess the reply.",
    );
    expect(text()).toContain("qa-account");
    expect(text()).toContain("After comment #11");
    expect(text()).toContain("can't be changed");
    expect(text()).toContain("2 matches");
    expect(text()).toContain("Turn completed");
    act(() => root.render(<></>));
    expect(releaseWatchDetail).toHaveBeenCalledWith("w1");
  });

  it("shows the Slack root, exact actor and after-root start with reply history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: slack }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...slack,
            actorUserId: "U123",
            start: { kind: "afterRoot" },
          },
          history: [slackMatch],
        }),
      ),
    });
    expect(text()).toContain("Slack thread");
    expect(text()).toContain("U123");
    expect(text()).toContain(
      "After the thread root, including existing replies",
    );
    expect(text()).not.toContain("Jira issue");
    expect(
      container.querySelector(
        'a[href="https://app.slack.com/archives/C123/p1717426730000001"]',
      )?.textContent,
    ).toBe("C123 / 1717426730.000001");
    expect(
      container.querySelector(`a[href="${slackReplyHref}"]`),
    ).not.toBeNull();
  });

  it("shows the pull request, event and include-current start with its change history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: github }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...github,
            event: "merged",
            start: { kind: "includeCurrent" },
          },
          history: [
            {
              ...githubMatch,
              pullRequest: { ...githubRef, event: "merged", current: true },
            },
          ],
        }),
      ),
    });
    expect(text()).toContain("Pull request");
    expect(text()).toContain("Including its state when the Watch was created");
    expect(text()).toContain("about every five minutes");
    expect(text()).toContain("A merge ends the Watch.");
    expect(text()).not.toContain("Jira issue");
    const links = [...container.querySelectorAll(`a[href="${githubHref}"]`)];
    expect(links.map((link) => link.textContent)).toEqual([
      "acme/web#7",
      "Merged (when created)",
    ]);
  });

  it("shows an issue Watch's issue, event, start and rules with its change history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: issueSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...issueSource,
            event: "closed",
            start: { kind: "includeCurrent" },
          },
          history: [
            { ...issueMatch, id: "b1", issue: { ...issueRef, current: true } },
            { ...issueMatch, id: "b2" },
          ],
        }),
      ),
    });
    expect(text()).toContain("Issue");
    expect(text()).toContain("Closed");
    expect(text()).toContain(
      "Including an issue already closed when the Watch was created",
    );
    expect(text()).toContain("The issue, event and starting point");
    expect(text()).toContain("about every five minutes");
    expect(text()).toContain("Comments on the issue never count");
    expect(text()).not.toContain("Jira issue");
    expect(
      [...container.querySelectorAll(`a[href="${issueHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toEqual([
      "acme/web#26242",
      "Already closed when the Watch started",
      "Closed",
    ]);
  });

  it("shows a reopen issue Watch from now and an unreadable saved locator without a link", () => {
    renderDetail({
      watch: summary({ id: "w1", source: issueSource }),
      detail: ready(
        detailOf("w1", {
          source: { ...issueSource, event: "reopened", start: { kind: "now" } },
        }),
      ),
    });
    expect(text()).toContain("Reopened");
    expect(text()).toContain("With changes after it was created");
    expect(text()).toContain("after a check saw it closed");
    renderDetail({
      watch: summary({ id: "w1", source: { ...issueSource, number: 0 } }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...issueSource,
            number: 0,
            event: "closed",
            start: { kind: "now" },
          },
        }),
      ),
    });
    expect(text()).toContain("Unreadable saved locator");
    expect(
      [...container.querySelectorAll("a")].filter((link) =>
        link.getAttribute("href")?.startsWith("https://github.com/"),
      ),
    ).toEqual([]);
  });

  it("explains a head change or conflict Watch's checks and links its history commits", () => {
    const headA = "a".repeat(40);
    const headB = "b".repeat(40);
    renderDetail({
      watch: summary({ id: "w1", source: { ...github } }),
      detail: ready(
        detailOf("w1", {
          source: { ...github, event: "headChanged", start: { kind: "now" } },
          history: [
            {
              ...githubMatch,
              pullRequest: {
                ...github,
                event: "headChanged",
                current: false,
                previousHeadSha: headA,
                headSha: headB,
              },
            },
          ],
        }),
      ),
    });
    expect(text()).toContain("who pushed isn’t known");
    expect(text()).toContain("A merge or close ends the Watch.");
    expect(
      container.querySelector(
        `a[href="https://github.com/acme/web/commit/${headA}"]`,
      )?.textContent,
    ).toBe(headA.slice(0, 12));

    renderDetail({
      watch: summary({ id: "w1", source: { ...github } }),
      detail: ready(
        detailOf("w1", {
          source: { ...github, event: "conflict", start: { kind: "now" } },
          history: [],
        }),
      ),
    });
    expect(text()).toContain("two checks in a row");
    expect(text()).toContain("must clear before a new one can match");
    expect(text()).not.toContain("A reopen counts only");
  });

  it("shows a review Watch's pull request, event, start, rules and its review history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: reviewSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...reviewSource,
            event: "submitted",
            start: { kind: "now" },
          },
          history: [reviewMatch],
        }),
      ),
    });
    expect(text()).toContain("Review submitted");
    expect(text()).toContain("With reviews first seen after it was created");
    expect(text()).toContain("other accounts");
    expect(text()).toContain("one final check");
    expect(text()).not.toContain("Jira issue");
    expect(
      container.querySelector(`a[href="${githubHref}"]`)?.textContent,
    ).toBe("acme/web#7");
    expect(
      container.querySelector(`a[href="${reviewHref(9)}"]`)?.textContent,
    ).toBe("Changes requested");
  });

  it("shows a discussion Watch's original comment, start, rules and its reply history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: threadSource }),
      detail: ready(
        detailOf("w1", {
          source: { ...threadSource, start: { kind: "now" } },
          history: [threadMatch],
        }),
      ),
    });
    expect(text()).toContain("Original comment");
    expect(text()).toContain("Direct replies by other accounts");
    expect(text()).toContain("With replies first seen after it was created");
    expect(text()).toContain("one final check");
    expect(text()).not.toContain("Jira issue");
    expect(
      container.querySelector(`a[href="${threadHref(51)}"]`)?.textContent,
    ).toBe("acme/web#7, comment 51");
    expect(
      container
        .querySelector(`a[href="${threadHref(9)}"]`)
        ?.textContent?.startsWith("Reply"),
    ).toBe(true);
  });

  it("shows a discussion resolution Watch's original comment, start, rules and its history", () => {
    renderDetail({
      watch: summary({ id: "w1", source: resolutionSource }),
      detail: ready(
        detailOf("w1", {
          source: { ...resolutionSource, start: { kind: "now" } },
          history: [resolutionMatch],
        }),
      ),
    });
    expect(text()).toContain("Original comment");
    expect(text()).toContain("Resolved, by anyone");
    expect(text()).toContain(
      "With a resolution first seen after it was created",
    );
    expect(text()).toContain("whoever resolved it");
    expect(text()).toContain("one final check");
    expect(text()).not.toContain("Jira issue");
    expect(
      [...container.querySelectorAll(`a[href="${threadHref(51)}"]`)].map(
        (link) => link.textContent,
      ),
    ).toEqual(["acme/web#7, comment 51", "Discussion resolved"]);
  });

  it.each([
    [
      { authors: "user", authorLogin: "Ada-Lovelace" },
      "@Ada-Lovelace",
      "a later rename still matches that account",
    ],
    [{ authors: "bots" }, "Bots", "GitHub itself classifies as bots"],
    [{ authors: "all" }, "Everyone", "your own included"],
    [
      { authors: "user", authorLogin: "" },
      "A user whose saved username is unreadable",
      "",
    ],
  ] as const)(
    "shows a pull request comment Watch's filter %j only from its detail, with start, rules and history",
    (filter, label, help) => {
      renderDetail({
        watch: summary({ id: "w1", source: commentSource }),
        detail: ready(
          detailOf("w1", {
            source: { ...commentSource, ...filter, start: { kind: "now" } },
            history: [commentMatch],
          }),
        ),
      });
      expect(text()).toContain("Comment authors");
      expect(text()).toContain(label);
      if (help) expect(text()).toContain(help);
      expect(text()).toContain("With comments first seen after it was created");
      expect(text()).toContain("never inline review comments");
      expect(text()).toContain("one final check");
      expect(text()).not.toContain("Jira issue");
      expect(
        container.querySelector('a[href="https://github.com/acme/web/pull/7"]')
          ?.textContent,
      ).toBe("acme/web#7");
      expect(
        container.querySelector(`a[href="${commentHref(104)}"]`),
      ).not.toBeNull();
    },
  );

  it("shows an issue comment Watch's filter, closed-issue rules and history from its detail, linking the issue", () => {
    renderDetail({
      watch: summary({ id: "w1", source: issueCommentSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...issueCommentSource,
            authors: "all",
            start: { kind: "now" },
          },
          history: [issueCommentMatch],
        }),
      ),
    });
    expect(text()).toContain("Issue");
    expect(text()).toContain("Comment authors");
    expect(text()).toContain("Everyone");
    expect(text()).toContain("your own included");
    expect(text()).toContain("With comments first seen after it was created");
    expect(text()).toContain("A closed issue stays watched");
    for (const rule of [
      "Only new comments by the chosen authors count",
      "shows more than 1,000 comments",
      "at most 1,000 comments over its life",
      "deleted ones included",
    ])
      expect(text()).toContain(rule);
    expect(text()).not.toContain("Every comment on the issue");
    expect(text()).toContain("The issue, comment authors and starting point");
    expect(text()).not.toContain("final check");
    expect(
      container.querySelector(
        'a[href="https://github.com/acme/web/issues/26242"]',
      )?.textContent,
    ).toBe("acme/web#26242");
    expect(
      container.querySelector(`a[href="${issueCommentHref(202)}"]`),
    ).not.toBeNull();
  });

  it("U8: a My teams Watch GitHub hid team detail from shows the fixed reason and the visibility rule, its recipient unchanged; a Me Watch says it needs no extra access", () => {
    const reason =
      "GitHub didn't show which teams this repository's review requests are for. Choose Me to watch only requests for you.";
    renderDetail({
      watch: summary({ id: "w1", source: requestSource, checkError: reason }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...requestSource,
            recipient: "teams",
            start: { kind: "includeCurrent" },
          },
          history: [],
        }),
      ),
    });
    expect(text()).toContain(reason);
    expect(text()).toContain("My teams");
    expect(text()).not.toContain("Me and my teams");
    expect(text()).toContain("GitHub must show which team each request is for");
    expect(text()).not.toContain("read:org");

    renderDetail({
      watch: summary({ id: "w1", source: requestSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...requestSource,
            recipient: "me",
            start: { kind: "includeCurrent" },
          },
          history: [],
        }),
      ),
    });
    expect(text()).toContain("no extra GitHub access");
    expect(text()).not.toContain("GitHub must show which team");
  });

  it("shows a both review request Watch's team ceiling, failure and Me alternative", () => {
    renderDetail({
      watch: summary({ id: "w1", source: requestSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...requestSource,
            recipient: "both",
            start: { kind: "includeCurrent" },
          },
          history: [],
        }),
      ),
    });
    expect(text()).toContain("Me and my teams");
    for (const rule of [
      "visibly belong",
      "at most 99",
      "fail instead of counting fewer requests",
      "choosing Me works instead",
    ])
      expect(text()).toContain(rule);
  });

  it("shows a review request Watch's recipient, rules and every pull request in its history, linking none for the repository", () => {
    renderDetail({
      watch: summary({ id: "w1", source: requestSource }),
      detail: ready(
        detailOf("w1", {
          source: {
            ...requestSource,
            recipient: "teams",
            start: { kind: "includeCurrent" },
          },
          history: [
            {
              ...requestMatch,
              reviewRequests: requestRef([2, 5, 6, 9, 11], true),
            },
          ],
        }),
      ),
    });
    expect(text()).toContain("Repository");
    expect(text()).toContain("Requested from");
    expect(text()).toContain("My teams");
    expect(text()).toContain("visibly belong");
    expect(text()).toContain(
      "Including requests already pending when the Watch was created",
    );
    expect(text()).toContain("drafts included");
    expect(text()).toContain("The repository, recipient and starting point");
    expect(text()).toContain("Pending when the Watch started");
    for (const n of [2, 5, 6, 9, 11])
      expect(
        container.querySelector(`a[href="${pullHref(n)}"]`),
      ).not.toBeNull();
    expect(text()).not.toMatch(/and \d+ more/);
    expect(
      container.querySelector('a[href="https://github.com/acme/web"]'),
    ).toBeNull();
  });

  it("shows an Actions run Watch's run, outcome, start and rules with its history, offering Once only", () => {
    renderDetail({
      watch: summary({ id: "w1", source: runSource }),
      detail: ready(
        detailOf("w1", {
          source: runSource,
          history: [
            {
              ...runMatch,
              actionsRun: { ...runRef, attempt: 2, current: true },
            },
          ],
        }),
      ),
    });
    expect(text()).toContain("Actions run");
    expect(text()).toContain("Outcome");
    expect(text()).toContain("Finished, whatever the conclusion");
    expect(text()).toContain(
      "Including a run already finished when the Watch was created",
    );
    expect(text()).toContain("The run and starting point");
    expect(text()).toContain("latest attempt counts");
    expect(
      [...container.querySelectorAll(`a[href="${runHref}"]`)].map(
        (link) => link.textContent,
      ),
    ).toEqual([
      "acme/web run 51288089270",
      "Failed, attempt 2 (finished when the Watch started)",
    ]);
    const frequency = container.querySelector<HTMLSelectElement>(
      'select[id$="-frequency"]',
    );
    expect(
      frequency && [...frequency.options].map((option) => option.value),
    ).toEqual(["once"]);
    renderDetail({
      watch: summary({ id: "w1", source: { ...runSource, runId: 0 } }),
      detail: ready(detailOf("w1", { source: { ...runSource, runId: 0 } })),
    });
    expect(text()).toContain("Unreadable saved locator");
    expect(container.querySelector('a[href*="/actions/runs/"]')).toBeNull();
  });

  it("shows a Gmail Watch's thread, sender, start and rules with its history, offering Once and Continuous and an immutable source", () => {
    renderDetail({
      watch: summary({
        id: "w1",
        source: gmailSource,
        frequency: "continuous",
      }),
      detail: ready(
        detailOf("w1", {
          source: { ...gmailSource, senderEmail: "qa@example.com" },
          frequency: "continuous",
          history: [gmailMatch as unknown as typeof runMatch],
        }),
      ),
    });
    expect(text()).toContain("Gmail thread");
    expect(text()).toContain("18c2f0a1b2c3d4e5");
    expect(text()).toContain("Senderqa@example.com");
    expect(text()).toContain("With messages first seen after it was created");
    expect(text()).toContain(
      "The thread, sender filter and starting point can't be changed",
    );
    expect(text()).toContain("at most 1,000 messages over its life");
    expect(text()).toContain("3 new messages");
    expect(container.querySelector("a[href]:not([href^='/'])")).toBeNull();
    const frequency = container.querySelector<HTMLSelectElement>(
      'select[id$="-frequency"]',
    );
    expect(
      frequency && [...frequency.options].map((option) => option.value),
    ).toEqual(["once", "continuous"]);
    // No field edits the thread or sender.
    for (const input of container.querySelectorAll("input"))
      expect(input.value).not.toContain("18c2f0a1b2c3d4e5");
  });

  it("shows a workflow Watch's workflow, filter, start and observation rules with its history, offering Once and Continuous", () => {
    renderDetail({
      watch: summary({
        id: "w1",
        source: workflowSource,
        frequency: "continuous",
      }),
      detail: ready(
        detailOf("w1", {
          source: workflowSource,
          frequency: "continuous",
          history: [workflowMatch as unknown as typeof runMatch],
        }),
      ),
    });
    expect(text()).toContain("Workflow");
    expect(text()).toContain("Prompt on");
    expect(text()).toContain("Failures");
    expect(text()).toContain("With runs finished after it was created");
    expect(text()).toContain(
      "The repository, workflow file and which runs count",
    );
    expect(text()).toContain("couldn’t start");
    expect(text()).toContain("newest 100 runs");
    expect(text()).toContain("back to where the last check stopped");
    expect(text()).toContain("even beyond the newest 100");
    expect(text()).not.toContain(
      "older pages only for runs it is already following",
    );
    expect(
      container.querySelector(`a[href="${workflowHref}"]`)?.textContent,
    ).toBe("deploy.yml in acme/web");
    expect(
      container.querySelector(`a[href="${workflowRunHref(9)}"]`)?.textContent,
    ).toBe("Run #9: Timed out, attempt 2");
    const frequency = container.querySelector<HTMLSelectElement>(
      'select[id$="-frequency"]',
    );
    expect(
      frequency && [...frequency.options].map((option) => option.value),
    ).toEqual(["once", "continuous"]);
    const unreadable = { ...workflowSource, workflowFile: "../x.yml" };
    renderDetail({
      watch: summary({ id: "w1", source: unreadable }),
      detail: ready(detailOf("w1", { source: unreadable })),
    });
    expect(text()).toContain("Unreadable saved locator");
    expect(
      container.querySelector('a[href*="/actions/workflows/"]'),
    ).toBeNull();
  });

  it("locks prompt and run while a match is owed, still saving the name with its version", () => {
    const watch = summary({
      id: "w1",
      name: "QA reply",
      delivery: { state: "pending", atMs: 1 },
    });
    renderDetail({ watch, detail: ready(detailOf("w1")) });
    expect(field<HTMLTextAreaElement>("Prompt for the session").disabled).toBe(
      true,
    );
    expect(field<HTMLSelectElement>("Run").disabled).toBe(true);
    expect(text()).toContain("A match is waiting to prompt the session");
    const name = field<HTMLInputElement>("Name");
    expect(name.disabled).toBe(false);
    typeInto(name, "QA answer");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 2,
      edit: { name: "QA answer" },
    });
  });

  it("keeps a refused edit and offers to discard it for the current settings", () => {
    const watch = summary({ id: "w1", name: "QA reply" });
    renderDetail({ watch, detail: ready(detailOf("w1")) });
    typeInto(field<HTMLTextAreaElement>("Prompt for the session"), "New ask.");
    typeInto(field<HTMLSelectElement>("Run"), "continuous");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 2,
      edit: { prompt: "New ask.", frequency: "continuous" },
    });
    const refusal =
      "This Watch was changed elsewhere. Review the current settings and save again.";
    renderDetail({
      watch,
      detail: ready(detailOf("w1", { version: 3, prompt: "Their ask." })),
      mutations: {
        "edit:w1": { requestId: "request-1", load: failed(refusal) },
      },
    });
    expect(text()).toContain(refusal);
    // Mid-edit, the newer version does not overwrite the draft.
    expect(field<HTMLTextAreaElement>("Prompt for the session").value).toBe(
      "New ask.",
    );
    act(() => buttonNamed("Discard and reload").click());
    expect(field<HTMLTextAreaElement>("Prompt for the session").value).toBe(
      "Their ask.",
    );
  });

  it("locks an ended Watch to removal and says how to watch again", () => {
    renderDetail({
      watch: summary({ id: "w1", name: "QA reply", state: "expired" }),
      detail: ready(detailOf("w1")),
    });
    expect(field<HTMLInputElement>("Name").disabled).toBe(true);
    expect(text()).toContain("This Watch has ended.");
    expect(() => buttonNamed("Save changes")).toThrow();
    expect(() => buttonNamed("Pause")).toThrow();
    expect(buttonNamed("Remove").disabled).toBe(false);
  });

  it("waits for the topic, then says not found", () => {
    renderDetail({ watch: undefined, answered: false });
    expect(text()).not.toContain("Watch not found");
    renderDetail({ watch: undefined });
    expect(text()).toContain("Watch not found");
    expect(loadWatchDetail).not.toHaveBeenCalled();
  });
});

describe("a Watch's detail while saving", () => {
  const watch = summary({ id: "w1", name: "QA reply" });
  function renderDetail(
    detail: WatchDetail,
    mutations: UIState["watchMutations"] = {},
    shown: WatchSummary = watch,
    load: LoadState<WatchDetail | null> = ready(detail),
  ) {
    act(() =>
      root.render(
        <DialogProvider>
          <WatchDetailPage
            id="w1"
            watch={shown}
            revision={detail.version}
            answered
            listError={null}
            onRetry={onRetry}
            detail={load}
            connected
            mutations={mutations}
            actions={actions}
            onOpen={onOpen}
          />
        </DialogProvider>,
      ),
    );
  }
  const prompt = () => field<HTMLTextAreaElement>("Prompt for the session");
  const name = () => field<HTMLInputElement>("Name");
  const pending = {
    "edit:w1": { requestId: "request-1", load: loading<true>() },
  };
  const applied = {
    "edit:w1": {
      requestId: "request-1",
      load: ready<true>(true),
      savedVersion: 3,
    },
  };

  for (const order of ["acknowledgement first", "read first"] as const)
    it(`keeps a prompt and run put back while the save was pending, ${order}`, () => {
      const run = () => field<HTMLSelectElement>("Run");
      const saved = detailOf("w1", {
        version: 3,
        prompt: "First edit",
        frequency: "continuous",
      });
      renderDetail(detailOf("w1"));
      typeInto(prompt(), "First edit");
      typeInto(run(), "continuous");
      act(() => buttonNamed("Save changes").click());
      renderDetail(detailOf("w1"), pending);
      typeInto(prompt(), "Assess the reply.");
      typeInto(run(), "once");
      if (order === "acknowledgement first")
        renderDetail(detailOf("w1"), applied);
      else renderDetail(saved, pending);
      renderDetail(saved, applied);
      expect(prompt().value).toBe("Assess the reply.");
      expect(run().value).toBe("once");
      act(() => buttonNamed("Save changes").click());
      expect(changeWatch).toHaveBeenLastCalledWith({
        kind: "update",
        id: "w1",
        version: 3,
        edit: { prompt: "Assess the reply.", frequency: "once" },
      });
    });

  it("keeps the whitespace typed before the next word", () => {
    renderDetail(detailOf("w1"));
    typeInto(prompt(), `${prompt().value}\n`);
    expect(prompt().value).toBe("Assess the reply.\n");
    typeInto(prompt(), "Assess the reply. ");
    expect(buttonNamed("Save changes").disabled).toBe(true);
    typeInto(prompt(), `${prompt().value}Next`);
    expect(prompt().value).toBe("Assess the reply. Next");
    // A name's inner whitespace collapses on save, but not while typing.
    typeInto(name(), `${name().value}  `);
    expect(name().value).toBe("QA reply  ");
    typeInto(name(), `${name().value}answer`);
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 2,
      edit: { name: "QA reply  answer", prompt: "Assess the reply. Next" },
    });
  });

  it("keeps the first save's settings when a second save applies before the read catches up", () => {
    renderDetail(detailOf("w1"));
    typeInto(prompt(), "First edit");
    act(() => buttonNamed("Save changes").click());
    // The re-read after version 3 failed; the page keeps version 2's data.
    const stale = failed("Couldn't load this Watch.", detailOf("w1"));
    renderDetail(detailOf("w1"), applied, watch, stale);
    expect(prompt().value).toBe("First edit");
    typeInto(name(), "Second");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 3,
      edit: { name: "Second" },
    });
    const second = {
      "edit:w1": {
        requestId: "request-2",
        load: ready<true>(true),
        savedVersion: 4,
      },
    };
    renderDetail(detailOf("w1"), second, watch, stale);
    expect(prompt().value).toBe("First edit");
    expect(name().value).toBe("Second");
    expect(() => buttonNamed("Discard")).toThrow();
    // A partial catch-up to version 3 doesn't step back either.
    renderDetail(detailOf("w1", { version: 3, prompt: "First edit" }), second);
    expect(name().value).toBe("Second");
    typeInto(field<HTMLSelectElement>("Run"), "continuous");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 4,
      edit: { frequency: "continuous" },
    });
  });

  it("keeps a change typed while the save was pending when the acknowledgement comes first", () => {
    renderDetail(detailOf("w1"));
    typeInto(name(), "QA answer");
    act(() => buttonNamed("Save changes").click());
    renderDetail(detailOf("w1"), pending);
    typeInto(prompt(), "Newer ask.");
    renderDetail(detailOf("w1"), applied);
    // Before the read catches up, the saved name is what was sent.
    expect(name().value).toBe("QA answer");
    expect(prompt().value).toBe("Newer ask.");
    renderDetail(detailOf("w1", { version: 3, name: "QA answer" }), applied);
    expect(name().value).toBe("QA answer");
    expect(prompt().value).toBe("Newer ask.");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 3,
      edit: { prompt: "Newer ask." },
    });
  });

  it("keeps a second change to the same field and names the applied version when the read comes first", () => {
    renderDetail(detailOf("w1"));
    typeInto(prompt(), "First edit");
    act(() => buttonNamed("Save changes").click());
    renderDetail(detailOf("w1"), pending);
    typeInto(prompt(), "Newer edit");
    renderDetail(detailOf("w1", { version: 3, prompt: "First edit" }), pending);
    expect(prompt().value).toBe("Newer edit");
    renderDetail(detailOf("w1", { version: 3, prompt: "First edit" }), applied);
    expect(prompt().value).toBe("Newer edit");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 3,
      edit: { prompt: "Newer edit" },
    });
  });

  it("is clean after its own save, whichever arrives first, and after a normalized name", () => {
    renderDetail(detailOf("w1"));
    typeInto(name(), " QA  answer ");
    act(() => buttonNamed("Save changes").click());
    renderDetail(detailOf("w1", { version: 3, name: "QA answer" }), pending);
    renderDetail(detailOf("w1", { version: 3, name: "QA answer" }), applied);
    expect(() => buttonNamed("Discard")).toThrow();
    expect(buttonNamed("Save changes").disabled).toBe(true);
    typeInto(prompt(), "Next ask.");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 3,
      edit: { prompt: "Next ask." },
    });
  });

  it("shows the saved prompt and run once a match is owed, keeps the unsaved change aside and saves only the name", () => {
    renderDetail(detailOf("w1"));
    typeInto(prompt(), "Never submitted");
    typeInto(field<HTMLSelectElement>("Run"), "continuous");
    const owed = summary({
      id: "w1",
      name: "QA reply",
      delivery: { state: "pending", atMs: 1 },
    });
    renderDetail(detailOf("w1"), {}, owed);
    expect(prompt().value).toBe("Assess the reply.");
    expect(prompt().disabled).toBe(true);
    expect(field<HTMLSelectElement>("Run").value).toBe("once");
    expect(text()).toContain("Your unsaved change to them is kept");
    typeInto(name(), "QA answer");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 2,
      edit: { name: "QA answer" },
    });
    renderDetail(
      detailOf("w1", { version: 3, name: "QA answer" }),
      applied,
      owed,
    );
    // Delivered: the kept change is back and saves against the new version.
    renderDetail(detailOf("w1", { version: 3, name: "QA answer" }), applied, {
      ...owed,
      delivery: { state: "delivered", atMs: 2 },
    });
    expect(prompt().value).toBe("Never submitted");
    act(() => buttonNamed("Save changes").click());
    expect(changeWatch).toHaveBeenLastCalledWith({
      kind: "update",
      id: "w1",
      version: 3,
      edit: { prompt: "Never submitted", frequency: "continuous" },
    });
  });

  it("shows an ended Watch's saved settings, not an unsaved draft", () => {
    renderDetail(detailOf("w1"));
    typeInto(prompt(), "Never submitted");
    renderDetail(detailOf("w1"), {}, { ...watch, state: "expired" });
    expect(prompt().value).toBe("Assess the reply.");
    expect(() => buttonNamed("Discard")).toThrow();
  });
});

describe("the session header chip", () => {
  it("names Slack in the header without adding another control", () => {
    act(() =>
      root.render(
        <WatchHeaderChip
          watches={[
            summary({ id: "w1", source: slack, name: "Thread response" }),
          ]}
          onOpen={onOpen}
        />,
      ),
    );
    expect(container.querySelector("a")?.getAttribute("aria-label")).toBe(
      "Active Watch: Thread response (Slack thread)",
    );
  });
  it("names the pull request in the header", () => {
    act(() =>
      root.render(
        <WatchHeaderChip
          watches={[
            summary({ id: "w1", source: github, name: "Release merge" }),
            summary({ id: "w2", name: "QA reply" }),
          ]}
          onOpen={onOpen}
        />,
      ),
    );
    expect(container.querySelector("a")?.getAttribute("aria-label")).toBe(
      "2 active Watches: Release merge (acme/web#7), QA reply",
    );
  });

  it("links one Watch to its detail and several to the page", () => {
    act(() =>
      root.render(
        <WatchHeaderChip
          watches={[summary({ id: "w1", name: "QA reply" })]}
          onOpen={onOpen}
        />,
      ),
    );
    let link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/watches/w1");
    expect(link.getAttribute("aria-label")).toBe(
      "Active Watch: QA reply (TEST-1)",
    );
    act(() =>
      root.render(
        <WatchHeaderChip
          watches={[
            summary({ id: "w1", name: "QA reply" }),
            summary({ id: "w2", name: "Release" }),
          ]}
          onOpen={onOpen}
        />,
      ),
    );
    link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/watches");
    expect(link.getAttribute("aria-label")).toBe(
      "2 active Watches: QA reply, Release",
    );
  });
});
