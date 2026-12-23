/**
 * The bounded direct re-read of followed pull requests: concurrency, the
 * per-build limit, the time budget, the rate-limit floor, and that every
 * request ends with an outcome — never silently dropped. Run:
 *   pnpm --filter @assistant/server test src/pullRequestFollowRecheck.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import type { GitHostingProvider, PullRequestRecheck } from "./gitHosting.ts";
import {
  invalidateFollowRechecks,
  recheckFollows,
  resetFollowRechecksForTests,
  type FollowRecheckRequest,
} from "./pullRequestFollowRecheck.ts";
import type { PullRequestFollowRecord } from "./pullRequestFollows.ts";

afterEach(() => resetFollowRechecksForTests());

function record(
  repo: string,
  number: number,
  observedAt = number,
): PullRequestFollowRecord {
  return {
    projectId: repo,
    provider: "github",
    repositoryKey: `acme/${repo}`,
    number,
    repoWebUrl: `https://github.com/acme/${repo}`,
    since: 1,
    reasons: ["reviewed"],
    observedAt,
    title: `Pull ${number}`,
    url: `https://github.com/acme/${repo}/pull/${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    requested: false,
  };
}

function answer(
  number: number,
  state: PullRequestRecheck["state"] = "open",
): PullRequestRecheck {
  return {
    state,
    pull: {
      number,
      url: `https://github.com/acme/x/pull/${number}`,
      title: `Pull ${number}`,
      headBranch: "h",
      baseBranch: "main",
      mine: false,
      reviewRequested: false,
    },
  };
}

function provider(
  repo: string,
  read: (
    numbers: number[],
    options?: { signal?: AbortSignal },
  ) => Promise<Map<number, PullRequestRecheck>>,
  extra: Partial<GitHostingProvider> = {},
): GitHostingProvider {
  return {
    kind: "github",
    repoWebUrl: `https://github.com/acme/${repo}`,
    readPullRequests: read,
    ...extra,
  } as unknown as GitHostingProvider;
}

function request(
  rec: PullRequestFollowRecord,
  prov: GitHostingProvider | null,
): FollowRecheckRequest {
  return {
    key: `github#${rec.repositoryKey}#${rec.number}`,
    projectId: rec.projectId,
    record: rec,
    provider: prov,
  };
}

test("calls run at most `concurrency` at once, batched per repository", async () => {
  let running = 0;
  let peak = 0;
  const calls: number[][] = [];
  const read = async (numbers: number[]) => {
    calls.push(numbers);
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    return new Map(numbers.map((n) => [n, answer(n)]));
  };
  const requests = ["a", "b", "c"].flatMap((repo) => {
    const prov = provider(repo, read);
    // 12 per repository: two batches each (10 + 2).
    return Array.from({ length: 12 }, (_, i) =>
      request(record(repo, i + 1), prov),
    );
  });

  const outcomes = await recheckFollows(requests, { concurrency: 2 });

  assert.equal(peak, 2);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((numbers) => numbers.length <= 10));
  assert.equal(outcomes.size, 36);
  assert.ok([...outcomes.values()].every((o) => o.kind === "answered"));
});

test("past the per-build limit the longest-unconfirmed go first; the rest are skipped", async () => {
  const seen: number[] = [];
  const prov = provider("a", async (numbers) => {
    seen.push(...numbers);
    return new Map(numbers.map((n) => [n, answer(n)]));
  });
  const requests = [5, 1, 4, 2, 3].map((n) =>
    request(record("a", n, n * 10), prov),
  );
  const outcomes = await recheckFollows(requests, { limit: 3 });
  assert.deepEqual(seen.sort(), [1, 2, 3]);
  assert.deepEqual(outcomes.get("github#acme/a#4"), {
    kind: "unread",
    reason: "skipped",
  });
  assert.deepEqual(outcomes.get("github#acme/a#5"), {
    kind: "unread",
    reason: "skipped",
  });
});

test("a call that outlives the budget leaves its pull requests skipped", async () => {
  const prov = provider(
    "a",
    () => new Promise(() => {}), // never answers
  );
  const outcomes = await recheckFollows([request(record("a", 1), prov)], {
    budgetMs: 10,
  });
  assert.deepEqual(outcomes.get("github#acme/a#1"), {
    kind: "unread",
    reason: "skipped",
  });
});

test("a low rate-limit budget skips instead of spending it", async () => {
  let called = false;
  const prov = provider(
    "a",
    async () => {
      called = true;
      return new Map();
    },
    { rateLimit: () => ({ remaining: 10, resetAt: 0 }) },
  );
  const outcomes = await recheckFollows([request(record("a", 1), prov)]);
  assert.equal(called, false);
  assert.equal(outcomes.get("github#acme/a#1")?.kind, "unread");
});

test("a thrown or partial answer is FAILED, never closed", async () => {
  const throwing = provider("a", async () => {
    throw new Error("502");
  });
  const partial = provider("b", async () => new Map([[1, answer(1)]]));
  const outcomes = await recheckFollows([
    request(record("a", 1), throwing),
    request(record("b", 1), partial),
    request(record("b", 2), partial),
  ]);
  assert.deepEqual(outcomes.get("github#acme/a#1"), {
    kind: "unread",
    reason: "failed",
  });
  assert.equal(outcomes.get("github#acme/b#1")?.kind, "answered");
  assert.deepEqual(outcomes.get("github#acme/b#2"), {
    kind: "unread",
    reason: "failed",
  });
});

test("no provider, or one for another repository, is unavailable", async () => {
  const other = provider("elsewhere", async () => new Map());
  const outcomes = await recheckFollows([
    request(record("a", 1), null),
    request(record("a", 2), other),
  ]);
  assert.deepEqual(outcomes.get("github#acme/a#1"), {
    kind: "unread",
    reason: "unavailable",
  });
  assert.deepEqual(outcomes.get("github#acme/a#2"), {
    kind: "unread",
    reason: "unavailable",
  });
});

test("answers are cached until invalidated", async () => {
  let calls = 0;
  const prov = provider("a", async (numbers) => {
    calls += 1;
    return new Map(numbers.map((n) => [n, answer(n, "merged")]));
  });
  const req = request(record("a", 1), prov);
  await recheckFollows([req]);
  await recheckFollows([req]);
  assert.equal(calls, 1);
  invalidateFollowRechecks(req.key);
  await recheckFollows([req]);
  assert.equal(calls, 2);
});

/* ------------------------- A2-fix-1 regressions ------------------------- */

test("A2-F3: the budget aborts a provider batch, so nothing starts after it", async () => {
  let signal: AbortSignal | undefined;
  let started = 0;
  const slow = provider("budget", async (numbers, options) => {
    signal = options?.signal;
    const out = new Map<number, PullRequestRecheck>();
    // Like the Forgejo loop: one request per number, each checking the signal.
    for (const number of numbers) {
      if (signal?.aborted) break;
      started += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      out.set(number, answer(number));
    }
    return out;
  });
  const outcomes = await recheckFollows(
    [1, 2, 3].map((n) => request(record("budget", n), slow)),
    { budgetMs: 20 },
  );
  assert.ok(signal, "the batch is given the budget's abort signal");
  assert.equal(signal.aborted, true);
  assert.deepEqual(
    [...outcomes.values()].map((outcome) => outcome.kind),
    ["unread", "unread", "unread"],
  );
  // Let the abandoned loop run out: it must not start another read.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(started, 1);
});

test("A2-F5: follows that keep failing rotate, so later ones still get read", async () => {
  const read: number[][] = [];
  const failing = provider("rotate", async (numbers) => {
    read.push(numbers);
    return new Map();
  });
  const requests = [1, 2, 3].map((n) => request(record("rotate", n), failing));
  for (let round = 0; round < 3; round += 1)
    await recheckFollows(requests, { limit: 1 });
  assert.deepEqual(read, [[1], [2], [3]]);
});

test("A2-R3: a cached answer older than the follow's newest observation is read again", async () => {
  let state: PullRequestRecheck["state"] = "closed";
  let calls = 0;
  const prov = provider("r3", async (numbers) => {
    calls += 1;
    return new Map(numbers.map((n) => [n, answer(n, state)]));
  });
  const first = await recheckFollows([request(record("r3", 5, 0), prov)]);
  const closedAt = (
    first.get("github#acme/r3#5") as { readAt: number } | undefined
  )?.readAt;
  assert.ok(closedAt !== undefined);
  // Unchanged follow: the cached answer still speaks for it.
  await recheckFollows([request(record("r3", 5, closedAt), prov)]);
  assert.equal(calls, 1);
  // Reopened and observed open after that read: the cached "closed" is
  // superseded and dropped, and the provider is asked again.
  state = "open";
  const reopened = { ...record("r3", 5, closedAt + 1), since: closedAt + 1 };
  const again = await recheckFollows([request(reopened, prov)]);
  assert.equal(calls, 2);
  const outcome = again.get("github#acme/r3#5");
  assert.equal(outcome?.kind, "answered");
  assert.equal(
    outcome?.kind === "answered" ? outcome.recheck.state : undefined,
    "open",
  );
});
