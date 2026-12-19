/**
 * The authenticated user's own reviews on Forgejo pull requests, as the same
 * `PullRequestViewerReview` GitHub's open list gives (`githubViewerReview.ts`).
 * Forgejo's pull list carries no review, so each pull request's
 * `GET /repos/{owner}/{repo}/pulls/{n}/reviews` is paged here, within a
 * budget, and remembered while the pull request is unchanged.
 *
 * Every part is proven or left unknown. A pending draft or a review request
 * is never a review; a read that did not reach the end proves nothing; a
 * reviewed commit is Forgejo's `commit_id`, never a local checkout's head.
 */
import type {
  PullRequestInventoryItem,
  PullRequestReviewVerdict,
  PullRequestViewerReview,
  PullRequestViewerReviewEntry,
} from "@assistant/shared";

/** One entry of Forgejo's review list, as far as this module reads it. */
export interface ForgejoReviewRecord {
  id?: number | string | null;
  user?: { login?: string | null } | null;
  state?: string | null;
  /** Forgejo fills it from the review's creation time. */
  submitted_at?: string | null;
  commit_id?: string | null;
  dismissed?: boolean | null;
  stale?: boolean | null;
}

/** What one paged read of a pull request's reviews proved. */
export type ForgejoReviewRead =
  /** Every review Forgejo holds for this pull request was read. */
  | { kind: "complete"; reviews: ForgejoReviewRecord[] }
  /** The read stopped early (page cap or budget): presence proves nothing. */
  | { kind: "truncated" }
  /** The answer could not be read, or did not prove where the list ends. */
  | { kind: "unreadable" };

type Standing = NonNullable<PullRequestViewerReview["standing"]>;

/** Forgejo spellings that are never a submitted review. */
const NOT_A_REVIEW = new Set(["PENDING", "REQUEST_REVIEW"]);

const GIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * Forgejo's review state onto the shared verdicts. A dismissal is a FLAG on
 * the approval or change request it withdrew; Forgejo dismisses nothing else,
 * so a comment stays a comment. `stale` (new commits since) changes no
 * verdict: the reviewed commit tells that apart. Anything else is unknown.
 */
function verdictOf(
  review: ForgejoReviewRecord,
): PullRequestReviewVerdict | undefined {
  switch (review.state) {
    case "APPROVED":
      return review.dismissed === true ? "dismissed" : "approved";
    case "REQUEST_CHANGES":
      return review.dismissed === true ? "dismissed" : "changes-requested";
    case "COMMENT":
      return "commented";
    default:
      return undefined;
  }
}

/** A submitted review as wire evidence, or `undefined` when it is not provable. */
function entryOf(
  review: ForgejoReviewRecord,
): PullRequestViewerReviewEntry | undefined {
  const verdict = verdictOf(review);
  const id =
    typeof review.id === "number" || typeof review.id === "string"
      ? String(review.id)
      : "";
  const submittedAt = review.submitted_at
    ? Date.parse(review.submitted_at)
    : NaN;
  if (!verdict || !id || !Number.isFinite(submittedAt)) return undefined;
  const oid = review.commit_id;
  return {
    id,
    verdict,
    submittedAt,
    ...(oid && GIT_OID.test(oid) ? { commitSha: oid.toLowerCase() } : {}),
  };
}

/** Newer first: submission time, then Forgejo's increasing numeric id. */
function newer(
  a: PullRequestViewerReviewEntry,
  b: PullRequestViewerReviewEntry,
): boolean {
  if (a.submittedAt !== b.submittedAt) return a.submittedAt > b.submittedAt;
  return Number(a.id) > Number(b.id);
}

function newest<T extends PullRequestViewerReviewEntry>(
  entries: T[],
): T | null {
  let best: T | null = null;
  for (const entry of entries) if (!best || newer(entry, best)) best = entry;
  return best;
}

/**
 * Your evidence from one read of a pull request's reviews. `login` is the
 * Forgejo account the read was made as; reviews are matched to it
 * case-insensitively.
 *
 * Only a COMPLETE read proves anything, "none" included. A review of yours
 * this module cannot read (an unknown state, no id or no time) leaves unknown
 * every part it could be newer than: it may be your latest, or your standing
 * decision.
 */
export function forgejoViewerReview(
  read: ForgejoReviewRead,
  login: string,
): PullRequestViewerReview {
  if (read.kind !== "complete") return { login, incomplete: read.kind };
  const me = login.toLowerCase();
  const entries: PullRequestViewerReviewEntry[] = [];
  const unreadableTimes: number[] = [];
  for (const review of read.reviews) {
    if (review.user?.login?.toLowerCase() !== me) continue;
    if (review.state && NOT_A_REVIEW.has(review.state)) continue;
    const entry = entryOf(review);
    if (entry) entries.push(entry);
    else
      unreadableTimes.push(
        review.submitted_at ? Date.parse(review.submitted_at) : NaN,
      );
  }

  let latest: PullRequestViewerReviewEntry | null | undefined = newest(entries);
  let standing: Standing | null | undefined = newest(
    entries.filter((entry): entry is Standing => entry.verdict !== "commented"),
  );
  // `!(t < known)` holds for an unknown time too: it may be the newest.
  for (const at of unreadableTimes) {
    if (latest !== undefined && !(latest && at < latest.submittedAt))
      latest = undefined;
    if (standing !== undefined && !(standing && at < standing.submittedAt))
      standing = undefined;
  }

  return {
    login,
    ...(latest !== undefined ? { latest } : {}),
    ...(standing !== undefined ? { standing } : {}),
    ...(latest === undefined || standing === undefined
      ? { incomplete: "unreadable" as const }
      : {}),
  };
}

/** One page of Forgejo's review list, with what proves where it ends. */
export interface ForgejoReviewPage {
  data: unknown;
  /** `X-Total-Count`: every review the list holds, counted by Forgejo. */
  totalCount: number | null;
  /** Who answered (`forgejoPrincipal`). */
  principal: string;
}

/**
 * Read one pull request's reviews page by page until the list is proven
 * read to its end, or a page may not be taken (`takePage`: the per-pull-request
 * cap, the sweep's page budget or its deadline), which is a TRUNCATED read.
 *
 * The end is proven only by `X-Total-Count`: once `pages × the largest page
 * seen` covers it, every row was served. Comparing against the largest page
 * actually RETURNED stays sound when the instance caps the page size below
 * the one asked for, and when an older Forgejo leaves other users' pending
 * drafts out of a page after counting them (it then reads one page more).
 * Without the header nothing proves the end: unreadable. A page answered by
 * another principal is a failure. A failed page THROWS.
 */
export async function readForgejoReviews(
  readPage: (page: number) => Promise<ForgejoReviewPage>,
  options: { principal: string; takePage: (page: number) => boolean },
): Promise<ForgejoReviewRead> {
  const reviews: ForgejoReviewRecord[] = [];
  let total = 0;
  let widest = 0;
  for (let page = 1; ; page += 1) {
    if (!options.takePage(page)) return { kind: "truncated" };
    const res = await readPage(page);
    if (res.principal !== options.principal)
      throw new Error("Forgejo answered as another account.");
    if (!Array.isArray(res.data) || res.totalCount === null)
      return { kind: "unreadable" };
    // A review submitted mid-read raises the count: the larger one stands.
    total = Math.max(total, res.totalCount);
    widest = Math.max(widest, res.data.length);
    for (const review of res.data)
      if (review && typeof review === "object")
        reviews.push(review as ForgejoReviewRecord);
    if (widest * page >= total) return { kind: "complete", reviews };
  }
}

/** Page size asked of Forgejo: its default `MAX_RESPONSE_ITEMS`. */
export const FORGEJO_REVIEW_PAGE_SIZE = 50;
/** Pages one pull request may take: 200 rows, review requests included. */
const PAGES_PER_PULL = 4;
/** Pages one list sweep may take: one each for a full list, plus headroom. */
const PAGES_PER_SWEEP = 75;
/** Pull requests whose reviews are read at once. */
const SWEEP_CONCURRENCY = 4;
/** How long one sweep may take before the rest is cut. */
const SWEEP_MS = 20_000;
/**
 * How long an unchanged pull request's evidence is kept. Forgejo raises a
 * pull request's `updated_at` when a review is submitted or dismissed and its
 * head when commits land, which is the key; this bound is a backstop for an
 * instance that does not.
 */
const CACHE_MS = 15 * 60_000;
const CACHE_ENTRIES = 2_000;

interface CachedEvidence {
  at: number;
  headSha: string;
  updatedAt: string;
  login: string;
  evidence: PullRequestViewerReview;
}

const cache = new Map<string, CachedEvidence>();

/**
 * Bumped by every invalidation: `epoch` by a forget-all, a repository's entry
 * by a forget of it. A read samples both before its first page; if either
 * moved by the time it answers, a write landed meanwhile and the answer may
 * predate it, so it is neither remembered nor served as current.
 */
let epoch = 0;
const repositoryGenerations = new Map<string, number>();

function generationOf(repository: string): string {
  return `${epoch}:${repositoryGenerations.get(repository.toLowerCase()) ?? 0}`;
}

/**
 * Pull requests whose last read hit {@link PAGES_PER_PULL}, keyed like the
 * cache. Their evidence is never kept (a cut read is unknown, and a later
 * read may finish); this only schedules them after the others, so a few very
 * long review histories cannot spend the sweep budget every build and starve
 * the rest.
 */
const capped = new Set<string>();

function noteCapped(key: string, cut: boolean): void {
  capped.delete(key);
  if (!cut) return;
  capped.add(key);
  while (capped.size > CACHE_ENTRIES) {
    const oldest = capped.values().next().value;
    if (oldest === undefined) break;
    capped.delete(oldest);
  }
}

function cacheKey(
  principal: string,
  repository: string,
  number: number,
): string {
  return `${principal}\n${repository.toLowerCase()}\n${number}`;
}

/** Forget what is remembered for `owner/repo` (every account), or for all. */
export function forgetForgejoViewerReviews(
  owner?: string,
  repo?: string,
): void {
  if (owner === undefined || repo === undefined) {
    epoch += 1;
    repositoryGenerations.clear();
    cache.clear();
    capped.clear();
    return;
  }
  const name = `${owner}/${repo}`.toLowerCase();
  repositoryGenerations.set(name, (repositoryGenerations.get(name) ?? 0) + 1);
  const repository = `\n${name}`;
  for (const key of cache.keys())
    if (key.slice(0, key.lastIndexOf("\n")).endsWith(repository))
      cache.delete(key);
}

function remember(key: string, entry: CachedEvidence): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** One listed pull request whose evidence a sweep should read. */
export interface ForgejoViewerReviewTarget {
  number: number;
  headSha?: string;
  updatedAt?: string;
}

export interface ForgejoViewerReviewSweep {
  /** `owner/repo`, for the cache and its invalidation. */
  repository: string;
  /** The account the list was read as (`resolveForgejoLogin`). */
  login: string;
  /** Who that is (`forgejoPrincipal`); every page must be answered as it. */
  principal: string;
  readPage: (
    number: number,
    page: number,
    signal: AbortSignal,
  ) => Promise<ForgejoReviewPage>;
  /** The caller's cancellation; once it fires, no further page is read. */
  signal?: AbortSignal;
}

/**
 * Your evidence on each target, read with at most {@link SWEEP_CONCURRENCY}
 * pull requests at once, {@link PAGES_PER_PULL} pages each and
 * {@link PAGES_PER_SWEEP} pages and {@link SWEEP_MS} in all. A pull request
 * the budget cut is `truncated`, one whose read failed `unreadable`: unknown
 * either way, never "none", and so is one whose repository was invalidated
 * while it read. Only a complete read is remembered, while the pull request's
 * head and `updated_at` stay the same.
 */
export async function forgejoViewerReviews(
  targets: ForgejoViewerReviewTarget[],
  sweep: ForgejoViewerReviewSweep,
): Promise<Map<number, PullRequestViewerReview>> {
  const out = new Map<number, PullRequestViewerReview>();
  const queue: ForgejoViewerReviewTarget[] = [];
  const now = Date.now();
  for (const target of targets) {
    const key = cacheKey(sweep.principal, sweep.repository, target.number);
    const hit = cache.get(key);
    if (
      hit &&
      now - hit.at < CACHE_MS &&
      hit.headSha === target.headSha &&
      hit.updatedAt === target.updatedAt &&
      hit.login.toLowerCase() === sweep.login.toLowerCase()
    )
      out.set(target.number, { ...hit.evidence, login: sweep.login });
    else queue.push(target);
  }
  if (!queue.length) return out;
  const isCapped = (target: ForgejoViewerReviewTarget): boolean =>
    capped.has(cacheKey(sweep.principal, sweep.repository, target.number));
  queue.sort((a, b) => Number(isCapped(a)) - Number(isCapped(b)));

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SWEEP_MS);
  const signal = sweep.signal
    ? AbortSignal.any([sweep.signal, deadline.signal])
    : deadline.signal;
  let pagesLeft = PAGES_PER_SWEEP;
  const readOne = async (target: ForgejoViewerReviewTarget): Promise<void> => {
    const key = cacheKey(sweep.principal, sweep.repository, target.number);
    const generation = generationOf(sweep.repository);
    let budgetCut = false;
    let pullCut = false;
    const takePage = (page: number): boolean => {
      if (page > PAGES_PER_PULL) {
        pullCut = true;
        return false;
      }
      if (pagesLeft <= 0 || signal.aborted) {
        budgetCut = true;
        return false;
      }
      pagesLeft -= 1;
      return true;
    };
    let read: ForgejoReviewRead;
    try {
      read = await readForgejoReviews(
        (page) => sweep.readPage(target.number, page, signal),
        { principal: sweep.principal, takePage },
      );
    } catch {
      read = deadline.signal.aborted
        ? { kind: "truncated" }
        : { kind: "unreadable" };
    }
    if (generationOf(sweep.repository) !== generation) {
      out.set(target.number, { login: sweep.login, incomplete: "truncated" });
      return;
    }
    if (!budgetCut && !signal.aborted) noteCapped(key, pullCut);
    const evidence = forgejoViewerReview(read, sweep.login);
    out.set(target.number, evidence);
    if (
      read.kind === "complete" &&
      !budgetCut &&
      !signal.aborted &&
      target.headSha &&
      target.updatedAt
    )
      remember(key, {
        at: Date.now(),
        headSha: target.headSha,
        updatedAt: target.updatedAt,
        login: sweep.login,
        evidence,
      });
  };
  try {
    await Promise.all(
      Array.from(
        { length: Math.min(SWEEP_CONCURRENCY, queue.length) },
        async () => {
          for (let next = queue.shift(); next; next = queue.shift())
            await readOne(next);
        },
      ),
    );
  } finally {
    clearTimeout(timer);
  }
  return out;
}

/**
 * Was this evidence read as `current`, who "you" are on its instance now
 * (`null` = not proven)? Logins compare case-insensitively.
 */
export function viewerReviewReadAs(
  review: PullRequestViewerReview,
  current: string | null,
): boolean {
  const login = review.login?.toLowerCase();
  return Boolean(login) && login === current?.toLowerCase();
}

/**
 * Serve Forgejo review evidence only against the account it was read as.
 * `loginFor(repoWebUrl)` is who "you" are on that instance NOW
 * (`currentForgejoViewerLogin`); evidence naming another login, or none, or
 * served while the current login is not proven, is dropped to unknown —
 * the Forgejo twin of `bindGithubViewerReviews`. Items that need no change
 * keep their identity.
 */
export function bindForgejoViewerReviews(
  items: PullRequestInventoryItem[],
  loginFor: (repoWebUrl: string) => string | null,
): PullRequestInventoryItem[] {
  const logins = new Map<string, string | null>();
  let changed = false;
  const bound = items.map((item) => {
    if (item.provider !== "forgejo" || !item.viewerReview) return item;
    if (!logins.has(item.repoWebUrl))
      logins.set(item.repoWebUrl, loginFor(item.repoWebUrl));
    if (
      viewerReviewReadAs(item.viewerReview, logins.get(item.repoWebUrl) ?? null)
    )
      return item;
    changed = true;
    const { viewerReview: _dropped, ...rest } = item;
    return rest;
  });
  return changed ? bound : items;
}
