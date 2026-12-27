/**
 * The Watch helpers every surface shares (`docs/watches.md`): Jira links only
 * for a plain host and ordinary keys, which states have ended, and which
 * deliveries hold the prompt and run setting, and GitHub links only for an
 * exact owner/repo and pull request number.
 *   cd app/shared && pnpm exec vitest run watches.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  GITHUB_ACTIONS_RUN_CONCLUSIONS,
  GITHUB_ACTIONS_RUN_ID_MAX,
  githubActionsRunHref,
  githubActionsRunLocator,
  githubActionsRunMatchRef,
  githubActionsWorkflowEventHolds,
  githubActionsWorkflowHref,
  githubActionsWorkflowMatchRef,
  isGithubActionsWorkflowEvent,
  isGithubActionsWorkflowFile,
  parseGithubActionsRunId,
  parseGithubActionsRunUrl,
  GITHUB_COMMENT_AUTHORS,
  GITHUB_REVIEW_WATCH_EVENTS,
  GITHUB_WATCH_EVENTS,
  githubCiEventHolds,
  githubCommitHref,
  githubIssueCommentHref,
  githubIssueHref,
  githubIssuePageCommentHref,
  githubIssueWatchStartAllowed,
  GITHUB_ISSUE_WATCH_EVENTS,
  isGithubIssueWatchNumber,
  githubPullRequestHref,
  githubReviewCommentHref,
  githubReviewEventHolds,
  githubReviewHref,
  githubReviewRequestMatchRef,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
  githubWatchRepo,
  githubWatchSha,
  githubWatchStartAllowed,
  GMAIL_WATCH_SEEN_MAX,
  gmailThreadMatchRef,
  gmailWatchSender,
  gmailWatchThreadId,
  isGmailThreadId,
  isGithubPullRequestChangeEvent,
  GITHUB_GRAPHQL_INT_MAX,
  isGithubThreadPullNumber,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  jiraCommentHref,
  jiraIssueHref,
  mergedBuildWatchTarget,
  parseGithubReviewCommentLink,
  slackThreadHref,
  watchEnded,
  watchHasPendingMatch,
} from "./watches.ts";

describe("Jira links", () => {
  it("links an issue and a comment on a plain host", () => {
    expect(jiraIssueHref("acme.atlassian.net", "QA-7")).toBe(
      "https://acme.atlassian.net/browse/QA-7",
    );
    expect(
      jiraCommentHref({
        kind: "jiraComment",
        site: "acme.atlassian.net",
        issueKey: "QA-7",
        issueId: "1",
        commentId: "12",
        createdAtMs: 0,
      }),
    ).toBe("https://acme.atlassian.net/browse/QA-7?focusedCommentId=12");
  });

  it("refuses a site or key that could leave the issue page", () => {
    for (const site of ["evil.example/x", "user@host", "", "Acme.net"])
      expect(jiraIssueHref(site, "QA-7")).toBeUndefined();
    for (const key of ["qa-7", "QA-0", "QA-7/../x", "QA"])
      expect(jiraIssueHref("acme.atlassian.net", key)).toBeUndefined();
  });
});

describe("Slack links", () => {
  it("keeps exact microseconds in reply links on Slack's fixed origin", () => {
    expect(slackThreadHref("C123", "1717426730.000001")).toBe(
      "https://app.slack.com/archives/C123/p1717426730000001",
    );
    expect(
      slackThreadHref("C123", "1717426730.000001", "1717426730.000002"),
    ).toBe(
      "https://app.slack.com/archives/C123/p1717426730000002?thread_ts=1717426730.000001&cid=C123",
    );
  });
  it("rejects malformed or out-of-thread locators instead of using imported URL data", () => {
    for (const bad of ["C123/../evil", "https://evil.test", ["C123"], null])
      expect(slackThreadHref(bad, "1717426730.000001")).toBeUndefined();
    for (const bad of [
      "1717426730.000002&redirect=evil",
      "1717426730.0000030",
      "1717426730.000000",
      "1717426730.000001",
      1717426730.000002,
      null,
    ])
      expect(slackThreadHref("C123", "1717426730.000001", bad)).toBeUndefined();
  });
});

describe("GitHub pull request links", () => {
  it("links exactly owner/repo and a positive number on GitHub.com", () => {
    expect(githubPullRequestHref("acme/web.site", 7)).toBe(
      "https://github.com/acme/web.site/pull/7",
    );
    expect(githubWatchRepo("Octo-Org/repo_name-1")).toEqual({
      owner: "Octo-Org",
      repo: "repo_name-1",
    });
  });

  it("rejects links, paths, traversal and unsafe numbers instead of using imported data", () => {
    for (const bad of [
      "https://github.com/acme/web",
      "acme/web/pull/7",
      "acme",
      "acme/..",
      "acme/.",
      "-acme/web",
      "acme/we b",
      "acme/web?x=1",
      "acme/web#7",
      `${"a".repeat(40)}/web`,
      `acme/${"r".repeat(101)}`,
      7,
      undefined,
    ]) {
      expect(githubWatchRepo(bad)).toBeUndefined();
      expect(githubPullRequestHref(bad, 7)).toBeUndefined();
    }
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7", NaN]) {
      expect(isGithubWatchNumber(bad)).toBe(false);
      expect(githubPullRequestHref("acme/web", bad)).toBeUndefined();
    }
  });
});

describe("Watch state", () => {
  it("ends at completed or expired", () => {
    expect(watchEnded({ state: "active" })).toBe(false);
    expect(watchEnded({ state: "paused" })).toBe(false);
    expect(watchEnded({ state: "completed" })).toBe(true);
    expect(watchEnded({ state: "expired" })).toBe(true);
  });

  it("holds the prompt only while a match waits for or is in delivery", () => {
    expect(watchHasPendingMatch({})).toBe(false);
    for (const state of ["pending", "delivering"] as const)
      expect(watchHasPendingMatch({ delivery: { state, atMs: 1 } })).toBe(true);
    for (const state of ["delivered", "failed", "interrupted"] as const)
      expect(watchHasPendingMatch({ delivery: { state, atMs: 1 } })).toBe(
        false,
      );
  });
});

describe("GitHub CI Watch helpers", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";

  it("accepts exactly 40 hex digits and lowercases them", () => {
    expect(githubWatchSha(sha.toUpperCase())).toBe(sha);
    for (const bad of [
      sha.slice(0, 39),
      `${sha}0`,
      sha.slice(0, 7),
      "main",
      `refs/heads/${sha}`,
      `https://github.com/acme/web/commit/${sha}`,
      ` ${sha}`,
      `${sha.slice(0, 39)}g`,
      40,
      null,
    ])
      expect(githubWatchSha(bad)).toBeUndefined();
  });

  it("links a commit only for an exact repository and a lowercase full SHA", () => {
    expect(githubCommitHref("acme/web", sha)).toBe(
      `https://github.com/acme/web/commit/${sha}`,
    );
    for (const [repo, commit] of [
      ["acme/web", sha.toUpperCase()],
      ["acme/web", sha.slice(0, 12)],
      ["acme/web", `${sha}/../../evil`],
      ["https://evil.test/x", sha],
      ["acme/..", sha],
      ["acme/web", undefined],
    ] as const)
      expect(githubCommitHref(repo, commit)).toBeUndefined();
  });

  it("holds failed on a visible failure, completed on any finish, succeeded only on success", () => {
    const table = {
      none: [false, false, false],
      pending: [false, false, false],
      failing: [true, false, false],
      failure: [true, true, false],
      success: [false, true, true],
    } as const;
    for (const [outcome, [failed, completed, succeeded]] of Object.entries(
      table,
    )) {
      const o = outcome as keyof typeof table;
      expect(githubCiEventHolds("failed", o)).toBe(failed);
      expect(githubCiEventHolds("completed", o)).toBe(completed);
      expect(githubCiEventHolds("succeeded", o)).toBe(succeeded);
    }
  });
});

describe("GitHub pull request Watch events", () => {
  it("offers the lifecycle events, then a head change and a conflict", () => {
    expect(GITHUB_WATCH_EVENTS).toEqual([
      "merged",
      "closed",
      "reopened",
      "headChanged",
      "conflict",
    ]);
    expect(GITHUB_WATCH_EVENTS.filter(isGithubPullRequestChangeEvent)).toEqual([
      "headChanged",
      "conflict",
    ]);
    expect(isGithubPullRequestChangeEvent("HeadChanged")).toBe(false);
  });

  it("starts every event from now, but includes the current state only for merged and closed", () => {
    for (const event of GITHUB_WATCH_EVENTS) {
      expect(githubWatchStartAllowed(event, "now")).toBe(true);
      expect(githubWatchStartAllowed(event, "includeCurrent")).toBe(
        event === "merged" || event === "closed",
      );
      expect(githubWatchStartAllowed(event, "afterRoot")).toBe(false);
      expect(githubWatchStartAllowed(event, undefined)).toBe(false);
    }
    expect(githubWatchStartAllowed("other", "includeCurrent")).toBe(false);
  });
});

describe("GitHub review Watch helpers", () => {
  it("offers submitted, approved and changes requested; submitted holds any counted verdict", () => {
    expect(GITHUB_REVIEW_WATCH_EVENTS).toEqual([
      "submitted",
      "approved",
      "changesRequested",
    ]);
    const verdicts = ["approved", "changesRequested", "commented"] as const;
    expect(
      GITHUB_REVIEW_WATCH_EVENTS.map((event) =>
        verdicts.filter((verdict) => githubReviewEventHolds(event, verdict)),
      ),
    ).toEqual([verdicts, ["approved"], ["changesRequested"]]);
  });

  it("links a review as its pull request's anchor, large IDs exactly, and nothing unsafe", () => {
    expect(githubReviewHref("acme/web", 7, 3_520_011_234)).toBe(
      "https://github.com/acme/web/pull/7#pullrequestreview-3520011234",
    );
    expect(githubReviewHref("acme/web", 7, Number.MAX_SAFE_INTEGER)).toBe(
      `https://github.com/acme/web/pull/7#pullrequestreview-${Number.MAX_SAFE_INTEGER}`,
    );
    for (const id of [0, -1, 1.5, "9", Number.MAX_SAFE_INTEGER + 1, NaN, null])
      expect(githubReviewHref("acme/web", 7, id)).toBeUndefined();
    expect(githubReviewHref("acme/../web", 7, 9)).toBeUndefined();
    expect(githubReviewHref("acme/web", 0, 9)).toBeUndefined();
  });
});

describe("GitHub review discussion helpers", () => {
  it("parses only an exact original inline comment link, trimmed, into its locator", () => {
    expect(
      parseGithubReviewCommentLink(
        "  https://github.com/acme/web/pull/7#discussion_r51\n",
      ),
    ).toEqual({ repo: "acme/web", number: 7, rootCommentId: 51 });
    expect(
      parseGithubReviewCommentLink(
        `https://github.com/o-1/r.x_y/pull/999999999999#discussion_r${Number.MAX_SAFE_INTEGER}`,
      ),
    ).toEqual({
      repo: "o-1/r.x_y",
      number: 999_999_999_999,
      rootCommentId: Number.MAX_SAFE_INTEGER,
    });
    for (const bad of [
      undefined,
      51,
      "",
      "acme/web#7",
      "http://github.com/acme/web/pull/7#discussion_r51",
      "https://www.github.com/acme/web/pull/7#discussion_r51",
      "https://github.com:443/acme/web/pull/7#discussion_r51",
      "https://user@github.com/acme/web/pull/7#discussion_r51",
      "https://GitHub.com/acme/web/pull/7#discussion_r51",
      "https://github.com/acme/web/pull/7",
      "https://github.com/acme/web/pull/7/files#discussion_r51",
      "https://github.com/acme/web/pull/7?x=1#discussion_r51",
      "https://github.com/acme/web/pull/7#discussion_r51x",
      "https://github.com/acme/web/pull/7#discussion_r",
      "https://github.com/acme/web/pull/7#issuecomment-51",
      "https://github.com/acme/web/pull/7#pullrequestreview-51",
      "https://github.com/acme/web/issues/7#discussion_r51",
      "https://github.com/acme/web/pull/07#discussion_r51",
      "https://github.com/acme/web/pull/0#discussion_r51",
      "https://github.com/acme/web/pull/7#discussion_r051",
      "https://github.com/acme/web/pull/7#discussion_r0",
      "https://github.com/acme/web/pull/1000000000000#discussion_r51",
      `https://github.com/acme/web/pull/7#discussion_r${Number.MAX_SAFE_INTEGER + 1}`,
      "https://github.com/acme/../pull/7#discussion_r51",
      "https://github.com/acme/%2e%2e/pull/7#discussion_r51",
      "https://github.com/acme/web/extra/pull/7#discussion_r51",
      "https://github.com/acme/we b/pull/7#discussion_r51",
    ])
      expect([bad, parseGithubReviewCommentLink(bad)]).toEqual([
        bad,
        undefined,
      ]);
  });

  it("bounds the pull request number to 12 digits", () => {
    expect(isGithubThreadPullNumber(999_999_999_999)).toBe(true);
    for (const bad of [0, 1_000_000_000_000, 1.5, "7", -7])
      expect(isGithubThreadPullNumber(bad)).toBe(false);
  });

  it("bounds a resolution Watch's pull request number to a GraphQL Int", () => {
    expect(GITHUB_GRAPHQL_INT_MAX).toBe(2_147_483_647);
    expect(isGithubThreadResolutionPullNumber(1)).toBe(true);
    expect(isGithubThreadResolutionPullNumber(2_147_483_647)).toBe(true);
    for (const bad of [0, 2_147_483_648, 999_999_999_999, 1.5, "7", -7, null])
      expect(isGithubThreadResolutionPullNumber(bad)).toBe(false);
  });

  it("links a comment as its pull request's discussion anchor, and nothing unsafe", () => {
    expect(githubReviewCommentHref("acme/web", 7, 51)).toBe(
      "https://github.com/acme/web/pull/7#discussion_r51",
    );
    for (const id of [0, -1, 1.5, "9", Number.MAX_SAFE_INTEGER + 1, null])
      expect(githubReviewCommentHref("acme/web", 7, id)).toBeUndefined();
    expect(githubReviewCommentHref("acme/../web", 7, 9)).toBeUndefined();
    expect(githubReviewCommentHref("acme/web", 0, 9)).toBeUndefined();
  });
});

describe("GitHub pull request comment helpers", () => {
  it("offers exactly everyone, bots and one user, never an implicit default", () => {
    expect(GITHUB_COMMENT_AUTHORS).toEqual(["all", "bots", "user"]);
  });

  it("takes a bare GitHub username of 1 to 39 characters, never an @, a link or padding", () => {
    for (const login of [
      "a",
      "Ada-Lovelace",
      "dependabot",
      "a_b",
      "a".repeat(39),
    ])
      expect([login, isGithubWatchLogin(login)]).toEqual([login, true]);
    for (const bad of [
      "",
      "@ada",
      " ada",
      "ada ",
      "-ada",
      "ada-",
      "_ada",
      "a".repeat(40),
      "ada lovelace",
      "https://github.com/ada",
      "ada/web",
      "ada\n",
      "äda",
      9001,
      null,
    ])
      expect([bad, isGithubWatchLogin(bad)]).toEqual([bad, false]);
  });

  it("links a general comment as its pull request's issuecomment anchor, large IDs exactly, and nothing unsafe", () => {
    expect(githubIssueCommentHref("acme/web", 7, 101)).toBe(
      "https://github.com/acme/web/pull/7#issuecomment-101",
    );
    expect(githubIssueCommentHref("acme/web", 7, Number.MAX_SAFE_INTEGER)).toBe(
      `https://github.com/acme/web/pull/7#issuecomment-${Number.MAX_SAFE_INTEGER}`,
    );
    for (const id of [0, -1, 1.5, "9", Number.MAX_SAFE_INTEGER + 1, null])
      expect(githubIssueCommentHref("acme/web", 7, id)).toBeUndefined();
    expect(githubIssueCommentHref("acme/../web", 7, 9)).toBeUndefined();
    expect(
      githubIssueCommentHref("https://github.com/acme/web", 7, 9),
    ).toBeUndefined();
    expect(githubIssueCommentHref("acme/web", 0, 9)).toBeUndefined();
  });
});

describe("GitHub issue Watch helpers", () => {
  it("has exactly the two events", () => {
    expect(GITHUB_ISSUE_WATCH_EVENTS).toEqual(["closed", "reopened"]);
  });

  it("allows includeCurrent only for closed, and now for both events", () => {
    expect(githubIssueWatchStartAllowed("closed", "now")).toBe(true);
    expect(githubIssueWatchStartAllowed("reopened", "now")).toBe(true);
    expect(githubIssueWatchStartAllowed("closed", "includeCurrent")).toBe(true);
    expect(githubIssueWatchStartAllowed("reopened", "includeCurrent")).toBe(
      false,
    );
    for (const [event, start] of [
      ["merged", "now"],
      ["Closed", "now"],
      ["closed", "afterRoot"],
      ["closed", undefined],
      [undefined, "now"],
      ["closed", { kind: "now" }],
    ])
      expect([
        event,
        start,
        githubIssueWatchStartAllowed(event, start),
      ]).toEqual([event, start, false]);
  });

  it("takes a positive whole number GraphQL reads as an Int", () => {
    expect(isGithubIssueWatchNumber(1)).toBe(true);
    expect(isGithubIssueWatchNumber(GITHUB_GRAPHQL_INT_MAX)).toBe(true);
    for (const bad of [0, -1, 1.5, GITHUB_GRAPHQL_INT_MAX + 1, "7", NaN, null])
      expect([bad, isGithubIssueWatchNumber(bad)]).toEqual([bad, false]);
  });

  it("links an issue only from an exact owner/repo and valid number, never a pull request path", () => {
    expect(githubIssueHref("acme/web.site", 26_242)).toBe(
      "https://github.com/acme/web.site/issues/26242",
    );
    for (const bad of [
      "acme",
      "acme/web/issues",
      "https://github.com/acme/web",
      "../web",
      "",
      7,
    ])
      expect(githubIssueHref(bad, 7)).toBeUndefined();
    for (const bad of [0, -3, 1.5, GITHUB_GRAPHQL_INT_MAX + 1, "7", null])
      expect(githubIssueHref("acme/web", bad)).toBeUndefined();
  });
});

describe("GitHub issue comment helpers", () => {
  it("links a comment as its issue's issuecomment anchor, large IDs exactly, while the pull request comment link stays on the pull request", () => {
    expect(githubIssuePageCommentHref("acme/web", 26_242, 101)).toBe(
      "https://github.com/acme/web/issues/26242#issuecomment-101",
    );
    expect(
      githubIssuePageCommentHref(
        "acme/web",
        GITHUB_GRAPHQL_INT_MAX,
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe(
      `https://github.com/acme/web/issues/${GITHUB_GRAPHQL_INT_MAX}#issuecomment-${Number.MAX_SAFE_INTEGER}`,
    );
    expect(githubIssueCommentHref("acme/web", 26_242, 101)).toBe(
      "https://github.com/acme/web/pull/26242#issuecomment-101",
    );
  });

  it("links nothing for an unsafe repository, issue number or comment ID", () => {
    for (const id of [0, -1, 1.5, "9", Number.MAX_SAFE_INTEGER + 1, null])
      expect(githubIssuePageCommentHref("acme/web", 7, id)).toBeUndefined();
    for (const repo of [
      "acme/../web",
      "https://github.com/acme/web",
      "acme/web/issues",
      "",
      7,
    ])
      expect(githubIssuePageCommentHref(repo, 7, 9)).toBeUndefined();
    for (const number of [0, -3, 1.5, GITHUB_GRAPHQL_INT_MAX + 1, "7", null])
      expect(githubIssuePageCommentHref("acme/web", number, 9)).toBeUndefined();
  });
});

describe("GitHub review request match refs", () => {
  const ref = (numbers: unknown[], extra: Record<string, unknown> = {}) => ({
    id: "b",
    count: numbers.length,
    matchedAtMs: 1,
    reviewRequests: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "both",
      numbers,
      current: false,
      ...extra,
    },
  });

  it("returns a fresh exact copy of every recipient, a Once match and the 1,000-number bound", () => {
    expect(GITHUB_REVIEW_REQUEST_RECIPIENTS).toEqual(["me", "teams", "both"]);
    for (const recipient of GITHUB_REVIEW_REQUEST_RECIPIENTS) {
      const match = ref([2, 5, 6], { recipient, current: true });
      const read = githubReviewRequestMatchRef(match);
      expect(read).toEqual(match.reviewRequests);
      expect(read).not.toBe(match.reviewRequests);
      expect(read!.numbers).not.toBe(match.reviewRequests.numbers);
    }
    expect(githubReviewRequestMatchRef(ref([7]))?.numbers).toEqual([7]);
    const most = Array.from({ length: 1000 }, (_, index) => index + 1);
    expect(githubReviewRequestMatchRef(ref(most))?.numbers).toHaveLength(1000);
    expect(githubReviewRequestMatchRef(ref([...most, 1001]))).toBeUndefined();
    expect(
      githubReviewRequestMatchRef(ref([GITHUB_GRAPHQL_INT_MAX]))?.numbers,
    ).toEqual([GITHUB_GRAPHQL_INT_MAX]);
  });

  it("refuses unsorted, repeated or invalid numbers, a wrong count, extra or missing keys and any other ref kind", () => {
    for (const numbers of [
      [],
      [5, 2],
      [2, 2],
      [0],
      [-1],
      [1.5],
      ["3"],
      [GITHUB_GRAPHQL_INT_MAX + 1],
      [null],
    ])
      expect(githubReviewRequestMatchRef(ref(numbers))).toBeUndefined();
    expect(
      githubReviewRequestMatchRef({ ...ref([2, 5]), count: 1 }),
    ).toBeUndefined();
    for (const extra of [
      { recipient: "everyone" },
      { recipient: undefined },
      { repo: "acme/../web" },
      { repo: "https://github.com/acme/web" },
      { kind: "githubPullRequestState" },
      { current: "yes" },
      { url: "https://github.com/acme/web/pull/2" },
      { requestIds: ["RR_1"] },
    ])
      expect(githubReviewRequestMatchRef(ref([2], extra))).toBeUndefined();
    const { current: _current, ...missing } = ref([2]).reviewRequests;
    expect(
      githubReviewRequestMatchRef({ count: 1, reviewRequests: missing }),
    ).toBeUndefined();
    for (const other of [
      "comments",
      "replies",
      "pullRequest",
      "ci",
      "reviews",
      "threadReplies",
      "threadResolution",
      "prComments",
      "issue",
      "issueComments",
      "actionsRun",
    ])
      expect(
        githubReviewRequestMatchRef({ ...ref([2]), [other]: [] }),
      ).toBeUndefined();
    for (const value of [null, undefined, "x", 7, [], { count: 1 }])
      expect(githubReviewRequestMatchRef(value)).toBeUndefined();
  });
});

describe("GitHub Actions run locators", () => {
  const RUN = 51288089270;
  const URL = `https://github.com/acme/web/actions/runs/${RUN}`;

  it("reads only the exact run link GitHub shows, as typed", () => {
    expect(parseGithubActionsRunUrl(URL)).toEqual({
      repo: "acme/web",
      runId: RUN,
    });
    expect(
      parseGithubActionsRunUrl(
        "https://github.com/Octo-Org/web.site_x/actions/runs/1",
      ),
    ).toEqual({ repo: "Octo-Org/web.site_x", runId: 1 });
    expect(
      parseGithubActionsRunUrl(
        "https://github.com/acme/web/actions/runs/999999999999",
      ),
    ).toEqual({ repo: "acme/web", runId: 999_999_999_999 });
    for (const url of [
      `${URL}/`,
      `${URL}/attempts/2`,
      `${URL}/job/7`,
      `${URL}?pr=1`,
      `${URL}#x`,
      ` ${URL}`,
      `${URL}\n`,
      `http://github.com/acme/web/actions/runs/${RUN}`,
      `https://GITHUB.com/acme/web/actions/runs/${RUN}`,
      `https://www.github.com/acme/web/actions/runs/${RUN}`,
      `https://github.com:443/acme/web/actions/runs/${RUN}`,
      `https://u:p@github.com/acme/web/actions/runs/${RUN}`,
      `https://github.com//acme/web/actions/runs/${RUN}`,
      `https://github.com/acme/web/actions/runs/0${RUN}`,
      "https://github.com/acme/web/actions/runs/0",
      "https://github.com/acme/web/actions/runs/1000000000000",
      "https://github.com/acme/web/actions/runs/-1",
      "https://github.com/acme/%77eb/actions/runs/1",
      "https://github.com/acme/../actions/runs/1",
      "https://github.com/./web/actions/runs/1",
      "https://github.com/acme/web/actions/workflows/ci.yml",
      "https://github.com/acme/web/pull/5",
      "",
      7,
      null,
    ])
      expect([url, parseGithubActionsRunUrl(url)]).toEqual([url, undefined]);
  });

  it("reads run IDs only as canonical decimal from 1 to the twelve-digit bound", () => {
    expect(GITHUB_ACTIONS_RUN_ID_MAX).toBe(999_999_999_999);
    expect(parseGithubActionsRunId("1")).toBe(1);
    expect(parseGithubActionsRunId(String(RUN))).toBe(RUN);
    for (const text of [
      "0",
      "01",
      " 1",
      "1 ",
      "1.0",
      "1e3",
      "+1",
      "-1",
      "0x10",
      "1000000000000",
      "",
      1,
    ])
      expect([text, parseGithubActionsRunId(text)]).toEqual([text, undefined]);
  });

  it("takes exactly one of a link, or a repository and run ID together", () => {
    expect(githubActionsRunLocator({ url: URL })).toEqual({
      repo: "acme/web",
      runId: RUN,
    });
    expect(githubActionsRunLocator({ repo: "acme/web", runId: RUN })).toEqual({
      repo: "acme/web",
      runId: RUN,
    });
    for (const fields of [
      {},
      { url: URL, repo: "acme/web" },
      { url: URL, runId: RUN },
      { url: URL, repo: "acme/web", runId: RUN },
      { repo: "acme/web" },
      { runId: RUN },
      { repo: "acme/web", runId: 0 },
      { repo: "acme/web", runId: 1.5 },
      { repo: "acme/web", runId: String(RUN) },
      { repo: "acme/web", runId: GITHUB_ACTIONS_RUN_ID_MAX + 1 },
      { repo: "https://github.com/acme/web", runId: RUN },
      { repo: "acme/web/x", runId: RUN },
      { url: "" },
    ])
      expect([fields, githubActionsRunLocator(fields)]).toEqual([
        fields,
        undefined,
      ]);
  });

  it("builds a run link only from a checked repository and run ID", () => {
    expect(githubActionsRunHref("acme/web", RUN)).toBe(URL);
    for (const [repo, runId] of [
      ["acme/web", 0],
      ["acme/web", "1"],
      ["acme/../web", 1],
      ["evil.com/x/y", 1],
      [undefined, 1],
    ])
      expect(githubActionsRunHref(repo, runId)).toBeUndefined();
  });
});

describe("GitHub Actions run match refs", () => {
  const ref = (extra: Record<string, unknown> = {}, count: unknown = 1) => ({
    id: "b",
    count,
    matchedAtMs: 1,
    actionsRun: {
      kind: "githubActionsRun",
      repo: "acme/web",
      runId: 51288089270,
      attempt: 2,
      conclusion: "failure",
      current: false,
      ...extra,
    },
  });

  it("returns a fresh exact copy for every conclusion", () => {
    expect(GITHUB_ACTIONS_RUN_CONCLUSIONS).toEqual([
      "success",
      "failure",
      "cancelled",
      "timed_out",
      "action_required",
      "neutral",
      "skipped",
      "stale",
      "startup_failure",
      "other",
      "unavailable",
    ]);
    for (const conclusion of GITHUB_ACTIONS_RUN_CONCLUSIONS) {
      const match = ref({ conclusion, current: true });
      const read = githubActionsRunMatchRef(match);
      expect(read).toEqual({
        kind: "githubActionsRun",
        repo: "acme/web",
        runId: 51288089270,
        attempt: 2,
        conclusion,
        current: true,
      });
      expect(read).not.toBe(match.actionsRun);
    }
  });

  it("refuses a wrong count, invalid or extra or missing keys and any other ref kind", () => {
    for (const count of [0, 2, "1", null])
      expect(githubActionsRunMatchRef(ref({}, count))).toBeUndefined();
    for (const extra of [
      { kind: "githubCi" },
      { repo: "acme/../web" },
      { repo: "https://github.com/acme/web" },
      { runId: 0 },
      { runId: "51288089270" },
      { runId: 1_000_000_000_000 },
      { attempt: 0 },
      { attempt: 1.5 },
      { conclusion: "SUCCESS" },
      { conclusion: "in_progress" },
      { conclusion: null },
      { current: "yes" },
      { url: "https://github.com/acme/web/actions/runs/1" },
      { nodeId: "WFR_x" },
      { workflow: "CI" },
    ])
      expect([extra, githubActionsRunMatchRef(ref(extra))]).toEqual([
        extra,
        undefined,
      ]);
    const { current: _current, ...missing } = ref().actionsRun;
    expect(
      githubActionsRunMatchRef({ count: 1, actionsRun: missing }),
    ).toBeUndefined();
    for (const other of [
      "comments",
      "replies",
      "pullRequest",
      "ci",
      "reviews",
      "threadReplies",
      "threadResolution",
      "prComments",
      "issue",
      "issueComments",
      "reviewRequests",
    ])
      expect(
        githubActionsRunMatchRef({ ...ref(), [other]: [] }),
      ).toBeUndefined();
    for (const value of [null, undefined, "x", 7, [], { count: 1 }])
      expect(githubActionsRunMatchRef(value)).toBeUndefined();
  });
});

describe("GitHub Actions workflow files, links and filters", () => {
  it("takes one workflow file name, never a path, URL or display name", () => {
    for (const file of [
      "deploy.yml",
      "ci.yaml",
      "_build-1.2.yml",
      "-x.yml",
      `${"a".repeat(91)}.yml`,
    ])
      expect([file, isGithubActionsWorkflowFile(file)]).toEqual([file, true]);
    for (const file of [
      "",
      ".yml",
      ".hidden.yml",
      "deploy",
      "deploy.YML",
      "deploy.yml.txt",
      ".github/workflows/deploy.yml",
      "../deploy.yml",
      "dep loy.yml",
      "dep%20loy.yml",
      "déploy.yml",
      " deploy.yml",
      "deploy.yml\n",
      `${"a".repeat(92)}.yml`,
      7,
      null,
    ])
      expect([file, isGithubActionsWorkflowFile(file)]).toEqual([file, false]);
  });

  it("links a workflow's run list only from a valid repository and file", () => {
    expect(githubActionsWorkflowHref("acme/web", "deploy.yml")).toBe(
      "https://github.com/acme/web/actions/workflows/deploy.yml",
    );
    for (const [repo, file] of [
      ["acme/web", "../x.yml"],
      ["acme", "deploy.yml"],
      ["https://github.com/acme/web", "deploy.yml"],
      ["acme/web", "deploy"],
      [7, "deploy.yml"],
    ])
      expect(githubActionsWorkflowHref(repo, file)).toBeUndefined();
  });

  it("failures counts failure, timed_out and startup_failure; completed counts every conclusion", () => {
    expect(isGithubActionsWorkflowEvent("failures")).toBe(true);
    expect(isGithubActionsWorkflowEvent("completed")).toBe(true);
    for (const other of ["failure", "success", "", null])
      expect(isGithubActionsWorkflowEvent(other)).toBe(false);
    for (const conclusion of GITHUB_ACTIONS_RUN_CONCLUSIONS) {
      expect(githubActionsWorkflowEventHolds("completed", conclusion)).toBe(
        true,
      );
      expect([
        conclusion,
        githubActionsWorkflowEventHolds("failures", conclusion),
      ]).toEqual([
        conclusion,
        ["failure", "timed_out", "startup_failure"].includes(conclusion),
      ]);
    }
  });
});

describe("GitHub Actions workflow match refs", () => {
  const run = (runNumber: number, conclusion = "failure") => ({
    runNumber,
    runId: 9_000_000_000 + runNumber,
    attempt: 1,
    conclusion,
  });
  const ref = (
    runs: unknown[] = [run(9), run(7)],
    count: unknown = 2,
    extra: Record<string, unknown> = {},
  ) => ({
    id: "b",
    count,
    matchedAtMs: 1,
    actionsWorkflow: {
      kind: "githubActionsWorkflow",
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures",
      runs,
      ...extra,
    },
  });

  it("returns a fresh exact copy naming at most three runs, highest first, for a count up to 1,000", () => {
    const match = ref();
    const read = githubActionsWorkflowMatchRef(match);
    expect(read).toEqual(match.actionsWorkflow);
    expect(read).not.toBe(match.actionsWorkflow);
    expect(read!.runs[0]).not.toBe(match.actionsWorkflow.runs[0]);
    expect(
      githubActionsWorkflowMatchRef(ref([run(9), run(8), run(7)], 1_000)),
    ).toBeDefined();
    expect(githubActionsWorkflowMatchRef(ref([run(4)], 1))).toBeDefined();
    expect(
      githubActionsWorkflowMatchRef(
        ref([run(4, "success")], 1, { event: "completed" }),
      ),
    ).toBeDefined();
  });

  it("refuses a count its runs disagree with, runs out of order or filtered out, and any extra, missing or invalid key", () => {
    const bad: Array<ReturnType<typeof ref>> = [
      ref([run(9), run(7)], 1),
      ref([run(9), run(7)], 3),
      ref([run(9), run(8), run(7)], 1_001),
      ref([run(9), run(8), run(7), run(6)], 4),
      ref([], 0),
      ref([run(9)], "1"),
      ref([run(7), run(9)]),
      ref([run(9), run(9)]),
      ref([run(9), { ...run(7), runId: run(9).runId }]),
      ref([run(9), run(7, "success")]),
      ref([run(9), run(7, "in_progress")]),
      ref([run(9), { ...run(7), runNumber: 0 }]),
      ref([run(9), { ...run(7), attempt: 0 }]),
      ref([run(9), { ...run(7), url: "https://github.com/x" }]),
      ref([run(9), { ...run(7), nodeId: "WFR_7" }]),
      ref(undefined, 2, { event: "failure" }),
      ref(undefined, 2, { workflowFile: ".github/workflows/deploy.yml" }),
      ref(undefined, 2, { repo: "acme/../web" }),
      ref(undefined, 2, { kind: "githubActionsRun" }),
      ref(undefined, 2, { workflowName: "Deploy" }),
    ];
    for (const match of bad)
      expect([match, githubActionsWorkflowMatchRef(match)]).toEqual([
        match,
        undefined,
      ]);
    const { event: _event, ...missing } = ref().actionsWorkflow;
    expect(
      githubActionsWorkflowMatchRef({ count: 2, actionsWorkflow: missing }),
    ).toBeUndefined();
    for (const value of [null, undefined, "x", 7, [], { count: 1 }])
      expect(githubActionsWorkflowMatchRef(value)).toBeUndefined();
  });

  it("is the only reader of a workflow ref: mixed refs are nobody's", () => {
    for (const other of [
      "comments",
      "replies",
      "pullRequest",
      "ci",
      "reviews",
      "threadReplies",
      "threadResolution",
      "prComments",
      "issue",
      "issueComments",
      "reviewRequests",
      "actionsRun",
    ])
      expect(
        githubActionsWorkflowMatchRef({ ...ref(), [other]: [] }),
      ).toBeUndefined();
    expect(
      githubActionsRunMatchRef({
        count: 1,
        actionsRun: {
          kind: "githubActionsRun",
          repo: "acme/web",
          runId: 1,
          attempt: 1,
          conclusion: "failure",
          current: false,
        },
        actionsWorkflow: ref().actionsWorkflow,
      }),
    ).toBeUndefined();
    expect(
      githubReviewRequestMatchRef({ ...ref(), reviewRequests: [] }),
    ).toBeUndefined();
  });
});

describe("Gmail thread Watch helpers", () => {
  it("takes one exact Gmail API thread ID, trimming outer spaces only", () => {
    expect(gmailWatchThreadId("18c2f0a1b2c3d4e5")).toBe("18c2f0a1b2c3d4e5");
    expect(gmailWatchThreadId("  thread_A-9  ")).toBe("thread_A-9");
    expect(gmailWatchThreadId("a".repeat(128))).toBe("a".repeat(128));
    for (const bad of [
      "",
      "   ",
      "a".repeat(129),
      "thread id",
      "https://mail.google.com/mail/u/0/#inbox/18c2f0a1b2c3d4e5",
      "in:inbox from:a@b.co",
      "18c2f0a1/b2",
      "\t18c2f0a1",
      "18c2f0a1\n",
      "18c2f0a1\u0000",
      " 18c2f0a1",
      "18c2f0a1　",
      18,
      undefined,
      null,
    ])
      expect(gmailWatchThreadId(bad)).toBeUndefined();
    // Overlength input is refused whole, never cut to a valid prefix.
    expect(gmailWatchThreadId(`${" ".repeat(200)}abc${" ".repeat(53)}`)).toBe(
      "abc",
    );
    expect(
      gmailWatchThreadId(`${" ".repeat(200)}abc${" ".repeat(54)}`),
    ).toBeUndefined();
    expect(isGmailThreadId(" abc")).toBe(false);
    expect(isGmailThreadId("abc")).toBe(true);
  });

  it("takes one plain sender address as its lowercased canonical form", () => {
    expect(gmailWatchSender("Alex.Doe+qa@Example.COM")).toBe(
      "alex.doe+qa@example.com",
    );
    expect(gmailWatchSender("  a@b.co ")).toBe("a@b.co");
    expect(gmailWatchSender(`${"l".repeat(64)}@example.com`)).toBe(
      `${"l".repeat(64)}@example.com`,
    );
    for (const bad of [
      "",
      "a@b",
      "@b.co",
      "a@",
      "a@@b.co",
      "a@b@c.co",
      "Alex <a@b.co>",
      "a@b.co, c@d.co",
      "a b@c.co",
      ".a@b.co",
      "a..b@c.co",
      "a@-b.co",
      "a@b-.co",
      "a@b..co",
      "ä@b.co",
      "a@bü.co",
      "\ta@b.co",
      "a@b.co\r\n",
      `${"l".repeat(65)}@example.com`,
      `a@${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(61)}`,
      `a@${"d".repeat(64)}.co`,
      42,
      undefined,
    ])
      expect(gmailWatchSender(bad)).toBeUndefined();
    expect(
      gmailWatchSender(
        `a@${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(63)}.${"d".repeat(60)}`,
      ),
    ).toHaveLength(254);
    expect(gmailWatchSender(` a@b.co${" ".repeat(313)}`)).toBe("a@b.co");
    expect(gmailWatchSender(` a@b.co${" ".repeat(314)}`)).toBeUndefined();
  });
});

describe("Gmail thread match refs", () => {
  const ref = (count: unknown = 2) => ({
    count,
    gmailThread: { kind: "gmailThreadReply", threadId: "18c2f0a1b2c3d4e5" },
  });

  it("returns a fresh copy of the thread alone for a count up to 1,000", () => {
    const match = ref();
    const read = gmailThreadMatchRef(match);
    expect(read).toEqual({
      kind: "gmailThreadReply",
      threadId: "18c2f0a1b2c3d4e5",
    });
    expect(read).not.toBe(match.gmailThread);
    expect(gmailThreadMatchRef(ref(1))).toBeDefined();
    expect(gmailThreadMatchRef(ref(GMAIL_WATCH_SEEN_MAX))).toBeDefined();
  });

  it("refuses a bad count, extra, missing or invalid keys and any other ref kind", () => {
    for (const count of [0, -1, 1.5, GMAIL_WATCH_SEEN_MAX + 1, "2", null])
      expect(gmailThreadMatchRef(ref(count))).toBeUndefined();
    expect(gmailThreadMatchRef({ gmailThread: ref().gmailThread })).toBe(
      undefined,
    );
    for (const gmailThread of [
      undefined,
      null,
      [],
      { kind: "gmailThreadReply" },
      { kind: "gmailThreadReply", threadId: "bad id" },
      { kind: "slackThreadReply", threadId: "abc" },
      { kind: "gmailThreadReply", threadId: "abc", messageId: "m1" },
      { kind: "gmailThreadReply", threadId: "abc", senderEmail: "a@b.co" },
    ])
      expect(gmailThreadMatchRef({ count: 1, gmailThread })).toBeUndefined();
    for (const other of [
      "comments",
      "replies",
      "pullRequest",
      "ci",
      "reviews",
      "threadReplies",
      "threadResolution",
      "prComments",
      "issue",
      "issueComments",
      "reviewRequests",
      "actionsRun",
      "actionsWorkflow",
    ])
      expect(gmailThreadMatchRef({ ...ref(), [other]: [] })).toBeUndefined();
    // And the other kinds' readers refuse a Gmail ref mixed into theirs.
    const run = {
      count: 1,
      actionsRun: {
        kind: "githubActionsRun",
        repo: "acme/web",
        runId: 1,
        attempt: 1,
        conclusion: "failure",
        current: false,
      },
    };
    const requests = {
      count: 1,
      reviewRequests: {
        kind: "githubReviewRequest",
        repo: "acme/web",
        recipient: "me",
        numbers: [1],
        current: false,
      },
    };
    expect(githubActionsRunMatchRef(run)).toBeDefined();
    expect(githubReviewRequestMatchRef(requests)).toBeDefined();
    const gmailThread = ref().gmailThread;
    expect(githubActionsRunMatchRef({ ...run, gmailThread })).toBeUndefined();
    expect(
      githubReviewRequestMatchRef({ ...requests, gmailThread }),
    ).toBeUndefined();
  });
});

describe("mergedBuildWatchTarget", () => {
  const HEAD = "AB12".repeat(10);
  const body = {
    kind: "managedPullRequestMerge",
    provider: "github",
    repo: "acme/web",
    number: 7,
    baseBranch: "main",
    defaultBranch: "main",
    headSha: HEAD,
    resultMerged: true,
    url: "https://github.com/acme/web/pull/7",
  };
  const card = (
    patch: Record<string, unknown> = {},
    bodyPatch: Record<string, unknown> = {},
  ) => ({
    id: "appr_merge",
    sessionId: "session-1",
    kind: "managedPullRequestMerge",
    status: "executed",
    decision: "approved",
    ...patch,
    body: { ...body, ...bodyPatch },
  });

  it("names only a confirmed managed GitHub default-branch merge, from the card's own fields", () => {
    expect(mergedBuildWatchTarget(card())).toEqual({
      approvalId: "appr_merge",
      sessionId: "session-1",
      repo: "acme/web",
      number: 7,
      headSha: HEAD.toLowerCase(),
      baseBranch: "main",
    });
    // An auto-approval or follow-up warnings don't change the merge.
    expect(
      mergedBuildWatchTarget(
        card(
          { autoApproved: true, error: "x" },
          { resultFollowUpWarnings: ["w"] },
        ),
      ),
    ).toBeDefined();
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["a pending card", { status: "pending", decision: undefined }, {}],
    ["a requested but unconfirmed merge", {}, { resultMerged: undefined }],
    ["a resultMerged that isn't true", {}, { resultMerged: "true" }],
    ["a failed card", { status: "failed" }, {}],
    ["a rejected card", { status: "rejected", decision: "rejected" }, {}],
    ["a card of another kind", { kind: "githubPullRequest" }, {}],
    ["a body of another kind", {}, { kind: "githubPullRequest" }],
    ["a Forgejo merge", {}, { provider: "forgejo" }],
    ["a blank id", { id: "  " }, {}],
    ["an overlong id", { id: "a".repeat(201) }, {}],
    ["no session", { sessionId: "" }, {}],
    ["a repository link", {}, { repo: "https://github.com/acme/web" }],
    ["a zero number", {}, { number: 0 }],
    ["a string number", {}, { number: "7" }],
    ["a short head", {}, { headSha: "ab12ab12" }],
    // GitHub never names an all-zero head, so no answer could prove it.
    ["a placeholder head", {}, { headSha: "0".repeat(40) }],
    ["a base other than the default", {}, { baseBranch: "release" }],
    [
      "a base with edge space",
      {},
      { baseBranch: "main ", defaultBranch: "main " },
    ],
    [
      "a base with a control character",
      {},
      { baseBranch: "ma\nin", defaultBranch: "ma\nin" },
    ],
  ])("refuses %s", (_name, patch, bodyPatch) => {
    expect(mergedBuildWatchTarget(card(patch, bodyPatch))).toBeUndefined();
  });

  it("refuses a missing or malformed card", () => {
    expect(mergedBuildWatchTarget(undefined)).toBeUndefined();
    expect(mergedBuildWatchTarget(null)).toBeUndefined();
    expect(mergedBuildWatchTarget({ ...card(), body: null })).toBeUndefined();
    expect(mergedBuildWatchTarget({ ...card(), body: [] })).toBeUndefined();
  });
});
