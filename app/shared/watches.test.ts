/**
 * The Watch helpers every surface shares (`docs/watches.md`): Jira links only
 * for a plain host and ordinary keys, which states have ended, and which
 * deliveries hold the prompt and run setting, and GitHub links only for an
 * exact owner/repo and pull request number.
 *   cd app/shared && pnpm exec vitest run watches.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  githubPullRequestHref,
  githubWatchRepo,
  isGithubWatchNumber,
  jiraCommentHref,
  jiraIssueHref,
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
