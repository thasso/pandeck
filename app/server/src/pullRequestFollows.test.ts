/**
 * The durable follow store: what starts, updates and retires a follow, how an
 * unfollow is remembered, and how the file survives restarts, damage and a
 * newer format. Runs against the test DATA_DIR (a temp directory). Run:
 *   pnpm --filter @assistant/server test src/pullRequestFollows.test.ts
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import type {
  HostedPullRequest,
  PullRequestInventoryItem,
} from "@assistant/shared";
import {
  bindFollowsToViewer,
  followsPullRequest,
  listPullRequestFollows,
  observePullRequestFollows,
  pullRequestFollowsPathForTests,
  resetPullRequestFollowsForTests,
  retirePullRequestFollows,
  unfollowPullRequest,
  unloadPullRequestFollowsForTests,
  type FollowViewer,
  type PullRequestFollowIdentity,
} from "./pullRequestFollows.ts";

const path = pullRequestFollowsPathForTests();

function identity(number: number): PullRequestFollowIdentity {
  return {
    projectId: "p",
    provider: "github",
    repositoryKey: "acme/app",
    number,
  };
}

function pull(
  number: number,
  overrides: Partial<HostedPullRequest> = {},
): HostedPullRequest {
  return {
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    title: `Pull ${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    author: "alex",
    mine: false,
    reviewRequested: false,
    // Read as "me": the viewer these tests observe as.
    viewerReview: { login: "me" },
    ...overrides,
  };
}

const reviewed = (id: string, login = "me", submittedAt = 100) =>
  ({
    login,
    latest: {
      id,
      verdict: "changes-requested",
      submittedAt,
      commitSha: "a".repeat(40),
    },
  }) as const;

function observe(
  number: number,
  overrides: Partial<HostedPullRequest> = {},
  at = 1_000,
  headSha?: string,
  viewer: FollowViewer = "me",
): void {
  observePullRequestFollows([
    {
      identity: identity(number),
      repoWebUrl: "https://github.com/acme/app",
      pull: pull(number, overrides),
      ...(headSha ? { headSha } : {}),
      at,
      viewer,
    },
  ]);
}

function cleanDir(): void {
  const dir = dirname(path);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir))
    if (name.startsWith(basename(path))) rmSync(`${dir}/${name}`);
}

function withBlockedWrite(run: () => void): void {
  // Fail the real writer before it can touch the last good file.
  const tmp = `${path}.tmp`;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mkdirSync(tmp);
  try {
    run();
  } finally {
    rmSync(tmp, { recursive: true });
    warn.mockRestore();
  }
}

function seedUnfollow(number: number): void {
  observe(number, { reviewRequested: true }, 1_000);
  assert.equal(unfollowPullRequest(identity(number), "me", 1_500), true);
}

function followsOldRequest(number: number, at: number): boolean {
  return followsPullRequest(
    identity(number),
    pull(number, { reviewRequested: true }),
    "me",
    at,
  );
}

// The tests' read times are small numbers; a clock near them keeps the 90-day
// unfollow retention from sweeping their tombstones as ancient.
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000, toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  resetPullRequestFollowsForTests();
  cleanDir();
  vi.restoreAllMocks();
});

test("a direct request or a review of yours starts a follow; other PRs do not", () => {
  observe(1, { reviewRequested: true });
  observe(2, { viewerReview: reviewed("R2") });
  observe(3);
  observe(4, { mine: true, viewerReview: reviewed("R4") });
  assert.deepEqual(
    listPullRequestFollows()
      .map((follow) => [follow.number, follow.reasons])
      .sort(),
    [
      [1, ["review-requested"]],
      [2, ["reviewed"]],
    ],
  );
});

test("records round-trip through the file with what later PRs need", () => {
  observe(7, { reviewRequested: true }, 1_000);
  observe(7, { viewerReview: reviewed("R7") }, 2_000, "b".repeat(40));
  unloadPullRequestFollowsForTests();

  const [follow] = listPullRequestFollows();
  assert.deepEqual(follow, {
    projectId: "p",
    provider: "github",
    repositoryKey: "acme/app",
    number: 7,
    repoWebUrl: "https://github.com/acme/app",
    account: "me",
    since: 1_000,
    reasons: ["review-requested", "reviewed"],
    observedAt: 2_000,
    title: "Pull 7",
    url: "https://github.com/acme/app/pull/7",
    headBranch: "feature-7",
    baseBranch: "main",
    author: "alex",
    requested: false,
    headSha: "b".repeat(40),
    viewerReview: reviewed("R7"),
    reviewedAt: 100,
  });
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(stored.version, 2);
  assert.equal(stored.follows.length, 1);
});

test("an observation that does not prove a fact keeps the known one", () => {
  observe(8, { viewerReview: reviewed("R8") }, 1_000, "c".repeat(40));
  // The request cleared, no review evidence this time (unknown), no head.
  observe(8, {}, 2_000);
  const [follow] = listPullRequestFollows();
  assert.equal(follow?.viewerReview?.latest?.id, "R8");
  assert.equal(follow?.headSha, "c".repeat(40));
  assert.equal(follow?.observedAt, 2_000);
});

test("only a confirmed terminal state retires a follow", () => {
  observe(9, { reviewRequested: true });
  observe(10, { reviewRequested: true });
  retirePullRequestFollows([{ identity: identity(9), readAt: 2_000 }]);
  assert.deepEqual(
    listPullRequestFollows().map((follow) => follow.number),
    [10],
  );
});

test("an unfollow holds until new evidence arrives", () => {
  observe(11, { reviewRequested: true, viewerReview: reviewed("R1") }, 1_000);
  assert.equal(unfollowPullRequest(identity(11), "me", 1_500), true);
  assert.equal(unfollowPullRequest(identity(11), "me", 1_500), false);

  // The same evidence again, read later: still unfollowed, and not selected.
  const same = pull(11, {
    reviewRequested: true,
    viewerReview: reviewed("R1"),
  });
  assert.equal(followsPullRequest(identity(11), same, "me", 2_000), false);
  observe(11, { reviewRequested: true, viewerReview: reviewed("R1") }, 2_000);
  assert.equal(listPullRequestFollows().length, 0);

  // The request clears, then is made again: that is new.
  observe(11, { viewerReview: reviewed("R1") }, 2_100);
  assert.equal(listPullRequestFollows().length, 0);
  observe(11, { reviewRequested: true, viewerReview: reviewed("R1") }, 2_200);
  assert.equal(listPullRequestFollows().length, 1);

  // A review of yours submitted after the unfollow is new too.
  unfollowPullRequest(identity(11), "me", 3_000);
  assert.equal(
    followsPullRequest(
      identity(11),
      pull(11, {
        reviewRequested: true,
        viewerReview: reviewed("R2", "me", 3_100),
      }),
      "me",
      3_200,
    ),
    true,
  );
});

test("the unfollow survives a restart", () => {
  observe(12, { viewerReview: reviewed("R1") }, 1_000);
  unfollowPullRequest(identity(12), "me", 1_500);
  unloadPullRequestFollowsForTests();
  observe(12, { viewerReview: reviewed("R1") }, 2_000);
  assert.equal(listPullRequestFollows().length, 0);
});

test("a failed unfollow throws and leaves the follow active", () => {
  observe(1, { reviewRequested: true });
  const before = listPullRequestFollows();
  withBlockedWrite(() => {
    assert.throws(() => unfollowPullRequest(identity(1), "me", 1_500), {
      message: "Could not save the unfollow; still following.",
    });
    assert.deepEqual(listPullRequestFollows(), before);
    assert.equal(followsPullRequest(identity(1), pull(1), "me", 2_000), true);
  });
});

test("a failed observation neither starts a follow nor updates an existing one", () => {
  observe(1, { reviewRequested: true });
  const before = listPullRequestFollows();
  withBlockedWrite(() => {
    observe(2, { reviewRequested: true });
    observe(1, { title: "A newer title" }, 2_000);
    assert.deepEqual(listPullRequestFollows(), before);
  });
});

test("a failed retirement leaves the follow in place until retirement succeeds", () => {
  observe(1, { reviewRequested: true });
  const before = listPullRequestFollows();
  const retirements = [{ identity: identity(1), readAt: 2_000 }];
  withBlockedWrite(() => {
    retirePullRequestFollows(retirements);
    assert.deepEqual(listPullRequestFollows(), before);
  });
  retirePullRequestFollows(retirements);
  unloadPullRequestFollowsForTests();
  assert.deepEqual(listPullRequestFollows(), []);
});

test("a failed observation does not update the unfollow request flag or read time", () => {
  seedUnfollow(1);
  const probe = (at: number) => ({
    oldRequest: followsOldRequest(1, at),
    // This review was new as of a read between the unfollow and the failed
    // observation. Advancing seenAt on failure would incorrectly suppress it.
    newReview: followsPullRequest(
      identity(1),
      pull(1, { viewerReview: reviewed("R1", "me", 1_600) }),
      "me",
      1_800,
    ),
  });
  const before = probe(1_900);
  assert.deepEqual(before, { oldRequest: false, newReview: true });
  let afterFailure: ReturnType<typeof probe> | undefined;
  withBlockedWrite(() => {
    observe(1, {}, 2_000);
    afterFailure = probe(2_100);
  });
  observe(2, { reviewRequested: true }, 2_200);
  unloadPullRequestFollowsForTests();
  assert.deepEqual([afterFailure, probe(2_300)], [before, before]);
});

test("a failed follow restart leaves the unfollow in place", () => {
  seedUnfollow(1);
  withBlockedWrite(() => {
    observe(1, { viewerReview: reviewed("R1", "me", 1_600) }, 2_000);
    assert.equal(followsOldRequest(1, 2_100), false);
    assert.deepEqual(listPullRequestFollows(), []);
  });
  observe(1, { viewerReview: reviewed("R1", "me", 1_600) }, 2_000);
  assert.deepEqual(
    listPullRequestFollows().map(({ number }) => number),
    [1],
  );
});

test("a failed retention sweep does not forget an expired unfollow", () => {
  seedUnfollow(1);
  vi.setSystemTime(1_500 + 90 * 24 * 60 * 60_000 + 1);
  withBlockedWrite(() => {
    observe(2, {}, 2_000); // Not eligible; only the sweep would write.
    assert.equal(followsOldRequest(1, 2_100), false);
  });
});

test("a failed retirement does not forget an unfollow, even after a later write", () => {
  seedUnfollow(1);
  let afterFailure: boolean | undefined;
  withBlockedWrite(() => {
    retirePullRequestFollows([{ identity: identity(1), readAt: 2_000 }]);
    afterFailure = followsOldRequest(1, 2_100);
  });
  observe(2, { reviewRequested: true }, 2_200);
  unloadPullRequestFollowsForTests();
  assert.deepEqual([afterFailure, followsOldRequest(1, 2_300)], [false, false]);
});

test("a later write persists neither a failed unfollow nor a failed new follow", () => {
  observe(1, { reviewRequested: true });
  observe(2, { reviewRequested: true });
  const before = readFileSync(path);
  let failure: unknown;
  withBlockedWrite(() => {
    try {
      unfollowPullRequest(identity(1), "me", 1_500);
    } catch (error) {
      failure = error;
    }
    observe(3, { reviewRequested: true }, 2_000);
    assert.deepEqual(readFileSync(path), before);
  });

  // Do not reload before writing: leaked changes would go into the same file.
  observe(4, { reviewRequested: true }, 2_200);
  unloadPullRequestFollowsForTests();
  assert.deepEqual(
    listPullRequestFollows().map(({ number }) => number),
    [1, 2, 4],
  );
  assert.ok(failure instanceof Error);
});

test("restarting after a failed write reads the last good file", () => {
  observe(1, { reviewRequested: true });
  const before = listPullRequestFollows();
  withBlockedWrite(() => observe(2, { reviewRequested: true }, 2_000));
  unloadPullRequestFollowsForTests();
  assert.deepEqual(listPullRequestFollows(), before);
});

test("a follow of another account stays dormant, never shown to this one", () => {
  observe(13, { viewerReview: reviewed("R1", "Me") });
  assert.equal(listPullRequestFollows()[0]?.account, "me");
  // "You" are someone else now: their answer neither selects nor rewrites it.
  const otherAccount = pull(13, {
    viewerReview: { login: "someone-else", latest: null },
  });
  assert.equal(
    followsPullRequest(identity(13), otherAccount, "someone-else", 2_000),
    false,
  );
  observe(
    13,
    { viewerReview: { login: "someone-else", latest: null } },
    2_000,
    undefined,
    "someone-else",
  );
  assert.equal(listPullRequestFollows()[0]?.account, "me");
  assert.equal(listPullRequestFollows()[0]?.observedAt, 1_000);
  // No proven login: dormant for everyone.
  assert.equal(followsPullRequest(identity(13), pull(13), null, 2_000), false);
  // The original account still sees it.
  assert.equal(followsPullRequest(identity(13), pull(13), "me", 2_000), true);
});

test("only evidence read as the current viewer starts or updates a follow", () => {
  // Read as "me", but "you" are now "bob" (a replaced token): ignored.
  observe(
    30,
    { reviewRequested: true, viewerReview: reviewed("R30") },
    1_000,
    undefined,
    "bob",
  );
  // No viewer proven yet: ignored too.
  observe(31, { reviewRequested: true }, 1_000, undefined, null);
  // An answer naming no viewer proves nothing about you.
  observe(32, {
    reviewRequested: true,
    viewerReview: { incomplete: "unreadable" },
  });
  assert.deepEqual(listPullRequestFollows(), []);
  assert.equal(
    followsPullRequest(
      identity(30),
      pull(30, { reviewRequested: true, viewerReview: reviewed("R30") }),
      "bob",
      1_000,
    ),
    false,
  );
  // The follow records the CURRENT viewer as its account.
  observe(33, { reviewRequested: true });
  assert.equal(listPullRequestFollows()[0]?.account, "me");
});

test("your stored review keeps latest, standing and incomplete from one read", () => {
  const changes = {
    id: "R1",
    verdict: "changes-requested" as const,
    submittedAt: 100,
    commitSha: "a".repeat(40),
  };
  const comment = {
    id: "R2",
    verdict: "commented" as const,
    submittedAt: 200,
  };
  observe(34, {
    viewerReview: { login: "me", latest: comment, standing: changes },
  });
  // A read that proves nothing (a pending draft hides it all) keeps the last
  // proven evidence whole, rather than mixing parts of two reads.
  observe(34, { viewerReview: { login: "me", incomplete: "pending-draft" } });
  unloadPullRequestFollowsForTests();
  assert.deepEqual(listPullRequestFollows()[0]?.viewerReview, {
    login: "me",
    latest: comment,
    standing: changes,
  });
  // A read proving a part replaces it whole, its unknowns included.
  observe(34, {
    viewerReview: { login: "me", latest: comment, incomplete: "truncated" },
  });
  unloadPullRequestFollowsForTests();
  assert.deepEqual(listPullRequestFollows()[0]?.viewerReview, {
    login: "me",
    latest: comment,
    incomplete: "truncated",
  });
});

test("a missing file is an empty store and is not created by reading", () => {
  assert.deepEqual(listPullRequestFollows(), []);
  assert.equal(existsSync(path), false);
});

test("a corrupt file is copied aside, never silently replaced", () => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{not json");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  assert.deepEqual(listPullRequestFollows(), []);
  const copies = readdirSync(dirname(path)).filter((name) =>
    name.startsWith(`${basename(path)}.corrupt-`),
  );
  assert.equal(copies.length, 1);
  assert.equal(
    readFileSync(`${dirname(path)}/${copies[0]}`, "utf8"),
    "{not json",
  );
  // Following still works afterwards and persists.
  observe(14, { reviewRequested: true });
  unloadPullRequestFollowsForTests();
  assert.equal(listPullRequestFollows().length, 1);
});

test("damaged entries are dropped one by one after the file is preserved", () => {
  observe(15, { reviewRequested: true });
  const stored = JSON.parse(readFileSync(path, "utf8"));
  stored.follows.push({ number: "nope" });
  writeFileSync(path, JSON.stringify(stored));
  unloadPullRequestFollowsForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  assert.deepEqual(
    listPullRequestFollows().map((follow) => follow.number),
    [15],
  );
  assert.equal(
    readdirSync(dirname(path)).filter((name) => name.includes(".corrupt-"))
      .length,
    1,
  );
});

test("a newer format is left untouched and the store goes read-only", () => {
  mkdirSync(dirname(path), { recursive: true });
  const newer = JSON.stringify({ version: 3, follows: [], somethingNew: true });
  writeFileSync(path, newer);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  assert.deepEqual(listPullRequestFollows(), []);
  observe(16, { reviewRequested: true });
  // Memory follows it for this process; the file is not overwritten.
  assert.equal(listPullRequestFollows().length, 1);
  assert.equal(readFileSync(path, "utf8"), newer);
});

test("a read-only store allows automatic retirement but refuses a user's unfollow", () => {
  mkdirSync(dirname(path), { recursive: true });
  const newer = JSON.stringify({ version: 3, follows: [], somethingNew: true });
  writeFileSync(path, newer);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  observe(16, { reviewRequested: true });
  const before = listPullRequestFollows();
  assert.equal(unfollowPullRequest(identity(16), "other", 1_500), false);
  assert.throws(() => unfollowPullRequest(identity(16), "me", 1_500), {
    message: "Follow records are read-only; still following.",
  });
  assert.deepEqual(listPullRequestFollows(), before);
  retirePullRequestFollows([{ identity: identity(16), readAt: 2_000 }]);
  assert.deepEqual(listPullRequestFollows(), []);
  assert.equal(readFileSync(path, "utf8"), newer);
});

/* ------------------------- A2-fix-1 regressions ------------------------- */

const reviewedAt = (id: string, submittedAt: number, login = "me") => ({
  login,
  latest: { id, verdict: "approved" as const, submittedAt },
  standing: { id, verdict: "approved" as const, submittedAt },
});

test("A2-F4: an older review, read after you unfollowed, does not follow again", () => {
  observe(40, { viewerReview: reviewedAt("R2", 200) }, 1_000);
  assert.equal(unfollowPullRequest(identity(40), "me", 1_500), true);
  // R1 is a different id, but it was submitted BEFORE R2 and before the
  // unfollow: nothing new happened.
  const older = { viewerReview: reviewedAt("R1", 100) };
  assert.equal(
    followsPullRequest(identity(40), pull(40, older), "me", 2_000),
    false,
  );
  observe(40, older, 2_000);
  assert.deepEqual(listPullRequestFollows(), []);
  // A review submitted after the unfollow is new.
  observe(40, { viewerReview: reviewedAt("R3", 1_600) }, 2_100);
  assert.equal(listPullRequestFollows()[0]?.viewerReview?.latest?.id, "R3");
});

test("A2-F4: a late read from before the unfollow never undoes it", () => {
  observe(41, { reviewRequested: true }, 1_000);
  // You reviewed: the request cleared (read at 1 100), then you unfollowed.
  observe(41, { viewerReview: reviewedAt("R1", 1_050) }, 1_100);
  assert.equal(unfollowPullRequest(identity(41), "me", 1_500), true);
  // An abandoned build lands late with a list it read at 900, while the
  // request was still open. Read before the unfollow: it proves nothing new.
  const stillRequested = { reviewRequested: true };
  assert.equal(
    followsPullRequest(identity(41), pull(41, stillRequested), "me", 900),
    false,
  );
  observe(41, stillRequested, 900);
  assert.deepEqual(listPullRequestFollows(), []);
  // A request made again AFTER the unfollow, read after it, is new.
  observe(41, stillRequested, 2_000);
  assert.deepEqual(
    listPullRequestFollows().map((follow) => follow.reasons),
    [["review-requested"]],
  );
});

test("A2-F8: a standing-only read keeps your latest review and its watermark", () => {
  observe(42, { viewerReview: reviewedAt("R1", 100) }, 1_000);
  // Standing proven, latest unknown (a pending draft hid the latest page).
  observe(
    42,
    {
      viewerReview: {
        login: "me",
        standing: reviewedAt("R1", 100).standing,
        incomplete: "pending-draft",
      },
    },
    1_100,
  );
  assert.equal(listPullRequestFollows()[0]?.viewerReview?.latest?.id, "R1");
  assert.equal(unfollowPullRequest(identity(42), "me", 1_500), true);
  // The same old review read completely again is not new evidence.
  observe(42, { viewerReview: reviewedAt("R1", 100) }, 2_000);
  assert.deepEqual(listPullRequestFollows(), []);
});

test("A2-N1: an older read never overwrites newer facts or their age", () => {
  observe(43, { reviewRequested: true, title: "Newer title" }, 2_000);
  // An abandoned build's list, read at 1 000, records after the newer one.
  observe(43, { reviewRequested: false, title: "Older title" }, 1_000);
  const [follow] = listPullRequestFollows();
  assert.equal(follow?.title, "Newer title");
  assert.equal(follow?.requested, true);
  assert.equal(follow?.observedAt, 2_000);
});

test("A2-F7: each account owns its follow and its unfollow", () => {
  // Alice follows #44 on a request; Bob, also requested, follows it himself.
  observe(
    44,
    { reviewRequested: true, viewerReview: { login: "alice" } },
    1_000,
    undefined,
    "alice",
  );
  observe(
    44,
    { reviewRequested: true, viewerReview: { login: "bob" } },
    2_000,
    undefined,
    "bob",
  );
  assert.deepEqual(
    listPullRequestFollows()
      .map((follow) => [follow.account, follow.since])
      .sort(),
    [
      ["alice", 1_000],
      ["bob", 2_000],
    ],
  );
  // Back to Alice: hers is intact even without a request now.
  assert.equal(
    followsPullRequest(
      identity(44),
      pull(44, { viewerReview: { login: "alice" } }),
      "alice",
      3_000,
    ),
    true,
  );

  // Alice's unfollow is hers: Bob's first request still follows for Bob.
  observe(
    45,
    { reviewRequested: true, viewerReview: { login: "alice" } },
    1_000,
    undefined,
    "alice",
  );
  assert.equal(unfollowPullRequest(identity(45), "alice", 1_500), true);
  observe(
    45,
    { reviewRequested: true, viewerReview: { login: "bob" } },
    2_000,
    undefined,
    "bob",
  );
  assert.deepEqual(
    listPullRequestFollows()
      .filter((follow) => follow.number === 45)
      .map((follow) => follow.account),
    ["bob"],
  );
});

test("A2-F1: an unfollow acts only on the current account's follow", () => {
  observe(46, { reviewRequested: true }, 1_000);
  assert.equal(unfollowPullRequest(identity(46), "bob", 1_500), false);
  assert.equal(unfollowPullRequest(identity(46), null, 1_500), false);
  assert.deepEqual(
    listPullRequestFollows().map((follow) => follow.account),
    ["me"],
  );
});

test("a confirmed terminal state retires every account's follow and unfollow", () => {
  observe(
    47,
    { reviewRequested: true, viewerReview: { login: "alice" } },
    1_000,
    undefined,
    "alice",
  );
  observe(
    47,
    { reviewRequested: true, viewerReview: { login: "bob" } },
    1_000,
    undefined,
    "bob",
  );
  retirePullRequestFollows([{ identity: identity(47), readAt: 2_000 }]);
  assert.deepEqual(listPullRequestFollows(), []);
});

test("a format-1 file (never released) is copied aside, not misread", () => {
  mkdirSync(dirname(path), { recursive: true });
  const v1 = JSON.stringify({ version: 1, follows: [], unfollowed: [] });
  writeFileSync(path, v1);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  assert.deepEqual(listPullRequestFollows(), []);
  const copies = readdirSync(dirname(path)).filter((name) =>
    name.startsWith(`${basename(path)}.corrupt-`),
  );
  assert.equal(copies.length, 1);
  assert.equal(readFileSync(`${dirname(path)}/${copies[0]}`, "utf8"), v1);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 2);
});

test("a GitHub record without its account is dropped, after the file is kept", () => {
  observe(48, { reviewRequested: true }, 1_000);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  delete stored.follows[0].account;
  writeFileSync(path, JSON.stringify(stored));
  unloadPullRequestFollowsForTests();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  assert.deepEqual(listPullRequestFollows(), []);
  assert.equal(
    readdirSync(dirname(path)).filter((name) => name.includes(".corrupt-"))
      .length,
    1,
  );
});

test("an unfollow is forgotten 90 days after the pull request was last seen", () => {
  observe(49, { reviewRequested: true }, 1_000);
  unfollowPullRequest(identity(49), "me", 1_500);
  // Still remembered: the same request read again does not follow.
  observe(49, { reviewRequested: true }, 2_000);
  assert.deepEqual(listPullRequestFollows(), []);
  vi.setSystemTime(2_000 + 91 * 24 * 60 * 60_000);
  // Swept on the next write; the request then follows again.
  observe(50, {}, 3_000);
  observe(49, { reviewRequested: true }, 4_000);
  assert.equal(listPullRequestFollows().length, 1);
});

/* ------------------------- A2-fix-2 regressions ------------------------- */

test("A2-R3: a terminal read retires only a follow that has seen nothing newer", () => {
  // Alice saw #60 open at 3 000 (reopened); Bob last saw it at 1 000.
  observe(
    60,
    { reviewRequested: true, viewerReview: { login: "alice" } },
    3_000,
    undefined,
    "alice",
  );
  observe(
    60,
    { reviewRequested: true, viewerReview: { login: "bob" } },
    1_000,
    undefined,
    "bob",
  );
  // A "closed" read at 2 000 — a cached answer from before the reopen.
  retirePullRequestFollows([{ identity: identity(60), readAt: 2_000 }]);
  assert.deepEqual(
    listPullRequestFollows().map((follow) => [follow.account, follow.since]),
    [["alice", 3_000]],
  );
  // The same read time as the newest observation still applies, like an
  // observation does; a newer one retires the rest.
  retirePullRequestFollows([{ identity: identity(60), readAt: 3_000 }]);
  assert.deepEqual(listPullRequestFollows(), []);
});

test("A2-R3: an unfollow seen after a terminal read is not forgotten by it", () => {
  observe(61, { reviewRequested: true }, 1_000);
  unfollowPullRequest(identity(61), "me", 2_500);
  retirePullRequestFollows([{ identity: identity(61), readAt: 2_000 }]);
  // Still remembered: the same request read again does not follow.
  observe(61, { reviewRequested: true }, 3_000);
  assert.deepEqual(listPullRequestFollows(), []);
});

test("A2-R1: a standing-only read after a proven none keeps the review it raises the watermark for", () => {
  // Followed on a request; the read proved you had not reviewed yet.
  observe(
    62,
    {
      reviewRequested: true,
      viewerReview: { login: "me", latest: null, standing: null },
    },
    1_000,
  );
  // You approve while a new draft is pending: latest unknown, standing proven.
  const standing = { id: "S1", verdict: "approved" as const, submittedAt: 500 };
  observe(
    62,
    { viewerReview: { login: "me", standing, incomplete: "pending-draft" } },
    2_000,
  );
  const [follow] = listPullRequestFollows();
  assert.deepEqual(follow?.viewerReview, {
    login: "me",
    standing,
    incomplete: "pending-draft",
  });
  assert.equal(follow?.reviewedAt, 500);
});

test("A2-R1: a standing review newer than the kept latest replaces it; an older one does not", () => {
  observe(63, { viewerReview: reviewedAt("R1", 100) }, 1_000);
  const older = { id: "R0", verdict: "approved" as const, submittedAt: 50 };
  observe(
    63,
    { viewerReview: { login: "me", standing: older, incomplete: "truncated" } },
    1_500,
  );
  assert.equal(listPullRequestFollows()[0]?.viewerReview?.latest?.id, "R1");
  assert.equal(listPullRequestFollows()[0]?.reviewedAt, 100);
  const newer = { id: "R2", verdict: "approved" as const, submittedAt: 300 };
  observe(
    63,
    { viewerReview: { login: "me", standing: newer, incomplete: "truncated" } },
    2_000,
  );
  const [follow] = listPullRequestFollows();
  assert.deepEqual(follow?.viewerReview?.standing, newer);
  assert.equal(follow?.reviewedAt, 300);
  // No record's watermark is ahead of the review it keeps.
  for (const record of listPullRequestFollows()) {
    const kept = [
      record.viewerReview?.latest?.submittedAt,
      record.viewerReview?.standing?.submittedAt,
    ].filter((at): at is number => at !== undefined);
    assert.equal(
      record.reviewedAt,
      kept.length ? Math.max(...kept) : undefined,
    );
  }
});

function followedItem(
  number: number,
  overrides: Partial<PullRequestInventoryItem> = {},
): PullRequestInventoryItem {
  return {
    projectId: "p",
    provider: "github",
    repositoryKey: "acme/app",
    repoWebUrl: "https://github.com/acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    title: `Pull ${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    mine: false,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
    ...overrides,
  };
}

test("A2-R2: served follow fields are the current account's, never another's", () => {
  // Alice follows #64 because she reviewed it; Bob, later, on a request.
  observe(
    64,
    { viewerReview: { ...reviewedAt("A1", 100, "alice") } },
    1_000,
    undefined,
    "alice",
  );
  observe(
    64,
    {
      reviewRequested: true,
      title: "Bob's title",
      viewerReview: { login: "bob", latest: null },
    },
    2_000,
    "b".repeat(40),
    "bob",
  );
  // Alice's snapshot: #64 listed and followed, #65 hers only.
  const listed = followedItem(64, {
    viewerReview: reviewedAt("A1", 100, "alice"),
    followed: { since: 1_000, reasons: ["reviewed"] },
  });
  const asBob = bindFollowsToViewer([listed], () => "bob");
  assert.deepEqual(asBob[0]?.followed, {
    since: 2_000,
    reasons: ["review-requested"],
  });
  // An item the build did not mark is marked for the account that follows it.
  const unmarked = followedItem(64);
  assert.deepEqual(bindFollowsToViewer([unmarked], () => "bob")[0]?.followed, {
    since: 2_000,
    reasons: ["review-requested"],
  });
  // As Alice the snapshot item is served as built.
  const asAlice = [listed];
  assert.equal(
    bindFollowsToViewer(asAlice, () => "alice"),
    asAlice,
  );
});

test("A2-R2: a last-known item is rebuilt whole from the current account's record", () => {
  observe(
    66,
    { title: "Alice's title", viewerReview: reviewedAt("A1", 100, "alice") },
    1_000,
    "a".repeat(40),
    "alice",
  );
  observe(
    66,
    {
      reviewRequested: true,
      title: "Bob's title",
      draft: true,
      viewerReview: { login: "bob", latest: null },
    },
    2_000,
    "b".repeat(40),
    "bob",
  );
  const alices = followedItem(66, {
    title: "Alice's title",
    author: "alex",
    viewerReview: reviewedAt("A1", 100, "alice"),
    headSha: "a".repeat(40),
    followed: { since: 1_000, reasons: ["reviewed"], unlisted: true },
    stale: { observedAt: 1_000, reason: "failed" },
    worktreeId: "wt-66",
  });
  const [asBob] = bindFollowsToViewer([alices], () => "bob");
  assert.equal(asBob?.title, "Bob's title");
  assert.equal(asBob?.reviewRequested, true);
  assert.equal(asBob?.draft, true);
  assert.equal(asBob?.headSha, "b".repeat(40));
  assert.deepEqual(asBob?.viewerReview, { login: "bob", latest: null });
  assert.deepEqual(asBob?.followed, {
    since: 2_000,
    reasons: ["review-requested"],
    unlisted: true,
  });
  // The age is Bob's record's; the reason and local joins are the build's.
  assert.deepEqual(asBob?.stale, { observedAt: 2_000, reason: "failed" });
  assert.equal(asBob?.worktreeId, "wt-66");
});
