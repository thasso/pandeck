/**
 * Durable follow records for the Pull Requests inventory
 * (`docs/pull-requests.md#follows`).
 *
 * A provider lists a pull request for you only while your review is requested
 * (or it is yours, or assigned), and caps its open list at the 50 most recently
 * updated. Submitting a review clears the request, so the pull request you just
 * reviewed — the one you need to look at again after the author answers — left
 * the inventory at exactly that moment. A follow keeps it: one record per
 * project, provider, repository, number and ACCOUNT, started when your review
 * is directly requested or the provider shows a review of yours, and retired
 * only when the provider CONFIRMS the pull request merged or closed. Leaving
 * the list is never read as closed.
 *
 * Time decides what is new. Every observation carries the time the provider
 * was READ, so a read older than what a record holds changes nothing, and an
 * unfollow is undone only by a read made after it showing a request made again
 * or a review of yours submitted after it.
 *
 * Unlike the inventory snapshot this is the user's state, not a cache: a
 * corrupt file is copied aside before anything overwrites it, an unreadable or
 * newer-format file turns the store read-only rather than being replaced, and
 * the store never crashes the build that reads it.
 *
 * Updates are synchronous read-modify-write steps. On a writable store the
 * file is replaced atomically before either cached map changes. Automatic
 * observations and retirements still work in memory on a read-only store;
 * an unfollow that cannot be recorded fails.
 */
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  GitHostingProviderKind,
  HostedPullRequest,
  PullRequestFollow,
  PullRequestFollowReason,
  PullRequestInventoryItem,
  PullRequestInventoryStale,
  PullRequestReviewVerdict,
  PullRequestViewerReview,
  PullRequestViewerReviewEntry,
} from "@assistant/shared";
import { DATA_DIR } from "./config.ts";
import { errorText } from "./errors.ts";
import { createPrivateJsonFile, readTextIfPresent } from "./privateJsonFile.ts";
import { pullRequestIdentity } from "./pullRequestIdentity.ts";

const FOLLOWS_PATH = join(DATA_DIR, "pull-requests", "follows.json");
/**
 * 2: records and unfollows are keyed by account and carry read times and a
 * review watermark. Format 1 never shipped in a release; a file in it is
 * copied aside like any other unknown format.
 */
const STORE_VERSION = 2;
const followsFile = createPrivateJsonFile(
  FOLLOWS_PATH,
  "pull request follows",
  { privateDirectory: "create" },
);

/**
 * An unfollow is remembered this long after the pull request was last seen. It
 * only suppresses re-following on OLD evidence, so forgetting it late costs at
 * most one unwanted follow of a pull request that came back after months.
 */
const UNFOLLOW_RETENTION_MS = 90 * 24 * 60 * 60_000;

const VERDICTS: readonly PullRequestReviewVerdict[] = [
  "approved",
  "changes-requested",
  "commented",
  "dismissed",
];
const REASONS: readonly PullRequestFollowReason[] = [
  "review-requested",
  "reviewed",
];
const PROVIDERS: readonly GitHostingProviderKind[] = ["github", "forgejo"];

/** The four components that address one pull request in one project. */
export interface PullRequestFollowIdentity {
  projectId: string;
  provider: GitHostingProviderKind;
  repositoryKey: string;
  number: number;
}

/** One followed pull request, with what it last looked like. */
export interface PullRequestFollowRecord extends PullRequestFollowIdentity {
  repoWebUrl: string;
  /**
   * The provider login this follow belongs to, lowercased: the viewer it was
   * read as (`currentGithubViewerLogin` for GitHub), part of its key. Absent on
   * Forgejo, which states no viewer. Another account's follow is a separate
   * record: dormant while that account is not "you" — not shown, rechecked or
   * rewritten — and never retired for it.
   */
  account?: string;
  since: number;
  reasons: PullRequestFollowReason[];
  /**
   * When the provider was READ for the facts below (list or direct read), not
   * when they were recorded. A read older than this changes nothing.
   */
  observedAt: number;
  title: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  author?: string;
  draft?: boolean;
  /** Your review was directly requested at `observedAt`. */
  requested: boolean;
  headSha?: string;
  viewerReview?: PullRequestViewerReview;
  /**
   * The newest `submittedAt` of any review of yours this follow has seen. Only
   * ever raised: no partial read lowers it, so an unfollow always knows it.
   */
  reviewedAt?: number;
}

/** An explicit unfollow, kept so old evidence does not follow it again. */
interface UnfollowRecord extends PullRequestFollowIdentity {
  /** Whose unfollow it is, as on {@link PullRequestFollowRecord.account}. */
  account?: string;
  at: number;
  /**
   * Read time of the newest observation folded in (at least `at`): an older
   * read is not looked at. Also drives retention.
   */
  seenAt: number;
  /** Whether your review was directly requested as of `seenAt`. */
  requested: boolean;
  /** The follow's review watermark when you unfollowed. */
  reviewedAt?: number;
}

interface StoredFollows {
  version: typeof STORE_VERSION;
  follows: PullRequestFollowRecord[];
  unfollowed: UnfollowRecord[];
}

interface FollowState {
  follows: Map<string, PullRequestFollowRecord>;
  unfollowed: Map<string, UnfollowRecord>;
  /**
   * Why the file may not be written. Automatic changes still work in memory
   * for this process, but a user cannot unfollow.
   */
  readOnly?: string;
}

let memory: FollowState | undefined;

/** One pull request in one project, whatever the account. */
export function followKey(identity: PullRequestFollowIdentity): string {
  return JSON.stringify([
    identity.projectId,
    identity.provider,
    identity.repositoryKey.toLowerCase(),
    identity.number,
  ]);
}

/** One account's record of one pull request: the store's key. */
function accountKey(
  identity: PullRequestFollowIdentity,
  account: string | undefined,
): string {
  return JSON.stringify([followKey(identity), account ?? null]);
}

/* --------------------------------- reading -------------------------------- */

function load(): FollowState {
  if (memory) return memory;
  let text: string | undefined;
  try {
    text = readTextIfPresent(FOLLOWS_PATH);
  } catch (err) {
    // Unreadable is not absent: writing defaults over it would replace data we
    // merely could not read. Not cached, so the next build tries again.
    console.warn(
      "[pull-requests] follow records unreadable; following is read-only:",
      errorText(err),
    );
    return {
      follows: new Map(),
      unfollowed: new Map(),
      readOnly: "unreadable",
    };
  }
  if (text === undefined)
    return (memory = { follows: new Map(), unfollowed: new Map() });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return (memory = quarantined(emptyState(), "not JSON"));
  }
  const value = record(parsed);
  const version = value?.["version"];
  if (typeof version === "number" && version > STORE_VERSION) {
    console.warn(
      `[pull-requests] follow records are format ${version}, newer than ${STORE_VERSION}; following is read-only.`,
    );
    return (memory = { ...emptyState(), readOnly: "newer-format" });
  }
  if (!value || version !== STORE_VERSION)
    return (memory = quarantined(emptyState(), "unknown format"));
  const state = emptyState();
  let dropped = 0;
  for (const raw of arrayOf(value["follows"])) {
    const follow = normalizeFollow(raw);
    if (follow) state.follows.set(accountKey(follow, follow.account), follow);
    else dropped += 1;
  }
  for (const raw of arrayOf(value["unfollowed"])) {
    const entry = normalizeUnfollow(raw);
    if (entry) state.unfollowed.set(accountKey(entry, entry.account), entry);
    else dropped += 1;
  }
  if (
    dropped > 0 ||
    !Array.isArray(value["follows"]) ||
    !Array.isArray(value["unfollowed"])
  )
    return (memory = quarantined(state, `${dropped} unreadable entries`));
  return (memory = state);
}

/**
 * Keep the bytes of a damaged file beside it before anything is written over
 * it, then continue with what could be read. If even the copy fails the store
 * goes read-only: nothing may replace a file we could not preserve.
 */
function quarantined(state: FollowState, why: string): FollowState {
  const aside = `${FOLLOWS_PATH}.corrupt-${Date.now()}`;
  try {
    copyFileSync(FOLLOWS_PATH, aside);
    console.warn(
      `[pull-requests] follow records were damaged (${why}); kept a copy at ${aside}.`,
    );
    // Rewrite what was readable now, so the next start does not copy the same
    // damage aside again.
    persist(state);
    return state;
  } catch (err) {
    console.warn(
      `[pull-requests] follow records were damaged (${why}) and could not be copied aside; following is read-only:`,
      errorText(err),
    );
    return { ...state, readOnly: "unpreserved-corrupt-file" };
  }
}

function emptyState(): FollowState {
  return { follows: new Map(), unfollowed: new Map() };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeIdentity(
  value: Record<string, unknown>,
): PullRequestFollowIdentity | undefined {
  const projectId = text(value["projectId"]);
  const provider = PROVIDERS.find((kind) => kind === value["provider"]);
  const repositoryKey = text(value["repositoryKey"]);
  const number = value["number"];
  if (
    !projectId ||
    !provider ||
    !repositoryKey ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0
  )
    return undefined;
  return {
    projectId,
    provider,
    repositoryKey: repositoryKey.toLowerCase(),
    number,
  };
}

/** A GitHub record must name its account; a Forgejo one names none. */
function normalizeAccount(
  value: Record<string, unknown>,
  provider: GitHostingProviderKind,
): { account?: string } | undefined {
  const account = text(value["account"])?.toLowerCase();
  if (provider === "github") return account ? { account } : undefined;
  return account ? undefined : {};
}

function normalizeEntry(
  value: unknown,
): PullRequestViewerReviewEntry | null | undefined {
  if (value === null) return null;
  const entry = record(value);
  if (!entry) return undefined;
  const id = text(entry["id"]);
  const verdict = VERDICTS.find((known) => known === entry["verdict"]);
  const submittedAt = time(entry["submittedAt"]);
  if (!id || !verdict || submittedAt === undefined) return undefined;
  const commitSha = text(entry["commitSha"]);
  return { id, verdict, submittedAt, ...(commitSha ? { commitSha } : {}) };
}

/**
 * The stored viewer evidence, part by part. A part that does not read back is
 * left out — unknown, as everywhere else — rather than failing the record.
 */
function normalizeViewerReview(
  value: unknown,
): PullRequestViewerReview | undefined {
  const review = record(value);
  if (!review) return undefined;
  const out: PullRequestViewerReview = {};
  const login = text(review["login"]);
  if (login) out.login = login;
  if ("latest" in review) {
    const latest = normalizeEntry(review["latest"]);
    if (latest !== undefined) out.latest = latest;
  }
  if ("standing" in review) {
    const standing = normalizeEntry(review["standing"]);
    if (standing === null) out.standing = null;
    else if (standing && standing.verdict !== "commented")
      out.standing = { ...standing, verdict: standing.verdict };
  }
  const incomplete = review["incomplete"];
  if (
    incomplete === "truncated" ||
    incomplete === "pending-draft" ||
    incomplete === "unreadable"
  )
    out.incomplete = incomplete;
  return out;
}

function normalizeFollow(value: unknown): PullRequestFollowRecord | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const identity = normalizeIdentity(raw);
  const since = time(raw["since"]);
  const observedAt = time(raw["observedAt"]);
  const repoWebUrl = text(raw["repoWebUrl"]);
  const title = typeof raw["title"] === "string" ? raw["title"] : undefined;
  const url = text(raw["url"]);
  const reasons = arrayOf(raw["reasons"]).filter(
    (reason): reason is PullRequestFollowReason =>
      REASONS.some((known) => known === reason),
  );
  if (
    !identity ||
    since === undefined ||
    observedAt === undefined ||
    !repoWebUrl ||
    title === undefined ||
    !url ||
    reasons.length === 0 ||
    typeof raw["requested"] !== "boolean"
  )
    return undefined;
  const account = normalizeAccount(raw, identity.provider);
  if (!account) return undefined;
  const author = text(raw["author"]);
  const headSha = text(raw["headSha"]);
  const viewerReview = normalizeViewerReview(raw["viewerReview"]);
  const reviewedAt = time(raw["reviewedAt"]);
  return {
    ...identity,
    repoWebUrl,
    ...account,
    since,
    reasons: [...new Set(reasons)],
    observedAt,
    title,
    url,
    headBranch: typeof raw["headBranch"] === "string" ? raw["headBranch"] : "",
    baseBranch: typeof raw["baseBranch"] === "string" ? raw["baseBranch"] : "",
    ...(author ? { author } : {}),
    ...(raw["draft"] === true ? { draft: true } : {}),
    requested: raw["requested"],
    ...(headSha ? { headSha } : {}),
    ...(viewerReview ? { viewerReview } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
  };
}

function normalizeUnfollow(value: unknown): UnfollowRecord | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const identity = normalizeIdentity(raw);
  const at = time(raw["at"]);
  const seenAt = time(raw["seenAt"]);
  if (
    !identity ||
    at === undefined ||
    seenAt === undefined ||
    typeof raw["requested"] !== "boolean"
  )
    return undefined;
  const account = normalizeAccount(raw, identity.provider);
  if (!account) return undefined;
  const reviewedAt = time(raw["reviewedAt"]);
  return {
    ...identity,
    ...account,
    at,
    seenAt,
    requested: raw["requested"],
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
  };
}

/* --------------------------------- writing -------------------------------- */

function persist(state: FollowState): boolean {
  if (state.readOnly) return false;
  const stored: StoredFollows = {
    version: STORE_VERSION,
    follows: [...state.follows.values()],
    unfollowed: [...state.unfollowed.values()],
  };
  try {
    followsFile.write(stored);
    return true;
  } catch (err) {
    console.warn(
      "[pull-requests] failed to persist follow records:",
      errorText(err),
    );
    return false;
  }
}

function copyState(state: FollowState): FollowState {
  // Writers replace records rather than mutating them.
  return {
    ...state,
    follows: new Map(state.follows),
    unfollowed: new Map(state.unfollowed),
  };
}

function commitChanges(state: FollowState, next: FollowState): boolean {
  // Only automatic writers reach here on a read-only store. Update the loaded
  // state rather than `memory` so an unreadable file is still retried on load.
  if (!state.readOnly && !persist(next)) return false;
  state.follows = next.follows;
  state.unfollowed = next.unfollowed;
  return true;
}

/* ----------------------------------- API ---------------------------------- */

/** Every active follow, every account's. */
export function listPullRequestFollows(): PullRequestFollowRecord[] {
  return [...load().follows.values()];
}

/**
 * One provider observation of a pull request: from the project's open list or
 * from a direct re-read of a followed one. `headSha` is the provider's.
 */
export interface PullRequestFollowObservation {
  identity: PullRequestFollowIdentity;
  repoWebUrl: string;
  pull: HostedPullRequest;
  headSha?: string;
  /** When the provider was READ for `pull` — not when it is recorded. */
  at: number;
  /** Who "you" are now; the observation counts only if read as them. */
  viewer: FollowViewer;
}

/** Would this observation START a follow (ignoring an earlier unfollow)? */
function qualifiesForFollow(pull: HostedPullRequest): boolean {
  return (
    !pull.mine && (pull.reviewRequested || Boolean(pull.viewerReview?.latest))
  );
}

/**
 * Selected for you by the list alone, follow or not: yours, your review — or
 * your team's — requested, or assigned to you. A follow adds the rest.
 */
export function selectedWithoutFollow(
  pull: Pick<
    HostedPullRequest,
    "mine" | "reviewRequested" | "assignedToMe" | "teamReviewRequests"
  >,
): boolean {
  return (
    pull.mine ||
    pull.reviewRequested ||
    pull.assignedToMe === true ||
    Boolean(pull.teamReviewRequests?.length)
  );
}

/**
 * Who "you" are on the follow's provider NOW, lowercased: a login, `null` when
 * the provider has accounts but none is proven yet, `undefined` when the
 * provider states no account at all (Forgejo). Resolved by {@link viewerFor}
 * from the same source that binds your review evidence on every answer
 * (`currentGithubViewerLogin`).
 */
export type FollowViewer = string | null | undefined;

/** {@link FollowViewer} for one repository, from who "you" are on GitHub. */
export function viewerFor(
  provider: GitHostingProviderKind,
  repositoryKey: string,
  loginFor: (owner: string, repo: string) => string | null,
): FollowViewer {
  if (provider !== "github") return undefined;
  const [owner, repo] = repositoryKey.split("/");
  return (owner && repo && loginFor(owner, repo)?.toLowerCase()) || null;
}

/**
 * Does a follow belong to the account that is "you" now? Another account's,
 * or any while no account is proven, is DORMANT: not shown, rechecked,
 * rewritten or unfollowed — only a confirmed merge or close ends it.
 */
export function followAppliesTo(
  follow: Pick<PullRequestFollowRecord, "account">,
  viewer: FollowViewer,
): boolean {
  return viewer !== null && follow.account === (viewer ?? undefined);
}

/**
 * Was this answer read as `viewer`? Only then may its evidence about "you" — a
 * review request, your review — start, update or select a follow. A GitHub
 * answer names its viewer on `viewerReview.login`; one naming nobody, or
 * someone else, proves nothing about you now.
 */
export function boundToViewer(
  pull: HostedPullRequest,
  viewer: FollowViewer,
): boolean {
  if (viewer === undefined) return true;
  if (viewer === null) return false;
  return pull.viewerReview?.login?.toLowerCase() === viewer;
}

/** `viewer`'s record key for this pull request; `null` while none applies. */
function viewerKey(
  identity: PullRequestFollowIdentity,
  viewer: FollowViewer,
): string | null {
  return viewer === null ? null : accountKey(identity, viewer);
}

/**
 * Who follows what, from ONE read of the store: the follow of a pull request
 * that belongs to `viewer`, if any. One read, because an unreadable store is
 * read again (and warned about) on every load.
 */
export function followLookup(): (
  identity: PullRequestFollowIdentity,
  viewer: FollowViewer,
) => PullRequestFollowRecord | undefined {
  const { follows } = load();
  return (identity, viewer) => {
    const key = viewerKey(identity, viewer);
    return key === null ? undefined : follows.get(key);
  };
}

function reasonsFor(pull: HostedPullRequest): PullRequestFollowReason[] {
  return [
    ...(pull.reviewRequested ? (["review-requested"] as const) : []),
    ...(pull.viewerReview?.latest ? (["reviewed"] as const) : []),
  ];
}

/** When the newest review of yours this evidence names was submitted. */
function reviewTimeOf(
  review: PullRequestViewerReview | undefined,
): number | undefined {
  const times = [review?.latest?.submittedAt, review?.standing?.submittedAt];
  const known = times.filter((at): at is number => typeof at === "number");
  return known.length ? Math.max(...known) : undefined;
}

function later(a: number | undefined, b: number | undefined) {
  return a === undefined ? b : b === undefined ? a : Math.max(a, b);
}

/**
 * Your evidence is kept WHOLE — latest, standing and why a part is unknown
 * belong to one read. A read proving your latest review replaces it. One
 * proving only the standing review replaces it unless the kept latest review
 * is at least as new as that standing one: a proven NONE (`latest: null`) is
 * not a known review, and an older latest is outdated by the newer standing.
 * So the kept evidence always names the newest review this follow has seen,
 * the one {@link PullRequestFollowRecord.reviewedAt} stands for.
 */
function keptViewerReview(
  previous: PullRequestViewerReview | undefined,
  read: PullRequestViewerReview | undefined,
): PullRequestViewerReview | undefined {
  if (read?.latest !== undefined) return read;
  if (read?.standing === null && previous?.latest === undefined) return read;
  if (read?.standing) {
    const kept = previous?.latest?.submittedAt;
    if (kept === undefined || read.standing.submittedAt > kept) return read;
  }
  return previous ?? read;
}

/**
 * The record after this observation. A read older than the record's changes
 * nothing; facts a newer one does not prove are KEPT.
 */
function observed(
  previous: PullRequestFollowRecord | undefined,
  {
    identity,
    repoWebUrl,
    pull,
    headSha,
    at,
    viewer,
  }: PullRequestFollowObservation,
): PullRequestFollowRecord {
  if (previous && at < previous.observedAt) return previous;
  const viewerReview = keptViewerReview(
    previous?.viewerReview,
    pull.viewerReview,
  );
  // Raised only by the review the kept evidence names, never past it.
  const reviewedAt = later(previous?.reviewedAt, reviewTimeOf(viewerReview));
  const resolvedHead = headSha ?? previous?.headSha;
  return {
    ...identity,
    repositoryKey: identity.repositoryKey.toLowerCase(),
    repoWebUrl,
    ...(viewer ? { account: viewer } : {}),
    since: previous?.since ?? at,
    reasons: [...new Set([...(previous?.reasons ?? []), ...reasonsFor(pull)])],
    observedAt: at,
    title: pull.title,
    url: pull.url,
    headBranch: pull.headBranch,
    baseBranch: pull.baseBranch,
    ...(pull.author ? { author: pull.author } : {}),
    ...(pull.draft ? { draft: true } : {}),
    requested: pull.reviewRequested,
    ...(resolvedHead ? { headSha: resolvedHead } : {}),
    ...(viewerReview ? { viewerReview } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
  };
}

/**
 * Did something happen after you unfollowed? Only a read made after the newest
 * one the unfollow holds can say: a request made again (it was seen cleared),
 * or a review of yours submitted after both the unfollow and the newest review
 * the follow knew. A read from before — an abandoned build landing late —
 * proves nothing, and neither does an older or the same review.
 */
function newSinceUnfollow(
  unfollow: UnfollowRecord,
  pull: HostedPullRequest,
  at: number,
): boolean {
  if (at <= unfollow.seenAt) return false;
  const reviewed = reviewTimeOf(pull.viewerReview);
  return (
    (pull.reviewRequested && !unfollow.requested) ||
    (reviewed !== undefined &&
      reviewed > Math.max(unfollow.at, unfollow.reviewedAt ?? 0))
  );
}

/**
 * Is this pull request followed for `viewer` — already, or as soon as this
 * observation, read at `at`, is recorded? An answer not read as that viewer
 * selects nothing. Pure: the inventory selects with it, then records with
 * {@link observePullRequestFollows}.
 */
export function followsPullRequest(
  identity: PullRequestFollowIdentity,
  pull: HostedPullRequest,
  viewer: FollowViewer,
  at: number,
): boolean {
  const key = viewerKey(identity, viewer);
  if (key === null || !boundToViewer(pull, viewer)) return false;
  const state = load();
  if (state.follows.has(key)) return true;
  if (!qualifiesForFollow(pull)) return false;
  const unfollow = state.unfollowed.get(key);
  return !unfollow || newSinceUnfollow(unfollow, pull, at);
}

/**
 * Fold observations into the store and persist once. An observation not read
 * as its `viewer` is ignored, and one touches only that viewer's record. An
 * existing follow takes the facts of a read at least as new as its own; a
 * qualifying pull request with no follow starts one, unless you unfollowed it
 * and nothing happened since.
 */
export function observePullRequestFollows(
  observations: PullRequestFollowObservation[],
): void {
  if (!observations.length) return;
  const state = load();
  const next = copyState(state);
  let changed = false;
  for (const observation of observations) {
    const { identity, pull, at, viewer } = observation;
    const key = viewerKey(identity, viewer);
    if (key === null || !boundToViewer(pull, viewer)) continue;
    const existing = next.follows.get(key);
    if (existing) {
      const updated = observed(existing, observation);
      if (updated !== existing) {
        next.follows.set(key, updated);
        changed = true;
      }
      continue;
    }
    const unfollow = next.unfollowed.get(key);
    if (unfollow && !newSinceUnfollow(unfollow, pull, at)) {
      // Track the request flag of newer reads, so a request cleared and then
      // made again counts as new evidence.
      if (at > unfollow.seenAt) {
        next.unfollowed.set(key, {
          ...unfollow,
          seenAt: at,
          requested: pull.reviewRequested,
        });
        changed = true;
      }
      continue;
    }
    if (!qualifiesForFollow(pull)) continue;
    next.unfollowed.delete(key);
    next.follows.set(key, observed(undefined, observation));
    changed = true;
  }
  const horizon = Date.now() - UNFOLLOW_RETENTION_MS;
  for (const [key, entry] of next.unfollowed)
    if (entry.seenAt < horizon) {
      next.unfollowed.delete(key);
      changed = true;
    }
  if (changed) commitChanges(state, next);
}

/**
 * The newest provider read a follow holds — its start counts as one. A read
 * older than this is superseded by what the follow has seen since.
 */
function newestObservation(record: PullRequestFollowRecord): number {
  return Math.max(record.since, record.observedAt);
}

/**
 * Does a provider answer read at `readAt` still speak for this follow? Not
 * when the follow has seen a NEWER read: a pull request closed at noon and
 * reopened, listed and followed again at one is open, whatever a cached noon
 * answer says. The same rule as for observations — an equal time applies.
 */
export function readIsCurrentFor(
  record: PullRequestFollowRecord,
  readAt: number,
): boolean {
  return readAt >= newestObservation(record);
}

/** A provider read CONFIRMING a pull request merged or closed. */
export interface PullRequestFollowRetirement {
  identity: PullRequestFollowIdentity;
  /** When the provider was READ for that state (`readIsCurrentFor`). */
  readAt: number;
}

/**
 * The provider CONFIRMED these pull requests merged or closed: every account's
 * follow ends, and so does any unfollow memory of them — merged is merged for
 * everyone. Each record is judged against the store as it is NOW: one that has
 * seen a newer read than the confirmation (reopened, observed open since) is
 * kept. Nothing else retires a follow.
 */
export function retirePullRequestFollows(
  retirements: PullRequestFollowRetirement[],
): void {
  if (!retirements.length) return;
  const ended = new Map<string, number>();
  for (const { identity, readAt } of retirements) {
    const key = followKey(identity);
    ended.set(key, Math.max(readAt, ended.get(key) ?? readAt));
  }
  const state = load();
  const next = copyState(state);
  let changed = false;
  for (const [key, follow] of next.follows) {
    const readAt = ended.get(followKey(follow));
    if (readAt !== undefined && readIsCurrentFor(follow, readAt)) {
      next.follows.delete(key);
      changed = true;
    }
  }
  for (const [key, unfollow] of next.unfollowed) {
    const readAt = ended.get(followKey(unfollow));
    if (readAt !== undefined && readAt >= unfollow.seenAt) {
      next.unfollowed.delete(key);
      changed = true;
    }
  }
  if (changed) commitChanges(state, next);
}

/**
 * Stop following one pull request because you asked — your follow only:
 * another account's, or any while no account is proven, is not yours to end.
 * Remembers the newest read and review the follow knew, so only something
 * newer follows it again. `false` means you had no follow. Throws if the
 * unfollow cannot be written.
 */
export function unfollowPullRequest(
  identity: PullRequestFollowIdentity,
  viewer: FollowViewer,
  now = Date.now(),
): boolean {
  const key = viewerKey(identity, viewer);
  if (key === null) return false;
  const state = load();
  const follow = state.follows.get(key);
  if (!follow) return false;
  if (state.readOnly)
    throw new Error("Follow records are read-only; still following.");
  const next = copyState(state);
  next.follows.delete(key);
  const reviewedAt = later(
    follow.reviewedAt,
    reviewTimeOf(follow.viewerReview),
  );
  next.unfollowed.set(key, {
    projectId: follow.projectId,
    provider: follow.provider,
    repositoryKey: follow.repositoryKey,
    number: follow.number,
    ...(follow.account ? { account: follow.account } : {}),
    at: now,
    seenAt: Math.max(now, follow.observedAt),
    requested: follow.requested,
    ...(reviewedAt !== undefined ? { reviewedAt } : {}),
  });
  if (!commitChanges(state, next))
    throw new Error("Could not save the unfollow; still following.");
  return true;
}

/** What a follow-derived item says of the follow itself. */
export function followMarker(
  record: PullRequestFollowRecord,
  unlisted: boolean,
): PullRequestFollow {
  return {
    since: record.since,
    reasons: [...record.reasons],
    ...(unlisted ? { unlisted: true as const } : {}),
  };
}

/** The item fields a last-known item takes from its follow record. */
type LastKnownFields = Pick<
  PullRequestInventoryItem,
  | "provider"
  | "repositoryKey"
  | "repoWebUrl"
  | "number"
  | "url"
  | "title"
  | "headBranch"
  | "baseBranch"
  | "author"
  | "mine"
  | "reviewRequested"
  | "draft"
  | "state"
  | "viewerReview"
  | "headSha"
  | "followed"
  | "stale"
>;

/**
 * A followed pull request as its record last knew it — no CI, mergeability or
 * capabilities, so nothing offers to merge on it, and its age travels with it.
 * Everything here is the record's ACCOUNT's: an item built from one account's
 * record is rebuilt from the next account's ({@link bindFollowsToViewer}).
 */
export function lastKnownFields(
  record: PullRequestFollowRecord,
  reason: PullRequestInventoryStale["reason"],
): LastKnownFields {
  return {
    provider: record.provider,
    repositoryKey: record.repositoryKey,
    repoWebUrl: record.repoWebUrl,
    number: record.number,
    url: record.url,
    title: record.title,
    headBranch: record.headBranch,
    baseBranch: record.baseBranch,
    ...(record.author ? { author: record.author } : {}),
    mine: false,
    reviewRequested: record.requested,
    ...(record.draft ? { draft: true } : {}),
    state: "open",
    ...(record.viewerReview ? { viewerReview: record.viewerReview } : {}),
    ...(record.headSha ? { headSha: record.headSha } : {}),
    followed: followMarker(record, true),
    stale: { observedAt: record.observedAt, reason },
  };
}

/** The same follow facts, in the same order? */
function sameFollowed(a: PullRequestFollow, b: PullRequestFollow): boolean {
  return (
    a.since === b.since &&
    a.unlisted === b.unlisted &&
    a.reasons.length === b.reasons.length &&
    a.reasons.every((reason, at) => reason === b.reasons[at])
  );
}

/**
 * Serve follows only to the account that owns them, as
 * `bindGithubViewerReviews` serves review evidence. Every follow-derived field
 * comes from the record of who "you" are NOW (`loginFor`), never from the
 * account the snapshot was built for:
 *
 * - no record of yours (another account's follow, none proven yet, or no
 *   longer followed): the marker goes, and an item only a follow kept
 *   (unlisted, stale, or selected by nothing else) is not served at all;
 * - your record: `followed.since` and `reasons` are yours; `unlisted` is the
 *   build's list fact and stays; a LAST-KNOWN item is rebuilt from your record
 *   whole (`lastKnownFields`: its title, request, review, head and age), only
 *   the stale reason and the local joins being the build's;
 * - an open item the build did not mark that you follow is marked, as the
 *   build would have marked it for you.
 *
 * A snapshot kept through failed refreshes therefore never shows, or offers to
 * unfollow, another account's follows, nor says why another account follows.
 */
export function bindFollowsToViewer(
  items: PullRequestInventoryItem[],
  loginFor: (owner: string, repo: string) => string | null,
): PullRequestInventoryItem[] {
  const followOf = followLookup();
  const logins = new Map<string, FollowViewer>();
  const viewerOf = (item: PullRequestInventoryItem): FollowViewer => {
    const repository = `${item.provider}:${item.repositoryKey}`;
    if (!logins.has(repository))
      logins.set(
        repository,
        viewerFor(item.provider, item.repositoryKey, loginFor),
      );
    return logins.get(repository);
  };
  let changed = false;
  const bound = items.flatMap((item): PullRequestInventoryItem[] => {
    if (item.state !== "open" && !item.followed) return [item];
    const follow = followOf(item, viewerOf(item));
    if (!follow) {
      if (!item.followed) return [item];
      changed = true;
      if (
        item.state === "open" &&
        (item.followed.unlisted || item.stale || !selectedWithoutFollow(item))
      )
        return [];
      const { followed: _followed, stale: _stale, ...rest } = item;
      return [rest];
    }
    if (item.stale) {
      const {
        author: _author,
        draft: _draft,
        viewerReview: _viewerReview,
        headSha: _headSha,
        ...rest
      } = item;
      changed = true;
      return [{ ...rest, ...lastKnownFields(follow, item.stale.reason) }];
    }
    const followed = followMarker(follow, item.followed?.unlisted === true);
    if (item.followed && sameFollowed(item.followed, followed)) return [item];
    changed = true;
    return [{ ...item, followed }];
  });
  return changed ? bound : items;
}

/** The identity of a listed pull request, or `undefined` when its URL proves none. */
export function followIdentityOf(
  projectId: string,
  provider: GitHostingProviderKind,
  repoWebUrl: string,
  number: number,
): PullRequestFollowIdentity | undefined {
  const identity = pullRequestIdentity(provider, repoWebUrl, number);
  return identity
    ? { projectId, provider, repositoryKey: identity.repositoryKey, number }
    : undefined;
}

/** Test seam: forget memory and remove the file. */
export function resetPullRequestFollowsForTests(): void {
  memory = undefined;
  rmSync(FOLLOWS_PATH, { force: true });
}

/** Test seam: forget memory so the next read loads the file again. */
export function unloadPullRequestFollowsForTests(): void {
  memory = undefined;
}

/** Test seam: the file's path, for corrupt and versioned fixtures. */
export function pullRequestFollowsPathForTests(): string {
  return FOLLOWS_PATH;
}
