/**
 * The Watch helpers every surface shares (`docs/watches.md`): Jira links only
 * for a plain host and ordinary keys, which states have ended, and which
 * deliveries hold the prompt and run setting.
 *   cd app/shared && pnpm exec vitest run watches.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  jiraCommentHref,
  jiraIssueHref,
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
