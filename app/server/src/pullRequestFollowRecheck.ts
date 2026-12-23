/**
 * Direct re-reads of followed pull requests the open list no longer names
 * (`pullRequestFollows.ts`, `docs/pull-requests.md#follows`).
 *
 * Bounded three ways so it fits inside the inventory build's deadline and the
 * provider's budget: at most {@link RECHECK_LIMIT} uncached pull requests per
 * build, at most {@link RECHECK_CONCURRENCY} provider calls at once, each
 * batching up to {@link MAX_PULL_REQUEST_RECHECKS} numbers of one repository,
 * and nothing started or awaited past {@link RECHECK_BUDGET_MS}: the budget
 * ABORTS the provider calls in flight, which start no further request. A call
 * is not started while the provider reports fewer than
 * {@link RECHECK_MIN_RATE_REMAINING} requests left. Anything that did not get
 * an answer is reported as UNREAD with a reason — never as closed.
 *
 * The limit rotates: never-tried pull requests go first, then the longest
 * since their last ATTEMPT — answered or not — so follows that keep failing
 * cannot hold the limit and starve the rest.
 *
 * Answers are cached per pull request for the same period as the inventory's
 * other per-pull-request reads, and dropped by the same invalidations — and
 * by the follow itself: an answer read before the follow's newest observation
 * is superseded (`readIsCurrentFor`), so a cached "closed" never outlives the
 * reopened pull request a newer list showed; it is read again instead.
 */
import type { GitHostingProviderKind } from "@assistant/shared";
import {
  MAX_PULL_REQUEST_RECHECKS,
  type GitHostingProvider,
  type PullRequestRecheck,
} from "./gitHosting.ts";
import {
  readIsCurrentFor,
  type PullRequestFollowRecord,
} from "./pullRequestFollows.ts";
import { pullRequestIdentity } from "./pullRequestIdentity.ts";

const RECHECK_LIMIT = 50;
const RECHECK_CONCURRENCY = 2;
const RECHECK_BUDGET_MS = 30_000;
const RECHECK_MIN_RATE_REMAINING = 250;
/** The inventory's per-pull-request read period (`pullRequestInventory.ts`). */
const RECHECK_CACHE_MS = 5 * 60_000;

/** One followed pull request to re-read, with its project's provider. */
export interface FollowRecheckRequest {
  /** Repository-scoped identity (`pullRequestIdentity.ts`), the cache key. */
  key: string;
  /** Groups requests that share one provider object. */
  projectId: string;
  record: PullRequestFollowRecord;
  provider: GitHostingProvider | null;
}

export type FollowRecheckOutcome =
  | {
      kind: "answered";
      recheck: PullRequestRecheck;
      /** When the provider was asked; the answer's facts are as of then. */
      readAt: number;
    }
  | { kind: "unread"; reason: "failed" | "skipped" | "unavailable" };

export interface FollowRecheckOptions {
  limit?: number;
  concurrency?: number;
  budgetMs?: number;
}

const cache = new Map<
  string,
  { at: number; readAt: number; value: PullRequestRecheck }
>();
/** When each pull request was last sent to its provider, for rotation. */
const attempted = new Map<string, number>();
let generation = 0;

/** Drop cached answers: all of them, or those of one pull request identity. */
export function invalidateFollowRechecks(key?: string): void {
  generation += 1;
  if (key === undefined) cache.clear();
  else cache.delete(key);
}

/** Test seam: forget the rotation too. */
export function resetFollowRechecksForTests(): void {
  invalidateFollowRechecks();
  attempted.clear();
}

function providerServes(
  provider: GitHostingProvider,
  kind: GitHostingProviderKind,
  repositoryKey: string,
): boolean {
  const identity = pullRequestIdentity(provider.kind, provider.repoWebUrl, 1);
  return provider.kind === kind && identity?.repositoryKey === repositoryKey;
}

/** Re-read `requests`, answering every one of them with an outcome. */
export async function recheckFollows(
  requests: FollowRecheckRequest[],
  options: FollowRecheckOptions = {},
): Promise<Map<string, FollowRecheckOutcome>> {
  const limit = options.limit ?? RECHECK_LIMIT;
  const concurrency = options.concurrency ?? RECHECK_CONCURRENCY;
  const budgetMs = options.budgetMs ?? RECHECK_BUDGET_MS;
  const outcomes = new Map<string, FollowRecheckOutcome>();
  const now = Date.now();

  const pending: FollowRecheckRequest[] = [];
  for (const request of requests) {
    const cached = cache.get(request.key);
    if (cached && now - cached.at < RECHECK_CACHE_MS) {
      if (readIsCurrentFor(request.record, cached.readAt)) {
        outcomes.set(request.key, {
          kind: "answered",
          recheck: cached.value,
          readAt: cached.readAt,
        });
        continue;
      }
      cache.delete(request.key);
    }
    const { provider, record } = request;
    if (
      !provider?.readPullRequests ||
      !providerServes(provider, record.provider, record.repositoryKey)
    ) {
      outcomes.set(request.key, { kind: "unread", reason: "unavailable" });
      continue;
    }
    pending.push(request);
  }
  pending.sort(
    (a, b) =>
      (attempted.get(a.key) ?? -1) - (attempted.get(b.key) ?? -1) ||
      a.record.observedAt - b.record.observedAt,
  );
  for (const request of pending.slice(limit))
    outcomes.set(request.key, { kind: "unread", reason: "skipped" });

  // One job per batch of one project's pull requests.
  const byProject = new Map<string, FollowRecheckRequest[]>();
  for (const request of pending.slice(0, limit)) {
    const group = byProject.get(request.projectId) ?? [];
    group.push(request);
    byProject.set(request.projectId, group);
  }
  const jobs: FollowRecheckRequest[][] = [];
  for (const group of byProject.values())
    for (let at = 0; at < group.length; at += MAX_PULL_REQUEST_RECHECKS)
      jobs.push(group.slice(at, at + MAX_PULL_REQUEST_RECHECKS));

  const startedAt = generation;
  // The budget cancels, not just stops waiting: a provider call still looping
  // over its numbers must not keep spending requests nobody will read.
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => budget.abort(), budgetMs);
  budgetTimer.unref?.();
  const runJob = async (job: FollowRecheckRequest[]): Promise<void> => {
    const provider = job[0]!.provider!;
    const unread = (reason: "failed" | "skipped"): void => {
      for (const request of job)
        if (!outcomes.has(request.key))
          outcomes.set(request.key, { kind: "unread", reason });
    };
    const rate = provider.rateLimit?.();
    if (
      budget.signal.aborted ||
      (rate && rate.remaining < RECHECK_MIN_RATE_REMAINING)
    )
      return unread("skipped");
    const readAt = Date.now();
    for (const request of job) attempted.set(request.key, readAt);
    const timedOut = new Promise<"timeout">((resolve) => {
      budget.signal.addEventListener("abort", () => resolve("timeout"), {
        once: true,
      });
    });
    try {
      const answer = await Promise.race([
        provider.readPullRequests!(
          job.map((request) => request.record.number),
          { signal: budget.signal },
        ),
        timedOut,
      ]);
      if (answer === "timeout") return unread("skipped");
      for (const request of job) {
        const recheck = answer.get(request.record.number);
        if (!recheck) continue;
        outcomes.set(request.key, { kind: "answered", recheck, readAt });
        if (generation === startedAt)
          cache.set(request.key, { at: Date.now(), readAt, value: recheck });
      }
      unread("failed");
    } catch {
      unread(budget.signal.aborted ? "skipped" : "failed");
    }
  };
  const queue = [...jobs];
  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift())
          await runJob(job);
      }),
    );
  } finally {
    clearTimeout(budgetTimer);
  }
  return outcomes;
}
