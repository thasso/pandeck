/**
 * Your own GitHub review, as the open-pull-request list proves it: drafts never
 * count, a comment does not erase a change request, and a read that may have
 * dropped you is unknown rather than "not reviewed".
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  githubViewerReview,
  type GithubReviewNode,
  type GithubViewerReviewFields,
} from "./githubViewerReview.ts";

const sha = (digit: string) => digit.repeat(40);
const at = (day: number) => `2026-09-0${day}T00:00:00Z`;

function review(
  id: string,
  state: string,
  day: number,
  extra: Partial<GithubReviewNode> = {},
): GithubReviewNode {
  return {
    id,
    state,
    submittedAt: at(day),
    commit: { oid: sha("a") },
    author: { login: "me" },
    ...extra,
  };
}

/** A complete answer: `mine` are your latest/opinionated, plus a stranger's. */
function pull(
  latest: GithubReviewNode | null,
  opinionated: GithubReviewNode | null,
  pointer: GithubReviewNode | null = latest,
): GithubViewerReviewFields {
  const other = review("PRR_x", "APPROVED", 1, { author: { login: "lee" } });
  const latestNodes = [other, ...(latest ? [latest] : [])];
  const opinionatedNodes = [other, ...(opinionated ? [opinionated] : [])];
  return {
    viewerLatestReview: pointer,
    latestReviews: { totalCount: latestNodes.length, nodes: latestNodes },
    latestOpinionatedReviews: {
      totalCount: opinionatedNodes.length,
      nodes: opinionatedNodes,
    },
  };
}

test("an approval is your latest and your standing decision", () => {
  const approved = review("PRR_1", "APPROVED", 2);
  assert.deepEqual(githubViewerReview(pull(approved, approved), "me"), {
    login: "me",
    latest: {
      id: "PRR_1",
      verdict: "approved",
      submittedAt: Date.parse(at(2)),
      commitSha: sha("a"),
    },
    standing: {
      id: "PRR_1",
      verdict: "approved",
      submittedAt: Date.parse(at(2)),
      commitSha: sha("a"),
    },
  });
});

test("a comment after a change request leaves the change request standing", () => {
  const changes = review("PRR_1", "CHANGES_REQUESTED", 2);
  const comment = review("PRR_2", "COMMENTED", 3, {
    commit: { oid: sha("b") },
  });
  const evidence = githubViewerReview(pull(comment, changes), "me");
  assert.equal(evidence.latest?.verdict, "commented");
  assert.equal(evidence.latest?.commitSha, sha("b"));
  assert.equal(evidence.standing?.verdict, "changes-requested");
  assert.equal(evidence.standing?.id, "PRR_1");
  assert.equal(evidence.incomplete, undefined);
});

test("a dismissed review is told apart, latest and standing", () => {
  const dismissed = review("PRR_1", "DISMISSED", 2);
  const evidence = githubViewerReview(pull(dismissed, dismissed), "me");
  assert.equal(evidence.latest?.verdict, "dismissed");
  assert.equal(evidence.standing?.verdict, "dismissed");
});

test("a pending draft is ignored: the submitted review behind it counts", () => {
  const approved = review("PRR_1", "APPROVED", 2);
  const draft = review("PRR_2", "PENDING", 3, { submittedAt: null });
  const evidence = githubViewerReview(pull(approved, approved, draft), "me");
  assert.equal(evidence.latest?.id, "PRR_1");
  assert.equal(evidence.latest?.verdict, "approved");
});

test("a pending draft with nothing submitted behind it is unknown, not none", () => {
  const draft = review("PRR_2", "PENDING", 3, { submittedAt: null });
  assert.deepEqual(githubViewerReview(pull(null, null, draft), "me"), {
    login: "me",
    standing: null,
    incomplete: "pending-draft",
  });
});

test("no review of yours on complete reads is a proven none", () => {
  assert.deepEqual(githubViewerReview(pull(null, null), "me"), {
    login: "me",
    latest: null,
    standing: null,
  });
});

test("a review without a commit keeps its verdict and claims no SHA", () => {
  const approved = review("PRR_1", "APPROVED", 2, { commit: null });
  const evidence = githubViewerReview(pull(approved, approved), "me");
  assert.equal(evidence.latest?.verdict, "approved");
  assert.equal("commitSha" in evidence.latest!, false);
  assert.equal("commitSha" in evidence.standing!, false);
});

test("a truncated reviewer page without you proves nothing", () => {
  const answer = pull(null, null);
  answer.latestReviews!.totalCount = 140;
  answer.latestOpinionatedReviews!.totalCount = 140;
  assert.deepEqual(githubViewerReview(answer, "me"), {
    login: "me",
    incomplete: "truncated",
  });
});

test("a truncated page that still lists you proves your review", () => {
  const changes = review("PRR_1", "CHANGES_REQUESTED", 2);
  const answer = pull(changes, changes);
  answer.latestReviews!.totalCount = 140;
  answer.latestOpinionatedReviews!.totalCount = 140;
  const evidence = githubViewerReview(answer, "me");
  assert.equal(evidence.latest?.verdict, "changes-requested");
  assert.equal(evidence.standing?.verdict, "changes-requested");
  assert.equal(evidence.incomplete, undefined);
});

test("without a viewer login only GitHub's own pointer counts", () => {
  const approved = review("PRR_1", "APPROVED", 2);
  assert.deepEqual(githubViewerReview(pull(approved, approved), null), {
    latest: {
      id: "PRR_1",
      verdict: "approved",
      submittedAt: Date.parse(at(2)),
      commitSha: sha("a"),
    },
    // Filled from the opinionated latest review itself.
    standing: {
      id: "PRR_1",
      verdict: "approved",
      submittedAt: Date.parse(at(2)),
      commitSha: sha("a"),
    },
  });
  assert.deepEqual(githubViewerReview(pull(null, null), null), {
    incomplete: "unreadable",
  });
});

test("an answer without the review fields is unreadable", () => {
  assert.deepEqual(githubViewerReview({}, "me"), {
    login: "me",
    incomplete: "unreadable",
  });
});

test("an unknown state never becomes a verdict", () => {
  const odd = review("PRR_1", "SOMETHING_NEW", 2);
  assert.deepEqual(githubViewerReview(pull(odd, null, odd), "me"), {
    login: "me",
    standing: null,
    incomplete: "unreadable",
  });
});

test("the newer of GitHub's pointer and the reviewer list wins", () => {
  const older = review("PRR_1", "APPROVED", 2);
  const newer = review("PRR_2", "CHANGES_REQUESTED", 4);
  const evidence = githubViewerReview(pull(newer, newer, older), "me");
  assert.equal(evidence.latest?.id, "PRR_2");
  assert.equal(evidence.standing?.verdict, "changes-requested");
});
