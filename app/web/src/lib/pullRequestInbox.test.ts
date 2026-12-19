import { describe, expect, it } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestReply,
  PullRequestReplyPart,
  PullRequestReviewVerdict,
  PullRequestViewerReview,
} from "@assistant/shared";
import {
  buildPullRequestInbox,
  classifyPullRequest,
  comparePullRequests,
  isPullRequestTarget,
  DEFAULT_PULL_REQUEST_VIEW,
  matchesPullRequestView,
  pullRequestFilterCount,
  normalizePullRequestShownReasons,
  PULL_REQUEST_REASON_IDS,
  normalizePullRequestGroupBy,
  pullRequestReasonFilters,
  pullRequestTurn,
  pullRequestRow,
  pullRequestUnseenReplies,
  type PullRequestGroupId,
  type PullRequestTurnKind,
  pullRequestReasons,
  pullRequestStaleState,
  pullRequestSessionIds,
  pullRequestSessionTree,
  pullRequestCiState,
  pullRequestDetailState,
  pullRequestMergeability,
  pullRequestMergeBlockedReason,
  pullRequestReviewState,
  pullRequestChangesRequestedBy,
  pullRequestViewerReviewState,
  pullRequestRowId,
  pullRequestJoinSources,
  pullRequestStateLabel,
  pullRequestTargetOf,
  resolveJoinRows,
  PULL_REQUEST_GROUPS,
} from "./pullRequestInbox.ts";
import type {
  PullRequestReviewJob,
  PullRequestReviewJobState,
} from "@assistant/shared/pullRequestReviewJobs";
import { failed, loading, ready, refreshing } from "./loadState.ts";

function pr(
  patch: Partial<PullRequestInventoryItem> = {},
): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://forge/acme/pa",
    number: 7,
    url: "https://forge/acme/pa/pulls/7",
    title: "Add the Pull Requests view",
    headBranch: "pull-requests",
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

describe("grouping", () => {
  it("renders the turn groups in a fixed order", () => {
    expect(PULL_REQUEST_GROUPS.map((group) => group.id)).toEqual([
      "your-turn",
      "their-turn",
      "waiting-on-ci",
      "done",
      "other",
      "cleanup",
    ]);
  });

  it("says how old last-known facts are and why", () => {
    const now = Date.UTC(2026, 11, 19, 12);
    expect(pullRequestStaleState(pr({}), now)).toBeUndefined();
    expect(
      pullRequestStaleState(
        pr({ stale: { observedAt: now - 3 * 3_600_000, reason: "failed" } }),
        now,
      ),
    ).toEqual({
      label:
        "Last known 3h ago — the provider could not be re-read. Shown from what was last seen; it is not known to be closed.",
    });
  });

  it("files every terminal pull request under cleanup", () => {
    // The server inventories one ONLY while a worktree still holds its branch,
    // so the checkout is the whole reason it is listed — even for a review
    // request that has since been merged.
    expect(
      classifyPullRequest(
        pr({ state: "merged", reviewRequested: true, worktreeId: "wt" }),
      ),
    ).toBe("cleanup");
    expect(classifyPullRequest(pr({ state: "closed" }))).toBe("cleanup");
  });

  it("omits a group with no rows rather than drawing an empty heading", () => {
    const view = buildPullRequestInbox([
      pr({ review: { changesRequested: false } }),
    ]);
    expect(view.groups.map((group) => group.id)).toEqual(["their-turn"]);
    expect(view.total).toBe(1);
    expect(view.empty).toBe(false);
  });

  it("is empty only when nothing matched", () => {
    expect(buildPullRequestInbox([]).empty).toBe(true);
    expect(
      buildPullRequestInbox([pr()], {
        view: { ...DEFAULT_PULL_REQUEST_VIEW, projectId: "elsewhere" },
      }).empty,
    ).toBe(true);
  });

  it("leads with your turn and starts what is not counted as yours closed", () => {
    const view = buildPullRequestInbox([
      pr({ number: 1, review: { changesRequested: true } }),
      pr({ number: 2, mine: false, teamReviewRequests: ["core"] }),
      pr({ number: 3, review: { changesRequested: false } }),
    ]);
    expect(
      view.groups.map((group) => [
        group.id,
        group.defaultOpen,
        group.emphasis,
        group.items.length,
      ]),
    ).toEqual([
      ["your-turn", true, true, 1],
      ["their-turn", true, false, 1],
      ["other", false, false, 1],
    ]);
    // A header's count is its rows; together they are the total.
    expect(view.groups.reduce((sum, g) => sum + g.items.length, 0)).toBe(
      view.total,
    );
  });

  it("groups by project, ordered by the label each heading shows", () => {
    const view = buildPullRequestInbox(
      [pr({ number: 1, projectId: "b" }), pr({ number: 2, projectId: "a" })],
      {
        view: { ...DEFAULT_PULL_REQUEST_VIEW, groupBy: "project" },
        projectLabels: { a: "Zeta", b: "Alpha" },
      },
    );
    expect(view.groups.map((group) => group.title)).toEqual(["Alpha", "Zeta"]);
  });

  it("groups by date into bands, with an unknown time last", () => {
    const now = Date.UTC(2026, 9, 15, 12);
    const view = buildPullRequestInbox(
      [pr({ number: 1 }), pr({ number: 2, updatedAt: now })],
      { view: { ...DEFAULT_PULL_REQUEST_VIEW, groupBy: "date" }, now },
    );
    expect(view.groups.map((group) => group.id)).toEqual([
      "date:today",
      "date:unknown",
    ]);
  });

  it("reads a stored grouping, the former reason grouping as turns", () => {
    expect(normalizePullRequestGroupBy("reason")).toBe("turn");
    expect(normalizePullRequestGroupBy(undefined)).toBe("turn");
    expect(normalizePullRequestGroupBy("none")).toBe("date");
    expect(normalizePullRequestGroupBy("project")).toBe("project");
  });
});

describe("whose turn", () => {
  const HEAD = "a".repeat(40);
  const OLD = "b".repeat(40);
  const NOW = Date.UTC(2026, 11, 19, 12);
  const entry = (
    verdict: PullRequestReviewVerdict,
    commitSha: string | undefined = HEAD,
  ) => ({
    id: `r-${verdict}`,
    verdict,
    submittedAt: NOW - 3_600_000,
    ...(commitSha ? { commitSha } : {}),
  });
  const decided = (
    verdict: "approved" | "changes-requested" | "dismissed",
    sha?: string,
  ): PullRequestViewerReview => ({
    login: "me",
    latest: entry(verdict, sha),
    standing: { ...entry(verdict, sha), verdict },
  });
  /** Someone else's open GitHub pull request, green and mergeable. */
  /** A patch may name a field `undefined` to leave it out (unread evidence). */
  type Patch = {
    [K in keyof PullRequestInventoryItem]?:
      PullRequestInventoryItem[K] | undefined;
  };
  const withPatch = (
    base: Partial<PullRequestInventoryItem>,
    patch: Patch,
  ): PullRequestInventoryItem => {
    const item: Record<string, unknown> = { ...pr(base), ...patch };
    for (const key of Object.keys(item)) {
      if (item[key] === undefined) delete item[key];
    }
    return item as unknown as PullRequestInventoryItem;
  };
  const theirs = (patch: Patch = {}) =>
    withPatch(
      {
        provider: "github",
        mine: false,
        author: "alex",
        headSha: HEAD,
        ci: { state: "success", total: 3 },
        review: { changesRequested: false },
        mergeable: true,
      },
      patch,
    );
  const yours = (patch: Patch = {}) =>
    withPatch(
      {
        provider: "github",
        mine: true,
        headSha: HEAD,
        ci: { state: "success", total: 3 },
        review: { changesRequested: false },
        mergeable: true,
      },
      patch,
    );
  const followed = { since: 1, reasons: ["reviewed" as const] };

  const cases: Array<
    [
      string,
      PullRequestInventoryItem,
      PullRequestGroupId,
      PullRequestTurnKind,
      string,
      { blocker?: string; action?: "review" }?,
    ]
  > = [
    // ---- your turn: requests
    [
      "a first direct request, no review of yours",
      theirs({
        reviewRequested: true,
        viewerReview: { login: "me", latest: null, standing: null },
      }),
      "your-turn",
      "first-request",
      "Review requested",
      { action: "review" },
    ],
    [
      "a GitHub request beside a proven review is a re-request",
      theirs({ reviewRequested: true, viewerReview: decided("approved") }),
      "your-turn",
      "re-requested",
      "Review requested again",
      { action: "review" },
    ],
    [
      "a request with no evidence (Forgejo) is still asked of you",
      theirs({ provider: "forgejo", reviewRequested: true }),
      "your-turn",
      "requested",
      "Review requested",
      { action: "review" },
    ],
    [
      "a request with incomplete evidence is asked of you, never 'again'",
      theirs({
        reviewRequested: true,
        viewerReview: { login: "me", incomplete: "truncated" },
      }),
      "your-turn",
      "requested",
      "Review requested",
      { action: "review" },
    ],
    [
      "a persistent Forgejo request after your approval of this head is not a re-request",
      theirs({
        provider: "forgejo",
        reviewRequested: true,
        viewerReview: decided("approved"),
      }),
      "done",
      "approved",
      "You approved",
    ],
    // ---- your turn: head changed
    [
      "a Forgejo review on an older head, beside its persistent request, is your turn",
      theirs({
        provider: "forgejo",
        reviewRequested: true,
        viewerReview: decided("changes-requested", OLD),
      }),
      "your-turn",
      "head-changed",
      "Head changed since you requested changes",
      { action: "review" },
    ],
    [
      "head changed since you requested changes",
      theirs({ followed, viewerReview: decided("changes-requested", OLD) }),
      "your-turn",
      "head-changed",
      "Head changed since you requested changes",
      { action: "review" },
    ],
    [
      "head changed since you approved",
      theirs({ followed, viewerReview: decided("approved", OLD) }),
      "your-turn",
      "head-changed",
      "Head changed since you approved",
      { action: "review" },
    ],
    [
      "an approval of an earlier head, commented on this one, is not done",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          latest: entry("commented", HEAD),
          standing: { ...entry("approved", OLD), verdict: "approved" },
        },
      }),
      "your-turn",
      "head-changed",
      "Head changed since you approved",
      { action: "review" },
    ],
    [
      "head changed since your comment, decision unknown",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          latest: entry("commented", OLD),
          incomplete: "truncated",
        },
      }),
      "your-turn",
      "head-changed",
      "Head changed since you commented",
      { action: "review" },
    ],
    [
      "a dismissed review",
      theirs({ followed, viewerReview: decided("dismissed") }),
      "your-turn",
      "dismissed",
      "Your review was dismissed",
      { action: "review" },
    ],
    [
      "assigned to you, proven not reviewed",
      theirs({
        assignedToMe: true,
        viewerReview: { login: "me", latest: null, standing: null },
      }),
      "your-turn",
      "assigned",
      "Assigned to you · not reviewed yet",
      { action: "review" },
    ],
    // ---- your turn: your own pull request
    [
      "yours with changes requested",
      yours({ review: { changesRequested: true } }),
      "your-turn",
      "address-feedback",
      "Address feedback",
    ],
    [
      "yours with counted unresolved threads and CI running is not waiting on CI",
      yours({
        review: { changesRequested: false, unresolvedThreads: 2 },
        ci: { state: "pending", total: 3 },
      }),
      "your-turn",
      "address-feedback",
      "Address feedback · 2 unresolved threads",
    ],
    [
      "yours with one counted unresolved thread and green CI is not waiting for review",
      yours({ review: { changesRequested: false, unresolvedThreads: 1 } }),
      "your-turn",
      "address-feedback",
      "Address feedback · 1 unresolved thread",
    ],
    [
      "yours with zero counted threads still waits for review",
      yours({ review: { changesRequested: false, unresolvedThreads: 0 } }),
      "their-turn",
      "awaiting-review",
      "Waiting for review",
    ],
    [
      "yours with an uncounted thread total and CI running waits on CI",
      yours({
        review: { changesRequested: false },
        ci: { state: "pending", total: 3 },
      }),
      "waiting-on-ci",
      "ci-running",
      "CI running",
    ],
    [
      "yours with red CI and conflicts: CI first, conflicts as the chip",
      yours({ ci: { state: "failure", total: 3 }, mergeable: false }),
      "your-turn",
      "fix-ci",
      "Fix CI",
      { blocker: "Conflicts" },
    ],
    [
      "yours with conflicts",
      yours({ mergeable: false }),
      "your-turn",
      "resolve-conflicts",
      "Resolve conflicts",
    ],
    [
      "yours with feedback and errored CI keeps CI visible",
      yours({
        review: { changesRequested: true },
        ci: { state: "error", total: 3 },
      }),
      "your-turn",
      "address-feedback",
      "Address feedback",
      { blocker: "CI failed" },
    ],
    // ---- their turn
    [
      "you requested changes on this head",
      theirs({ followed, viewerReview: decided("changes-requested") }),
      "their-turn",
      "you-requested-changes",
      "You requested changes · waiting for alex",
    ],
    [
      "a standing change request under a later comment on this head",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          latest: entry("commented", HEAD),
          standing: {
            ...entry("changes-requested", OLD),
            verdict: "changes-requested",
          },
        },
      }),
      "their-turn",
      "you-requested-changes",
      "You requested changes · waiting for alex",
    ],
    [
      "you only commented, on this head",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          latest: entry("commented"),
          standing: null,
        },
      }),
      "their-turn",
      "you-commented",
      "You commented · waiting for alex",
    ],
    [
      "yours, green, awaiting review",
      yours(),
      "their-turn",
      "awaiting-review",
      "Waiting for review",
    ],
    // ---- waiting on CI
    [
      "yours with only CI running",
      yours({ ci: { state: "pending", total: 3 } }),
      "waiting-on-ci",
      "ci-running",
      "CI running",
    ],
    // ---- done for now
    [
      "you approved this head",
      theirs({ followed, viewerReview: decided("approved") }),
      "done",
      "approved",
      "You approved",
    ],
    [
      "you approved this head, CI still running",
      theirs({
        followed,
        ci: { state: "pending", total: 3 },
        viewerReview: decided("approved"),
      }),
      "done",
      "approved",
      "You approved · CI running",
    ],
    [
      "you approved this head, CI failed: done, with the blocker shown",
      theirs({
        followed,
        ci: { state: "failure", total: 3 },
        viewerReview: decided("approved"),
      }),
      "done",
      "approved",
      "You approved",
      { blocker: "CI failed" },
    ],
    // ---- other: never counted, never done
    [
      "an approval whose commit is unknown is not done",
      theirs({ followed, viewerReview: decided("approved", "") }),
      "other",
      "unknown-head",
      "You approved · head unknown",
    ],
    [
      "an approval with the head unknown is not done",
      theirs({
        followed,
        headSha: undefined,
        viewerReview: decided("approved"),
      }),
      "other",
      "unknown-head",
      "You approved · head unknown",
    ],
    [
      "a change request with the head unknown",
      theirs({
        followed,
        headSha: undefined,
        viewerReview: decided("changes-requested"),
      }),
      "other",
      "unknown-head",
      "You requested changes · head unknown",
    ],
    [
      "a comment on this head with an unknown decision",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          latest: entry("commented"),
          incomplete: "truncated",
        },
      }),
      "other",
      "unknown-review",
      "You commented · your decision unknown",
    ],
    [
      "a follow with incomplete evidence",
      theirs({
        followed,
        viewerReview: {
          login: "me",
          standing: null,
          incomplete: "pending-draft",
        },
      }),
      "other",
      "unknown-review",
      "Your review unknown",
    ],
    [
      "a follow from a provider without evidence",
      theirs({ provider: "forgejo", followed }),
      "other",
      "unknown-review",
      "Your review unknown",
    ],
    [
      "a request withdrawn before you reviewed",
      theirs({
        followed: { since: 1, reasons: ["review-requested"] },
        viewerReview: { login: "me", latest: null, standing: null },
      }),
      "other",
      "no-longer-requested",
      "Your review is no longer requested",
    ],
    [
      "a team-only request",
      theirs({
        teamReviewRequests: ["core", "web"],
        viewerReview: { login: "me", latest: null, standing: null },
      }),
      "other",
      "team",
      "Team review · @core, @web",
    ],
    [
      "a team-only request with unknown evidence",
      theirs({ provider: "forgejo", teamReviewRequests: ["core"] }),
      "other",
      "team",
      "Team review · @core",
    ],
    [
      "a team request you reviewed follows your review",
      theirs({
        teamReviewRequests: ["core"],
        viewerReview: decided("changes-requested"),
      }),
      "their-turn",
      "you-requested-changes",
      "You requested changes · waiting for alex",
    ],
    [
      "a draft, even one asked of you",
      theirs({ draft: true, reviewRequested: true }),
      "other",
      "draft",
      "Draft",
    ],
    [
      "your own draft with red CI",
      yours({ draft: true, ci: { state: "failure", total: 3 } }),
      "other",
      "draft",
      "Draft",
      { blocker: "CI failed" },
    ],
    [
      "yours with the review state unread",
      yours({ review: undefined }),
      "other",
      "unknown-review",
      "Review state unknown",
    ],
    [
      "a stale follow, even one that read as done",
      theirs({
        followed,
        viewerReview: decided("approved"),
        ci: undefined,
        mergeable: undefined,
        stale: { observedAt: NOW - 3 * 3_600_000, reason: "failed" },
      }),
      "other",
      "stale",
      "Last known 3h · You approved",
    ],
    [
      "a stale request that was asked of you",
      theirs({
        reviewRequested: true,
        viewerReview: { login: "me", latest: null, standing: null },
        stale: { observedAt: NOW - 3 * 3_600_000, reason: "skipped" },
      }),
      "other",
      "stale",
      "Last known 3h · Review requested",
    ],
    // ---- cleanup
    [
      "merged with a checkout left",
      pr({ state: "merged", worktreeId: "wt" }),
      "cleanup",
      "terminal",
      "Merged · a local worktree still holds it",
    ],
  ];

  it.each(cases)("%s", (_name, item, group, kind, line, extra = {}) => {
    const turn = pullRequestTurn(item, NOW);
    expect(turn).toEqual({ group, kind, line, ...extra });
    // The group the list files it under is the same answer.
    expect(classifyPullRequest(item)).toBe(group);
  });

  it("offers Review only where the turn is a review of yours", () => {
    for (const [, item] of cases) {
      const turn = pullRequestTurn(item, NOW);
      if (turn.action)
        expect(turn.group === "your-turn" && !item.mine).toBe(true);
    }
  });

  it("never files unknown evidence in a personal group", () => {
    for (const [, item] of cases) {
      const turn = pullRequestTurn(item, NOW);
      if (turn.group === "done")
        expect(item.viewerReview?.standing?.verdict).toBe("approved");
      if (item.stale) expect(turn.group).toBe("other");
    }
  });
});

describe("the row: turn, or this head's Start review job", () => {
  const HEAD = "a".repeat(40);
  // A review asked of you: "Your turn", with the Review action, and failing
  // CI as the blocker the line does not say.
  const asked = pr({
    mine: false,
    author: "alex",
    reviewRequested: true,
    headSha: HEAD.toUpperCase(),
    ci: { state: "failure", total: 1 },
  });
  function job(
    state: PullRequestReviewJobState,
    patch: Partial<PullRequestReviewJob> = {},
  ): PullRequestReviewJob {
    return {
      id: `job-${state}`,
      projectId: "pa",
      provider: "forgejo",
      repositoryKey: "acme/pa",
      number: 7,
      headSha: HEAD,
      title: "Add the Pull Requests view",
      state,
      retryable: true,
      createdAt: 1,
      updatedAt: 1,
      ...patch,
    };
  }

  it("without a job is the turn's own line and action", () => {
    const row = pullRequestRow(asked);
    const turn = pullRequestTurn(asked);
    expect(row).toMatchObject({
      line: turn.line,
      tone: "turn",
      busy: false,
      action: { kind: "review" },
    });
    expect(
      pullRequestRow(pr({ review: { changesRequested: false } })).action,
    ).toEqual({
      kind: "open",
    });
  });

  it("states each in-flight stage, busy, with Open", () => {
    const lines = {
      queued: "Review queued",
      preparing: "Preparing review checkout",
      starting: "Starting review session",
    } as const;
    for (const [state, line] of Object.entries(lines)) {
      expect(
        pullRequestRow(asked, job(state as PullRequestReviewJobState)),
      ).toMatchObject({
        line,
        tone: "progress",
        busy: true,
        action: { kind: "open" },
      });
    }
  });

  it("offers a started job's session, never opening it", () => {
    expect(
      pullRequestRow(asked, job("started", { sessionId: "s-1" })),
    ).toMatchObject({
      line: "Review session started",
      tone: "success",
      busy: false,
      action: { kind: "open-session", sessionId: "s-1" },
    });
    // Nothing to open but the page.
    expect(pullRequestRow(asked, job("started")).action).toEqual({
      kind: "open",
    });
  });

  it("states a failure with its reason's first sentence, and Retry where it may help", () => {
    const reason =
      "The checkout on retry-backoff has uncommitted changes. Commit or stash them, then retry.";
    for (const state of ["failed", "refused"] as const) {
      const row = pullRequestRow(asked, job(state, { reason }));
      expect(row).toMatchObject({
        line: "Review failed · The checkout on retry-backoff has uncommitted changes",
        title: `Review failed · ${reason}`,
        tone: "failure",
        action: { kind: "retry", jobId: `job-${state}` },
      });
    }
    expect(pullRequestRow(asked, job("failed")).line).toBe("Review failed");
  });

  it("falls back to the turn's action where a retry cannot help", () => {
    const notRetryable = job("refused", {
      reason: "#7 was closed before its review started.",
      retryable: false,
    });
    expect(pullRequestRow(asked, notRetryable)).toMatchObject({
      line: "Review failed · #7 was closed before its review started",
      action: { kind: "review" },
    });
    const own = pr({ review: { changesRequested: false }, headSha: HEAD });
    expect(pullRequestRow(own, notRetryable).action).toEqual({ kind: "open" });
  });

  it("never moves the row between groups or drops the blocker", () => {
    const turn = pullRequestTurn(asked);
    expect(turn.blocker).toBe("CI failed");
    for (const state of [
      "queued",
      "preparing",
      "starting",
      "started",
      "refused",
      "failed",
    ] as const) {
      const row = pullRequestRow(asked, job(state, { sessionId: "s-1" }));
      expect(row.turn.group).toBe(turn.group);
      expect(row.turn.blocker).toBe("CI failed");
    }
  });

  it("lets a job for an older head say nothing", () => {
    const older = job("failed", { headSha: "b".repeat(40) });
    expect(pullRequestRow(asked, older)).toEqual(pullRequestRow(asked));
    // A row whose head is unknown cannot prove the job is for it.
    const { headSha: _head, ...unknownHead } = asked;
    expect(pullRequestRow(unknownHead, job("queued")).busy).toBe(false);
  });

  it("keeps a terminal row's cleanup line and action under a current-head job", () => {
    for (const state of ["merged", "closed"] as const) {
      const done = pr({ state, worktreeId: "wt", headSha: HEAD });
      for (const jobState of ["queued", "started", "failed"] as const) {
        const row = pullRequestRow(
          done,
          job(jobState, { sessionId: "s-1", reason: "It broke." }),
        );
        expect(row).toEqual(pullRequestRow(done));
        expect(row.line).toMatch(/· a local worktree still holds it$/);
        expect(row.turn.group).toBe("cleanup");
      }
    }
  });

  it("lets a current-head job speak on a stale row, which stays in Other", () => {
    const lastKnown = pr({
      ...asked,
      stale: { observedAt: Date.now() - 3 * 3_600_000, reason: "failed" },
    });
    expect(pullRequestRow(lastKnown).line).toMatch(/^Last known /);
    expect(pullRequestRow(lastKnown, job("preparing"))).toMatchObject({
      line: "Preparing review checkout",
      busy: true,
      action: { kind: "open" },
      turn: { group: "other", kind: "stale" },
    });
    expect(
      pullRequestRow(lastKnown, job("failed", { reason: "No checkout." })),
    ).toMatchObject({
      line: "Review failed · No checkout",
      action: { kind: "retry", jobId: "job-failed" },
    });
  });
});

describe("replies to you", () => {
  const HEAD = "a".repeat(40);
  const OLD = "b".repeat(40);
  const NOW = Date.UTC(2026, 11, 19, 12);
  const review = (
    verdict: "approved" | "changes-requested",
    commitSha = HEAD,
  ): PullRequestViewerReview => {
    const entry = {
      id: `r-${verdict}`,
      verdict,
      submittedAt: NOW - 7_200_000,
      commitSha,
    };
    return { login: "me", latest: entry, standing: entry };
  };
  const reply = (
    id: string,
    author: string | undefined,
    patch: Partial<PullRequestReply> = {},
  ): PullRequestReply => ({
    id,
    ...(author ? { author } : {}),
    at: NOW - 600_000,
    url: `https://github.com/acme/pa/pull/7#${id}`,
    ...patch,
  });
  const part = (
    replies: PullRequestReply[],
    incomplete?: PullRequestReplyPart["incomplete"],
  ): PullRequestReplyPart => ({
    replies,
    count: replies.length,
    ...(incomplete ? { incomplete } : {}),
  });
  const NONE = part([]);
  /** A patch may name a field `undefined` to leave it out (unread evidence). */
  const theirs = (
    patch: {
      [K in keyof PullRequestInventoryItem]?:
        PullRequestInventoryItem[K] | undefined;
    } = {},
  ): PullRequestInventoryItem => {
    const item: Record<string, unknown> = {
      ...pr({
        provider: "github",
        mine: false,
        author: "alex",
        headSha: HEAD,
        ci: { state: "success", total: 3 },
        review: { changesRequested: false },
        mergeable: true,
        viewerReview: review("approved"),
      }),
      ...patch,
    };
    for (const key of Object.keys(item))
      if (item[key] === undefined) delete item[key];
    return item as unknown as PullRequestInventoryItem;
  };
  const replies = (
    threads: PullRequestReplyPart,
    comments: PullRequestReplyPart = NONE,
  ) => ({ viewerReplies: { login: "me", threads, comments } });

  it("puts an unseen reply in your review thread on your turn", () => {
    const item = theirs(
      replies(part([reply("PRRC_1", "ana"), reply("PRRC_2", "lee")])),
    );
    expect(pullRequestTurn(item, NOW)).toEqual({
      group: "your-turn",
      kind: "replied",
      line: "ana replied to your review · 2 new",
      action: "view-reply",
      reply: {
        url: "https://github.com/acme/pa/pull/7#PRRC_1",
        ids: ["PRRC_1", "PRRC_2"],
      },
    });
  });

  it("puts an unseen top-level comment alone on your turn as a comment", () => {
    const item = theirs(replies(NONE, part([reply("IC_9", "sam")])));
    expect(pullRequestTurn(item, NOW)).toEqual({
      group: "your-turn",
      kind: "commented",
      line: "sam commented",
      action: "view-comment",
      reply: { url: "https://github.com/acme/pa/pull/7#IC_9", ids: ["IC_9"] },
    });
  });

  it("leads with thread replies and marks only those from the row", () => {
    const item = theirs(
      replies(part([reply("PRRC_1", "ana")]), part([reply("IC_9", "sam")])),
    );
    const turn = pullRequestTurn(item, NOW);
    expect(turn.kind).toBe("replied");
    expect(turn.reply?.ids).toEqual(["PRRC_1"]);
  });

  it("outranks a head changed since your review, keeping one action", () => {
    const item = theirs({
      viewerReview: review("changes-requested", OLD),
      ...replies(part([reply("PRRC_1", "ana")])),
    });
    const turn = pullRequestTurn(item, NOW);
    expect(turn.kind).toBe("replied");
    expect(turn.action).toBe("view-reply");
  });

  it("names nobody it cannot prove", () => {
    const item = theirs(replies(part([reply("PRRC_1", undefined)])));
    expect(pullRequestTurn(item, NOW).line).toBe(
      "Someone replied to your review",
    );
  });

  it("falls through to the review rules once every reply is seen", () => {
    const seen = reply("PRRC_1", "ana", { seen: true });
    for (const base of [
      theirs(),
      theirs({ viewerReview: review("changes-requested") }),
      theirs({ viewerReview: review("changes-requested", OLD) }),
    ]) {
      const item = {
        ...base,
        ...replies(part([seen]), part([{ ...seen, id: "IC_1" }])),
      };
      expect(pullRequestTurn(item, NOW)).toEqual(pullRequestTurn(base, NOW));
    }
    // Approved on this head with a seen reply: still done for now.
    expect(pullRequestTurn(theirs(replies(part([seen]))), NOW).group).toBe(
      "done",
    );
  });

  it("claims nothing from a partial read with nothing unseen listed", () => {
    for (const incomplete of ["truncated", "unreadable"] as const) {
      for (const base of [
        theirs(),
        theirs({ viewerReview: review("changes-requested") }),
        theirs({ headSha: undefined }),
      ]) {
        const item = {
          ...base,
          ...replies(part([], incomplete), part([], incomplete)),
        };
        expect(pullRequestTurn(item, NOW)).toEqual(pullRequestTurn(base, NOW));
      }
    }
    // Unknown stays unknown: never moved into done by the reply evidence.
    const unknownHead = theirs({
      headSha: undefined,
      ...replies(part([], "truncated")),
    });
    expect(pullRequestTurn(unknownHead, NOW).group).toBe("other");
  });

  it("keeps proven but unlisted replies on your turn, never in done", () => {
    // 57 found, the newest 50 listed and all of them read: the server counts
    // 7 older, unlisted ones you have not read on this head.
    const listed = Array.from({ length: 50 }, (_, n) =>
      reply(`PRRC_${n}`, "ana", { seen: true }),
    );
    const capped = {
      replies: listed,
      count: 57,
      incomplete: "truncated" as const,
    };
    const item = theirs(replies(capped));
    expect(pullRequestTurn(theirs(), NOW).group).toBe("done");
    expect(pullRequestTurn(item, NOW)).toEqual({
      group: "your-turn",
      kind: "replied",
      line: "Others replied to your review · 7 new",
      action: "view-reply",
      // The pull request itself: no listed reply is unread, and the row
      // marks no unlisted id (the detail page's Mark as read does).
      reply: { url: item.url, ids: [] },
    });
    expect(pullRequestTurn(theirs(replies(NONE, capped)), NOW)).toMatchObject({
      group: "your-turn",
      kind: "commented",
      line: "Others commented · 7 new",
      action: "view-comment",
      reply: { ids: [] },
    });
    // One listed unread among them: its link, its id, and the full count.
    const mixed = theirs(
      replies({
        ...capped,
        replies: [...listed.slice(0, 49), reply("PRRC_49", "lee")],
      }),
    );
    expect(pullRequestTurn(mixed, NOW)).toMatchObject({
      line: "lee replied to your review · 8 new",
      reply: {
        url: "https://github.com/acme/pa/pull/7#PRRC_49",
        ids: ["PRRC_49"],
      },
    });
  });

  it("lets an explicit review request keep its Review", () => {
    const item = theirs({
      reviewRequested: true,
      ...replies(part([reply("PRRC_1", "ana")])),
    });
    expect(pullRequestTurn(item, NOW)).toMatchObject({
      kind: "re-requested",
      action: "review",
    });
  });

  it("lists the unseen replies for the detail page, threads first", () => {
    const item = theirs(
      replies(
        part(
          [reply("PRRC_1", "ana", { seen: true }), reply("PRRC_2", "ana")],
          "truncated",
        ),
        part([reply("IC_9", "sam")]),
      ),
    );
    expect(pullRequestUnseenReplies(item)).toEqual({
      replies: [
        { ...reply("PRRC_2", "ana"), kind: "thread" },
        { ...reply("IC_9", "sam"), kind: "comment" },
      ],
      unlisted: 0,
      incomplete: true,
    });
    expect(pullRequestUnseenReplies(theirs())).toEqual({
      replies: [],
      unlisted: 0,
      incomplete: false,
    });
  });

  describe("the row: a reply and this head's Start review job", () => {
    const replied = () => theirs(replies(part([reply("PRRC_1", "ana")])));
    const job = (
      state: PullRequestReviewJobState,
      patch: Partial<PullRequestReviewJob> = {},
    ): PullRequestReviewJob => ({
      id: `job-${state}`,
      projectId: "pa",
      provider: "github",
      repositoryKey: "acme/pa",
      number: 7,
      headSha: HEAD,
      title: "Add the Pull Requests view",
      state,
      retryable: true,
      createdAt: 1,
      updatedAt: 1,
      ...patch,
    });
    const VIEW_REPLY = {
      kind: "reply",
      reply: {
        url: "https://github.com/acme/pa/pull/7#PRRC_1",
        ids: ["PRRC_1"],
      },
    };

    it("without a job is the reply's line and View reply", () => {
      expect(pullRequestRow(replied(), undefined, NOW)).toMatchObject({
        line: "ana replied to your review",
        tone: "turn",
        action: VIEW_REPLY,
      });
    });

    it("lets an in-flight job take the line and Open, on your turn", () => {
      const row = pullRequestRow(replied(), job("preparing"), NOW);
      expect(row).toMatchObject({
        line: "Preparing review checkout",
        tone: "progress",
        busy: true,
        action: { kind: "open" },
      });
      expect(row.turn.group).toBe("your-turn");
      // The evidence is still the turn's: the detail page lists it.
      expect(row.turn.reply?.ids).toEqual(["PRRC_1"]);
    });

    it("offers a started job's session as Open review", () => {
      expect(
        pullRequestRow(replied(), job("started", { sessionId: "s-1" }), NOW),
      ).toMatchObject({
        line: "Review session started",
        action: { kind: "open-session", sessionId: "s-1" },
        turn: { group: "your-turn" },
      });
    });

    it("falls back to View reply where a failed job cannot be retried", () => {
      expect(
        pullRequestRow(
          replied(),
          job("failed", { retryable: false, reason: "Not allowed." }),
          NOW,
        ),
      ).toMatchObject({
        line: "Review failed · Not allowed",
        tone: "failure",
        action: VIEW_REPLY,
      });
    });

    it("ignores a job for an older head: the reply line, View reply", () => {
      expect(
        pullRequestRow(replied(), job("started", { headSha: OLD }), NOW),
      ).toMatchObject({
        line: "ana replied to your review",
        tone: "turn",
        action: VIEW_REPLY,
        turn: { group: "your-turn" },
      });
    });

    it("keeps a terminal row's cleanup line over replies and jobs", () => {
      const merged = theirs({
        state: "merged",
        worktreeId: "wt-1",
        ...replies(part([reply("PRRC_1", "ana")])),
      });
      for (const current of [undefined, job("started", { sessionId: "s-1" })])
        expect(pullRequestRow(merged, current, NOW)).toMatchObject({
          line: "Merged · a local worktree still holds it",
          tone: "turn",
          action: { kind: "open" },
          turn: { group: "cleanup", kind: "terminal" },
        });
    });
  });
});

describe("ordering", () => {
  it("puts the most recently updated first", () => {
    const view = buildPullRequestInbox([
      pr({ number: 1, updatedAt: 10 }),
      pr({ number: 2, updatedAt: 30 }),
      pr({ number: 3, updatedAt: 20 }),
    ]);
    expect(view.groups[0]!.items.map((item) => item.number)).toEqual([2, 3, 1]);
  });

  it("sorts an unknown timestamp last rather than first", () => {
    // Absent means unknown, and unknown must not win the top of the list.
    const view = buildPullRequestInbox([
      pr({ number: 1 }),
      pr({ number: 2, updatedAt: 5 }),
    ]);
    expect(view.groups[0]!.items.map((item) => item.number)).toEqual([2, 1]);
  });

  it("is TOTAL: a tie resolves by row id, both ways round", () => {
    const a = pr({ number: 1, updatedAt: 9 });
    const b = pr({ number: 2, updatedAt: 9 });
    expect(comparePullRequests(a, b)).toBeLessThan(0);
    expect(comparePullRequests(b, a)).toBeGreaterThan(0);
    expect(comparePullRequests(a, a)).toBe(0);
  });

  it("separates the same number in two repositories", () => {
    // One project can hold two of them (a `pushurl` repository), and every
    // repository has a #7 — so the number alone is not an identity. The server
    // emits exactly this pair (`pullRequestInventory.test.ts`).
    const here = pr();
    const elsewhere = pr({
      repositoryKey: "acme/other",
      repoWebUrl: "https://forge/acme/other",
    });
    expect(pullRequestRowId(here)).not.toBe(pullRequestRowId(elsewhere));
    expect(comparePullRequests(here, elsewhere)).not.toBe(0);
    // And the target each row hands back addresses only its own.
    expect(isPullRequestTarget(here, pullRequestTargetOf(here))).toBe(true);
    expect(isPullRequestTarget(elsewhere, pullRequestTargetOf(here))).toBe(
      false,
    );
  });

  it("separates the same owner/repo under two providers", () => {
    // `owner/repo` is unique within a provider, not across them.
    const forgejo = pr();
    const github = pr({
      provider: "github",
      repoWebUrl: "https://github.com/acme/pa",
    });
    expect(pullRequestRowId(forgejo)).not.toBe(pullRequestRowId(github));
    expect(comparePullRequests(forgejo, github)).not.toBe(0);
    expect(isPullRequestTarget(github, pullRequestTargetOf(forgejo))).toBe(
      false,
    );
  });
});

describe("filters", () => {
  it("keeps everything under the default view", () => {
    expect(matchesPullRequestView(pr(), DEFAULT_PULL_REQUEST_VIEW)).toBe(true);
    expect(pullRequestFilterCount(DEFAULT_PULL_REQUEST_VIEW)).toBe(0);
  });

  it("lists every reason a row matches, legacy rows as yours", () => {
    const followed = { since: 1, reasons: ["reviewed" as const] };
    expect(
      pullRequestReasonFilters(
        pr({
          mine: false,
          reviewRequested: true,
          followed,
          assignedToMe: true,
          teamReviewRequests: ["core"],
        }),
      ),
    ).toEqual(["needs-review", "following", "assigned", "team-review"]);
    expect(pullRequestReasonFilters(pr({ mine: false }))).toEqual(["yours"]);
    expect(
      pullRequestReasonFilters(pr({ state: "merged", reviewRequested: true })),
    ).toEqual(["cleanup"]);
  });

  it("keeps a row when ANY of its reasons is shown, whatever its turn", () => {
    const view = DEFAULT_PULL_REQUEST_VIEW;
    const followedRequest = pr({
      mine: false,
      reviewRequested: true,
      followed: { since: 1, reasons: ["review-requested"] },
    });
    expect(
      matchesPullRequestView(followedRequest, {
        ...view,
        reasons: ["following"],
      }),
    ).toBe(true);
    expect(
      matchesPullRequestView(followedRequest, { ...view, reasons: ["yours"] }),
    ).toBe(false);
    // Filters narrow; they never move a row to another turn.
    const shown = buildPullRequestInbox(
      [followedRequest, pr({ number: 9, review: { changesRequested: false } })],
      { view: { ...view, reasons: ["needs-review"] } },
    );
    expect(shown.groups.map((group) => group.id)).toEqual(["your-turn"]);
    expect(shown.total).toBe(1);
  });

  it("filters by project and by draft, and counts each filter once", () => {
    const view = DEFAULT_PULL_REQUEST_VIEW;
    expect(matchesPullRequestView(pr(), { ...view, projectId: "other" })).toBe(
      false,
    );
    expect(
      matchesPullRequestView(pr({ draft: true }), {
        ...view,
        hideDrafts: true,
      }),
    ).toBe(false);
    expect(
      pullRequestFilterCount({
        ...view,
        projectId: "other",
        reasons: ["yours"],
        hideDrafts: true,
      }),
    ).toBe(3);
  });

  it("keeps an unnarrowed legacy reason filter unnarrowed after Following is added", () => {
    const older = [
      "needs-review",
      "yours",
      "assigned",
      "team-review",
      "cleanup",
    ];
    expect(normalizePullRequestShownReasons(undefined, older)).toEqual(
      PULL_REQUEST_REASON_IDS,
    );
    expect(
      normalizePullRequestShownReasons(undefined, ["yours", "bogus"]),
    ).toEqual(["yours"]);
    expect(normalizePullRequestShownReasons(undefined)).toEqual(
      PULL_REQUEST_REASON_IDS,
    );
    // Saved under the current key, the same five mean Following is hidden.
    expect(normalizePullRequestShownReasons(older)).toEqual(older);
    // A migrated "every reason" shows a followed row nothing else lists.
    const followedOnly = pr({
      mine: false,
      followed: { since: 1, reasons: ["reviewed"] },
    });
    expect(
      matchesPullRequestView(followedOnly, {
        ...DEFAULT_PULL_REQUEST_VIEW,
        reasons: normalizePullRequestShownReasons(undefined, older),
      }),
    ).toBe(true);
    expect(
      matchesPullRequestView(followedOnly, {
        ...DEFAULT_PULL_REQUEST_VIEW,
        reasons: normalizePullRequestShownReasons(older),
      }),
    ).toBe(false);
  });
});

describe("reasons", () => {
  it("lists every reason, personal ones before the team", () => {
    expect(
      pullRequestReasons(
        pr({
          reviewRequested: true,
          mine: true,
          assignedToMe: true,
          teamReviewRequests: ["core"],
        }),
      ).map((reason) => reason.kind),
    ).toEqual(["review-requested", "author", "assignee", "team-review"]);
  });

  it("claims only the checkout for a terminal pull request", () => {
    expect(
      pullRequestReasons(pr({ state: "merged", worktreeId: "wt" })).map(
        (reason) => reason.kind,
      ),
    ).toEqual(["local-worktree"]);
    expect(pullRequestReasons(pr({ state: "merged" }))).toEqual([]);
  });
});

describe("session tree", () => {
  const session = (
    id: string,
    updatedAt: number,
    patch: Record<string, unknown> = {},
  ) =>
    ({
      id,
      title: id,
      createdAt: 0,
      updatedAt,
      messageCount: 1,
      ...patch,
    }) as unknown as Parameters<typeof pullRequestSessionTree>[0][number];

  it("shows a linked session in its whole spawn tree", () => {
    const rows = pullRequestSessionTree(
      [
        session("root", 1),
        session("impl", 3, { spawnedBySessionId: "root" }),
        session("review", 2, { spawnedBySessionId: "root" }),
        session("other", 9),
      ],
      ["impl"],
    );
    expect(rows.map((row) => [row.session.id, row.depth, row.linked])).toEqual([
      ["root", 1, false],
      ["impl", 2, true],
      ["review", 2, false],
    ]);
  });

  it("walks a spawn cycle once", () => {
    const rows = pullRequestSessionTree(
      [
        session("a", 1, { spawnedBySessionId: "b" }),
        session("b", 2, { spawnedBySessionId: "a" }),
      ],
      ["a"],
    );
    expect(new Set(rows.map((row) => row.session.id)).size).toBe(rows.length);
  });

  it("joins a session started in the checkout after the snapshot", () => {
    const sessions = [
      session("card", 1),
      session("fresh", 2, { worktreeId: "wt-1" }),
      session("elsewhere", 3, { worktreeId: "wt-2" }),
    ];
    expect(
      pullRequestSessionIds(
        { worktreeId: "wt-1", sessionIds: ["card"] },
        sessions,
      ),
    ).toEqual(["card", "fresh"]);
    // No checkout, or no list yet: the snapshot's ids, unchanged.
    const snapshot = ["card"];
    expect(pullRequestSessionIds({ sessionIds: snapshot }, sessions)).toBe(
      snapshot,
    );
    expect(
      pullRequestSessionIds({ worktreeId: "wt-1", sessionIds: snapshot }, null),
    ).toBe(snapshot);
  });
});

describe("status vocabulary", () => {
  it("distinguishes an unread CI from a head with no checks", () => {
    // Absent on an OPEN pull request is a provider we could not ask; on a
    // terminal one there is nothing left to have checked.
    expect(pullRequestCiState(pr()).tone).toBe("unknown");
    expect(pullRequestCiState(pr({ state: "merged" })).tone).toBe("none");
    expect(
      pullRequestCiState(pr({ ci: { state: "failure", total: 3 } })),
    ).toEqual({ tone: "failure", label: "CI failed (3 checks)" });
    expect(
      pullRequestCiState(pr({ ci: { state: "pending", total: 1 } })).label,
    ).toBe("CI running (1 check)");
  });

  it("never reports zero unresolved threads the provider could not count", () => {
    // `unresolvedThreads` is optional precisely because REST cannot always
    // tell, and a 0 there would read as "all resolved".
    expect(
      pullRequestReviewState(pr({ review: { changesRequested: false } })).tone,
    ).toBe("clear");
    expect(
      pullRequestReviewState(
        pr({ review: { changesRequested: false, unresolvedThreads: 2 } }),
      ),
    ).toEqual({ tone: "unresolved", label: "2 unresolved threads" });
    expect(
      pullRequestReviewState(pr({ review: { changesRequested: true } })).tone,
    ).toBe("changes-requested");
  });

  it("states an unread review as unknown, not as agreement", () => {
    expect(pullRequestReviewState(pr()).tone).toBe("unknown");
    expect(pullRequestReviewState(pr({ reviewRequested: true })).tone).toBe(
      "requested",
    );
  });

  describe("your own review", () => {
    const head = "b".repeat(40);
    const entry = <V extends PullRequestReviewVerdict>(
      verdict: V,
      submittedAt: number,
      commitSha = head,
    ) => ({ id: `r-${submittedAt}`, verdict, submittedAt, commitSha });

    it("states absent evidence as unknown, never as not reviewed", () => {
      const state = pullRequestViewerReviewState(pr({ headSha: head }));
      expect(state.tone).toBe("unknown");
      expect(state.evidence).toBe(false);
      expect(state.headChanged).toBe(false);
    });

    it("keeps a change request standing under a later comment", () => {
      const changes = entry("changes-requested", 1);
      const comment = entry("commented", 2);
      const state = pullRequestViewerReviewState(
        pr({
          headSha: head,
          viewerReview: { login: "me", latest: comment, standing: changes },
        }),
      );
      expect(state.tone).toBe("changes-requested");
      expect(state.label).toBe("You requested changes");
      expect(state.entry).toEqual(changes);
      expect(state.laterComment).toEqual(comment);
      expect(state.headChanged).toBe(false);
    });

    it("names approvals, comments and dismissals", () => {
      const approved = entry("approved", 1);
      expect(
        pullRequestViewerReviewState(
          pr({ viewerReview: { latest: approved, standing: approved } }),
        ).label,
      ).toBe("You approved");
      expect(
        pullRequestViewerReviewState(
          pr({
            viewerReview: { latest: entry("commented", 1), standing: null },
          }),
        ).label,
      ).toBe("You commented");
      const dismissed = entry("dismissed", 1);
      expect(
        pullRequestViewerReviewState(
          pr({ viewerReview: { latest: dismissed, standing: dismissed } }),
        ).tone,
      ).toBe("dismissed");
    });

    it("says none only when the provider proved it", () => {
      expect(
        pullRequestViewerReviewState(
          pr({ viewerReview: { latest: null, standing: null } }),
        ).tone,
      ).toBe("none");
      const truncated = pullRequestViewerReviewState(
        pr({ viewerReview: { login: "me", incomplete: "truncated" } }),
      );
      expect(truncated.tone).toBe("unknown");
      expect(truncated.evidence).toBe(true);
      expect(truncated.label).toMatch(/too many reviewers/);
    });

    it("keeps an unknown standing decision apart from a known comment", () => {
      const comment = entry("commented", 2);
      const state = pullRequestViewerReviewState(
        pr({
          viewerReview: {
            login: "me",
            latest: comment,
            incomplete: "truncated",
          },
        }),
      );
      expect(state.tone).toBe("commented");
      expect(state.standingKnown).toBe(false);
      expect(state.standingUnknown).toMatch(
        /whether you still request changes or approve is unknown \(.*too many reviewers/,
      );
      expect(pullRequestChangesRequestedBy(state)).toBe("unknown");
      // A comment beside a proven absence of verdicts settles it.
      const settled = pullRequestViewerReviewState(
        pr({ viewerReview: { latest: comment, standing: null } }),
      );
      expect(settled.standingUnknown).toBeUndefined();
      expect(pullRequestChangesRequestedBy(settled)).toBe("others");
    });

    it("says whose change request the aggregate is only from your standing decision", () => {
      const by = (viewerReview?: PullRequestInventoryItem["viewerReview"]) =>
        pullRequestChangesRequestedBy(
          pullRequestViewerReviewState(
            pr(viewerReview ? { viewerReview } : {}),
          ),
        );
      const changes = entry("changes-requested", 1);
      const approved = entry("approved", 1);
      const dismissed = entry("dismissed", 1);
      expect(by({ latest: changes, standing: changes })).toBe("including-you");
      expect(by({ latest: approved, standing: approved })).toBe("others");
      expect(by({ latest: dismissed, standing: dismissed })).toBe("others");
      expect(by({ latest: null, standing: null })).toBe("others");
      expect(by({ login: "me", incomplete: "unreadable" })).toBe("unknown");
      expect(by(undefined)).toBe("unknown");
    });

    it("flags a moved head only on two proven SHAs", () => {
      const old = entry("approved", 1, "a".repeat(40));
      expect(
        pullRequestViewerReviewState(
          pr({ headSha: head, viewerReview: { latest: old, standing: old } }),
        ).headChanged,
      ).toBe(true);
      // No provider head: nothing to compare against.
      expect(
        pullRequestViewerReviewState(
          pr({ viewerReview: { latest: old, standing: old } }),
        ).headChanged,
      ).toBe(false);
      // No reviewed commit: never filled from anything local.
      const { commitSha: _drop, ...bare } = old;
      expect(
        pullRequestViewerReviewState(
          pr({ headSha: head, viewerReview: { latest: bare, standing: bare } }),
        ).headChanged,
      ).toBe(false);
    });
  });

  it("never renders an unfinished mergeability check as a conflict", () => {
    // `null` is the provider still computing — GitHub right after a push, and
    // every Forgejo draft through the seam's mapping.
    expect(pullRequestMergeability(pr({ mergeable: null })).tone).toBe(
      "checking",
    );
    expect(pullRequestMergeability(pr({ mergeable: false })).tone).toBe(
      "conflicts",
    );
    expect(pullRequestMergeability(pr({ mergeable: true })).tone).toBe(
      "mergeable",
    );
    expect(pullRequestMergeability(pr()).tone).toBe("unknown");
    expect(pullRequestMergeability(pr({ state: "merged" })).tone).toBe(
      "not-applicable",
    );
  });

  it("marks a draft as its own state", () => {
    expect(pullRequestStateLabel(pr({ draft: true })).tone).toBe("draft");
    expect(pullRequestStateLabel(pr()).tone).toBe("open");
    expect(pullRequestStateLabel(pr({ state: "closed" })).tone).toBe("closed");
  });
});

describe("pullRequestMergeBlockedReason", () => {
  const mergeable = {
    mergeable: true,
    capabilities: { mergeMethods: ["squash" as const] },
  };

  it("blocks only on answers that are KNOWN", () => {
    expect(pullRequestMergeBlockedReason(pr(mergeable))).toBeUndefined();
    // Still being computed, and not read at all: neither is a conflict, and the
    // provider stays the authority on whether the merge is allowed.
    expect(
      pullRequestMergeBlockedReason(pr({ ...mergeable, mergeable: null })),
    ).toBeUndefined();
    expect(
      pullRequestMergeBlockedReason(
        pr({ capabilities: mergeable.capabilities }),
      ),
    ).toBeUndefined();
    expect(
      pullRequestMergeBlockedReason(pr({ ...mergeable, mergeable: false })),
    ).toMatch(/conflicts with main/);
  });

  it("fails closed on capabilities, and says why", () => {
    expect(pullRequestMergeBlockedReason(pr({ mergeable: true }))).toMatch(
      /could not be read, so no merge is offered/,
    );
    expect(
      pullRequestMergeBlockedReason(
        pr({ mergeable: true, capabilities: { unknownReason: "403" } }),
      ),
    ).toMatch(/\(403\)/);
    // An EMPTY set is a real answer, and a different sentence from unknown.
    expect(
      pullRequestMergeBlockedReason(
        pr({ mergeable: true, capabilities: { mergeMethods: [] } }),
      ),
    ).toMatch(/allows no merge method/);
  });

  it("blocks a draft, and says nothing about a terminal pull request", () => {
    expect(
      pullRequestMergeBlockedReason(pr({ ...mergeable, draft: true })),
    ).toMatch(/is a draft/);
    // Nothing to merge is not a blocked merge: the cleanup half still applies.
    expect(
      pullRequestMergeBlockedReason(pr({ state: "merged" })),
    ).toBeUndefined();
  });
});

describe("pullRequestDetailState", () => {
  const target = {
    projectId: "pa",
    provider: "forgejo" as const,
    repositoryKey: "acme/pa",
    number: 7,
  };

  it("is idle with nothing addressed", () => {
    expect(pullRequestDetailState(ready([pr()]), null).status).toBe("idle");
  });

  it("says LOADING, never 'not found', while the inventory is silent (R1)", () => {
    expect(pullRequestDetailState(loading(), target).status).toBe("loading");
  });

  it("says not-found only once the inventory answered", () => {
    expect(pullRequestDetailState(ready([]), target)).toEqual({
      status: "ready",
      data: null,
    });
  });

  it("keeps the item through a poll and through a failed poll (R2)", () => {
    const item = pr();
    expect(pullRequestDetailState(refreshing([item]), target)).toEqual({
      status: "refreshing",
      data: item,
    });
    expect(pullRequestDetailState(failed("boom", [item]), target)).toEqual({
      status: "error",
      error: "boom",
      data: item,
    });
  });

  it("carries a failure with no data as a plain error", () => {
    expect(pullRequestDetailState(failed("boom"), target)).toEqual({
      status: "error",
      error: "boom",
    });
  });

  it("resolves on ALL FOUR components, never on a subset", () => {
    // Every collision the server can actually produce, one per component:
    // another project's #7; the SAME project's other repository's #7 (a
    // `pushurl` fork); and the same `owner/repo` under the other provider,
    // which is only unique within one. Any of them answering here opens the
    // wrong pull request.
    expect(
      pullRequestDetailState(ready([pr({ projectId: "other" })]), target),
    ).toEqual({ status: "ready", data: null });
    expect(
      pullRequestDetailState(
        ready([
          pr({
            repositoryKey: "acme/pa-fork",
            repoWebUrl: "https://forge/acme/pa-fork",
          }),
        ]),
        target,
      ),
    ).toEqual({ status: "ready", data: null });
    expect(
      pullRequestDetailState(
        ready([
          pr({
            provider: "github",
            repoWebUrl: "https://github.com/acme/pa",
          }),
        ]),
        target,
      ),
    ).toEqual({ status: "ready", data: null });
  });
});

describe("join sources", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  const identify = (row: { id: string }) => row.id;

  it("resolves a present id however stale the list is", () => {
    for (const fresh of [true, false]) {
      expect(resolveJoinRows(["a"], { rows, fresh }, identify)).toEqual([
        { kind: "resolved", id: "a", row: rows[0] },
      ]);
    }
  });

  it("calls a missing id ABSENT only against a fresh list", () => {
    // The whole rule. A cold, stale or failed list is missing exactly what was
    // linked a moment ago, so quoting it as evidence is how a refresh
    // announces that a pull request has no Task.
    expect(resolveJoinRows(["z"], { rows, fresh: true }, identify)).toEqual([
      { kind: "absent", id: "z" },
    ]);
    expect(resolveJoinRows(["z"], { rows, fresh: false }, identify)).toEqual([
      { kind: "pending", id: "z" },
    ]);
    expect(
      resolveJoinRows(
        ["z"],
        { rows, fresh: false, error: "unavailable" },
        identify,
      ),
    ).toEqual([{ kind: "pending", id: "z" }]);
    expect(
      resolveJoinRows(["z"], { rows: null, fresh: true }, identify),
    ).toEqual([{ kind: "pending", id: "z" }]);
  });

  it("maps app state onto the three sources WITH their currency", () => {
    // The guard against the one-character regression: a future `?? []` or a
    // dropped `fresh` here turns "not answered yet" into "there are none".
    const state = {
      worktrees: [],
      worktreesFresh: true,
      worktreeListError: null,
      taskList: null,
      taskListFresh: false,
      taskListError: "Task list unavailable",
      sessions: [],
      sessionListFresh: true,
    };
    expect(pullRequestJoinSources(state)).toEqual({
      worktrees: { rows: [], fresh: true },
      sessions: { rows: [], fresh: true },
      // An unanswered Task list stays NULL — never `[]` — and carries its
      // failure so the page can state it beside whatever it retained.
      tasks: { rows: null, fresh: false, error: "Task list unavailable" },
    });
  });

  it("reads each source's OWN current-episode freshness", () => {
    // Sessions in particular: `hooks/useAssistant.ts` owns that flag because
    // the derivation that looks right (`connected && hydrationSource ===
    // "live"`) is historical and blesses previous-episode rows in the
    // reconnect window. This mapper must read the flag, never re-derive it.
    const base = {
      worktrees: null,
      worktreesFresh: false,
      worktreeListError: null,
      taskList: null,
      taskListFresh: false,
      taskListError: null,
      sessions: [],
      sessionListFresh: true,
    };
    expect(pullRequestJoinSources(base).sessions.fresh).toBe(true);
    expect(
      pullRequestJoinSources({ ...base, sessionListFresh: false }).sessions
        .fresh,
    ).toBe(false);
  });
});
